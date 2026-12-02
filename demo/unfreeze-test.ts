/**
 * unfreeze-test: checks for the POST /v1/assets/unfreeze policy-gated flow (v0.48.0).
 *
 *  pnpm test:unfreeze
 *
 * Boots the real API as a child process (MOCK_RVN=true) and asserts:
 *   - unfreezing a frozen address for a $-prefixed restricted asset
 *     ALLOWs and records the unfreeze (a second unfreeze of the same
 *     address -> 502, "not frozen")
 *   - unfreeze is evaluated like a transfer (and like a freeze):
 *     transfer approval threshold, destination allowlist, blocked
 *     destinations, and the asset-name pattern applied after the
 *     leading `$` (the default pattern denies every unfreeze until the
 *     operator opts in)
 *   - an unfreeze has no quantity (qty fixed at 1) and costs only the
 *     estimated miner fee: a 0-RVN wallet is refused with
 *     INSUFFICIENT_RVN_BALANCE (403) on submit and in simulate
 *   - held unfreezes approve/deny through the normal resolution path
 *   - unknown asset / non-restricted asset -> 502 (policy ALLOWed, node failed)
 *   - per-kind rate-limit buckets accept unfreeze_asset_address
 *   - invalid bodies -> 400; op:'unfreeze' works in simulate with zero side effects
 *   - the audit chain stays valid
 *
 * Plus mock-direct units (node seam) and a stubbed-fetch unit (real
 * client sends `unfreezeaddress` with [asset, address]).
 *
 * Nothing touches the network: the API is localhost-only.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { MockRvnNode } from '../src/rvn/mock.js';
import { RvnRpcClient } from '../src/rvn/client.js';

const repo = process.cwd();
const tsx = join(repo, 'node_modules', '.bin', 'tsx');

const API1_PORT = 3154;
const API1 = `http://127.0.0.1:${API1_PORT}`;
const API2_PORT = 3155;
const API2 = `http://127.0.0.1:${API2_PORT}`;
const AGENT = 'unfreeze-agent';
const RL_AGENT = 'unfreeze-rl-agent';
const PATTERN = '^\\$?[A-Z0-9._]{3,30}$';

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) {
    failures++;
    if (detail !== undefined) console.log('      ', detail);
  }
}

async function bootApi(port: number, extraEnv: Record<string, string> = {}): Promise<ChildProcess> {
  const child = spawn(tsx, [join(repo, 'src', 'server.ts')], {
    env: { ...process.env, PORT: String(port), MOCK_RVN: 'true', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', () => {});
  child.stderr?.on('data', () => {});
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/v1/health`);
      if (r.ok) return child;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`API on ${port} did not come up in time`);
}

function makeClient(base: string) {
  return {
    post: async (path: string, body: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      let json: any = null;
      try {
        json = await res.json();
      } catch {
        json = null;
      }
      return { status: res.status, json };
    },
    put: async (path: string, body: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: await res.json() };
    },
    get: async (path: string) => (await (await fetch(`${base}${path}`)).json()) as any,
  };
}

async function main() {
  // ================= units: mock node seam =================
  const mock = new MockRvnNode();
  check('mock: fresh address is not frozen', mock.isAddressFrozen('$UNFRZ', 'addr1') === false);
  const mockTx = await mock.issueAsset({ name: '$UNFRZ', qty: '100', toAddress: 'addr1' });
  check('mock: issue of a $-prefixed asset succeeds', typeof mockTx === 'string' && mockTx.length > 0);
  await mock.freezeAddress({ name: '$UNFRZ', address: 'addr1' });
  check('mock: address is frozen after freeze', mock.isAddressFrozen('$UNFRZ', 'addr1') === true);
  const before = BigInt(await mock.getRvnBalance());
  const uTx = await mock.unfreezeAddress({ name: '$UNFRZ', address: 'addr1' });
  check('mock: unfreeze returns a txid', typeof uTx === 'string' && uTx.length > 0);
  check('mock: address is unfrozen after unfreeze', mock.isAddressFrozen('$UNFRZ', 'addr1') === false);
  const after = BigInt(await mock.getRvnBalance());
  // Default fee rate 10,000 sat/kB * 350 vB, ceiling division = 3,500 sat.
  check('mock: unfreeze debits exactly the estimated miner fee (3500 sat)',
    before - after === 3500n, { before: before.toString(), after: after.toString() });
  let doubleErr = '';
  try {
    await mock.unfreezeAddress({ name: '$UNFRZ', address: 'addr1' });
  } catch (err) {
    doubleErr = err instanceof Error ? err.message : String(err);
  }
  check('mock: double unfreeze throws not-frozen', /not frozen/.test(doubleErr), doubleErr);
  check('mock: double unfreeze leaves the address unfrozen', mock.isAddressFrozen('$UNFRZ', 'addr1') === false);
  let neverErr = '';
  try {
    await mock.unfreezeAddress({ name: '$UNFRZ', address: 'addr2' });
  } catch (err) {
    neverErr = err instanceof Error ? err.message : String(err);
  }
  check('mock: unfreezing a never-frozen address throws not-frozen', /not frozen/.test(neverErr), neverErr);
  await mock.issueAsset({ name: 'PLAINCOIN', qty: '100', toAddress: 'addr1' });
  let plainErr = '';
  try {
    await mock.unfreezeAddress({ name: 'PLAINCOIN', address: 'addr1' });
  } catch (err) {
    plainErr = err instanceof Error ? err.message : String(err);
  }
  check('mock: unfreezing a non-restricted asset throws', /not a restricted asset/.test(plainErr), plainErr);
  let unknownErr = '';
  try {
    await mock.unfreezeAddress({ name: '$NOSUCH', address: 'addr1' });
  } catch (err) {
    unknownErr = err instanceof Error ? err.message : String(err);
  }
  check('mock: unfreezing an unknown asset throws', /unknown asset/.test(unknownErr), unknownErr);
  // Freeze addr2 first (operator pays), then a 0-RVN unfreeze attempt
  // from a throwaway address throws before any state moves.
  await mock.freezeAddress({ name: '$UNFRZ', address: 'addr2' });
  const throwaway = await mock.getNewAddress();
  let poorErr = '';
  try {
    await mock.unfreezeAddress({ name: '$UNFRZ', address: 'addr2', fromAddress: throwaway });
  } catch (err) {
    poorErr = err instanceof Error ? err.message : String(err);
  }
  check('mock: unfreeze from a 0-RVN address throws insufficient RVN',
    /insufficient RVN balance for unfreeze miner fee/.test(poorErr), poorErr);
  check('mock: failed unfreeze leaves the freeze in place', mock.isAddressFrozen('$UNFRZ', 'addr2') === true);

  // ================= units: real client (stubbed fetch) =================
  const realFetch = globalThis.fetch;
  try {
    const seenCalls: Array<{ method: string; params: unknown[] }> = [];
    globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
      seenCalls.push(JSON.parse(String(init?.body ?? '{}')) as { method: string; params: unknown[] });
      return new Response(JSON.stringify({ result: 'stub-txid-unfreeze', error: null }), { status: 200 });
    }) as unknown as typeof fetch;
    const client = new RvnRpcClient({ url: 'http://127.0.0.1:1', user: 'u', pass: 'p' });
    const txid = await client.unfreezeAddress({ name: '$UNFRZ', address: 'addr1' });
    check('real client: unfreezeaddress returns the txid', txid === 'stub-txid-unfreeze', txid);
    check('real client: unfreezeaddress called with [asset, address]',
      seenCalls[0]?.method === 'unfreezeaddress' && JSON.stringify(seenCalls[0]?.params) === JSON.stringify(['$UNFRZ', 'addr1']), seenCalls);
  } finally {
    globalThis.fetch = realFetch;
  }

  // ================= integration: booted API =================
  const api1 = await bootApi(API1_PORT);
  const c1 = makeClient(API1);
  try {
    const health = await c1.get('/v1/health');
    check('API booted in mock mode', health.ok === true && health.mock === true);

    const walletA = (await c1.post('/v1/wallets', {})).json.address as string;
    const walletB = (await c1.post('/v1/wallets', {})).json.address as string;
    const walletC = (await c1.post('/v1/wallets', {})).json.address as string;
    const walletD = (await c1.post('/v1/wallets', {})).json.address as string;
    const walletE = (await c1.post('/v1/wallets', {})).json.address as string;
    const walletF = (await c1.post('/v1/wallets', {})).json.address as string;
    check('provisioned six wallets', [walletA, walletB, walletC, walletD, walletE, walletF].every((w) => typeof w === 'string') && new Set([walletA, walletB, walletC, walletD, walletE, walletF]).size === 6);

    // The default pattern rejects `$`, so the unfreeze agent opts in with a
    // pattern that permits one leading `$`.
    const base = await c1.get(`/v1/policies/${AGENT}`);
    const policyRes = await c1.put(`/v1/policies/${AGENT}`, {
      ...base, agentId: AGENT, allowedDestinations: [walletA], assetNamePattern: PATTERN,
    });
    check('policy set for unfreeze-agent ($ pattern, walletA allowlisted)', policyRes.status === 200, policyRes.json);

    const lastSeq = async (): Promise<number> => {
      const tail = await c1.get('/v1/audit?limit=1');
      return tail.entries.length ? tail.entries[0].seq : 0;
    };

    // --- 1. issue the restricted asset, freeze, then unfreeze an allowlisted address ---
    const i1 = await c1.post('/v1/assets/issue', {
      agentId: AGENT, name: '$UNFRZ', qty: '100', toAddress: walletA,
    });
    check('issue $UNFRZ -> ALLOW (200)', i1.status === 200 && i1.json.decision?.kind === 'ALLOW', i1.json);
    const f1 = await c1.post('/v1/assets/freeze', {
      agentId: AGENT, name: '$UNFRZ', address: walletA,
    });
    check('freeze $UNFRZ @ walletA -> ALLOW (200)', f1.status === 200 && f1.json.decision?.kind === 'ALLOW', f1.json);
    const u1 = await c1.post('/v1/assets/unfreeze', {
      agentId: AGENT, name: '$UNFRZ', address: walletA,
    });
    check('unfreeze $UNFRZ @ walletA -> ALLOW (200)', u1.status === 200 && u1.json.decision?.kind === 'ALLOW', u1.json);
    check('unfreeze returns a txid', typeof u1.json.txid === 'string' && u1.json.txid.length > 0);
    check('intent kind is unfreeze_asset_address', u1.json.intent?.kind === 'unfreeze_asset_address');
    check('unfreeze qty is fixed at 1', u1.json.intent?.qtyBaseUnits === '1');

    // --- 2. second unfreeze of the same address -> 502 (node: not frozen) ---
    const u2 = await c1.post('/v1/assets/unfreeze', {
      agentId: AGENT, name: '$UNFRZ', address: walletA,
    });
    check('unfreeze of a not-frozen address -> 502', u2.status === 502, u2.json);
    check('502 error names not-frozen', /not frozen/i.test(u2.json.error ?? ''), u2.json);

    // --- 3. hold flow: freeze then unfreeze an unknown destination ---
    const f3 = await c1.post('/v1/assets/freeze', {
      agentId: AGENT, name: '$UNFRZ', address: walletB,
    });
    check('freeze to unknown dest -> 202 hold', f3.status === 202 && f3.json.decision?.kind === 'REQUIRE_APPROVAL', f3.json);
    const ap0 = await c1.post(`/v1/intents/${f3.json.intent.id}/approve`, { approver: 'unfreeze-test' });
    check('approve executes the freeze (200)', ap0.status === 200 && typeof ap0.json.txid === 'string', ap0.json);
    const u3 = await c1.post('/v1/assets/unfreeze', {
      agentId: AGENT, name: '$UNFRZ', address: walletB,
    });
    check('unfreeze to unknown dest -> 202 hold', u3.status === 202 && u3.json.decision?.kind === 'REQUIRE_APPROVAL', u3.json);
    check('hold carries DESTINATION_NOT_ALLOWLISTED',
      u3.json.decision?.reasonCodes?.includes('DESTINATION_NOT_ALLOWLISTED'));
    const ap1 = await c1.post(`/v1/intents/${u3.json.intent.id}/approve`, { approver: 'unfreeze-test' });
    check('approve executes the unfreeze (200)', ap1.status === 200 && typeof ap1.json.txid === 'string', ap1.json);
    const u3b = await c1.post('/v1/assets/unfreeze', {
      agentId: AGENT, name: '$UNFRZ', address: walletB,
    });
    // walletB is still not allowlisted, so the policy holds it again —
    // the not-frozen refusal surfaces when the hold is approved.
    check('second unfreeze @ walletB held again (202)', u3b.status === 202, u3b.json);
    const ap1b = await c1.post(`/v1/intents/${u3b.json.intent.id}/approve`, { approver: 'unfreeze-test' });
    check('approving the second unfreeze -> 502 not-frozen', ap1b.status === 502, ap1b.json);
    check('502 error names not-frozen', /not frozen/i.test(ap1b.json.error ?? ''), ap1b.json);
    const ap2 = await c1.post(`/v1/intents/${u3.json.intent.id}/approve`, { approver: 'unfreeze-test' });
    check('re-approve returns 409', ap2.status === 409, ap2.json);

    // --- 4. transfer-dimension holds: tighten the transfer threshold to 0 ---
    const tight = await c1.put(`/v1/policies/${AGENT}`, {
      ...base, agentId: AGENT, allowedDestinations: [walletA, walletC], assetNamePattern: PATTERN,
      approvalAboveTransferQtyBaseUnits: '0',
    });
    check('transfer threshold tightened to 0', tight.status === 200);
    const f4 = await c1.post('/v1/assets/freeze', {
      agentId: AGENT, name: '$UNFRZ', address: walletC,
    });
    check('freeze above transfer threshold -> 202 hold', f4.status === 202, f4.json);
    const ap3 = await c1.post(`/v1/intents/${f4.json.intent.id}/approve`, { approver: 'unfreeze-test' });
    check('approve of threshold-held freeze -> 200', ap3.status === 200, ap3.json);
    const u4 = await c1.post('/v1/assets/unfreeze', {
      agentId: AGENT, name: '$UNFRZ', address: walletC,
    });
    check('unfreeze above transfer threshold -> 202 hold', u4.status === 202 && u4.json.decision?.kind === 'REQUIRE_APPROVAL', u4.json);
    check('hold carries ABOVE_APPROVAL_THRESHOLD',
      u4.json.decision?.reasonCodes?.includes('ABOVE_APPROVAL_THRESHOLD'));
    const ap4 = await c1.post(`/v1/intents/${u4.json.intent.id}/approve`, { approver: 'unfreeze-test' });
    check('approve of threshold-held unfreeze -> 200', ap4.status === 200, ap4.json);

    // --- 5. deny flow ---
    const tight2 = await c1.put(`/v1/policies/${AGENT}`, {
      ...base, agentId: AGENT, allowedDestinations: [walletA, walletC, walletD], assetNamePattern: PATTERN,
      approvalAboveTransferQtyBaseUnits: '0',
    });
    check('walletD allowlisted', tight2.status === 200);
    const f5 = await c1.post('/v1/assets/freeze', {
      agentId: AGENT, name: '$UNFRZ', address: walletD,
    });
    check('freeze @ walletD held (202)', f5.status === 202, f5.json);
    await c1.post(`/v1/intents/${f5.json.intent.id}/approve`, { approver: 'unfreeze-test' });
    const u5 = await c1.post('/v1/assets/unfreeze', {
      agentId: AGENT, name: '$UNFRZ', address: walletD,
    });
    check('deny-agent unfreeze held (202)', u5.status === 202, u5.json);
    const dn1 = await c1.post(`/v1/intents/${u5.json.intent.id}/deny`, { approver: 'unfreeze-test' });
    check('deny returns denied:true', dn1.status === 200 && dn1.json.denied === true, dn1.json);
    const ap5 = await c1.post(`/v1/intents/${u5.json.intent.id}/approve`, { approver: 'unfreeze-test' });
    check('approving a denied unfreeze returns 409', ap5.status === 409, ap5.json);

    // --- 6. blocked destination DENYs ---
    const blocked = await c1.put(`/v1/policies/${AGENT}`, {
      ...base, agentId: AGENT, allowedDestinations: [walletA, walletC, walletD], assetNamePattern: PATTERN,
      blockedDestinations: [walletE],
    });
    check('walletE blocked', blocked.status === 200);
    const u6 = await c1.post('/v1/assets/unfreeze', {
      agentId: AGENT, name: '$UNFRZ', address: walletE,
    });
    check('unfreeze of a blocked address -> 403', u6.status === 403, u6.json);
    check('blocked deny carries DESTINATION_BLOCKED',
      u6.json.decision?.reasonCodes?.includes('DESTINATION_BLOCKED'));

    // --- 7. name pattern: no `$` -> DENY; unknown asset -> 502 ---
    const u7 = await c1.post('/v1/assets/unfreeze', {
      agentId: AGENT, name: 'UNFRZ', address: walletA,
    });
    check('unfreeze without $ -> 403', u7.status === 403, u7.json);
    check('no-$ deny carries ASSET_NAME_REJECTED',
      u7.json.decision?.reasonCodes?.includes('ASSET_NAME_REJECTED'));
    const u8 = await c1.post('/v1/assets/unfreeze', {
      agentId: AGENT, name: '$NOSUCH', address: walletA,
    });
    check('unfreeze unknown asset -> 502', u8.status === 502, u8.json);
    check('502 error names the asset', /unknown asset/i.test(u8.json.error ?? ''), u8.json);
    const p1 = await c1.post('/v1/assets/issue', {
      agentId: AGENT, name: 'PLAINCOIN', qty: '100', toAddress: walletA,
    });
    check('issue PLAINCOIN -> ALLOW (200)', p1.status === 200, p1.json);
    const u9 = await c1.post('/v1/assets/unfreeze', {
      agentId: AGENT, name: 'PLAINCOIN', address: walletA,
    });
    // A non-restricted name never reaches the node: the unfreeze name rule
    // requires the leading `$`, so the policy layer denies it first.
    // (The node's own "not a restricted asset" refusal is covered by the
    // mock-direct units above.)
    check('unfreeze non-restricted asset -> 403', u9.status === 403, u9.json);
    check('non-restricted unfreeze carries ASSET_NAME_REJECTED',
      u9.json.decision?.reasonCodes?.includes('ASSET_NAME_REJECTED'));

    // --- 8. bad bodies -> 400 ---
    const b1 = await c1.post('/v1/assets/unfreeze', { agentId: AGENT, address: walletA });
    check('missing name -> 400', b1.status === 400, b1.json);
    const b2 = await c1.post('/v1/assets/unfreeze', { agentId: AGENT, name: '$UNFRZ' });
    check('missing address -> 400', b2.status === 400, b2.json);
    const b3 = await c1.post('/v1/assets/unfreeze', {
      agentId: AGENT, name: '$UNFRZ', address: walletA, qty: '2',
    });
    check("qty '2' -> 400", b3.status === 400, b3.json);
    const b4 = await c1.post('/v1/assets/unfreeze', {
      agentId: AGENT, name: '$UNFRZ', address: walletF, qty: '1',
    });
    check("qty '1' is accepted (202 hold, threshold still 0)", b4.status === 202, b4.json);
    await c1.post(`/v1/intents/${b4.json.intent.id}/deny`, { approver: 'unfreeze-test' });

    // --- 9. simulate op:'unfreeze' has zero side effects ---
    const restored = await c1.put(`/v1/policies/${AGENT}`, {
      ...base, agentId: AGENT, allowedDestinations: [walletA, walletC, walletD], assetNamePattern: PATTERN,
      approvalAboveTransferQtyBaseUnits: '5000',
    });
    check('transfer threshold restored', restored.status === 200);
    // Re-freeze walletA so the simulated unfreeze mirrors a real one.
    await c1.post('/v1/assets/freeze', { agentId: AGENT, name: '$UNFRZ', address: walletA });
    const seqBefore = await lastSeq();
    const s1 = await c1.post('/v1/intents/simulate', {
      op: 'unfreeze', agentId: AGENT, assetName: '$UNFRZ', destination: walletA,
    });
    check('simulate unfreeze -> 200', s1.status === 200, s1.json);
    check('simulate flags simulated:true', s1.json.simulated === true);
    check('simulate unfreeze decision is ALLOW', s1.json.decision?.kind === 'ALLOW', s1.json.decision);
    check('simulate unfreeze funding is RVN miner-fee only',
      s1.json.funding?.asset === 'RVN' && s1.json.funding?.requiredBaseUnits === '3500' && s1.json.funding?.funded === true, s1.json.funding);
    check('audit seq unchanged by simulation', (await lastSeq()) === seqBefore);
    const pending = await c1.get('/v1/intents/pending');
    check('simulation created no pending intent',
      !pending.pending.some((p: any) => String(p.intent.id).startsWith('sim-')));
    const s2 = await c1.post('/v1/intents/simulate', {
      op: 'unfreeze', agentId: AGENT, assetName: 'UNFRZ', destination: walletA,
    });
    check('simulate unfreeze without $ -> DENY', s2.json.decision?.kind === 'DENY', s2.json.decision);
    check('simulate no-$ deny carries ASSET_NAME_REJECTED',
      s2.json.decision?.reasonCodes?.includes('ASSET_NAME_REJECTED'));
    const s3 = await c1.post('/v1/intents/simulate', {
      op: 'unfreeze', agentId: AGENT, assetName: '$UNFRZ', destination: walletB, qty: '2',
    });
    check("simulate unfreeze with qty '2' -> 400", s3.status === 400, s3.json);
    const s4 = await c1.post('/v1/intents/simulate', {
      op: 'unfreeze', agentId: AGENT, assetName: '$UNFRZ', destination: 'mtest1unknownxxxxxxxxxxxx',
    });
    check('simulate unfreeze to unknown dest -> REQUIRE_APPROVAL',
      s4.json.decision?.kind === 'REQUIRE_APPROVAL', s4.json.decision);

    // --- 10. per-kind rate-limit bucket accepts unfreeze_asset_address ---
    const rlBase = await c1.get(`/v1/policies/${RL_AGENT}`);
    const rlSet = await c1.put(`/v1/policies/${RL_AGENT}`, {
      ...rlBase, agentId: RL_AGENT, allowedDestinations: [walletF], assetNamePattern: PATTERN,
      rateLimitKindLimits: { unfreeze_asset_address: { maxOps: 1, windowSeconds: 3600 } },
    });
    check('policy with an unfreeze kind-limit PUTs (kind is known)', rlSet.status === 200, rlSet.json);
    // Freeze walletF first (the freeze kind bucket is unlimited for this
    // agent), so there is something to unfreeze under the kind bucket.
    const rf = await c1.post('/v1/assets/freeze', {
      agentId: RL_AGENT, name: '$UNFRZ', address: walletF,
    });
    check('setup freeze @ walletF ALLOWs', rf.status === 200, rf.json);
    const r1 = await c1.post('/v1/assets/unfreeze', {
      agentId: RL_AGENT, name: '$UNFRZ', address: walletF,
    });
    check('first unfreeze under the kind bucket ALLOWs', r1.status === 200, r1.json);
    const r2 = await c1.post('/v1/assets/unfreeze', {
      agentId: RL_AGENT, name: '$UNFRZ', address: walletA,
    });
    check('second unfreeze in the window -> 429', r2.status === 429, r2.json);
    check('429 carries RATE_LIMIT_EXCEEDED',
      r2.json.decision?.reasonCodes?.includes('RATE_LIMIT_EXCEEDED'));

    // --- 11. chain + listing ---
    const audit = await c1.get('/v1/audit?limit=200');
    check('audit chain is valid', audit.chainValid === true);
    const list = await c1.get('/v1/assets?pattern=*UNFRZ');
    check('asset listing includes $UNFRZ', Array.isArray(list.assets) && list.assets.some((a: any) => a.name === '$UNFRZ'), list);
  } finally {
    api1.kill();
  }

  // ================= integration: 0-RVN wallet (funding gate) =================
  const api2 = await bootApi(API2_PORT, { MOCK_RVN_BALANCE_BASE_UNITS: '0' });
  const c2 = makeClient(API2);
  try {
    const health2 = await c2.get('/v1/health');
    check('low-RVN API booted in mock mode', health2.ok === true && health2.mock === true);
    const wallet2 = (await c2.post('/v1/wallets', {})).json.address as string;
    const base2 = await c2.get(`/v1/policies/${AGENT}`);
    const p2 = await c2.put(`/v1/policies/${AGENT}`, {
      ...base2, agentId: AGENT, allowedDestinations: [wallet2], assetNamePattern: PATTERN,
    });
    check('policy set on low-RVN API', p2.status === 200);
    // The asset does not exist here — the funding gate fires before
    // execution, so the refusal still proves the miner-fee requirement.
    const g1 = await c2.post('/v1/assets/unfreeze', {
      agentId: AGENT, name: '$UNFRZ', address: wallet2,
    });
    check('unfreeze on a 0-RVN wallet -> 403', g1.status === 403, g1.json);
    check('403 carries INSUFFICIENT_RVN_BALANCE',
      g1.json.decision?.reasonCodes?.includes('INSUFFICIENT_RVN_BALANCE'));
    check('403 carries the funding object (3500 sat required, 0 held)',
      g1.json.funding?.asset === 'RVN' && g1.json.funding?.requiredBaseUnits === '3500' &&
      g1.json.funding?.balanceBaseUnits === '0' && g1.json.funding?.funded === false, g1.json.funding);
    const g2 = await c2.post('/v1/intents/simulate', {
      op: 'unfreeze', agentId: AGENT, assetName: '$UNFRZ', destination: wallet2,
    });
    check('simulate unfreeze on a 0-RVN wallet -> DENY', g2.json.decision?.kind === 'DENY', g2.json.decision);
    check('simulate funding agrees (3500 required, 0 held)',
      g2.json.funding?.requiredBaseUnits === '3500' && g2.json.funding?.balanceBaseUnits === '0', g2.json.funding);
  } finally {
    api2.kill();
  }

  console.log(failures ? `unfreeze-test: ${failures} FAILURES` : 'unfreeze-test: all green');
  if (failures) process.exitCode = 1;
}

main().catch((e) => {
  console.error('FAIL: unexpected error', e);
  process.exit(1);
});
