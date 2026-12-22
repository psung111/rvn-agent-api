/**
 * webhook-agent-filter-test: checks for per-agent webhook filtering
 * (v0.67.0).
 *
 *  pnpm test:webhook-agent-filter
 *
 * Unit: `agents` parsing in RVN_WEBHOOKS_JSON (exact ids, `*`, trim /
 * dedup, malformed lists skip the entry rather than widening it),
 * endpointMatchesAgent, dispatcher dispatch honoring the filter
 * (deliver + deliverDetailed), replay routing across duplicate URLs
 * (the entry whose filter admits the payload's agent signs it), the
 * filtered replay refusal (nothing sent), the unconfigured-endpoint
 * unsigned replay staying intact, test ping ignoring the filter, and
 * the auto-replay sweep skipping filtered letters without consuming
 * the batch limit or marking the endpoint down. Integration: boots
 * the real API (MOCK_RVN=true) with alice-only / bob-only / `*` /
 * legacy endpoints against a stub receiver and asserts each agent's
 * events reach only its endpoints; a second API with duplicate-URL
 * entries (alice secret A, bob secret B) proves dead-letter replay
 * signs with the matching entry's secret. The filtered-replay 409
 * needs a config change across a restart with a persistent store, so
 * it is covered at the dispatcher/sweep unit level here.
 * Nothing touches the network beyond localhost.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import {
  buildWebhookPayload,
  endpointMatchesAgent,
  signPayload,
  webhookConfigsFromEnv,
  WebhookDispatcher,
  type WebhookSender,
} from '../src/webhooks/dispatcher.js';
import {
  checkDeadLetterAutoReplay,
  type DeadLetterAutoReplayConfig,
} from '../src/webhooks/auto-replay.js';
import type { WebhookDeadLetter } from '../src/webhooks/dead-letter.js';
import type { RvnIntent } from '../src/policy/types.js';

const repo = process.cwd();
const tsx = join(repo, 'node_modules', '.bin', 'tsx');

const API_PORT = 3180;
const API = `http://127.0.0.1:${API_PORT}`;
const STUB_PORT = 3181;
const DUP_PORT = 3182;
const DUP_API = `http://127.0.0.1:${DUP_PORT}`;
const SECRET_A = 'filter-secret-a';
const SECRET_B = 'filter-secret-b';

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) {
    failures++;
    if (detail !== undefined) console.log('      ', detail);
  }
}

const intentFor = (agentId: string): RvnIntent => ({
  id: `intent-${agentId}`,
  agentId,
  kind: 'issue_asset',
  assetName: 'FILTERCOIN',
  qtyBaseUnits: '1000',
  destination: 'mtest1wallet00000000000000000000',
  requestedAtMs: Date.now(),
});

// ---- units: config parsing ----
const parsed = webhookConfigsFromEnv({
  RVN_WEBHOOKS_JSON: JSON.stringify([
    { url: 'http://127.0.0.1:1/alice', agents: ['alice'] },
    { url: 'http://127.0.0.1:1/star', agents: ['*'] },
    { url: 'http://127.0.0.1:1/messy', agents: [' bob ', 'bob', '', 42, null] },
    { url: 'http://127.0.0.1:1/plain' },
    { url: 'http://127.0.0.1:1/empty', agents: [] },
    { url: 'http://127.0.0.1:1/blank', agents: ['  '] },
    { url: 'http://127.0.0.1:1/notarray', agents: 'alice' },
    { url: 'http://127.0.0.1:1/both', events: ['intent.executed'], agents: ['alice', 'bob'] },
  ]),
} as NodeJS.ProcessEnv);
check('agents parse: exact / star / messy kept, empty/blank/non-array entries skipped',
  parsed.length === 5 &&
  JSON.stringify(parsed[0].agents) === '["alice"]' &&
  JSON.stringify(parsed[1].agents) === '["*"]' &&
  JSON.stringify(parsed[2].agents) === '["bob"]' &&
  parsed[3].agents === undefined &&
  JSON.stringify(parsed[4].agents) === '["alice","bob"]' &&
  JSON.stringify(parsed[4].events) === '["intent.executed"]',
  parsed);
check('endpointMatchesAgent: unfiltered and * admit everyone, exact list gates',
  endpointMatchesAgent({ url: 'http://x' }, 'anyone') &&
  endpointMatchesAgent({ url: 'http://x', agents: ['*'] }, 'anyone') &&
  endpointMatchesAgent({ url: 'http://x', agents: ['*', 'alice'] }, 'bob') &&
  endpointMatchesAgent({ url: 'http://x', agents: ['alice'] }, 'alice') &&
  !endpointMatchesAgent({ url: 'http://x', agents: ['alice'] }, 'bob'));

// ---- units: dispatch honors the filter ----
interface Sent { url: string; body: string; headers: Record<string, string> }
function recordingSender(ok: boolean, sent: Sent[]): WebhookSender {
  return async (url, body, headers) => {
    sent.push({ url, body, headers });
    return { ok, status: ok ? 200 : 500 };
  };
}
const noSleep = async () => {};
const dispatcher = (sent: Sent[], ok = true) =>
  new WebhookDispatcher(
    [
      { url: 'http://stub/alice', agents: ['alice'] },
      { url: 'http://stub/bob', agents: ['bob'] },
      { url: 'http://stub/all', agents: ['*'] },
      { url: 'http://stub/plain' },
      { url: 'http://stub/alice-executed', agents: ['alice'], events: ['intent.executed'] },
    ],
    recordingSender(ok, sent),
    { sleep: noSleep },
  );

{
  const sent: Sent[] = [];
  const d = dispatcher(sent);
  check('agentFilteredEndpointCount counts filtered entries', d.agentFilteredEndpointCount === 4);
  const attempted = await d.deliver('intent.decided', intentFor('alice'));
  check('deliver: alice event reaches alice + * + unfiltered only',
    attempted === 3 &&
    sent.map((s) => s.url).join(',') === 'http://stub/alice,http://stub/all,http://stub/plain',
    sent.map((s) => s.url));
  sent.length = 0;
  const detailed = await d.deliverDetailed('intent.executed', intentFor('alice'));
  check('deliverDetailed: event + agent filters compose',
    detailed.delivered.join(',') ===
      'http://stub/alice,http://stub/all,http://stub/plain,http://stub/alice-executed',
    detailed);
  sent.length = 0;
  const bob = await d.deliverDetailed('intent.decided', intentFor('bob'));
  check('deliverDetailed: bob event reaches bob + * + unfiltered only',
    bob.delivered.join(',') === 'http://stub/bob,http://stub/all,http://stub/plain', bob);
  const carol = await d.deliverDetailed('intent.decided', intentFor('carol'));
  check('deliverDetailed: unlisted agent reaches * + unfiltered only',
    carol.delivered.join(',') === 'http://stub/all,http://stub/plain', carol);
  check('endpointsFor without agentId keeps event-only behavior',
    d.endpointsFor('intent.decided').length === 4 &&
    d.endpointsFor('intent.decided', 'alice').length === 3);
}

// ---- units: replay routing + filtered refusal ----
{
  const sent: Sent[] = [];
  const d = new WebhookDispatcher(
    [
      { url: 'http://stub/dup', secret: SECRET_A, agents: ['alice'] },
      { url: 'http://stub/dup', secret: SECRET_B, agents: ['bob'] },
    ],
    recordingSender(true, sent),
    { sleep: noSleep },
  );
  const alicePayload = buildWebhookPayload('intent.decided', intentFor('alice'));
  const bobPayload = buildWebhookPayload('intent.decided', intentFor('bob'));
  const carolPayload = buildWebhookPayload('intent.decided', intentFor('carol'));

  const aliceReplay = await d.replay('http://stub/dup', alicePayload);
  check('replay routes to the alice entry and signs with her secret',
    aliceReplay.ok && sent.length === 1 &&
    sent[0].headers['x-rvn-signature'] === signPayload(SECRET_A, JSON.stringify(alicePayload)),
    sent);
  sent.length = 0;
  const bobReplay = await d.replay('http://stub/dup', bobPayload);
  check('replay routes to the bob entry and signs with his secret',
    bobReplay.ok && sent.length === 1 &&
    sent[0].headers['x-rvn-signature'] === signPayload(SECRET_B, JSON.stringify(bobPayload)),
    sent);
  sent.length = 0;
  const carolReplay = await d.replay('http://stub/dup', carolPayload);
  check('replay refused as filtered when every entry excludes the agent (nothing sent)',
    !carolReplay.ok && carolReplay.filtered === true && carolReplay.attempts === 0 &&
    (carolReplay.error ?? '').includes('carol') && sent.length === 0,
    carolReplay);
  const goneReplay = await d.replay('http://stub/gone', carolPayload);
  check('replay to an unconfigured endpoint still sends unsigned (explicit recovery)',
    goneReplay.ok && sent.length === 1 && sent[0].headers['x-rvn-signature'] === undefined,
    sent);

  sent.length = 0;
  const ping = await d.testPing();
  check('test ping ignores the agent filter (both duplicate entries pinged)',
    ping !== null && ping.results.length === 2 && sent.length === 2, ping);
}

// ---- units: auto-replay sweep skips filtered letters ----
{
  const config: DeadLetterAutoReplayConfig = {
    enabled: true, intervalMs: 1000, cooldownMs: 0, maxAgeMs: 604800000, batchLimit: 1,
  };
  const letter = (id: string, agentId: string, createdAtMs: number): WebhookDeadLetter => ({
    id,
    event: 'intent.decided',
    endpoint: 'http://stub/dup',
    payload: buildWebhookPayload('intent.decided', intentFor(agentId)),
    attempts: 2,
    lastError: 'endpoint answered HTTP 500',
    createdAtMs,
    updatedAtMs: createdAtMs,
    replayCount: 0,
  });
  const now = Date.now();
  const sweep = await checkDeadLetterAutoReplay(config, {
    pending: [letter('l-carol', 'carol', now - 3000), letter('l-alice', 'alice', now - 2000)],
    replay: async (l) =>
      l.payload.agentId === 'carol' ? { ok: false, filtered: true } : { ok: true },
  }, now);
  check('sweep: filtered letter skipped without consuming batch limit or marking endpoint down',
    sweep.skippedFiltered === 1 && sweep.attempted === 1 && sweep.delivered === 1 &&
    sweep.failed === 0 && sweep.skippedEndpointDown === 0 && sweep.skippedBatchLimit === 0,
    sweep);
}

// ---- integration ----
interface StubCall { path: string; headers: Record<string, string | string[] | undefined>; raw: string; body: any }
const stubCalls: StubCall[] = [];
let stubFail = false;
const stub: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: string) => (raw += c));
    req.on('end', () => {
      let body: unknown = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = { parseError: raw.slice(0, 100) }; }
      stubCalls.push({ path: req.url ?? '', headers: req.headers, raw, body });
      res.writeHead(stubFail ? 500 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(stubFail ? { error: 'receiver down' } : { ok: true }));
    });
});
await new Promise<void>((resolve) => stub.listen(STUB_PORT, '127.0.0.1', resolve));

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

async function req(base: string, method: string, path: string, body?: unknown) {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  let parsed: any = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { raw: text }; }
  return { status: r.status, body: parsed };
}

async function allowlist(base: string, agentId: string): Promise<string> {
  const address = (await req(base, 'GET', `/v1/wallet/address/${agentId}`)).body.address as string;
  const policy = (await req(base, 'GET', `/v1/policies/${agentId}`)).body;
  const put = await req(base, 'PUT', `/v1/policies/${agentId}`, {
    ...policy, agentId, allowedDestinations: [address],
  });
  if (put.status !== 200) throw new Error(`policy PUT for ${agentId} failed: ${put.status}`);
  return address;
}

const children: ChildProcess[] = [];
try {
  const api = await bootApi(API_PORT, {
    RVN_WEBHOOK_URL: `http://127.0.0.1:${STUB_PORT}/legacy`,
    RVN_WEBHOOKS_JSON: JSON.stringify([
      { url: `http://127.0.0.1:${STUB_PORT}/alice`, agents: ['alice'] },
      { url: `http://127.0.0.1:${STUB_PORT}/bob`, agents: ['bob'] },
      { url: `http://127.0.0.1:${STUB_PORT}/all`, agents: ['*'] },
    ]),
    RVN_WEBHOOK_RETRY_DELAY_MS: '0',
  });
  children.push(api);

  const health = await req(API, 'GET', '/v1/health');
  check('health reports endpoints + agentFilteredEndpoints',
    health.body.webhooks?.endpoints === 4 && health.body.webhooks?.agentFilteredEndpoints === 3,
    health.body.webhooks);

  const aliceAddr = await allowlist(API, 'alice');
  const bobAddr = await allowlist(API, 'bob');

  stubCalls.length = 0;
  const aliceIssue = await req(API, 'POST', '/v1/assets/issue', {
    agentId: 'alice', name: 'ALICECOIN', qty: '1000', toAddress: aliceAddr,
  });
  check('alice issue ALLOWs', aliceIssue.status === 200 && aliceIssue.body.decision?.kind === 'ALLOW', aliceIssue);
  const alicePaths = stubCalls.map((c) => c.path).sort();
  check('alice events reach /alice + /all + /legacy, never /bob',
    JSON.stringify(alicePaths) ===
      JSON.stringify(['/alice', '/alice', '/all', '/all', '/legacy', '/legacy']) &&
    stubCalls.every((c) => c.body.agentId === 'alice'),
    alicePaths);

  stubCalls.length = 0;
  const bobIssue = await req(API, 'POST', '/v1/assets/issue', {
    agentId: 'bob', name: 'BOBCOIN', qty: '1000', toAddress: bobAddr,
  });
  check('bob issue ALLOWs', bobIssue.status === 200 && bobIssue.body.decision?.kind === 'ALLOW', bobIssue);
  const bobPaths = stubCalls.map((c) => c.path).sort();
  check('bob events reach /bob + /all + /legacy, never /alice',
    JSON.stringify(bobPaths) ===
      JSON.stringify(['/all', '/all', '/bob', '/bob', '/legacy', '/legacy']) &&
    stubCalls.every((c) => c.body.agentId === 'bob'),
    bobPaths);

  // Duplicate-URL replay routing: same URL, alice entry secret A, bob entry B.
  const dupApi = await bootApi(DUP_PORT, {
    RVN_WEBHOOKS_JSON: JSON.stringify([
      { url: `http://127.0.0.1:${STUB_PORT}/dup`, secret: SECRET_A, agents: ['alice'] },
      { url: `http://127.0.0.1:${STUB_PORT}/dup`, secret: SECRET_B, agents: ['bob'] },
    ]),
    RVN_WEBHOOK_RETRY_DELAY_MS: '0',
  });
  children.push(dupApi);
  const dupAliceAddr = await allowlist(DUP_API, 'alice');
  const dupBobAddr = await allowlist(DUP_API, 'bob');

  stubFail = true;
  const dupAlice = await req(DUP_API, 'POST', '/v1/assets/issue', {
    agentId: 'alice', name: 'DUPALICE', qty: '1000', toAddress: dupAliceAddr,
  });
  const dupBob = await req(DUP_API, 'POST', '/v1/assets/issue', {
    agentId: 'bob', name: 'DUPBOB', qty: '1000', toAddress: dupBobAddr,
  });
  stubFail = false;
  check('issues ALLOW while receiver down (dead letters persist)',
    dupAlice.status === 200 && dupBob.status === 200, { dupAlice, dupBob });
  const letters = (await req(DUP_API, 'GET', '/v1/webhooks/dead-letters')).body;
  check('four dead letters pending (decided+executed per agent)',
    letters.pending === 4 && letters.deadLetters.length === 4, letters.pending);

  const sig = (secret: string, raw: string) =>
    `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
  for (const [agentId, secret] of [['alice', SECRET_A], ['bob', SECRET_B]] as const) {
    const letter = letters.deadLetters.find((l: any) => l.payload.agentId === agentId);
    stubCalls.length = 0;
    const replay = await req(DUP_API, 'POST', `/v1/webhooks/dead-letters/${letter.id}/replay`, {});
    check(`${agentId} replay lands signed with the ${agentId} entry secret`,
      replay.status === 200 && replay.body.delivered === true &&
      stubCalls.length === 1 && stubCalls[0].path === '/dup' &&
      stubCalls[0].headers['x-rvn-replay'] === '1' &&
      stubCalls[0].headers['x-rvn-signature'] === sig(secret, stubCalls[0].raw),
      { replay: replay.body, calls: stubCalls.map((c) => c.headers['x-rvn-signature']) });
  }

  const audit = await req(DUP_API, 'GET', '/v1/audit');
  check('audit chain valid', audit.body.chainValid === true, audit.body);
} finally {
  // SIGTERM, not SIGKILL: tsx forwards it to the server child.
  for (const c of children) c.kill('SIGTERM');
  stub.close();
}

console.log(failures === 0 ? 'webhook-agent-filter: all green' : `webhook-agent-filter: ${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
