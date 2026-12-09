/**
 * restricted-issue-test: checks for the POST /v1/assets/issue-restricted
 * policy-gated flow (v0.55.0).
 *
 *  pnpm test:restricted-issue
 *
 * Boots the real API as a child process (MOCK_RVN=true) and asserts:
 *   - issuing a $-prefixed restricted asset with a verifier string
 *     ALLOWs, records the verifier on the asset, and registers the asset
 *     in the restricted set (it can then be frozen)
 *   - a restricted issue is evaluated like an issue: per-op issue cap,
 *     rolling 24h issue budget, issue approval threshold, destination
 *     allowlist, blocked destinations, and the asset-name pattern
 *     applied after the leading `$` (the default pattern matches the
 *     remainder, so it does not block a restricted issue by itself)
 *   - the verifier string is carried on execParams and replayed at
 *     approval time (a held issue approves with the submitted verifier)
 *   - the funding gate covers the 100 RVN restricted-issuance fee plus
 *     the estimated miner fee: a 0-RVN wallet is refused with
 *     INSUFFICIENT_RVN_BALANCE (403) on submit and in simulate
 *   - held restricted issues approve/deny through the normal resolution path
 *   - malformed verifier syntax or a duplicate name -> 502 (policy
 *     ALLOWed, node failed); a name without `$` -> 400
 *   - per-kind rate-limit buckets accept issue_restricted
 *   - invalid bodies -> 400; op:'restricted' works in simulate with zero side effects
 *   - the audit chain stays valid
 *
 * Plus mock-direct units (node seam, incl. the verifier-string grammar)
 * and stubbed-fetch units (real client sends `issuerestrictedasset`
 * with the positional params).
 *
 * Nothing touches the network: the API is localhost-only.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { isValidVerifierString, MockRvnNode } from '../src/rvn/mock.js';
import { RvnRpcClient } from '../src/rvn/client.js';

const repo = process.cwd();
const tsx = join(repo, 'node_modules', '.bin', 'tsx');

const API1_PORT = 3156;
const API1 = `http://127.0.0.1:${API1_PORT}`;
const API2_PORT = 3157;
const API2 = `http://127.0.0.1:${API2_PORT}`;
const AGENT = 'restricted-agent';
const RL_AGENT = 'restricted-rl-agent';
const BUDGET_AGENT = 'restricted-budget-agent';
const DEFAULT_AGENT = 'restricted-default-agent';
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
  // ================= units: verifier-string grammar =================
  check('verifier: empty string is valid (no restriction)', isValidVerifierString('') === true);
  check('verifier: single qualifier is valid', isValidVerifierString('#KYC') === true);
  check('verifier: AND of two qualifiers is valid', isValidVerifierString('#KYC & #ACCREDITED') === true);
  check('verifier: OR of two qualifiers is valid', isValidVerifierString('#KYC | #ACCREDITED') === true);
  check('verifier: NOT is valid', isValidVerifierString('!#KYC') === true);
  check('verifier: grouped expression is valid', isValidVerifierString('!(#KYC | #ACCREDITED) & #AML') === true);
  check('verifier: sub-qualifier ref is valid', isValidVerifierString('#KYC/SUB & #ACCREDITED') === true);
  check('verifier: a second # inside a ref is invalid', isValidVerifierString('#KYC/#SUB') === false);
  check('verifier: trailing operator is invalid', isValidVerifierString('#KYC &') === false);
  check('verifier: two qualifiers with no operator is invalid', isValidVerifierString('#KYC #ACCREDITED') === false);
  check('verifier: doubled operator is invalid', isValidVerifierString('#KYC && #ACCREDITED') === false);
  check('verifier: qualifier without # is invalid', isValidVerifierString('KYC') === false);
  check('verifier: qualifier under 3 chars is invalid', isValidVerifierString('#AB') === false);
  check('verifier: lowercase qualifier is invalid', isValidVerifierString('#kyc') === false);
  check('verifier: unbalanced paren is invalid', isValidVerifierString('#KYC & ( #ACCREDITED') === false);
  check('verifier: empty parens are invalid', isValidVerifierString('()') === false);
  check('verifier: trailing OR is invalid', isValidVerifierString('#KYC | ') === false);
  check('verifier: stray token is invalid', isValidVerifierString('#KYC; DROP TABLE') === false);

  // ================= units: mock node seam =================
  const mock = new MockRvnNode();
  const before = BigInt(await mock.getRvnBalance());
  const mockTx = await mock.issueRestrictedAsset({
    name: '$RSTCOIN', qty: '100', toAddress: 'addr1', verifierString: '#kyc & #accredited',
  });
  check('mock: restricted issue returns a txid', typeof mockTx === 'string' && mockTx.length > 0);
  const after = BigInt(await mock.getRvnBalance());
  // 100 RVN issuance fee + 500 vB miner fee at the default 10,000 sat/kB
  // (ceiling division: 10,000 * 500 / 1,000 = 5,000 sat).
  check('mock: restricted issue debits exactly fee + miner fee (10000005000 sat)',
    before - after === 10000005000n, { before: before.toString(), after: after.toString() });
  const data = await mock.getAssetData('$RSTCOIN');
  check('mock: verifier string is recorded on the asset (uppercased)',
    data?.verifierString === '#KYC & #ACCREDITED', data);
  check('mock: restricted asset is in the restricted set (freeze works)',
    await mock.freezeAddress({ name: '$RSTCOIN', address: 'addr1' }).then(() => true).catch(() => false));
  check('mock: address is frozen after freeze', mock.isAddressFrozen('$RSTCOIN', 'addr1') === true);
  let dupErr = '';
  try {
    await mock.issueRestrictedAsset({ name: '$RSTCOIN', qty: '1', toAddress: 'addr1' });
  } catch (err) {
    dupErr = err instanceof Error ? err.message : String(err);
  }
  check('mock: duplicate restricted issue throws already-exists', /already exists/.test(dupErr), dupErr);
  let plainErr = '';
  try {
    await mock.issueRestrictedAsset({ name: 'RSTCOIN', qty: '1', toAddress: 'addr1' });
  } catch (err) {
    plainErr = err instanceof Error ? err.message : String(err);
  }
  check('mock: restricted issue without $ throws', /invalid restricted asset name/.test(plainErr), plainErr);
  let badVerErr = '';
  try {
    await mock.issueRestrictedAsset({ name: '$BADV', qty: '1', toAddress: 'addr1', verifierString: '#KYC &' });
  } catch (err) {
    badVerErr = err instanceof Error ? err.message : String(err);
  }
  check('mock: malformed verifier throws', /invalid verifier string/.test(badVerErr), badVerErr);
  check('mock: malformed verifier creates no asset', (await mock.getAssetData('$BADV')) === null);
  const noVerTx = await mock.issueRestrictedAsset({ name: '$NOV', qty: '5', toAddress: 'addr1' });
  check('mock: empty verifier issues fine', typeof noVerTx === 'string' && noVerTx.length > 0);
  check('mock: empty verifier records no verifier string',
    (await mock.getAssetData('$NOV'))?.verifierString === undefined, await mock.getAssetData('$NOV'));
  let qtyErr = '';
  try {
    await mock.issueRestrictedAsset({ name: '$ZERO', qty: '0', toAddress: 'addr1' });
  } catch (err) {
    qtyErr = err instanceof Error ? err.message : String(err);
  }
  check('mock: zero qty throws', /qty must be positive/.test(qtyErr), qtyErr);
  // A 0-RVN address cannot pay the 100 RVN fee: the throw leaves no asset.
  const throwaway = await mock.getNewAddress();
  let poorErr = '';
  try {
    await mock.issueRestrictedAsset({ name: '$POOR', qty: '1', toAddress: 'addr1', fromAddress: throwaway });
  } catch (err) {
    poorErr = err instanceof Error ? err.message : String(err);
  }
  check('mock: restricted issue from a 0-RVN address throws insufficient RVN',
    /insufficient RVN balance for restricted-asset issue fee/.test(poorErr), poorErr);
  check('mock: failed restricted issue creates no asset', (await mock.getAssetData('$POOR')) === null);

  // ================= units: real client (stubbed fetch) =================
  const realFetch = globalThis.fetch;
  try {
    const seenCalls: Array<{ method: string; params: unknown[] }> = [];
    globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
      seenCalls.push(JSON.parse(String(init?.body ?? '{}')) as { method: string; params: unknown[] });
      return new Response(JSON.stringify({ result: 'stub-txid-restricted', error: null }), { status: 200 });
    }) as unknown as typeof fetch;
    const client = new RvnRpcClient({ url: 'http://127.0.0.1:1', user: 'u', pass: 'p' });
    const txid = await client.issueRestrictedAsset({
      name: '$RSTCOIN', qty: '100', toAddress: 'addr1', units: 2, reissuable: false,
      ipfsHash: 'QmHash', verifierString: '#KYC & #ACCREDITED',
    });
    check('real client: issuerestrictedasset returns the txid', txid === 'stub-txid-restricted', txid);
    check('real client: issuerestrictedasset called with the positional params',
      seenCalls[0]?.method === 'issuerestrictedasset' &&
      JSON.stringify(seenCalls[0]?.params) === JSON.stringify(['$RSTCOIN', 100, 'addr1', '', 2, false, true, 'QmHash', '#KYC & #ACCREDITED']), seenCalls);
    const txid2 = await client.issueRestrictedAsset({ name: '$NOV2', qty: '5', toAddress: 'addr1' });
    check('real client: bare restricted issue returns the txid', txid2 === 'stub-txid-restricted', txid2);
    check('real client: bare call passes defaults (units 0, reissuable, no ipfs, empty verifier)',
      seenCalls[1]?.method === 'issuerestrictedasset' &&
      JSON.stringify(seenCalls[1]?.params) === JSON.stringify(['$NOV2', 5, 'addr1', '', 0, true, false, '', '']), seenCalls);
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

    // The default pattern rejects `$`, so the agent opts in with a
    // pattern that permits one leading `$`.
    const base = await c1.get(`/v1/policies/${AGENT}`);
    const policyRes = await c1.put(`/v1/policies/${AGENT}`, {
      ...base, agentId: AGENT, allowedDestinations: [walletA], assetNamePattern: PATTERN,
    });
    check('policy set for restricted-agent ($ pattern, walletA allowlisted)', policyRes.status === 200, policyRes.json);

    const lastSeq = async (): Promise<number> => {
      const tail = await c1.get('/v1/audit?limit=1');
      return tail.entries.length ? tail.entries[0].seq : 0;
    };

    // --- 1. restricted issue ALLOWs, verifier recorded, asset freezable ---
    const i1 = await c1.post('/v1/assets/issue-restricted', {
      agentId: AGENT, name: '$RST', qty: '100', toAddress: walletA,
      verifierString: '#kyc & #accredited',
    });
    check('issue-restricted $RST -> ALLOW (200)', i1.status === 200 && i1.json.decision?.kind === 'ALLOW', i1.json);
    check('restricted issue returns a txid', typeof i1.json.txid === 'string' && i1.json.txid.length > 0);
    check('intent kind is issue_restricted', i1.json.intent?.kind === 'issue_restricted');
    check('intent carries the verifier on execParams (uppercased)',
      i1.json.intent?.execParams?.verifierString === '#KYC & #ACCREDITED', i1.json.intent?.execParams);
    const g1 = await c1.get('/v1/assets/$RST');
    check('getAssetData shows the verifier string',
      g1?.verifierString === '#KYC & #ACCREDITED', g1);
    const f1 = await c1.post('/v1/assets/freeze', {
      agentId: AGENT, name: '$RST', address: walletA,
    });
    check('freeze of the issued restricted asset ALLOWs (200)', f1.status === 200 && f1.json.decision?.kind === 'ALLOW', f1.json);
    const u1 = await c1.post('/v1/assets/unfreeze', {
      agentId: AGENT, name: '$RST', address: walletA,
    });
    check('unfreeze of the issued restricted asset ALLOWs (200)', u1.status === 200, u1.json);

    // --- 2. duplicate name and bad verifier -> 502 (policy ALLOWed, node failed) ---
    const i2 = await c1.post('/v1/assets/issue-restricted', {
      agentId: AGENT, name: '$RST', qty: '100', toAddress: walletA,
    });
    check('duplicate restricted issue -> 502', i2.status === 502, i2.json);
    check('502 error names already-exists', /already exists/i.test(i2.json.error ?? ''), i2.json);
    const i3 = await c1.post('/v1/assets/issue-restricted', {
      agentId: AGENT, name: '$BADV', qty: '100', toAddress: walletA,
      verifierString: '#KYC &',
    });
    check('malformed verifier -> 502', i3.status === 502, i3.json);
    check('502 error names the verifier', /invalid verifier string/i.test(i3.json.error ?? ''), i3.json);

    // --- 3. bad bodies -> 400 ---
    const b1 = await c1.post('/v1/assets/issue-restricted', { agentId: AGENT, qty: '100', toAddress: walletA });
    check('missing name -> 400', b1.status === 400, b1.json);
    const b2 = await c1.post('/v1/assets/issue-restricted', { agentId: AGENT, name: '$RSTX', toAddress: walletA });
    check('missing qty -> 400', b2.status === 400, b2.json);
    const b3 = await c1.post('/v1/assets/issue-restricted', { agentId: AGENT, name: '$RSTX', qty: '100' });
    check('missing toAddress -> 400', b3.status === 400, b3.json);
    const b4 = await c1.post('/v1/assets/issue-restricted', {
      agentId: AGENT, name: 'RSTX', qty: '100', toAddress: walletA,
    });
    check('name without $ -> 400', b4.status === 400, b4.json);
    check('no-$ error points at the restricted route', /issue-restricted|\$/.test(b4.json.error ?? ''), b4.json);
    const b5 = await c1.post('/v1/assets/issue-restricted', {
      agentId: AGENT, name: '$RSTX', qty: '100', toAddress: walletA, verifierString: 123,
    });
    check('non-string verifierString -> 400', b5.status === 400, b5.json);

    // --- 4. hold flow: unknown destination holds, approve replays the verifier ---
    const i4 = await c1.post('/v1/assets/issue-restricted', {
      agentId: AGENT, name: '$RSTH', qty: '100', toAddress: walletB, verifierString: '#KYC',
    });
    check('restricted issue to unknown dest -> 202 hold', i4.status === 202 && i4.json.decision?.kind === 'REQUIRE_APPROVAL', i4.json);
    check('hold carries DESTINATION_NOT_ALLOWLISTED',
      i4.json.decision?.reasonCodes?.includes('DESTINATION_NOT_ALLOWLISTED'));
    const ap1 = await c1.post(`/v1/intents/${i4.json.intent.id}/approve`, { approver: 'restricted-test' });
    check('approve executes the held restricted issue (200)', ap1.status === 200 && typeof ap1.json.txid === 'string', ap1.json);
    const g4 = await c1.get('/v1/assets/$RSTH');
    check('approved issue recorded the submitted verifier',
      g4?.verifierString === '#KYC', g4);
    const ap1b = await c1.post(`/v1/intents/${i4.json.intent.id}/approve`, { approver: 'restricted-test' });
    check('re-approve returns 409', ap1b.status === 409, ap1b.json);

    // --- 5. deny flow ---
    const i5 = await c1.post('/v1/assets/issue-restricted', {
      agentId: AGENT, name: '$RSTD', qty: '100', toAddress: walletB,
    });
    check('deny-candidate restricted issue held (202)', i5.status === 202, i5.json);
    const dn1 = await c1.post(`/v1/intents/${i5.json.intent.id}/deny`, { approver: 'restricted-test' });
    check('deny returns denied:true', dn1.status === 200 && dn1.json.denied === true, dn1.json);
    check('denied restricted asset was never created', (await c1.get('/v1/assets/$RSTD'))?.error !== undefined);
    const ap2 = await c1.post(`/v1/intents/${i5.json.intent.id}/approve`, { approver: 'restricted-test' });
    check('approving a denied restricted issue returns 409', ap2.status === 409, ap2.json);

    // --- 6. issue-dimension holds: tighten the issue threshold to 0 ---
    const tight = await c1.put(`/v1/policies/${AGENT}`, {
      ...base, agentId: AGENT, allowedDestinations: [walletA, walletC], assetNamePattern: PATTERN,
      approvalAboveIssueQtyBaseUnits: '0',
    });
    check('issue threshold tightened to 0', tight.status === 200);
    const i6 = await c1.post('/v1/assets/issue-restricted', {
      agentId: AGENT, name: '$RSTT', qty: '100', toAddress: walletC,
    });
    check('restricted issue above issue threshold -> 202 hold', i6.status === 202 && i6.json.decision?.kind === 'REQUIRE_APPROVAL', i6.json);
    check('hold carries ABOVE_APPROVAL_THRESHOLD',
      i6.json.decision?.reasonCodes?.includes('ABOVE_APPROVAL_THRESHOLD'));
    const ap3 = await c1.post(`/v1/intents/${i6.json.intent.id}/approve`, { approver: 'restricted-test' });
    check('approve of threshold-held restricted issue -> 200', ap3.status === 200, ap3.json);

    // --- 7. blocked destination DENYs ---
    const blocked = await c1.put(`/v1/policies/${AGENT}`, {
      ...base, agentId: AGENT, allowedDestinations: [walletA, walletC], assetNamePattern: PATTERN,
      approvalAboveIssueQtyBaseUnits: '5000', blockedDestinations: [walletE],
    });
    check('walletE blocked', blocked.status === 200);
    const i7 = await c1.post('/v1/assets/issue-restricted', {
      agentId: AGENT, name: '$RSTE', qty: '100', toAddress: walletE,
    });
    check('restricted issue to a blocked address -> 403', i7.status === 403, i7.json);
    check('blocked deny carries DESTINATION_BLOCKED',
      i7.json.decision?.reasonCodes?.includes('DESTINATION_BLOCKED'));

    // --- 8. issue cap DENYs ---
    const capped = await c1.put(`/v1/policies/${AGENT}`, {
      ...base, agentId: AGENT, allowedDestinations: [walletA, walletC], assetNamePattern: PATTERN,
      maxIssueQtyBaseUnits: '50',
    });
    check('issue cap tightened to 50', capped.status === 200);
    const i8 = await c1.post('/v1/assets/issue-restricted', {
      agentId: AGENT, name: '$RSTC', qty: '100', toAddress: walletA,
    });
    check('restricted issue above the issue cap -> 403', i8.status === 403, i8.json);
    check('cap deny carries ISSUE_CAP_EXCEEDED',
      i8.json.decision?.reasonCodes?.includes('ISSUE_CAP_EXCEEDED'));

    // --- 9. rolling 24h issue budget: a restricted issue counts like any issuance ---
    const budBase = await c1.get(`/v1/policies/${BUDGET_AGENT}`);
    const budSet = await c1.put(`/v1/policies/${BUDGET_AGENT}`, {
      ...budBase, agentId: BUDGET_AGENT, allowedDestinations: [walletA], assetNamePattern: PATTERN,
      dailyIssueBudgetBaseUnits: '150',
    });
    check('budget agent policy set (24h budget 150)', budSet.status === 200);
    const bI1 = await c1.post('/v1/assets/issue-restricted', {
      agentId: BUDGET_AGENT, name: '$BUD1', qty: '100', toAddress: walletA,
    });
    check('first restricted issue inside the budget ALLOWs', bI1.status === 200, bI1.json);
    const bI2 = await c1.post('/v1/assets/issue-restricted', {
      agentId: BUDGET_AGENT, name: '$BUD2', qty: '100', toAddress: walletA,
    });
    check('second restricted issue over the budget -> 403', bI2.status === 403, bI2.json);
    check('budget deny carries DAILY_ISSUE_BUDGET_EXCEEDED',
      bI2.json.decision?.reasonCodes?.includes('DAILY_ISSUE_BUDGET_EXCEEDED'));

    // --- 10. the pattern is applied after the leading `$`: the default
    // pattern matches the remainder, so it does not block a restricted
    // issue by itself (an issue under the untouched default policy is
    // held for its unknown destination, since the default allowlist is
    // empty — proved by the hold in section 4, not by a name deny).
    const dpBase = await c1.get(`/v1/policies/${DEFAULT_AGENT}`);
    const dpSet = await c1.put(`/v1/policies/${DEFAULT_AGENT}`, {
      ...dpBase, agentId: DEFAULT_AGENT, allowedDestinations: [walletA],
      assetNamePattern: '^[A-Z0-9._]{3,30}$',
    });
    check('default-pattern policy set (allowlisted dest)', dpSet.status === 200);
    const d1 = await c1.post('/v1/assets/issue-restricted', {
      agentId: DEFAULT_AGENT, name: '$RSTDP', qty: '100', toAddress: walletA,
    });
    check('restricted issue under the default pattern ALLOWs', d1.status === 200 && d1.json.decision?.kind === 'ALLOW', d1.json);

    // --- 11. simulate op:'restricted' has zero side effects ---
    const restored = await c1.put(`/v1/policies/${AGENT}`, {
      ...base, agentId: AGENT, allowedDestinations: [walletA, walletC], assetNamePattern: PATTERN,
    });
    check('policy restored', restored.status === 200);
    const seqBefore = await lastSeq();
    const s1 = await c1.post('/v1/intents/simulate', {
      op: 'restricted', agentId: AGENT, assetName: '$RSTSIM', qty: '100', destination: walletA,
      verifierString: '#KYC',
    });
    check('simulate restricted -> 200', s1.status === 200, s1.json);
    check('simulate flags simulated:true', s1.json.simulated === true);
    check('simulate restricted decision is ALLOW', s1.json.decision?.kind === 'ALLOW', s1.json.decision);
    check('simulate restricted funding is the 100 RVN fee + 5000 sat miner fee',
      s1.json.funding?.asset === 'RVN' && s1.json.funding?.requiredBaseUnits === '10000005000' && s1.json.funding?.funded === true, s1.json.funding);
    check('simulate intent id is sim-namespaced', s1.json.decision?.intentId?.startsWith('sim-'));
    check('audit seq unchanged by simulation', (await lastSeq()) === seqBefore);
    const pending = await c1.get('/v1/intents/pending');
    check('simulation created no pending intent',
      !pending.pending.some((p: any) => String(p.intent.id).startsWith('sim-')));
    check('simulation created no asset', (await c1.get('/v1/assets/$RSTSIM'))?.error !== undefined);
    const s2 = await c1.post('/v1/intents/simulate', {
      op: 'restricted', agentId: AGENT, assetName: 'RSTSIM', qty: '100', destination: walletA,
    });
    check('simulate restricted without $ -> DENY', s2.json.decision?.kind === 'DENY', s2.json.decision);
    check('simulate no-$ deny carries ASSET_NAME_REJECTED',
      s2.json.decision?.reasonCodes?.includes('ASSET_NAME_REJECTED'));
    const s3 = await c1.post('/v1/intents/simulate', {
      op: 'bogus', agentId: AGENT, assetName: '$RSTSIM', qty: '100', destination: walletA,
    });
    check("simulate with an unknown op -> 400", s3.status === 400, s3.json);

    // --- 12. per-kind rate-limit bucket accepts issue_restricted ---
    const rlBase = await c1.get(`/v1/policies/${RL_AGENT}`);
    const rlSet = await c1.put(`/v1/policies/${RL_AGENT}`, {
      ...rlBase, agentId: RL_AGENT, allowedDestinations: [walletF], assetNamePattern: PATTERN,
      rateLimitKindLimits: { issue_restricted: { maxOps: 1, windowSeconds: 3600 } },
    });
    check('policy with a restricted-issue kind-limit PUTs (kind is known)', rlSet.status === 200, rlSet.json);
    const r1 = await c1.post('/v1/assets/issue-restricted', {
      agentId: RL_AGENT, name: '$RL1', qty: '100', toAddress: walletF,
    });
    check('first restricted issue under the kind bucket ALLOWs', r1.status === 200, r1.json);
    const r2 = await c1.post('/v1/assets/issue-restricted', {
      agentId: RL_AGENT, name: '$RL2', qty: '100', toAddress: walletF,
    });
    check('second restricted issue in the window -> 429', r2.status === 429, r2.json);
    check('429 carries RATE_LIMIT_EXCEEDED',
      r2.json.decision?.reasonCodes?.includes('RATE_LIMIT_EXCEEDED'));

    // --- 13. chain + listing ---
    const audit = await c1.get('/v1/audit?limit=200');
    check('audit chain is valid', audit.chainValid === true);
    const list = await c1.get('/v1/assets?pattern=*RST*');
    check('asset listing includes $RST', Array.isArray(list.assets) && list.assets.some((a: any) => a.name === '$RST'), list);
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
    const g1 = await c2.post('/v1/assets/issue-restricted', {
      agentId: AGENT, name: '$RST', qty: '100', toAddress: wallet2, verifierString: '#KYC',
    });
    check('restricted issue on a 0-RVN wallet -> 403', g1.status === 403, g1.json);
    check('403 carries INSUFFICIENT_RVN_BALANCE',
      g1.json.decision?.reasonCodes?.includes('INSUFFICIENT_RVN_BALANCE'));
    check('403 carries the funding object (10000005000 sat required, 0 held)',
      g1.json.funding?.asset === 'RVN' && g1.json.funding?.requiredBaseUnits === '10000005000' &&
      g1.json.funding?.balanceBaseUnits === '0' && g1.json.funding?.funded === false, g1.json.funding);
    const g2 = await c2.post('/v1/intents/simulate', {
      op: 'restricted', agentId: AGENT, assetName: '$RST', qty: '100', destination: wallet2,
    });
    check('simulate restricted on a 0-RVN wallet -> DENY', g2.json.decision?.kind === 'DENY', g2.json.decision);
    check('simulate funding agrees (10000005000 required, 0 held)',
      g2.json.funding?.requiredBaseUnits === '10000005000' && g2.json.funding?.balanceBaseUnits === '0', g2.json.funding);
  } finally {
    api2.kill();
  }

  console.log(failures ? `restricted-issue-test: ${failures} FAILURES` : 'restricted-issue-test: all green');
  if (failures) process.exitCode = 1;
}

main().catch((e) => {
  console.error('FAIL: unexpected error', e);
  process.exit(1);
});
