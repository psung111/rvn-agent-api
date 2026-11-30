/**
 * prometheus-test: checks for the Prometheus-format metrics export (v0.46.0).
 *
 *  pnpm test:prometheus
 *
 *  - renderPrometheusMetrics unit checks (pure, no API): label escaping
 *    (backslash / quote / newline in agent ids and endpoint URLs),
 *    HELP/TYPE lines per family, the three decision kinds always present
 *    (even at zero), sorted label values, webhook delivered/failed pairs
 *    per endpoint, oldest-pending-age omitted when no hold is pending,
 *    non-finite numbers degrading to 0, trailing newline, no timestamps
 *  - booted-API integration (MOCK_RVN=true): fresh API serves text/plain
 *    with version=0.0.4; an ALLOW issue, an over-cap DENY, and a held
 *    transfer land in the series with the right values; two consecutive
 *    reads report the same audit entry count (the read writes nothing);
 *    chain valid
 *  - auth-on API: keyless 401, read-only key 200, write-only key 403,
 *    operator key 200 — the same gating as GET /v1/metrics
 *
 * Nothing touches the network: the API is localhost-only.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import {
  escapePrometheusLabelValue,
  renderPrometheusMetrics,
} from '../src/ops/prometheus.js';
import type { OpsMetrics } from '../src/ops/metrics.js';

const repo = process.cwd();
const tsx = join(repo, 'node_modules', '.bin', 'tsx');

const API1_PORT = 3135;
const API1 = `http://127.0.0.1:${API1_PORT}`;
const API2_PORT = 3136;
const API2 = `http://127.0.0.1:${API2_PORT}`;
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

function makeReq(base: string) {
  const req = async (method: string, path: string, body?: unknown, key?: string) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (key) headers.authorization = `Bearer ${key}`;
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json: any = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    return { status: res.status, json, contentType: res.headers.get('content-type') };
  };
  // fetch() bodies are single-use, so the text leg re-fetches instead of
  // reusing the json leg's response.
  const reqText = async (path: string, key?: string) => {
    const headers: Record<string, string> = {};
    if (key) headers.authorization = `Bearer ${key}`;
    const res = await fetch(`${base}${path}`, { method: 'GET', headers });
    return {
      status: res.status,
      text: await res.text(),
      contentType: res.headers.get('content-type'),
    };
  };
  return {
    get: (path: string, key?: string) => req('GET', path, undefined, key),
    post: (path: string, body: unknown, key?: string) => req('POST', path, body, key),
    put: (path: string, body: unknown, key?: string) => req('PUT', path, body, key),
    getText: reqText,
  };
}

/** Fabricate an OpsMetrics snapshot for the pure-function checks. */
function snapshot(overrides: Partial<OpsMetrics> = {}): OpsMetrics {
  return {
    generatedAtMs: 2_000_000,
    uptimeSeconds: 42,
    store: 'memory',
    audit: { entries: 0, chainValid: true },
    decisions: { total: 0, byKind: { ALLOW: 0, REQUIRE_APPROVAL: 0, DENY: 0 }, byReasonCode: {} },
    rateLimit429s: { total: 0, byAgent: {}, byKind: {} },
    webhooks: { byEndpoint: {} },
    approvals: { pending: 0, oldestPendingAgeMs: null, oldestPendingIntentId: null, oldestPendingAgentId: null, expired: 0 },
    ...overrides,
  };
}

