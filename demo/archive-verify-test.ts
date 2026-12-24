/**
 * archive-verify-test: checks for the archive verification CLI (v0.68.0) —
 * `pnpm cli verify-archive <file>... [--live]`.
 *
 *   pnpm test:archive-verify
 *
 * Units (no API): verifyArchiveDocument verdicts (valid, tampered detail,
 * header firstSeq/lastSeq/prevHash/headHash mismatches, seq gap, malformed
 * entry, wrong version, empty entries, non-object), chainArchives (sorted
 * chaining, overlap, gap, hash-link mismatch), assessContinuity (proven at
 * the prune boundary, proven unpruned via the tail, broken gap, broken
 * link, indeterminate overlap, empty retained chain), and the CLI command
 * over a fake transport + injected file reader (offline OK/FAIL, unreadable
 * and non-JSON files, multi-file set chaining and gap, --json shape, usage
 * errors, --live proven/broken/indeterminate, server-invalid chain, locally
 * broken tail, malformed audit response, unreachable API).
 *
 * Integration: boots the real API (MOCK_RVN=true), archives through
 * POST /v1/audit/archive, then verifies the written file offline and with
 * --live through runCli + the real CliClient, spawns the real CLI binary
 * once, and confirms a tampered copy fails and GET /v1/audit reports the
 * oldest retained entry.
 *
 * Nothing touches the network: the API is localhost-only, archives live in
 * a temp dir removed at the end.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { makeChainedEntry, type AuditEntry } from '../src/audit.js';
import { buildArchive, type AuditArchive } from '../src/audit/archive.js';
import {
  assessContinuity,
  chainArchives,
  verifyArchiveDocument,
} from '../src/audit/archive-verify.js';
import { runCli, type CliTransport } from '../src/cli/commands.js';
import { CliClient } from '../src/cli/client.js';

const repo = process.cwd();
const tsx = join(repo, 'node_modules', '.bin', 'tsx');
const API_PORT = 3145;
const API = `http://127.0.0.1:${API_PORT}`;
const AGENT = 'archive-verify-agent';

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) {
    failures++;
    if (detail !== undefined) console.log('      ', detail);
  }
}

function makeEntries(n: number, startAtMs = 1_000_000): AuditEntry[] {
  const out: AuditEntry[] = [];
  let prev: AuditEntry | undefined;
  for (let i = 0; i < n; i++) {
    prev = makeChainedEntry(prev, 'DECISION', `intent-${i}`, AGENT, { i }, startAtMs + i * 1000);
    out.push(prev);
  }
  return out;
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

class FakeTransport implements CliTransport {
  constructor(private handler: (path: string) => { status: number; body: unknown }) {}
  async get(path: string) {
    return this.handler(path);
  }
  async post() {
    return { status: 500, body: { error: 'unexpected POST' } };
  }
  async put() {
    return { status: 500, body: { error: 'unexpected PUT' } };
  }
}

const unreachable: CliTransport = {
  async get() {
    throw new Error('connect ECONNREFUSED 127.0.0.1:3001');
  },
  async post() {
    throw new Error('connect ECONNREFUSED 127.0.0.1:3001');
  },
  async put() {
    throw new Error('connect ECONNREFUSED 127.0.0.1:3001');
  },
};

async function main() {
  const entries = makeEntries(8); // seqs 0..7
  const archiveA = buildArchive(entries.slice(0, 4), 2_000_000); // 0..3
  const archiveB = buildArchive(entries.slice(4, 6), 2_100_000); // 4..5

  // ---- verifyArchiveDocument units ----
  const good = verifyArchiveDocument(clone(archiveA));
  check('valid archive verifies', good.ok && good.archive.headHash === archiveA.headHash);

  const tampered = clone(archiveA);
  tampered.entries[1]!.detail = { i: 999 };
  const tamperedVerdict = verifyArchiveDocument(tampered);
  check('tampered entry detail breaks the internal chain at its seq',
    !tamperedVerdict.ok && tamperedVerdict.error.includes('broken at seq 1'), tamperedVerdict);

  const badFirst = clone(archiveA);
  badFirst.firstSeq = 1;
  const badFirstVerdict = verifyArchiveDocument(badFirst);
  check('header firstSeq mismatch is named',
    !badFirstVerdict.ok && badFirstVerdict.error.includes('firstSeq'), badFirstVerdict);

  const badLast = clone(archiveA);
  badLast.lastSeq = 99;
  const badLastVerdict = verifyArchiveDocument(badLast);
  check('header lastSeq mismatch is named',
    !badLastVerdict.ok && badLastVerdict.error.includes('lastSeq'), badLastVerdict);

  const badPrev = clone(archiveA);
  badPrev.prevHash = 'deadbeef';
  const badPrevVerdict = verifyArchiveDocument(badPrev);
  check('header prevHash mismatch is named',
    !badPrevVerdict.ok && badPrevVerdict.error.includes('prevHash'), badPrevVerdict);

  const badHead = clone(archiveA);
  badHead.headHash = 'deadbeef';
  const badHeadVerdict = verifyArchiveDocument(badHead);
  check('header headHash mismatch is named',
    !badHeadVerdict.ok && badHeadVerdict.error.includes('headHash'), badHeadVerdict);

  const gapped = clone(archiveA);
  gapped.entries.splice(1, 1);
  gapped.lastSeq = 3;
  const gappedVerdict = verifyArchiveDocument(gapped);
  check('a dropped entry is caught (range/entry-count mismatch)',
    !gappedVerdict.ok && gappedVerdict.error.includes('spans'), gappedVerdict);

  const malformed = clone(archiveA) as unknown as Record<string, unknown>;
  (malformed.entries as unknown[])[0] = { seq: 0 };
  const malformedVerdict = verifyArchiveDocument(malformed);
  check('a malformed entry is named by index',
    !malformedVerdict.ok && malformedVerdict.error.includes('index 0'), malformedVerdict);

  check('wrong version is rejected',
    !verifyArchiveDocument({ ...clone(archiveA), version: 2 }).ok);
  check('empty entries are rejected',
    !verifyArchiveDocument({ ...clone(archiveA), entries: [] }).ok);
  check('a non-object document is rejected', !verifyArchiveDocument('nope').ok);
  check('a null document is rejected', !verifyArchiveDocument(null).ok);

  // ---- chainArchives units ----
  const chained = chainArchives([archiveB, archiveA]); // out of order on purpose
  check('archives chain together regardless of argument order',
    chained.ok && chained.archives[0]!.firstSeq === 0 && chained.archives[1]!.firstSeq === 4);
  const overlap = chainArchives([archiveA, archiveA]);
  check('overlapping archives are rejected',
    !overlap.ok && overlap.error.includes('overlap'), overlap);
  const gapArchive = buildArchive(entries.slice(5, 6), 2_200_000); // seq 5 only
  const gap = chainArchives([archiveA, gapArchive]);
  check('a seq gap between archives is named',
    !gap.ok && gap.error.includes('seqs 4–4'), gap);
  // A well-formed header whose prevHash is some other chain's head:
  // chainArchives only reads headers, so no buildArchive needed here.
  const foreign: AuditArchive = {
    version: 1, exportedAtMs: 2_300_000, firstSeq: 4, lastSeq: 5,
    prevHash: 'foreign-head-hash', headHash: 'foreign-next-head', entries: entries.slice(4, 6),
  };
  const unlinked = chainArchives([archiveA, foreign]);
  check('an archive that does not link by hash is rejected',
    !unlinked.ok && unlinked.error.includes('does not link'), unlinked);

  // ---- assessContinuity units ----
  const retainedAfterPrune = entries.slice(4); // oldest seq 4 = archiveA.lastSeq + 1
  check('continuity proven at the prune boundary',
    assessContinuity(archiveA, retainedAfterPrune[0]!, [...retainedAfterPrune].reverse()).status === 'proven');
  const wrongLink = { ...entries[4]!, prevHash: 'deadbeef' };
  check('continuity broken when the boundary prevHash differs',
    assessContinuity(archiveA, wrongLink, [wrongLink]).status === 'broken');
  check('continuity broken when retained starts past the boundary (gap)',
    assessContinuity(archiveA, entries[6]!, [entries[7]!, entries[6]!]).status === 'broken');
  check('continuity proven unpruned via the boundary entry in the tail',
    assessContinuity(archiveA, entries[0]!, [...entries].reverse()).status === 'proven');
  check('continuity indeterminate when the boundary is beyond the tail',
    assessContinuity(archiveA, entries[0]!, [entries[7]!, entries[6]!]).status === 'indeterminate');
  check('continuity proven vacuously for an empty retained chain',
    assessContinuity(archiveA, null, []).status === 'proven');

  // ---- CLI units (fake transport + injected reader) ----
  const files = new Map<string, string>([
    ['a.json', JSON.stringify(archiveA)],
    ['b.json', JSON.stringify(archiveB)],
    ['tampered.json', JSON.stringify(tampered)],
    ['notjson.json', '{oops'],
  ]);
  const readFile = async (path: string): Promise<string> => {
    const text = files.get(path);
    if (text === undefined) throw new Error(`ENOENT: no such file '${path}'`);
    return text;
  };

  const offline = await runCli(unreachable, ['verify-archive', 'a.json'], {}, { readFile });
  check('offline verify of a valid archive exits 0 without touching the API',
    offline.exitCode === 0 && offline.stdout.includes('OK    a.json: seq 0–3') &&
    offline.stdout.includes('offline; pass --live'), offline);

  const offlineBad = await runCli(unreachable, ['verify-archive', 'tampered.json'], {}, { readFile });
  check('offline verify of a tampered archive exits 1 naming the broken seq',
    offlineBad.exitCode === 1 && offlineBad.stdout.includes('FAIL  tampered.json') &&
    offlineBad.stdout.includes('broken at seq 1'), offlineBad);

  const missing = await runCli(unreachable, ['verify-archive', 'nope.json'], {}, { readFile });
  check('an unreadable file exits 1',
    missing.exitCode === 1 && missing.stdout.includes('cannot read file'), missing);

  const notJson = await runCli(unreachable, ['verify-archive', 'notjson.json'], {}, { readFile });
  check('a non-JSON file exits 1',
    notJson.exitCode === 1 && notJson.stdout.includes('not valid JSON'), notJson);

  const setOk = await runCli(unreachable, ['verify-archive', 'b.json', 'a.json'], {}, { readFile });
  check('a multi-file set verifies and chains (glob order tolerated)',
    setOk.exitCode === 0 && setOk.stdout.includes('seq 0–5 across 2 file(s)'), setOk);

  files.set('gap.json', JSON.stringify(gapArchive));
  const setGap = await runCli(unreachable, ['verify-archive', 'a.json', 'gap.json'], {}, { readFile });
  check('a gapped set exits 1 naming the missing seqs',
    setGap.exitCode === 1 && setGap.stdout.includes('archive set') &&
    setGap.stdout.includes('seqs 4–4'), setGap);

  const usageNone = await runCli(unreachable, ['verify-archive'], {}, { readFile });
  check('verify-archive with no file is a usage error (exit 2)', usageNone.exitCode === 2);
  const usageLimit = await runCli(unreachable, ['verify-archive', 'a.json', '--limit', '5'], {}, { readFile });
  check('verify-archive --limit is a usage error (exit 2)', usageLimit.exitCode === 2);

  const jsonOut = await runCli(unreachable, ['--json', 'verify-archive', 'a.json'], {}, { readFile });
  const jsonParsed = JSON.parse(jsonOut.stdout) as { ok: boolean; archives: Array<{ ok: boolean; headHash: string }> };
  check('--json reports the structured verdict',
    jsonOut.exitCode === 0 && jsonParsed.ok === true &&
    jsonParsed.archives[0]!.ok === true && jsonParsed.archives[0]!.headHash === archiveA.headHash,
    jsonOut);

  // --live against fake audit responses. Retained chain = seqs 6..7 after
  // both archives (0..5) were pruned; oldest seq 6 links to archiveB head.
  const liveBody = {
    chainValid: true,
    entries: [entries[7]!, entries[6]!],
    oldest: entries[6]!,
  };
  const liveOk = await runCli(
    new FakeTransport(() => ({ status: 200, body: liveBody })),
    ['verify-archive', 'a.json', 'b.json', '--live'],
    {},
    { readFile },
  );
  check('--live proves continuity with the retained chain',
    liveOk.exitCode === 0 && liveOk.stdout.includes('continuity: retained chain starts at seq 6') &&
    liveOk.stdout.includes('continuous with the retained chain'), liveOk);

  const liveGap = await runCli(
    new FakeTransport(() => ({ status: 200, body: liveBody })),
    ['verify-archive', 'a.json', '--live'],
    {},
    { readFile },
  );
  check('--live with a missing later archive reports the gap as broken',
    liveGap.exitCode === 1 && liveGap.stdout.includes('FAIL  continuity') &&
    liveGap.stdout.includes('seqs 4–5'), liveGap);

  const liveIndeterminate = await runCli(
    new FakeTransport(() => ({
      status: 200,
      body: { chainValid: true, entries: [entries[7]!, entries[6]!], oldest: entries[0]! },
    })),
    ['verify-archive', 'a.json', '--live'],
    {},
    { readFile },
  );
  check('--live overlap beyond the tail is UNKNOWN, exit 1 (not claimed proven)',
    liveIndeterminate.exitCode === 1 && liveIndeterminate.stdout.includes('UNKNOWN continuity'),
    liveIndeterminate);

  const liveServerBad = await runCli(
    new FakeTransport(() => ({ status: 200, body: { ...liveBody, chainValid: false } })),
    ['verify-archive', 'a.json', 'b.json', '--live'],
    {},
    { readFile },
  );
  check('--live fails when the server says the retained chain is invalid',
    liveServerBad.exitCode === 1 && liveServerBad.stdout.includes('does not verify (server verdict)'),
    liveServerBad);

  const brokenTailEntry = { ...entries[7]!, detail: { i: 999 } };
  const liveLocalBad = await runCli(
    new FakeTransport(() => ({
      status: 200,
      body: { chainValid: true, entries: [brokenTailEntry, entries[6]!], oldest: entries[6]! },
    })),
    ['verify-archive', 'a.json', 'b.json', '--live'],
    {},
    { readFile },
  );
  check('--live fails when the tail does not recompute locally',
    liveLocalBad.exitCode === 1 && liveLocalBad.stdout.includes('does not recompute locally'),
    liveLocalBad);

  const liveMalformed = await runCli(
    new FakeTransport(() => ({ status: 200, body: { chainValid: true, entries: [] } })),
    ['verify-archive', 'a.json', '--live'],
    {},
    { readFile },
  );
  check('--live against a pre-v0.68.0 API (no oldest) fails plainly',
    liveMalformed.exitCode === 1 && liveMalformed.stdout.includes('malformed audit response'),
    liveMalformed);

  const liveDown = await runCli(unreachable, ['verify-archive', 'a.json', '--live'], {}, { readFile });
  check('--live with an unreachable API exits 1 (offline part still reported)',
    liveDown.exitCode === 1 && liveDown.stdout.includes('OK    a.json') &&
    liveDown.stdout.includes('FAIL  live continuity: connect ECONNREFUSED'), liveDown);

  // ---- integration: booted API, real archive file ----
  const archiveDir = mkdtempSync(join(tmpdir(), 'rvn-archive-verify-'));
  const api = await bootApi(archiveDir);
  try {
    const walletRes = await fetch(`${API}/v1/wallets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const wallet = ((await walletRes.json()) as { address: string }).address;
    const policy = (await (await fetch(`${API}/v1/policies/${AGENT}`)).json()) as Record<string, unknown>;
    await fetch(`${API}/v1/policies/${AGENT}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...policy, agentId: AGENT, allowedDestinations: [wallet] }),
    });
    for (const name of ['VERIFYCOIN1', 'VERIFYCOIN2']) {
      const r = await fetch(`${API}/v1/assets/issue`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agentId: AGENT, name, qty: '100', toAddress: wallet }),
      });
      const body = (await r.json()) as { decision?: { kind?: string } };
      check(`issue ${name} ALLOWs`, body.decision?.kind === 'ALLOW', body);
    }
    const archiveRes = await fetch(`${API}/v1/audit/archive`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ beforeMs: Date.now() + 60_000 }),
    });
    const archiveBody = (await archiveRes.json()) as { archived?: boolean; entries?: number };
    check('archive endpoint archived the early entries',
      archiveBody.archived === true && (archiveBody.entries ?? 0) > 0, archiveBody);

    const written = readdirSync(archiveDir);
    check('one archive file was written', written.length === 1, written);
    const archivePath = join(archiveDir, written[0]!);

    const audit = (await (await fetch(`${API}/v1/audit?limit=200`)).json()) as {
      chainValid: boolean;
      entries: AuditEntry[];
      oldest: AuditEntry | null;
    };
    check('GET /v1/audit reports the oldest retained entry',
      audit.chainValid === true && audit.oldest !== null &&
      audit.oldest.seq === audit.entries[audit.entries.length - 1]!.seq,
      audit.oldest);

    const client = new CliClient(API);
    const liveReal = await runCli(client, ['verify-archive', archivePath, '--live'], {});
    check('real archive verifies offline + live continuity proven',
      liveReal.exitCode === 0 && liveReal.stdout.includes('continuous with the retained chain'),
      liveReal);

    const spawned = spawnSync(tsx, [join(repo, 'src', 'cli.ts'), 'verify-archive', archivePath, '--live', '--api', API], {
      encoding: 'utf8',
    });
    check('spawned CLI binary verifies the archive with --live',
      spawned.status === 0 && spawned.stdout.includes('archive set valid'), spawned.stdout + spawned.stderr);

    const tamperedDoc = JSON.parse(readFileSync(archivePath, 'utf8')) as AuditArchive;
    tamperedDoc.entries[0]!.detail = { forged: true };
    const tamperedPath = join(archiveDir, 'tampered.json');
    writeFileSync(tamperedPath, JSON.stringify(tamperedDoc));
    const tamperedReal = await runCli(client, ['verify-archive', tamperedPath, '--live'], {});
    check('a tampered copy of the real archive fails (live never consulted)',
      tamperedReal.exitCode === 1 && tamperedReal.stdout.includes('broken at seq'), tamperedReal);
  } finally {
    api.kill('SIGTERM');
    rmSync(archiveDir, { recursive: true, force: true });
  }

  console.log(failures === 0 ? '\nAll archive-verify checks passed.' : `\n${failures} check(s) FAILED.`);
  if (failures > 0) process.exit(1);
}

async function bootApi(archiveDir: string): Promise<ChildProcess> {
  const child = spawn(tsx, [join(repo, 'src', 'server.ts')], {
    env: {
      ...process.env,
      PORT: String(API_PORT),
      MOCK_RVN: 'true',
      RVN_AUDIT_ARCHIVE_DIR: archiveDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', () => {});
  child.stderr?.on('data', () => {});
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`${API}/v1/health`);
      if (r.ok) return child;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('API did not come up in time');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
