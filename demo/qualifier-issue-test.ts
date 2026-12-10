/**
 * qualifier-issue-test: checks for the POST /v1/assets/issue-qualifier
 * policy-gated flow (v0.56.0).
 *
 *  pnpm test:qualifier-issue
 *
 * Boots the real API as a child process (MOCK_RVN=true) and asserts:
 *   - issuing a `#`-prefixed qualifier asset ALLOWs, records it in the
 *     qualifier set (it can then be assigned with add-tag), and stores
 *     the units / reissuable / ipfsHash it was submitted with
 *   - a qualifier issue is evaluated like an issue: per-op issue cap,
 *     rolling 24h issue budget, issue approval threshold, destination
 *     allowlist, blocked destinations, and the asset-name pattern
 *     applied after the leading `#` (the default pattern matches the
 *     remainder, so it does not block a qualifier issue by itself)
 *   - the extra params are carried on execParams and replayed at
 *     approval time (a held issue approves with the submitted units /
 *     reissuable / ipfsHash)
 *   - the funding gate covers the 1000 RVN qualifier-issuance fee plus
 *     the estimated miner fee: a 0-RVN wallet is refused with
 *     INSUFFICIENT_RVN_BALANCE (403) on submit and in simulate
 *   - held qualifier issues approve/deny through the normal resolution path
 *   - malformed qualifier shape -> 403 at the policy layer (or 502 from
 *     the node when the shape passes the pattern); a duplicate name ->
 *     502 (policy ALLOWed, node failed); a name without `#` -> 400
 *   - per-kind rate-limit buckets accept issue_qualifier
 *   - invalid bodies -> 400; op:'qualifier' works in simulate with zero side effects
 *   - the audit chain stays valid
 *
 * Plus mock-direct units (node seam, incl. the qualifier-name shape)
 * and stubbed-fetch units (real client sends `issuequalifierasset`
 * with the positional params).
 *
 * Nothing touches the network: the API is localhost-only.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { isValidQualifierName, MockRvnNode } from '../src/rvn/mock.js';
import { RvnRpcClient } from '../src/rvn/client.js';

const repo = process.cwd();
const tsx = join(repo, 'node_modules', '.bin', 'tsx');

const API1_PORT = 3160;
const API1 = `http://127.0.0.1:${API1_PORT}`;
const API2_PORT = 3161;
const API2 = `http://127.0.0.1:${API2_PORT}`;
const AGENT = 'qualifier-agent';
const RL_AGENT = 'qualifier-rl-agent';
const BUDGET_AGENT = 'qualifier-budget-agent';
const DEFAULT_AGENT = 'qualifier-default-agent';
const PATTERN = '^#?[A-Z0-9._]{3,30}$';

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
  // ================= units: qualifier-name shape =================
  check('qualifier shape: #KYC is valid', isValidQualifierName('#KYC') === true);
  check('qualifier shape: sub-qualifier #KYC/SUB is valid', isValidQualifierName('#KYC/SUB') === true);
  check('qualifier shape: nested #A/B/C is valid', isValidQualifierName('#AAA/BBB/CCC') === true);
  check('qualifier shape: dots and underscores are valid', isValidQualifierName('#MY_QUAL.V2') === true);
  check('qualifier shape: no # is invalid', isValidQualifierName('KYC') === false);
  check('qualifier shape: double ## is invalid', isValidQualifierName('##KYC') === false);
  check('qualifier shape: empty name is invalid', isValidQualifierName('#') === false);
  check('qualifier shape: empty segment is invalid', isValidQualifierName('#KYC/') === false);
  check('qualifier shape: segment under 3 chars is invalid', isValidQualifierName('#AB') === false);
  check('qualifier shape: segment over 30 chars is invalid', isValidQualifierName('#' + 'A'.repeat(31)) === false);
  check('qualifier shape: lowercase is invalid (the mock uppercases first)', isValidQualifierName('#kyc') === false);
  check('qualifier shape: dash is invalid', isValidQualifierName('#MY-QUAL') === false);
  check('qualifier shape: second # inside is invalid', isValidQualifierName('#KYC/#SUB') === false);

  // ================= units: mock node seam =================
  const mock = new MockRvnNode();
  const before = BigInt(await mock.getRvnBalance());
  const mockTx = await mock.issueQualifierAsset({
    name: '#qual', qty: '100', toAddress: 'addr1', units: 2, reissuable: false, ipfsHash: 'QmHash',
  });
  check('mock: qualifier issue returns a txid', typeof mockTx === 'string' && mockTx.length > 0);
  const after = BigInt(await mock.getRvnBalance());
  // 1000 RVN issuance fee + 500 vB miner fee at the default 10,000 sat/kB
  // (ceiling division: 10,000 * 500 / 1,000 = 5,000 sat).
  check('mock: qualifier issue debits exactly fee + miner fee (100000005000 sat)',
    before - after === 100000005000n, { before: before.toString(), after: after.toString() });
  const data = await mock.getAssetData('#QUAL');
  check('mock: lowercase qualifier is stored uppercased', data?.name === '#QUAL', data);
  check('mock: qualifier units are recorded', data?.units === 2, data);
  check('mock: qualifier reissuable flag is recorded', data?.reissuable === false, data);
  check('mock: qualifier ipfs hash is recorded', data?.ipfsHash === 'QmHash', data);
  check('mock: issued qualifier can be assigned (addTag works)',
    await mock.addTag({ qualifier: '#QUAL', address: 'addr1' }).then(() => true).catch(() => false));
  check('mock: address holds the tag after addTag', (await mock.checkTag('#QUAL', 'addr1')) === true);
  let dupErr = '';
  try {
    await mock.issueQualifierAsset({ name: '#QUAL', qty: '1', toAddress: 'addr1' });
  } catch (err) {
    dupErr = err instanceof Error ? err.message : String(err);
  }
  check('mock: duplicate qualifier issue throws already-exists', /already exists/.test(dupErr), dupErr);
  for (const bad of ['QUAL', '##QUAL', '#AB', '#QUAL/', '#']) {
    let badErr = '';
    try {
      await mock.issueQualifierAsset({ name: bad, qty: '1', toAddress: 'addr1' });
    } catch (err) {
      badErr = err instanceof Error ? err.message : String(err);
    }
    check(`mock: qualifier issue with malformed name ${JSON.stringify(bad)} throws`,
      /invalid qualifier asset name/.test(badErr), badErr);
  }
  let qtyErr = '';
  try {
    await mock.issueQualifierAsset({ name: '#ZERO', qty: '0', toAddress: 'addr1' });
  } catch (err) {
    qtyErr = err instanceof Error ? err.message : String(err);
  }
  check('mock: zero qty throws', /qty must be positive/.test(qtyErr), qtyErr);
  // A 0-RVN address cannot pay the 1000 RVN fee: the throw leaves no qualifier.
  const throwaway = await mock.getNewAddress();
  let poorErr = '';
  try {
    await mock.issueQualifierAsset({ name: '#POOR', qty: '1', toAddress: 'addr1', fromAddress: throwaway });
  } catch (err) {
    poorErr = err instanceof Error ? err.message : String(err);
  }
  check('mock: qualifier issue from a 0-RVN address throws insufficient RVN',
    /insufficient RVN balance for qualifier-asset issue fee/.test(poorErr), poorErr);
  check('mock: failed qualifier issue creates no asset', (await mock.getAssetData('#POOR')) === null);
  check('mock: failed qualifier issue assigns nothing',
    await mock.addTag({ qualifier: '#POOR', address: 'addr1' }).then(() => false).catch((e) => /unknown qualifier/.test(e instanceof Error ? e.message : String(e))));

  // ================= units: real client (stubbed fetch) =================
  const realFetch = globalThis.fetch;
  try {
    const seenCalls: Array<{ method: string; params: unknown[] }> = [];
    globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
      seenCalls.push(JSON.parse(String(init?.body ?? '{}')) as { method: string; params: unknown[] });
      return new Response(JSON.stringify({ result: 'stub-txid-qualifier', error: null }), { status: 200 });
    }) as unknown as typeof fetch;
    const client = new RvnRpcClient({ url: 'http://127.0.0.1:1', user: 'u', pass: 'p' });
    const txid = await client.issueQualifierAsset({
      name: '#QUAL', qty: '100', toAddress: 'addr1', units: 2, reissuable: false, ipfsHash: 'QmHash',
    });
    check('real client: issuequalifierasset returns the txid', txid === 'stub-txid-qualifier', txid);
    check('real client: issuequalifierasset called with the positional params',
      seenCalls[0]?.method === 'issuequalifierasset' &&
      JSON.stringify(seenCalls[0]?.params) === JSON.stringify(['#QUAL', ['addr1'], '', 2, false, 'QmHash']), seenCalls);
    const txid2 = await client.issueQualifierAsset({ name: '#BARE', qty: '5', toAddress: 'addr1' });
    check('real client: bare qualifier issue returns the txid', txid2 === 'stub-txid-qualifier', txid2);
    check('real client: bare call passes defaults (units 0, reissuable, no ipfs)',
      seenCalls[1]?.method === 'issuequalifierasset' &&
      JSON.stringify(seenCalls[1]?.params) === JSON.stringify(['#BARE', ['addr1'], '', 0, true, '']), seenCalls);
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

    // The default pattern rejects `#`, so the agent opts in with a
    // pattern that permits one leading `#`.
    const base = await c1.get(`/v1/policies/${AGENT}`);
    const policyRes = await c1.put(`/v1/policies/${AGENT}`, {
      ...base, agentId: AGENT, allowedDestinations: [walletA], assetNamePattern: PATTERN,
    });
    check('policy set for qualifier-agent (# pattern, walletA allowlisted)', policyRes.status === 200, policyRes.json);

    const lastSeq = async (): Promise<number> => {
      const tail = await c1.get('/v1/audit?limit=1');
      return tail.entries.length ? tail.entries[0].seq : 0;
    };

    // --- 1. qualifier issue ALLOWs, asset recorded, tag assignable ---
    const i1 = await c1.post('/v1/assets/issue-qualifier', {
      agentId: AGENT, name: '#qual', qty: '100', toAddress: walletA,
      units: 2, reissuable: false, ipfsHash: 'QmHash',
    });
    check('issue-qualifier #QUAL -> ALLOW (200)', i1.status === 200 && i1.json.decision?.kind === 'ALLOW', i1.json);
    check('qualifier issue returns a txid', typeof i1.json.txid === 'string' && i1.json.txid.length > 0);
    check('intent kind is issue_qualifier', i1.json.intent?.kind === 'issue_qualifier');
    check('intent carries the extra params on execParams',
      i1.json.intent?.execParams?.units === 2 && i1.json.intent?.execParams?.reissuable === false &&
      i1.json.intent?.execParams?.ipfsHash === 'QmHash', i1.json.intent?.execParams);
    const g1 = await c1.get('/v1/assets/%23QUAL');
    check('getAssetData shows the qualifier (uppercased, units, reissuable, ipfs)',
      g1?.name === '#QUAL' && g1?.units === 2 && g1?.reissuable === false && g1?.ipfsHash === 'QmHash', g1);
    const t1 = await c1.post('/v1/assets/add-tag', {
      agentId: AGENT, qualifier: '#QUAL', address: walletA,
    });
    check('add-tag of the issued qualifier ALLOWs (200)', t1.status === 200 && t1.json.decision?.kind === 'ALLOW', t1.json);
    const tg1 = await c1.get(`/v1/assets/check-tag?address=${walletA}&qualifier=%23QUAL`);
    check('check-tag reports the tag after add-tag', tg1?.tagged === true, tg1);
    const t2 = await c1.post('/v1/assets/add-tag', {
      agentId: AGENT, qualifier: '#NEVERISSUED', address: walletA,
    });
    check('add-tag of an unissued qualifier -> 502', t2.status === 502, t2.json);
    check('502 error names unknown qualifier', /unknown qualifier/i.test(t2.json.error ?? ''), t2.json);

    // --- 2. duplicate name -> 502 (policy ALLOWed, node failed) ---
    const i2 = await c1.post('/v1/assets/issue-qualifier', {
      agentId: AGENT, name: '#QUAL', qty: '100', toAddress: walletA,
    });
    check('duplicate qualifier issue -> 502', i2.status === 502, i2.json);
    check('502 error names already-exists', /already exists/i.test(i2.json.error ?? ''), i2.json);

    // --- 3. bad bodies -> 400; bad shape -> 403 at the policy layer ---
    const b1 = await c1.post('/v1/assets/issue-qualifier', { agentId: AGENT, qty: '100', toAddress: walletA });
    check('missing name -> 400', b1.status === 400, b1.json);
    const b2 = await c1.post('/v1/assets/issue-qualifier', { agentId: AGENT, name: '#QUALX', toAddress: walletA });
    check('missing qty -> 400', b2.status === 400, b2.json);
    const b3 = await c1.post('/v1/assets/issue-qualifier', { agentId: AGENT, name: '#QUALX', qty: '100' });
    check('missing toAddress -> 400', b3.status === 400, b3.json);
    const b4 = await c1.post('/v1/assets/issue-qualifier', {
      agentId: AGENT, name: 'QUALX', qty: '100', toAddress: walletA,
    });
    check('name without # -> 400', b4.status === 400, b4.json);
    check('no-# error points at the qualifier route', /issue-qualifier|#/.test(b4.json.error ?? ''), b4.json);
    const b5 = await c1.post('/v1/assets/issue-qualifier', {
      agentId: AGENT, name: '##QUAL', qty: '100', toAddress: walletA,
    });
    check('name with ## -> 403', b5.status === 403, b5.json);
    check('double-# deny carries ASSET_NAME_REJECTED',
      b5.json.decision?.reasonCodes?.includes('ASSET_NAME_REJECTED'));
    const b6 = await c1.post('/v1/assets/issue-qualifier', {
      agentId: AGENT, name: '#AB', qty: '100', toAddress: walletA,
    });
    check('segment under 3 chars -> 403', b6.status === 403, b6.json);
    check('short-segment deny carries ASSET_NAME_REJECTED',
      b6.json.decision?.reasonCodes?.includes('ASSET_NAME_REJECTED'));

    // --- 4. hold flow: unknown destination holds, approve replays the params ---
    const i4 = await c1.post('/v1/assets/issue-qualifier', {
      agentId: AGENT, name: '#QUALH', qty: '100', toAddress: walletB,
      units: 4, reissuable: true, ipfsHash: 'QmHeld',
    });
    check('qualifier issue to unknown dest -> 202 hold', i4.status === 202 && i4.json.decision?.kind === 'REQUIRE_APPROVAL', i4.json);
    check('hold carries DESTINATION_NOT_ALLOWLISTED',
      i4.json.decision?.reasonCodes?.includes('DESTINATION_NOT_ALLOWLISTED'));
    const ap1 = await c1.post(`/v1/intents/${i4.json.intent.id}/approve`, { approver: 'qualifier-test' });
    check('approve executes the held qualifier issue (200)', ap1.status === 200 && typeof ap1.json.txid === 'string', ap1.json);
    const g4 = await c1.get('/v1/assets/%23QUALH');
    check('approved issue recorded the submitted units / ipfs hash',
      g4?.units === 4 && g4?.ipfsHash === 'QmHeld', g4);
    const ap1b = await c1.post(`/v1/intents/${i4.json.intent.id}/approve`, { approver: 'qualifier-test' });
    check('re-approve returns 409', ap1b.status === 409, ap1b.json);

    // --- 5. deny flow ---
    const i5 = await c1.post('/v1/assets/issue-qualifier', {
      agentId: AGENT, name: '#QUALD', qty: '100', toAddress: walletB,
    });
    check('deny-candidate qualifier issue held (202)', i5.status === 202, i5.json);
    const dn1 = await c1.post(`/v1/intents/${i5.json.intent.id}/deny`, { approver: 'qualifier-test' });
    check('deny returns denied:true', dn1.status === 200 && dn1.json.denied === true, dn1.json);
    check('denied qualifier was never created', (await c1.get('/v1/assets/%23QUALD'))?.error !== undefined);
    const ap2 = await c1.post(`/v1/intents/${i5.json.intent.id}/approve`, { approver: 'qualifier-test' });
    check('approving a denied qualifier issue returns 409', ap2.status === 409, ap2.json);

    // --- 6. issue-dimension holds: tighten the issue threshold to 0 ---
    const tight = await c1.put(`/v1/policies/${AGENT}`, {
      ...base, agentId: AGENT, allowedDestinations: [walletA, walletC], assetNamePattern: PATTERN,
      approvalAboveIssueQtyBaseUnits: '0',
    });
    check('issue threshold tightened to 0', tight.status === 200);
    const i6 = await c1.post('/v1/assets/issue-qualifier', {
      agentId: AGENT, name: '#QUALT', qty: '100', toAddress: walletC,
    });
    check('qualifier issue above issue threshold -> 202 hold', i6.status === 202 && i6.json.decision?.kind === 'REQUIRE_APPROVAL', i6.json);
    check('hold carries ABOVE_APPROVAL_THRESHOLD',
      i6.json.decision?.reasonCodes?.includes('ABOVE_APPROVAL_THRESHOLD'));
    const ap3 = await c1.post(`/v1/intents/${i6.json.intent.id}/approve`, { approver: 'qualifier-test' });
    check('approve of threshold-held qualifier issue -> 200', ap3.status === 200, ap3.json);

    // --- 7. blocked destination DENYs ---
    const blocked = await c1.put(`/v1/policies/${AGENT}`, {
      ...base, agentId: AGENT, allowedDestinations: [walletA, walletC], assetNamePattern: PATTERN,
      approvalAboveIssueQtyBaseUnits: '5000', blockedDestinations: [walletE],
    });
    check('walletE blocked', blocked.status === 200);
    const i7 = await c1.post('/v1/assets/issue-qualifier', {
      agentId: AGENT, name: '#QUALE', qty: '100', toAddress: walletE,
    });
    check('qualifier issue to a blocked address -> 403', i7.status === 403, i7.json);
    check('blocked deny carries DESTINATION_BLOCKED',
      i7.json.decision?.reasonCodes?.includes('DESTINATION_BLOCKED'));

    // --- 8. issue cap DENYs ---
    const capped = await c1.put(`/v1/policies/${AGENT}`, {
      ...base, agentId: AGENT, allowedDestinations: [walletA, walletC], assetNamePattern: PATTERN,
      maxIssueQtyBaseUnits: '50',
    });
    check('issue cap tightened to 50', capped.status === 200);
    const i8 = await c1.post('/v1/assets/issue-qualifier', {
      agentId: AGENT, name: '#QUALC', qty: '100', toAddress: walletA,
    });
    check('qualifier issue above the issue cap -> 403', i8.status === 403, i8.json);
    check('cap deny carries ISSUE_CAP_EXCEEDED',
      i8.json.decision?.reasonCodes?.includes('ISSUE_CAP_EXCEEDED'));

    // --- 9. rolling 24h issue budget: a qualifier issue counts like any issuance ---
    const budBase = await c1.get(`/v1/policies/${BUDGET_AGENT}`);
    const budSet = await c1.put(`/v1/policies/${BUDGET_AGENT}`, {
      ...budBase, agentId: BUDGET_AGENT, allowedDestinations: [walletA], assetNamePattern: PATTERN,
      dailyIssueBudgetBaseUnits: '150',
    });
    check('budget agent policy set (24h budget 150)', budSet.status === 200);
    const bI1 = await c1.post('/v1/assets/issue-qualifier', {
      agentId: BUDGET_AGENT, name: '#BUD1', qty: '100', toAddress: walletA,
    });
    check('first qualifier issue inside the budget ALLOWs', bI1.status === 200, bI1.json);
    const bI2 = await c1.post('/v1/assets/issue-qualifier', {
      agentId: BUDGET_AGENT, name: '#BUD2', qty: '100', toAddress: walletA,
    });
    check('second qualifier issue over the budget -> 403', bI2.status === 403, bI2.json);
    check('budget deny carries DAILY_ISSUE_BUDGET_EXCEEDED',
      bI2.json.decision?.reasonCodes?.includes('DAILY_ISSUE_BUDGET_EXCEEDED'));

    // --- 10. the pattern is applied after the leading `#`: the default
    // pattern matches the remainder, so it does not block a qualifier
    // issue by itself (an issue under the untouched default policy is
    // held for its unknown destination, since the default allowlist is
    // empty — proved by the hold in section 4, not by a name deny).
    const dpBase = await c1.get(`/v1/policies/${DEFAULT_AGENT}`);
    const dpSet = await c1.put(`/v1/policies/${DEFAULT_AGENT}`, {
      ...dpBase, agentId: DEFAULT_AGENT, allowedDestinations: [walletA],
      assetNamePattern: '^[A-Z0-9._]{3,30}$',
    });
    check('default-pattern policy set (allowlisted dest)', dpSet.status === 200);
    const d1 = await c1.post('/v1/assets/issue-qualifier', {
      agentId: DEFAULT_AGENT, name: '#QUALDP', qty: '100', toAddress: walletA,
    });
    check('qualifier issue under the default pattern ALLOWs', d1.status === 200 && d1.json.decision?.kind === 'ALLOW', d1.json);

    // --- 11. simulate op:'qualifier' has zero side effects ---
    const restored = await c1.put(`/v1/policies/${AGENT}`, {
      ...base, agentId: AGENT, allowedDestinations: [walletA, walletC], assetNamePattern: PATTERN,
    });
    check('policy restored', restored.status === 200);
    const seqBefore = await lastSeq();
    const s1 = await c1.post('/v1/intents/simulate', {
      op: 'qualifier', agentId: AGENT, assetName: '#QUALSIM', qty: '100', destination: walletA,
    });
    check('simulate qualifier -> 200', s1.status === 200, s1.json);
    check('simulate flags simulated:true', s1.json.simulated === true);
    check('simulate qualifier decision is ALLOW', s1.json.decision?.kind === 'ALLOW', s1.json.decision);
    check('simulate qualifier funding is the 1000 RVN fee + 5000 sat miner fee',
      s1.json.funding?.asset === 'RVN' && s1.json.funding?.requiredBaseUnits === '100000005000' && s1.json.funding?.funded === true, s1.json.funding);
    check('simulate intent id is sim-namespaced', s1.json.decision?.intentId?.startsWith('sim-'));
    check('audit seq unchanged by simulation', (await lastSeq()) === seqBefore);
    const pending = await c1.get('/v1/intents/pending');
    check('simulation created no pending intent',
      !pending.pending.some((p: any) => String(p.intent.id).startsWith('sim-')));
    check('simulation created no asset', (await c1.get('/v1/assets/%23QUALSIM'))?.error !== undefined);
    const s2 = await c1.post('/v1/intents/simulate', {
      op: 'qualifier', agentId: AGENT, assetName: 'QUALSIM', qty: '100', destination: walletA,
    });
    check('simulate qualifier without # -> DENY', s2.json.decision?.kind === 'DENY', s2.json.decision);
    check('simulate no-# deny carries ASSET_NAME_REJECTED',
      s2.json.decision?.reasonCodes?.includes('ASSET_NAME_REJECTED'));
    const s3 = await c1.post('/v1/intents/simulate', {
      op: 'bogus', agentId: AGENT, assetName: '#QUALSIM', qty: '100', destination: walletA,
    });
    check("simulate with an unknown op -> 400", s3.status === 400, s3.json);

    // --- 12. per-kind rate-limit bucket accepts issue_qualifier ---
    const rlBase = await c1.get(`/v1/policies/${RL_AGENT}`);
    const rlSet = await c1.put(`/v1/policies/${RL_AGENT}`, {
      ...rlBase, agentId: RL_AGENT, allowedDestinations: [walletF], assetNamePattern: PATTERN,
      rateLimitKindLimits: { issue_qualifier: { maxOps: 1, windowSeconds: 3600 } },
    });
    check('policy with a qualifier-issue kind-limit PUTs (kind is known)', rlSet.status === 200, rlSet.json);
    const r1 = await c1.post('/v1/assets/issue-qualifier', {
      agentId: RL_AGENT, name: '#RL1', qty: '100', toAddress: walletF,
    });
    check('first qualifier issue under the kind bucket ALLOWs', r1.status === 200, r1.json);
    const r2 = await c1.post('/v1/assets/issue-qualifier', {
      agentId: RL_AGENT, name: '#RL2', qty: '100', toAddress: walletF,
    });
    check('second qualifier issue in the window -> 429', r2.status === 429, r2.json);
    check('429 carries RATE_LIMIT_EXCEEDED',
      r2.json.decision?.reasonCodes?.includes('RATE_LIMIT_EXCEEDED'));

    // --- 13. chain + listing ---
    const audit = await c1.get('/v1/audit?limit=200');
    check('audit chain is valid', audit.chainValid === true);
    const list = await c1.get('/v1/assets?pattern=*QUAL*');
    check('asset listing includes #QUAL', Array.isArray(list.assets) && list.assets.some((a: any) => a.name === '#QUAL'), list);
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
    const g1 = await c2.post('/v1/assets/issue-qualifier', {
      agentId: AGENT, name: '#QUAL', qty: '100', toAddress: wallet2,
    });
    check('qualifier issue on a 0-RVN wallet -> 403', g1.status === 403, g1.json);
    check('403 carries INSUFFICIENT_RVN_BALANCE',
      g1.json.decision?.reasonCodes?.includes('INSUFFICIENT_RVN_BALANCE'));
    check('403 carries the funding object (100000005000 sat required, 0 held)',
      g1.json.funding?.asset === 'RVN' && g1.json.funding?.requiredBaseUnits === '100000005000' &&
      g1.json.funding?.balanceBaseUnits === '0' && g1.json.funding?.funded === false, g1.json.funding);
    const g2 = await c2.post('/v1/intents/simulate', {
      op: 'qualifier', agentId: AGENT, assetName: '#QUAL', qty: '100', destination: wallet2,
    });
    check('simulate qualifier on a 0-RVN wallet -> DENY', g2.json.decision?.kind === 'DENY', g2.json.decision);
    check('simulate funding agrees (100000005000 required, 0 held)',
      g2.json.funding?.requiredBaseUnits === '100000005000' && g2.json.funding?.balanceBaseUnits === '0', g2.json.funding);
  } finally {
    api2.kill();
  }

  console.log(failures ? `qualifier-issue-test: ${failures} FAILURES` : 'qualifier-issue-test: all green');
  if (failures) process.exitCode = 1;
}

main().catch((e) => {
  console.error('FAIL: unexpected error', e);
  process.exit(1);
});
