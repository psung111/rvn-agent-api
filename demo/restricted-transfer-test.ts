/**
 * restricted-transfer-test: checks for restricted-transfer tag
 * enforcement (v0.57.0).
 *
 *  pnpm test:restricted-transfer
 *
 * Boots the real API as a child process (MOCK_RVN=true) and asserts:
 *   - a policy-ALLOW transfer of a $ restricted asset to an address
 *     whose qualifier tags do not satisfy the asset's verifier string
 *     is refused 403 DENY DESTINATION_MISSING_QUALIFIER_TAG with a
 *     tagCheck object (verifier, required qualifiers, destination tags)
 *     — nothing executes, no EXECUTION_FAILED, approve -> 409
 *   - a fully tagged destination ALLOWs and executes; AND / OR / NOT
 *     verifiers evaluate as written; an empty verifier and a plain
 *     (non-$) asset are untouched by the gate
 *   - simulate reports the same DENY/ALLOW with tagCheck and zero side
 *     effects; an unfunded restricted transfer still DENYs on funding
 *     first (no tagCheck)
 *   - a held restricted transfer is re-checked at approval time: an
 *     untagged hold, and a hold whose tag was removed while it waited,
 *     both end 403 DENY with atApproval audit entries
 *   - the $ name pattern is applied after the leading $ for transfers,
 *     so the default pattern does not block a restricted transfer
 *
 * Plus evaluator units, stub-node degradation units (node error /
 * unknown asset / malformed verifier -> satisfied: null, never a deny),
 * and a stubbed-fetch unit proving the real client maps ravend's
 * verifier_string onto AssetInfo.verifierString.
 *
 * Nothing touches the network: the API is localhost-only.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import {
  applyRestrictedTagCheck,
  checkRestrictedTags,
  evaluateVerifierString,
  isRestrictedTransfer,
  qualifiersInVerifier,
} from '../src/policy/restricted-tags.js';
import { RvnRpcClient } from '../src/rvn/client.js';
import type { RvnIntent } from '../src/policy/types.js';
import type { RvnNode } from '../src/rvn/types.js';

const repo = process.cwd();
const tsx = join(repo, 'node_modules', '.bin', 'tsx');
const API_PORT = 3162;
const API = `http://127.0.0.1:${API_PORT}`;
const AGENT = 'restricted-transfer-agent';

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) {
    failures++;
    if (detail !== undefined) console.log('      ', detail);
  }
}

async function bootApi(port: number): Promise<ChildProcess> {
  const child = spawn(tsx, [join(repo, 'src', 'server.ts')], {
    env: { ...process.env, PORT: String(port), MOCK_RVN: 'true' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', () => {});
  child.stderr?.on('data', () => {});
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/v1/health`);
      if (r.ok) return child;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`API on ${port} did not come up in time`);
}

function makeClient(base: string) {
  return {
    post: async (path: string, body: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      let json: any = null;
      try { json = await res.json(); } catch { json = null; }
      return { status: res.status, json };
    },
    put: async (path: string, body: unknown) => {
      const res = await fetch(`${base}${path}`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: await res.json() };
    },
    get: async (path: string) => (await (await fetch(`${base}${path}`)).json()) as any,
  };
}

const intent = (kind: RvnIntent['kind'], assetName: string): RvnIntent => ({
  id: 'unit-1', agentId: AGENT, kind, assetName, qtyBaseUnits: '10',
  destination: 'dest-addr', requestedAtMs: 1,
});

async function main() {
  // ================= units: verifier evaluation =================
  check('eval: empty verifier is satisfied', evaluateVerifierString('', []) === true);
  check('eval: single tag held', evaluateVerifierString('#KYC', ['#KYC']) === true);
  check('eval: single tag missing', evaluateVerifierString('#KYC', []) === false);
  check('eval: AND needs both (one held)', evaluateVerifierString('#KYC & #ACCREDITED', ['#KYC']) === false);
  check('eval: AND needs both (both held)', evaluateVerifierString('#KYC & #ACCREDITED', ['#KYC', '#ACCREDITED']) === true);
  check('eval: OR needs one', evaluateVerifierString('#KYC | #ACCREDITED', ['#ACCREDITED']) === true);
  check('eval: NOT excludes', evaluateVerifierString('!#SANCTIONED', []) === true);
  check('eval: NOT excludes (tag held)', evaluateVerifierString('!#SANCTIONED', ['#SANCTIONED']) === false);
  check('eval: parens group', evaluateVerifierString('!(#KYC | #ACCREDITED) & #AML', ['#AML']) === true);
  check('eval: parens group (excluded tag held)', evaluateVerifierString('!(#KYC | #ACCREDITED) & #AML', ['#AML', '#KYC']) === false);
  check('eval: & binds tighter than |', evaluateVerifierString('#AAA | #BBB & #CCC', ['#AAA']) === true);
  check('eval: & binds tighter than | (partial AND)', evaluateVerifierString('#AAA | #BBB & #CCC', ['#BBB']) === false);
  check('eval: sub-qualifier ref', evaluateVerifierString('#KYC/SUB', ['#KYC/SUB']) === true);
  check('eval: case-insensitive', evaluateVerifierString('#kyc', ['#Kyc']) === true);
  check('eval: malformed trailing operator -> null', evaluateVerifierString('#KYC &', ['#KYC']) === null);
  check('eval: malformed bare word -> null', evaluateVerifierString('KYC', ['#KYC']) === null);
  check('eval: malformed unbalanced paren -> null', evaluateVerifierString('(#KYC', ['#KYC']) === null);
  check('eval: malformed empty parens -> null', evaluateVerifierString('()', []) === null);
  check('qualifiers: distinct + sorted', JSON.stringify(qualifiersInVerifier('#KYC & (#ACCREDITED | #KYC)')) === JSON.stringify(['#ACCREDITED', '#KYC']));
  check('qualifiers: malformed -> []', qualifiersInVerifier('#KYC &').length === 0);
  check('isRestrictedTransfer: $ transfer', isRestrictedTransfer(intent('transfer_asset', '$RT')) === true);
  check('isRestrictedTransfer: plain transfer', isRestrictedTransfer(intent('transfer_asset', 'RT')) === false);
  check('isRestrictedTransfer: restricted issue is not a transfer', isRestrictedTransfer(intent('issue_restricted', '$RT')) === false);

  // ================= units: check degradation =================
  const stubNode = (over: Partial<RvnNode>): RvnNode => over as RvnNode;
  const throwing = stubNode({
    getAssetData: async () => { throw new Error('node down'); },
    listTagsForAddress: async () => [],
  });
  const cThrow = await checkRestrictedTags(intent('transfer_asset', '$RT'), throwing);
  check('check: node error -> satisfied null with error', cThrow.satisfied === null && /node down/.test(cThrow.error ?? ''), cThrow);
  const unknown = stubNode({ getAssetData: async () => null, listTagsForAddress: async () => [] });
  const cUnknown = await checkRestrictedTags(intent('transfer_asset', '$RT'), unknown);
  check('check: unknown asset -> satisfied null', cUnknown.satisfied === null && cUnknown.verifierString === null, cUnknown);
  const noVerifier = stubNode({
    getAssetData: async () => ({ name: '$RT', amount: '1', units: 0, reissuable: true }),
    listTagsForAddress: async () => { throw new Error('must not be called'); },
  });
  const cOpen = await checkRestrictedTags(intent('transfer_asset', '$RT'), noVerifier);
  check('check: no verifier -> satisfied, tags not read', cOpen.satisfied === true && cOpen.destinationTags.length === 0, cOpen);
  const malformed = stubNode({
    getAssetData: async () => ({ name: '$RT', amount: '1', units: 0, reissuable: true, verifierString: '#KYC &' }),
    listTagsForAddress: async () => ['#KYC'],
  });
  const cBad = await checkRestrictedTags(intent('transfer_asset', '$RT'), malformed);
  check('check: malformed verifier -> satisfied null', cBad.satisfied === null, cBad);
  const tagThrow = stubNode({
    getAssetData: async () => ({ name: '$RT', amount: '1', units: 0, reissuable: true, verifierString: '#KYC' }),
    listTagsForAddress: async () => { throw new Error('tag read down'); },
  });
  const cTagThrow = await checkRestrictedTags(intent('transfer_asset', '$RT'), tagThrow);
  check('check: tag lookup error -> satisfied null', cTagThrow.satisfied === null && /tag read down/.test(cTagThrow.error ?? ''), cTagThrow);
  const decision = {
    intentId: 'unit-1', agentId: AGENT, kind: 'ALLOW' as const,
    reasonCodes: ['WITHIN_POLICY'], decidedAtMs: 1, expiresAtMs: 2,
  };
  check('apply: null verdict leaves ALLOW untouched',
    applyRestrictedTagCheck(decision, cThrow).kind === 'ALLOW');
  const miss = stubNode({
    getAssetData: async () => ({ name: '$RT', amount: '1', units: 0, reissuable: true, verifierString: '#KYC' }),
    listTagsForAddress: async () => [],
  });
  const cMiss = await checkRestrictedTags(intent('transfer_asset', '$RT'), miss);
  const denied = applyRestrictedTagCheck(decision, cMiss);
  check('apply: definitive miss -> DENY with only the tag code',
    denied.kind === 'DENY' && JSON.stringify(denied.reasonCodes) === JSON.stringify(['DESTINATION_MISSING_QUALIFIER_TAG']), denied);

  // ================= units: real client verifier mapping =================
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      result: { name: '$RT', amount: 100, units: 0, reissuable: 1, verifier_string: '#KYC & #ACCREDITED' },
      error: null,
    }), { status: 200 })) as unknown as typeof fetch;
    const client = new RvnRpcClient({ url: 'http://127.0.0.1:1', user: 'u', pass: 'p' });
    const data = await client.getAssetData('$RT');
    check('real client: getassetdata verifier_string maps to verifierString',
      data?.verifierString === '#KYC & #ACCREDITED', data);
  } finally {
    globalThis.fetch = realFetch;
  }

  // ================= integration: booted API =================
  const api = await bootApi(API_PORT);
  const c = makeClient(API);
  try {
    const health = await c.get('/v1/health');
    check('API booted in mock mode', health.ok === true && health.mock === true);
    const agentWallet = (await c.get(`/v1/wallet/address/${AGENT}`)).address as string;
    const mkWallet = async () => (await c.post('/v1/wallets', {})).json.address as string;
    const tagged = await mkWallet();
    const partial = await mkWallet();
    const untagged = await mkWallet();
    const holdDest = await mkWallet();
    const holdTagged = await mkWallet();
    check('provisioned addresses', [agentWallet, tagged, partial, untagged, holdDest, holdTagged]
      .every((w) => typeof w === 'string' && w.length > 0));

    // Default assetNamePattern on purpose: the $/# prefixes are stripped
    // before the pattern, so no opt-in pattern is needed.
    const base = await c.get(`/v1/policies/${AGENT}`);
    const allowlist = [agentWallet, tagged, partial, untagged];
    const setPolicy = (extra: Record<string, unknown> = {}) => c.put(`/v1/policies/${AGENT}`, {
      ...base, agentId: AGENT, allowedDestinations: allowlist, decisionTtlSeconds: 3600,
      // Keep the anomaly gate out of this suite: many first-seen
      // destinations in one burst would otherwise hold intents.
      anomalyBurstMinCount: 100000, anomalyMinHistory: 100000, ...extra,
    });
    check('policy set (default pattern, destinations allowlisted)', (await setPolicy()).status === 200);

    // Qualifiers + tags: tagged holds both, partial holds #KYC only.
    for (const q of ['#KYC', '#ACCREDITED']) {
      const qi = await c.post('/v1/assets/issue-qualifier', {
        agentId: AGENT, name: q, qty: '1', toAddress: agentWallet,
      });
      check(`issue qualifier ${q} ALLOWs`, qi.status === 200, qi.json);
    }
    for (const [qualifier, address] of [['#KYC', tagged], ['#ACCREDITED', tagged], ['#KYC', partial]] as const) {
      const at = await c.post('/v1/assets/add-tag', { agentId: AGENT, qualifier, address });
      check(`add-tag ${qualifier} -> ${address === tagged ? 'tagged' : 'partial'} ALLOWs`, at.status === 200, at.json);
    }

    const issue = await c.post('/v1/assets/issue-restricted', {
      agentId: AGENT, name: '$RTCOIN', qty: '1000', toAddress: agentWallet,
      verifierString: '#KYC & #ACCREDITED',
    });
    check('issue $RTCOIN (verifier #KYC & #ACCREDITED) ALLOWs', issue.status === 200, issue.json);

    const lastSeq = async (): Promise<number> => {
      const tail = await c.get('/v1/audit?limit=1');
      return tail.entries.length ? tail.entries[0].seq : 0;
    };

    // --- simulate: untagged DENYs with tagCheck, zero side effects ---
    const seqBefore = await lastSeq();
    const simMiss = await c.post('/v1/intents/simulate', {
      op: 'transfer', agentId: AGENT, assetName: '$RTCOIN', qty: '10', destination: untagged,
    });
    check('simulate restricted transfer to untagged -> DENY', simMiss.json.decision?.kind === 'DENY', simMiss.json);
    check('simulate DENY carries DESTINATION_MISSING_QUALIFIER_TAG',
      JSON.stringify(simMiss.json.decision?.reasonCodes) === JSON.stringify(['DESTINATION_MISSING_QUALIFIER_TAG']), simMiss.json.decision);
    check('simulate tagCheck names verifier + required + held tags',
      simMiss.json.tagCheck?.satisfied === false &&
      simMiss.json.tagCheck?.verifierString === '#KYC & #ACCREDITED' &&
      JSON.stringify(simMiss.json.tagCheck?.requiredQualifiers) === JSON.stringify(['#ACCREDITED', '#KYC']) &&
      JSON.stringify(simMiss.json.tagCheck?.destinationTags) === JSON.stringify([]), simMiss.json.tagCheck);
    check('simulate funding still reported (funded)', simMiss.json.funding?.funded === true, simMiss.json.funding);
    check('audit seq unchanged by simulation', (await lastSeq()) === seqBefore);
    const simHit = await c.post('/v1/intents/simulate', {
      op: 'transfer', agentId: AGENT, assetName: '$RTCOIN', qty: '10', destination: tagged,
    });
    check('simulate restricted transfer to tagged -> ALLOW', simHit.json.decision?.kind === 'ALLOW', simHit.json);
    check('simulate tagCheck satisfied with both tags',
      simHit.json.tagCheck?.satisfied === true &&
      JSON.stringify(simHit.json.tagCheck?.destinationTags) === JSON.stringify(['#ACCREDITED', '#KYC']), simHit.json.tagCheck);

    // --- submit: untagged and partial are refused, tagged executes ---
    const miss1 = await c.post('/v1/assets/transfer', {
      agentId: AGENT, assetName: '$RTCOIN', qty: '10', destination: untagged,
    });
    check('transfer to untagged -> 403 DENY', miss1.status === 403 && miss1.json.decision?.kind === 'DENY', miss1.json);
    check('403 carries DESTINATION_MISSING_QUALIFIER_TAG',
      miss1.json.decision?.reasonCodes?.includes('DESTINATION_MISSING_QUALIFIER_TAG'), miss1.json.decision);
    check('403 carries the tagCheck object', miss1.json.tagCheck?.satisfied === false, miss1.json.tagCheck);
    const missApprove = await c.post(`/v1/intents/${miss1.json.intent.id}/approve`, { approver: 'rt-test' });
    check('gated transfer is not pending (approve -> 409)', missApprove.status === 409, missApprove.json);
    const audit1 = await c.get('/v1/audit?limit=200');
    check('gated transfer audited as DECISION with the tag code',
      audit1.entries.some((e: any) => e.intentId === miss1.json.intent.id && e.kind === 'DECISION' &&
        e.detail?.reasonCodes?.includes('DESTINATION_MISSING_QUALIFIER_TAG')), audit1.entries?.slice(0, 3));
    check('no EXECUTION_FAILED for the gated transfer',
      !audit1.entries.some((e: any) => e.intentId === miss1.json.intent.id && e.kind === 'EXECUTION_FAILED'));
    const miss2 = await c.post('/v1/assets/transfer', {
      agentId: AGENT, assetName: '$RTCOIN', qty: '10', destination: partial,
    });
    check('transfer to partial (#KYC only, AND verifier) -> 403', miss2.status === 403, miss2.json);
    check('partial tagCheck shows the one held tag',
      JSON.stringify(miss2.json.tagCheck?.destinationTags) === JSON.stringify(['#KYC']), miss2.json.tagCheck);
    const hit = await c.post('/v1/assets/transfer', {
      agentId: AGENT, assetName: '$RTCOIN', qty: '10', destination: tagged,
    });
    check('transfer to fully tagged -> 200 executed', hit.status === 200 && typeof hit.json.txid === 'string', hit.json);

    // --- OR / NOT / empty verifiers, plain asset untouched ---
    const orIssue = await c.post('/v1/assets/issue-restricted', {
      agentId: AGENT, name: '$RTOR', qty: '100', toAddress: agentWallet,
      verifierString: '#KYC | #ACCREDITED',
    });
    check('issue $RTOR (OR verifier) ALLOWs', orIssue.status === 200, orIssue.json);
    const orHit = await c.post('/v1/assets/transfer', {
      agentId: AGENT, assetName: '$RTOR', qty: '10', destination: partial,
    });
    check('OR verifier: partial destination ALLOWs', orHit.status === 200, orHit.json);
    const notIssue = await c.post('/v1/assets/issue-restricted', {
      agentId: AGENT, name: '$RTNOT', qty: '100', toAddress: agentWallet,
      verifierString: '!#SANCTIONED',
    });
    check('issue $RTNOT (NOT verifier) ALLOWs', notIssue.status === 200, notIssue.json);
    const notHit = await c.post('/v1/assets/transfer', {
      agentId: AGENT, assetName: '$RTNOT', qty: '10', destination: untagged,
    });
    check('NOT verifier: untagged destination ALLOWs', notHit.status === 200, notHit.json);
    const openIssue = await c.post('/v1/assets/issue-restricted', {
      agentId: AGENT, name: '$RTOPEN', qty: '100', toAddress: agentWallet,
    });
    check('issue $RTOPEN (no verifier) ALLOWs', openIssue.status === 200, openIssue.json);
    const openHit = await c.post('/v1/assets/transfer', {
      agentId: AGENT, assetName: '$RTOPEN', qty: '10', destination: untagged,
    });
    check('empty verifier: untagged destination ALLOWs', openHit.status === 200, openHit.json);
    const plainIssue = await c.post('/v1/assets/issue', {
      agentId: AGENT, name: 'RTPLAIN', qty: '100', toAddress: agentWallet,
    });
    check('issue plain RTPLAIN ALLOWs', plainIssue.status === 200, plainIssue.json);
    const plainSim = await c.post('/v1/intents/simulate', {
      op: 'transfer', agentId: AGENT, assetName: 'RTPLAIN', qty: '10', destination: untagged,
    });
    check('plain transfer simulate ALLOWs with no tagCheck',
      plainSim.json.decision?.kind === 'ALLOW' && plainSim.json.tagCheck === undefined, plainSim.json);

    // --- funding still wins first: unknown restricted asset ---
    const simUnknown = await c.post('/v1/intents/simulate', {
      op: 'transfer', agentId: AGENT, assetName: '$RTNOPE', qty: '10', destination: untagged,
    });
    check('unknown restricted asset simulate DENYs on funding, no tagCheck',
      simUnknown.json.decision?.reasonCodes?.includes('INSUFFICIENT_ASSET_BALANCE') &&
      simUnknown.json.tagCheck === undefined, simUnknown.json);

    // --- approval-time re-check: untagged hold ---
    const held = await c.post('/v1/assets/transfer', {
      agentId: AGENT, assetName: '$RTCOIN', qty: '10', destination: holdDest,
    });
    check('restricted transfer to unknown dest holds (202)', held.status === 202, held.json);
    const heldApprove = await c.post(`/v1/intents/${held.json.intent.id}/approve`, { approver: 'rt-test' });
    check('approve of untagged hold -> 403 DENY', heldApprove.status === 403 &&
      heldApprove.json.decision?.reasonCodes?.includes('DESTINATION_MISSING_QUALIFIER_TAG'), heldApprove.json);
    check('approval 403 carries the tagCheck object', heldApprove.json.tagCheck?.satisfied === false, heldApprove.json);
    const audit2 = await c.get('/v1/audit?limit=200');
    check('approval-time tag DENY audited with atApproval',
      audit2.entries.some((e: any) => e.intentId === held.json.intent.id && e.kind === 'DECISION' &&
        e.detail?.atApproval === true &&
        e.detail?.reasonCodes?.includes('DESTINATION_MISSING_QUALIFIER_TAG')));
    const heldReapprove = await c.post(`/v1/intents/${held.json.intent.id}/approve`, { approver: 'rt-test' });
    check('re-approve of tag-denied hold -> 409', heldReapprove.status === 409, heldReapprove.json);

    // --- approval-time re-check: tag removed while the hold waited ---
    check('allowlist holdTagged for tag ops', (await setPolicy({
      allowedDestinations: [...allowlist, holdTagged],
    })).status === 200);
    for (const q of ['#KYC', '#ACCREDITED']) {
      const at = await c.post('/v1/assets/add-tag', { agentId: AGENT, qualifier: q, address: holdTagged });
      check(`add-tag ${q} -> holdTagged ALLOWs`, at.status === 200, at.json);
    }
    check('holdTagged back off the allowlist', (await setPolicy()).status === 200);
    const held2 = await c.post('/v1/assets/transfer', {
      agentId: AGENT, assetName: '$RTCOIN', qty: '10', destination: holdTagged,
    });
    check('restricted transfer to tagged unknown dest holds (202)', held2.status === 202, held2.json);
    check('allowlist holdTagged again for the removal', (await setPolicy({
      allowedDestinations: [...allowlist, holdTagged],
    })).status === 200);
    const removed = await c.post('/v1/assets/remove-tag', {
      agentId: AGENT, qualifier: '#ACCREDITED', address: holdTagged,
    });
    check('remove-tag #ACCREDITED from holdTagged ALLOWs', removed.status === 200, removed.json);
    const held2Approve = await c.post(`/v1/intents/${held2.json.intent.id}/approve`, { approver: 'rt-test' });
    check('approve after tag removal -> 403 DENY', held2Approve.status === 403 &&
      held2Approve.json.decision?.reasonCodes?.includes('DESTINATION_MISSING_QUALIFIER_TAG'), held2Approve.json);
    check('tagCheck shows only #KYC remains',
      JSON.stringify(held2Approve.json.tagCheck?.destinationTags) === JSON.stringify(['#KYC']),
      held2Approve.json.tagCheck);

    const audit = await c.get('/v1/audit?limit=200');
    check('audit chain is valid', audit.chainValid === true);
  } finally {
    api.kill();
  }

  console.log(failures ? `restricted-transfer-test: ${failures} FAILURES` : 'restricted-transfer-test: all green');
  if (failures) process.exitCode = 1;
}

main().catch((e) => {
  console.error('FAIL: unexpected error', e);
  process.exit(1);
});
