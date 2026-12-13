/**
 * intent-history-test: checks for the intent history query (v0.59.0).
 *
 *  pnpm test:intent-history
 *
 * Unit: the memory store seam (IntentStore.query) — filters by agent /
 * kind / decision / inclusive time range, newest-first ordering with
 * the id tie-break, limit default/clamp, an intent with no stored
 * decision, and the empty store. Integration: boots the real API,
 * submits ALLOW / DENY / REQUIRE_APPROVAL intents for two agents, and
 * queries them back over GET /v1/intents (every filter, combinations,
 * epoch-ms and ISO 8601 bounds, limit, the 400s, read purity — the
 * audit chain does not move), plus an auth-on leg proving the
 * per-agent binding (omitted agentId defaults to the key's agent,
 * another agent is a 403 audited as AUTH_FAILED, the operator sees
 * all, read-scope keys may query, write-only keys may not, keyless
 * 401s). Nothing touches the network beyond localhost.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { MemoryStore } from '../src/store/memory.js';
import type { Decision, IntentKind, RvnIntent } from '../src/policy/types.js';

const repo = process.cwd();
const tsx = join(repo, 'node_modules', '.bin', 'tsx');
const API_PORT = 3163;
const AUTH_PORT = 3164;
const API = `http://127.0.0.1:${API_PORT}`;
const AUTH = `http://127.0.0.1:${AUTH_PORT}`;

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) {
    failures++;
    if (detail !== undefined) console.log('      ', detail);
  }
}

function makeIntent(
  id: string, agentId: string, kind: IntentKind, requestedAtMs: number,
): RvnIntent {
  return {
    id, agentId, kind,
    assetName: 'HISTCOIN', qtyBaseUnits: '100',
    destination: 'mtest1wallet00000000000000000000', requestedAtMs,
  };
}

function makeDecision(intent: RvnIntent, kind: Decision['kind']): Decision {
  return {
    intentId: intent.id, agentId: intent.agentId, kind,
    reasonCodes: ['WITHIN_POLICY'],
    decidedAtMs: intent.requestedAtMs, expiresAtMs: intent.requestedAtMs + 60_000,
  };
}

async function unitChecks(): Promise<void> {
  const empty = new MemoryStore();
  check('query on an empty store is empty', (await empty.intents.query()).length === 0);

  const store = new MemoryStore();
  const seed: Array<[RvnIntent, Decision['kind'] | undefined]> = [
    [makeIntent('h-1', 'agent-1', 'issue_asset', 1000), 'ALLOW'],
    [makeIntent('h-2', 'agent-1', 'transfer_asset', 2000), 'REQUIRE_APPROVAL'],
    [makeIntent('h-3', 'agent-2', 'issue_asset', 3000), 'DENY'],
    [makeIntent('h-4', 'agent-2', 'add_tag', 3000), 'ALLOW'],
    // No stored decision: lists without one, never matches a decision filter.
    [makeIntent('h-5', 'agent-1', 'issue_asset', 4000), undefined],
  ];
  for (const [intent, kind] of seed) {
    await store.intents.putIntent(intent);
    if (kind) await store.intents.putDecision(intent.id, makeDecision(intent, kind));
  }

  const all = await store.intents.query();
  check('query returns every intent, newest first, id tie-break descending',
    all.map((e) => e.intent.id).join(',') === 'h-5,h-4,h-3,h-2,h-1', all.map((e) => e.intent.id));
  check('rows carry their stored decisions',
    all[1]?.decision?.kind === 'ALLOW' && all[1]?.decision?.intentId === 'h-4' &&
      all[2]?.decision?.kind === 'DENY');
  check('an intent with no stored decision lists without one',
    all[0]?.intent.id === 'h-5' && all[0]?.decision === undefined);

  const byAgent = await store.intents.query({ agentId: 'agent-1' });
  check('agentId filter', byAgent.map((e) => e.intent.id).join(',') === 'h-5,h-2,h-1');
  check('unknown agentId is empty', (await store.intents.query({ agentId: 'nobody' })).length === 0);
  const byKind = await store.intents.query({ kind: 'issue_asset' });
  check('kind filter', byKind.map((e) => e.intent.id).join(',') === 'h-5,h-3,h-1');
  const byDecision = await store.intents.query({ decision: 'ALLOW' });
  check('decision filter excludes the decision-less intent',
    byDecision.map((e) => e.intent.id).join(',') === 'h-4,h-1');
  check('decision filter REQUIRE_APPROVAL',
    (await store.intents.query({ decision: 'REQUIRE_APPROVAL' })).map((e) => e.intent.id).join(',') === 'h-2');
  const combined = await store.intents.query({ agentId: 'agent-2', kind: 'issue_asset', decision: 'DENY' });
  check('filters combine with AND', combined.length === 1 && combined[0]?.intent.id === 'h-3');
  check('a contradictory combination is empty',
    (await store.intents.query({ agentId: 'agent-1', decision: 'DENY' })).length === 0);

  const since = await store.intents.query({ sinceMs: 3000 });
  check('sinceMs is inclusive', since.map((e) => e.intent.id).join(',') === 'h-5,h-4,h-3');
  const until = await store.intents.query({ untilMs: 2000 });
  check('untilMs is inclusive', until.map((e) => e.intent.id).join(',') === 'h-2,h-1');
  const window = await store.intents.query({ sinceMs: 2000, untilMs: 3000 });
  check('sinceMs..untilMs window', window.map((e) => e.intent.id).join(',') === 'h-4,h-3,h-2');
  check('a window before every intent is empty',
    (await store.intents.query({ untilMs: 999 })).length === 0);

  check('limit caps the rows, newest kept',
    (await store.intents.query({ limit: 2 })).map((e) => e.intent.id).join(',') === 'h-5,h-4');
  check('limit below 1 clamps to 1', (await store.intents.query({ limit: 0 })).length === 1);

  // Default limit 50, max 500: seed past both.
  const big = new MemoryStore();
  for (let i = 0; i < 60; i++) {
    const intent = makeIntent(`big-${String(i).padStart(3, '0')}`, 'agent-1', 'issue_asset', 10_000 + i);
    await big.intents.putIntent(intent);
    await big.intents.putDecision(intent.id, makeDecision(intent, 'ALLOW'));
  }
  check('default limit is 50', (await big.intents.query()).length === 50);
  check('limit 500 returns all 60', (await big.intents.query({ limit: 500 })).length === 60);
  check('limit above 500 clamps (still all 60, no error)',
    (await big.intents.query({ limit: 9999 })).length === 60);
}

// ---- API harness ----
async function startApi(port: number, extraEnv: Record<string, string> = {}): Promise<ChildProcess> {
  const child = spawn(tsx, [join(repo, 'src', 'server.ts')], {
    cwd: repo,
    env: {
      ...process.env,
      PORT: String(port),
      MOCK_RVN: 'true',
      RVN_DATABASE_URL: '',
      DATABASE_URL: '',
      RVN_WEBHOOK_URL: '',
      RVN_AUTH_ENABLED: 'false',
      RVN_OPERATOR_API_KEY: '',
      ...extraEnv,
    },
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
  child.kill();
  throw new Error('API did not come up in time');
}

async function req(base: string, method: string, path: string, body?: unknown, key?: string) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let json: any = null;
  try { json = await res.json(); } catch { json = null; }
  return { status: res.status, json };
}

async function main(): Promise<void> {
  await unitChecks();

  const api = await startApi(API_PORT);
  try {
    const emptyList = await req(API, 'GET', '/v1/intents');
    check('history starts empty', emptyList.status === 200 &&
      Array.isArray(emptyList.json.intents) && emptyList.json.intents.length === 0 &&
      emptyList.json.count === 0, emptyList.json);
    const nobody = await req(API, 'GET', '/v1/intents?agentId=nobody');
    check('unknown agent history is empty, not an error',
      nobody.status === 200 && nobody.json.count === 0, nobody.json);

    // Seed: ALLOW issue (agent-1), ALLOW issue (agent-2), DENY over-cap
    // issue (agent-1), REQUIRE_APPROVAL transfer to an unknown address.
    const addresses: Record<string, string> = {};
    for (const agentId of ['agent-1', 'agent-2']) {
      const address = (await req(API, 'GET', `/v1/wallet/address/${agentId}`)).json.address as string;
      addresses[agentId] = address;
      const policy = (await req(API, 'GET', `/v1/policies/${agentId}`)).json;
      const put = await req(API, 'PUT', `/v1/policies/${agentId}`,
        { ...policy, agentId, allowedDestinations: [address] });
      check(`policy allowlists ${agentId}'s wallet`, put.status === 200);
    }
    const addr1 = addresses['agent-1'];
    const addr2 = addresses['agent-2'];
    const allow1 = await req(API, 'POST', '/v1/assets/issue',
      { agentId: 'agent-1', name: 'HISTONE', qty: '1000', toAddress: addr1 });
    check('seed issue agent-1 ALLOWs', allow1.status === 200 && allow1.json.decision?.kind === 'ALLOW', allow1.json);
    const allow2 = await req(API, 'POST', '/v1/assets/issue',
      { agentId: 'agent-2', name: 'HISTTWO', qty: '1000', toAddress: addr2 });
    check('seed issue agent-2 ALLOWs', allow2.status === 200 && allow2.json.decision?.kind === 'ALLOW', allow2.json);
    const deny = await req(API, 'POST', '/v1/assets/issue',
      { agentId: 'agent-1', name: 'HISTBIG', qty: '500000', toAddress: addr1 });
    check('seed over-cap issue DENYs', deny.status === 403 && deny.json.decision?.kind === 'DENY', deny.json);
    const hold = await req(API, 'POST', '/v1/assets/transfer',
      { agentId: 'agent-1', assetName: 'HISTONE', qty: '10', destination: 'RUnknownDestination1111111111111111' });
    check('seed transfer to unknown address holds',
      hold.status === 202 && hold.json.decision?.kind === 'REQUIRE_APPROVAL', hold.json);

    const auditBefore = (await req(API, 'GET', '/v1/audit?limit=500')).json;

    const all = await req(API, 'GET', '/v1/intents');
    const rows = all.json.intents as any[];
    check('history lists all four intents with count',
      all.status === 200 && rows.length === 4 && all.json.count === 4, all.json);
    check('history is newest first',
      rows.every((r, i) => i === 0 || rows[i - 1].intent.requestedAtMs >= r.intent.requestedAtMs),
      rows.map((r) => r.intent.requestedAtMs));
    check('every row carries its stored decision for the same intent',
      rows.every((r) => r.decision && r.decision.intentId === r.intent.id &&
        r.decision.agentId === r.intent.agentId));
    check('history holds exactly the seeded intents',
      [allow1, allow2, deny, hold].every((s) => rows.some((r) => r.intent.id === s.json.intent.id)));

    const ids = (list: any) => (list.json.intents as any[]).map((r) => r.intent.id);
    const byAgent1 = await req(API, 'GET', '/v1/intents?agentId=agent-1');
    check('agentId=agent-1 returns its three intents',
      byAgent1.json.count === 3 && byAgent1.json.intents.every((r: any) => r.intent.agentId === 'agent-1'),
      byAgent1.json);
    const byAgent2 = await req(API, 'GET', '/v1/intents?agentId=agent-2');
    check('agentId=agent-2 returns its one intent',
      byAgent2.json.count === 1 && ids(byAgent2)[0] === allow2.json.intent.id, byAgent2.json);
    check('kind=issue_asset returns the three issues',
      (await req(API, 'GET', '/v1/intents?kind=issue_asset')).json.count === 3);
    const byTransfer = await req(API, 'GET', '/v1/intents?kind=transfer_asset');
    check('kind=transfer_asset returns the held transfer',
      byTransfer.json.count === 1 && ids(byTransfer)[0] === hold.json.intent.id, byTransfer.json);
    check('kind=add_tag returns none',
      (await req(API, 'GET', '/v1/intents?kind=add_tag')).json.count === 0);
    check('decision=ALLOW returns the two issues',
      (await req(API, 'GET', '/v1/intents?decision=ALLOW')).json.count === 2);
    const byDeny = await req(API, 'GET', '/v1/intents?decision=DENY');
    check('decision=DENY returns the over-cap issue',
      byDeny.json.count === 1 && ids(byDeny)[0] === deny.json.intent.id, byDeny.json);
    check('decision=REQUIRE_APPROVAL returns the hold',
      (await req(API, 'GET', '/v1/intents?decision=REQUIRE_APPROVAL')).json.count === 1);
    const combined = await req(API, 'GET',
      '/v1/intents?agentId=agent-1&kind=issue_asset&decision=DENY');
    check('combined filters narrow to the one DENY',
      combined.json.count === 1 && ids(combined)[0] === deny.json.intent.id, combined.json);
    check('combined filters can be empty',
      (await req(API, 'GET', '/v1/intents?agentId=agent-2&decision=DENY')).json.count === 0);

    const stamps = rows.map((r) => r.intent.requestedAtMs as number);
    const minTs = Math.min(...stamps);
    const maxTs = Math.max(...stamps);
    check('since=0 returns all', (await req(API, 'GET', '/v1/intents?since=0')).json.count === 4);
    check('until=0 returns none', (await req(API, 'GET', '/v1/intents?until=0')).json.count === 0);
    check('since=<oldest> is inclusive',
      (await req(API, 'GET', `/v1/intents?since=${minTs}`)).json.count === 4);
    check('until=<newest> is inclusive',
      (await req(API, 'GET', `/v1/intents?until=${maxTs}`)).json.count === 4);
    const exact = await req(API, 'GET', `/v1/intents?since=${maxTs}&until=${maxTs}`);
    check('since=until=<newest> returns only rows at that instant',
      exact.json.count >= 1 && exact.json.intents.every((r: any) => r.intent.requestedAtMs === maxTs) &&
        ids(exact).includes(rows[0].intent.id), exact.json);
    check('ISO 8601 since is accepted',
      (await req(API, 'GET',
        `/v1/intents?since=${encodeURIComponent(new Date(minTs).toISOString())}`)).json.count === 4);
    check('ISO 8601 until is accepted',
      (await req(API, 'GET',
        `/v1/intents?until=${encodeURIComponent(new Date(maxTs).toISOString())}`)).json.count === 4);
    check('a future ISO since returns none',
      (await req(API, 'GET', '/v1/intents?since=2999-01-01T00:00:00Z')).json.count === 0);
    check('a date-only ISO since in the past returns all',
      (await req(API, 'GET', '/v1/intents?since=2020-01-01')).json.count === 4);

    const limited = await req(API, 'GET', '/v1/intents?limit=2');
    check('limit=2 returns the two newest',
      limited.json.count === 2 && ids(limited).join(',') === ids(all).slice(0, 2).join(','), limited.json);
    check('limit=1 returns the newest',
      ids(await req(API, 'GET', '/v1/intents?limit=1'))[0] === rows[0].intent.id);
    check('limit above 500 clamps, not errors',
      (await req(API, 'GET', '/v1/intents?limit=9999')).json.count === 4);

    const badQueries: Array<[string, string]> = [
      ['unknown kind', '/v1/intents?kind=bogus'],
      ['empty kind', '/v1/intents?kind='],
      ['lowercase decision', '/v1/intents?decision=allow'],
      ['unknown decision', '/v1/intents?decision=MAYBE'],
      ['non-date since', '/v1/intents?since=abc'],
      ['negative since', '/v1/intents?since=-5'],
      ['fractional since', '/v1/intents?since=1.5'],
      ['loose-date until', '/v1/intents?until=tomorrow'],
      ['impossible ISO date', '/v1/intents?since=2026-13-40'],
      ['since after until', '/v1/intents?since=2000&until=1000'],
      ['limit zero', '/v1/intents?limit=0'],
      ['limit negative', '/v1/intents?limit=-1'],
      ['limit non-numeric', '/v1/intents?limit=abc'],
      ['limit fractional', '/v1/intents?limit=2.5'],
      ['limit empty', '/v1/intents?limit='],
      ['empty agentId', '/v1/intents?agentId='],
      ['repeated kind', '/v1/intents?kind=issue_asset&kind=transfer_asset'],
    ];
    for (const [name, path] of badQueries) {
      const res = await req(API, 'GET', path);
      check(`400 on ${name}`, res.status === 400 && typeof res.json.error === 'string', res);
    }

    const auditAfter = (await req(API, 'GET', '/v1/audit?limit=500')).json;
    check('read purity: querying (incl. the 400s) writes no audit entries',
      auditAfter.chainValid === true &&
        auditAfter.entries.length === auditBefore.entries.length,
      { before: auditBefore.entries.length, after: auditAfter.entries.length });
    const pending = await req(API, 'GET', '/v1/intents/pending');
    check('the hold is still pending after querying history',
      pending.json.pending.length === 1 && pending.json.pending[0].intent.id === hold.json.intent.id,
      pending.json);
  } finally {
    api.kill();
  }

  // Auth leg: per-agent binding + scope gate.
  const operatorKey = 'operator-intent-history-key-0123456789';
  const authApi = await startApi(AUTH_PORT, {
    RVN_AUTH_ENABLED: 'true',
    RVN_OPERATOR_API_KEY: operatorKey,
  });
  try {
    const key1 = (await req(AUTH, 'POST', '/v1/admin/api-keys', { agentId: 'agent-1' }, operatorKey)).json.key as string;
    const key2 = (await req(AUTH, 'POST', '/v1/admin/api-keys', { agentId: 'agent-2' }, operatorKey)).json.key as string;
    const readKey = (await req(AUTH, 'POST', '/v1/admin/api-keys',
      { agentId: 'agent-1', scopes: ['read'] }, operatorKey)).json.key as string;
    const writeKey = (await req(AUTH, 'POST', '/v1/admin/api-keys',
      { agentId: 'agent-1', scopes: ['write'] }, operatorKey)).json.key as string;
    check('auth leg keys issued', !!key1 && !!key2 && !!readKey && !!writeKey);

    // Over-cap issues DENY without needing a wallet/allowlist setup.
    const deny1 = await req(AUTH, 'POST', '/v1/assets/issue',
      { agentId: 'agent-1', name: 'HISTAUTH1', qty: '500000', toAddress: 'RDest11111111111111111111111111111' }, operatorKey);
    const deny2 = await req(AUTH, 'POST', '/v1/assets/issue',
      { agentId: 'agent-2', name: 'HISTAUTH2', qty: '500000', toAddress: 'RDest11111111111111111111111111111' }, operatorKey);
    check('auth leg seed DENYs stored', deny1.status === 403 && deny2.status === 403);

    const keyless = await req(AUTH, 'GET', '/v1/intents');
    check('keyless history 401s with auth on', keyless.status === 401, keyless.json);

    const mine = await req(AUTH, 'GET', '/v1/intents', undefined, key1);
    check('omitted agentId defaults to the key agent',
      mine.status === 200 && mine.json.count === 1 &&
        mine.json.intents[0].intent.agentId === 'agent-1', mine.json);
    const mineNamed = await req(AUTH, 'GET', '/v1/intents?agentId=agent-1', undefined, key1);
    check('naming its own agent works', mineNamed.status === 200 && mineNamed.json.count === 1);
    const foreign = await req(AUTH, 'GET', '/v1/intents?agentId=agent-2', undefined, key1);
    check('naming another agent 403s', foreign.status === 403, foreign.json);
    const theirs = await req(AUTH, 'GET', '/v1/intents', undefined, key2);
    check('the other agent sees only its own history',
      theirs.json.count === 1 && theirs.json.intents[0].intent.agentId === 'agent-2', theirs.json);
    const operatorAll = await req(AUTH, 'GET', '/v1/intents', undefined, operatorKey);
    check('the operator sees every agent', operatorAll.json.count === 2, operatorAll.json);
    const operatorOne = await req(AUTH, 'GET', '/v1/intents?agentId=agent-2', undefined, operatorKey);
    check('the operator may name any agent', operatorOne.json.count === 1);
    const readOnly = await req(AUTH, 'GET', '/v1/intents', undefined, readKey);
    check('a read-scope key may query history',
      readOnly.status === 200 && readOnly.json.count === 1, readOnly.json);
    const writeOnly = await req(AUTH, 'GET', '/v1/intents', undefined, writeKey);
    check('a write-only key cannot query history (403 scope)', writeOnly.status === 403, writeOnly.json);
    const badKind = await req(AUTH, 'GET', '/v1/intents?kind=bogus', undefined, key1);
    check('a bad filter still 400s under auth', badKind.status === 400, badKind.json);

    const audit = (await req(AUTH, 'GET', '/v1/audit?limit=500', undefined, operatorKey)).json;
    check('the foreign-agent attempt is audited as AUTH_FAILED agent_mismatch',
      audit.chainValid === true && audit.entries.some((e: any) =>
        e.kind === 'AUTH_FAILED' && e.detail?.reason === 'agent_mismatch' &&
        e.detail?.requestedAgentId === 'agent-2'), audit.entries?.slice(0, 3));
  } finally {
    authApi.kill();
  }

  if (failures) {
    console.error(`${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('all intent-history checks passed');
}

main().catch((e) => {
  console.error('FAIL: unexpected error', e);
  process.exit(1);
});
