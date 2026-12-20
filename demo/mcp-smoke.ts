/**
 * MCP smoke test: speaks JSON-RPC 2.0 over stdio to src/mcp.ts against a
 * running API (MOCK_RVN default) and asserts:
 *   1. initialize handshake returns the protocol version + tool capability
 *   2. tools/list exposes issue_asset / transfer_asset / list_assets / get_audit
 *   3. tools/call list_assets returns an assets array
 *   4. tools/call get_audit returns a valid chain
 *   5. tools/call with an unknown tool returns isError
 *   6. an unknown method returns JSON-RPC -32601
 *   7-8. approve flow: transfer -> held -> pending -> approve -> gone from pending
 *   9. approve error paths (re-approve 409, unknown intent 404)
 *   10. deny flow: hold -> deny_intent -> approving the denied intent is 409
 *   11. policy tools: get/set round-trip, version rejection
 *   12. simulate_intent: ALLOW via MCP, DENY surfaces isError, no audit entries
 *   13. reissue_asset: ALLOW via MCP, supply grows, over-cap isError, simulate op:'reissue'
 *   14. issue_subasset: ALLOW via MCP, sub-asset created, unknown parent isError,
 *       simulate op:'subasset'
 *   15. issue_unique: ALLOW via MCP, singleton created (amount 1, units 0,
 *       not reissuable), unknown root isError, simulate op:'unique'
 *   16. list_presets / apply_preset: gallery lists 3 presets, applying
 *       conservative to an agent gates over-cap issues, unknown preset isError
 *   17-18. rate-limit stats / per-kind buckets via MCP
 *   19. anomaly stats via MCP
 *   20. archive_audit via MCP (ancient cutoff: archives nothing, writes nothing)
 *   21. get_metrics via MCP (decision counts reflect the session's submits, read-only)
 *   22. quorum approvals via MCP (first approval 202 with 1/2, repeat counts
 *       once, second distinct approver executes)
 *   23. quorum roster via MCP (hold carries the roster, a non-roster
 *       approval is a 403 with 0/2 of 3, roster members execute 2/2 of 3)
 *   24. get_openapi via MCP (the contract: OpenAPI 3.0.3, version matches,
 *       every route present, Decision schema carries the reason codes)
 *   25. get_docs via MCP (the docs page: HTML at the package version, every
 *       spec path, the decision model)
 *   26. policy history / rollback via MCP (v0.35.0): set_policy twice, history
 *       lists the superseded version, rollback restores it, unknown version
 *       isError
 *   27. get_wallet_balances via MCP (v0.38.0; per-agent since v0.41.0):
 *       issue a coin, balances list it with the issued qty and the
 *       agent-scoped RVN balance reflects the fee
 *   28. get_wallet_address via MCP (v0.41.0): the agent's wallet address
 *       is stable across calls and distinct per agent
 *   29. get_metrics_prometheus via MCP (v0.46.0): exposition text with
 *       the same counts as get_metrics, read-only
 *   30. freeze_asset_address via MCP (v0.47.0): freeze an address for a
 *       restricted asset, a second freeze errors, simulate op:'freeze'
 *   31. unfreeze_asset_address via MCP (v0.48.0): unfreeze the address
 *       frozen in section 30, a second unfreeze errors, simulate op:'unfreeze'
 *   32. qualifier tag checks via MCP (v0.49.0): list_tags_for_address,
 *       check_tag, and list_addresses_for_tag on a fresh address — all
 *       empty / false, read-only, and present in tools/list
 *   33. qualifier tag assignment via MCP (v0.50.0): add_tag assigns a
 *       tag (a second add errors), remove_tag takes it away (a second
 *       remove errors), simulate op:'addtag' / op:'removetag'
 *   34. restricted asset issuance via MCP (v0.55.0): issue_restricted_asset
 *       mints a $-prefixed asset with a verifier string (a second issue
 *       of the same name errors), list_assets shows the verifier,
 *       simulate op:'restricted'
 *   35. qualifier asset issuance via MCP (v0.56.0): issue_qualifier_asset
 *       mints a #-prefixed asset (a second issue of the same name
 *       errors), the qualifier can then be assigned with add_tag,
 *       simulate op:'qualifier'
 *   36. restricted-transfer tag enforcement via MCP (v0.57.0): a
 *       transfer of a restricted asset to an untagged address errors
 *       with DESTINATION_MISSING_QUALIFIER_TAG + tagCheck, the tagged
 *       destination executes, simulate reports the same verdict
 *   37. webhook dead letters via MCP (v0.58.0): list_dead_letters shape,
 *       replay of an unknown id errors, replay_dead_letters no-op when
 *       nothing is pending (the smoke API has no webhook configured, so
 *       no letters exist — the recovery flow itself is in
 *       demo/dead-letter-test.ts)
 *   38. intent history via MCP (v0.59.0): list_intents shape, decision
 *       filter, limit, agent filter, unknown kind errors
 *   39. approver activity stats via MCP (v0.62.0): get_approver_stats
 *       totals, busiest-first ordering, windowHours
 *   40. policy change impact preview via MCP (v0.66.0):
 *       preview_policy_change with a tightened cap and with a preset,
 *       both-at-once errors, live policy untouched
 *
 * Usage: pnpm mcp-smoke   (API must be running, default http://localhost:3001)
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';

// Run from the repo root (pnpm mcp-smoke).
const repo = process.cwd();
const tsx = join(repo, 'node_modules', '.bin', 'tsx');
const API = process.env.API_URL ?? 'http://localhost:3001';

let nextId = 1;
const pending = new Map<number, (msg: any) => void>();
let child: ChildProcess;
let shuttingDown = false;

function send(method: string, params?: unknown): Promise<any> {
  return new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}

function sendNotification(method: string): void {
  child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
}

function check(name: string, cond: boolean, detail?: unknown): void {
  if (!cond) {
    console.error(`FAIL: ${name}`, detail ?? '');
    process.exitCode = 1;
  } else {
    console.log(`ok: ${name}`);
  }
}

async function main(): Promise<void> {
  // The API must be reachable before we start.
  const health = await fetch(`${API}/v1/health`).then((r) => r.json()).catch(() => null);
  check('API is running', !!health, health);

  child = spawn(tsx, [join(repo, 'src', 'mcp.ts')], {
    env: { ...process.env, RVN_API_URL: API },
    stdio: ['pipe', 'pipe', 'inherit'],
  });

  let buf = '';
  child.stdout!.setEncoding('utf8');
  child.stdout!.on('data', (chunk: string) => {
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as any;
      const resolve = pending.get(msg.id);
      if (resolve) {
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  child.on('exit', (code) => {
    if (shuttingDown) return; // child.kill() after the last check — expected
    if (code !== 0 && code !== null) {
      console.error(`FAIL: MCP server exited with code ${code}`);
      process.exitCode = 1;
    }
  });

  // 1. handshake
  const init = await send('initialize', {
    protocolVersion: '2024-11-05',
    clientInfo: { name: 'mcp-smoke', version: '0.1.0' },
  });
  check('initialize returns protocolVersion', init.result?.protocolVersion === '2024-11-05', init);
  check('initialize advertises tools capability', !!init.result?.capabilities?.tools, init.result);
  sendNotification('notifications/initialized');

  // 2. tools/list
  const list = await send('tools/list');
  const names: string[] = (list.result?.tools ?? []).map((t: any) => t.name);
  for (const want of ['issue_asset', 'transfer_asset', 'list_assets', 'get_audit', 'archive_audit', 'get_openapi', 'get_docs', 'get_wallet_balances', 'get_wallet_address', 'get_metrics_prometheus', 'freeze_asset_address', 'unfreeze_asset_address', 'list_tags_for_address', 'check_tag', 'list_addresses_for_tag']) {
    check(`tools/list includes ${want}`, names.includes(want), names);
  }

  // 3. list_assets
  const assets = await send('tools/call', { name: 'list_assets', arguments: {} });
  const assetsBody = JSON.parse(assets.result.content[0].text);
  check('list_assets returns assets array', Array.isArray(assetsBody.assets), assetsBody);
  check('list_assets is not an error', !assets.result.isError);

  // 4. get_audit
  const audit = await send('tools/call', { name: 'get_audit', arguments: { limit: 10 } });
  const auditBody = JSON.parse(audit.result.content[0].text);
  check('get_audit returns valid chain', auditBody.chainValid === true, auditBody);
  check('get_audit returns entries', Array.isArray(auditBody.entries), auditBody);

  // 5. unknown tool -> isError
  const bad = await send('tools/call', { name: 'nope', arguments: {} });
  check('unknown tool returns isError', bad.result?.isError === true, bad.result);

  // 6. unknown method -> -32601
  const unknown = await send('bogus/method');
  check('unknown method returns -32601', unknown.error?.code === -32601, unknown);

  // 7. tools/list exposes the remainder tools
  for (const want of ['approve_intent', 'pending_intents', 'get_policy', 'set_policy', 'simulate_intent']) {
    check(`tools/list includes ${want}`, names.includes(want), names);
  }

  // 8. full MCP approval flow: issue -> transfer (held) -> pending -> approve
  async function toolCall(name: string, args: Record<string, unknown>): Promise<{ ok: boolean; body: any }> {
    const r = await send('tools/call', { name, arguments: args });
    return { ok: !r.result?.isError, body: JSON.parse(r.result.content[0].text) };
  }
  const agent = 'mcp-smoke-agent';
  const coin = `SMOKEMCP${Date.now() % 1_000_000}`;
  const walletA = (await (await fetch(`${API}/v1/wallets`, { method: 'POST' })).json() as any).address as string;
  const walletB = (await (await fetch(`${API}/v1/wallets`, { method: 'POST' })).json() as any).address as string;
  check('provisioned two wallets', !!walletA && !!walletB);
  // Per-address asset balances (v0.42.0): the agent can only transfer
  // assets its own wallet address holds, so the coin is issued to the
  // agent's wallet address (fetched through the MCP tool itself).
  const agentWallet = (await toolCall('get_wallet_address', { agentId: agent })).body?.address as string;
  check('get_wallet_address via MCP returns the agent wallet', typeof agentWallet === 'string' && agentWallet.length > 0, agentWallet);

  // Allowlist the agent wallet and the later sections' issue destination,
  // so the issue executes (ALLOW) but the transfer to the other wallet is
  // held (REQUIRE_APPROVAL). Also dogfoods set_policy.
  const seedPolicy = await toolCall('get_policy', { agentId: agent });
  const seed = await toolCall('set_policy', {
    agentId: agent,
    policy: { ...seedPolicy.body, agentId: agent, allowedDestinations: [agentWallet, walletA] },
  });
  check('set_policy allowlisted the agent wallet', seed.ok && seed.body.httpStatus === 200, seed.body);

  const issue = await toolCall('issue_asset', { agentId: agent, name: coin, qty: '500', toAddress: agentWallet });
  check('issue_asset via MCP is ALLOW', issue.ok && issue.body.decision?.kind === 'ALLOW', issue.body);

  // Transfer to an unallowlisted destination -> REQUIRE_APPROVAL (202, not an error).
  const held = await toolCall('transfer_asset', { agentId: agent, assetName: coin, qty: '100', destination: walletB });
  const intentId: string | undefined = held.body.intent?.id;
  check('transfer_asset held for approval', held.ok && held.body.decision?.kind === 'REQUIRE_APPROVAL' && !!intentId, held.body);

  const pend1 = await toolCall('pending_intents', {});
  check('pending_intents lists the held intent', pend1.ok && pend1.body.pending?.some((p: any) => p.intent.id === intentId), pend1.body);

  const approve = await toolCall('approve_intent', { intentId, approver: 'mcp-smoke' });
  check('approve_intent executes the transfer', approve.ok && !!approve.body.txid, approve.body);

  const pendingAfter = await toolCall('pending_intents', {});
  check('held intent gone from pending_intents', pendingAfter.ok && !pendingAfter.body.pending?.some((p: any) => p.intent.id === intentId), pendingAfter.body);

  // 9. approve error paths surface as isError
  const double = await toolCall('approve_intent', { intentId });
  check('re-approving returns isError (409)', !double.ok && double.body.httpStatus === 409, double.body);
  const unknownIntent = await toolCall('approve_intent', { intentId: '00000000-0000-0000-0000-000000000000' });
  check('approving unknown intent returns isError (404)', !unknownIntent.ok && unknownIntent.body.httpStatus === 404, unknownIntent.body);

  // 10. deny flow
  const held2 = await toolCall('transfer_asset', { agentId: agent, assetName: coin, qty: '100', destination: walletB });
  const denyId: string | undefined = held2.body.intent?.id;
  check('second transfer held for approval', held2.ok && held2.body.decision?.kind === 'REQUIRE_APPROVAL' && !!denyId, held2.body);
  const denied = await toolCall('deny_intent', { intentId: denyId, approver: 'mcp-smoke' });
  check('deny_intent denies the held intent', denied.ok && denied.body.denied === true, denied.body);
  const approveDenied = await toolCall('approve_intent', { intentId: denyId });
  check('approving a denied intent returns isError (409)', !approveDenied.ok && approveDenied.body.httpStatus === 409, approveDenied.body);

  // 11. policy tools
  const got = await toolCall('get_policy', { agentId: agent });
  check('get_policy returns a v1 policy', got.ok && got.body.version === 1, got.body);
  const put = await toolCall('set_policy', { agentId: agent, policy: { ...got.body, agentId: agent } });
  check('set_policy round-trips the policy', put.ok && put.body.httpStatus === 200 && put.body.policy?.agentId === agent, put.body);
  const badPolicy = await toolCall('set_policy', { agentId: agent, policy: { version: 2 } });
  check('set_policy rejects version:2 (400)', !badPolicy.ok && badPolicy.body.httpStatus === 400, badPolicy.body);

  // 12. simulate via MCP: dry run through the policy engine
  const auditBefore = (await (await fetch(`${API}/v1/audit?limit=1`)).json() as any);
  const simAllow = await toolCall('simulate_intent', {
    op: 'issue', agentId: agent, assetName: 'SMOKESIM', qty: '500', destination: agentWallet,
  });
  check('simulate_intent ALLOW via MCP',
    simAllow.ok && simAllow.body.simulated === true && simAllow.body.decision?.kind === 'ALLOW', simAllow.body);
  const simDeny = await toolCall('simulate_intent', {
    op: 'issue', agentId: agent, assetName: 'SMOKESIM', qty: '500000', destination: agentWallet,
  });
  check('simulate_intent DENY surfaces isError',
    !simDeny.ok && simDeny.body.decision?.kind === 'DENY', simDeny.body);
  const auditAfter = (await (await fetch(`${API}/v1/audit?limit=1`)).json() as any);
  check('MCP simulation writes no audit entries',
    auditAfter.entries?.[0]?.seq === auditBefore.entries?.[0]?.seq, { before: auditBefore.entries?.[0]?.seq, after: auditAfter.entries?.[0]?.seq });

  // 13. reissue via MCP: issue a coin, reissue it, verify the supply grew
  const reCoin = `SMOKEREI${Date.now() % 1_000_000}`;
  const rIssue = await toolCall('issue_asset', { agentId: agent, name: reCoin, qty: '1000', toAddress: agentWallet });
  check('reissue setup: issue via MCP is ALLOW', rIssue.ok && rIssue.body.decision?.kind === 'ALLOW', rIssue.body);
  const rReissue = await toolCall('reissue_asset', { agentId: agent, name: reCoin, qty: '250', toAddress: agentWallet });
  check('reissue_asset via MCP is ALLOW with txid',
    rReissue.ok && rReissue.body.decision?.kind === 'ALLOW' && !!rReissue.body.txid, rReissue.body);
  const reAfter = (await (await fetch(`${API}/v1/assets/${reCoin}`)).json() as any);
  check('reissue grew the supply to 1250', reAfter.amount === '1250', reAfter);
  const rCap = await toolCall('reissue_asset', { agentId: agent, name: reCoin, qty: '200000', toAddress: agentWallet });
  check('reissue over cap surfaces isError',
    !rCap.ok && rCap.body.decision?.kind === 'DENY', rCap.body);
  const rSim = await toolCall('simulate_intent', {
    op: 'reissue', agentId: agent, assetName: reCoin, qty: '10', destination: agentWallet,
  });
  check('simulate_intent supports op:reissue',
    rSim.ok && rSim.body.simulated === true && rSim.body.decision?.kind === 'ALLOW', rSim.body);

  // 14. sub-asset via MCP: issue a parent, issue a sub-asset, verify it exists
  const subParent = `SMOKESUB${Date.now() % 1_000_000}`;
  const sIssue = await toolCall('issue_asset', { agentId: agent, name: subParent, qty: '1000', toAddress: agentWallet });
  check('subasset setup: issue parent via MCP is ALLOW', sIssue.ok && sIssue.body.decision?.kind === 'ALLOW', sIssue.body);
  const sSub = await toolCall('issue_subasset', {
    agentId: agent, name: `${subParent}/CHILD`, qty: '400', toAddress: agentWallet, units: 2,
  });
  check('issue_subasset via MCP is ALLOW with txid',
    sSub.ok && sSub.body.decision?.kind === 'ALLOW' && !!sSub.body.txid, sSub.body);
  const subAfter = (await (await fetch(`${API}/v1/assets/${encodeURIComponent(`${subParent}/CHILD`)}`)).json() as any);
  check('sub-asset created with amount 400 and units 2',
    subAfter.amount === '400' && subAfter.units === 2, subAfter);
  const sBad = await toolCall('issue_subasset', {
    agentId: agent, name: 'SMOKENOPARENT/CHILD', qty: '10', toAddress: agentWallet,
  });
  check('sub-asset under unknown parent surfaces an error',
    !sBad.ok && sBad.body.error, sBad.body);
  const sSim = await toolCall('simulate_intent', {
    op: 'subasset', agentId: agent, assetName: `${subParent}/SIM`, qty: '10', destination: agentWallet,
  });
  check('simulate_intent supports op:subasset',
    sSim.ok && sSim.body.simulated === true && sSim.body.decision?.kind === 'ALLOW', sSim.body);

  // 15. unique asset via MCP: issue a root, issue a unique under it, verify singleton
  const uParent = `SMOKEUNQ${Date.now() % 1_000_000}`;
  const uIssue = await toolCall('issue_asset', { agentId: agent, name: uParent, qty: '1000', toAddress: agentWallet });
  check('unique setup: issue root via MCP is ALLOW', uIssue.ok && uIssue.body.decision?.kind === 'ALLOW', uIssue.body);
  const uUniq = await toolCall('issue_unique', {
    agentId: agent, name: `${uParent}#TOKEN001`, toAddress: agentWallet, ipfsHash: 'QmSmokeUnique',
  });
  check('issue_unique via MCP is ALLOW with txid',
    uUniq.ok && uUniq.body.decision?.kind === 'ALLOW' && !!uUniq.body.txid, uUniq.body);
  const uniqAfter = (await (await fetch(`${API}/v1/assets/${encodeURIComponent(`${uParent}#TOKEN001`)}`)).json() as any);
  check('unique created as singleton (amount 1, units 0, not reissuable, ipfs set)',
    uniqAfter.amount === '1' && uniqAfter.units === 0 && uniqAfter.reissuable === false && uniqAfter.ipfsHash === 'QmSmokeUnique', uniqAfter);
  const uBad = await toolCall('issue_unique', {
    agentId: agent, name: 'SMOKENOROOT#TOKEN001', toAddress: agentWallet,
  });
  check('unique under unknown root surfaces an error',
    !uBad.ok && uBad.body.error, uBad.body);
  const uSim = await toolCall('simulate_intent', {
    op: 'unique', agentId: agent, assetName: `${uParent}#SIM001`, destination: agentWallet,
  });
  check('simulate_intent supports op:unique',
    uSim.ok && uSim.body.simulated === true && uSim.body.decision?.kind === 'ALLOW', uSim.body);

  // 16. policy presets via MCP
  const presets = await toolCall('list_presets', {});
  check('list_presets via MCP returns the 3 presets',
    presets.ok && presets.body.presets?.map((p: any) => p.id).join(',') === 'conservative,balanced,permissive',
    presets.body);
  const applied = await toolCall('apply_preset', { agentId: agent, preset: 'conservative' });
  check('apply_preset via MCP applies conservative (cap 10000)',
    applied.ok && applied.body.policy?.maxIssueQtyBaseUnits === '10000', applied.body);
  const gated = await toolCall('issue_asset', { agentId: agent, name: 'SMOKEPRESET', qty: '20000', toAddress: walletA });
  check('conservative applied via MCP denies an over-cap issue',
    !gated.ok && gated.body.decision?.reasonCodes?.includes('ISSUE_CAP_EXCEEDED'), gated.body);
  const badPreset = await toolCall('apply_preset', { agentId: agent, preset: 'nonexistent' });
  check('apply_preset with an unknown preset surfaces an error',
    !badPreset.ok && badPreset.body.error, badPreset.body);

  // 17. rate-limit stats via MCP
  const rlPolicy = await toolCall('get_policy', { agentId: agent });
  const rlSet = await toolCall('set_policy', {
    agentId: agent,
    policy: { ...rlPolicy.body, agentId: agent, allowedDestinations: [walletA], rateLimitMaxOps: 2, rateLimitWindowSeconds: 3600 },
  });
  check('set_policy with a rate-limit pair via MCP 200s',
    rlSet.ok && rlSet.body.httpStatus === 200, rlSet.body);
  const rlFresh = await toolCall('get_ratelimit', { agentId: agent });
  check('get_ratelimit via MCP reports a full bucket',
    rlFresh.ok && rlFresh.body.limited === true && rlFresh.body.tokensAvailable === 2 &&
    rlFresh.body.wouldAllow === true, rlFresh.body);
  const rlIssue = await toolCall('issue_asset', { agentId: agent, name: 'SMOKERL', qty: '500', toAddress: walletA });
  check('issue via MCP under a rate limit ALLOWs', rlIssue.ok && rlIssue.body.decision?.kind === 'ALLOW', rlIssue.body);
  const rlAfter = await toolCall('get_ratelimit', { agentId: agent });
  check('get_ratelimit via MCP reports 1 token after one spend',
    rlAfter.ok && rlAfter.body.tokensAvailable === 1 && rlAfter.body.wouldAllow === true, rlAfter.body);
  const rlFree = await toolCall('get_ratelimit', { agentId: 'mcp-smoke-unlimited' });
  check('get_ratelimit via MCP reports limited:false for an unlimited agent',
    rlFree.ok && rlFree.body.limited === false, rlFree.body);

  // 18. per-kind rate-limit stats via MCP (v0.21.0)
  const rlKindSet = await toolCall('set_policy', {
    agentId: agent,
    policy: {
      ...rlPolicy.body, agentId: agent, allowedDestinations: [walletA],
      rateLimitKindLimits: { issue_asset: { maxOps: 1, windowSeconds: 3600 } },
    },
  });
  check('set_policy with a per-kind limit via MCP 200s',
    rlKindSet.ok && rlKindSet.body.httpStatus === 200, rlKindSet.body);
  const rlKindFresh = await toolCall('get_ratelimit', { agentId: agent });
  check('get_ratelimit via MCP reports the kind bucket full under `kinds`',
    rlKindFresh.ok && rlKindFresh.body.limited === true &&
    rlKindFresh.body.kinds?.issue_asset?.tokensAvailable === 1 &&
    rlKindFresh.body.kinds?.issue_asset?.wouldAllow === true &&
    rlKindFresh.body.kinds?.transfer_asset === undefined, rlKindFresh.body);
  const rlKindIssue = await toolCall('issue_asset', { agentId: agent, name: 'SMOKERLKIND', qty: '500', toAddress: walletA });
  check('issue via MCP under a per-kind limit ALLOWs once', rlKindIssue.ok && rlKindIssue.body.decision?.kind === 'ALLOW', rlKindIssue.body);
  const rlKindAfter = await toolCall('get_ratelimit', { agentId: agent });
  check('get_ratelimit via MCP reports the kind bucket exhausted after one spend',
    rlKindAfter.ok && rlKindAfter.body.kinds?.issue_asset?.tokensAvailable === 0 &&
    rlKindAfter.body.kinds?.issue_asset?.wouldAllow === false, rlKindAfter.body);

  // 19. anomaly stats via MCP (v0.22.0) — a fresh agent, so its
  // history is only the three baseline issues below (the shared smoke
  // agent's earlier qty-500 issues would drag the median up).
  const anomAgent = 'mcp-smoke-anomaly';
  const anomSet = await toolCall('set_policy', {
    agentId: anomAgent,
    policy: {
      ...rlPolicy.body, agentId: anomAgent, allowedDestinations: [walletA, walletB],
      anomalyQtyMultiple: 2,
    },
  });
  check('set_policy with an anomaly threshold via MCP 200s',
    anomSet.ok && anomSet.body.httpStatus === 200, anomSet.body);
  const anomFresh = await toolCall('get_anomaly_stats', { agentId: anomAgent });
  check('get_anomaly_stats via MCP reports defaults and zero holds for a fresh agent',
    anomFresh.ok && anomFresh.body.anomalyHolds === 0 &&
    anomFresh.body.thresholds?.qtyMultiple === 2 &&
    anomFresh.body.thresholds?.burstWindowSeconds === 3600, anomFresh.body);
  for (let i = 1; i <= 3; i++) {
    const r = await toolCall('issue_asset', { agentId: anomAgent, name: `SMOKEANOM${i}`, qty: '100', toAddress: walletA });
    check(`anomaly baseline issue ${i} via MCP ALLOWs`, r.ok && r.body.decision?.kind === 'ALLOW', r.body);
  }
  const anomOutlier = await toolCall('issue_asset', { agentId: anomAgent, name: 'SMOKEANOM4', qty: '250', toAddress: walletA });
  check('qty 250 (>2x median 100) holds via MCP under the anomaly multiple',
    anomOutlier.ok && anomOutlier.body.decision?.kind === 'REQUIRE_APPROVAL' &&
    anomOutlier.body.decision?.reasonCodes?.includes('ANOMALY_SUSPECTED'), anomOutlier.body);
  const anomStats = await toolCall('get_anomaly_stats', { agentId: anomAgent });
  check('get_anomaly_stats via MCP reports 1 hold, split by signal, 1 pending',
    anomStats.ok && anomStats.body.anomalyHolds === 1 &&
    anomStats.body.bySignal?.QTY_OUTLIER === 1 &&
    anomStats.body.anomalyHoldsPending === 1, anomStats.body);

  // 20. archive_audit via MCP (v0.24.0) — an ancient cutoff archives
  // nothing, so this only exercises the tool wiring and never writes a
  // file or prunes anything on the API under test.
  const archNone = await toolCall('archive_audit', { beforeMs: 1 });
  check('archive_audit via MCP with an ancient cutoff archives nothing',
    archNone.ok && archNone.body.archived === false && archNone.body.entries === 0, archNone.body);

  // 21. get_metrics via MCP (v0.26.0) — the session above submitted
  // ALLOWs, DENYs and holds, so the counts are non-zero; the tool takes
  // no arguments and the read writes nothing.
  const metrics = await toolCall('get_metrics', {});
  check('get_metrics via MCP reports decision counts, store, and chain validity',
    metrics.ok && metrics.body.store === 'memory' &&
    metrics.body.audit?.chainValid === true &&
    typeof metrics.body.decisions?.total === 'number' &&
    metrics.body.decisions.total > 0 &&
    typeof metrics.body.approvals?.pending === 'number' &&
    typeof metrics.body.rateLimit429s?.total === 'number' &&
    typeof metrics.body.webhooks?.byEndpoint === 'object', metrics.body);
  // 22. quorum approvals via MCP (v0.27.0) — a hold above the quorum
  // threshold needs two distinct approvers; the first approval is a 202
  // with 1/2 (not an error), a repeat from the same approver still
  // counts 1, and the second distinct approver executes.
  const qAgent = 'mcp-smoke-quorum';
  const qCoin = `SMOKEMCPQ${Date.now() % 1_000_000}`;
  const qPolicy = await toolCall('get_policy', { agentId: qAgent });
  const qSet = await toolCall('set_policy', {
    agentId: qAgent,
    policy: {
      ...qPolicy.body, agentId: qAgent, allowedDestinations: [walletA],
      quorumApprovals: 2, quorumAboveIssueQtyBaseUnits: '50000',
    },
  });
  check('set_policy with a quorum config via MCP 200s',
    qSet.ok && qSet.body.httpStatus === 200, qSet.body);
  const qHold = await toolCall('issue_asset', { agentId: qAgent, name: qCoin, qty: '60000', toAddress: walletA });
  check('issue above the quorum threshold holds via MCP with quorumRequired 2',
    qHold.ok && qHold.body.decision?.kind === 'REQUIRE_APPROVAL' && qHold.body.decision?.quorumRequired === 2, qHold.body);
  const qFirst = await toolCall('approve_intent', { intentId: qHold.body.intent?.id, approver: 'alice' });
  check('first quorum approval via MCP is 202 with 1/2, not an error',
    qFirst.ok && qFirst.body.httpStatus === 202 && qFirst.body.approvalsReceived === 1 &&
    qFirst.body.approvalsRequired === 2 && qFirst.body.txid === undefined, qFirst.body);
  const qDup = await toolCall('approve_intent', { intentId: qHold.body.intent?.id, approver: 'alice' });
  check('same approver twice still counts 1 via MCP',
    qDup.ok && qDup.body.httpStatus === 202 && qDup.body.approvalsReceived === 1 &&
    qDup.body.alreadyCounted === true, qDup.body);
  const qSecond = await toolCall('approve_intent', { intentId: qHold.body.intent?.id, approver: 'bob' });
  check('second distinct approver executes via MCP (200, txid, 2/2)',
    qSecond.ok && qSecond.body.httpStatus === 200 && !!qSecond.body.txid &&
    qSecond.body.approvalsReceived === 2 && qSecond.body.approvalsRequired === 2, qSecond.body);

  // 23. quorum roster via MCP (v0.28.0) — the hold carries the roster; a
  // non-roster approval is a 403 with 0/2 of 3 and the count does not
  // move; roster members count once each and the second executes 2/2 of 3.
  const rAgent = 'mcp-smoke-roster';
  const rCoin = `SMOKEMCPR${Date.now() % 1_000_000}`;
  const rPolicy = await toolCall('get_policy', { agentId: rAgent });
  const rSet = await toolCall('set_policy', {
    agentId: rAgent,
    policy: {
      ...rPolicy.body, agentId: rAgent, allowedDestinations: [walletA],
      quorumApprovals: 2, quorumAboveIssueQtyBaseUnits: '50000',
      quorumApprovers: ['alice', 'bob', 'carol'],
    },
  });
  check('set_policy with a roster via MCP 200s',
    rSet.ok && rSet.body.httpStatus === 200, rSet.body);
  const rHold = await toolCall('issue_asset', { agentId: rAgent, name: rCoin, qty: '60000', toAddress: walletA });
  check('issue above the roster quorum threshold holds via MCP with the roster on the decision',
    rHold.ok && rHold.body.decision?.kind === 'REQUIRE_APPROVAL' && rHold.body.decision?.quorumRequired === 2 &&
    JSON.stringify(rHold.body.decision?.quorumApprovers) === JSON.stringify(['alice', 'bob', 'carol']), rHold.body);
  const rOut = await toolCall('approve_intent', { intentId: rHold.body.intent?.id, approver: 'mallory' });
  check('non-roster approval via MCP is a 403 with 0/2 of 3',
    !rOut.ok && rOut.body.httpStatus === 403 && rOut.body.approvalsReceived === 0 &&
    rOut.body.approvalsRequired === 2 && rOut.body.approversTotal === 3, rOut.body);
  const rFirst = await toolCall('approve_intent', { intentId: rHold.body.intent?.id, approver: 'alice' });
  check('roster approval via MCP is 202 with 1/2 of 3',
    rFirst.ok && rFirst.body.httpStatus === 202 && rFirst.body.approvalsReceived === 1 &&
    rFirst.body.approvalsRequired === 2 && rFirst.body.approversTotal === 3, rFirst.body);
  const rSecond = await toolCall('approve_intent', { intentId: rHold.body.intent?.id, approver: 'bob' });
  check('second roster approver executes via MCP (200, txid, 2/2 of 3)',
    rSecond.ok && rSecond.body.httpStatus === 200 && !!rSecond.body.txid &&
    rSecond.body.approvalsReceived === 2 && rSecond.body.approvalsRequired === 2 &&
    rSecond.body.approversTotal === 3, rSecond.body);

  // 24. get_openapi via MCP (v0.32.0) — the contract, read-only: OpenAPI
  // 3.0.3, version matches the package, every route is present, and the
  // Decision schema carries the full reason-code enum.
  const spec = await toolCall('get_openapi', {});
  check('get_openapi via MCP returns the OpenAPI 3.0.3 contract at the package version',
    spec.ok && spec.body.openapi === '3.0.3' && spec.body.info?.version === '0.66.0' &&
    typeof spec.body.paths === 'object' && '/v1/assets/issue' in spec.body.paths &&
    '/v1/openapi.json' in spec.body.paths && '/v1/docs' in spec.body.paths &&
    '/v1/metrics/prometheus' in spec.body.paths &&
    Array.isArray(spec.body.components?.schemas?.Decision?.properties?.reasonCodes?.items?.enum) &&
    spec.body.components.schemas.Decision.properties.reasonCodes.items.enum.includes('RATE_LIMIT_EXCEEDED'), spec.body);

  // 25. get_docs via MCP (v0.33.0) — the human-readable docs page: HTML
  // carrying the package version, every spec path, and the decision model.
  const docs = await toolCall('get_docs', {});
  check('get_docs via MCP returns the docs HTML at the package version',
    docs.ok && docs.body.httpStatus === 200 && typeof docs.body.html === 'string' &&
    docs.body.html.includes(`<title>rvn-agent-api 0.66.0 — API docs</title>`) &&
    docs.body.html.includes('/v1/assets/issue') && docs.body.html.includes('/v1/docs') &&
    docs.body.html.includes('<h2>Decision model</h2>') &&
    docs.body.html.includes('<code>RATE_LIMIT_EXCEEDED</code>'), docs.body.html?.slice(0, 200));

  // 26. policy history / rollback via MCP (v0.35.0) — set a policy twice,
  // history lists the superseded version, rollback restores it, and an
  // unknown version id is an error.
  const histAgent = 'mcp-hist-agent';
  const basePolicy = await toolCall('get_policy', { agentId: histAgent });
  check('get_policy for the history agent returns a v1 policy',
    basePolicy.ok && basePolicy.body.version === 1, basePolicy.body);
  const setA = await toolCall('set_policy', {
    agentId: histAgent,
    policy: { ...basePolicy.body, maxIssueQtyBaseUnits: '1111' },
  });
  check('set_policy A via MCP succeeds', setA.ok && setA.body.httpStatus === 200, setA.body);
  const setB = await toolCall('set_policy', {
    agentId: histAgent,
    policy: { ...basePolicy.body, maxIssueQtyBaseUnits: '2222' },
  });
  check('set_policy B via MCP succeeds', setB.ok && setB.body.httpStatus === 200, setB.body);
  const hist = await toolCall('get_policy_history', { agentId: histAgent });
  check('get_policy_history via MCP lists the superseded version',
    hist.ok && hist.body.versions?.length === 1 &&
    hist.body.versions[0].policy.maxIssueQtyBaseUnits === '1111' &&
    hist.body.versions[0].replacedBy === 'put', hist.body);
  const versionId = hist.body.versions[0].versionId;
  const rb = await toolCall('rollback_policy', { agentId: histAgent, versionId });
  check('rollback_policy via MCP restores the version',
    rb.ok && rb.body.httpStatus === 200 && rb.body.policy.maxIssueQtyBaseUnits === '1111' &&
    rb.body.restoredFrom === versionId, rb.body);
  const rbBad = await toolCall('rollback_policy', { agentId: histAgent, versionId: 'no-such-version' });
  check('rollback_policy via MCP errors on an unknown version',
    !rbBad.ok && rbBad.body.httpStatus === 404, rbBad.body);

  // 27. get_wallet_balances via MCP (v0.38.0; per-agent since v0.41.0;
  // per-address assets since v0.42.0) — issue a coin to the agent's own
  // wallet address, then the agent-scoped balances list it with the
  // issued qty; the agent-scoped RVN balance is a decimal string below
  // the 1,000,000 RVN the mock starts each agent wallet with (fees were
  // paid), and the read writes nothing to the audit chain. A fresh
  // agent: the shared smoke agent's per-kind issue bucket (section 18)
  // is exhausted for the hour.
  const wAgent = 'mcp-smoke-wallet';
  const wWallet = (await toolCall('get_wallet_address', { agentId: wAgent })).body?.address as string;
  check('wallet-balances agent wallet address provisioned', typeof wWallet === 'string' && wWallet.length > 0, wWallet);
  const wPolicy = await toolCall('get_policy', { agentId: wAgent });
  const wSet = await toolCall('set_policy', {
    agentId: wAgent,
    policy: { ...wPolicy.body, agentId: wAgent, allowedDestinations: [wWallet] },
  });
  check('set_policy for the wallet-balances agent via MCP 200s',
    wSet.ok && wSet.body.httpStatus === 200, wSet.body);
  const wCoin = `SMOKEMCPW${Date.now() % 1_000_000}`;
  const wIssue = await toolCall('issue_asset', { agentId: wAgent, name: wCoin, qty: '1234', toAddress: wWallet });
  check('issue for the wallet-balances check ALLOWs via MCP',
    wIssue.ok && wIssue.body.decision?.kind === 'ALLOW', wIssue.body);
  const auditBeforeWallet = await toolCall('get_audit', { limit: 100 });
  const wBalances = await toolCall('get_wallet_balances', { agentId: wAgent });
  const wEntry = wBalances.body.assets?.find((a: any) => a.name === wCoin);
  check('get_wallet_balances via MCP lists the issued coin with its balance',
    wBalances.ok && typeof wBalances.body.rvnBaseUnits === 'string' &&
    /^\d+$/.test(wBalances.body.rvnBaseUnits) &&
    BigInt(wBalances.body.rvnBaseUnits) < 1_000_000n * 100_000_000n &&
    Array.isArray(wBalances.body.assets) &&
    wEntry?.balanceBaseUnits === '1234' && wEntry?.units === 0, wBalances.body);
  const auditAfterWallet = await toolCall('get_audit', { limit: 100 });
  check('get_wallet_balances via MCP writes no audit entries',
    auditAfterWallet.ok &&
    (auditAfterWallet.body.entries?.length ?? -1) === (auditBeforeWallet.body.entries?.length ?? -2),
    { before: auditBeforeWallet.body.entries?.length, after: auditAfterWallet.body.entries?.length });

  // 28. get_wallet_address via MCP (v0.41.0) — the agent's wallet address
  // is stable across calls and distinct per agent, and the balances tool
  // with no agentId still reads the wallet-wide total.
  const addr1 = await toolCall('get_wallet_address', { agentId: wAgent });
  const addr1Again = await toolCall('get_wallet_address', { agentId: wAgent });
  const addrOther = await toolCall('get_wallet_address', { agentId: 'mcp-smoke-other' });
  check('get_wallet_address via MCP is stable per agent and distinct across agents',
    addr1.ok && typeof addr1.body.address === 'string' && addr1.body.address.length > 0 &&
    addr1.body.agentId === wAgent &&
    addr1Again.body.address === addr1.body.address &&
    addrOther.ok && addrOther.body.address !== addr1.body.address, { addr1: addr1.body, addrOther: addrOther.body });
  const wideBalances = await toolCall('get_wallet_balances', {});
  check('get_wallet_balances via MCP with no agentId reads the wallet-wide total',
    wideBalances.ok && typeof wideBalances.body.rvnBaseUnits === 'string' &&
    BigInt(wideBalances.body.rvnBaseUnits) > BigInt(wBalances.body.rvnBaseUnits), wideBalances.body);

  // 29. get_metrics_prometheus via MCP (v0.46.0) — the same counts as
  // get_metrics, rendered as Prometheus exposition text: the session
  // above submitted ALLOWs, DENYs and holds, so the series are non-zero;
  // the tool takes no arguments and the read writes nothing.
  const prom = await toolCall('get_metrics_prometheus', {});
  check('get_metrics_prometheus via MCP returns exposition text with decision series',
    prom.ok && prom.body.httpStatus === 200 && typeof prom.body.text === 'string' &&
    prom.body.text.includes('# TYPE rvn_agent_api_decisions gauge') &&
    prom.body.text.includes('rvn_agent_api_decisions{kind="ALLOW"}') &&
    prom.body.text.includes('rvn_agent_api_audit_chain_valid 1') &&
    prom.body.text.includes('rvn_agent_api_info{store="memory"} 1'), prom.body.text?.slice(0, 300));

  // 30. freeze_asset_address via MCP (v0.47.0) — freeze an address for a
  // restricted asset through the policy engine; a second freeze of the
  // same address errors, and simulate supports op:'freeze'. A fresh agent
  // avoids the shared smoke agent's rate-limit and policy state.
  const fAgent = 'mcp-smoke-freeze';
  const fWallet = (await (await fetch(`${API}/v1/wallets`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  })).json() as any).address as string;
  const fPolicy = await toolCall('get_policy', { agentId: fAgent });
  const fSet = await toolCall('set_policy', {
    agentId: fAgent,
    policy: { ...fPolicy.body, agentId: fAgent, allowedDestinations: [fWallet], assetNamePattern: '^\\$?[A-Z0-9._]{3,30}$' },
  });
  check('set_policy with a $-permitting pattern via MCP 200s',
    fSet.ok && fSet.body.httpStatus === 200, fSet.body);
  const fAsset = `$SMOKEFRZ${Date.now() % 1_000_000}`;
  const fIssue = await toolCall('issue_asset', { agentId: fAgent, name: fAsset, qty: '100', toAddress: fWallet });
  check('freeze setup: issue restricted asset via MCP is ALLOW',
    fIssue.ok && fIssue.body.decision?.kind === 'ALLOW', fIssue.body);
  const fFreeze = await toolCall('freeze_asset_address', { agentId: fAgent, name: fAsset, address: fWallet });
  check('freeze_asset_address via MCP is ALLOW with txid',
    fFreeze.ok && fFreeze.body.decision?.kind === 'ALLOW' && !!fFreeze.body.txid, fFreeze.body);
  const fAgain = await toolCall('freeze_asset_address', { agentId: fAgent, name: fAsset, address: fWallet });
  check('second freeze of the same address surfaces an error',
    !fAgain.ok && fAgain.body.error, fAgain.body);
  const fSim = await toolCall('simulate_intent', {
    op: 'freeze', agentId: fAgent, assetName: fAsset, destination: fWallet,
  });
  check('simulate_intent supports op:freeze',
    fSim.ok && fSim.body.simulated === true && fSim.body.decision?.kind === 'ALLOW' &&
    fSim.body.funding?.asset === 'RVN', fSim.body);

  // 31. unfreeze_asset_address via MCP (v0.48.0) — unfreeze the address
  // frozen in section 30 through the policy engine; a second unfreeze
  // of the same address errors, and simulate supports op:'unfreeze'.
  // Reuses the section-30 agent (same $ pattern, same allowlisted wallet).
  const uUnfreeze = await toolCall('unfreeze_asset_address', { agentId: fAgent, name: fAsset, address: fWallet });
  check('unfreeze_asset_address via MCP is ALLOW with txid',
    uUnfreeze.ok && uUnfreeze.body.decision?.kind === 'ALLOW' && !!uUnfreeze.body.txid, uUnfreeze.body);
  const uAgain = await toolCall('unfreeze_asset_address', { agentId: fAgent, name: fAsset, address: fWallet });
  check('second unfreeze of the same address surfaces an error',
    !uAgain.ok && uAgain.body.error, uAgain.body);
  const uSimUnfreeze = await toolCall('simulate_intent', {
    op: 'unfreeze', agentId: fAgent, assetName: fAsset, destination: fWallet,
  });
  check('simulate_intent supports op:unfreeze',
    uSimUnfreeze.ok && uSimUnfreeze.body.simulated === true && uSimUnfreeze.body.decision?.kind === 'ALLOW' &&
    uSimUnfreeze.body.funding?.asset === 'RVN', uSimUnfreeze.body);

  // 32. qualifier tag checks via MCP (v0.49.0) — the three read tools on
  // a fresh address: no tags assigned yet (the addtag verb is the next
  // slice), so the lists are empty and the check is false; the reads are
  // pure — they write nothing to the audit chain.
  const tAddr = 'mtest1smoketag00000000000001';
  const tList = await toolCall('list_tags_for_address', { address: tAddr });
  check('list_tags_for_address via MCP returns the empty list',
    tList.ok && tList.body.address === tAddr && Array.isArray(tList.body.tags) && tList.body.tags.length === 0, tList.body);
  const tCheck = await toolCall('check_tag', { address: tAddr, qualifier: '#KYC' });
  check('check_tag via MCP returns tagged:false for a fresh address',
    tCheck.ok && tCheck.body.address === tAddr && tCheck.body.qualifier === '#KYC' && tCheck.body.tagged === false, tCheck.body);
  const tHolders = await toolCall('list_addresses_for_tag', { qualifier: '#KYC' });
  check('list_addresses_for_tag via MCP returns the empty list',
    tHolders.ok && tHolders.body.qualifier === '#KYC' && Array.isArray(tHolders.body.addresses) && tHolders.body.addresses.length === 0, tHolders.body);
  const tMissing = await toolCall('check_tag', { address: tAddr });
  check('check_tag without a qualifier surfaces an error',
    !tMissing.ok && tMissing.body.error, tMissing.body);

  // 33. qualifier tag assignment via MCP (v0.50.0) — add_tag assigns a
  // tag to an address through the policy engine (a second add of the
  // same tag errors), remove_tag takes it away (a second remove
  // errors), and simulate supports op:'addtag' / op:'removetag'. The
  // tag-check reads from section 32 prove the state moved.
  const gAgent = 'mcp-smoke-tag-assign';
  const gWallet = (await toolCall('get_wallet_address', { agentId: gAgent })).body?.address as string;
  check('tag-assign agent wallet address provisioned', typeof gWallet === 'string' && gWallet.length > 0, gWallet);
  const gPolicy = await toolCall('get_policy', { agentId: gAgent });
  const gSet = await toolCall('set_policy', {
    agentId: gAgent,
    policy: { ...gPolicy.body, agentId: gAgent, allowedDestinations: [gWallet], assetNamePattern: '^#?[A-Z0-9._]{3,30}$' },
  });
  check('set_policy for the tag-assign agent via MCP 200s',
    gSet.ok && gSet.body.httpStatus === 200, gSet.body);
  // Qualifiers must be issued before they can be assigned (v0.56.0):
  // the mock enforces qualifier existence on addtag / removetag now.
  const gIssue = await toolCall('issue_qualifier_asset', {
    agentId: gAgent, name: '#KYC', qty: '100', toAddress: gWallet,
  });
  check('issue_qualifier_asset via MCP is ALLOW with txid',
    gIssue.ok && gIssue.body.decision?.kind === 'ALLOW' && !!gIssue.body.txid, gIssue.body);
  const gAdd = await toolCall('add_tag', { agentId: gAgent, qualifier: '#KYC', address: gWallet });
  check('add_tag via MCP is ALLOW with txid',
    gAdd.ok && gAdd.body.decision?.kind === 'ALLOW' && !!gAdd.body.txid, gAdd.body);
  const gTagged = await toolCall('check_tag', { address: gWallet, qualifier: '#KYC' });
  check('check_tag via MCP reports the tag after add_tag',
    gTagged.ok && gTagged.body.tagged === true, gTagged.body);
  const gAgain = await toolCall('add_tag', { agentId: gAgent, qualifier: '#KYC', address: gWallet });
  check('second add_tag of the same tag surfaces an error',
    !gAgain.ok && gAgain.body.error, gAgain.body);
  const gSimAdd = await toolCall('simulate_intent', {
    op: 'addtag', agentId: gAgent, assetName: '#KYC', destination: gWallet,
  });
  check('simulate_intent supports op:addtag',
    gSimAdd.ok && gSimAdd.body.simulated === true && gSimAdd.body.decision?.kind === 'ALLOW' &&
    gSimAdd.body.funding?.asset === 'RVN', gSimAdd.body);
  const gRemove = await toolCall('remove_tag', { agentId: gAgent, qualifier: '#KYC', address: gWallet });
  check('remove_tag via MCP is ALLOW with txid',
    gRemove.ok && gRemove.body.decision?.kind === 'ALLOW' && !!gRemove.body.txid, gRemove.body);
  const gUntagged = await toolCall('check_tag', { address: gWallet, qualifier: '#KYC' });
  check('check_tag via MCP reports the tag gone after remove_tag',
    gUntagged.ok && gUntagged.body.tagged === false, gUntagged.body);
  const gAgainRm = await toolCall('remove_tag', { agentId: gAgent, qualifier: '#KYC', address: gWallet });
  check('second remove_tag of the same tag surfaces an error',
    !gAgainRm.ok && gAgainRm.body.error, gAgainRm.body);
  const gSimRm = await toolCall('simulate_intent', {
    op: 'removetag', agentId: gAgent, assetName: '#KYC', destination: gWallet,
  });
  check('simulate_intent supports op:removetag',
    gSimRm.ok && gSimRm.body.simulated === true && gSimRm.body.decision?.kind === 'ALLOW' &&
    gSimRm.body.funding?.asset === 'RVN', gSimRm.body);

  // 34. restricted asset issuance via MCP (v0.55.0) — issue_restricted_asset
  // mints a $-prefixed asset with a verifier string through the policy
  // engine (a second issue of the same name errors), the verifier is
  // visible on get_asset, and simulate supports op:'restricted'.
  const rsAgent = 'mcp-smoke-restricted';
  const rsWallet = (await toolCall('get_wallet_address', { agentId: rsAgent })).body?.address as string;
  check('restricted agent wallet address provisioned', typeof rsWallet === 'string' && rsWallet.length > 0, rsWallet);
  const rsPolicy = await toolCall('get_policy', { agentId: rsAgent });
  const rsSet = await toolCall('set_policy', {
    agentId: rsAgent,
    policy: { ...rsPolicy.body, agentId: rsAgent, allowedDestinations: [rsWallet], assetNamePattern: '^\\$?[A-Z0-9._]{3,30}$' },
  });
  check('set_policy for the restricted agent via MCP 200s',
    rsSet.ok && rsSet.body.httpStatus === 200, rsSet.body);
  const rsIssue = await toolCall('issue_restricted_asset', {
    agentId: rsAgent, name: '$SMOKERST', qty: '100', toAddress: rsWallet, verifierString: '#KYC',
  });
  check('issue_restricted_asset via MCP is ALLOW with txid',
    rsIssue.ok && rsIssue.body.decision?.kind === 'ALLOW' && !!rsIssue.body.txid, rsIssue.body);
  const rsList = await toolCall('list_assets', { pattern: '*SMOKERST' });
  const rsFound = rsList.body.assets?.find((a: any) => a.name === '$SMOKERST');
  check('list_assets via MCP shows the verifier string',
    rsList.ok && rsFound?.verifierString === '#KYC', rsList.body);
  const rsAgain = await toolCall('issue_restricted_asset', {
    agentId: rsAgent, name: '$SMOKERST', qty: '100', toAddress: rsWallet,
  });
  check('second issue_restricted_asset of the same name surfaces an error',
    !rsAgain.ok && rsAgain.body.error, rsAgain.body);
  const rsSim = await toolCall('simulate_intent', {
    op: 'restricted', agentId: rsAgent, assetName: '$SMOKERST2', qty: '100', destination: rsWallet,
    verifierString: '#KYC & #ACCREDITED',
  });
  check('simulate_intent supports op:restricted',
    rsSim.ok && rsSim.body.simulated === true && rsSim.body.decision?.kind === 'ALLOW' &&
    rsSim.body.funding?.asset === 'RVN' && rsSim.body.funding?.requiredBaseUnits === '10000005000', rsSim.body);

  // 35. qualifier asset issuance via MCP (v0.56.0) — issue_qualifier_asset
  // mints a #-prefixed asset through the policy engine (a second issue of
  // the same name errors), the qualifier can then be assigned with add_tag
  // (an unissued qualifier errors), and simulate supports op:'qualifier'.
  const qlAgent = 'mcp-smoke-qualifier';
  const qlWallet = (await toolCall('get_wallet_address', { agentId: qlAgent })).body?.address as string;
  check('qualifier agent wallet address provisioned', typeof qlWallet === 'string' && qlWallet.length > 0, qlWallet);
  const qlPolicy = await toolCall('get_policy', { agentId: qlAgent });
  const qlSet = await toolCall('set_policy', {
    agentId: qlAgent,
    policy: { ...qlPolicy.body, agentId: qlAgent, allowedDestinations: [qlWallet], assetNamePattern: '^#?[A-Z0-9._]{3,30}$' },
  });
  check('set_policy for the qualifier agent via MCP 200s',
    qlSet.ok && qlSet.body.httpStatus === 200, qlSet.body);
  const qlUnissued = await toolCall('add_tag', { agentId: qlAgent, qualifier: '#SMOKEQUAL', address: qlWallet });
  check('add_tag of an unissued qualifier surfaces an error',
    !qlUnissued.ok && qlUnissued.body.error, qlUnissued.body);
  const qlIssue = await toolCall('issue_qualifier_asset', {
    agentId: qlAgent, name: '#SMOKEQUAL', qty: '100', toAddress: qlWallet, units: 2, ipfsHash: 'QmSmoke',
  });
  check('issue_qualifier_asset via MCP is ALLOW with txid',
    qlIssue.ok && qlIssue.body.decision?.kind === 'ALLOW' && !!qlIssue.body.txid, qlIssue.body);
  const qlList = await toolCall('list_assets', { pattern: '*SMOKEQUAL' });
  const qlFound = qlList.body.assets?.find((a: any) => a.name === '#SMOKEQUAL');
  check('list_assets via MCP shows the qualifier (units, ipfs)',
    qlList.ok && qlFound?.units === 2 && qlFound?.ipfsHash === 'QmSmoke', qlList.body);
  const qlAgain = await toolCall('issue_qualifier_asset', {
    agentId: qlAgent, name: '#SMOKEQUAL', qty: '100', toAddress: qlWallet,
  });
  check('second issue_qualifier_asset of the same name surfaces an error',
    !qlAgain.ok && qlAgain.body.error, qlAgain.body);
  const qlAdd = await toolCall('add_tag', { agentId: qlAgent, qualifier: '#SMOKEQUAL', address: qlWallet });
  check('add_tag of the issued qualifier via MCP is ALLOW with txid',
    qlAdd.ok && qlAdd.body.decision?.kind === 'ALLOW' && !!qlAdd.body.txid, qlAdd.body);
  const qlSim = await toolCall('simulate_intent', {
    op: 'qualifier', agentId: qlAgent, assetName: '#SMOKEQUAL2', qty: '100', destination: qlWallet,
  });
  check('simulate_intent supports op:qualifier',
    qlSim.ok && qlSim.body.simulated === true && qlSim.body.decision?.kind === 'ALLOW' &&
    qlSim.body.funding?.asset === 'RVN' && qlSim.body.funding?.requiredBaseUnits === '100000005000', qlSim.body);

  // 36. restricted-transfer tag enforcement via MCP (v0.57.0) — the
  // qualifier agent's wallet holds #SMOKEQUAL (section 35); a restricted
  // asset requiring it transfers there but not to an untagged address.
  const rtUntagged = (await toolCall('get_wallet_address', { agentId: 'mcp-smoke-rt-untagged' })).body?.address as string;
  const rtSet = await toolCall('set_policy', {
    agentId: qlAgent,
    policy: {
      ...qlPolicy.body, agentId: qlAgent,
      allowedDestinations: [qlWallet, rtUntagged],
      anomalyBurstMinCount: 100000, anomalyMinHistory: 100000,
    },
  });
  check('set_policy for the restricted-transfer agent via MCP 200s',
    rtSet.ok && rtSet.body.httpStatus === 200, rtSet.body);
  const rtIssue = await toolCall('issue_restricted_asset', {
    agentId: qlAgent, name: '$SMOKERT', qty: '100', toAddress: qlWallet,
    verifierString: '#SMOKEQUAL',
  });
  check('issue_restricted_asset $SMOKERT via MCP is ALLOW with txid',
    rtIssue.ok && rtIssue.body.decision?.kind === 'ALLOW' && !!rtIssue.body.txid, rtIssue.body);
  const rtMiss = await toolCall('transfer_asset', {
    agentId: qlAgent, assetName: '$SMOKERT', qty: '10', destination: rtUntagged,
  });
  check('transfer_asset to untagged address errors with the tag code + tagCheck',
    !rtMiss.ok && rtMiss.body.decision?.reasonCodes?.includes('DESTINATION_MISSING_QUALIFIER_TAG') &&
    rtMiss.body.tagCheck?.satisfied === false, rtMiss.body);
  const rtHit = await toolCall('transfer_asset', {
    agentId: qlAgent, assetName: '$SMOKERT', qty: '10', destination: qlWallet,
  });
  check('transfer_asset to tagged address via MCP is ALLOW with txid',
    rtHit.ok && rtHit.body.decision?.kind === 'ALLOW' && !!rtHit.body.txid, rtHit.body);
  const rtSim = await toolCall('simulate_intent', {
    op: 'transfer', agentId: qlAgent, assetName: '$SMOKERT', qty: '10', destination: rtUntagged,
  });
  check('simulate_intent restricted transfer to untagged DENYs with tagCheck',
    !rtSim.ok && rtSim.body.decision?.kind === 'DENY' && rtSim.body.tagCheck?.satisfied === false, rtSim.body);

  // 37. webhook dead letters via MCP (v0.58.0) — no webhook is configured
  // on the smoke API, so the list is empty and batch replay is a no-op;
  // the down-receiver recovery flow is covered by demo/dead-letter-test.ts.
  const dlList = await toolCall('list_dead_letters', {});
  check('list_dead_letters via MCP reports the pending shape',
    dlList.ok && Array.isArray(dlList.body.deadLetters) && typeof dlList.body.pending === 'number',
    dlList.body);
  const dlUnknown = await toolCall('replay_dead_letter', { id: 'no-such-letter' });
  check('replay_dead_letter of an unknown id surfaces an error',
    !dlUnknown.ok && dlUnknown.body.httpStatus === 404, dlUnknown.body);
  const dlBatch = await toolCall('replay_dead_letters', {});
  check('replay_dead_letters via MCP reports attempted/delivered/failed',
    dlBatch.ok && typeof dlBatch.body.attempted === 'number' &&
      dlBatch.body.delivered + dlBatch.body.failed === dlBatch.body.attempted, dlBatch.body);

  // 38. intent history via MCP (v0.59.0) — the smoke session has
  // submitted plenty of intents by now, so the history is non-empty.
  check('tools/list includes list_intents', names.includes('list_intents'), names);
  const intentHist = await toolCall('list_intents', {});
  check('list_intents via MCP returns intents with decisions, newest first',
    intentHist.ok && Array.isArray(intentHist.body.intents) && intentHist.body.count === intentHist.body.intents.length &&
      intentHist.body.count > 0 &&
      intentHist.body.intents.every((r: any) => r.intent?.id && r.decision?.intentId === r.intent.id) &&
      intentHist.body.intents.every((r: any, i: number) =>
        i === 0 || intentHist.body.intents[i - 1].intent.requestedAtMs >= r.intent.requestedAtMs),
    intentHist.body.count);
  const intentHistAllow = await toolCall('list_intents', { decision: 'ALLOW', limit: 5 });
  check('list_intents decision filter + limit via MCP',
    intentHistAllow.ok && intentHistAllow.body.count <= 5 &&
      intentHistAllow.body.intents.every((r: any) => r.decision?.kind === 'ALLOW'), intentHistAllow.body.count);
  const intentHistAgent = await toolCall('list_intents', { agentId: qlAgent });
  check('list_intents agent filter via MCP',
    intentHistAgent.ok && intentHistAgent.body.count > 0 &&
      intentHistAgent.body.intents.every((r: any) => r.intent.agentId === qlAgent), intentHistAgent.body.count);
  const intentHistBad = await toolCall('list_intents', { kind: 'bogus' });
  check('list_intents unknown kind surfaces a 400 error',
    !intentHistBad.ok && intentHistBad.body.httpStatus === 400, intentHistBad.body);

  // 39. approver activity stats via MCP (v0.63.0) — the smoke session
  // resolved holds along the way, so at least one approver is active.
  check('tools/list includes get_approver_stats', names.includes('get_approver_stats'), names);
  const apprStats = await toolCall('get_approver_stats', {});
  check('get_approver_stats via MCP reports totals and approvers, busiest first',
    apprStats.ok && apprStats.body.windowHours === 24 &&
      apprStats.body.totals?.total >= 1 &&
      apprStats.body.totals?.approvers === apprStats.body.approvers?.length &&
      apprStats.body.approvers.every((a: any, i: number) =>
        a.total === a.approvals + a.denies &&
        (i === 0 || apprStats.body.approvers[i - 1].total >= a.total)),
    apprStats.body.totals);
  const apprWeek = await toolCall('get_approver_stats', { windowHours: 168 });
  check('get_approver_stats windowHours via MCP',
    apprWeek.ok && apprWeek.body.windowHours === 168 &&
      apprWeek.body.totals?.total >= apprStats.body.totals?.total,
    apprWeek.body.totals);

  // 40. policy change impact preview via MCP (v0.66.0) — a fresh agent
  // with one ALLOW issue; a tightened cap would have denied it.
  check('tools/list includes preview_policy_change', names.includes('preview_policy_change'), names);
  const pvAgent = 'preview-smoke';
  const pvWallet = (await toolCall('get_wallet_address', { agentId: pvAgent })).body.address;
  await toolCall('apply_preset', {
    agentId: pvAgent, preset: 'balanced', overrides: { allowedDestinations: [pvWallet] },
  });
  const pvIssue = await toolCall('issue_asset', {
    agentId: pvAgent, name: 'SMOKEPREV', qty: '1000', toAddress: pvWallet,
  });
  check('preview agent issue ALLOWs', pvIssue.ok && pvIssue.body.decision?.kind === 'ALLOW', pvIssue.body);
  const pvPolicy = (await toolCall('get_policy', { agentId: pvAgent })).body;
  const { httpStatus: _pvStatus, ...pvDoc } = pvPolicy;
  const pvTight = await toolCall('preview_policy_change', {
    agentId: pvAgent, policy: { ...pvDoc, maxIssueQtyBaseUnits: '500' },
  });
  check('preview_policy_change tightened cap: ALLOW->DENY, 1 changed',
    pvTight.ok && pvTight.body.evaluated === 1 && pvTight.body.changed === 1 &&
      pvTight.body.transitions?.['ALLOW->DENY'] === 1 &&
      pvTight.body.changes?.[0]?.proposed?.reasonCodes?.includes('ISSUE_CAP_EXCEEDED'),
    pvTight.body);
  const pvPreset = await toolCall('preview_policy_change', {
    agentId: pvAgent, preset: 'permissive', overrides: { allowedDestinations: [pvWallet] },
  });
  check('preview_policy_change preset: zero changes',
    pvPreset.ok && pvPreset.body.changed === 0 && pvPreset.body.unchanged === 1, pvPreset.body);
  const pvBad = await toolCall('preview_policy_change', {
    agentId: pvAgent, policy: pvDoc, preset: 'balanced',
  });
  check('preview_policy_change with both policy and preset errors',
    !pvBad.ok && pvBad.body.httpStatus === 400, pvBad.body);
  const pvAfter = (await toolCall('get_policy', { agentId: pvAgent })).body;
  check('preview left the live policy untouched',
    pvAfter.maxIssueQtyBaseUnits === pvDoc.maxIssueQtyBaseUnits, pvAfter.maxIssueQtyBaseUnits);

  child.kill();
  shuttingDown = true;
  console.log(process.exitCode ? 'MCP smoke: FAILED' : 'MCP smoke: all green');
}

main().catch((e) => {
  console.error('FAIL: unexpected error', e);
  process.exit(1);
});
