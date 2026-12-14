/**
 * cli-test: checks for the operator CLI (v0.60.0 — webhook dead-letter
 * listing and replay, on top of audit-chain verification and policy
 * read/set v0.52.0 and the v0.51.0 hold workflow: pending / approve /
 * deny).
 *
 *   pnpm test:cli
 *
 * Units (fake transport, no API): arg parsing incl. --flag=value, unknown
 * flags, and missing values; the pending table incl. the empty state, the
 * --agent filter, quorum progress, and destination truncation; approve /
 * deny output for 200 executed, 202 quorum partial / already-counted,
 * 403 roster, 404, 409, 410, and 401; --json passthrough; the key never
 * appearing in output; an unreachable API; usage errors (exit 2); the
 * audit command incl. server-invalid, locally-broken, empty-chain, and
 * malformed-entry cases plus --limit parsing; policy get formatting and
 * policy set read-modify-write incl. every value shape, unknown fields,
 * bad integers, clearing optional fields, and server 400s; dead-letters
 * listing (empty, --resolved, --limit, --json, 401) and replay (single
 * 200/502/404/409, batch clean/partial/empty, usage errors).
 *
 * Integration: boots the real API as a child process (MOCK_RVN=true),
 * then spawns the real CLI binary (`tsx src/cli.ts`) and asserts stdout,
 * stderr, and exit codes for the full hold workflow — pending, approve
 * (executed + txid), deny, re-approve of a resolved hold (409), unknown
 * intent (404), a two-approver quorum hold (202 partial, already-counted,
 * then executed), --json output, and an auth-on leg (keyless 401, a wrong
 * key never echoed, operator key works) — plus audit on a live chain and
 * policy get/set round-tripping a real policy, and a dead-letter leg: an
 * API whose webhook endpoint starts down persists letters, the CLI lists
 * them, a replay while down fails, and once a stub receiver is up
 * `replay --all` drains them (resolved letters then 409 on re-replay).
 *
 * Nothing touches the network: the API is localhost-only.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { parseArgs, runCli, type CliTransport } from '../src/cli/commands.js';
import { makeChainedEntry, type AuditEntry } from '../src/audit.js';

const repo = process.cwd();
const tsx = join(repo, 'node_modules', '.bin', 'tsx');
const cliEntry = join(repo, 'src', 'cli.ts');

const API1_PORT = 3130;
const API2_PORT = 3131;
const API1 = `http://127.0.0.1:${API1_PORT}`;
const API2 = `http://127.0.0.1:${API2_PORT}`;
const API3_PORT = 3132;
const API3 = `http://127.0.0.1:${API3_PORT}`;
const HOOK_PORT = 3199;
const OPERATOR_KEY = 'rvn_operator-testkey-0123456789abcdef';
const STRANGER = 'mtest1stranger000001xxxxxxxxxxxx';
const NOW = Date.now();

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) {
    failures++;
    if (detail !== undefined) console.log('      ', detail);
  }
}

// ================= fake transport =================
type Handler = (method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown) => { status: number; body: unknown };

class FakeTransport implements CliTransport {
  constructor(private handler: Handler) {}
  async get(path: string) {
    return this.handler('GET', path);
  }
  async post(path: string, body: unknown) {
    return this.handler('POST', path, body);
  }
  async put(path: string, body: unknown) {
    return this.handler('PUT', path, body);
  }
}

const HOLD = {
  intent: {
    id: '11111111-2222-3333-4444-555555555555',
    agentId: 'agent-1',
    kind: 'transfer_asset',
    assetName: 'DEMOCOIN',
    qtyBaseUnits: '100',
    destination: STRANGER,
  },
  decision: {
    reasonCodes: ['DESTINATION_NOT_ALLOWLISTED'],
    decidedAtMs: NOW - 1000,
    expiresAtMs: NOW + 55000,
  },
};

const QUORUM_HOLD = {
  intent: {
    id: '22222222-3333-4444-5555-666666666666',
    agentId: 'agent-2',
    kind: 'transfer_asset',
    assetName: 'DEMOCOIN',
    qtyBaseUnits: '100',
    destination: 'mtest1agent2000002xxxxxxxxxxxx',
  },
  decision: {
    reasonCodes: ['QUORUM_REQUIRED'],
    decidedAtMs: NOW - 1000,
    expiresAtMs: NOW + 55000,
    quorumRequired: 2,
    approvals: ['alice'],
    quorumApprovers: ['alice', 'bob', 'carol'],
  },
};

async function main() {
  // ================= arg parsing =================
  const def = parseArgs([], {});
  check('parseArgs defaults: api 127.0.0.1:3001, no key, approver operator',
    def.apiUrl === 'http://127.0.0.1:3001' && def.apiKey === undefined && def.approver === 'operator' && !def.json,
    def);
  const fromEnv = parseArgs([], { RVN_API_URL: 'http://127.0.0.1:9999', RVN_API_KEY: 'rvn_envkey' });
  check('parseArgs picks up RVN_API_URL / RVN_API_KEY from env',
    fromEnv.apiUrl === 'http://127.0.0.1:9999' && fromEnv.apiKey === 'rvn_envkey', fromEnv);
  const flags = parseArgs(['pending', '--api', 'http://x:1', '--json', '--agent', 'agent-9'], {});
  check('parseArgs: flags after the command, --agent captured',
    flags.command === 'pending' && flags.apiUrl === 'http://x:1' && flags.json && flags.agentId === 'agent-9', flags);
  const eq = parseArgs(['--api=http://y:2', '--key=rvn_k', 'approve', 'abc', '--approver=paul'], {});
  check('parseArgs: --flag=value form, approver captured',
    eq.apiUrl === 'http://y:2' && eq.apiKey === 'rvn_k' && eq.command === 'approve' &&
    eq.positionals[0] === 'abc' && eq.approver === 'paul', eq);
  check('parseArgs: unknown flag is an error',
    parseArgs(['pending', '--bogus'], {}).error === 'unknown flag --bogus');
  check('parseArgs: short unknown flag is an error',
    parseArgs(['-x'], {}).error === 'unknown flag -x');
  check('parseArgs: --api without a value is an error',
    parseArgs(['--api'], {}).error === '--api needs a value');
  check('parseArgs: --help maps to the help command',
    parseArgs(['--help'], {}).command === 'help');

  const empty = new FakeTransport(() => ({ status: 200, body: { pending: [] } }));
  const noArgs = await runCli(empty, [], {});
  check('no args prints help, exit 0', noArgs.exitCode === 0 && noArgs.stdout.includes('Usage:'), noArgs);
  const unknownCmd = await runCli(empty, ['frobnicate'], {});
  check('unknown command: exit 2, names the command',
    unknownCmd.exitCode === 2 && unknownCmd.stderr.includes('unknown command frobnicate'), unknownCmd);
  const flagErr = await runCli(empty, ['pending', '--bogus'], {});
  check('unknown flag: exit 2', flagErr.exitCode === 2 && flagErr.stderr.includes('unknown flag --bogus'), flagErr);

  // ================= pending (fake) =================
  const pendingEmpty = await runCli(empty, ['pending'], {});
  check('pending empty: "No pending holds.", exit 0',
    pendingEmpty.exitCode === 0 && pendingEmpty.stdout.trim() === 'No pending holds.', pendingEmpty);
  const oneHold = new FakeTransport(() => ({ status: 200, body: { pending: [HOLD] } }));
  const listed = await runCli(oneHold, ['pending'], {});
  check('pending lists one hold: id, agent, kind, asset, qty, reason, expiry',
    listed.exitCode === 0 &&
    listed.stdout.includes('1 pending hold(s):') &&
    listed.stdout.includes(HOLD.intent.id) &&
    listed.stdout.includes('agent-1') &&
    listed.stdout.includes('transfer_asset') &&
    listed.stdout.includes('DEMOCOIN') &&
    listed.stdout.includes('100') &&
    listed.stdout.includes('DESTINATION_NOT_ALLOWLISTED') &&
    listed.stdout.includes('expires in '),
    listed);
  check('pending truncates a long destination with an ellipsis',
    listed.stdout.includes('mtest1stranger000001xxx…'), listed);
  const twoHolds = new FakeTransport(() => ({ status: 200, body: { pending: [HOLD, QUORUM_HOLD] } }));
  const filtered = await runCli(twoHolds, ['pending', '--agent', 'agent-2'], {});
  check('pending --agent filters locally to that agent only',
    filtered.exitCode === 0 &&
    filtered.stdout.includes('1 pending hold(s):') &&
    filtered.stdout.includes(QUORUM_HOLD.intent.id) &&
    !filtered.stdout.includes(HOLD.intent.id),
    filtered);
  const quorumListed = await runCli(twoHolds, ['pending', '--agent', 'agent-2'], {});
  check('pending shows quorum progress as n/N of M',
    quorumListed.stdout.includes('quorum 1/2 of 3'), quorumListed);
  const jsonListed = await runCli(twoHolds, ['pending', '--json'], {});
  const jsonParsed = JSON.parse(jsonListed.stdout) as { pending: unknown[] };
  check('pending --json prints the raw response as JSON',
    jsonListed.exitCode === 0 && Array.isArray(jsonParsed.pending) && jsonParsed.pending.length === 2,
    jsonListed);
  const authFail = new FakeTransport(() => ({ status: 401, body: { error: 'missing or invalid api key' } }));
  const denied = await runCli(authFail, ['pending'], { RVN_API_KEY: 'rvn_secret-test-key' });
  check('pending 401: exit 1, auth hint, key never echoed',
    denied.exitCode === 1 &&
    denied.stderr.includes('authentication failed (401)') &&
    !denied.stdout.includes('rvn_secret-test-key') &&
    !denied.stderr.includes('rvn_secret-test-key'),
    denied);
  const down = new FakeTransport(() => {
    throw new Error('could not reach the API at http://127.0.0.1:9 (fetch failed)');
  });
  const unreachable = await runCli(down, ['pending'], {});
  check('unreachable API: exit 1, names the URL',
    unreachable.exitCode === 1 && unreachable.stderr.includes('could not reach the API'), unreachable);
  const oddStatus = new FakeTransport(() => ({ status: 500, body: { error: 'boom' } }));
  const serverErr = await runCli(oddStatus, ['pending'], {});
  check('pending 500 surfaces the API error text',
    serverErr.exitCode === 1 && serverErr.stderr.trim() === 'error: boom', serverErr);

  // ================= approve / deny (fake) =================
  const executed = new FakeTransport(() => ({ status: 200, body: { intent: HOLD.intent, txid: 'tx-abc', mock: true } }));
  const approved = await runCli(executed, ['approve', HOLD.intent.id], {});
  check('approve 200: executed with txid, exit 0',
    approved.exitCode === 0 && approved.stdout.trim() === `approved ${HOLD.intent.id}: executed, txid tx-abc`,
    approved);
  const noTxid = new FakeTransport(() => ({ status: 200, body: { intent: HOLD.intent } }));
  const approvedNoTxid = await runCli(noTxid, ['approve', HOLD.intent.id], {});
  check('approve 200 without a txid still reads as executed',
    approvedNoTxid.stdout.trim() === `approved ${HOLD.intent.id}: executed`, approvedNoTxid);
  const partial = new FakeTransport(() => ({
    status: 202,
    body: { intent: QUORUM_HOLD.intent, approvalsReceived: 1, approvalsRequired: 2, approversTotal: 3 },
  }));
  const partialOut = await runCli(partial, ['approve', QUORUM_HOLD.intent.id, '--approver', 'alice'], {});
  check('approve 202 partial: 1/2 of 3, waiting for 1 more, exit 0',
    partialOut.exitCode === 0 &&
    partialOut.stdout.trim() === `approval recorded for ${QUORUM_HOLD.intent.id}: 1/2 of 3 — waiting for 1 more approver(s)`,
    partialOut);
  const counted = new FakeTransport(() => ({
    status: 202,
    body: { intent: QUORUM_HOLD.intent, alreadyCounted: true, approvalsReceived: 1, approvalsRequired: 2, approversTotal: 3 },
  }));
  const countedOut = await runCli(counted, ['approve', QUORUM_HOLD.intent.id, '--approver', 'alice'], {});
  check('approve 202 already-counted: names it, count unchanged, exit 0',
    countedOut.exitCode === 0 &&
    countedOut.stdout.trim() === `approval already recorded for ${QUORUM_HOLD.intent.id}: 1/2 of 3`,
    countedOut);
  const roster = new FakeTransport(() => ({
    status: 403,
    body: { error: 'approver mallory is not on the quorum roster', approvalsReceived: 1, approvalsRequired: 2, approversTotal: 3 },
  }));
  const rosterOut = await runCli(roster, ['approve', QUORUM_HOLD.intent.id, '--approver', 'mallory'], {});
  check('approve 403 roster: error + progress, exit 1',
    rosterOut.exitCode === 1 &&
    rosterOut.stderr.trim() === 'error: approver mallory is not on the quorum roster 1/2 of 3',
    rosterOut);
  const notFound = new FakeTransport(() => ({ status: 404, body: { error: 'unknown intent' } }));
  const missing = await runCli(notFound, ['approve', 'nope'], {});
  check('approve 404: "unknown intent", exit 1',
    missing.exitCode === 1 && missing.stderr.trim() === 'error: unknown intent nope', missing);
  const conflict = new FakeTransport(() => ({ status: 409, body: { error: 'intent is DENY, not pending approval' } }));
  const gone = await runCli(conflict, ['approve', HOLD.intent.id], {});
  check('approve 409: surfaces the server error, exit 1',
    gone.exitCode === 1 && gone.stderr.trim() === 'error: intent is DENY, not pending approval', gone);
  const expired = new FakeTransport(() => ({ status: 410, body: { error: 'decision expired — submit a new intent' } }));
  const stale = await runCli(expired, ['approve', HOLD.intent.id], {});
  check('approve 410: surfaces the expiry error, exit 1',
    stale.exitCode === 1 && stale.stderr.trim() === 'error: decision expired — submit a new intent', stale);
  const approveJson = await runCli(executed, ['approve', HOLD.intent.id, '--json'], {});
  check('approve --json prints the raw body',
    approveJson.exitCode === 0 && JSON.parse(approveJson.stdout).txid === 'tx-abc', approveJson);
  const deniedFake = new FakeTransport(() => ({ status: 200, body: { intent: HOLD.intent, denied: true, approver: 'paul' } }));
  const deniedOut = await runCli(deniedFake, ['deny', HOLD.intent.id, '--approver', 'paul'], {});
  check('deny 200: names the id and approver, exit 0',
    deniedOut.exitCode === 0 && deniedOut.stdout.trim() === `denied ${HOLD.intent.id} by paul`, deniedOut);
  const noId = await runCli(executed, ['approve'], {});
  check('approve with no id: exit 2', noId.exitCode === 2 && noId.stderr.includes('approve needs an intent id'), noId);
  const twoIds = await runCli(executed, ['approve', 'a', 'b'], {});
  check('approve with two ids: exit 2', twoIds.exitCode === 2 && twoIds.stderr.includes('exactly one intent id'), twoIds);

  // ================= audit (fake) =================
  const e1 = makeChainedEntry(undefined, 'DECISION', 'i1', 'agent-1', { kind: 'ALLOW' }, 1000);
  const e2 = makeChainedEntry(e1, 'EXECUTION_SKIPPED', 'i1', 'agent-1', { txid: 'tx-1' }, 1001);
  const e3 = makeChainedEntry(e2, 'DECISION', 'i2', 'agent-2', { kind: 'DENY' }, 1002);
  // The API serves the tail newest-first; the CLI reverses it to verify.
  const chainBody = { chainValid: true, entries: [e3, e2, e1] };
  check('parseArgs: --limit=10 captured', parseArgs(['audit', '--limit=10'], {}).limit === 10);
  check('parseArgs: --limit 0 is an error', parseArgs(['audit', '--limit', '0'], {}).error === '--limit needs an integer 1..500');
  check('parseArgs: --limit abc is an error', parseArgs(['audit', '--limit', 'abc'], {}).error === '--limit needs an integer 1..500');
  check('parseArgs: --limit 501 is an error', parseArgs(['audit', '--limit', '501'], {}).error === '--limit needs an integer 1..500');
  let seenPath = '';
  const auditOk = new FakeTransport((method, path) => {
    seenPath = path;
    return { status: 200, body: chainBody };
  });
  const audited = await runCli(auditOk, ['audit'], {});
  check('audit valid chain: seq range + head hash, exit 0',
    audited.exitCode === 0 &&
    audited.stdout.trim() === `audit chain valid: 3 entries (seq 0–2), head ${e3.hash.slice(0, 12)}…`,
    audited);
  check('audit defaults to limit=50', seenPath === '/v1/audit?limit=50', seenPath);
  const auditLimited = await runCli(auditOk, ['audit', '--limit', '7'], {});
  check('audit --limit reaches the API as limit=7',
    auditLimited.exitCode === 0 && seenPath === '/v1/audit?limit=7', seenPath);
  const auditJson = await runCli(auditOk, ['audit', '--json'], {});
  const auditParsed = JSON.parse(auditJson.stdout) as { chainValid: boolean; localValid: boolean; localBrokenSeq: number; entries: unknown[] };
  check('audit --json: server + local verdicts, entries as served',
    auditJson.exitCode === 0 && auditParsed.chainValid === true && auditParsed.localValid === true &&
    auditParsed.localBrokenSeq === -1 && auditParsed.entries.length === 3,
    auditJson);
  const serverBad = new FakeTransport(() => ({ status: 200, body: { chainValid: false, entries: [e3, e2, e1] } }));
  const serverBadOut = await runCli(serverBad, ['audit'], {});
  check('audit server-invalid: exit 1, names the server verdict',
    serverBadOut.exitCode === 1 && serverBadOut.stderr.includes('INVALID (server verdict)'), serverBadOut);
  const tampered = { ...e2, hash: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef' };
  const localBad = new FakeTransport(() => ({ status: 200, body: { chainValid: true, entries: [e3, tampered, e1] } }));
  const localBadOut = await runCli(localBad, ['audit'], {});
  check('audit locally-broken: exit 1, names the broken seq',
    localBadOut.exitCode === 1 &&
    localBadOut.stderr.includes('INVALID (local recompute)') &&
    localBadOut.stderr.includes('first broken seq 1'),
    localBadOut);
  const emptyChain = new FakeTransport(() => ({ status: 200, body: { chainValid: true, entries: [] } }));
  const emptyAudited = await runCli(emptyChain, ['audit'], {});
  check('audit empty chain: valid, 0 entries, exit 0',
    emptyAudited.exitCode === 0 && emptyAudited.stdout.trim() === 'audit chain valid: 0 entries', emptyAudited);
  const malformed = new FakeTransport(() => ({ status: 200, body: { chainValid: true, entries: [{ seq: 0 }] } }));
  const malformedOut = await runCli(malformed, ['audit'], {});
  check('audit malformed entry: exit 1, says so',
    malformedOut.exitCode === 1 && malformedOut.stderr.includes('malformed audit entries'), malformedOut);
  const auditErr = new FakeTransport(() => ({ status: 500, body: { error: 'audit store down' } }));
  const auditErrOut = await runCli(auditErr, ['audit'], {});
  check('audit 500 surfaces the API error text',
    auditErrOut.exitCode === 1 && auditErrOut.stderr.trim() === 'error: audit store down', auditErrOut);

  // ================= policy get / set (fake) =================
  const BASE_POLICY = {
    version: 1,
    agentId: 'agent-1',
    maxIssueQtyBaseUnits: '100000000000',
    approvalAboveIssueQtyBaseUnits: '10000000000',
    dailyIssueBudgetBaseUnits: '500000000000',
    maxTransferQtyBaseUnits: '100000000000',
    approvalAboveTransferQtyBaseUnits: '10000000000',
    allowedDestinations: ['mtest1wallet0000001xxxxxxxxxxxx'],
    blockedDestinations: [],
    assetNamePattern: '^[A-Z0-9._]{3,30}$',
    decisionTtlSeconds: 60,
    rateLimitMaxOps: 10,
    rateLimitWindowSeconds: 3600,
  };
  const policyGet = new FakeTransport(() => ({ status: 200, body: BASE_POLICY }));
  const got = await runCli(policyGet, ['policy', 'get', 'agent-1'], {});
  check('policy get: agent, caps, TTL, destinations, exit 0',
    got.exitCode === 0 &&
    got.stdout.includes('agent: agent-1') &&
    got.stdout.includes('maxIssueQtyBaseUnits: 100000000000') &&
    got.stdout.includes('decisionTtlSeconds: 60') &&
    got.stdout.includes('allowedDestinations: mtest1wallet0000001xxxxxxxxxxxx') &&
    got.stdout.includes('rateLimitMaxOps: 10'),
    got);
  const gotJson = await runCli(policyGet, ['policy', 'get', 'agent-1', '--json'], {});
  check('policy get --json prints the raw policy',
    gotJson.exitCode === 0 && (JSON.parse(gotJson.stdout) as { agentId: string }).agentId === 'agent-1', gotJson);
  const policy404 = new FakeTransport(() => ({ status: 404, body: { error: 'no such policy' } }));
  const got404 = await runCli(policy404, ['policy', 'get', 'agent-9'], {});
  check('policy get 404: exit 1, surfaces the error',
    got404.exitCode === 1 && got404.stderr.trim() === 'error: no such policy', got404);

  // A stateful fake: GET returns the base policy, PUT captures the body.
  let putBody: unknown;
  let putPath = '';
  const policySetFake = new FakeTransport((method, path, body) => {
    if (method === 'GET') return { status: 200, body: BASE_POLICY };
    putPath = path;
    putBody = body;
    return { status: 200, body };
  });
  const setOut = await runCli(policySetFake, ['policy', 'set', 'agent-1', 'decisionTtlSeconds=300', 'allowedDestinations=a1,a2'], {});
  const merged = putBody as Record<string, unknown>;
  check('policy set: GET then PUT with the merged policy, changed fields named',
    setOut.exitCode === 0 &&
    putPath === '/v1/policies/agent-1' &&
    merged.decisionTtlSeconds === 300 &&
    Array.isArray(merged.allowedDestinations) &&
    (merged.allowedDestinations as string[]).join(',') === 'a1,a2' &&
    merged.maxIssueQtyBaseUnits === '100000000000' &&
    merged.version === 1 &&
    merged.agentId === 'agent-1' &&
    setOut.stdout.includes('policy updated for agent-1:') &&
    setOut.stdout.includes('decisionTtlSeconds: 300') &&
    setOut.stdout.includes('allowedDestinations: a1, a2'),
    { setOut, putBody });
  const setJson = await runCli(policySetFake, ['policy', 'set', 'agent-1', 'decisionTtlSeconds=120', '--json'], {});
  check('policy set --json prints the PUT response',
    setJson.exitCode === 0 && (JSON.parse(setJson.stdout) as { decisionTtlSeconds: number }).decisionTtlSeconds === 120,
    setJson);
  const setBadField = await runCli(policySetFake, ['policy', 'set', 'agent-1', 'bogus=1'], {});
  check('policy set unknown field: exit 2, names the field',
    setBadField.exitCode === 2 && setBadField.stderr.includes('unknown policy field bogus'), setBadField);
  const setBadInt = await runCli(policySetFake, ['policy', 'set', 'agent-1', 'decisionTtlSeconds=abc'], {});
  check('policy set non-integer number: exit 2',
    setBadInt.exitCode === 2 && setBadInt.stderr.includes('needs an integer'), setBadInt);
  const setNoEq = await runCli(policySetFake, ['policy', 'set', 'agent-1', 'decisionTtlSeconds'], {});
  check('policy set without field=value: exit 2',
    setNoEq.exitCode === 2 && setNoEq.stderr.includes('needs field=value'), setNoEq);
  const setNone = await runCli(policySetFake, ['policy', 'set', 'agent-1'], {});
  check('policy set with no overrides: exit 2',
    setNone.exitCode === 2 && setNone.stderr.includes('at least one field=value'), setNone);
  const setClear = await runCli(policySetFake, ['policy', 'set', 'agent-1', 'rateLimitMaxOps='], {});
  check('policy set with an empty value clears the optional field',
    setClear.exitCode === 0 &&
    !('rateLimitMaxOps' in (putBody as Record<string, unknown>)) &&
    setClear.stdout.includes('rateLimitMaxOps: (cleared)'),
    { setClear, putBody });
  const setClearRequired = await runCli(policySetFake, ['policy', 'set', 'agent-1', 'decisionTtlSeconds='], {});
  check('policy set cannot clear a required field: exit 2',
    setClearRequired.exitCode === 2 && setClearRequired.stderr.includes('cannot be cleared'), setClearRequired);
  const setJsonArray = await runCli(policySetFake, ['policy', 'set', 'agent-1', 'allowedDestinations=["x","y"]'], {});
  check('policy set accepts a JSON array for a list field',
    setJsonArray.exitCode === 0 &&
    JSON.stringify((putBody as Record<string, unknown>).allowedDestinations) === '["x","y"]',
    putBody);
  const setKindLimits = await runCli(policySetFake, ['policy', 'set', 'agent-1', 'rateLimitKindLimits={"transfer_asset":{"maxOps":5,"windowSeconds":60}}'], {});
  check('policy set accepts a JSON object for rateLimitKindLimits',
    setKindLimits.exitCode === 0 &&
    JSON.stringify((putBody as Record<string, unknown>).rateLimitKindLimits) ===
      '{"transfer_asset":{"maxOps":5,"windowSeconds":60}}',
    putBody);
  const setBadJson = await runCli(policySetFake, ['policy', 'set', 'agent-1', 'allowedDestinations=[1,2]'], {});
  check('policy set rejects a non-string JSON array: exit 2',
    setBadJson.exitCode === 2 && setBadJson.stderr.includes('array of strings'), setBadJson);
  const put400 = new FakeTransport((method) =>
    method === 'GET'
      ? { status: 200, body: BASE_POLICY }
      : { status: 400, body: { error: 'assetNamePattern is not a valid regex' } },
  );
  const set400 = await runCli(put400, ['policy', 'set', 'agent-1', 'assetNamePattern=['], {});
  check('policy set PUT 400: exit 1, surfaces the server error',
    set400.exitCode === 1 && set400.stderr.trim() === 'error: assetNamePattern is not a valid regex', set400);
  const noSub = await runCli(policyGet, ['policy'], {});
  check('policy with no subcommand: exit 2', noSub.exitCode === 2 && noSub.stderr.includes('policy needs get or set'), noSub);
  const badSub = await runCli(policyGet, ['policy', 'frobnicate', 'agent-1'], {});
  check('policy with a bad subcommand: exit 2', badSub.exitCode === 2 && badSub.stderr.includes('policy needs get or set'), badSub);
  const noAgent = await runCli(policyGet, ['policy', 'get'], {});
  check('policy get with no agent: exit 2', noAgent.exitCode === 2 && noAgent.stderr.includes('needs an agent id'), noAgent);
  const extraPos = await runCli(policyGet, ['policy', 'get', 'agent-1', 'extra'], {});
  check('policy get with an extra positional: exit 2',
    extraPos.exitCode === 2 && extraPos.stderr.includes('exactly one agent id'), extraPos);


  // ================= dead letters / replay (fake) =================
  const LETTER = {
    id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    event: 'intent.executed',
    endpoint: 'http://127.0.0.1:9999/hook',
    payload: { agentId: 'agent-1', intentId: '11111111-2222-3333-4444-555555555555' },
    attempts: 2,
    lastError: 'HTTP 500',
    createdAtMs: NOW - 60000,
    updatedAtMs: NOW - 60000,
    replayCount: 0,
  };
  const RESOLVED_LETTER = { ...LETTER, id: 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff', resolvedAtMs: NOW - 30000, replayCount: 1 };
  check('parseArgs: --resolved / --all captured',
    parseArgs(['dead-letters', '--resolved'], {}).resolved === true &&
    parseArgs(['replay', '--all'], {}).all === true);
  let dlPath = '';
  const dlFake = new FakeTransport((method, path) => {
    dlPath = path;
    return { status: 200, body: { deadLetters: [LETTER], pending: 1 } };
  });
  const dlListed = await runCli(dlFake, ['dead-letters'], {});
  check('dead-letters lists a pending letter: id, event, endpoint, agent, attempts, last error',
    dlListed.exitCode === 0 &&
    dlPath === '/v1/webhooks/dead-letters?limit=50' &&
    dlListed.stdout.includes('1 dead letter(s) shown, 1 pending:') &&
    dlListed.stdout.includes(LETTER.id) &&
    dlListed.stdout.includes('intent.executed') &&
    dlListed.stdout.includes('agent agent-1') &&
    dlListed.stdout.includes('attempts 2') &&
    dlListed.stdout.includes('pending for ') &&
    dlListed.stdout.includes('last error: HTTP 500'),
    dlListed);
  const dlResolved = new FakeTransport((method, path) => {
    dlPath = path;
    return { status: 200, body: { deadLetters: [RESOLVED_LETTER], pending: 0 } };
  });
  const dlResolvedOut = await runCli(dlResolved, ['dead-letters', '--resolved', '--limit', '5'], {});
  check('dead-letters --resolved --limit 5: query carries both, resolved state shown',
    dlResolvedOut.exitCode === 0 &&
    dlPath === '/v1/webhooks/dead-letters?limit=5&includeResolved=true' &&
    dlResolvedOut.stdout.includes('resolved ') &&
    dlResolvedOut.stdout.includes('replays 1'),
    { dlResolvedOut, dlPath });
  const dlEmpty = new FakeTransport(() => ({ status: 200, body: { deadLetters: [], pending: 0 } }));
  const dlEmptyOut = await runCli(dlEmpty, ['dead-letters'], {});
  check('dead-letters empty: "No pending dead letters.", exit 0',
    dlEmptyOut.exitCode === 0 && dlEmptyOut.stdout.trim() === 'No pending dead letters.', dlEmptyOut);
  const dlEmptyResolved = await runCli(dlEmpty, ['dead-letters', '--resolved'], {});
  check('dead-letters --resolved empty: "No dead letters.", exit 0',
    dlEmptyResolved.exitCode === 0 && dlEmptyResolved.stdout.trim() === 'No dead letters.', dlEmptyResolved);
  const dlJson = await runCli(dlFake, ['dead-letters', '--json'], {});
  check('dead-letters --json prints the raw body',
    dlJson.exitCode === 0 && (JSON.parse(dlJson.stdout) as { pending: number }).pending === 1, dlJson);
  const dl401 = await runCli(authFail, ['dead-letters'], {});
  check('dead-letters 401: exit 1, auth hint',
    dl401.exitCode === 1 && dl401.stderr.includes('authentication failed (401)'), dl401);
  const dlPositional = await runCli(dlFake, ['dead-letters', 'extra'], {});
  check('dead-letters with a positional: exit 2',
    dlPositional.exitCode === 2 && dlPositional.stderr.includes('takes no arguments'), dlPositional);

  let replayPath = '';
  let replayBody: unknown;
  const replayOk = new FakeTransport((method, path, body) => {
    replayPath = path;
    replayBody = body;
    return { status: 200, body: { delivered: true, attempts: 3, deadLetter: { ...LETTER, resolvedAtMs: NOW } } };
  });
  const replayed = await runCli(replayOk, ['replay', LETTER.id], {});
  check('replay <id> 200: delivered to the endpoint with attempts, exit 0',
    replayed.exitCode === 0 &&
    replayPath === `/v1/webhooks/dead-letters/${LETTER.id}/replay` &&
    JSON.stringify(replayBody) === '{}' &&
    replayed.stdout.trim() ===
      `replayed ${LETTER.id}: intent.executed delivered to http://127.0.0.1:9999/hook (attempts 3)`,
    replayed);
  const replayJson = await runCli(replayOk, ['replay', LETTER.id, '--json'], {});
  check('replay <id> --json prints the raw body',
    replayJson.exitCode === 0 && (JSON.parse(replayJson.stdout) as { delivered: boolean }).delivered === true,
    replayJson);
  const replay502 = new FakeTransport(() => ({
    status: 502,
    body: { error: 'endpoint still did not accept the event: HTTP 500', delivered: false, attempts: 4, deadLetter: LETTER },
  }));
  const replayFailed = await runCli(replay502, ['replay', LETTER.id], {});
  check('replay <id> 502: exit 1, still pending with attempts named',
    replayFailed.exitCode === 1 &&
    replayFailed.stderr.includes('still did not accept') &&
    replayFailed.stderr.includes('(attempts 4, still pending)'),
    replayFailed);
  const replay404 = new FakeTransport(() => ({ status: 404, body: { error: 'unknown dead letter' } }));
  const replayMissing = await runCli(replay404, ['replay', 'nope'], {});
  check('replay 404: "unknown dead letter", exit 1',
    replayMissing.exitCode === 1 && replayMissing.stderr.trim() === 'error: unknown dead letter nope', replayMissing);
  const replay409 = new FakeTransport(() => ({ status: 409, body: { error: 'dead letter already resolved — the event landed' } }));
  const replayResolved = await runCli(replay409, ['replay', LETTER.id], {});
  check('replay 409: already resolved, exit 1',
    replayResolved.exitCode === 1 && replayResolved.stderr.includes('already resolved'), replayResolved);
  const replay403 = new FakeTransport(() => ({ status: 403, body: { error: "cannot replay another agent's dead letter" } }));
  const replayForeign = await runCli(replay403, ['replay', LETTER.id], {});
  check('replay 403: surfaces the server error, exit 1',
    replayForeign.exitCode === 1 && replayForeign.stderr.includes("another agent's dead letter"), replayForeign);

  const batchOk = new FakeTransport((method, path, body) => {
    replayPath = path;
    replayBody = body;
    return {
      status: 200,
      body: {
        attempted: 2, delivered: 2, failed: 0, moreMayRemain: false, pending: 0,
        results: [
          { id: LETTER.id, event: 'intent.decided', endpoint: LETTER.endpoint, ok: true, attempts: 3 },
          { id: RESOLVED_LETTER.id, event: 'intent.executed', endpoint: LETTER.endpoint, ok: true, attempts: 3 },
        ],
      },
    };
  });
  const batchOut = await runCli(batchOk, ['replay', '--all', '--limit', '10'], {});
  check('replay --all --limit 10: batch route + limit body, summary + lines, exit 0',
    batchOut.exitCode === 0 &&
    replayPath === '/v1/webhooks/dead-letters/replay' &&
    JSON.stringify(replayBody) === '{"limit":10}' &&
    batchOut.stdout.includes('replayed 2: 2 delivered, 0 failed, 0 pending') &&
    batchOut.stdout.includes(`delivered ${LETTER.id}`),
    batchOut);
  const batchPartial = new FakeTransport(() => ({
    status: 200,
    body: {
      attempted: 2, delivered: 1, failed: 1, moreMayRemain: true, pending: 3,
      results: [
        { id: LETTER.id, event: 'intent.decided', endpoint: LETTER.endpoint, ok: true, attempts: 3 },
        { id: RESOLVED_LETTER.id, event: 'intent.executed', endpoint: LETTER.endpoint, ok: false, attempts: 4, error: 'HTTP 500' },
      ],
    },
  }));
  const batchPartialOut = await runCli(batchPartial, ['replay', '--all'], {});
  check('replay --all partial: FAILED line, more-may-remain, exit 1',
    batchPartialOut.exitCode === 1 &&
    batchPartialOut.stdout.includes('replayed 2: 1 delivered, 1 failed, 3 pending (more may remain — run again)') &&
    batchPartialOut.stdout.includes(`FAILED ${RESOLVED_LETTER.id}`) &&
    batchPartialOut.stdout.includes('HTTP 500'),
    batchPartialOut);
  const batchPartialJson = await runCli(batchPartial, ['replay', '--all', '--json'], {});
  check('replay --all --json partial: raw body on stdout, still exit 1',
    batchPartialJson.exitCode === 1 &&
    (JSON.parse(batchPartialJson.stdout) as { failed: number }).failed === 1,
    batchPartialJson);
  const batchEmpty = new FakeTransport(() => ({
    status: 200,
    body: { attempted: 0, delivered: 0, failed: 0, moreMayRemain: false, pending: 0, results: [] },
  }));
  const batchEmptyOut = await runCli(batchEmpty, ['replay', '--all'], {});
  check('replay --all with nothing pending: says so, exit 0',
    batchEmptyOut.exitCode === 0 && batchEmptyOut.stdout.trim() === 'No pending dead letters to replay.',
    batchEmptyOut);
  const replayNoId = await runCli(replayOk, ['replay'], {});
  check('replay with no id and no --all: exit 2',
    replayNoId.exitCode === 2 && replayNoId.stderr.includes('needs a dead-letter id or --all'), replayNoId);
  const replayBoth = await runCli(replayOk, ['replay', LETTER.id, '--all'], {});
  check('replay with id and --all: exit 2',
    replayBoth.exitCode === 2 && replayBoth.stderr.includes('not both'), replayBoth);
  const replayTwo = await runCli(replayOk, ['replay', 'a', 'b'], {});
  check('replay with two ids: exit 2',
    replayTwo.exitCode === 2 && replayTwo.stderr.includes('exactly one dead-letter id'), replayTwo);
  const replayLimitId = await runCli(replayOk, ['replay', LETTER.id, '--limit', '5'], {});
  check('replay <id> with --limit: exit 2',
    replayLimitId.exitCode === 2 && replayLimitId.stderr.includes('--limit only applies to replay --all'),
    replayLimitId);
  const replayLimitBig = await runCli(replayOk, ['replay', '--all', '--limit', '201'], {});
  check('replay --all --limit 201: exit 2',
    replayLimitBig.exitCode === 2 && replayLimitBig.stderr.includes('1..200'), replayLimitBig);

  // ================= booted-API integration =================
  let child1: ChildProcess | undefined;
  let child2: ChildProcess | undefined;
  let child3: ChildProcess | undefined;
  let receiver: Server | undefined;
  try {
    child1 = await bootApi(API1_PORT);

    const cli = (args: string[], env: Record<string, string> = {}) => runCliBin(args, env);

    const emptyCli = await cli(['--api', API1, 'pending']);
    check('CLI pending on a fresh API: no holds, exit 0',
      emptyCli.code === 0 && emptyCli.stdout.trim() === 'No pending holds.', emptyCli);

    // The demo's flow: allowlist the agent's own wallet address, issue,
    // then transfer to a stranger — that transfer holds.
    const address = (await get(API1, '/v1/wallet/address/agent-1')).json?.address as string;
    check('agent-1 wallet address provisioned', typeof address === 'string' && address.length > 0, address);
    const basePolicy = await get(API1, '/v1/policies/agent-1');
    const putPolicy = await put(API1, '/v1/policies/agent-1', {
      ...basePolicy.json, agentId: 'agent-1', allowedDestinations: [address],
    });
    check('policy updated to allowlist the provisioned address', putPolicy.status === 200, putPolicy);
    const issued = await post(API1, '/v1/assets/issue', { name: 'DEMOCOIN', qty: '1000', toAddress: address });
    check('API issue ALLOWs', issued.status === 200 && issued.json?.decision?.kind === 'ALLOW', issued);
    const held = await post(API1, '/v1/assets/transfer', {
      agentId: 'agent-1', assetName: 'DEMOCOIN', qty: '100', destination: STRANGER,
    });
    check('API transfer holds for approval', held.status === 202, held);
    const holdId = held.json?.intent?.id as string;

    const listedCli = await cli(['--api', API1, 'pending']);
    check('CLI pending lists the real hold with its reason',
      listedCli.code === 0 &&
      listedCli.stdout.includes(holdId) &&
      listedCli.stdout.includes('transfer_asset') &&
      listedCli.stdout.includes('DESTINATION_NOT_ALLOWLISTED'),
      listedCli);
    const jsonCli = await cli(['--api', API1, 'pending', '--json']);
    const jsonBody = JSON.parse(jsonCli.stdout) as { pending: Array<{ intent: { id: string } }> };
    check('CLI pending --json parses, one hold with the real id',
      jsonCli.code === 0 && jsonBody.pending.length === 1 && jsonBody.pending[0]?.intent.id === holdId,
      jsonCli);

    const approvedCli = await cli(['--api', API1, 'approve', holdId]);
    check('CLI approve executes the hold, names the txid, exit 0',
      approvedCli.code === 0 &&
      approvedCli.stdout.includes(`approved ${holdId}: executed, txid `),
      approvedCli);
    const afterApprove = await cli(['--api', API1, 'pending']);
    check('CLI pending is empty after the approve',
      afterApprove.code === 0 && afterApprove.stdout.trim() === 'No pending holds.', afterApprove);
    const reapprove = await cli(['--api', API1, 'approve', holdId]);
    check('CLI approve of a resolved hold: 409, exit 1',
      reapprove.code === 1 && reapprove.stderr.includes('not pending approval'), reapprove);
    const unknownCli = await cli(['--api', API1, 'approve', 'no-such-intent']);
    check('CLI approve of an unknown intent: 404, exit 1',
      unknownCli.code === 1 && unknownCli.stderr.includes('unknown intent no-such-intent'), unknownCli);

    // Deny path: a second hold, denied by a named approver.
    const held2 = await post(API1, '/v1/assets/transfer', {
      agentId: 'agent-1', assetName: 'DEMOCOIN', qty: '100', destination: STRANGER,
    });
    const hold2Id = held2.json?.intent?.id as string;
    check('second transfer holds for approval', held2.status === 202, held2);
    const deniedCli = await cli(['--api', API1, 'deny', hold2Id, '--approver', 'paul']);
    check('CLI deny ends the hold, names the approver, exit 0',
      deniedCli.code === 0 && deniedCli.stdout.trim() === `denied ${hold2Id} by paul`, deniedCli);

    // Quorum leg: agent-2, a transfer above the quorum threshold to its
    // own (allowlisted) address holds with QUORUM_REQUIRED, 2 of 3.
    const address2 = (await get(API1, '/v1/wallet/address/agent-2')).json?.address as string;
    const basePolicy2 = await get(API1, '/v1/policies/agent-2');
    const putPolicy2 = await put(API1, '/v1/policies/agent-2', {
      ...basePolicy2.json,
      agentId: 'agent-2',
      allowedDestinations: [address2],
      quorumApprovals: 2,
      quorumAboveTransferQtyBaseUnits: '50',
      quorumApprovers: ['alice', 'bob', 'carol'],
    });
    check('agent-2 policy updated with a 2-of-3 quorum', putPolicy2.status === 200, putPolicy2);
    const issued2 = await post(API1, '/v1/assets/issue', { agentId: 'agent-2', name: 'QUORUMCOIN', qty: '1000', toAddress: address2 });
    check('agent-2 issue ALLOWs (its own asset, its own wallet)',
      issued2.status === 200 && issued2.json?.decision?.kind === 'ALLOW', issued2);
    const heldQ = await post(API1, '/v1/assets/transfer', {
      agentId: 'agent-2', assetName: 'QUORUMCOIN', qty: '100', destination: address2,
    });
    check('agent-2 transfer holds on QUORUM_REQUIRED', heldQ.status === 202, heldQ);
    const holdQId = heldQ.json?.intent?.id as string;
    const quorumPending = await cli(['--api', API1, 'pending', '--agent', 'agent-2']);
    check('CLI pending shows the quorum hold as 0/2 of 3',
      quorumPending.code === 0 &&
      quorumPending.stdout.includes(holdQId) &&
      quorumPending.stdout.includes('QUORUM_REQUIRED') &&
      quorumPending.stdout.includes('quorum 0/2 of 3'),
      quorumPending);
    const firstApprove = await cli(['--api', API1, 'approve', holdQId, '--approver', 'alice']);
    check('CLI approve (alice): 202 partial, 1/2 of 3, exit 0',
      firstApprove.code === 0 &&
      firstApprove.stdout.trim() === `approval recorded for ${holdQId}: 1/2 of 3 — waiting for 1 more approver(s)`,
      firstApprove);
    const repeatApprove = await cli(['--api', API1, 'approve', holdQId, '--approver', 'alice']);
    check('CLI approve (alice again): already counted, 1/2 of 3, exit 0',
      repeatApprove.code === 0 &&
      repeatApprove.stdout.trim() === `approval already recorded for ${holdQId}: 1/2 of 3`,
      repeatApprove);
    const outsider = await cli(['--api', API1, 'approve', holdQId, '--approver', 'mallory']);
    check('CLI approve (mallory, not on the roster): 403, exit 1',
      outsider.code === 1 && outsider.stderr.includes('not on the quorum roster'), outsider);
    const secondApprove = await cli(['--api', API1, 'approve', holdQId, '--approver', 'bob']);
    check('CLI approve (bob): quorum met, executed with txid, exit 0',
      secondApprove.code === 0 && secondApprove.stdout.includes(`approved ${holdQId}: executed, txid `),
      secondApprove);

    // ================= audit + policy integration =================
    const auditCli = await cli(['--api', API1, 'audit']);
    check('CLI audit on a live chain: valid, seq range from 0, head hash, exit 0',
      auditCli.code === 0 &&
      /^audit chain valid: \d+ entries \(seq 0–\d+\), head [0-9a-f]{12}…$/.test(auditCli.stdout.trim()),
      auditCli);
    const auditJsonCli = await cli(['--api', API1, 'audit', '--json']);
    const auditJsonBody = JSON.parse(auditJsonCli.stdout) as {
      chainValid: boolean; localValid: boolean; localBrokenSeq: number; entries: unknown[];
    };
    check('CLI audit --json: server + local verdicts agree, entries present',
      auditJsonCli.code === 0 &&
      auditJsonBody.chainValid === true &&
      auditJsonBody.localValid === true &&
      auditJsonBody.localBrokenSeq === -1 &&
      auditJsonBody.entries.length > 0,
      auditJsonCli);
    const auditLimitedCli = await cli(['--api', API1, 'audit', '--limit', '2']);
    check('CLI audit --limit 2: valid over exactly 2 entries',
      auditLimitedCli.code === 0 && auditLimitedCli.stdout.includes('2 entries (seq '), auditLimitedCli);
    const policyGetCli = await cli(['--api', API1, 'policy', 'get', 'agent-1']);
    check('CLI policy get: agent-1 policy with the allowlisted address, exit 0',
      policyGetCli.code === 0 &&
      policyGetCli.stdout.includes('agent: agent-1') &&
      policyGetCli.stdout.includes(address) &&
      policyGetCli.stdout.includes('decisionTtlSeconds: 60'),
      policyGetCli);
    const policySetCli = await cli(['--api', API1, 'policy', 'set', 'agent-1', 'decisionTtlSeconds=120']);
    check('CLI policy set: TTL 120, names the change, exit 0',
      policySetCli.code === 0 &&
      policySetCli.stdout.includes('policy updated for agent-1:') &&
      policySetCli.stdout.includes('decisionTtlSeconds: 120'),
      policySetCli);
    const policyGetAfter = await cli(['--api', API1, 'policy', 'get', 'agent-1']);
    check('CLI policy get after set: TTL reads 120, allowlist untouched',
      policyGetAfter.code === 0 &&
      policyGetAfter.stdout.includes('decisionTtlSeconds: 120') &&
      policyGetAfter.stdout.includes(address),
      policyGetAfter);
    const policySetBack = await cli(['--api', API1, 'policy', 'set', 'agent-1', 'decisionTtlSeconds=60']);
    check('CLI policy set restores TTL 60',
      policySetBack.code === 0 && policySetBack.stdout.includes('decisionTtlSeconds: 60'), policySetBack);
    const policyBadField = await cli(['--api', API1, 'policy', 'set', 'agent-1', 'bogus=1']);
    check('CLI policy set with a bad field: exit 2, nothing sent',
      policyBadField.code === 2 && policyBadField.stderr.includes('unknown policy field bogus'), policyBadField);


    // ================= dead-letter integration =================
    // API3's webhook endpoint starts down: an ALLOW issue persists
    // decided+executed dead letters. The CLI lists them, a single replay
    // while down fails, then a stub receiver comes up and --all drains.
    child3 = await bootApi(API3_PORT, {
      RVN_WEBHOOK_URL: `http://127.0.0.1:${HOOK_PORT}/hook`,
      RVN_WEBHOOK_MAX_ATTEMPTS: '1',
    });
    const dlEmptyCli = await cli(['--api', API3, 'dead-letters']);
    check('CLI dead-letters on a fresh API: none pending, exit 0',
      dlEmptyCli.code === 0 && dlEmptyCli.stdout.trim() === 'No pending dead letters.', dlEmptyCli);
    const address3 = (await get(API3, '/v1/wallet/address/agent-1')).json?.address as string;
    const basePolicy3 = await get(API3, '/v1/policies/agent-1');
    await put(API3, '/v1/policies/agent-1', { ...basePolicy3.json, agentId: 'agent-1', allowedDestinations: [address3] });
    const issued3 = await post(API3, '/v1/assets/issue', { name: 'HOOKCOIN', qty: '1000', toAddress: address3 });
    check('API3 issue ALLOWs (webhook endpoint down)', issued3.status === 200, issued3);
    const dlListedCli = await cli(['--api', API3, 'dead-letters']);
    check('CLI dead-letters lists the decided+executed letters, 2 pending',
      dlListedCli.code === 0 &&
      dlListedCli.stdout.includes('2 dead letter(s) shown, 2 pending:') &&
      dlListedCli.stdout.includes('intent.decided') &&
      dlListedCli.stdout.includes('intent.executed'),
      dlListedCli);
    const dlJsonCli = await cli(['--api', API3, 'dead-letters', '--json']);
    const dlBody = JSON.parse(dlJsonCli.stdout) as { deadLetters: Array<{ id: string; event: string }>; pending: number };
    check('CLI dead-letters --json parses, 2 letters, 2 pending',
      dlJsonCli.code === 0 && dlBody.deadLetters.length === 2 && dlBody.pending === 2, dlJsonCli);
    const letterId = dlBody.deadLetters[0]!.id;
    const replayDownCli = await cli(['--api', API3, 'replay', letterId]);
    check('CLI replay while the endpoint is down: exit 1, still pending',
      replayDownCli.code === 1 && replayDownCli.stderr.includes('still pending'), replayDownCli);
    const replayUnknownCli = await cli(['--api', API3, 'replay', 'no-such-letter']);
    check('CLI replay of an unknown letter: 404, exit 1',
      replayUnknownCli.code === 1 && replayUnknownCli.stderr.includes('unknown dead letter no-such-letter'),
      replayUnknownCli);

    const received: string[] = [];
    receiver = createServer((req, res) => {
      let data = '';
      req.on('data', (d) => { data += String(d); });
      req.on('end', () => {
        received.push(data);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) => receiver!.listen(HOOK_PORT, '127.0.0.1', resolve));
    const replayAllCli = await cli(['--api', API3, 'replay', '--all']);
    check('CLI replay --all drains both letters once the endpoint is up, exit 0',
      replayAllCli.code === 0 &&
      replayAllCli.stdout.includes('replayed 2: 2 delivered, 0 failed, 0 pending') &&
      received.length === 2,
      { replayAllCli, received: received.length });
    const dlAfterCli = await cli(['--api', API3, 'dead-letters']);
    check('CLI dead-letters empty after the drain',
      dlAfterCli.code === 0 && dlAfterCli.stdout.trim() === 'No pending dead letters.', dlAfterCli);
    const dlResolvedCli = await cli(['--api', API3, 'dead-letters', '--resolved']);
    check('CLI dead-letters --resolved shows both recovered letters',
      dlResolvedCli.code === 0 &&
      dlResolvedCli.stdout.includes('2 dead letter(s) shown, 0 pending:') &&
      dlResolvedCli.stdout.includes('resolved '),
      dlResolvedCli);
    const replayResolvedCli = await cli(['--api', API3, 'replay', letterId]);
    check('CLI replay of a resolved letter: 409, exit 1',
      replayResolvedCli.code === 1 && replayResolvedCli.stderr.includes('already resolved'), replayResolvedCli);
    const replayAllEmptyCli = await cli(['--api', API3, 'replay', '--all']);
    check('CLI replay --all with nothing pending: exit 0',
      replayAllEmptyCli.code === 0 && replayAllEmptyCli.stdout.trim() === 'No pending dead letters to replay.',
      replayAllEmptyCli);

    // ================= auth-on leg =================
    child2 = await bootApi(API2_PORT, {
      RVN_AUTH_ENABLED: 'true',
      RVN_OPERATOR_API_KEY: OPERATOR_KEY,
    });
    const keyless = await cli(['--api', API2, 'pending']);
    check('auth-on: keyless pending 401s, exit 1', keyless.code === 1 && keyless.stderr.includes('authentication failed (401)'), keyless);
    const wrongKey = await cli(['--api', API2, '--key', 'rvn_wrong-key-abcdef', 'pending']);
    check('auth-on: wrong key 401s and the key is never echoed',
      wrongKey.code === 1 &&
      wrongKey.stderr.includes('authentication failed (401)') &&
      !wrongKey.stdout.includes('rvn_wrong-key-abcdef') &&
      !wrongKey.stderr.includes('rvn_wrong-key-abcdef'),
      wrongKey);
    const operatorCli = await cli(['--api', API2, '--key', OPERATOR_KEY, 'pending']);
    check('auth-on: operator key lists pending, exit 0',
      operatorCli.code === 0 && operatorCli.stdout.trim() === 'No pending holds.', operatorCli);
    const envKey = await cli(['--api', API2, 'pending'], { RVN_API_KEY: OPERATOR_KEY });
    check('auth-on: RVN_API_KEY env var is picked up',
      envKey.code === 0 && envKey.stdout.trim() === 'No pending holds.', envKey);
    const keylessAudit = await cli(['--api', API2, 'audit']);
    check('auth-on: keyless audit 401s, exit 1',
      keylessAudit.code === 1 && keylessAudit.stderr.includes('authentication failed (401)'), keylessAudit);
    const keylessPolicy = await cli(['--api', API2, 'policy', 'get', 'agent-1']);
    check('auth-on: keyless policy get 401s, exit 1',
      keylessPolicy.code === 1 && keylessPolicy.stderr.includes('authentication failed (401)'), keylessPolicy);
    const operatorAudit = await cli(['--api', API2, '--key', OPERATOR_KEY, 'audit']);
    check('auth-on: operator key audit is valid (entries include the earlier AUTH_FAILED 401s)',
      operatorAudit.code === 0 &&
      /^audit chain valid: \d+ entries \(seq 0–\d+\), head [0-9a-f]{12}…$/.test(operatorAudit.stdout.trim()),
      operatorAudit);
    const keylessDeadLetters = await cli(['--api', API2, 'dead-letters']);
    check('auth-on: keyless dead-letters 401s, exit 1',
      keylessDeadLetters.code === 1 && keylessDeadLetters.stderr.includes('authentication failed (401)'),
      keylessDeadLetters);
    const keylessReplay = await cli(['--api', API2, 'replay', '--all']);
    check('auth-on: keyless replay --all 401s, exit 1',
      keylessReplay.code === 1 && keylessReplay.stderr.includes('authentication failed (401)'), keylessReplay);
    const operatorDeadLetters = await cli(['--api', API2, '--key', OPERATOR_KEY, 'dead-letters']);
    check('auth-on: operator key dead-letters works, none pending',
      operatorDeadLetters.code === 0 && operatorDeadLetters.stdout.trim() === 'No pending dead letters.',
      operatorDeadLetters);
    const operatorPolicy = await cli(['--api', API2, '--key', OPERATOR_KEY, 'policy', 'get', 'agent-1']);
    check('auth-on: operator key policy get works, shows the default policy',
      operatorPolicy.code === 0 &&
      operatorPolicy.stdout.includes('agent: *') &&
      operatorPolicy.stdout.includes('decisionTtlSeconds: 60'),
      operatorPolicy);

    // ================= unreachable API =================
    const downCli = await cli(['--api', 'http://127.0.0.1:9', 'pending']);
    check('CLI against a down API: exit 1, names the URL',
      downCli.code === 1 && downCli.stderr.includes('could not reach the API at http://127.0.0.1:9'), downCli);
  } finally {
    child1?.kill('SIGTERM');
    child2?.kill('SIGTERM');
    child3?.kill('SIGTERM');
    receiver?.close();
  }

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\noperator CLI: all checks passed');
}

async function bootApi(port: number, extraEnv: Record<string, string> = {}): Promise<ChildProcess> {
  const child = spawn(tsx, [join(repo, 'src', 'server.ts')], {
    env: { ...process.env, PORT: String(port), MOCK_RVN: 'true', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', () => {});
  child.stderr?.on('data', () => {});
  const api = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`${api}/v1/health`);
      if (r.ok) return child;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('API did not come up in time');
}

async function get(api: string, path: string, key?: string) {
  const headers: Record<string, string> = {};
  if (key) headers.authorization = `Bearer ${key}`;
  const res = await fetch(`${api}${path}`, { headers });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function post(api: string, path: string, body: unknown, key?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (key) headers.authorization = `Bearer ${key}`;
  const res = await fetch(`${api}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function put(api: string, path: string, body: unknown, key?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (key) headers.authorization = `Bearer ${key}`;
  const res = await fetch(`${api}${path}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

function runCliBin(args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(tsx, [cliEntry, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => { stdout += String(d); });
    child.stderr?.on('data', (d) => { stderr += String(d); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

await main();
