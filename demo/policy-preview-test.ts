/**
 * policy-preview-test: checks for the policy change impact preview
 * (v0.65.0).
 *
 *  pnpm test:policy-preview
 *
 *  - previewPolicyImpact unit checks (pure, no API): empty window, the
 *    chronological replay against a fresh issue ledger (a tightened
 *    daily budget binds on the second issue and frees after 24h), a
 *    proposed hold recording no ledger spend, a decision-less intent
 *    counted in the replay but not compared, a proposed quorum hold
 *    carrying quorumRequired, zero-filled transitions
 *  - validatePolicyDocument unit checks: the shared PUT/preview
 *    validation (bad qty strings, destination lists, TTL, version /
 *    agentId mismatch, missing fields)
 *  - booted-API integration (MOCK_RVN=true): ALLOW + two holds + DENY
 *    seeded, a tightened cap previews ALLOW->DENY and
 *    REQUIRE_APPROVAL->DENY, the live policy previews zero changes, a
 *    permissive preset previews hold->ALLOW and DENY->ALLOW, limit
 *    windows and clamps, bad bodies 400 (and the same bad policy 400s
 *    on PUT, policy untouched), read purity (audit count, live policy,
 *    and pending holds unchanged across previews)
 *  - auth-on leg: keyless 401, read-scope key 403 (POST needs write,
 *    like simulate), write-scope key previews its own agent and 403s
 *    on another, operator previews any agent
 *
 * Nothing touches the network: the API is localhost-only.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import {
  previewPolicyImpact,
  validatePolicyDocument,
  type Decision,
  type RvnIntent,
  type RvnPolicy,
} from '../src/policy/index.js';

const repo = process.cwd();
const tsx = join(repo, 'node_modules', '.bin', 'tsx');

const API_PORT = 3174;
const API = `http://127.0.0.1:${API_PORT}`;
const AUTH_PORT = 3175;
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

function policy(overrides: Partial<RvnPolicy> = {}): RvnPolicy {
  return {
    version: 1,
    agentId: 'agent-1',
    maxIssueQtyBaseUnits: '100000',
    approvalAboveIssueQtyBaseUnits: '100000',
    dailyIssueBudgetBaseUnits: '500000',
    maxTransferQtyBaseUnits: '50000',
    approvalAboveTransferQtyBaseUnits: '50000',
    allowedDestinations: ['*'],
    blockedDestinations: [],
    assetNamePattern: '^[A-Z0-9._]{3,30}$',
    decisionTtlSeconds: 60,
    ...overrides,
  };
}

function entry(
  id: string,
  qty: string,
  atMs: number,
  stored?: Decision['kind'],
): { intent: RvnIntent; decision?: Decision } {
  const intent: RvnIntent = {
    id,
    agentId: 'agent-1',
    kind: 'issue_asset',
    assetName: 'PREVIEW',
    qtyBaseUnits: qty,
    destination: 'mtest1dest00000000000000000000000',
    requestedAtMs: atMs,
  };
  return stored
    ? {
        intent,
        decision: {
          intentId: id,
          agentId: 'agent-1',
          kind: stored,
          reasonCodes: ['WITHIN_POLICY'],
          decidedAtMs: atMs,
          expiresAtMs: atMs + 60_000,
        },
      }
    : { intent };
}

async function main(): Promise<void> {
  // ---- 0. unit checks (no API needed) ----
  const empty = await previewPolicyImpact('agent-1', [], policy());
  check('empty window: zeros, transitions zero-filled (9 keys)',
    empty.evaluated === 0 && empty.compared === 0 && empty.changed === 0 &&
    empty.unchanged === 0 && empty.changes.length === 0 &&
    Object.keys(empty.transitions).length === 9 &&
    Object.values(empty.transitions).every((n) => n === 0), empty);

  const H = 3600_000;
  const T = 1_700_000_000_000;
  // Input newest-first (as the store query returns); the replay must
  // still run chronologically. Budget 1500: issue 1 ALLOWs and spends,
  // issue 2 (+1h) would bust the budget, issue 3 (+25h) is past the
  // rolling window again.
  const budget = await previewPolicyImpact(
    'agent-1',
    [
      entry('i3', '1000', T + 25 * H, 'ALLOW'),
      entry('i2', '1000', T + 1 * H, 'ALLOW'),
      entry('i1', '1000', T, 'ALLOW'),
    ],
    policy({ dailyIssueBudgetBaseUnits: '1500' }),
  );
  check('budget replay: second issue ALLOW->DENY, third ALLOW again after 24h',
    budget.evaluated === 3 && budget.compared === 3 && budget.changed === 1 &&
    budget.unchanged === 2 &&
    budget.transitions['ALLOW->DENY'] === 1 &&
    budget.transitions['ALLOW->ALLOW'] === 2 &&
    budget.changes[0]?.intentId === 'i2' &&
    budget.changes[0]?.proposed.reasonCodes.includes('DAILY_ISSUE_BUDGET_EXCEEDED'),
    budget);

  // A proposed hold records no ledger spend (the live ledger is written
  // at execution): budget 1200, threshold 500 — the 1000 hold spends
  // nothing, so the following 400 still ALLOWs.
  const holdSpendsNothing = await previewPolicyImpact(
    'agent-1',
    [entry('h1', '1000', T, 'REQUIRE_APPROVAL'), entry('h2', '400', T + H, 'ALLOW')],
    policy({ dailyIssueBudgetBaseUnits: '1200', approvalAboveIssueQtyBaseUnits: '500' }),
  );
  check('proposed hold records no spend: following issue still ALLOWs, zero changes',
    holdSpendsNothing.changed === 0 &&
    holdSpendsNothing.transitions['REQUIRE_APPROVAL->REQUIRE_APPROVAL'] === 1 &&
    holdSpendsNothing.transitions['ALLOW->ALLOW'] === 1, holdSpendsNothing);

  // A decision-less intent is replayed (its ALLOW spends budget) but
  // never compared.
  const noDecision = await previewPolicyImpact(
    'agent-1',
    [entry('n1', '1000', T), entry('n2', '1000', T + H, 'ALLOW')],
    policy({ dailyIssueBudgetBaseUnits: '1500' }),
  );
  check('decision-less intent: in the replay, not compared',
    noDecision.evaluated === 2 && noDecision.compared === 1 &&
    noDecision.withoutStoredDecision === 1 && noDecision.changed === 1 &&
    noDecision.changes[0]?.intentId === 'n2', noDecision);

  const quorum = await previewPolicyImpact(
    'agent-1',
    [entry('q1', '1000', T, 'ALLOW')],
    policy({ quorumApprovals: 2, quorumAboveIssueQtyBaseUnits: '500' }),
  );
  check('proposed quorum: ALLOW->REQUIRE_APPROVAL with quorumRequired 2',
    quorum.changed === 1 &&
    quorum.transitions['ALLOW->REQUIRE_APPROVAL'] === 1 &&
    quorum.changes[0]?.proposed.quorumRequired === 2 &&
    quorum.changes[0]?.proposed.reasonCodes.includes('QUORUM_REQUIRED'), quorum);

  check('validate: a well-formed policy passes',
    validatePolicyDocument(policy(), 'agent-1') === undefined);
  check('validate: non-numeric qty string rejected',
    validatePolicyDocument(policy({ maxIssueQtyBaseUnits: 'abc' }), 'agent-1') !== undefined);
  check('validate: negative qty string rejected',
    validatePolicyDocument(policy({ dailyIssueBudgetBaseUnits: '-5' }), 'agent-1') !== undefined);
  check('validate: destinations must be string arrays',
    validatePolicyDocument(policy({ allowedDestinations: 'x' as never }), 'agent-1') !== undefined &&
    validatePolicyDocument(policy({ blockedDestinations: [1] as never }), 'agent-1') !== undefined);
  check('validate: TTL must be a positive integer',
    validatePolicyDocument(policy({ decisionTtlSeconds: 0 }), 'agent-1') !== undefined);
  check('validate: version/agentId mismatch rejected',
    validatePolicyDocument(policy({ agentId: 'other' }), 'agent-1') !== undefined &&
    validatePolicyDocument({ ...policy(), version: 2 }, 'agent-1') !== undefined);
  const { maxTransferQtyBaseUnits: _dropped, ...missingField } = policy();
  check('validate: missing required field rejected',
    validatePolicyDocument(missingField, 'agent-1') === 'missing policy field: maxTransferQtyBaseUnits');
  check('validate: bad regex rejected',
    validatePolicyDocument(policy({ assetNamePattern: '(' }), 'agent-1') !== undefined);

  // ---- 1. booted API integration ----
  const api = await bootApi(API_PORT);
  const { get, post, put } = makeReq(API);
  try {
    const address = (await get('/v1/wallet/address/agent-1')).json?.address as string;
    const live = (await get('/v1/policies/agent-1')).json;
    const putPolicy = await put('/v1/policies/agent-1', {
      ...live, agentId: 'agent-1', allowedDestinations: [address],
    });
    check('live policy stored (allowlist = own address)', putPolicy.status === 200, putPolicy.json);
    const current = putPolicy.json.policy;

    const allow = await post('/v1/assets/issue', {
      agentId: 'agent-1', name: 'PREVONE', qty: '1000', toAddress: address,
    });
    check('seed: issue 1000 ALLOWs', allow.status === 200 && allow.json.decision?.kind === 'ALLOW', allow.json);
    const holdThreshold = await post('/v1/assets/issue', {
      agentId: 'agent-1', name: 'PREVTWO', qty: '20000', toAddress: address,
    });
    check('seed: issue 20000 held above threshold',
      holdThreshold.status === 202 && holdThreshold.json.decision?.kind === 'REQUIRE_APPROVAL', holdThreshold.json);
    const holdDest = await post('/v1/assets/transfer', {
      agentId: 'agent-1', assetName: 'PREVONE', qty: '100',
      destination: 'mtest1stranger000001xxxxxxxxxxxx',
    });
    check('seed: transfer to stranger held',
      holdDest.status === 202 && holdDest.json.decision?.kind === 'REQUIRE_APPROVAL', holdDest.json);
    const deny = await post('/v1/assets/issue', {
      agentId: 'agent-1', name: 'PREVTHREE', qty: '200000', toAddress: address,
    });
    check('seed: issue 200000 DENYs over cap',
      deny.status === 403 && deny.json.decision?.kind === 'DENY', deny.json);

    const auditBefore = await get('/v1/audit?limit=500');
    const auditCount = auditBefore.json?.entries?.length;

    const tightened = await post('/v1/policies/agent-1/preview', {
      policy: { ...current, maxIssueQtyBaseUnits: '500' },
    });
    check('tightened cap: ALLOW->DENY and REQUIRE_APPROVAL->DENY, 2 changed of 4',
      tightened.status === 200 && tightened.json?.evaluated === 4 &&
      tightened.json?.compared === 4 && tightened.json?.changed === 2 &&
      tightened.json?.unchanged === 2 &&
      tightened.json?.transitions?.['ALLOW->DENY'] === 1 &&
      tightened.json?.transitions?.['REQUIRE_APPROVAL->DENY'] === 1 &&
      tightened.json?.transitions?.['REQUIRE_APPROVAL->REQUIRE_APPROVAL'] === 1 &&
      tightened.json?.transitions?.['DENY->DENY'] === 1 &&
      tightened.json?.byStoredKind?.ALLOW === 1 &&
      tightened.json?.byProposedKind?.DENY === 3, tightened.json);
    check('changes listed newest first with reason codes',
      tightened.json?.changes?.length === 2 &&
      tightened.json.changes[0].assetName === 'PREVTWO' &&
      tightened.json.changes[0].stored.kind === 'REQUIRE_APPROVAL' &&
      tightened.json.changes[0].proposed.kind === 'DENY' &&
      tightened.json.changes[0].proposed.reasonCodes.includes('ISSUE_CAP_EXCEEDED') &&
      tightened.json.changes[1].assetName === 'PREVONE' &&
      tightened.json.changes[1].stored.kind === 'ALLOW', tightened.json?.changes);
    check('preview echoes limit (default 100) and the proposed policy',
      tightened.json?.limit === 100 &&
      tightened.json?.proposedPolicy?.maxIssueQtyBaseUnits === '500', tightened.json?.limit);

    const same = await post('/v1/policies/agent-1/preview', { policy: current });
    check('live policy previews zero changes',
      same.status === 200 && same.json?.changed === 0 && same.json?.unchanged === 4, same.json);

    const permissive = await post('/v1/policies/agent-1/preview', {
      preset: 'permissive',
      overrides: { allowedDestinations: [address] },
    });
    check('permissive preset: hold->ALLOW and DENY->ALLOW, stranger transfer still held',
      permissive.status === 200 && permissive.json?.changed === 2 &&
      permissive.json?.transitions?.['REQUIRE_APPROVAL->ALLOW'] === 1 &&
      permissive.json?.transitions?.['DENY->ALLOW'] === 1 &&
      permissive.json?.transitions?.['REQUIRE_APPROVAL->REQUIRE_APPROVAL'] === 1,
      permissive.json);

    const windowed = await post('/v1/policies/agent-1/preview', {
      policy: { ...current, maxIssueQtyBaseUnits: '500' },
      limit: 2,
    });
    check('limit 2 replays only the newest two intents',
      windowed.status === 200 && windowed.json?.evaluated === 2 &&
      windowed.json?.limit === 2 && windowed.json?.changed === 0, windowed.json);
    const clamped = await post('/v1/policies/agent-1/preview', {
      policy: current, limit: 9999,
    });
    check('limit clamps to 500', clamped.status === 200 && clamped.json?.limit === 500, clamped.json?.limit);

    const unknownAgent = await post('/v1/policies/no-such-agent/preview', {
      preset: 'balanced',
    });
    check('unknown agent: zero evaluated, still 200',
      unknownAgent.status === 200 && unknownAgent.json?.evaluated === 0 &&
      unknownAgent.json?.changed === 0, unknownAgent.json);

    for (const [name, body] of [
      ['empty body', {}],
      ['both policy and preset', { policy: current, preset: 'balanced' }],
      ['unknown preset', { preset: 'wild' }],
      ['overrides not an object', { preset: 'balanced', overrides: [] }],
      ['policy agentId mismatch', { policy: { ...current, agentId: 'other' } }],
      ['policy bad qty', { policy: { ...current, maxIssueQtyBaseUnits: 'abc' } }],
      ['limit zero', { policy: current, limit: 0 }],
      ['limit fractional', { policy: current, limit: 1.5 }],
      ['limit string', { policy: current, limit: '5' }],
    ] as Array<[string, unknown]>) {
      const bad = await post('/v1/policies/agent-1/preview', body);
      check(`bad preview body 400s: ${name}`, bad.status === 400 && !!bad.json?.error, bad.json);
    }

    const badPut = await put('/v1/policies/agent-1', {
      ...current, maxIssueQtyBaseUnits: 'abc',
    });
    check('the same bad policy 400s on PUT (shared validation)',
      badPut.status === 400, badPut.json);

    const auditAfter = await get('/v1/audit?limit=500');
    const policyAfter = await get('/v1/policies/agent-1');
    const pending = await get('/v1/intents/pending');
    check('read purity: audit count, live policy, and pending holds unchanged',
      auditAfter.json?.entries?.length === auditCount &&
      policyAfter.json?.maxIssueQtyBaseUnits === current.maxIssueQtyBaseUnits &&
      pending.json?.pending?.length === 2 &&
      auditAfter.json?.chainValid === true,
      { auditCount, after: auditAfter.json?.entries?.length, pending: pending.json?.pending?.length });
  } finally {
    api.kill();
  }

  // ---- 2. auth-on leg ----
  const authApi = await bootApi(AUTH_PORT, { RVN_OPERATOR_API_KEY: OPERATOR_KEY });
  try {
    const keyless = await makeReq(AUTH_API).post('/v1/policies/agent-1/preview', { preset: 'balanced' });
    check('auth on: keyless preview 401', keyless.status === 401, keyless.status);
    const operator = makeReq(AUTH_API, OPERATOR_KEY);
    const readKey = await operator.post('/v1/admin/api-keys', { agentId: 'agent-1', scopes: ['read'] });
    const writeKey = await operator.post('/v1/admin/api-keys', { agentId: 'agent-1', scopes: ['write'] });
    const readPreview = await makeReq(AUTH_API, readKey.json?.key)
      .post('/v1/policies/agent-1/preview', { preset: 'balanced' });
    check('auth on: read-scope key 403s (POST needs write, like simulate)',
      readPreview.status === 403, readPreview.status);
    const ownPreview = await makeReq(AUTH_API, writeKey.json?.key)
      .post('/v1/policies/agent-1/preview', { preset: 'balanced' });
    check('auth on: write-scope key previews its own agent',
      ownPreview.status === 200 && ownPreview.json?.agentId === 'agent-1', ownPreview.json);
    const foreignPreview = await makeReq(AUTH_API, writeKey.json?.key)
      .post('/v1/policies/agent-2/preview', { preset: 'balanced' });
    check('auth on: write-scope key 403s on another agent',
      foreignPreview.status === 403, foreignPreview.status);
    const operatorPreview = await operator.post('/v1/policies/agent-2/preview', { preset: 'balanced' });
    check('auth on: operator previews any agent',
      operatorPreview.status === 200 && operatorPreview.json?.agentId === 'agent-2', operatorPreview.json);
  } finally {
    authApi.kill();
  }

  console.log(failures === 0 ? 'policy-preview-test: all green' : `policy-preview-test: ${failures} FAILURES`);
  if (failures > 0) process.exit(1);
}

main().catch((e) => {
  console.error('FAIL: unexpected error', e);
  process.exit(1);
});