async function main(): Promise<void> {
  // ---- 0. renderPrometheusMetrics unit checks (no API needed) ----
  check('label escaping: backslash, quote, newline',
    escapePrometheusLabelValue('a"b\\c\nd') === 'a\\"b\\\\c\\nd', escapePrometheusLabelValue('a"b\\c\nd'));

  const empty = renderPrometheusMetrics(snapshot());
  check('empty snapshot: info/store, uptime, audit entries, chain valid',
    empty.includes('rvn_agent_api_info{store="memory"} 1') &&
    empty.includes('rvn_agent_api_uptime_seconds 42') &&
    empty.includes('rvn_agent_api_audit_entries 0') &&
    empty.includes('rvn_agent_api_audit_chain_valid 1'), empty);
  check('empty snapshot: all three decision kinds present at zero',
    empty.includes('rvn_agent_api_decisions{kind="ALLOW"} 0') &&
    empty.includes('rvn_agent_api_decisions{kind="REQUIRE_APPROVAL"} 0') &&
    empty.includes('rvn_agent_api_decisions{kind="DENY"} 0'), empty);
  check('empty snapshot: HELP/TYPE lines precede each family, no samples for empty maps',
    empty.includes('# HELP rvn_agent_api_decisions_by_reason') &&
    empty.includes('# TYPE rvn_agent_api_decisions_by_reason gauge') &&
    !empty.includes('rvn_agent_api_decisions_by_reason{') &&
    empty.includes('# HELP rvn_agent_api_webhook_deliveries') &&
    !empty.includes('rvn_agent_api_webhook_deliveries{'), empty);
  check('empty snapshot: oldest-pending-age family has HELP/TYPE but no sample line',
    empty.includes('# HELP rvn_agent_api_approvals_oldest_pending_age_ms') &&
    !empty.includes('\nrvn_agent_api_approvals_oldest_pending_age_ms '), empty);
  check('empty snapshot: approvals pending/expired zero, ends with a newline, no timestamps',
    empty.includes('rvn_agent_api_approvals_pending 0') &&
    empty.includes('rvn_agent_api_approvals_expired 0') &&
    empty.endsWith('\n') && !empty.includes('generatedAtMs') &&
    !empty.includes(' 2000000'), empty);

  const mixed = renderPrometheusMetrics(snapshot({
    uptimeSeconds: 7.9,
    store: 'postgres',
    audit: { entries: 14, chainValid: false },
    decisions: {
      total: 7,
      byKind: { ALLOW: 2, REQUIRE_APPROVAL: 1, DENY: 4 },
      byReasonCode: { OK1: 1, ISSUE_CAP_EXCEEDED: 1, RATE_LIMIT_EXCEEDED: 2, 'WEIRD"CODE': 1 },
    },
    rateLimit429s: {
      total: 2,
      byAgent: { 'agent-b': 1, 'agent-a': 1 },
      byKind: { transfer_asset: 2 },
    },
    webhooks: {
      byEndpoint: {
        'http://127.0.0.1:3132/hook': { delivered: 2, failed: 1 },
        'http://example.test/b"hook': { delivered: 0, failed: 3 },
      },
    },
    approvals: { pending: 2, oldestPendingAgeMs: 1000, oldestPendingIntentId: 'hold-old', oldestPendingAgentId: 'agent-a', expired: 1 },
  }));
  check('mixed snapshot: decision kinds and reason codes, sorted, label escaped',
    mixed.includes('rvn_agent_api_decisions{kind="ALLOW"} 2') &&
    mixed.includes('rvn_agent_api_decisions{kind="DENY"} 4') &&
    mixed.includes('rvn_agent_api_decisions_by_reason{reason="ISSUE_CAP_EXCEEDED"} 1') &&
    mixed.includes('rvn_agent_api_decisions_by_reason{reason="RATE_LIMIT_EXCEEDED"} 2') &&
    mixed.includes('rvn_agent_api_decisions_by_reason{reason="WEIRD\\"CODE"} 1') &&
    mixed.indexOf('ISSUE_CAP_EXCEEDED') < mixed.indexOf('OK1') &&
    mixed.indexOf('OK1') < mixed.indexOf('RATE_LIMIT_EXCEEDED'), mixed);
  check('mixed snapshot: rate-limit 429s by agent (sorted) and kind',
    mixed.includes('rvn_agent_api_rate_limit_429s_by_agent{agent="agent-a"} 1') &&
    mixed.includes('rvn_agent_api_rate_limit_429s_by_agent{agent="agent-b"} 1') &&
    mixed.includes('rvn_agent_api_rate_limit_429s_by_kind{kind="transfer_asset"} 2'), mixed);
  check('mixed snapshot: webhook deliveries per endpoint with delivered/failed pairs, endpoint sorted',
    mixed.includes('rvn_agent_api_webhook_deliveries{endpoint="http://127.0.0.1:3132/hook",result="delivered"} 2') &&
    mixed.includes('rvn_agent_api_webhook_deliveries{endpoint="http://127.0.0.1:3132/hook",result="failed"} 1') &&
    mixed.includes('rvn_agent_api_webhook_deliveries{endpoint="http://example.test/b\\"hook",result="failed"} 3') &&
    mixed.indexOf('127.0.0.1:3132') < mixed.indexOf('example.test'), mixed);
  check('mixed snapshot: pending, oldest age, expired, store, chain invalid',
    mixed.includes('rvn_agent_api_approvals_pending 2') &&
    mixed.includes('rvn_agent_api_approvals_oldest_pending_age_ms 1000') &&
    mixed.includes('rvn_agent_api_approvals_expired 1') &&
    mixed.includes('rvn_agent_api_info{store="postgres"} 1') &&
    mixed.includes('rvn_agent_api_audit_chain_valid 0') &&
    mixed.includes('rvn_agent_api_audit_entries 14'), mixed);
  check('mixed snapshot: uptime renders as given (computeMetrics floors it upstream)',
    mixed.includes('rvn_agent_api_uptime_seconds 7.9'), mixed);

  const weird = renderPrometheusMetrics(snapshot({
    uptimeSeconds: Number.NaN,
    decisions: { total: 1, byKind: { ALLOW: Number.POSITIVE_INFINITY, REQUIRE_APPROVAL: 0, DENY: 0 }, byReasonCode: {} },
  }));
  check('non-finite numbers degrade to 0 instead of breaking the scrape',
    weird.includes('rvn_agent_api_uptime_seconds 0') &&
    weird.includes('rvn_agent_api_decisions{kind="ALLOW"} 0'), weird);

  // ---- 1. booted API: series follow real submits ----
  const api = await bootApi(API1_PORT);
  const { get, post, put, getText } = makeReq(API1);
  try {
    const fresh = await getText('/v1/metrics/prometheus');
    check('fresh API: 200, text/plain version=0.0.4, memory store, zero decisions, valid chain',
      fresh.status === 200 &&
      (fresh.contentType ?? '').includes('text/plain') &&
      (fresh.contentType ?? '').includes('version=0.0.4') &&
      fresh.text.includes('rvn_agent_api_info{store="memory"} 1') &&
      fresh.text.includes('rvn_agent_api_decisions{kind="ALLOW"} 0') &&
      fresh.text.includes('rvn_agent_api_audit_chain_valid 1') &&
      !fresh.text.includes('\nrvn_agent_api_approvals_oldest_pending_age_ms '), fresh);

    // Per-address asset balances (v0.42.0): the held transfer executes
    // from the agent's own wallet address on approval, so the coin is
    // issued to it — a throwaway destination would leave the agent's
    // address holding none of it and the approval-time funding gate
    // would refuse it.
    const address = (await get('/v1/wallet/address/agent-1')).json?.address as string;
    const policy = await get('/v1/policies/agent-1');
    const putPolicy = await put('/v1/policies/agent-1', {
      ...policy.json, agentId: 'agent-1', allowedDestinations: [address],
    });
    check('policy allowlists the agent wallet', putPolicy.status === 200);
    const issue = await post('/v1/assets/issue', {
      agentId: 'agent-1', name: 'PROM1', qty: '1000', toAddress: address,
    });
    check('issue ALLOWs', issue.status === 200 && issue.json.decision?.kind === 'ALLOW', issue.json);
    const denied = await post('/v1/assets/issue', {
      agentId: 'agent-1', name: 'PROM2', qty: '500000', toAddress: address,
    });
    check('over-cap issue DENYs', denied.status === 403 && denied.json.decision?.kind === 'DENY', denied.json);
    const m1 = await getText('/v1/metrics/prometheus');
    check('series count the ALLOW and the DENY with its reason code',
      m1.text.includes('rvn_agent_api_decisions{kind="ALLOW"} 1') &&
      m1.text.includes('rvn_agent_api_decisions{kind="DENY"} 1') &&
      m1.text.includes('rvn_agent_api_decisions_by_reason{reason="ISSUE_CAP_EXCEEDED"} 1'), m1.text);

    const held = await post('/v1/assets/transfer', {
      agentId: 'agent-1', assetName: 'PROM1', qty: '100', destination: 'mtest1stranger000001xxxxxxxxxxxx',
    });
    const heldId: string | undefined = held.json.intent?.id;
    check('transfer held for approval', held.status === 202 && !!heldId, held.json);
    const m2 = await getText('/v1/metrics/prometheus');
    check('held transfer: REQUIRE_APPROVAL + pending 1 + oldest age present',
      m2.text.includes('rvn_agent_api_decisions{kind="REQUIRE_APPROVAL"} 1') &&
      m2.text.includes('rvn_agent_api_approvals_pending 1') &&
      m2.text.includes('\nrvn_agent_api_approvals_oldest_pending_age_ms '), m2.text);
    const approved = await post(`/v1/intents/${heldId}/approve`, { approver: 'tester' });
    check('approve executes', approved.status === 200 && !!approved.json.txid, approved.json);
    const m3 = await getText('/v1/metrics/prometheus');
    check('approving a hold clears pending and the age line (counts unchanged)',
      m3.text.includes('rvn_agent_api_approvals_pending 0') &&
      !m3.text.includes('\nrvn_agent_api_approvals_oldest_pending_age_ms ') &&
      m3.text.includes('rvn_agent_api_decisions{kind="REQUIRE_APPROVAL"} 1'), m3.text);

    const m4a = await getText('/v1/metrics/prometheus');
    const m4b = await getText('/v1/metrics/prometheus');
    const auditEntries = (t: string) => /rvn_agent_api_audit_entries (\d+)/.exec(t)?.[1];
    check('prometheus reads are pure (same audit entry count across two reads)',
      auditEntries(m4a.text) === auditEntries(m4b.text) &&
      auditEntries(m4a.text) !== undefined, { a: auditEntries(m4a.text), b: auditEntries(m4b.text) });
    const jsonMetrics = await get('/v1/metrics');
    check('prometheus and JSON agree on the decision total',
      jsonMetrics.json?.decisions?.total === 3 &&
      m4a.text.includes('rvn_agent_api_decisions{kind="ALLOW"} 1') &&
      m4a.text.includes('rvn_agent_api_decisions{kind="DENY"} 1') &&
      m4a.text.includes('rvn_agent_api_decisions{kind="REQUIRE_APPROVAL"} 1'), jsonMetrics.json?.decisions);
    const audit = await get('/v1/audit?limit=200');
    check('audit chain valid after prometheus operations', audit.json?.chainValid === true);
  } finally {
    api.kill();
  }

  // ---- 2. auth-on API: same gating as GET /v1/metrics ----
  const api2 = await bootApi(API2_PORT, {
    RVN_AUTH_ENABLED: 'true',
    RVN_OPERATOR_API_KEY: OPERATOR_KEY,
  });
  const api2req = makeReq(API2);
  try {
    check('auth-on: keyless prometheus 401s like /v1/metrics',
      (await api2req.getText('/v1/metrics/prometheus')).status === 401);
    const roIssued = await api2req.post('/v1/admin/api-keys',
      { agentId: 'agent-2', scopes: ['read'] }, OPERATOR_KEY);
    check('operator issues a read-only key', roIssued.status === 200, roIssued.json);
    const roKey = roIssued.json.key as string;
    const woIssued = await api2req.post('/v1/admin/api-keys',
      { agentId: 'agent-2', scopes: ['write'] }, OPERATOR_KEY);
    const woKey = woIssued.json.key as string;
    check('read-only key reads the prometheus export',
      (await api2req.getText('/v1/metrics/prometheus', roKey)).status === 200);
    const wo = await api2req.getText('/v1/metrics/prometheus', woKey);
    check('write-only key 403s on the prometheus export (a GET needs read)',
      wo.status === 403, wo.status);
    const op = await api2req.getText('/v1/metrics/prometheus', OPERATOR_KEY);
    check('operator key reads the prometheus export',
      op.status === 200 && op.text.includes('rvn_agent_api_info{store="memory"} 1'), op.status);
  } finally {
    api2.kill();
  }

  console.log(failures === 0 ? 'prometheus-test: all green' : `prometheus-test: ${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('FAIL: unexpected error', e);
  process.exit(1);
});
