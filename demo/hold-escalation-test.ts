/**
 * hold-escalation-test: checks for approval escalation to a fallback
 * approver (v0.69.0).
 *
 *  pnpm test:hold-escalation
 *
 * Unit: env config parsing (opt-in: unset/malformed disables, never a
 * guessed default), due/once-per-hold logic, quorum progress in the
 * payload, the escalation message, fallback chat routing (per-agent
 * override, same-as-primary sends nothing), and the sweep worker with
 * injected fakes (disabled marks nothing, channel failures, mark
 * failure retries, no double-escalation). Integration: boots the real
 * API three times against local stubs — (1) fallback Telegram chat +
 * webhook: a hold past the escalation delay escalates exactly once to
 * the fallback chat (not the primary), the intent.hold_escalated
 * webhook fires, HOLD_ESCALATED is audited, both aging and escalation
 * flags persist on the pending decision, and approving clears it;
 * (2) webhook-only (no fallback chat): escalation still fires with
 * notified=false; (3) delay set but no channel: health reports
 * disabled and nothing escalates or is marked. Nothing touches the
 * network beyond localhost.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import {
  checkHoldEscalation,
  escalationConfigFromEnv,
  holdEscalationInfoOf,
  isHoldEscalationDue,
  type HoldEscalationDeps,
} from '../src/approvals/escalation.js';
import {
  fallbackChatIdFor,
  formatHoldEscalationMessage,
  hasFallbackChat,
  NoopNotifier,
  telegramConfigFromEnv,
  TelegramApprovalNotifier,
  type TelegramConfig,
} from '../src/approvals/notifier.js';
import { buildWebhookPayload, webhookConfigsFromEnv } from '../src/webhooks/dispatcher.js';
import type { Decision, RvnIntent } from '../src/policy/types.js';

const repo = process.cwd();
const tsx = join(repo, 'node_modules', '.bin', 'tsx');

const API_PORT = 3183;
const WEBHOOK_ONLY_PORT = 3186;
const NO_CHANNEL_PORT = 3187;
const WEBHOOK_PORT = 3184;
const TG_PORT = 3185;

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) {
    failures++;
    if (detail !== undefined) console.log('      ', detail);
  }
}

const baseIntent: RvnIntent = {
  id: 'intent-escalation-1',
  agentId: 'agent-1',
  kind: 'transfer_asset',
  assetName: 'HOLDCOIN',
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
  notified: Array<{ intent: RvnIntent; decision: Decision; ageMs: number }>;
  webhooks: Array<{ event: string; intent: RvnIntent; extra: any }>;
  audits: Array<{ kind: string; intentId: string; agentId: string; detail: Record<string, unknown> }>;
  marked: Array<{ intentId: string; decision: Decision }>;
  logs: string[];
}

function fakeDeps(
  pending: Array<{ intent: RvnIntent; decision: Decision }>,
  opts?: { notifyResult?: boolean; fail?: { notify?: boolean; webhook?: boolean; mark?: boolean; audit?: boolean } },
): { deps: HoldEscalationDeps; calls: FakeCalls } {
  const calls: FakeCalls = { notified: [], webhooks: [], audits: [], marked: [], logs: [] };
  const deps: HoldEscalationDeps = {
    pending,
    notifyEscalation: async (intent, decision, ageMs) => {
      if (opts?.fail?.notify) throw new Error('telegram down');
      calls.notified.push({ intent, decision, ageMs });
      return opts?.notifyResult ?? true;
    },
    deliverWebhook: async (event, intent, extra) => {
      if (opts?.fail?.webhook) throw new Error('receiver down');
      calls.webhooks.push({ event, intent, extra });
    },
    audit: async (kind, intentId, agentId, detail) => {
      if (opts?.fail?.audit) throw new Error('audit down');
      calls.audits.push({ kind, intentId, agentId, detail });
      return { seq: 1 } as never;
    },
    markEscalated: async (intentId, decision) => {
      if (opts?.fail?.mark) throw new Error('store down');
      calls.marked.push({ intentId, decision });
    },
    log: (message) => calls.logs.push(message),
  };
  return { deps, calls };
}

async function unitChecks(): Promise<void> {
  // ---- config parsing: opt-in, malformed disables ----
  check('unset delay disables escalation', (() => {
    const c = escalationConfigFromEnv({});
    return c.enabled === false && c.escalateAfterMs === null;
  })(), escalationConfigFromEnv({}));
  check('valid delay enables', (() => {
    const c = escalationConfigFromEnv({ RVN_HOLD_ESCALATE_AFTER_MS: '7200000' });
    return c.enabled === true && c.escalateAfterMs === 7200000;
  })());
  for (const bad of ['soon', '0', '999', '1.5', '-5000', '99999999999', '']) {
    check(`malformed delay '${bad}' disables (no guessed default)`,
      escalationConfigFromEnv({ RVN_HOLD_ESCALATE_AFTER_MS: bad }).enabled === false);
  }
  check('boundary delays parse (1000 and 7d)',
    escalationConfigFromEnv({ RVN_HOLD_ESCALATE_AFTER_MS: '1000' }).escalateAfterMs === 1000 &&
    escalationConfigFromEnv({ RVN_HOLD_ESCALATE_AFTER_MS: String(7 * 24 * 3600 * 1000) }).enabled === true);

  // ---- due logic ----
  check('not due before the delay', !isHoldEscalationDue(baseDecision(), 3600000, 1000 + 3599999));
  check('due at the delay boundary', isHoldEscalationDue(baseDecision(), 3600000, 1000 + 3600000));
  check('already escalated never due again',
    !isHoldEscalationDue(baseDecision({ holdEscalatedAtMs: 5000 }), 3600000, 1000 + 7200000));
  check('resolved decision never due',
    !isHoldEscalationDue(baseDecision({ kind: 'ALLOW' }), 3600000, 1000 + 7200000));
  check('aging alert does not block escalation',
    isHoldEscalationDue(baseDecision({ holdAlertedAtMs: 2000 }), 3600000, 1000 + 3600000));

  // ---- payload info ----
  check('holdEscalationInfoOf carries age + delay + quorum', (() => {
    const info = holdEscalationInfoOf(
      baseDecision({ quorumRequired: 2, approvals: ['alice'], quorumApprovers: ['alice', 'bob', 'carol'] }),
      7200000, 3600000);
    return info.ageMs === 7200000 && info.escalateAfterMs === 3600000 &&
      info.quorum?.approvalsReceived === 1 && info.quorum?.approvalsRequired === 2 &&
      info.quorum?.approversTotal === 3;
  })());
  check('holdEscalationInfoOf without quorum has no quorum key',
    holdEscalationInfoOf(baseDecision(), 5000, 4000).quorum === undefined);
  const payload = buildWebhookPayload('intent.hold_escalated', baseIntent, {
    decision: baseDecision(),
    escalation: { ageMs: 7200000, escalateAfterMs: 3600000 },
  });
  check('hold_escalated payload carries escalation info', payload.event === 'intent.hold_escalated' &&
    payload.escalation?.ageMs === 7200000 && payload.escalation?.escalateAfterMs === 3600000 &&
    payload.decision?.kind === 'REQUIRE_APPROVAL', payload);
  check('webhook subscription accepts intent.hold_escalated', (() => {
    const configs = webhookConfigsFromEnv({
      RVN_WEBHOOKS_JSON: JSON.stringify([{ url: 'https://example.com/hook', events: ['intent.hold_escalated'] }]),
    });
    return configs.length === 1 && configs[0].events?.[0] === 'intent.hold_escalated';
  })());

  // ---- fallback routing ----
  const tgConfig: TelegramConfig = {
    botToken: 'fake',
    defaultChatId: '111',
    chatIdsByAgent: { 'agent-1': '999' },
    fallbackChatId: '222',
    fallbackChatIdsByAgent: { 'agent-2': '333' },
  };
  check('fallback: per-agent override wins', fallbackChatIdFor(tgConfig, 'agent-2') === '333');
  check('fallback: default fallback otherwise', fallbackChatIdFor(tgConfig, 'agent-1') === '222');
  check('fallback: none configured is undefined',
    fallbackChatIdFor({ ...tgConfig, fallbackChatId: undefined, fallbackChatIdsByAgent: {} }, 'agent-1') === undefined);
  check('hasFallbackChat: default or per-agent, null-safe',
    hasFallbackChat(tgConfig) === true &&
    hasFallbackChat({ ...tgConfig, fallbackChatId: undefined }) === true &&
    hasFallbackChat({ ...tgConfig, fallbackChatId: undefined, fallbackChatIdsByAgent: {} }) === false &&
    hasFallbackChat(null) === false);
  const fromEnv = telegramConfigFromEnv({
    TELEGRAM_APPROVAL_BOT_TOKEN: 'fake',
    TELEGRAM_APPROVAL_CHAT_ID: '111',
    TELEGRAM_APPROVAL_FALLBACK_CHAT_ID: '222',
    TELEGRAM_APPROVAL_FALLBACK_CHAT_IDS_JSON: '{"agent-2":"333","bad":42}',
  });
  check('env fallback config parses (non-string routes dropped)',
    fromEnv?.fallbackChatId === '222' && fromEnv?.fallbackChatIdsByAgent['agent-2'] === '333' &&
    fromEnv?.fallbackChatIdsByAgent['bad'] === undefined, fromEnv);
  check('env without fallback leaves it unset', (() => {
    const c = telegramConfigFromEnv({ TELEGRAM_APPROVAL_BOT_TOKEN: 'fake', TELEGRAM_APPROVAL_CHAT_ID: '111' });
    return c !== null && c.fallbackChatId === undefined && hasFallbackChat(c) === false;
  })());

  // ---- escalation message ----
  const msg = formatHoldEscalationMessage(baseIntent,
    baseDecision({ quorumRequired: 2, approvals: ['alice'] }), 2 * 3600000);
  check('escalation message names escalation, age, hold, quorum, expiry',
    msg.includes('Escalated') && msg.includes('2h') && msg.includes(baseIntent.id) &&
    msg.includes('approvals: 1/2') && msg.includes('fallback approver') && msg.includes('expires:'), msg);
  check('escalation message carries no token or chat id',
    !msg.includes('fake') && !msg.includes('222'));

  // ---- notifier send behavior (injected sender) ----
  const sent: Array<{ url: string; body: any }> = [];
  const okSender = async (url: string, body: unknown) => {
    sent.push({ url, body });
    return { ok: true, status: 200, body: { ok: true, result: { message_id: 7 } } };
  };
  const notifier = new TelegramApprovalNotifier(tgConfig, okSender, {});
  check('notifyEscalation sends to the fallback chat and returns true',
    (await notifier.notifyEscalation(baseIntent, baseDecision(), 7200000)) === true &&
    sent.length === 1 && sent[0].body.chat_id === '222' &&
    (sent[0].body.text as string).includes('Escalated') &&
    Array.isArray(sent[0].body.reply_markup?.inline_keyboard?.[0]), sent);
  const agent2Intent = { ...baseIntent, id: 'intent-escalation-2', agentId: 'agent-2' };
  check('notifyEscalation honors the per-agent fallback',
    (await notifier.notifyEscalation(agent2Intent, baseDecision({ agentId: 'agent-2' }), 7200000)) === true &&
    sent[sent.length - 1].body.chat_id === '333', sent);
  const sameChat = new TelegramApprovalNotifier(
    { ...tgConfig, fallbackChatId: '999', fallbackChatIdsByAgent: {} }, okSender, {});
  const beforeSame = sent.length;
  check('fallback == primary chat sends nothing and returns false',
    (await sameChat.notifyEscalation(baseIntent, baseDecision(), 7200000)) === false &&
    sent.length === beforeSame);
  const noFallback = new TelegramApprovalNotifier(
    { ...tgConfig, fallbackChatId: undefined, fallbackChatIdsByAgent: {} }, okSender, {});
  check('no fallback configured returns false, sends nothing',
    (await noFallback.notifyEscalation(baseIntent, baseDecision(), 7200000)) === false &&
    sent.length === beforeSame);
  check('noop notifier never escalates',
    (await new NoopNotifier().notifyEscalation(baseIntent, baseDecision(), 7200000)) === false);

  // ---- sweep worker ----
  const config = { enabled: true, escalateAfterMs: 3600000 };
  const now = 1000 + 3600000;
  {
    const { deps, calls } = fakeDeps([{ intent: baseIntent, decision: baseDecision() }]);
    const r = await checkHoldEscalation(config, deps, now - 1);
    check('young hold: nothing escalates', r.escalated.length === 0 && calls.notified.length === 0, r);
  }
  {
    const { deps, calls } = fakeDeps([{ intent: baseIntent, decision: baseDecision() }]);
    const r = await checkHoldEscalation(config, deps, now);
    check('due hold escalates once', r.checked === 1 && r.escalated[0] === baseIntent.id, r);
    check('due hold: fallback notified with age',
      calls.notified.length === 1 && calls.notified[0].ageMs === 3600000, calls.notified);
    check('due hold: webhook intent.hold_escalated with info',
      calls.webhooks.length === 1 && calls.webhooks[0].event === 'intent.hold_escalated' &&
      calls.webhooks[0].extra.escalation?.escalateAfterMs === 3600000, calls.webhooks);
    check('due hold: marked with holdEscalatedAtMs',
      calls.marked.length === 1 && calls.marked[0].decision.holdEscalatedAtMs === now, calls.marked);
    check('due hold: audited HOLD_ESCALATED with notified=true',
      calls.audits.length === 1 && calls.audits[0].kind === 'HOLD_ESCALATED' &&
      calls.audits[0].detail.ageMs === 3600000 && calls.audits[0].detail.notified === true, calls.audits);
    // Second sweep over the marked decision: no repeat.
    const marked = calls.marked[0].decision;
    const second = fakeDeps([{ intent: baseIntent, decision: marked }]);
    const r2 = await checkHoldEscalation(config, second.deps, now + 3600000);
    check('marked hold never re-escalates',
      r2.escalated.length === 0 && second.calls.notified.length === 0, r2);
  }
  {
    const { deps, calls } = fakeDeps([{ intent: baseIntent, decision: baseDecision() }]);
    const r = await checkHoldEscalation({ enabled: false, escalateAfterMs: 3600000 }, deps, now);
    check('disabled config escalates and marks nothing',
      r.escalated.length === 0 && calls.notified.length === 0 && calls.marked.length === 0, r);
    const r2 = await checkHoldEscalation({ enabled: true, escalateAfterMs: null }, deps, now);
    check('null delay escalates nothing', r2.escalated.length === 0 && calls.marked.length === 0, r2);
  }
  {
    // Webhook-only: notify reports false, escalation still lands.
    const { deps, calls } = fakeDeps([{ intent: baseIntent, decision: baseDecision() }], { notifyResult: false });
    const r = await checkHoldEscalation(config, deps, now);
    check('notified=false still escalates, audited as such',
      r.escalated.length === 1 && calls.audits[0]?.detail.notified === false &&
      calls.webhooks.length === 1, calls.audits);
  }
  {
    const { deps, calls } = fakeDeps([{ intent: baseIntent, decision: baseDecision() }], { fail: { notify: true } });
    const r = await checkHoldEscalation(config, deps, now);
    check('notify failure does not block webhook/mark/audit',
      r.escalated.length === 1 && calls.webhooks.length === 1 && calls.marked.length === 1 &&
      calls.audits[0]?.detail.notified === false && calls.logs.length === 1, calls.logs);
  }
  {
    const { deps, calls } = fakeDeps([{ intent: baseIntent, decision: baseDecision() }], { fail: { webhook: true } });
    const r = await checkHoldEscalation(config, deps, now);
    check('webhook failure does not block notify/mark/audit',
      r.escalated.length === 1 && calls.notified.length === 1 && calls.marked.length === 1, calls.logs);
  }
  {
    const { deps, calls } = fakeDeps([{ intent: baseIntent, decision: baseDecision() }], { fail: { mark: true } });
    const r = await checkHoldEscalation(config, deps, now);
    check('mark failure: not counted, not audited (next sweep retries)',
      r.escalated.length === 0 && calls.audits.length === 0 && calls.logs.length === 1, r);
  }
  {
    const { deps, calls } = fakeDeps(
      [{ intent: baseIntent, decision: baseDecision({ quorumRequired: 2, approvals: ['alice'] }) }]);
    await checkHoldEscalation(config, deps, now);
    check('quorum progress rides the audit detail',
      calls.audits[0]?.detail.approvalsReceived === 1 && calls.audits[0]?.detail.approvalsRequired === 2,
      calls.audits);
  }
}

// ---- integration: stubs + booted APIs ----
interface StubCall {
  path: string;
  body: any;
}
const webhookCalls: StubCall[] = [];
const tgCalls: Array<{ method: string; body: any }> = [];
let webhookStub: Server;
let tgStub: Server;

async function startStubs(): Promise<void> {
  webhookStub = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: string) => (raw += c));
    req.on('end', () => {
      let body: unknown = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = { parseError: raw.slice(0, 100) };
      }
      webhookCalls.push({ path: req.url ?? '', body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => webhookStub.listen(WEBHOOK_PORT, '127.0.0.1', resolve));

  tgStub = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: string) => (raw += c));
    req.on('end', () => {
      const url = req.url ?? '';
      const m = /^\/bot[^/]+\/(\w+)$/.exec(url);
      let body: unknown = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = { parseError: raw.slice(0, 100) };
      }
      tgCalls.push({ method: m?.[1] ?? url, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { message_id: tgCalls.length } }));
    });
  });
  await new Promise<void>((resolve) => tgStub.listen(TG_PORT, '127.0.0.1', resolve));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function bootApi(port: number, extraEnv: Record<string, string>): Promise<ChildProcess> {
  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  for (const k of Object.keys(env)) {
    if (k.startsWith('TELEGRAM_') || k.startsWith('RVN_WEBHOOK') || k.startsWith('RVN_HOLD_')) delete env[k];
  }
  const api = spawn(tsx, [join(repo, 'src', 'server.ts')], {
    env: {
      ...env,
      PORT: String(port),
      MOCK_RVN: 'true',
      RVN_HOLD_ALERT_AFTER_MS: '1500',
      RVN_HOLD_ALERT_CHECK_MS: '1000',
      RVN_HOLD_ESCALATE_AFTER_MS: '3000',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  api.stdout?.on('data', () => {});
  api.stderr?.on('data', () => {});
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/v1/health`);
      if (r.ok) return api;
    } catch {
      // not up yet
    }
    await sleep(250);
  }
  api.kill('SIGTERM');
  throw new Error(`API on ${port} did not come up in time`);
}

async function stopApi(api: ChildProcess | null): Promise<void> {
  if (!api) return;
  api.kill('SIGTERM');
  await Promise.race([
    new Promise<void>((resolve) => api.once('exit', () => resolve())),
    sleep(5000).then(() => {
      api.kill('SIGKILL');
    }),
  ]);
}

function client(port: number) {
  const base = `http://127.0.0.1:${port}`;
  const req = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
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
  };
  return {
    get: (path: string) => req('GET', path),
    post: (path: string, body: unknown) => req('POST', path, body),
    put: (path: string, body: unknown) => req('PUT', path, body),
  };
}

/** Issue HOLDCOIN to the agent wallet, then hold a transfer to an unknown destination. */
async function seedHold(api: ReturnType<typeof client>): Promise<string> {
  const address = (await api.get('/v1/wallet/address/agent-1')).json?.address as string;
  const basePolicy = await api.get('/v1/policies/agent-1');
  await api.put('/v1/policies/agent-1', { ...basePolicy.json, agentId: 'agent-1', allowedDestinations: [address] });
  const issued = await api.post('/v1/assets/issue', {
    agentId: 'agent-1', name: 'HOLDCOIN', qty: '1000', toAddress: address,
  });
  check('seed: issue HOLDCOIN ALLOWs', issued.status === 200 && issued.json?.decision?.kind === 'ALLOW', issued.json);
  const held = await api.post('/v1/assets/transfer', {
    agentId: 'agent-1', assetName: 'HOLDCOIN', qty: '100', destination: 'munknown00000000000000000000000',
  });
  check('seed: transfer to unknown destination holds (202)',
    held.status === 202 && held.json?.decision?.kind === 'REQUIRE_APPROVAL', held.json);
  return held.json?.intent?.id as string;
}

