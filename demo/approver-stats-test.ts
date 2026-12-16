/**
 * approver-stats-test: checks for approver activity stats (v0.62.0).
 *
 *  pnpm test:approver-stats
 *
 *  - computeApproverStats unit checks (pure, no API): empty chain,
 *    per-approver approvals/denies/quorum contributions, median
 *    time-to-resolve (odd and even sample counts), window filtering with
 *    the hold lookup spanning the whole retained chain, a pruned hold
 *    entry counting without a duration sample, malformed approver detail
 *    under `unknown`, busiest-first ordering with the name tie-break
 *  - booted-API integration (MOCK_RVN=true): fresh API reports zeros; two
 *    approvers resolve holds (one approve, one deny, a 2-of-2 quorum
 *    hold approved by both — a repeat tap counts once), stats report
 *    them busiest-first with sane medians and last-activity times,
 *    windowHours clamps like the anomaly stats, and two consecutive
 *    reads report the same audit entry count (the read writes nothing)
 *  - auth-on leg: keyless 401, a read-scope key reads the stats, a
 *    write-only key 403s (method scope gate, like /v1/metrics)
 *
 * Nothing touches the network: the API is localhost-only.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { computeApproverStats, UNKNOWN_APPROVER } from '../src/ops/approver-stats.js';
import type { AuditEntry } from '../src/audit.js';

const repo = process.cwd();
const tsx = join(repo, 'node_modules', '.bin', 'tsx');

const API_PORT = 3168;
const API = `http://127.0.0.1:${API_PORT}`;
const AUTH_PORT = 3169;
const AUTH_API = `http://127.0.0.1:${AUTH_PORT}`;
const OPERATOR_KEY = 'rvn_operator-testkey-0123456789abcdef';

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
  throw new Error('API did not come up in time');
}

function makeReq(base: string, apiKey?: string) {
  const req = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json: any = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    return { status: res.status, json };
  };
  return {
    get: (path: string) => req('GET', path),
    post: (path: string, body: unknown) => req('POST', path, body),
    put: (path: string, body: unknown) => req('PUT', path, body),
  };
}

/** Fabricate an audit entry for the pure-function checks (hashes unused). */
function entry(
  seq: number,
  kind: AuditEntry['kind'],
  intentId: string,
  detail: Record<string, unknown>,
  atMs: number,
): AuditEntry {
  return { seq, prevHash: 'x', hash: 'y', atMs, kind, intentId, agentId: 'agent-a', detail };
}

