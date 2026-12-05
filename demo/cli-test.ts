/**
 * cli-test: checks for the operator CLI (v0.51.0, slice 1 — the hold
 * workflow: pending / approve / deny).
 *
 *   pnpm test:cli
 *
 * Units (fake transport, no API): arg parsing incl. --flag=value, unknown
 * flags, and missing values; the pending table incl. the empty state, the
 * --agent filter, quorum progress, and destination truncation; approve /
 * deny output for 200 executed, 202 quorum partial / already-counted,
 * 403 roster, 404, 409, 410, and 401; --json passthrough; the key never
 * appearing in output; an unreachable API; usage errors (exit 2).
 *
 * Integration: boots the real API as a child process (MOCK_RVN=true),
 * then spawns the real CLI binary (`tsx src/cli.ts`) and asserts stdout,
 * stderr, and exit codes for the full hold workflow — pending, approve
 * (executed + txid), deny, re-approve of a resolved hold (409), unknown
 * intent (404), a two-approver quorum hold (202 partial, already-counted,
 * then executed), --json output, and an auth-on leg (keyless 401, a wrong
 * key never echoed, operator key works).
 *
 * Nothing touches the network: the API is localhost-only.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { parseArgs, runCli, type CliTransport } from '../src/cli/commands.js';

const repo = process.cwd();
const tsx = join(repo, 'node_modules', '.bin', 'tsx');
const cliEntry = join(repo, 'src', 'cli.ts');

const API1_PORT = 3130;
const API2_PORT = 3131;
const API1 = `http://127.0.0.1:${API1_PORT}`;
const API2 = `http://127.0.0.1:${API2_PORT}`;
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
type Handler = (method: 'GET' | 'POST', path: string, body?: unknown) => { status: number; body: unknown };

class FakeTransport implements CliTransport {
  constructor(private handler: Handler) {}
  async get(path: string) {
    return this.handler('GET', path);
  }
  async post(path: string, body: unknown) {
    return this.handler('POST', path, body);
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

  // ================= booted-API integration =================
  let child1: ChildProcess | undefined;
  let child2: ChildProcess | undefined;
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

    // ================= unreachable API =================
    const downCli = await cli(['--api', 'http://127.0.0.1:9', 'pending']);
    check('CLI against a down API: exit 1, names the URL',
      downCli.code === 1 && downCli.stderr.includes('could not reach the API at http://127.0.0.1:9'), downCli);
  } finally {
    child1?.kill('SIGTERM');
    child2?.kill('SIGTERM');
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