function escalatedEvents() {
  return webhookCalls.filter((c) => c.body?.event === 'intent.hold_escalated');
}

async function waitForEscalated(count: number, timeoutMs = 12000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (escalatedEvents().length >= count) return true;
    await sleep(250);
  }
  return escalatedEvents().length >= count;
}

function tgSendsTo(chatId: string) {
  return tgCalls.filter((c) => c.method === 'sendMessage' && String(c.body?.chat_id) === chatId);
}

async function integrationChecks(): Promise<void> {
  await startStubs();
  let api: ChildProcess | null = null;
  try {
    // ---- leg 1: fallback Telegram chat + webhook ----
    api = await bootApi(API_PORT, {
      TELEGRAM_APPROVAL_BOT_TOKEN: 'test-token',
      TELEGRAM_APPROVAL_CHAT_ID: '111',
      TELEGRAM_APPROVAL_FALLBACK_CHAT_ID: '222',
      TELEGRAM_API_BASE_URL: `http://127.0.0.1:${TG_PORT}`,
      RVN_WEBHOOK_URL: `http://127.0.0.1:${WEBHOOK_PORT}/hook`,
    });
    const main = client(API_PORT);
    const health = await main.get('/v1/health');
    check('health reports escalation enabled with fallback',
      health.json?.holdEscalation?.enabled === true &&
      health.json?.holdEscalation?.escalateAfterMs === 3000 &&
      health.json?.holdEscalation?.fallbackConfigured === true, health.json?.holdEscalation);

    const holdId = await seedHold(main);
    check('hold notification went to the primary chat only',
      tgSendsTo('111').length === 1 && tgSendsTo('222').length === 0,
      { primary: tgSendsTo('111').length, fallback: tgSendsTo('222').length });

    check('hold_escalated webhook fires past the delay', await waitForEscalated(1), escalatedEvents().length);
    const event = escalatedEvents()[0]?.body;
    check('escalated event carries hold id, age >= delay, delay, decision',
      event?.intentId === holdId && typeof event?.escalation?.ageMs === 'number' &&
      event.escalation.ageMs >= 3000 && event.escalation.escalateAfterMs === 3000 &&
      event?.decision?.kind === 'REQUIRE_APPROVAL', event);
    check('aging reminder went to the primary chat',
      tgSendsTo('111').some((c) => (c.body?.text as string)?.includes('Still waiting')), tgSendsTo('111').length);
    check('escalation message went to the fallback chat with buttons',
      tgSendsTo('222').length === 1 &&
      (tgSendsTo('222')[0].body?.text as string)?.includes('Escalated') &&
      (tgSendsTo('222')[0].body?.text as string)?.includes(holdId) &&
      Array.isArray(tgSendsTo('222')[0].body?.reply_markup?.inline_keyboard?.[0]),
      tgSendsTo('222'));
    check('primary chat got no escalation message',
      !tgSendsTo('111').some((c) => (c.body?.text as string)?.includes('Escalated')));

    const audit = await main.get('/v1/audit?limit=200');
    const escEntry = (audit.json?.entries as any[] | undefined)?.find((e) => e.kind === 'HOLD_ESCALATED');
    check('HOLD_ESCALATED audited with age, delay, notified=true',
      escEntry?.intentId === holdId && escEntry?.detail?.ageMs >= 3000 &&
      escEntry?.detail?.escalateAfterMs === 3000 && escEntry?.detail?.notified === true, escEntry);
    check('audit chain still valid', audit.json?.chainValid === true, audit.json?.chainValid);

    const pending = await main.get('/v1/intents/pending');
    const row = (pending.json?.pending as any[])?.find((p) => p.intent?.id === holdId);
    check('pending decision carries both aging and escalation flags',
      typeof row?.decision?.holdAlertedAtMs === 'number' &&
      typeof row?.decision?.holdEscalatedAtMs === 'number', row?.decision);

    // Once per hold: more sweeps must not re-escalate.
    await sleep(2500);
    check('no second escalation after more sweeps',
      escalatedEvents().length === 1 && tgSendsTo('222').length === 1,
      { events: escalatedEvents().length, fallbackSends: tgSendsTo('222').length });

    const approved = await main.post(`/v1/intents/${holdId}/approve`, { approver: 'fallback-fay' });
    check('fallback approver can approve the escalated hold',
      approved.status === 200 && typeof approved.json?.txid === 'string', approved.json);
    await sleep(1500);
    check('no escalation event after approval', escalatedEvents().length === 1, escalatedEvents().length);
    await stopApi(api);
    api = null;

    // ---- leg 2: webhook-only (no fallback chat) ----
    api = await bootApi(WEBHOOK_ONLY_PORT, {
      RVN_WEBHOOK_URL: `http://127.0.0.1:${WEBHOOK_PORT}/hook`,
    });
    const hookOnly = client(WEBHOOK_ONLY_PORT);
    const health2 = await hookOnly.get('/v1/health');
    check('webhook-only: escalation enabled, no fallback chat',
      health2.json?.holdEscalation?.enabled === true &&
      health2.json?.holdEscalation?.fallbackConfigured === false, health2.json?.holdEscalation);
    const hold2Id = await seedHold(hookOnly);
    check('webhook-only escalation fires', await waitForEscalated(2), escalatedEvents().length);
    check('webhook-only event is for the second hold',
      escalatedEvents()[1]?.body?.intentId === hold2Id, escalatedEvents()[1]?.body);
    const audit2 = await hookOnly.get('/v1/audit?limit=200');
    const esc2 = (audit2.json?.entries as any[] | undefined)?.find((e) => e.kind === 'HOLD_ESCALATED');
    check('webhook-only HOLD_ESCALATED audited with notified=false',
      esc2?.intentId === hold2Id && esc2?.detail?.notified === false, esc2);
    await stopApi(api);
    api = null;

    // ---- leg 3: delay set but no channel — disabled, marks nothing ----
    api = await bootApi(NO_CHANNEL_PORT, {});
    const noChannel = client(NO_CHANNEL_PORT);
    const health3 = await noChannel.get('/v1/health');
    check('no channel: health reports escalation disabled despite the delay',
      health3.json?.holdEscalation?.enabled === false &&
      health3.json?.holdEscalation?.escalateAfterMs === 3000 &&
      health3.json?.holdEscalation?.fallbackConfigured === false, health3.json?.holdEscalation);
    const hold3Id = await seedHold(noChannel);
    await sleep(4500);
    check('no channel: no escalation event', escalatedEvents().length === 2, escalatedEvents().length);
    const audit3 = await noChannel.get('/v1/audit?limit=200');
    check('no channel: no HOLD_ESCALATED audit entry',
      !(audit3.json?.entries as any[] | undefined)?.some((e) => e.kind === 'HOLD_ESCALATED'), audit3.json?.entries?.length);
    const pending3 = await noChannel.get('/v1/intents/pending');
    const row3 = (pending3.json?.pending as any[])?.find((p) => p.intent?.id === hold3Id);
    check('no channel: hold left unmarked (a later channel can still escalate it)',
      row3 !== undefined && row3.decision?.holdEscalatedAtMs === undefined, row3?.decision);
    await stopApi(api);
    api = null;
  } finally {
    await stopApi(api);
    await new Promise<void>((resolve) => webhookStub.close(() => resolve()));
    await new Promise<void>((resolve) => tgStub.close(() => resolve()));
  }
}

async function main(): Promise<void> {
  await unitChecks();
  await integrationChecks();
  console.log(failures === 0 ? 'hold-escalation-test: all green' : `hold-escalation-test: ${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('FAIL: unexpected error', e);
  process.exit(1);
});
