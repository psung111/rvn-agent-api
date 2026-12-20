/**
 * webhook-ping-test: checks for webhook test ping + payload versioning
 * (v0.66.0).
 *
 *  pnpm test:webhook-ping
 *
 * Unit: payload/test-payload version stamps, dispatcher testPing with
 * injected senders (all endpoints, one endpoint, unknown endpoint,
 * none configured, subscription bypass, per-endpoint signing, retry
 * then failure, x-rvn-version header), and computeMetrics excluding
 * test-ping audit entries. Integration: boots the real API
 * (MOCK_RVN=true) with two stub-receiver endpoints — one subscribed
 * only to intent.executed, proving the ping ignores subscriptions —
 * and asserts signed webhook.test deliveries, single-endpoint ping,
 * 404/400 bodies, a down receiver reported (never dead-lettered,
 * metrics unmoved), audit entries carrying test:true, health
 * payloadVersion, and chain validity; a no-webhook API 409s; an
 * auth-on API requires the operator key (keyless 401, per-agent 403).
 * Nothing touches the network beyond localhost.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import {
  buildWebhookPayload,
  buildWebhookTestPayload,
  signPayload,
  WEBHOOK_PAYLOAD_VERSION,
  WebhookDispatcher,
  type WebhookSender,
} from '../src/webhooks/dispatcher.js';
import { computeMetrics } from '../src/ops/metrics.js';
import type { AuditEntry } from '../src/audit.js';
import type { RvnIntent } from '../src/policy/types.js';

const repo = process.cwd();
const tsx = join(repo, 'node_modules', '.bin', 'tsx');

const API_PORT = 3176;
const API = `http://127.0.0.1:${API_PORT}`;
const STUB_PORT = 3177;
const NOWEB_PORT = 3178;
const AUTH_PORT = 3179;
const AUTH_API = `http://127.0.0.1:${AUTH_PORT}`;
const OPERATOR_KEY = 'rvn_operator-testkey-0123456789abcdef';
const SECRET_A = 'ping-secret-a';
const SECRET_B = 'ping-secret-b';
const HOOK_A = `http://127.0.0.1:${STUB_PORT}/hook-a`;
const HOOK_B = `http://127.0.0.1:${STUB_PORT}/hook-b`;

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) {
    failures++;
    if (detail !== undefined) console.log('      ', detail);
  }
}

// ---- units ----
const intent: RvnIntent = {
  id: 'intent-ping-1',
  agentId: 'agent-1',
  kind: 'issue_asset',
  assetName: 'PINGCOIN',
  qtyBaseUnits: '1000',
  destination: 'mtest1wallet00000000000000000000',
  requestedAtMs: Date.now(),
};
check('payload version constant is 1', WEBHOOK_PAYLOAD_VERSION === 1);
check('intent payload stamped with the version constant',
  buildWebhookPayload('intent.decided', intent).version === WEBHOOK_PAYLOAD_VERSION);
const testPayload = buildWebhookTestPayload('test-123', 1700000000000);
check('test payload shape: event/version/atMs/testId/message, no intent facts',
  testPayload.event === 'webhook.test' && testPayload.version === 1 &&
  testPayload.atMs === 1700000000000 && testPayload.testId === 'test-123' &&
  typeof testPayload.message === 'string' && !('intentId' in testPayload) && !('intent' in testPayload),
  testPayload);
check('test payload defaults mint a testId', buildWebhookTestPayload().testId.length > 0);

interface Sent { url: string; body: string; headers: Record<string, string> }
function recordingSender(ok: boolean, sent: Sent[]): WebhookSender {
  return async (url, body, headers) => {
    sent.push({ url, body, headers });
    return { ok, status: ok ? 200 : 500 };
  };
}
const noSleep = async () => {};

{
  const sent: Sent[] = [];
  const d = new WebhookDispatcher(
    [
      { url: 'http://a.example/hook', secret: SECRET_A },
      { url: 'http://b.example/hook', secret: SECRET_B, events: ['intent.executed'] },
    ],
    recordingSender(true, sent),
    { sleep: noSleep },
  );
  const ping = await d.testPing();
  check('ping all: both endpoints attempted despite the executed-only subscription',
    ping !== null && ping.results.length === 2 && ping.results.every((r) => r.ok && r.attempts === 1), ping);
  check('ping all: one payload, same testId to every endpoint',
    sent.length === 2 && sent.every((s) => JSON.parse(s.body).testId === ping?.payload.testId));
  check('ping headers carry event + version',
    sent.every((s) => s.headers['x-rvn-event'] === 'webhook.test' && s.headers['x-rvn-version'] === '1'),
    sent.map((s) => s.headers));
  check('ping signed per endpoint secret',
    sent[0].headers['x-rvn-signature'] === signPayload(SECRET_A, sent[0].body) &&
    sent[1].headers['x-rvn-signature'] === signPayload(SECRET_B, sent[1].body));

  const one = await d.testPing('http://b.example/hook');
  check('ping one: only the named endpoint', one !== null && one.results.length === 1 &&
    one.results[0].endpoint === 'http://b.example/hook' && sent.length === 3, one);
  check('ping unknown endpoint returns null', (await d.testPing('http://nope.example/hook')) === null);
}
{
  const sent: Sent[] = [];
  const d = new WebhookDispatcher([{ url: 'http://down.example/hook' }], recordingSender(false, sent), { sleep: noSleep });
  const ping = await d.testPing();
  check('ping failure retries then reports ok:false with attempts + error, never throws',
    ping !== null && ping.results[0].ok === false && ping.results[0].attempts === 2 &&
    typeof ping.results[0].error === 'string' && sent.length === 2, ping);
  const throwing = new WebhookDispatcher(
    [{ url: 'http://boom.example/hook' }],
    async () => { throw new Error('connect ECONNREFUSED'); },
    { sleep: noSleep },
  );
  const boom = await throwing.testPing();
  check('ping network error reported per endpoint',
    boom !== null && boom.results[0].ok === false && (boom.results[0].error ?? '').includes('ECONNREFUSED'), boom);
}
{
  const d = new WebhookDispatcher(null, recordingSender(true, []), { sleep: noSleep });
  const ping = await d.testPing();
  check('ping with nothing configured: empty results', ping !== null && ping.results.length === 0, ping);
  check('ping named endpoint with nothing configured: null', (await d.testPing('http://a.example/hook')) === null);
}
{
  // Metrics: test pings audited like deliveries must not count.
  const entry = (kind: string, detail: Record<string, unknown>): AuditEntry => ({
    seq: 1, atMs: 1, kind: kind as AuditEntry['kind'], intentId: 's', agentId: 'operator',
    detail, prevHash: 'p', hash: 'h',
  });
  const m = computeMetrics(
    [
      entry('WEBHOOK_DELIVERY', { event: 'intent.decided', endpoint: 'http://a/hook' }),
      entry('WEBHOOK_DELIVERY', { event: 'webhook.test', endpoint: 'http://a/hook', test: true }),
      entry('WEBHOOK_DELIVERY_FAILED', { event: 'webhook.test', endpoint: 'http://a/hook', test: true }),
    ],
    [],
    Date.now(),
    { uptimeSeconds: 1, storeKind: 'memory', chainValid: true },
  );
  check('metrics exclude test pings from delivery counts',
    m.webhooks.byEndpoint['http://a/hook']?.delivered === 1 && m.webhooks.byEndpoint['http://a/hook']?.failed === 0,
    m.webhooks);
}

// ---- stub receiver + booted APIs ----
interface StubCall { path: string; headers: Record<string, string | string[] | undefined>; raw: string; body: any }
const stubCalls: StubCall[] = [];
let stubFail = false;
let stub!: Server;
await new Promise<void>((resolve) => {
  stub = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: string) => (raw += c));
    req.on('end', () => {
      stubCalls.push({ path: req.url ?? '', headers: req.headers, raw, body: raw ? JSON.parse(raw) : null });
      res.writeHead(stubFail ? 500 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: !stubFail }));
    });
  });
  stub.listen(STUB_PORT, '127.0.0.1', resolve);
});

async function bootApi(port: number, extraEnv: Record<string, string> = {}): Promise<ChildProcess> {
  const child = spawn(tsx, [join(repo, 'src', 'server.ts')], {
    cwd: repo,
    env: { ...process.env, PORT: String(port), MOCK_RVN: 'true', RVN_WEBHOOK_URL: '', RVN_WEBHOOKS_JSON: '', ...extraEnv },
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
  throw new Error(`API on ${port} did not boot`);
}

async function req(base: string, method: string, path: string, body?: unknown, key?: string) {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  let parsed: any = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { raw: text }; }
  return { status: r.status, body: parsed };
}

const children: ChildProcess[] = [];
try {
  const api = await bootApi(API_PORT, {
    RVN_WEBHOOKS_JSON: JSON.stringify([
      { url: HOOK_A, secret: SECRET_A },
      { url: HOOK_B, secret: SECRET_B, events: ['intent.executed'] },
    ]),
    RVN_WEBHOOK_RETRY_DELAY_MS: '0',
  });
  children.push(api);

  const health = await req(API, 'GET', '/v1/health');
  check('health reports webhooks.payloadVersion',
    health.body.webhooks?.payloadVersion === 1 && health.body.webhooks?.endpoints === 2, health.body.webhooks);

  // Ping all.
  stubCalls.length = 0;
  const pingAll = await req(API, 'POST', '/v1/admin/webhooks/test', {});
  check('ping all 200: delivered 2 failed 0, event/version/testId in response',
    pingAll.status === 200 && pingAll.body.event === 'webhook.test' && pingAll.body.version === 1 &&
    pingAll.body.delivered === 2 && pingAll.body.failed === 0 && typeof pingAll.body.testId === 'string',
    pingAll);
  check('receiver got both pings (subscription ignored for hook-b)',
    stubCalls.length === 2 && stubCalls.some((c) => c.path === '/hook-a') && stubCalls.some((c) => c.path === '/hook-b'),
    stubCalls.map((c) => c.path));
  const callA = stubCalls.find((c) => c.path === '/hook-a')!;
  const callB = stubCalls.find((c) => c.path === '/hook-b')!;
  check('ping payload at receiver: webhook.test v1, testId matches response, no intent facts',
    callA.body.event === 'webhook.test' && callA.body.version === 1 &&
    callA.body.testId === pingAll.body.testId && callB.body.testId === pingAll.body.testId &&
    callA.body.intentId === undefined, callA.body);
  const sig = (secret: string, raw: string) =>
    `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
  check('ping signatures verify per endpoint secret',
    callA.headers['x-rvn-signature'] === sig(SECRET_A, callA.raw) &&
    callB.headers['x-rvn-signature'] === sig(SECRET_B, callB.raw));
  check('ping headers carry x-rvn-event + x-rvn-version',
    callA.headers['x-rvn-event'] === 'webhook.test' && callA.headers['x-rvn-version'] === '1', callA.headers);

  // Ping one.
  stubCalls.length = 0;
  const pingOne = await req(API, 'POST', '/v1/admin/webhooks/test', { endpoint: HOOK_B });
  check('ping one endpoint only',
    pingOne.status === 200 && pingOne.body.results.length === 1 &&
    pingOne.body.results[0].endpoint === HOOK_B && stubCalls.length === 1 && stubCalls[0].path === '/hook-b',
    pingOne);

  // Bad requests.
  const unknown = await req(API, 'POST', '/v1/admin/webhooks/test', { endpoint: 'http://127.0.0.1:9/nope' });
  check('unknown endpoint 404', unknown.status === 404, unknown);
  const badType = await req(API, 'POST', '/v1/admin/webhooks/test', { endpoint: 42 });
  check('non-string endpoint 400', badType.status === 400, badType);
  const badField = await req(API, 'POST', '/v1/admin/webhooks/test', { url: HOOK_A });
  check('unknown field 400 (endpoint is the only field)', badField.status === 400, badField);

  // Down receiver: reported, audited, never dead-lettered, metrics unmoved.
  const metricsBefore = await req(API, 'GET', '/v1/metrics');
  stubFail = true;
  stubCalls.length = 0;
  const pingDown = await req(API, 'POST', '/v1/admin/webhooks/test', {});
  stubFail = false;
  check('down receiver: still 200 with failed 2 and per-endpoint errors/attempts',
    pingDown.status === 200 && pingDown.body.delivered === 0 && pingDown.body.failed === 2 &&
    pingDown.body.results.every((r: any) => r.ok === false && r.attempts === 2 && typeof r.error === 'string'),
    pingDown);
  const letters = await req(API, 'GET', '/v1/webhooks/dead-letters');
  check('failed ping is never dead-lettered', letters.body.pending === 0 && letters.body.deadLetters.length === 0, letters.body);
  const metricsAfter = await req(API, 'GET', '/v1/metrics');
  check('metrics webhook counts unmoved by test pings',
    JSON.stringify(metricsAfter.body.webhooks) === JSON.stringify(metricsBefore.body.webhooks),
    { before: metricsBefore.body.webhooks, after: metricsAfter.body.webhooks });

  const audit = await req(API, 'GET', '/v1/audit');
  const testEntries = (audit.body.entries as any[]).filter((e) => e.detail?.test === true);
  check('audit carries test ping outcomes with testId (3 delivered + 2 failed)',
    testEntries.length === 5 &&
    testEntries.filter((e) => e.kind === 'WEBHOOK_DELIVERY').length === 3 &&
    testEntries.filter((e) => e.kind === 'WEBHOOK_DELIVERY_FAILED').length === 2 &&
    testEntries.every((e) => e.detail.event === 'webhook.test' && typeof e.detail.testId === 'string'),
    testEntries);
  check('audit chain valid', audit.body.chainValid === true, audit.body.chainValid);

  // No webhooks configured -> 409.
  const noweb = await bootApi(NOWEB_PORT);
  children.push(noweb);
  const pingNone = await req(`http://127.0.0.1:${NOWEB_PORT}`, 'POST', '/v1/admin/webhooks/test', {});
  check('no endpoints configured 409', pingNone.status === 409, pingNone);

  // Auth-on: operator only.
  const authApi = await bootApi(AUTH_PORT, {
    RVN_OPERATOR_API_KEY: OPERATOR_KEY,
    RVN_WEBHOOK_URL: HOOK_A,
    RVN_WEBHOOK_SECRET: SECRET_A,
    RVN_WEBHOOK_RETRY_DELAY_MS: '0',
  });
  children.push(authApi);
  const keyless = await req(AUTH_API, 'POST', '/v1/admin/webhooks/test', {});
  check('auth-on keyless ping 401', keyless.status === 401, keyless);
  const issued = await req(AUTH_API, 'POST', '/v1/admin/api-keys', { agentId: 'agent-1' }, OPERATOR_KEY);
  const agentKey = issued.body.key as string;
  const agentPing = await req(AUTH_API, 'POST', '/v1/admin/webhooks/test', {}, agentKey);
  check('auth-on per-agent key ping 403 (operator only)', agentPing.status === 403, agentPing);
  stubCalls.length = 0;
  const operatorPing = await req(AUTH_API, 'POST', '/v1/admin/webhooks/test', {}, OPERATOR_KEY);
  check('auth-on operator ping 200 and delivered',
    operatorPing.status === 200 && operatorPing.body.delivered === 1 && stubCalls.length === 1, operatorPing);
} finally {
  // SIGTERM, not SIGKILL: tsx forwards it to the server child; SIGKILL
  // orphans the server and the next run talks to stale state.
  for (const c of children) c.kill('SIGTERM');
  stub.close();
}

console.log(failures === 0 ? '\nwebhook-ping-test: all checks passed' : `\nwebhook-ping-test: ${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
