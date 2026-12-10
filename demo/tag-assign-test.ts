/**
 * tag-assign-test: checks for the POST /v1/assets/add-tag and
 * POST /v1/assets/remove-tag policy-gated flows (v0.50.0).
 *
 *  pnpm test:tag-assign
 *
 * Boots the real API as a child process (MOCK_RVN=true) and asserts:
 *   - assigning a `#QUALIFIER` tag to an address ALLOWs and the
 *     tag-check reads then report it (a second addtag of the same tag
 *     -> 502, "already has tag"); the qualifier must have been issued
 *     first (v0.56.0 — an unissued qualifier -> 502, "unknown qualifier")
 *   - removing the tag ALLOWs and the tag-check reads then report it
 *     gone (a second removetag -> 502, "does not have tag")
 *   - a tag assignment is evaluated like a transfer (and like a
 *     freeze): transfer approval threshold, destination allowlist,
 *     blocked destinations, and the asset-name pattern applied after
 *     the leading `#` (the default pattern matches the remainder, so
 *     it does not block an assignment by itself)
 *   - a tag assignment has no quantity (qty fixed at 1) and costs only
 *     the estimated miner fee: a 0-RVN wallet is refused with
 *     INSUFFICIENT_RVN_BALANCE (403) on submit and in simulate
 *   - held tag assignments approve/deny through the normal resolution path
 *   - malformed qualifier / no `#` -> 403 ASSET_NAME_REJECTED at the
 *     policy layer; the node's own refusals surface as 502
 *   - per-kind rate-limit buckets accept add_tag / remove_tag
 *   - invalid bodies -> 400; op:'addtag' / op:'removetag' work in
 *     simulate with zero side effects
 *   - the audit chain stays valid
 *
 * Plus mock-direct units (node seam) and stubbed-fetch units (real
 * client sends `addtag` / `removetag` with [qualifier, address]).
 *
 * Nothing touches the network: the API is localhost-only.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { MockRvnNode } from '../src/rvn/mock.js';
import { RvnRpcClient } from '../src/rvn/client.js';

const repo = process.cwd();
const tsx = join(repo, 'node_modules', '.bin', 'tsx');

const API1_PORT = 3158;
const API1 = `http://127.0.0.1:${API1_PORT}`;
const API2_PORT = 3159;
const API2 = `http://127.0.0.1:${API2_PORT}`;
const AGENT = 'tag-assign-agent';
const RL_AGENT = 'tag-assign-rl-agent';
const PATTERN = '^#?[A-Z0-9._]{3,30}$';
const QUAL = '#KYC';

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
  // Qualifiers must be issued before they can be assigned (v0.56.0):
  // the mock enforces qualifier existence on addtag / removetag now.
  await mock.issueQualifierAsset({ name: QUAL, qty: '100', toAddress: 'addr1' });
  await mock.issueQualifierAsset({ name: '#ACCREDITED', qty: '100', toAddress: 'addr1' });
  check('mock: qualifier issued before assignment', (await mock.getAssetData(QUAL))?.name === QUAL);
  let unknownErr = '';
  try {
    await mock.addTag({ qualifier: '#NEVERISSUED', address: 'addr1' });
  } catch (err) {
    unknownErr = err instanceof Error ? err.message : String(err);
  }
  check('mock: addTag of an unissued qualifier throws unknown qualifier', /unknown qualifier/.test(unknownErr), unknownErr);
  check('mock: failed addTag assigns nothing',
    (await mock.checkTag('#NEVERISSUED', 'addr1')) === false);
  check('mock: fresh address holds no tags',
    (await mock.checkTag(QUAL, 'addr1')) === false);
  const addTx = await mock.addTag({ qualifier: QUAL, address: 'addr1' });
  check('mock: addTag returns a txid', typeof addTx === 'string' && addTx.length > 0);
  check('mock: address holds the tag after addTag',
    (await mock.checkTag(QUAL, 'addr1')) === true);
  check('mock: listTagsForAddress returns the assigned tag',
    JSON.stringify(await mock.listTagsForAddress('addr1')) === JSON.stringify([QUAL]));
  const before = BigInt(await mock.getRvnBalance());
  await mock.addTag({ qualifier: '#accredited', address: 'addr1' });
  const after = BigInt(await mock.getRvnBalance());
  // Default fee rate 10,000 sat/kB * 350 vB, ceiling division = 3,500 sat.
  check('mock: addTag debits exactly the estimated miner fee (3500 sat)',
    before - after === 3500n, { before: before.toString(), after: after.toString() });
  check('mock: lowercase qualifier is stored uppercased',
    JSON.stringify(await mock.listTagsForAddress('addr1')) === JSON.stringify(['#ACCREDITED', '#KYC']));
  let doubleErr = '';
  try {
    await mock.addTag({ qualifier: QUAL, address: 'addr1' });
  } catch (err) {
    doubleErr = err instanceof Error ? err.message : String(err);
  }
  check('mock: double addTag throws already-has-tag', /already has tag/.test(doubleErr), doubleErr);
  check('mock: double addTag leaves the tag in place',
    (await mock.checkTag(QUAL, 'addr1')) === true);
  for (const bad of ['KYC', '##KYC', '#KYC/', '#', '']) {
    let badErr = '';
    try {
      await mock.addTag({ qualifier: bad, address: 'addr1' });
    } catch (err) {
      badErr = err instanceof Error ? err.message : String(err);
    }
    check(`mock: addTag with malformed qualifier ${JSON.stringify(bad)} throws`,
      /invalid qualifier/.test(badErr), badErr);
  }
  let addrErr = '';
  try {
    await mock.addTag({ qualifier: QUAL, address: '' });
  } catch (err) {
    addrErr = err instanceof Error ? err.message : String(err);
  }
  check('mock: addTag without an address throws', /address is required/.test(addrErr), addrErr);
  // A 0-RVN addTag attempt from a throwaway address throws before any
  // state moves.
  const throwaway = await mock.getNewAddress();
  let poorErr = '';
  try {
    await mock.addTag({ qualifier: QUAL, address: 'addr2', fromAddress: throwaway });
  } catch (err) {
    poorErr = err instanceof Error ? err.message : String(err);
  }
  check('mock: addTag from a 0-RVN address throws insufficient RVN',
    /insufficient RVN balance for addtag miner fee/.test(poorErr), poorErr);
  check('mock: failed addTag assigns nothing',
    (await mock.checkTag(QUAL, 'addr2')) === false);
  const rmTx = await mock.removeTag({ qualifier: QUAL, address: 'addr1' });
  check('mock: removeTag returns a txid', typeof rmTx === 'string' && rmTx.length > 0);
  check('mock: address no longer holds the tag after removeTag',
    (await mock.checkTag(QUAL, 'addr1')) === false);
  check('mock: listTagsForAddress drops the removed tag',
    JSON.stringify(await mock.listTagsForAddress('addr1')) === JSON.stringify(['#ACCREDITED']));
  const beforeRm = BigInt(await mock.getRvnBalance());
  await mock.removeTag({ qualifier: '#ACCREDITED', address: 'addr1' });
  const afterRm = BigInt(await mock.getRvnBalance());
  check('mock: removeTag debits exactly the estimated miner fee (3500 sat)',
    beforeRm - afterRm === 3500n, { before: beforeRm.toString(), after: afterRm.toString() });
  let doubleRmErr = '';
  try {
    await mock.removeTag({ qualifier: QUAL, address: 'addr1' });
  } catch (err) {
    doubleRmErr = err instanceof Error ? err.message : String(err);
  }
  check('mock: double removeTag throws does-not-have-tag', /does not have tag/.test(doubleRmErr), doubleRmErr);
  let neverErr = '';
  try {
    await mock.removeTag({ qualifier: QUAL, address: 'addr2' });
  } catch (err) {
    neverErr = err instanceof Error ? err.message : String(err);
  }
  check('mock: removing a tag an address never held throws does-not-have-tag',
    /does not have tag/.test(neverErr), neverErr);
  // A 0-RVN removetag attempt throws before any state moves.
  await mock.addTag({ qualifier: QUAL, address: 'addr2' });
  let poorRmErr = '';
  try {
    await mock.removeTag({ qualifier: QUAL, address: 'addr2', fromAddress: throwaway });
  } catch (err) {
    poorRmErr = err instanceof Error ? err.message : String(err);
  }
  check('mock: removeTag from a 0-RVN address throws insufficient RVN',
    /insufficient RVN balance for removetag miner fee/.test(poorRmErr), poorRmErr);
  check('mock: failed removeTag leaves the tag in place',
    (await mock.checkTag(QUAL, 'addr2')) === true);

  // ================= units: real client (stubbed fetch) =================
  const realFetch = globalThis.fetch;
  try {
    const seenCalls: Array<{ method: string; params: unknown[] }> = [];
    globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
      seenCalls.push(JSON.parse(String(init?.body ?? '{}')) as { method: string; params: unknown[] });
      return new Response(JSON.stringify({ result: 'stub-txid-tag', error: null }), { status: 200 });
    }) as unknown as typeof fetch;
    const client = new RvnRpcClient({ url: 'http://127.0.0.1:1', user: 'u', pass: 'p' });
    const aTx = await client.addTag({ qualifier: '#kyc', address: 'addr1' });
    check('real client: addtag returns the txid', aTx === 'stub-txid-tag', aTx);
    check('real client: addtag called with [QUALIFIER, address] (uppercased)',
      seenCalls[0]?.method === 'addtag' && JSON.stringify(seenCalls[0]?.params) === JSON.stringify(['#KYC', 'addr1']), seenCalls);
    const rTx = await client.removeTag({ qualifier: '#kyc', address: 'addr1' });
    check('real client: removetag returns the txid', rTx === 'stub-txid-tag', rTx);
    check('real client: removetag called with [QUALIFIER, address] (uppercased)',
      seenCalls[1]?.method === 'removetag' && JSON.stringify(seenCalls[1]?.params) === JSON.stringify(['#KYC', 'addr1']), seenCalls);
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

    // The tag agent opts in with a pattern that permits one leading
    // `#` (the default pattern matches the remainder, so it would not
    // block an assignment by itself — the opt-in pattern documents
    // the intent explicitly).
    const base = await c1.get(`/v1/policies/${AGENT}`);
    const policyRes = await c1.put(`/v1/policies/${AGENT}`, {
      ...base, agentId: AGENT, allowedDestinations: [walletA], assetNamePattern: PATTERN,
    });
    check('policy set for tag-assign-agent (# pattern, walletA allowlisted)', policyRes.status === 200, policyRes.json);

    // Qualifiers must be issued before they can be assigned (v0.56.0):
    // the mock enforces qualifier existence on addtag / removetag now,
    // so the qualifiers this suite assigns are issued first (chain-global,
    // so one issuance covers every agent below, including the RL agent).
    for (const qual of ['#KYC', '#ALIAS', '#OTHER']) {
      const issued = await c1.post('/v1/assets/issue-qualifier', {
        agentId: AGENT, name: qual, qty: '100', toAddress: walletA,
      });
      check(`qualifier ${qual} issued before assignment`, issued.status === 200 && issued.json.decision?.kind === 'ALLOW', issued.json);
    }

    const lastSeq = async (): Promise<number> => {
      const tail = await c1.get('/v1/audit?limit=1');
      return tail.entries.length ? tail.entries[0].seq : 0;
    };
    const tagged = async (address: string): Promise<boolean> => {
      const r = await c1.get(`/v1/assets/check-tag?address=${address}&qualifier=%23KYC`);
      return r.tagged === true;
    };

    // --- 1. add-tag ALLOWs and the tag-check reads prove it ---
    const a1 = await c1.post('/v1/assets/add-tag', {
      agentId: AGENT, qualifier: QUAL, address: walletA,
    });
    check('add-tag #KYC @ walletA -> ALLOW (200)', a1.status === 200 && a1.json.decision?.kind === 'ALLOW', a1.json);
    check('add-tag returns a txid', typeof a1.json.txid === 'string' && a1.json.txid.length > 0);
    check('intent kind is add_tag', a1.json.intent?.kind === 'add_tag');
    check('add-tag qty is fixed at 1', a1.json.intent?.qtyBaseUnits === '1');
    check('check-tag reports the tag after add-tag', await tagged(walletA));
    const tagsA = await c1.get(`/v1/assets/tags/${walletA}`);
    check('list-tags names #KYC after add-tag',
      JSON.stringify(tagsA.tags) === JSON.stringify([QUAL]), tagsA);

    // --- 2. second add-tag of the same tag -> 502 (node: already has tag) ---
    const a2 = await c1.post('/v1/assets/add-tag', {
      agentId: AGENT, qualifier: QUAL, address: walletA,
    });
    check('add-tag of a tag already held -> 502', a2.status === 502, a2.json);
    check('502 error names already-has-tag', /already has tag/i.test(a2.json.error ?? ''), a2.json);

    // --- 2b. add-tag of a qualifier that was never issued -> 502 ---
    const a2b = await c1.post('/v1/assets/add-tag', {
      agentId: AGENT, qualifier: '#NEVERISSUED', address: walletA,
    });
    check('add-tag of an unissued qualifier -> 502', a2b.status === 502, a2b.json);
    check('502 error names unknown qualifier', /unknown qualifier/i.test(a2b.json.error ?? ''), a2b.json);

    // --- 3. remove-tag ALLOWs and the tag-check reads prove it ---
    const r1 = await c1.post('/v1/assets/remove-tag', {
      agentId: AGENT, qualifier: QUAL, address: walletA,
    });
    check('remove-tag #KYC @ walletA -> ALLOW (200)', r1.status === 200 && r1.json.decision?.kind === 'ALLOW', r1.json);
    check('intent kind is remove_tag', r1.json.intent?.kind === 'remove_tag');
    check('check-tag reports the tag gone after remove-tag', (await tagged(walletA)) === false);
    const tagsA2 = await c1.get(`/v1/assets/tags/${walletA}`);
    check('list-tags is empty after remove-tag',
      JSON.stringify(tagsA2.tags) === '[]', tagsA2);

    // --- 4. second remove-tag of the same tag -> 502 (node: does not have tag) ---
    const r2 = await c1.post('/v1/assets/remove-tag', {
      agentId: AGENT, qualifier: QUAL, address: walletA,
    });
    check('remove-tag of a tag not held -> 502', r2.status === 502, r2.json);
    check('502 error names does-not-have-tag', /does not have tag/i.test(r2.json.error ?? ''), r2.json);

    // --- 5. hold flow: add-tag then remove-tag an unknown destination ---
    const a3 = await c1.post('/v1/assets/add-tag', {
      agentId: AGENT, qualifier: QUAL, address: walletB,
    });
    check('add-tag to unknown dest -> 202 hold', a3.status === 202 && a3.json.decision?.kind === 'REQUIRE_APPROVAL', a3.json);
    check('hold carries DESTINATION_NOT_ALLOWLISTED',
      a3.json.decision?.reasonCodes?.includes('DESTINATION_NOT_ALLOWLISTED'));
    const ap0 = await c1.post(`/v1/intents/${a3.json.intent.id}/approve`, { approver: 'tag-assign-test' });
    check('approve executes the add-tag (200)', ap0.status === 200 && typeof ap0.json.txid === 'string', ap0.json);
    check('tag present after approved add-tag', await tagged(walletB));
    const r3 = await c1.post('/v1/assets/remove-tag', {
      agentId: AGENT, qualifier: QUAL, address: walletB,
    });
    check('remove-tag to unknown dest -> 202 hold', r3.status === 202 && r3.json.decision?.kind === 'REQUIRE_APPROVAL', r3.json);
    const ap1 = await c1.post(`/v1/intents/${r3.json.intent.id}/approve`, { approver: 'tag-assign-test' });
    check('approve executes the remove-tag (200)', ap1.status === 200 && typeof ap1.json.txid === 'string', ap1.json);
    check('tag gone after approved remove-tag', (await tagged(walletB)) === false);
    const r3b = await c1.post('/v1/assets/remove-tag', {
      agentId: AGENT, qualifier: QUAL, address: walletB,
    });
    // walletB is still not allowlisted, so the policy holds it again —
    // the not-held refusal surfaces when the hold is approved.
    check('second remove-tag @ walletB held again (202)', r3b.status === 202, r3b.json);
    const ap1b = await c1.post(`/v1/intents/${r3b.json.intent.id}/approve`, { approver: 'tag-assign-test' });
    check('approving the second remove-tag -> 502 does-not-have-tag', ap1b.status === 502, ap1b.json);
    check('502 error names does-not-have-tag', /does not have tag/i.test(ap1b.json.error ?? ''), ap1b.json);
    const ap2 = await c1.post(`/v1/intents/${r3.json.intent.id}/approve`, { approver: 'tag-assign-test' });
    check('re-approve returns 409', ap2.status === 409, ap2.json);

    // --- 6. transfer-dimension holds: tighten the transfer threshold to 0 ---
    const tight = await c1.put(`/v1/policies/${AGENT}`, {
      ...base, agentId: AGENT, allowedDestinations: [walletA, walletC], assetNamePattern: PATTERN,
      approvalAboveTransferQtyBaseUnits: '0',
    });
    check('transfer threshold tightened to 0', tight.status === 200);
    const a4 = await c1.post('/v1/assets/add-tag', {
      agentId: AGENT, qualifier: QUAL, address: walletC,
    });
    check('add-tag above transfer threshold -> 202 hold', a4.status === 202, a4.json);
    check('hold carries ABOVE_APPROVAL_THRESHOLD',
      a4.json.decision?.reasonCodes?.includes('ABOVE_APPROVAL_THRESHOLD'));
    const ap3 = await c1.post(`/v1/intents/${a4.json.intent.id}/approve`, { approver: 'tag-assign-test' });
    check('approve of threshold-held add-tag -> 200', ap3.status === 200, ap3.json);
    check('tag present after threshold-held add-tag', await tagged(walletC));
    const r4 = await c1.post('/v1/assets/remove-tag', {
      agentId: AGENT, qualifier: QUAL, address: walletC,
    });
    check('remove-tag above transfer threshold -> 202 hold', r4.status === 202 && r4.json.decision?.kind === 'REQUIRE_APPROVAL', r4.json);
    const ap4 = await c1.post(`/v1/intents/${r4.json.intent.id}/approve`, { approver: 'tag-assign-test' });
    check('approve of threshold-held remove-tag -> 200', ap4.status === 200, ap4.json);
    check('tag gone after threshold-held remove-tag', (await tagged(walletC)) === false);

    // --- 7. deny flow ---
    const tight2 = await c1.put(`/v1/policies/${AGENT}`, {
      ...base, agentId: AGENT, allowedDestinations: [walletA, walletC, walletD], assetNamePattern: PATTERN,
      approvalAboveTransferQtyBaseUnits: '0',
    });
    check('walletD allowlisted', tight2.status === 200);
    const a5 = await c1.post('/v1/assets/add-tag', {
      agentId: AGENT, qualifier: QUAL, address: walletD,
    });
    check('deny-agent add-tag held (202)', a5.status === 202, a5.json);
    const dn1 = await c1.post(`/v1/intents/${a5.json.intent.id}/deny`, { approver: 'tag-assign-test' });
    check('deny returns denied:true', dn1.status === 200 && dn1.json.denied === true, dn1.json);
    check('denied add-tag assigns nothing', (await tagged(walletD)) === false);
    const ap5 = await c1.post(`/v1/intents/${a5.json.intent.id}/approve`, { approver: 'tag-assign-test' });
    check('approving a denied add-tag returns 409', ap5.status === 409, ap5.json);

    // --- 8. blocked destination DENYs ---
    const blocked = await c1.put(`/v1/policies/${AGENT}`, {
      ...base, agentId: AGENT, allowedDestinations: [walletA, walletC, walletD], assetNamePattern: PATTERN,
      blockedDestinations: [walletE],
    });
    check('walletE blocked', blocked.status === 200);
    const a6 = await c1.post('/v1/assets/add-tag', {
      agentId: AGENT, qualifier: QUAL, address: walletE,
    });
    check('add-tag of a blocked address -> 403', a6.status === 403, a6.json);
    check('blocked deny carries DESTINATION_BLOCKED',
      a6.json.decision?.reasonCodes?.includes('DESTINATION_BLOCKED'));

    // --- 9. name pattern: no `#` / double `#` -> DENY ---
    const a7 = await c1.post('/v1/assets/add-tag', {
      agentId: AGENT, qualifier: 'KYC', address: walletA,
    });
    check('add-tag without # -> 403', a7.status === 403, a7.json);
    check('no-# deny carries ASSET_NAME_REJECTED',
      a7.json.decision?.reasonCodes?.includes('ASSET_NAME_REJECTED'));
    const a8 = await c1.post('/v1/assets/add-tag', {
      agentId: AGENT, qualifier: '##KYC', address: walletA,
    });
    check('add-tag with ## -> 403', a8.status === 403, a8.json);
    check('double-# deny carries ASSET_NAME_REJECTED',
      a8.json.decision?.reasonCodes?.includes('ASSET_NAME_REJECTED'));
    const a9 = await c1.post('/v1/assets/remove-tag', {
      agentId: AGENT, qualifier: 'KYC', address: walletA,
    });
    check('remove-tag without # -> 403', a9.status === 403, a9.json);
    check('remove-tag no-# deny carries ASSET_NAME_REJECTED',
      a9.json.decision?.reasonCodes?.includes('ASSET_NAME_REJECTED'));

    // --- 10. bad bodies -> 400, aliases accepted ---
    const b1 = await c1.post('/v1/assets/add-tag', { agentId: AGENT, address: walletA });
    check('missing qualifier -> 400', b1.status === 400, b1.json);
    const b2 = await c1.post('/v1/assets/add-tag', { agentId: AGENT, qualifier: QUAL });
    check('missing address -> 400', b2.status === 400, b2.json);
    const b3 = await c1.post('/v1/assets/add-tag', {
      agentId: AGENT, qualifier: QUAL, address: walletA, qty: '2',
    });
    check("qty '2' -> 400", b3.status === 400, b3.json);
    const b4 = await c1.post('/v1/assets/add-tag', {
      agentId: AGENT, qualifier: QUAL, address: walletF, qty: '1',
    });
    check("qty '1' is accepted (202 hold, threshold still 0)", b4.status === 202, b4.json);
    await c1.post(`/v1/intents/${b4.json.intent.id}/deny`, { approver: 'tag-assign-test' });
    const b5 = await c1.post('/v1/assets/add-tag', {
      agentId: AGENT, name: '#ALIAS', toAddress: walletA,
    });
    check('name/toAddress aliases accepted (ALLOW)', b5.status === 200 && b5.json.decision?.kind === 'ALLOW', b5.json);
    check('alias add-tag uppercases the qualifier',
      b5.json.intent?.assetName === '#ALIAS', b5.json.intent);
    const b6 = await c1.post('/v1/assets/remove-tag', {
      agentId: AGENT, name: '#ALIAS', toAddress: walletA,
    });
    check('remove-tag aliases accepted (ALLOW)', b6.status === 200, b6.json);

    // --- 11. simulate op:'addtag' / op:'removetag' have zero side effects ---
    const restored = await c1.put(`/v1/policies/${AGENT}`, {
      ...base, agentId: AGENT, allowedDestinations: [walletA, walletC, walletD], assetNamePattern: PATTERN,
      approvalAboveTransferQtyBaseUnits: '5000',
    });
    check('transfer threshold restored', restored.status === 200);
    const seqBefore = await lastSeq();
    const s1 = await c1.post('/v1/intents/simulate', {
      op: 'addtag', agentId: AGENT, assetName: QUAL, destination: walletA,
    });
    check('simulate addtag -> 200', s1.status === 200, s1.json);
    check('simulate flags simulated:true', s1.json.simulated === true);
    check('simulate addtag decision is ALLOW', s1.json.decision?.kind === 'ALLOW', s1.json.decision);
    check('simulate addtag funding is RVN miner-fee only',
      s1.json.funding?.asset === 'RVN' && s1.json.funding?.requiredBaseUnits === '3500' && s1.json.funding?.funded === true, s1.json.funding);
    check('audit seq unchanged by simulation', (await lastSeq()) === seqBefore);
    const pending = await c1.get('/v1/intents/pending');
    check('simulation created no pending intent',
      !pending.pending.some((p: any) => String(p.intent.id).startsWith('sim-')));
    check('simulation assigned nothing', (await tagged(walletA)) === false);
    const s2 = await c1.post('/v1/intents/simulate', {
      op: 'addtag', agentId: AGENT, assetName: 'KYC', destination: walletA,
    });
    check('simulate addtag without # -> DENY', s2.json.decision?.kind === 'DENY', s2.json.decision);
    check('simulate no-# deny carries ASSET_NAME_REJECTED',
      s2.json.decision?.reasonCodes?.includes('ASSET_NAME_REJECTED'));
    const s3 = await c1.post('/v1/intents/simulate', {
      op: 'addtag', agentId: AGENT, assetName: QUAL, destination: walletB, qty: '2',
    });
    check("simulate addtag with qty '2' -> 400", s3.status === 400, s3.json);
    const s4 = await c1.post('/v1/intents/simulate', {
      op: 'addtag', agentId: AGENT, assetName: QUAL, destination: 'mtest1unknownxxxxxxxxxxxx',
    });
    check('simulate addtag to unknown dest -> REQUIRE_APPROVAL',
      s4.json.decision?.kind === 'REQUIRE_APPROVAL', s4.json.decision);
    // Assign the tag for real, then simulate the removal.
    await c1.post('/v1/assets/add-tag', { agentId: AGENT, qualifier: QUAL, address: walletA });
    const s5 = await c1.post('/v1/intents/simulate', {
      op: 'removetag', agentId: AGENT, assetName: QUAL, destination: walletA,
    });
    check('simulate removetag -> 200 with ALLOW', s5.status === 200 && s5.json.decision?.kind === 'ALLOW', s5.json);
    check('simulate removetag funding is RVN miner-fee only',
      s5.json.funding?.asset === 'RVN' && s5.json.funding?.requiredBaseUnits === '3500' && s5.json.funding?.funded === true, s5.json.funding);
    check('simulation removed nothing', await tagged(walletA));
    const s6 = await c1.post('/v1/intents/simulate', {
      op: 'removetag', agentId: AGENT, assetName: QUAL, destination: walletB, qty: '2',
    });
    check("simulate removetag with qty '2' -> 400", s6.status === 400, s6.json);

    // --- 12. per-kind rate-limit buckets accept add_tag / remove_tag ---
    const rlBase = await c1.get(`/v1/policies/${RL_AGENT}`);
    const rlSet = await c1.put(`/v1/policies/${RL_AGENT}`, {
      ...rlBase, agentId: RL_AGENT, allowedDestinations: [walletF], assetNamePattern: PATTERN,
      rateLimitKindLimits: { add_tag: { maxOps: 1, windowSeconds: 3600 } },
    });
    check('policy with an add_tag kind-limit PUTs (kind is known)', rlSet.status === 200, rlSet.json);
    const rlSet2 = await c1.put(`/v1/policies/${RL_AGENT}`, {
      ...rlBase, agentId: RL_AGENT, allowedDestinations: [walletF], assetNamePattern: PATTERN,
      rateLimitKindLimits: {
        add_tag: { maxOps: 1, windowSeconds: 3600 },
        remove_tag: { maxOps: 1, windowSeconds: 3600 },
      },
    });
    check('policy with add_tag + remove_tag kind-limits PUTs', rlSet2.status === 200, rlSet2.json);
    const rl1 = await c1.post('/v1/assets/add-tag', {
      agentId: RL_AGENT, qualifier: QUAL, address: walletF,
    });
    check('first add-tag under the kind bucket ALLOWs', rl1.status === 200, rl1.json);
    const rl2 = await c1.post('/v1/assets/add-tag', {
      agentId: RL_AGENT, qualifier: '#OTHER', address: walletF,
    });
    check('second add-tag in the window -> 429', rl2.status === 429, rl2.json);
    check('429 carries RATE_LIMIT_EXCEEDED',
      rl2.json.decision?.reasonCodes?.includes('RATE_LIMIT_EXCEEDED'));

    // --- 13. chain + listing ---
    const audit = await c1.get('/v1/audit?limit=200');
    check('audit chain is valid', audit.chainValid === true);
    const holders = await c1.get('/v1/assets/addresses-for-tag?qualifier=%23KYC');
    check('addresses-for-tag lists the tagged wallets',
      Array.isArray(holders.addresses) && holders.addresses.includes(walletA), holders);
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
    // The tag does not exist here — the funding gate fires before
    // execution, so the refusal still proves the miner-fee requirement.
    const g1 = await c2.post('/v1/assets/add-tag', {
      agentId: AGENT, qualifier: QUAL, address: wallet2,
    });
    check('add-tag on a 0-RVN wallet -> 403', g1.status === 403, g1.json);
    check('403 carries INSUFFICIENT_RVN_BALANCE',
      g1.json.decision?.reasonCodes?.includes('INSUFFICIENT_RVN_BALANCE'));
    check('403 carries the funding object (3500 sat required, 0 held)',
      g1.json.funding?.asset === 'RVN' && g1.json.funding?.requiredBaseUnits === '3500' &&
      g1.json.funding?.balanceBaseUnits === '0' && g1.json.funding?.funded === false, g1.json.funding);
    const g2 = await c2.post('/v1/intents/simulate', {
      op: 'addtag', agentId: AGENT, assetName: QUAL, destination: wallet2,
    });
    check('simulate addtag on a 0-RVN wallet -> DENY', g2.json.decision?.kind === 'DENY', g2.json.decision);
    check('simulate funding agrees (3500 required, 0 held)',
      g2.json.funding?.requiredBaseUnits === '3500' && g2.json.funding?.balanceBaseUnits === '0', g2.json.funding);
    const g3 = await c2.post('/v1/assets/remove-tag', {
      agentId: AGENT, qualifier: QUAL, address: wallet2,
    });
    check('remove-tag on a 0-RVN wallet -> 403', g3.status === 403, g3.json);
    check('remove-tag 403 carries INSUFFICIENT_RVN_BALANCE',
      g3.json.decision?.reasonCodes?.includes('INSUFFICIENT_RVN_BALANCE'));
  } finally {
    api2.kill();
  }

  console.log(failures ? `tag-assign-test: ${failures} FAILURES` : 'tag-assign-test: all green');
  if (failures) process.exitCode = 1;
}

main().catch((e) => {
  console.error('FAIL: unexpected error', e);
  process.exit(1);
});
