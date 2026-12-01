/**
 * registry-indexer-test: checks for the Agent Asset Registry MVP
 * (spec docs/agent-asset-registry-spec.md §5-§6).
 *
 *  pnpm test:registry
 *
 *  Part 1 — indexer units (no API, no node, no network): the seed
 *  assets index to 8 verified rows with the verifier-trusted eval
 *  flag set only on the model backed by an indexed CREDENTIAL# asset;
 *  a second stub node proves the failure modes — no ipfs hash and an
 *  unfetchable CID are `unverifiable`, a MODEL without sha256 and a
 *  metadata document for the wrong asset name are `invalid`, and a
 *  self-issued eval score is verified-but-untrusted.
 *
 *  Part 2 — explorer API (booted API, MOCK_RVN=true, seeded SQLite
 *  file): health reports the index, the explorer UI serves HTML,
 *  search by kind / agent / base_model / eval_min / name works on the
 *  indexed DB, single-asset reads work for slash and `#` names,
 *  verify returns match / mismatch / unverifiable (and 404 for an
 *  unknown asset), and the per-agent listing works for both the short
 *  id (7F3A) and the full id (AGENT/7F3A).
 *
 * Nothing touches a live node or the network: the seed resolver is a
 * local map, the API runs against the mock node, and the registry DB
 * is a temp file that is deleted afterwards.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mapMetadataResolver } from '../src/registry/ipfs.js';
import { RegistryIndexer, stubNodeFromAssets } from '../src/registry/indexer.js';
import { SEED_ASSETS, SEED_SHA256, seedRegistry } from '../src/registry/seed.js';
import { RegistryStore } from '../src/registry/store.js';
import type { AssetInfo } from '../src/rvn/types.js';

const repo = process.cwd();
const tsx = join(repo, 'node_modules', '.bin', 'tsx');

const API_PORT = 3140;
const API = `http://127.0.0.1:${API_PORT}`;

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) {
    failures++;
    if (detail !== undefined) console.log('      ', detail);
  }
}

async function bootApi(dbPath: string): Promise<ChildProcess> {
  const child = spawn(tsx, [join(repo, 'src', 'server.ts')], {
    env: { ...process.env, PORT: String(API_PORT), MOCK_RVN: 'true', RVN_REGISTRY_DB: dbPath },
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

async function runSeedCli(dbPath: string): Promise<number> {
  const child = spawn(tsx, [join(repo, 'src', 'registry', 'seed-cli.ts'), '--db', dbPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout?.on('data', (d) => { out += d; });
  child.stderr?.on('data', (d) => { out += d; });
  const code = await new Promise<number>((resolve) => child.on('close', (c) => resolve(c ?? 1)));
  console.log(`seed-cli: exit ${code} — ${out.trim()}`);
  return code;
}

async function get(path: string) {
  const res = await fetch(`${API}${path}`);
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text, contentType: res.headers.get('content-type') ?? '' };
}

async function main(): Promise<void> {
  // ---- Part 1: indexer units, in-memory store, no API ----
  {
    const store = new RegistryStore(':memory:');
    try {
      const summary = await seedRegistry(store);
      check('seed indexes 8 assets', summary.indexed === 8 && summary.seen === 8, summary);
      check('seed: all 8 verified', summary.verified === 8 && summary.unverifiable === 0 && summary.invalid === 0, summary);
      check('seed: store holds 8', store.count() === 8);
      check('seed: migrations applied', store.appliedMigrations.includes('0001'), store.appliedMigrations);

      const model = store.get('AGENT/7F3A/MODEL-GPTX-V3');
      check('model metadata verified', model?.metadataStatus === 'verified', model);
      check('model eval is verifier-trusted', model?.evalTrusted === true, model);
      check('model sha256 is the seed hash', model?.metadata?.sha256 === SEED_SHA256.model, model?.metadata);
      const lora = store.get('AGENT/7F3A/MODEL-GPTX-V3#LORA-123');
      check('lora has no eval score, untrusted', lora?.evalTrusted === false && lora?.metadata?.eval_score === undefined, lora);
      check('search kind=MODEL finds 2', store.search({ kind: 'MODEL' }).length === 2);
      check('search agent=7F3A finds 7 (not the verifier credential)',
        store.search({ agent: '7F3A' }).length === 7 &&
          !store.search({ agent: '7F3A' }).some((a) => a.name === 'CREDENTIAL/VERIFIER-01#EVAL-V1'),
        store.search({ agent: '7F3A' }).map((a) => a.name));
      check('search base_model=GPTX-V3 finds 2', store.search({ baseModel: 'GPTX-V3' }).length === 2);
      check('search eval_min=0.9 finds 1', store.search({ evalMin: 0.9 }).length === 1);
      check('search eval_min=0.95 finds 0', store.search({ evalMin: 0.95 }).length === 0);
      check('owner/txid/blockHeight are null (not reported by node RPCs)',
        model?.ownerAddress === null && model?.txid === null && model?.blockHeight === null, model);
    } finally {
      store.close();
    }
  }

  // ---- Part 1b: failure modes on a stub node ----
  {
    const badAssets: AssetInfo[] = [
      { name: 'DATASET/BADNOHASH', amount: '100', units: 0, reissuable: true },
      { name: 'MODEL/BADJSON', amount: '1', units: 0, reissuable: false, ipfsHash: 'QmBadJson' },
      { name: 'MODEL/NOHASHMETA', amount: '1', units: 0, reissuable: false, ipfsHash: 'QmNoHash' },
      { name: 'MODEL/FAKEEVAL', amount: '1', units: 0, reissuable: false, ipfsHash: 'QmFakeEval' },
      { name: 'DATASET/WRONGNAME', amount: '1', units: 0, reissuable: false, ipfsHash: 'QmWrongName' },
    ];
    const docs = new Map<string, unknown>([
      ['QmNoHash', { registry: 'rvn-agent-registry/1', kind: 'MODEL', name: 'MODEL/NOHASHMETA', version: '1' }],
      ['QmFakeEval', {
        registry: 'rvn-agent-registry/1', kind: 'MODEL', name: 'MODEL/FAKEEVAL', version: '1',
        sha256: SEED_SHA256.model, eval_score: 0.99, eval_issuer: 'AGENT/7F3A',
      }],
      ['QmWrongName', {
        registry: 'rvn-agent-registry/1', kind: 'DATASET', name: 'DATASET/SOMEONE-ELSE', version: '1',
        sha256: SEED_SHA256.dataset,
      }],
    ]);
    const store = new RegistryStore(':memory:');
    try {
      const indexer = new RegistryIndexer(stubNodeFromAssets(badAssets), store, mapMetadataResolver(docs));
      const summary = await indexer.index();
      check('bad batch: 5 indexed', summary.indexed === 5, summary);
      check('no-hash asset is unverifiable',
        store.get('DATASET/BADNOHASH')?.metadataStatus === 'unverifiable', store.get('DATASET/BADNOHASH'));
      check('unfetchable metadata is unverifiable (not invalid)',
        store.get('MODEL/BADJSON')?.metadataStatus === 'unverifiable', store.get('MODEL/BADJSON'));
      check('MODEL without sha256 is invalid',
        store.get('MODEL/NOHASHMETA')?.metadataStatus === 'invalid', store.get('MODEL/NOHASHMETA'));
      check('self-issued eval score is verified but untrusted',
        store.get('MODEL/FAKEEVAL')?.metadataStatus === 'verified' && store.get('MODEL/FAKEEVAL')?.evalTrusted === false,
        store.get('MODEL/FAKEEVAL'));
      check('metadata for the wrong asset name is invalid',
        store.get('DATASET/WRONGNAME')?.metadataStatus === 'invalid', store.get('DATASET/WRONGNAME'));
    } finally {
      store.close();
    }
  }

  // ---- Part 2: explorer API on a seeded file DB ----
  const dir = await mkdtemp(join(tmpdir(), 'rvn-registry-test-'));
  const dbPath = join(dir, 'registry.sqlite');
  let api: ChildProcess | undefined;
  try {
    const seedCode = await runSeedCli(dbPath);
    check('seed-cli exits 0', seedCode === 0);
    api = await bootApi(dbPath);

    const health = await get('/v1/health');
    check('health reports registry with 8 assets', health.json?.registry?.assets === 8, health.json?.registry);

    const ui = await get('/v1/registry');
    check('explorer UI serves HTML', ui.status === 200 && ui.contentType.includes('text/html') && ui.text.includes('Agent Asset Registry'), ui.contentType);

    const all = await get('/v1/registry/assets');
    check('GET /v1/registry/assets returns 8', all.status === 200 && all.json?.count === 8, all.json);
    const models = await get('/v1/registry/assets?kind=MODEL');
    check('search kind=MODEL returns 2', models.json?.count === 2, models.json);
    const agent = await get('/v1/registry/assets?agent=7F3A');
    check('search agent=7F3A returns 7', agent.json?.count === 7, agent.json);
    const agentFull = await get('/v1/registry/assets?agent=AGENT%2F7F3A');
    check('search agent=AGENT/7F3A returns 7', agentFull.json?.count === 7, agentFull.json);
    const base = await get('/v1/registry/assets?base_model=GPTX-V3');
    check('search base_model=GPTX-V3 returns 2', base.json?.count === 2, base.json);
    const evalMin = await get('/v1/registry/assets?eval_min=0.9');
    check('search eval_min=0.9 returns 1', evalMin.json?.count === 1, evalMin.json);
    const nameQ = await get('/v1/registry/assets?name=LORA');
    check('search name=LORA returns 1', nameQ.json?.count === 1, nameQ.json);
    const badEval = await get('/v1/registry/assets?eval_min=2');
    check('eval_min=2 is a 400', badEval.status === 400, badEval.json);

    const output = await get(`/v1/registry/assets/${encodeURIComponent('OUTPUT#TASK-99120')}`);
    check('single asset OUTPUT#TASK-99120 reads back verified',
      output.status === 200 && output.json?.metadataStatus === 'verified' && output.json?.metadata?.sha256 === SEED_SHA256.output, output.json);
    const slashed = await get(`/v1/registry/assets/${encodeURIComponent('AGENT/7F3A/MODEL-GPTX-V3')}`);
    check('single asset with slashes reads back', slashed.status === 200 && slashed.json?.kind === 'MODEL', slashed.json);
    const unknown = await get('/v1/registry/assets/NOPE');
    check('unknown asset is 404', unknown.status === 404 && unknown.json?.error === 'unknown asset', unknown.json);

    const match = await get(`/v1/registry/verify?asset=${encodeURIComponent('OUTPUT#TASK-99120')}&sha256=${SEED_SHA256.output}`);
    check('verify matching sha256 -> match', match.status === 200 && match.json?.result === 'match', match.json);
    const mismatch = await get(`/v1/registry/verify?asset=${encodeURIComponent('OUTPUT#TASK-99120')}&sha256=${'0'.repeat(64)}`);
    check('verify wrong sha256 -> mismatch', mismatch.status === 200 && mismatch.json?.result === 'mismatch', mismatch.json);
    const noHash = await get(`/v1/registry/verify?asset=${encodeURIComponent('LICENSE/MODEL-X#COMMERCIAL-01')}&sha256=${SEED_SHA256.output}`);
    check('verify asset with no sha256 -> unverifiable', noHash.status === 200 && noHash.json?.result === 'unverifiable', noHash.json);
    const verifyUnknown = await get(`/v1/registry/verify?asset=NOPE&sha256=${SEED_SHA256.output}`);
    check('verify unknown asset -> 404 unverifiable',
      verifyUnknown.status === 404 && verifyUnknown.json?.result === 'unverifiable', verifyUnknown.json);
    const verifyBad = await get('/v1/registry/verify?asset=OUTPUT%23TASK-99120');
    check('verify without sha256 -> 400', verifyBad.status === 400, verifyBad.json);

    const agentAssets = await get('/v1/registry/agents/7F3A/assets');
    check('agent assets 7F3A returns 7', agentAssets.status === 200 && agentAssets.json?.count === 7, agentAssets.json);
    const agentAssetsFull = await get('/v1/registry/agents/AGENT%2F7F3A/assets');
    check('agent assets AGENT/7F3A returns 7', agentAssetsFull.status === 200 && agentAssetsFull.json?.count === 7, agentAssetsFull.json);
    const noAgent = await get('/v1/registry/agents/NOBODY/assets');
    check('agent assets for unknown agent returns 0', noAgent.status === 200 && noAgent.json?.count === 0, noAgent.json);
  } finally {
    api?.kill();
    await rm(dir, { recursive: true, force: true });
  }
  console.log(failures ? `registry-indexer-test: ${failures} FAILURES` : 'registry-indexer-test: all green');
  if (failures) process.exitCode = 1;
}

main().catch((e) => {
  console.error('FAIL: unexpected error', e);
  process.exit(1);
});