async function main(): Promise<void> {
  // ---- 0. computeApproverStats unit checks (no API needed) ----
  const NOW = 10_000_000;
  const empty = computeApproverStats([], NOW, 24);
  check('empty chain: zeros, no approvers, window reported',
    empty.totals.total === 0 && empty.totals.approvers === 0 &&
    empty.approvers.length === 0 && empty.audit.entries === 0 &&
    empty.windowHours === 24 && empty.windowStartMs === NOW - 24 * 3600_000 &&
    empty.generatedAtMs === NOW, empty);

  const H = 3600_000;
  const mixed = computeApproverStats(
    [
      // Hold raised 30h ago (outside the 24h window), resolved 1h ago:
      // the resolution counts and its full 29h duration is a sample.
      entry(0, 'DECISION', 'i-old', { kind: 'REQUIRE_APPROVAL' }, NOW - 30 * H),
      entry(1, 'APPROVAL', 'i-old', { approver: 'alice' }, NOW - 1 * H),
      // alice approves two more (durations 60s and 180s) and denies one
      // (120s): samples [29h, 60s, 180s, 120s] -> median (120s+180s)/2.
      entry(2, 'DECISION', 'i-1', { kind: 'REQUIRE_APPROVAL' }, NOW - 10 * 60_000),
      entry(3, 'APPROVAL', 'i-1', { approver: 'alice' }, NOW - 9 * 60_000),
      entry(4, 'DECISION', 'i-2', { kind: 'REQUIRE_APPROVAL' }, NOW - 10 * 60_000),
      entry(5, 'APPROVAL', 'i-2', { approver: 'alice', approvalsReceived: 1, approvalsRequired: 2 }, NOW - 7 * 60_000),
      entry(6, 'DECISION', 'i-3', { kind: 'REQUIRE_APPROVAL' }, NOW - 10 * 60_000),
      entry(7, 'DENIAL', 'i-3', { approver: 'alice' }, NOW - 8 * 60_000),
      // bob completes the quorum on i-2 (duration 240s) and denies i-4
      // whose hold entry is gone (pruned): counts, no duration sample.
      entry(8, 'APPROVAL', 'i-2', { approver: 'bob', approvalsReceived: 2, approvalsRequired: 2 }, NOW - 6 * 60_000),
      entry(9, 'DENIAL', 'i-4', { approver: 'bob' }, NOW - 5 * 60_000),
      // Outside the window: carol's approval 25h ago does not count.
      entry(10, 'DECISION', 'i-5', { kind: 'REQUIRE_APPROVAL' }, NOW - 26 * H),
      entry(11, 'APPROVAL', 'i-5', { approver: 'carol' }, NOW - 25 * H),
      // Malformed approver detail lands under `unknown`; a later
      // re-evaluation DECISION must not move i-1's hold start (alice's
      // 60s sample above already proves the earliest entry wins), and a
      // non-approval entry with an approver field is ignored.
      entry(12, 'APPROVAL', 'i-6', { approver: 42 }, NOW - 4 * 60_000),
      entry(13, 'DECISION', 'i-1', { kind: 'DENY', atApproval: true }, NOW - 3 * 60_000),
      entry(14, 'APPROVAL_NOTIFICATION', 'i-7', { approver: 'alice' }, NOW - 2 * 60_000),
    ],
    NOW,
    24,
  );
  const byName = Object.fromEntries(mixed.approvers.map((a) => [a.approver, a]));
  check('busiest first, carol (outside window) absent',
    mixed.approvers.map((a) => a.approver).join(',') === 'alice,bob,unknown', mixed.approvers);
  check('alice: 3 approvals (1 quorum), 1 deny, total 4',
    byName.alice?.approvals === 3 && byName.alice?.denies === 1 &&
    byName.alice?.total === 4 && byName.alice?.quorumContributions === 1, byName.alice);
  check('alice median time-to-resolve is the even-count median (150s)',
    byName.alice?.medianTimeToResolveMs === 150_000, byName.alice);
  check('alice last activity is her most recent resolution',
    byName.alice?.lastActivityAtMs === NOW - 7 * 60_000, byName.alice);
  check('bob: quorum approval + pruned-hold deny, median from the one sample (240s)',
    byName.bob?.approvals === 1 && byName.bob?.denies === 1 &&
    byName.bob?.quorumContributions === 1 &&
    byName.bob?.medianTimeToResolveMs === 240_000, byName.bob);
  check('malformed approver under unknown, no hold entry -> null median',
    byName[UNKNOWN_APPROVER]?.approvals === 1 &&
    byName[UNKNOWN_APPROVER]?.medianTimeToResolveMs === null, byName[UNKNOWN_APPROVER]);
  check('totals sum the approvers',
    mixed.totals.approvals === 5 && mixed.totals.denies === 2 &&
    mixed.totals.total === 7 && mixed.totals.quorumContributions === 2 &&
    mixed.totals.approvers === 3 && mixed.audit.entries === 15, mixed.totals);

  const tie = computeApproverStats(
    [
      entry(0, 'DENIAL', 'i-a', { approver: 'zoe' }, NOW - 1000),
      entry(1, 'DENIAL', 'i-b', { approver: 'amy' }, NOW - 1000),
    ],
    NOW,
    24,
  );
  check('equal totals order by approver name',
    tie.approvers.map((a) => a.approver).join(',') === 'amy,zoe', tie.approvers);

  // ---- 1. booted API integration ----
  const api = await bootApi(API_PORT);
  const { get, post, put } = makeReq(API);
  try {
    const fresh = await get('/v1/approvers/stats');
    check('fresh API: zeros, default 24h window',
      fresh.status === 200 && fresh.json?.totals?.total === 0 &&
      fresh.json?.approvers?.length === 0 && fresh.json?.windowHours === 24 &&
      fresh.json?.audit?.entries === 0, fresh.json);

    const address = (await get('/v1/wallet/address/agent-1')).json?.address as string;
    const policy = (await get('/v1/policies/agent-1')).json;
    const putPolicy = await put('/v1/policies/agent-1', {
      ...policy, agentId: 'agent-1', allowedDestinations: [address],
      quorumApprovals: 2, quorumAboveIssueQtyBaseUnits: '50000',
    });
    check('policy with quorum threshold stored', putPolicy.status === 200, putPolicy.json);

    // Hold 1 (below quorum threshold: unknown destination): alice approves.
    const issue = await post('/v1/assets/issue', {
      agentId: 'agent-1', name: 'APPRSTATS', qty: '1000', toAddress: address,
    });
    check('issue ALLOWs', issue.status === 200 && issue.json.decision?.kind === 'ALLOW', issue.json);
    const held1 = await post('/v1/assets/transfer', {
      agentId: 'agent-1', assetName: 'APPRSTATS', qty: '100',
      destination: 'mtest1stranger000001xxxxxxxxxxxx',
    });
    check('transfer held', held1.status === 202 && !!held1.json.intent?.id, held1.json);
    const approved1 = await post(`/v1/intents/${held1.json.intent.id}/approve`, { approver: 'alice' });
    check('alice approves the hold', approved1.status === 200 && !!approved1.json.txid, approved1.json);

    // Hold 2: bob denies.
    const held2 = await post('/v1/assets/transfer', {
      agentId: 'agent-1', assetName: 'APPRSTATS', qty: '50',
      destination: 'mtest1stranger000001xxxxxxxxxxxx',
    });
    const denied2 = await post(`/v1/intents/${held2.json.intent.id}/deny`, { approver: 'bob' });
    check('bob denies the hold', denied2.status === 200 && denied2.json.denied === true, denied2.json);

    // Hold 3: above the quorum threshold — alice and bob both approve;
    // alice's repeat tap is already-counted and writes no second entry.
    const held3 = await post('/v1/assets/issue', {
      agentId: 'agent-1', name: 'APPRSTATQ', qty: '60000', toAddress: address,
    });
    check('quorum hold raised', held3.status === 202 &&
      held3.json.decision?.quorumRequired === 2, held3.json);
    const q1 = await post(`/v1/intents/${held3.json.intent.id}/approve`, { approver: 'alice' });
    check('alice quorum approval 1/2', q1.status === 202 && q1.json.approvalsReceived === 1, q1.json);
    const qRepeat = await post(`/v1/intents/${held3.json.intent.id}/approve`, { approver: 'alice' });
    check('alice repeat tap already counted', qRepeat.status === 202 &&
      qRepeat.json.alreadyCounted === true, qRepeat.json);
    const q2 = await post(`/v1/intents/${held3.json.intent.id}/approve`, { approver: 'bob' });
    check('bob completes the quorum', q2.status === 200 && !!q2.json.txid, q2.json);

    const stats = await get('/v1/approvers/stats');
    const sByName = Object.fromEntries((stats.json?.approvers ?? []).map((a: any) => [a.approver, a]));
    check('stats: alice busiest (2 approvals, 1 quorum), then bob (1+1, 1 quorum)',
      stats.json?.approvers?.[0]?.approver === 'alice' &&
      sByName.alice?.approvals === 2 && sByName.alice?.denies === 0 &&
      sByName.alice?.quorumContributions === 1 &&
      sByName.bob?.approvals === 1 && sByName.bob?.denies === 1 &&
      sByName.bob?.quorumContributions === 1, stats.json);
    check('stats totals: 3 approvals, 1 deny, 2 quorum contributions, 2 approvers',
      stats.json?.totals?.approvals === 3 && stats.json?.totals?.denies === 1 &&
      stats.json?.totals?.total === 4 &&
      stats.json?.totals?.quorumContributions === 2 &&
      stats.json?.totals?.approvers === 2, stats.json?.totals);
    check('medians are sane (non-negative, under a minute) and last activity recent',
      typeof sByName.alice?.medianTimeToResolveMs === 'number' &&
      sByName.alice.medianTimeToResolveMs >= 0 && sByName.alice.medianTimeToResolveMs < 60_000 &&
      typeof sByName.bob?.medianTimeToResolveMs === 'number' &&
      Math.abs(Date.now() - sByName.alice.lastActivityAtMs) < 60_000, stats.json?.approvers);

    const clamped = await get('/v1/approvers/stats?windowHours=9999');
    check('windowHours out of range falls back to 24 (anomaly-stats rule)',
      clamped.json?.windowHours === 24, clamped.json?.windowHours);
    const week = await get('/v1/approvers/stats?windowHours=168');
    check('windowHours=168 accepted, same totals',
      week.json?.windowHours === 168 && week.json?.totals?.total === 4, week.json?.totals);

    const again = await get('/v1/approvers/stats');
    check('read purity: audit entry count unchanged across reads',
      again.json?.audit?.entries === stats.json?.audit?.entries &&
      again.json?.totals?.total === 4, again.json?.audit);
    const audit = await get('/v1/audit?limit=5');
    check('audit chain valid', audit.json?.chainValid === true, audit.json?.chainValid);
  } finally {
    api.kill();
  }

  // ---- 2. auth-on leg ----
  const authApi = await bootApi(AUTH_PORT, { RVN_OPERATOR_API_KEY: OPERATOR_KEY });
  try {
    const keyless = await makeReq(AUTH_API).get('/v1/approvers/stats');
    check('auth on: keyless stats 401', keyless.status === 401, keyless.status);
    const operator = makeReq(AUTH_API, OPERATOR_KEY);
    const readKey = await operator.post('/v1/admin/api-keys', { agentId: 'agent-1', scopes: ['read'] });
    const writeKey = await operator.post('/v1/admin/api-keys', { agentId: 'agent-1', scopes: ['write'] });
    const readStats = await makeReq(AUTH_API, readKey.json?.key).get('/v1/approvers/stats');
    check('auth on: read-scope key reads stats',
      readStats.status === 200 && readStats.json?.totals?.total === 0, readStats.status);
    const writeStats = await makeReq(AUTH_API, writeKey.json?.key).get('/v1/approvers/stats');
    check('auth on: write-only key 403s on stats', writeStats.status === 403, writeStats.status);
  } finally {
    authApi.kill();
  }

  console.log(failures === 0 ? 'approver-stats-test: all green' : `approver-stats-test: ${failures} FAILURES`);
  if (failures > 0) process.exit(1);
}

main().catch((e) => {
  console.error('FAIL: unexpected error', e);
  process.exit(1);
});
