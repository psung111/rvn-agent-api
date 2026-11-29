/**
 * hold-expiry-test: checks for the Hold expiry item (v0.44.0, slice 1;
 * v0.45.0, slice 2).
 *
 *  pnpm test:hold-expiry
 *
 * Unit: env config parsing, expiry detection, and the sweep worker with
 * injected fakes (a failing expiry never blocks the next hold, a failed
 * hold is retried rather than counted). Integration: boots the real API
 * as a child process with a 1s expiry sweep and a stub webhook receiver,
 * then drives a hold past its 2s decision TTL and asserts it leaves the
 * pending list as a DENY with DECISION_EXPIRED, audited as a DECISION
 * with expired: true, announced with an intent.denied webhook — while a
 * second hold on a restored 60s TTL stays pending. Slice 2 adds a stub
 * Telegram Bot API: the hold notification's message id is recorded on
 * the decision, the sweep edits that message in place with the expiry
 * notice, and GET /v1/metrics counts the expiry under
 * approvals.expired. Nothing touches the network beyond localhost.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { formatHoldExpiredMessage } from '../src/approvals/callbacks.js';
import {
  checkHoldExpiry,
  DEFAULT_HOLD_EXPIRY,
  holdExpiryConfigFromEnv,
  isHoldExpired,
  type HoldExpiryDeps,
} from '../src/approvals/hold-expiry.js';
import type { Decision, RvnIntent } from '../src/policy/types.js';

const repo = process.cwd();
const tsx = join(repo, 'node_modules', '.bin', 'tsx');

const API_PORT = 3143;
const WEBHOOK_PORT = 3144;
const TELEGRAM_STUB_PORT = 3145;
const API = `http://127.0.0.1:${API_PORT}`;

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) {
    failures++;
    if (detail !== undefined) console.log('      ', detail);
  }
}

const baseIntent: RvnIntent = {
  id: 'intent-hold-expiry-1',
  agentId: 'agent-1',
  kind: 'transfer_asset',
  assetName: 'EXPIRECOIN',
  qtyBaseUnits: '100',
  destination: 'mtest1wallet00000000000000000000',
  requestedAtMs: 1000,
};

function baseDecision(over: Partial<Decision> = {}): Decision {
  return {
    intentId: baseIntent.id,
    agentId: 'agent-1',
    kind: 'REQUIRE_APPROVAL',
    reasonCodes: ['UNKNOWN_DESTINATION'],
    decidedAtMs: 1000,
    expiresAtMs: 1000 + 3600_000,
    ...over,
  };
}

// ---- fake deps for the sweep worker ----
interface FakeCalls {
  expired: Array<{ intent: RvnIntent; decision: Decision; nowMs: number }>;
  logs: string[];
}

function fakeDeps(
  pending: Array<{ intent: RvnIntent; decision: Decision }>,
  failIds?: Set<string>,
): { deps: HoldExpiryDeps; calls: FakeCalls } {
  const calls: FakeCalls = { expired: [], logs: [] };
  const deps: HoldExpiryDeps = {
    pending,
    expire: async (intent, decision, nowMs) => {
      if (failIds?.has(intent.id)) throw new Error('store down');
      calls.expired.push({ intent, decision, nowMs });
    },
    log: (message) => calls.logs.push(message),
  };
  return { deps, calls };
}

async function unitChecks(): Promise<void> {
  // ---- config parsing ----
  check('defaults: 60s sweep', holdExpiryConfigFromEnv({}).checkIntervalMs === 60000, holdExpiryConfigFromEnv({}));
  check('DEFAULT_HOLD_EXPIRY matches', DEFAULT_HOLD_EXPIRY.checkIntervalMs === 60000);
  check('valid value parses', holdExpiryConfigFromEnv({ RVN_HOLD_EXPIRY_CHECK_MS: '2000' }).checkIntervalMs === 2000);
  check('non-numeric falls back', holdExpiryConfigFromEnv({ RVN_HOLD_EXPIRY_CHECK_MS: 'soon' }).checkIntervalMs === 60000);
  check('below-min falls back', holdExpiryConfigFromEnv({ RVN_HOLD_EXPIRY_CHECK_MS: '0' }).checkIntervalMs === 60000);
  check('above-max falls back', holdExpiryConfigFromEnv({ RVN_HOLD_EXPIRY_CHECK_MS: '99999999999' }).checkIntervalMs === 60000);
  check('fractional falls back', holdExpiryConfigFromEnv({ RVN_HOLD_EXPIRY_CHECK_MS: '1.5' }).checkIntervalMs === 60000);
  check('max value parses', holdExpiryConfigFromEnv({ RVN_HOLD_EXPIRY_CHECK_MS: String(3600 * 1000) }).checkIntervalMs === 3600 * 1000);

  // ---- expiry detection ----
  check('pending hold past its TTL is expired', isHoldExpired(baseDecision({ expiresAtMs: 2000 }), 2001));
  check('pending hold before its TTL is not expired', !isHoldExpired(baseDecision({ expiresAtMs: 2000 }), 1999));
  check('exactly at the TTL is not expired (strictly past)', !isHoldExpired(baseDecision({ expiresAtMs: 2000 }), 2000));
  check('an ALLOW decision never expires as a hold', !isHoldExpired(baseDecision({ kind: 'ALLOW', expiresAtMs: 2000 }), 99999));
  check('a DENY decision never expires as a hold', !isHoldExpired(baseDecision({ kind: 'DENY', expiresAtMs: 2000 }), 99999));

  // ---- sweep worker ----
  const due = { intent: baseIntent, decision: baseDecision({ expiresAtMs: 2000 }) };
  const young = {
    intent: { ...baseIntent, id: 'intent-hold-expiry-2' },
    decision: baseDecision({ intentId: 'intent-hold-expiry-2', expiresAtMs: 9000 }),
  };
  const allowed = {
    intent: { ...baseIntent, id: 'intent-hold-expiry-3' },
    decision: baseDecision({ intentId: 'intent-hold-expiry-3', kind: 'ALLOW', expiresAtMs: 2000 }),
  };
  {
    const { deps, calls } = fakeDeps([due, young, allowed]);
    const result = await checkHoldExpiry(deps, 5000);
    check('sweep expires only the due hold', result.expired.length === 1 && result.expired[0] === due.intent.id &&
      calls.expired.length === 1, result);
    check('sweep reports how many holds it examined', result.checked === 3, result);
  }
  {
    // A failing expiry never blocks the next hold, and the failed hold
    // is not counted — it stays pending, so the next sweep retries it.
    const failing = {
      intent: { ...baseIntent, id: 'intent-hold-expiry-4' },
      decision: baseDecision({ intentId: 'intent-hold-expiry-4', expiresAtMs: 2000 }),
    };
    const { deps, calls } = fakeDeps([failing, due], new Set(['intent-hold-expiry-4']));
    const result = await checkHoldExpiry(deps, 5000);
    check('a failed expiry does not block the next hold', result.expired.length === 1 &&
      result.expired[0] === due.intent.id && calls.expired.length === 1, result);
    check('a failed expiry is logged, not thrown', calls.logs.length === 1 &&
      calls.logs[0].includes('intent-hold-expiry-4'), calls.logs);
  }
  {
    const { deps } = fakeDeps([]);
    const result = await checkHoldExpiry(deps, 5000);
    check('empty pending list is a quiet no-op', result.checked === 0 && result.expired.length === 0, result);
  }

  // ---- expiry message format (v0.45.0) ----
  const expiredDecision = baseDecision({ kind: 'DENY', reasonCodes: ['DECISION_EXPIRED', 'UNKNOWN_DESTINATION'] });
  const expiredText = formatHoldExpiredMessage(baseIntent, expiredDecision);
  check('expiry message names the hold as expired', expiredText.includes('Hold expired'));
  check('expiry message carries the intent id', expiredText.includes('intent-hold-expiry-1'));
  check('expiry message carries the expired time', expiredText.includes('Expired at'));
  check('expiry message says nothing executed', expiredText.includes('nothing executed'));
  check('expiry message carries the reason codes', expiredText.includes('DECISION_EXPIRED'));
  check('expiry message fits Telegram cap', expiredText.length <= 4096);
  check('expiry message has no Approve/Deny prompt', !expiredText.includes('/approve'));
}

// ---- integration: booted API + stub webhook receiver + stub Telegram ----
const webhookCalls: Array<{ body: any }> = [];
let webhookStub: Server | null = null;

// Local stub for the Telegram Bot API: sendMessage answers with a
// message id (the one the server records on the decision), editMessageText
// answers true. Every call is recorded so the test can assert the sweep
// edited the hold message in place.
const telegramCalls: Array<{ method: string; body: any }> = [];
let telegramStub: Server | null = null;

async function startStubs(): Promise<void> {
  webhookStub = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      let body: unknown = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = { parseError: raw.slice(0, 100) };
      }
      webhookCalls.push({ body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => webhookStub!.listen(WEBHOOK_PORT, '127.0.0.1', resolve));
  telegramStub = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const url = req.url ?? '';
      const m = /^\/bot[^/]+\/(\w+)$/.exec(url);
      let body: unknown = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = { parseError: raw.slice(0, 100) };
      }
      telegramCalls.push({ method: m?.[1] ?? url, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          m?.[1] === 'sendMessage'
            ? { ok: true, result: { message_id: 777, chat: { id: 111 } } }
            : { ok: true, result: true },
        ),
      );
    });
  });
  await new Promise<void>((resolve) => telegramStub!.listen(TELEGRAM_STUB_PORT, '127.0.0.1', resolve));
}

let api: ChildProcess | null = null;

async function bootApi(): Promise<void> {
  api = spawn(tsx, [join(repo, 'src', 'server.ts')], {
    env: {
      ...process.env,
      PORT: String(API_PORT),
      MOCK_RVN: 'true',
      RVN_HOLD_EXPIRY_CHECK_MS: '1000',
      RVN_WEBHOOK_URL: `http://127.0.0.1:${WEBHOOK_PORT}/hook`,
      TELEGRAM_APPROVAL_BOT_TOKEN: 'test-token',
      TELEGRAM_APPROVAL_CHAT_ID: '111',
      TELEGRAM_API_BASE_URL: `http://127.0.0.1:${TELEGRAM_STUB_PORT}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  api.stdout?.on('data', () => {});
  api.stderr?.on('data', () => {});
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`${API}/v1/health`);
      if (r.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('API did not come up in time');
}

async function req(method: string, path: string, body?: unknown) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, json };
}
const get = (path: string) => req('GET', path);
const post = (path: string, body: unknown) => req('POST', path, body);
const put = (path: string, body: unknown) => req('PUT', path, body);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function deniedEvents(intentId?: string) {
  return webhookCalls.filter(
    (c) => c.body?.event === 'intent.denied' && (intentId === undefined || c.body?.intentId === intentId),
  );
}

async function waitForExpiry(intentId: string, timeoutMs = 9000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pending = await get('/v1/intents/pending');
    const stillThere = (pending.json?.pending as any[] | undefined)?.some((p) => p.intent?.id === intentId);
    if (stillThere === false) return true;
    await sleep(250);
  }
  return false;
}

// The sweep ticks every 1s, so the hold can drop out of pending()
// (which excludes expired holds) up to a tick before the sweep resolves
// it — poll for the resolution itself instead of assuming it landed.
async function waitForDeniedEvent(intentId: string, timeoutMs = 9000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (deniedEvents(intentId).length >= 1) return true;
    await sleep(250);
  }
  return deniedEvents(intentId).length >= 1;
}

async function waitForExpiryAudit(intentId: string, timeoutMs = 9000): Promise<any | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const audit = await get('/v1/audit?limit=200');
    const entry = (audit.json?.entries as any[] | undefined)?.find(
      (e) => e.kind === 'DECISION' && e.intentId === intentId && e.detail?.expired === true,
    );
    if (entry) return entry;
    await sleep(250);
  }
  return undefined;
}

// The sweep edits the hold message after it resolves the hold — poll for
// the edit instead of assuming it landed with the webhook.
async function waitForTelegramEdit(intentId: string, timeoutMs = 9000): Promise<any | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const edit = telegramCalls.find(
      (c) => c.method === 'editMessageText' && typeof c.body?.text === 'string' && c.body.text.includes(intentId),
    );
    if (edit) return edit;
    await sleep(250);
  }
  return undefined;
}

async function integrationChecks(): Promise<void> {
  await startStubs();
  try {
    await bootApi();

    const health = await get('/v1/health');
    check('health reports holdExpiry config', health.json?.holdExpiry?.checkIntervalMs === 1000, health.json?.holdExpiry);
    const freshMetrics = await get('/v1/metrics');
    check('fresh metrics: no expired holds', freshMetrics.json?.approvals?.expired === 0, freshMetrics.json?.approvals);

    // Issue the asset first so the held transfer could execute on
    // approval (the mock node refuses transfers of unknown assets).
    // Per-address asset balances (v0.42.0): the transfer executes from
    // the agent's own wallet address, so the coin is issued to it.
    const address = (await get('/v1/wallet/address/agent-1')).json?.address as string;
    const basePolicy = await get('/v1/policies/agent-1');
    const shortTtl = await put('/v1/policies/agent-1', {
      ...basePolicy.json,
      agentId: 'agent-1',
      allowedDestinations: [address],
      decisionTtlSeconds: 2,
    });
    check('2s-TTL policy applies', shortTtl.status === 200, shortTtl.json);
    const issued = await post('/v1/assets/issue', {
      agentId: 'agent-1', name: 'EXPIRECOIN', qty: '1000', toAddress: address,
    });
    check('issue EXPIRECOIN for the transfer test', issued.status === 200 &&
      issued.json?.decision?.kind === 'ALLOW', issued.json);

    // A transfer to an unknown destination holds — and its decision
    // expires 2s after it was made.
    const held = await post('/v1/assets/transfer', {
      agentId: 'agent-1', assetName: 'EXPIRECOIN', qty: '100', destination: 'munknown00000000000000000000000',
    });
    check('transfer to unknown destination holds (202)', held.status === 202 &&
      held.json?.decision?.kind === 'REQUIRE_APPROVAL', held.json);
    const holdId = held.json?.intent?.id as string;

    // The hold notification went to the stub Telegram API and the server
    // recorded where it landed on the stored decision.
    const sends = telegramCalls.filter((c) => c.method === 'sendMessage');
    check('hold notification sent to Telegram once', sends.length === 1 &&
      sends[0]?.body?.chat_id === '111' &&
      typeof sends[0]?.body?.text === 'string' &&
      sends[0].body.text.includes(holdId), sends);
    const pendingHold = await get('/v1/intents/pending');
    const pendingDecision = (pendingHold.json?.pending as any[] | undefined)?.find(
      (p) => p.intent?.id === holdId,
    )?.decision;
    check('stored decision records the Telegram hold message',
      pendingDecision?.telegramMessage?.chatId === '111' &&
      pendingDecision?.telegramMessage?.messageId === 777, pendingDecision);

    check('expired hold leaves the pending list', await waitForExpiry(holdId), holdId);
    const pending = await get('/v1/intents/pending');
    check('no other pending holds', (pending.json?.pending as any[] | undefined)?.length === 0, pending.json);

    const expiryEdit = await waitForTelegramEdit(holdId);
    check('sweep edits the hold message in place on expiry',
      expiryEdit?.body?.chat_id === '111' && expiryEdit?.body?.message_id === 777 &&
      typeof expiryEdit?.body?.text === 'string' &&
      expiryEdit.body.text.includes('Hold expired') &&
      expiryEdit.body.text.includes(holdId) &&
      expiryEdit.body.text.includes('nothing executed'), expiryEdit?.body);
    check('expiry edit drops the inline keyboard (no reply_markup)',
      expiryEdit?.body?.reply_markup === undefined, expiryEdit?.body);
    const metricsAfterExpiry = await get('/v1/metrics');
    check('metrics counts the expiry under approvals.expired',
      metricsAfterExpiry.json?.approvals?.expired === 1 &&
      metricsAfterExpiry.json?.decisions?.byReasonCode?.DECISION_EXPIRED === 1, metricsAfterExpiry.json?.approvals);

    const expiryEntry = await waitForExpiryAudit(holdId);
    check('expiry audited as DECISION with DECISION_EXPIRED + expired: true',
      expiryEntry?.detail?.kind === 'DENY' &&
      Array.isArray(expiryEntry?.detail?.reasonCodes) &&
      expiryEntry.detail.reasonCodes[0] === 'DECISION_EXPIRED', expiryEntry);
    const audit = await get('/v1/audit?limit=200');
    check('audit chain still valid', audit.json?.chainValid === true, audit.json?.chainValid);

    check('intent.denied webhook fires once for the expiry', await waitForDeniedEvent(holdId), deniedEvents(holdId).length);
    const denied = deniedEvents(holdId);
    check('exactly one denied event for the expiry', denied.length === 1, denied.length);
    check('denied event carries the expired DENY decision',
      denied[0]?.body?.decision?.kind === 'DENY' &&
      denied[0]?.body?.decision?.reasonCodes?.[0] === 'DECISION_EXPIRED', denied[0]?.body);

    const approve = await post(`/v1/intents/${holdId}/approve`, { approver: 'alice' });
    check('approving an expired hold is a 409 (no longer pending)', approve.status === 409, approve.json);

    // A second hold on a restored 60s TTL must survive the same sweeps.
    const longTtl = await put('/v1/policies/agent-1', {
      ...(await get('/v1/policies/agent-1')).json,
      agentId: 'agent-1',
      decisionTtlSeconds: 60,
    });
    check('60s-TTL policy applies', longTtl.status === 200, longTtl.json);
    const held2 = await post('/v1/assets/transfer', {
      agentId: 'agent-1', assetName: 'EXPIRECOIN', qty: '100', destination: 'munknown00000000000000000000000',
    });
    check('second transfer holds (202)', held2.status === 202 &&
      held2.json?.decision?.kind === 'REQUIRE_APPROVAL', held2.json);
    const hold2Id = held2.json?.intent?.id as string;
    await sleep(2500);
    const pending2 = await get('/v1/intents/pending');
    check('unexpired hold stays pending after more sweeps',
      (pending2.json?.pending as any[] | undefined)?.some((p) => p.intent?.id === hold2Id) === true, pending2.json);
    check('no expiry webhook for the unexpired hold',
      deniedEvents(hold2Id).length === 0, deniedEvents(hold2Id).length);
    const denied2 = await post(`/v1/intents/${hold2Id}/deny`, { approver: 'bob' });
    check('second hold denied to clean up', denied2.status === 200 && denied2.json?.denied === true, denied2.json);
    const metricsFinal = await get('/v1/metrics');
    check('an owner deny does not inflate the expiry count',
      metricsFinal.json?.approvals?.expired === 1, metricsFinal.json?.approvals);
  } finally {
    api?.kill();
    await new Promise<void>((resolve) => webhookStub!.close(() => resolve()));
    await new Promise<void>((resolve) => telegramStub!.close(() => resolve()));
  }
}

async function main(): Promise<void> {
  await unitChecks();
  await integrationChecks();
  console.log(failures === 0 ? 'hold-expiry-test: all green' : `hold-expiry-test: ${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('FAIL: unexpected error', e);
  process.exit(1);
});
