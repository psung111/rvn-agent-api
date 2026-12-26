import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import Fastify from 'fastify';
import 'dotenv/config';
import {
  buildArchive,
  MAX_ARCHIVE_ENTRIES,
  retentionConfigFromEnv,
  verifyContinuity,
  type AuditArchive,
} from './audit/archive.js';
import {
  ALL_SCOPES,
  authConfigFromEnv,
  generateApiKey,
  hashApiKey,
  OPERATOR_AGENT_ID,
  parseBearerHeader,
  parseScopes,
  publicApiKey,
  scopesOf,
  verifyApiKey,
  verifyOperatorKey,
  type ApiScope,
  type AuthConfig,
} from './auth/keys.js';
import {
  anomalyConfigFromPolicy,
  applyFunding,
  applyIpfsMetadataCheck,
  applyRestrictedTagCheck,
  applyPreset,
  checkFunding,
  checkIpfsMetadata,
  checkRestrictedTags,
  createsSupply,
  defaultPolicy,
  detectAnomalies,
  evaluateIntent,
  ipfsConfigFromEnv,
  ipfsHashFor,
  isRestrictedTransfer,
  isExpired,
  isValidSha256Hex,
  newPolicyVersion,
  POLICY_PRESETS,
  policyHistoryLimitFromEnv,
  previewPolicyImpact,
  rateLimitFromPolicy,
  rateLimitKindKey,
  rateLimitsPerKindFromPolicy,
  TokenBucket,
  validatePolicyDocument,
  type AnomalySignal,
  type Decision,
  type DecisionKind,
  type IntentKind,
  type FundingCheck,
  type IpfsMetadataCheck,
  type RestrictedTagCheck,
  type PolicyReplacementSource,
  type RateLimitConfig,
  type RvnIntent,
  type RvnPolicy,
} from './policy/index.js';
import { storeFromEnv, type Store } from './store/index.js';
import { BackupRestoreError, buildBackup, restoreBackup } from './store/backup.js';
import { computeMetrics, type OpsMetrics } from './ops/metrics.js';
import { computeApproverStats } from './ops/approver-stats.js';
import { renderPrometheusMetrics } from './ops/prometheus.js';
import { openApiDocument } from './openapi.js';
import { renderDocsHtml } from './docs.js';
import { hasFallbackChat, notifierFromEnv, telegramConfigFromEnv } from './approvals/notifier.js';
import {
  checkHoldAging,
  holdAgingConfigFromEnv,
  type HoldAgingInfo,
} from './approvals/hold-aging.js';
import { checkHoldExpiry, holdExpiryConfigFromEnv } from './approvals/hold-expiry.js';
import {
  checkHoldEscalation,
  escalationConfigFromEnv,
  type HoldEscalationInfo,
} from './approvals/escalation.js';
import { webhookDispatcherFromEnv, WEBHOOK_PAYLOAD_VERSION, type WebhookEvent } from './webhooks/dispatcher.js';
import { newDeadLetter, type WebhookDeadLetter } from './webhooks/dead-letter.js';
import {
  checkDeadLetterAutoReplay,
  deadLetterAutoReplayConfigFromEnv,
} from './webhooks/auto-replay.js';
import { parseCallbackData, formatResolvedMessage, formatHoldExpiredMessage, type CallbackAction } from './approvals/callbacks.js';
import { TelegramApi } from './approvals/telegram-api.js';
import { MockRvnNode } from './rvn/mock.js';
import { RvnRpcClient } from './rvn/client.js';
import { renderRegistryExplorerHtml } from './registry/explorer-html.js';
import { RegistryStore } from './registry/store.js';
import { checkChainGuardrail, mainnetAllowedFromEnv, MainnetGuardrailError } from './rvn/guardrail.js';
import { getAgentWallet, getOrCreateAgentWallet, getOrCreateWalletAddress, getWalletAddress } from './rvn/wallets.js';
import type { RvnNode } from './rvn/types.js';

const MOCK = process.env.MOCK_RVN !== 'false';
const PORT = Number(process.env.PORT ?? 3001);

// Durable state behind the store seam: Postgres when RVN_DATABASE_URL is set
// and reachable, in-memory otherwise (see src/store/index.ts).
let store: Store;
// Agent Asset Registry index (v0.46.0): a SQLite DB of indexed RVN assets
// (src/registry/), opened at boot from RVN_REGISTRY_DB (default
// data/registry.sqlite). Seeded offline with `pnpm registry:seed`; the
// explorer routes below read only this DB, never the live node.
let registry: RegistryStore;
const approvalNotifier = notifierFromEnv();
const webhookDispatcher = webhookDispatcherFromEnv();
// IPFS metadata verification (v0.53.0, approval-time re-check in
// v0.54.0): when a gateway is configured, an issue intent's ipfs hash is
// verified to resolve (and to match an expected sha256) at
// simulate/submit time, and re-checked at approval time for held intents;
// unconfigured means the check never runs and behavior is unchanged.
const ipfs = ipfsConfigFromEnv();
// Audit retention (v0.24.0): entries older than retentionDays are archived
// to JSON files with a chain-verification proof by POST /v1/audit/archive.
const retention = retentionConfigFromEnv();
// Hold-aging alerts (v0.34.0): a hold sitting unapproved past
// alertAfterMs gets one Telegram reminder + one intent.hold_aging webhook
// event, audited as HOLD_AGING_ALERT; the sweep runs on an interval.
const holdAging = holdAgingConfigFromEnv();
// Hold expiry (v0.44.0): a hold whose decision TTL has passed is resolved
// as DENY with DECISION_EXPIRED by a sweep on an interval — the pending
// list only ever holds actionable intents. The deadline is the decision's
// own expiresAtMs, so the only config is the sweep interval.
const holdExpiry = holdExpiryConfigFromEnv();
// Dead-letter auto-replay (v0.61.0): opt-in sweep that replays pending
// webhook dead letters oldest-first (per-letter cooldown, max age, one
// probe per down endpoint per sweep); disabled unless
// RVN_WEBHOOK_AUTO_REPLAY_INTERVAL_MS is set to a valid interval.
const deadLetterAutoReplay = deadLetterAutoReplayConfigFromEnv();
// Policy history (v0.35.0): superseded versions kept per agent, so a bad
// change is one rollback call to undo. The '*' default is never archived.
const policyHistoryLimit = policyHistoryLimitFromEnv();
const telegramConfig = telegramConfigFromEnv();
// Approval escalation (v0.69.0): opt-in second threshold — a hold past
// RVN_HOLD_ESCALATE_AFTER_MS routes once to the fallback approver
// (fallback Telegram chat and/or the intent.hold_escalated webhook),
// audited as HOLD_ESCALATED. Enabled only when a valid delay is set
// AND a channel can carry it; with no channel the sweep marks nothing,
// so configuring one later still escalates stale holds.
const holdEscalationDelay = escalationConfigFromEnv();
const holdEscalation = {
  ...holdEscalationDelay,
  enabled: holdEscalationDelay.enabled && (hasFallbackChat(telegramConfig) || webhookDispatcher.enabled),
};
const telegramApi = telegramConfig ? new TelegramApi(telegramConfig.botToken) : null;
// API-key auth (v0.29.0): off by default (the localhost demo posture);
// on when RVN_AUTH_ENABLED=true or an operator key is set. The operator
// key is the only credential that may use the /v1/admin/* key surface.
const auth: AuthConfig = authConfigFromEnv();
// Optional shared secret proving the update came from Telegram. Set it with
// BotFather's /setwebhook secret_token parameter; when unset any caller may
// hit the webhook (fine for local dev, not for a public host).
const WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET;

// Shape of the Telegram Bot API update we care about.
interface TelegramCallbackQuery {
  id: string;
  data?: string;
  from?: { first_name?: string; username?: string };
  message?: { message_id: number; chat: { id: number | string } };
}
interface TelegramUpdate {
  callback_query?: TelegramCallbackQuery;
}

function getNode(): RvnNode {
  if (MOCK) return new MockRvnNode();
  const { RVN_RPC_URL, RVN_RPC_USER, RVN_RPC_PASS } = process.env;
  if (!RVN_RPC_URL || !RVN_RPC_USER || !RVN_RPC_PASS) {
    throw new Error('live mode needs RVN_RPC_URL, RVN_RPC_USER and RVN_RPC_PASS');
  }
  return new RvnRpcClient({ url: RVN_RPC_URL, user: RVN_RPC_USER, pass: RVN_RPC_PASS });
}

// One node per process lifetime (mock keeps state; real client is stateless).
const node = getNode();

/**
 * Validate an optional expectedSha256 body field (v0.53.0): when present
 * it must be a 64-character hex digest, or the route answers 400 — a
 * malformed digest can never silently mint against the wrong content.
 * The value is lowercased so the check compares case-insensitively.
 */
function expectedSha256FromBody(b: Record<string, unknown>): { value: string | undefined; error?: string } {
  const v = b.expectedSha256;
  if (v === undefined || v === '') return { value: undefined };
  if (!isValidSha256Hex(v)) {
    return { value: undefined, error: 'expectedSha256 must be a 64-character hex string' };
  }
  return { value: (v as string).toLowerCase() };
}

async function main() {
  const app = Fastify({ logger: true });
  store = await storeFromEnv((msg) => app.log.warn(msg));
  const registryDbPath = process.env.RVN_REGISTRY_DB ?? join(process.cwd(), 'data', 'registry.sqlite');
  registry = new RegistryStore(registryDbPath);
  app.log.info(`registry: sqlite ${registryDbPath} (${registry.count()} asset(s), migrations ${registry.appliedMigrations.join(',')})`);
  const shutdown = () => {
    try {
      registry.close();
    } catch (err) {
      app.log.error({ err }, 'registry close failed');
    }
    store
      .close()
      .catch((err) => app.log.error({ err }, 'store close failed'))
      .finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  if (MOCK) app.log.warn('MOCK_RVN=true — in-memory mock node, nothing touches chain');
  app.log.info(
    approvalNotifier.enabled
      ? `approval notifications: ${approvalNotifier.name}`
      : 'approval notifications: none configured (held intents wait for POST /v1/intents/:id/approve)',
  );
  app.log.info(
    WEBHOOK_SECRET
      ? 'telegram webhook: secret check enabled'
      : 'telegram webhook: no secret configured (set TELEGRAM_WEBHOOK_SECRET for a public host)',
  );
  app.log.info(
    `audit retention: ${retention.retentionDays} days, archives to ${retention.archiveDir}`,
  );
  app.log.info(
    `hold-aging alerts: alert after ${holdAging.alertAfterMs}ms, check every ${holdAging.checkIntervalMs}ms` +
      (approvalNotifier.enabled || webhookDispatcher.enabled
        ? ''
        : ' (no Telegram notifier or webhook configured — alerts audit only)'),
  );
  app.log.info(
    holdEscalation.enabled
      ? `hold escalation: escalate to fallback after ${holdEscalation.escalateAfterMs}ms ` +
          `(fallback chat ${hasFallbackChat(telegramConfig) ? 'configured' : 'not configured'}, ` +
          `webhook ${webhookDispatcher.enabled ? 'configured' : 'not configured'})`
      : holdEscalationDelay.enabled
        ? 'hold escalation: delay set but no fallback chat or webhook configured — escalation will not fire until a channel is configured'
        : 'hold escalation: disabled (set RVN_HOLD_ESCALATE_AFTER_MS plus TELEGRAM_APPROVAL_FALLBACK_CHAT_ID or a webhook to escalate stale holds to a fallback approver)',
  );
  app.log.info(
    `hold expiry: check every ${holdExpiry.checkIntervalMs}ms (expired holds resolve as DENY with DECISION_EXPIRED)`,
  );
  app.log.info(
    deadLetterAutoReplay.enabled
      ? `dead-letter auto-replay: every ${deadLetterAutoReplay.intervalMs}ms, ` +
          `cooldown ${deadLetterAutoReplay.cooldownMs}ms, max age ${deadLetterAutoReplay.maxAgeMs}ms, ` +
          `up to ${deadLetterAutoReplay.batchLimit} letter(s) per sweep`
      : 'dead-letter auto-replay: disabled (set RVN_WEBHOOK_AUTO_REPLAY_INTERVAL_MS to replay pending webhook dead letters automatically)',
  );
  app.log.info(
    auth.enabled
      ? `api-key auth: enabled (operator key ${auth.operatorKeyHash ? 'configured' : 'not set — admin surface unreachable until RVN_OPERATOR_API_KEY is set'})`
      : 'api-key auth: disabled — every /v1 route is unauthenticated (set RVN_AUTH_ENABLED=true or RVN_OPERATOR_API_KEY to turn it on)',
  );
  app.log.info(
    ipfs.enabled
      ? `ipfs metadata verification: enabled via ${ipfs.gateway} (timeout ${ipfs.timeoutMs}ms, max ${ipfs.maxBytes} bytes)`
      : 'ipfs metadata verification: disabled (set RVN_IPFS_GATEWAY_URL to verify ipfs hashes at submit/simulate time)',
  );

  /**
   * Who is calling, resolved by the onRequest hook below. The operator
   * key (env-seeded) may act as any agent and use the admin surface; a
   * per-agent key may only act as its own agent. `scopes` is the key's
   * scope set (v0.31.0) — undefined for the operator, which is
   * full-scope. When auth is off the identity is the operator, so the
   * demo loop and all existing tests keep working unchanged.
   */
  interface AuthIdentity {
    agentId: string;
    operator: boolean;
    scopes?: ApiScope[];
  }
  const authOf = (req: any): AuthIdentity => req.auth as AuthIdentity;

  /**
   * The agent id a submit acts as: the body's agentId when given, else
   * the key's agent (auth on) or 'agent-1' (auth off). A non-operator key
   * acting as another agent is a 403, audited as AUTH_FAILED — a key is
   * issued per agentId, and acting as another agent is not its job.
   */
  const resolveAgentId = async (
    req: any,
    bodyAgentId: unknown,
  ): Promise<{ agentId: string } | { status: 403; error: string }> => {
    const identity = authOf(req);
    if (typeof bodyAgentId === 'string' && bodyAgentId) {
      if (!identity.operator && bodyAgentId !== identity.agentId) {
        const error = `API key is issued for agent '${identity.agentId}' and cannot act as '${bodyAgentId}'`;
        await store.audit
          .append('AUTH_FAILED', 'auth', identity.agentId, { reason: 'agent_mismatch', requestedAgentId: bodyAgentId })
          .catch((err) => app.log.warn({ err }, 'auth failure audit failed'));
        return { status: 403, error };
      }
      return { agentId: bodyAgentId };
    }
    return { agentId: auth.enabled ? identity.agentId : 'agent-1' };
  };

  /**
   * The same binding for routes whose agent id is a path param
   * (policies, ratelimit, anomaly): a non-operator key may only read or
   * write its own agent. Returns an error message when forbidden.
   */
  const checkAgentParam = async (req: any, agentId: string): Promise<string | undefined> => {
    const identity = authOf(req);
    if (!identity.operator && agentId !== identity.agentId) {
      const error = `API key is issued for agent '${identity.agentId}' and cannot act as '${agentId}'`;
      await store.audit
        .append('AUTH_FAILED', 'auth', identity.agentId, { reason: 'agent_mismatch', requestedAgentId: agentId })
        .catch((err) => app.log.warn({ err }, 'auth failure audit failed'));
      return error;
    }
    return undefined;
  };

  /**
   * The auth gate (v0.29.0; scopes added v0.31.0). Every /v1 route except
   * /v1/health (liveness), /v1/openapi.json (the public contract),
   * /v1/docs (the human-readable rendering of that contract) and
   * /v1/telegram/webhook (which has its own Telegram secret check) requires a Bearer key when auth is on: the
   * env-seeded operator key, or a key issued through the admin surface
   * and stored hashed. A wrong or missing key gets 401 and the attempt
   * is audited as AUTH_FAILED (the key prefix only — never the key
   * itself). The admin surface additionally requires the operator key
   * (403 otherwise). A per-agent key is further limited by its scopes:
   * GET/HEAD needs 'read', anything else needs 'write' (403 with
   * reason scope_insufficient otherwise). When auth is off the hook is
   * a no-op and the identity is the operator, so the localhost demo
   * loop is untouched.
   */
  app.addHook('onRequest', async (req, reply) => {
    const path = req.url.split('?')[0];
    // /v1/health (liveness), /v1/openapi.json (the public contract) and
    // /v1/docs (its human-readable rendering) never need a key;
    // /v1/telegram/webhook has its own secret check.
    if (path === '/v1/health' || path === '/v1/openapi.json' || path === '/v1/docs' || path === '/v1/telegram/webhook') {
      (req as any).auth = { agentId: OPERATOR_AGENT_ID, operator: true } as AuthIdentity;
      return;
    }
    if (!auth.enabled) {
      (req as any).auth = { agentId: OPERATOR_AGENT_ID, operator: true } as AuthIdentity;
      return;
    }
    const presented = parseBearerHeader(req.headers.authorization);
    let identity: AuthIdentity | undefined;
    if (presented !== undefined) {
      if (verifyOperatorKey(auth, presented)) {
        identity = { agentId: OPERATOR_AGENT_ID, operator: true };
      } else {
        const record = await store.apikeys.getByHash(hashApiKey(presented));
        if (record && verifyApiKey(record, presented)) {
          // scopesOf resolves legacy/unscoped records to full access.
          identity = { agentId: record.agentId, operator: false, scopes: scopesOf(record) };
        }
      }
    }
    if (!identity) {
      // The prefix (first 8 chars) identifies the key in the audit log
      // without ever recording the key itself; 'none' when no key was sent.
      const keyPrefix = presented ? presented.replace(/^rvn_/, '').slice(0, 8) : 'none';
      await store.audit
        .append('AUTH_FAILED', 'auth', 'unknown', { keyPrefix, path })
        .catch((err) => app.log.warn({ err }, 'auth failure audit failed'));
      return reply.code(401).send({ error: 'missing or invalid API key' });
    }
    (req as any).auth = identity;
    if (path.startsWith('/v1/admin/') && !identity.operator) {
      await store.audit
        .append('AUTH_FAILED', 'auth', identity.agentId, { reason: 'admin_requires_operator_key', path })
        .catch((err) => app.log.warn({ err }, 'auth failure audit failed'));
      return reply.code(403).send({ error: 'admin routes require the operator key' });
    }
    // Scope gate (v0.31.0): a per-agent key may only use routes its
    // scopes allow — GET/HEAD needs 'read', anything else needs 'write'.
    // The rule is method-based on purpose: POST /v1/intents/simulate has
    // no side effects, but it is a POST, so a read-only key cannot call
    // it — one rule, no per-route carve-outs to forget. The operator key
    // is full-scope and bypasses the gate. A denied attempt is a 403,
    // audited as AUTH_FAILED with reason scope_insufficient.
    if (!identity.operator) {
      const needed: ApiScope = req.method === 'GET' || req.method === 'HEAD' ? 'read' : 'write';
      // identity.scopes is always set for a stored key (scopesOf above);
      // the fallback only covers a hand-built identity, which is full-scope.
      if (!(identity.scopes ?? ALL_SCOPES).includes(needed)) {
        await store.audit
          .append('AUTH_FAILED', 'auth', identity.agentId, { reason: 'scope_insufficient', scope: needed, path })
          .catch((err) => app.log.warn({ err }, 'auth failure audit failed'));
        return reply.code(403).send({ error: `API key lacks the '${needed}' scope for this route` });
      }
    }
  });

  const policyFor = async (agentId: string): Promise<RvnPolicy> =>
    (await store.policies.get(agentId)) ?? (await store.policies.get('*')) ?? defaultPolicy();

  /**
   * Replace an agent's policy and archive the superseded one (v0.35.0):
   * when the agent already has its own stored policy it is recorded as a
   * history version (source = how it is being replaced) before the new
   * policy lands, keeping the last `policyHistoryLimit` versions. The '*'
   * default is never archived — it is not an agent's own policy — and an
   * agent with no stored policy has nothing to archive. A failed archive
   * fails the replacement, so history can never silently lose a version.
   */
  const replacePolicy = async (
    agentId: string,
    policy: RvnPolicy,
    replacedBy: PolicyReplacementSource,
    extra: { preset?: string; sourceVersionId?: string } = {},
  ): Promise<void> => {
    const previous = await store.policies.get(agentId);
    if (previous) {
      await store.policies.recordVersion(
        newPolicyVersion(previous, replacedBy, Date.now(), extra),
        policyHistoryLimit,
      );
    }
    await store.policies.set(policy);
  };

  // Per-agent token buckets for the rate-limit gate. Buckets live in
  // server memory for the gate itself, but are persisted in the store
  // (v0.20.0): every saved bucket is restored here at boot, and every
  // gate evaluation writes its bucket back, so a restart resumes an
  // exhausted bucket instead of refilling it.
  const rateLimiter = new TokenBucket();
  try {
    const saved = await store.ratelimits.all();
    for (const { key, state } of saved) rateLimiter.restore(key, state);
    app.log.info(`rate limits: restored ${saved.length} bucket(s) from the store`);
  } catch (err) {
    // A failed restore must never take the API down: the gate still
    // enforces limits in memory, starting from full buckets.
    app.log.warn({ err }, 'rate limits: restore failed, starting with fresh buckets');
  }
  // Persist writes are chained in call order so a slow write can never
  // overwrite a newer bucket state with a stale one. A failed write is
  // logged and dropped — it never fails the submit that produced it.
  // Keys are opaque: a bare agent id for the agent-wide bucket, and
  // `${agentId}:${kind}` for a per-kind bucket (v0.21.0).
  let persistQueue: Promise<void> = Promise.resolve();
  const persistBucket = (key: string): void => {
    const state = rateLimiter.stored(key);
    if (!state) return;
    persistQueue = persistQueue
      .then(() => store.ratelimits.set(key, state))
      .catch((err) => {
        app.log.warn({ err, key }, 'rate limits: bucket persist failed, limit still enforced in memory');
      });
  };

  /**
   * The rate-limit gates for one submit: the agent-wide bucket (when the
   * policy sets the pair) plus the per-kind bucket for this intent's kind
   * (when the policy sets one). Every gate is peeked first; tokens are
   * spent from all of them only when every one allows, so a 429 spends
   * from neither bucket. An exhausted gate's refilled level is still
   * recorded (tryConsume stores it on failure), so a restart cannot
   * double-count the same elapsed refill — the same stance as the
   * single-bucket gate. Returns true when the submit may proceed.
   */
  const rateLimitGate = (agentId: string, kind: RvnIntent['kind'], policy: RvnPolicy, nowMs: number): boolean => {
    const gates: Array<{ key: string; config: RateLimitConfig }> = [];
    const agentLimit = rateLimitFromPolicy(policy);
    if (agentLimit) gates.push({ key: agentId, config: agentLimit });
    const kindLimit = rateLimitsPerKindFromPolicy(policy)[kind];
    if (kindLimit) gates.push({ key: rateLimitKindKey(agentId, kind), config: kindLimit });
    const allows = gates.map((g) => rateLimiter.wouldAllow(g.key, g.config, nowMs));
    const passed = allows.every(Boolean);
    gates.forEach((g, i) => {
      // Spend when every gate allows; when any gate fails, record the
      // refilled level of the exhausted ones and spend from none.
      if (passed || !allows[i]) rateLimiter.tryConsume(g.key, g.config, nowMs);
      persistBucket(g.key);
    });
    return passed;
  };

  /**
   * The same gates as rateLimitGate, peeked only: true when a submit of
   * this kind right now would find a whole token in every configured
   * bucket. Used by simulate, which must report the DENY without
   * spending a token from any bucket.
   */
  const rateLimitWouldAllow = (agentId: string, kind: RvnIntent['kind'], policy: RvnPolicy, nowMs: number): boolean => {
    const agentLimit = rateLimitFromPolicy(policy);
    if (agentLimit && !rateLimiter.wouldAllow(agentId, agentLimit, nowMs)) return false;
    const kindLimit = rateLimitsPerKindFromPolicy(policy)[kind];
    if (kindLimit && !rateLimiter.wouldAllow(rateLimitKindKey(agentId, kind), kindLimit, nowMs)) return false;
    return true;
  };

  /**
   * Deliver a webhook event for an intent. No-op when no webhook URL is
   * configured; each endpoint's outcome is audited separately (v0.26.0)
   * — WEBHOOK_DELIVERY / WEBHOOK_DELIVERY_FAILED with the endpoint URL —
   * so GET /v1/metrics can report deliveries by endpoint. A delivery
   * failure is audited, never thrown into the request that produced the
   * event, mirroring approval notifications. Since v0.58.0 a failure is
   * also persisted as a dead letter (endpoint + exact payload + attempts
   * + last error) before the audit entry names its id, so the missed
   * event can be replayed once the endpoint recovers; a failed persist
   * is logged and the audit entry still lands without an id — the event
   * is lost only if the store itself is down.
   */
  const deliverWebhook = async (
    event: WebhookEvent,
    intent: RvnIntent,
    extra: { decision?: Decision; txid?: string; error?: string; holdAging?: HoldAgingInfo; escalation?: HoldEscalationInfo } = {},
  ): Promise<void> => {
    if (!webhookDispatcher.enabled) return;
    const { delivered, failures } = await webhookDispatcher.deliverDetailed(event, intent, extra);
    for (const endpoint of delivered) {
      await store.audit.append('WEBHOOK_DELIVERY', intent.id, intent.agentId, { event, endpoint });
    }
    for (const failure of failures) {
      app.log.error({ intentId: intent.id, event, endpoint: failure.endpoint }, 'webhook delivery failed');
      let deadLetterId: string | undefined;
      try {
        const letter = newDeadLetter(failure);
        await store.deadLetters.add(letter);
        deadLetterId = letter.id;
      } catch (err) {
        app.log.error({ err, intentId: intent.id, event, endpoint: failure.endpoint },
          'webhook dead-letter persist failed — the missed event cannot be replayed');
      }
      await store.audit.append('WEBHOOK_DELIVERY_FAILED', intent.id, intent.agentId, {
        event,
        endpoint: failure.endpoint,
        error: failure.error,
        attempts: failure.attempts,
        ...(deadLetterId ? { deadLetterId } : {}),
      });
    }
  };

  /**
   * Replay one dead letter (v0.58.0): re-send its stored payload to its
   * endpoint through the dispatcher (current secret/retry config when
   * the endpoint is still configured), fold the outcome into the record,
   * and audit it like any delivery — WEBHOOK_DELIVERY /
   * WEBHOOK_DELIVERY_FAILED with `replay: true` and the letter id, so
   * metrics count the recovery. A failed replay stays pending with its
   * attempt count and last error updated; nothing here re-runs the
   * intent that produced the event.
   */
  const replayDeadLetter = async (
    letter: WebhookDeadLetter,
    options: { auto?: boolean } = {},
  ): Promise<{ ok: boolean; attempts: number; error?: string; filtered?: boolean; letter: WebhookDeadLetter }> => {
    const outcome = await webhookDispatcher.replay(letter.endpoint, letter.payload);
    if (outcome.filtered) {
      // Per-agent filter (v0.67.0): the endpoint's configured entries
      // all exclude this letter's agent, so nothing was sent. The
      // letter is untouched (no attempt recorded — widening the filter
      // or removing the endpoint makes it replayable again). A manual
      // replay audits the refusal so the operator action is in-chain;
      // the auto-replay sweep skips silently, like its cooldown and
      // max-age skips, instead of auditing every sweep.
      if (!options.auto) {
        await store.audit.append('WEBHOOK_DELIVERY_FAILED', letter.payload.intentId, letter.payload.agentId, {
          event: letter.event,
          endpoint: letter.endpoint,
          replay: true,
          filtered: true,
          deadLetterId: letter.id,
          attempts: 0,
          error: outcome.error ?? 'endpoint agent filter excludes this agent — nothing sent',
        });
      }
      return { ...outcome, letter };
    }
    const updated = (await store.deadLetters.markReplay(letter.id, {
      atMs: Date.now(),
      attempts: outcome.attempts,
      ok: outcome.ok,
      error: outcome.error,
    })) ?? letter;
    await store.audit.append(
      outcome.ok ? 'WEBHOOK_DELIVERY' : 'WEBHOOK_DELIVERY_FAILED',
      letter.payload.intentId,
      letter.payload.agentId,
      {
        event: letter.event,
        endpoint: letter.endpoint,
        replay: true,
        // Auto-replay audits exactly like a manual replay, plus this
        // marker so an operator can tell who (or what) resent it.
        ...(options.auto ? { autoReplay: true } : {}),
        deadLetterId: letter.id,
        attempts: outcome.attempts,
        ...(outcome.ok ? {} : { error: outcome.error ?? 'endpoint did not accept the replay after retries' }),
      },
    );
    return { ...outcome, letter: updated };
  };

  /**
   * Execute an intent against the node — shared by the immediate-execution
   * path and the approval path, so extra params (units, ipfs hashes,
   * reissuable flags) captured in intent.execParams at submit time are
   * replayed faithfully after a hold instead of being dropped.
   * `walletNode` (v0.43.0) is the submitting agent's own ravend wallet:
   * on a real node the issue/transfer RPCs run inside that wallet, so
   * fees come out of it and assets move within it — true per-agent
   * isolation instead of the funding check alone. The mock's scoped
   * wallet debits the same way. `fromAddress` (v0.41.0) is the
   * submitting agent's wallet address, minted inside that wallet: the
   * mock debits the issuance/miner fee from it, so one agent cannot
   * spend another's RVN; the real client ignores it (ravend pays fees
   * from the wallet pool — the funding check is the enforcement point
   * there). Since v0.42.0 the mock also debits a transfer's asset qty
   * from it, so one agent cannot transfer another's assets; the real
   * client still moves wallet-owned assets regardless of address, so
   * there the funding check remains the enforcement point. Omit it and
   * the mock debits its operator address (fees) and from wherever the
   * asset balance lives (transfers).
   */
  const executeIntent = async (walletNode: RvnNode, intent: RvnIntent, fromAddress?: string): Promise<string> => {
    const p = intent.execParams ?? {};
    if (intent.kind === 'issue_asset') {
      return walletNode.issueAsset({
        name: intent.assetName,
        qty: intent.qtyBaseUnits,
        toAddress: intent.destination,
        units: p.units,
        reissuable: p.reissuable,
        ipfsHash: p.ipfsHash,
        fromAddress,
      });
    }
    if (intent.kind === 'reissue_asset') {
      return walletNode.reissueAsset({
        name: intent.assetName,
        qty: intent.qtyBaseUnits,
        toAddress: intent.destination,
        reissuable: p.reissuable,
        newUnits: p.newUnits,
        newIpfsHash: p.newIpfsHash,
        fromAddress,
      });
    }
    if (intent.kind === 'issue_subasset') {
      return walletNode.issueSubAsset({
        name: intent.assetName,
        qty: intent.qtyBaseUnits,
        toAddress: intent.destination,
        units: p.units,
        reissuable: p.reissuable,
        ipfsHash: p.ipfsHash,
        fromAddress,
      });
    }
    if (intent.kind === 'issue_unique') {
      // Unique assets are singletons: qty is always '1' (enforced at the
      // route), units 0, never reissuable — the node takes no qty at all.
      return walletNode.issueUniqueAsset({
        name: intent.assetName,
        toAddress: intent.destination,
        ipfsHash: p.ipfsHash,
        fromAddress,
      });
    }
    if (intent.kind === 'issue_restricted') {
      // A restricted asset is `$`-prefixed and carries its verifier
      // string (captured on execParams at submit time, so a held intent
      // replays the same verifier at approval time).
      return walletNode.issueRestrictedAsset({
        name: intent.assetName,
        qty: intent.qtyBaseUnits,
        toAddress: intent.destination,
        units: p.units,
        reissuable: p.reissuable,
        ipfsHash: p.ipfsHash,
        verifierString: p.verifierString,
        fromAddress,
      });
    }
    if (intent.kind === 'issue_qualifier') {
      // A qualifier asset is `#`-prefixed; units / reissuable /
      // ipfsHash are captured on execParams at submit time, so a held
      // intent replays them at approval time.
      return walletNode.issueQualifierAsset({
        name: intent.assetName,
        qty: intent.qtyBaseUnits,
        toAddress: intent.destination,
        units: p.units,
        reissuable: p.reissuable,
        ipfsHash: p.ipfsHash,
        fromAddress,
      });
    }
    if (intent.kind === 'freeze_asset_address') {
      // A freeze has no quantity: the destination IS the address being
      // frozen for the restricted asset.
      return walletNode.freezeAddress({
        name: intent.assetName,
        address: intent.destination,
        fromAddress,
      });
    }
    if (intent.kind === 'unfreeze_asset_address') {
      // An unfreeze has no quantity either: the destination IS the
      // address being unfrozen for the restricted asset.
      return walletNode.unfreezeAddress({
        name: intent.assetName,
        address: intent.destination,
        fromAddress,
      });
    }
    if (intent.kind === 'add_tag') {
      // A tag assignment has no quantity either: the assetName IS the
      // qualifier and the destination IS the address being tagged.
      return walletNode.addTag({
        qualifier: intent.assetName,
        address: intent.destination,
        fromAddress,
      });
    }
    if (intent.kind === 'remove_tag') {
      // A tag removal has no quantity either: the assetName IS the
      // qualifier and the destination IS the address losing the tag.
      return walletNode.removeTag({
        qualifier: intent.assetName,
        address: intent.destination,
        fromAddress,
      });
    }
    return walletNode.transferAsset(intent.assetName, intent.qtyBaseUnits, intent.destination, fromAddress);
  };

  /**
   * The submitting agent's ravend wallet (v0.43.0), provisioning it
   * when the agent has none. A failure to provision (node down, node
   * without multi-wallet support) degrades to the base node instead of
   * failing the submit: the funding check then reads the wallet-wide
   * balance and execution runs in the shared wallet, exactly as before
   * per-agent wallets — a wallet-layer failure never blocks a decision
   * the policy engine already made.
   */
  const walletNodeFor = async (agentId: string): Promise<RvnNode> => {
    try {
      return await getOrCreateAgentWallet(node, agentId);
    } catch (err) {
      app.log.warn({ err, agentId }, 'per-agent ravend wallet unavailable — funding check and execution fall back to the shared wallet');
      return node;
    }
  };

  /**
   * The submitting agent's wallet address (v0.41.0), provisioning it
   * when the agent has none — minted inside the agent's ravend wallet
   * (v0.43.0), so the address belongs to the wallet the funding check
   * and execution use. A failure to mint or record the address (node
   * down, store error) degrades to undefined instead of failing the
   * submit: the funding check then reads the wallet-wide balance and
   * execution debits the mock's operator address, exactly as before
   * per-agent wallets — a wallet-layer failure never blocks a decision
   * the policy engine already made.
   */
  const walletAddressFor = async (agentId: string, walletNode: RvnNode): Promise<string | undefined> => {
    try {
      return await getOrCreateWalletAddress(store, walletNode, agentId);
    } catch (err) {
      app.log.warn({ err, agentId }, 'per-agent wallet address unavailable — funding check falls back to the wallet-wide balance');
      return undefined;
    }
  };

  /**
   * Resolve a held intent — shared by POST /v1/intents/:id/approve,
   * POST /v1/intents/:id/deny, and the Telegram webhook's button callbacks.
   * Returns an HTTP-style { status, body } pair so every caller answers
   * consistently; the webhook always answers Telegram itself with 200 and
   * surfaces the outcome through answerCallbackQuery instead.
   */
  const resolveApproval = async (
    id: string,
    action: CallbackAction,
    approver: string,
  ): Promise<{ status: number; body: any }> => {
    const intent = await store.intents.getIntent(id);
    const decision = await store.intents.getDecision(id);
    if (!intent || !decision) return { status: 404, body: { error: 'unknown intent' } };
    if (decision.kind !== 'REQUIRE_APPROVAL') {
      return { status: 409, body: { error: `intent is ${decision.kind}, not pending approval` } };
    }
    if (isExpired(decision)) {
      return { status: 410, body: { error: 'decision expired — submit a new intent' } };
    }
    if (action === 'deny') {
      await store.audit.append('DENIAL', intent.id, intent.agentId, {
        approver,
        op: intent.kind,
        reasonCodes: decision.reasonCodes,
      });
      await store.intents.putDecision(id, {
        ...decision,
        kind: 'DENY',
        reasonCodes: ['DENIED_BY_OWNER', ...decision.reasonCodes],
      });
      await deliverWebhook('intent.denied', intent, {
        decision: { ...decision, kind: 'DENY', reasonCodes: ['DENIED_BY_OWNER', ...decision.reasonCodes] },
      });
      return { status: 200, body: { intent, denied: true, approver } };
    }
    // Multi-approver quorum (v0.27.0; roster in v0.28.0): when the stored
    // decision requires N distinct approvers, each approval is recorded on
    // the decision itself (persisted, so a restart cannot lose the count)
    // and the intent only executes once N is reached. The same approver
    // approving twice counts once — the count is the size of the
    // distinct-approver set, so a Telegram approver tapping Approve twice
    // (same `telegram:<name>` identity) cannot meet a quorum alone. When
    // the decision carries a roster (M), only its members count: anyone
    // else is rejected with 403 and the count does not move. A deny above
    // still ends the hold outright, and the stored quorum requirement and
    // roster govern even if the policy has changed since the hold was
    // raised.
    const quorumRequired = decision.quorumRequired;
    if (quorumRequired !== undefined && quorumRequired > 1) {
      const roster = decision.quorumApprovers;
      const approversTotal = roster?.length;
      if (roster !== undefined && !roster.includes(approver)) {
        return {
          status: 403,
          body: {
            intent,
            decision,
            approver,
            error: `approver ${approver} is not on the quorum roster`,
            approvalsReceived: (decision.approvals ?? []).length,
            approvalsRequired: quorumRequired,
            ...(approversTotal !== undefined ? { approversTotal } : {}),
          },
        };
      }
      const recorded = [...(decision.approvals ?? [])];
      if (recorded.includes(approver)) {
        return {
          status: 202,
          body: {
            intent,
            decision,
            approver,
            alreadyCounted: true,
            approvalsReceived: recorded.length,
            approvalsRequired: quorumRequired,
            ...(approversTotal !== undefined ? { approversTotal } : {}),
            message: `approval from ${approver} already recorded (${recorded.length}/${quorumRequired}${approversTotal !== undefined ? ` of ${approversTotal}` : ''})`,
          },
        };
      }
      recorded.push(approver);
      const updated: Decision = { ...decision, approvals: recorded };
      await store.intents.putDecision(id, updated);
      await store.audit.append('APPROVAL', intent.id, intent.agentId, {
        approver,
        approvalsReceived: recorded.length,
        approvalsRequired: quorumRequired,
      });
      if (recorded.length < quorumRequired) {
        return {
          status: 202,
          body: {
            intent,
            decision: updated,
            approver,
            approvalsReceived: recorded.length,
            approvalsRequired: quorumRequired,
            ...(approversTotal !== undefined ? { approversTotal } : {}),
            message: `approval ${recorded.length}/${quorumRequired}${approversTotal !== undefined ? ` of ${approversTotal}` : ''} recorded — waiting for ${quorumRequired - recorded.length} more approver(s)`,
          },
        };
      }
      // Quorum met: fall through to re-evaluate + execute below.
    } else {
      await store.audit.append('APPROVAL', intent.id, intent.agentId, { approver });
    }

    // Re-evaluate at approval time: caps may have moved since the hold.
    // History includes this intent itself; the detector excludes it by id.
    const fresh = await evaluateIntent(
      intent,
      await policyFor(intent.agentId),
      store.ledger,
      Date.now(),
      await store.intents.history(intent.agentId),
    );
    if (fresh.kind === 'DENY') {
      await store.audit.append('DECISION', intent.id, intent.agentId, {
        kind: 'DENY', reasonCodes: fresh.reasonCodes, atApproval: true,
      });
      await store.intents.putDecision(id, fresh);
      await deliverWebhook('intent.denied', intent, { decision: fresh });
      return { status: 403, body: { error: 'denied on re-evaluation', decision: fresh } };
    }
    // Funding gate at approval time (v0.37.0): a hold that became
    // unfundable while it waited — fees paid by other issues, assets
    // moved — is caught here, not at the node. Same DENY shape as the
    // submit gate (only the funding reason code), audited as a decision
    // with atApproval: true, so the hold ends as a clean refusal instead
    // of a 502 + EXECUTION_FAILED. A node that cannot answer (funded:
    // null) leaves the approval untouched and execution is attempted.
    // The check reads the approving agent's own wallet (v0.43.0: the
    // agent's ravend wallet, provisioned when it has none) and its
    // wallet address inside it (v0.41.0).
    const walletNode = await walletNodeFor(intent.agentId);
    const walletAddress = await walletAddressFor(intent.agentId, walletNode);
    const funding = await checkFunding(intent, walletNode, walletAddress);
    if (funding.funded === false) {
      const denied = applyFunding(fresh, funding);
      await store.audit.append('DECISION', intent.id, intent.agentId, {
        kind: 'DENY', reasonCodes: denied.reasonCodes, atApproval: true,
      });
      await store.intents.putDecision(id, denied);
      await deliverWebhook('intent.denied', intent, { decision: denied });
      return {
        status: 403,
        body: { error: 'denied on funding check at approval time', decision: denied, funding },
      };
    }
    // Restricted-tag re-check at approval time (v0.57.0): the submit-time
    // gate never runs on a hold, and a tag can be removed while a hold
    // waits — a held restricted transfer to an address that does not
    // (or no longer) satisfy the asset's verifier string ends here as a
    // DENY instead of executing. Same shape as the funding gate; a node
    // that cannot answer (satisfied: null) leaves the approval untouched.
    if (isRestrictedTransfer(intent)) {
      const tagCheck = await checkRestrictedTags(intent, node);
      if (tagCheck.satisfied === false) {
        const denied = applyRestrictedTagCheck(fresh, tagCheck);
        await store.audit.append('DECISION', intent.id, intent.agentId, {
          kind: 'DENY', reasonCodes: denied.reasonCodes, atApproval: true,
        });
        await store.intents.putDecision(id, denied);
        await deliverWebhook('intent.denied', intent, { decision: denied });
        return {
          status: 403,
          body: { error: 'denied on restricted-tag check at approval time', decision: denied, tagCheck },
        };
      }
    }
    // IPFS metadata re-check at approval time (v0.54.0): a hold whose
    // hash was unverifiable at submit — the gateway was down, so the
    // check came back verified: null — or whose hash died (or whose
    // content changed) while it waited gets a definitive answer before
    // it can execute. Same DENY shape as the funding gate (only the
    // metadata reason code), audited as a decision with atApproval:
    // true, so the hold ends as a clean refusal instead of minting
    // against a dead hash. A gateway that still cannot answer
    // (verified: null) leaves the approval untouched and execution is
    // attempted. Runs only when a gateway is configured and the intent
    // carries a hash; the submit-time gate never runs on a hold, so
    // this is what stands between a held dead-hash issue and execution.
    if (ipfs.enabled && ipfsHashFor(intent) !== undefined) {
      const metadata = await checkIpfsMetadata(intent, ipfs);
      if (metadata.verified === false) {
        const denied = applyIpfsMetadataCheck(fresh, metadata);
        await store.audit.append('DECISION', intent.id, intent.agentId, {
          kind: 'DENY', reasonCodes: denied.reasonCodes, atApproval: true,
        });
        await store.intents.putDecision(id, denied);
        await deliverWebhook('intent.denied', intent, { decision: denied });
        return {
          status: 403,
          body: { error: 'denied on ipfs metadata check at approval time', decision: denied, metadata },
        };
      }
    }
    try {
      const txid = await executeIntent(walletNode, intent, walletAddress);
      if (createsSupply(intent.kind)) {
        await store.ledger.recordIssue(intent.agentId, BigInt(intent.qtyBaseUnits), Date.now());
      }
      await store.audit.append(MOCK ? 'EXECUTION_SKIPPED' : 'EXECUTION', intent.id, intent.agentId, { txid });
      // Mark the decision resolved so a second approve returns 409 instead of re-executing.
      await store.intents.putDecision(id, { ...fresh, kind: 'ALLOW', reasonCodes: ['APPROVED', ...fresh.reasonCodes] });
      await deliverWebhook('intent.executed', intent, { txid });
      return {
        status: 200,
        body: {
          intent,
          txid,
          mock: MOCK,
          approver,
          // A quorum hold completes with the full count, so the final
          // approver can see the quorum was met, not just that it executed;
          // approversTotal reports the roster size (M) when one was set.
          ...(quorumRequired !== undefined && quorumRequired > 1
            ? {
                approvalsReceived: quorumRequired,
                approvalsRequired: quorumRequired,
                ...(decision.quorumApprovers !== undefined
                  ? { approversTotal: decision.quorumApprovers.length }
                  : {}),
              }
            : {}),
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await store.audit.append('EXECUTION_FAILED', intent.id, intent.agentId, { error: message });
      await deliverWebhook('intent.execution_failed', intent, { error: message });
      return { status: 502, body: { error: `node execution failed: ${message}` } };
    }
  };

  const submit = async (
    intent: RvnIntent,
    execute: (walletNode: RvnNode, fromAddress?: string) => Promise<string>,
    reply: any,
  ) => {
    const policy = await policyFor(intent.agentId);
    const nowMs = Date.now();
    // Rate-limit gate, before evaluation: a token is spent on every real
    // submit (even one the policy engine would deny, so a flood of denied
    // attempts still throttles), and an exhausted bucket answers 429 with
    // a DENY decision — audited and webhook-notified like any decision,
    // but nothing executes and no approval hold is created. The gate
    // covers the agent-wide bucket plus the per-kind bucket for this
    // intent's kind (v0.21.0); a 429 spends from neither.
    const gatePassed = rateLimitGate(intent.agentId, intent.kind, policy, nowMs);
    if (!gatePassed) {
      const decision: Decision = {
        intentId: intent.id,
        agentId: intent.agentId,
        kind: 'DENY',
        reasonCodes: ['RATE_LIMIT_EXCEEDED'],
        decidedAtMs: nowMs,
        expiresAtMs: nowMs + policy.decisionTtlSeconds * 1000,
      };
      await store.intents.putIntent(intent);
      await store.intents.putDecision(intent.id, decision);
      await store.audit.append('DECISION', intent.id, intent.agentId, {
        kind: decision.kind,
        op: intent.kind,
        reasonCodes: decision.reasonCodes,
      });
      await deliverWebhook('intent.decided', intent, { decision });
      return reply.code(429).send({ intent, decision });
    }
    // History is fetched before the intent is stored, so the anomaly
    // baseline is the agent's prior intents only — the current intent
    // never flags itself.
    const history = await store.intents.history(intent.agentId);
    let decision = await evaluateIntent(intent, policy, store.ledger, nowMs, history);
    // Funding gate (v0.37.0): the same check simulate runs (v0.36.0),
    // now on the real path — a policy ALLOW the wallet cannot fund
    // becomes a DENY (INSUFFICIENT_ASSET_BALANCE /
    // INSUFFICIENT_RVN_BALANCE, with the funding object in the 403
    // body) instead of an execution attempt that fails at the node with
    // a 502 + EXECUTION_FAILED. The gate runs only on ALLOW, so a policy
    // DENY or hold is reported exactly as evaluated, and a node that
    // cannot answer (funded: null) leaves the ALLOW untouched — the
    // execution itself is the fallback verdict, as before. The gate runs
    // before the decision is stored and audited, so the audit trail
    // carries one DECISION entry with the final verdict. The check reads
    // the submitting agent's own ravend wallet (v0.43.0, provisioned
    // when the agent has none) and its wallet address inside it
    // (v0.41.0), resolved once here and reused for execution so the fee
    // is debited from the same balance the check saw.
    let funding: FundingCheck | undefined;
    let metadata: IpfsMetadataCheck | undefined;
    let tagCheck: RestrictedTagCheck | undefined;
    let walletAddress: string | undefined;
    let walletNode: RvnNode = node;
    if (decision.kind === 'ALLOW') {
      walletNode = await walletNodeFor(intent.agentId);
      walletAddress = await walletAddressFor(intent.agentId, walletNode);
      funding = await checkFunding(intent, walletNode, walletAddress);
      decision = applyFunding(decision, funding);
    }
    // IPFS metadata gate (v0.53.0): the same position as the funding
    // gate — a policy ALLOW whose ipfs hash does not resolve through the
    // configured gateway (or whose fetched content misses the expected
    // sha256) becomes a DENY instead of minting against a dead hash.
    // Runs only when the decision is still ALLOW after funding, the
    // intent carries a hash, and a gateway is configured; a gateway that
    // cannot answer (verified: null) leaves the ALLOW untouched, like
    // the funding check's funded: null. The gate runs before the
    // decision is stored and audited, so the audit trail carries one
    // DECISION entry with the final verdict.
    if (decision.kind === 'ALLOW' && ipfs.enabled && ipfsHashFor(intent) !== undefined) {
      metadata = await checkIpfsMetadata(intent, ipfs);
      decision = applyIpfsMetadataCheck(decision, metadata);
    }
    // Restricted-tag gate (v0.57.0): the same position as the funding
    // gate — a policy-ALLOW transfer of a restricted asset to an address
    // whose qualifier tags do not satisfy the asset's verifier string
    // becomes a DENY (DESTINATION_MISSING_QUALIFIER_TAG, with the
    // tagCheck object in the 403 body) instead of executing. Runs only
    // while the decision is still ALLOW after funding; a node that
    // cannot answer (satisfied: null) leaves the ALLOW untouched, like
    // the funding check's funded: null.
    if (decision.kind === 'ALLOW' && isRestrictedTransfer(intent)) {
      tagCheck = await checkRestrictedTags(intent, node);
      decision = applyRestrictedTagCheck(decision, tagCheck);
    }
    await store.intents.putIntent(intent);
    await store.intents.putDecision(intent.id, decision);
    await store.audit.append('DECISION', intent.id, intent.agentId, {
      kind: decision.kind,
      op: intent.kind,
      reasonCodes: decision.reasonCodes,
    });
    await deliverWebhook('intent.decided', intent, { decision });

    if (decision.kind === 'ALLOW') {
      try {
        const txid = await execute(walletNode, walletAddress);
        if (createsSupply(intent.kind)) {
          await store.ledger.recordIssue(intent.agentId, BigInt(intent.qtyBaseUnits), Date.now());
        }
        await store.audit.append(MOCK ? 'EXECUTION_SKIPPED' : 'EXECUTION', intent.id, intent.agentId, { txid });
        await deliverWebhook('intent.executed', intent, { txid });
        return { intent, decision, txid, mock: MOCK };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await store.audit.append('EXECUTION_FAILED', intent.id, intent.agentId, { error: message });
        await deliverWebhook('intent.execution_failed', intent, { error: message });
        return reply.code(502).send({ intent, decision, error: `node execution failed: ${message}` });
      }
    }
    if (decision.kind === 'REQUIRE_APPROVAL') {
      // Route the hold to the owner's channel (no-op when unconfigured).
      // A notification failure never fails the hold itself — it is audited.
      try {
        const messageRef = await approvalNotifier.notify(intent, decision);
        if (messageRef) {
          // Record where the hold message landed on the stored decision,
          // so the hold-expiry sweep can edit it in place later. The
          // decision is re-read first: an approver may have resolved the
          // hold between the notify and this write, and a stale re-put
          // must never resurrect a resolved decision. A failed record is
          // logged only — the hold stands, it just has no message to edit.
          try {
            const current = await store.intents.getDecision(intent.id);
            if (current && current.kind === 'REQUIRE_APPROVAL') {
              await store.intents.putDecision(intent.id, { ...current, telegramMessage: messageRef });
            }
          } catch (err) {
            app.log.warn({ intentId: intent.id, err }, 'could not record telegram hold message');
          }
        }
        await store.audit.append('APPROVAL_NOTIFICATION', intent.id, intent.agentId, {
          transport: approvalNotifier.name,
          notified: approvalNotifier.enabled,
        });
      } catch (err) {
        app.log.error({ intentId: intent.id }, `approval notification failed: ${(err as Error).message}`);
        await store.audit.append('APPROVAL_NOTIFICATION_FAILED', intent.id, intent.agentId, {
          transport: approvalNotifier.name,
          error: (err as Error).message,
        });
      }
      return reply.code(202).send({
        intent,
        decision,
        message: 'held for human approval — POST /v1/intents/:id/approve',
      });
    }
    return reply.code(403).send({
      intent,
      decision,
      // Present only when the funding gate flipped the ALLOW: the
      // requirement and the balance seen, so the agent knows why.
      ...(funding !== undefined ? { funding } : {}),
      // Present only when the IPFS gate flipped the ALLOW: the hash, the
      // gateway verdict, and the fetched digest, so the agent knows why.
      ...(metadata !== undefined ? { metadata } : {}),
      // Present only when the restricted-tag gate flipped the ALLOW: the
      // verifier, the tags required, and the tags the destination holds.
      ...(tagCheck !== undefined ? { tagCheck } : {}),
    });
  };

  app.get('/v1/health', async () => {
    // Key count is best-effort: a store read failure must not take the
    // liveness check down with it.
    let liveKeys: number | undefined;
    try {
      liveKeys = (await store.apikeys.list()).filter((k) => k.revokedAtMs === undefined).length;
    } catch {
      liveKeys = undefined;
    }
    // Pending dead letters (v0.58.0), best-effort like the key count.
    let pendingDeadLetters: number | undefined;
    try {
      pendingDeadLetters = await store.deadLetters.countPending();
    } catch {
      pendingDeadLetters = undefined;
    }
    return {
      ok: true,
      mock: MOCK,
      store: store.kind,
      migrations: store.appliedMigrations,
      auth: {
        enabled: auth.enabled,
        operatorKeyConfigured: auth.operatorKeyHash !== undefined,
        keys: liveKeys,
      },
      audit: {
        retentionDays: retention.retentionDays,
        archiveDir: retention.archiveDir,
        // Monthly partitioning of audit_entries (migration 0003, v0.25.0);
        // the memory store is never partitioned.
        partitioned: store.appliedMigrations.includes('0003'),
      },
      approvals: {
        telegramConfigured: approvalNotifier.name === 'telegram',
        telegramWebhookSecretConfigured: WEBHOOK_SECRET !== undefined,
        perAgentChatRoutes: telegramConfig ? Object.keys(telegramConfig.chatIdsByAgent).length : 0,
      },
      holdAging: {
        alertAfterMs: holdAging.alertAfterMs,
        checkIntervalMs: holdAging.checkIntervalMs,
        // An alert is useful when at least one channel can carry it;
        // with neither configured the sweep still audits HOLD_AGING_ALERT.
        enabled: approvalNotifier.enabled || webhookDispatcher.enabled,
      },
      holdEscalation: {
        // Opt-in (v0.69.0): enabled only with a valid delay and a
        // channel (fallback chat or webhook) to carry it.
        enabled: holdEscalation.enabled,
        escalateAfterMs: holdEscalation.escalateAfterMs,
        fallbackConfigured: hasFallbackChat(telegramConfig),
        perAgentFallbackRoutes: telegramConfig ? Object.keys(telegramConfig.fallbackChatIdsByAgent).length : 0,
      },
      holdExpiry: {
        checkIntervalMs: holdExpiry.checkIntervalMs,
      },
      policyHistory: {
        limit: policyHistoryLimit,
      },
      // Per-agent ravend wallets (v0.43.0): every agent's submits,
      // funding checks and balances run inside its own wallet
      // (`rvn-agent-api-<agentId>`) on the node, provisioned on first
      // use; the default wallet is the operator wallet only.
      wallets: {
        perAgent: true,
      },
      webhooks: {
        configured: webhookDispatcher.enabled,
        endpoints: webhookDispatcher.endpointCount,
        // Endpoints carrying a per-agent filter (v0.67.0).
        agentFilteredEndpoints: webhookDispatcher.agentFilteredEndpointCount,
        // Schema version stamped on every payload + x-rvn-version header (v0.66.0).
        payloadVersion: WEBHOOK_PAYLOAD_VERSION,
        retry: webhookDispatcher.retryOptions,
        // Deliveries that exhausted retries and await replay (v0.58.0).
        deadLetters: pendingDeadLetters,
        // Scheduled auto-replay of those letters (v0.61.0); opt-in.
        autoReplay: {
          enabled: deadLetterAutoReplay.enabled,
          intervalMs: deadLetterAutoReplay.intervalMs,
          cooldownMs: deadLetterAutoReplay.cooldownMs,
          maxAgeMs: deadLetterAutoReplay.maxAgeMs,
          batchLimit: deadLetterAutoReplay.batchLimit,
        },
      },
      // IPFS metadata verification (v0.53.0): whether issue intents'
      // ipfs hashes are verified against a gateway at submit/simulate
      // time. The gateway URL is config, not a secret.
      ipfs: {
        enabled: ipfs.enabled,
        gateway: ipfs.gateway,
        timeoutMs: ipfs.timeoutMs,
      },
      registry: {
        assets: registry.count(),
        byStatus: registry.countByStatus(),
        migrations: registry.appliedMigrations,
      },
      ...(await node.getInfo()),
    };
  });

  /**
   * The OpenAPI contract (v0.32.0): the hand-maintained document in
   * src/openapi.ts, served verbatim. Unauthenticated like /v1/health —
   * it is the public contract agents code against. `pnpm test:openapi`
   * asserts the served document never drifts from the registered routes.
   */
  app.get('/v1/openapi.json', async () => openApiDocument);

  /**
   * Human-readable API docs (v0.33.0): the contract rendered as a single
   * self-contained HTML page by `renderDocsHtml` in src/docs.ts — no
   * external assets, no JavaScript. Generated from the spec on every
   * request, so it can never drift from the contract; unauthenticated
   * like /v1/openapi.json for the same reason. `pnpm test:docs` asserts
   * the page lists every spec operation.
   */
  app.get('/v1/docs', async (_req, reply) => {
    return reply.type('text/html; charset=utf-8').send(renderDocsHtml(openApiDocument));
  });

  /**
   * Ops metrics (read-only, v0.26.0): decision counts by kind and reason
   * code, rate-limit 429s by agent and kind, webhook delivery
   * successes/failures by endpoint, approval hold age (oldest pending),
   * and the store backend — so an operator can monitor the API without
   * scraping the audit log. Derived from the retained audit chain at
   * request time; the read writes nothing (no intents, no audit entries),
   * so polling it cannot change what the next submit sees. Counts cover
   * the retained chain only — archived slices are in the archive files.
   */
  async function loadOpsMetrics(): Promise<OpsMetrics> {
    const nowMs = Date.now();
    const entries = await store.audit.all();
    const pending = await store.intents.pending(nowMs);
    const chainValid = (await store.audit.verify()) === -1;
    return computeMetrics(entries, pending, nowMs, {
      storeKind: store.kind,
      chainValid,
      uptimeSeconds: process.uptime(),
    });
  }

  app.get('/v1/metrics', async () => loadOpsMetrics());

  /**
   * Approver activity stats (read-only, v0.62.0): per-approver approvals,
   * denies, quorum contributions, and median time-to-resolve over a
   * recent window, so an operator can see whether approval duty is
   * balanced or one person is the bottleneck. Derived from the retained
   * audit chain at request time (APPROVAL / DENIAL entries; archived
   * slices are not counted); the read writes nothing. Same auth
   * treatment as /v1/metrics (a key with read scope when auth is on) —
   * it is an operator-wide view, not agent-scoped. `windowHours`
   * (query, default 24, clamped to 1..168 like the anomaly stats).
   */
  app.get('/v1/approvers/stats', async (req) => {
    const q = req.query as { windowHours?: string };
    const parsedWindow = Number(q.windowHours);
    const windowHours =
      Number.isFinite(parsedWindow) && parsedWindow >= 1 && parsedWindow <= 168
        ? Math.floor(parsedWindow)
        : 24;
    const entries = await store.audit.all();
    return computeApproverStats(entries, Date.now(), windowHours);
  });

  /**
   * Prometheus-format metrics (read-only, v0.46.0): the same snapshot as
   * GET /v1/metrics, rendered as Prometheus exposition text
   * (`text/plain; version=0.0.4`) by `renderPrometheusMetrics` in
   * src/ops/prometheus.ts, so a Prometheus/Grafana scrape job can read
   * the API directly instead of shimming the JSON endpoint. Same auth
   * treatment as /v1/metrics (a key with read scope when auth is on),
   * same read purity — polling it writes nothing.
   */
  app.get('/v1/metrics/prometheus', async (_req, reply) => {
    const metrics = await loadOpsMetrics();
    return reply
      .type('text/plain; version=0.0.4; charset=utf-8')
      .send(renderPrometheusMetrics(metrics));
  });

  /**
   * Wallet balances (read-only, v0.38.0; per-agent since v0.41.0): the
   * wallet's RVN balance plus every asset balance it holds, so an
   * operator or monitoring agent can see what the wallet can fund
   * without simulating an intent for each asset. Read-only — the read
   * writes nothing (no intents, no audit entries), so polling it cannot
   * change what the next submit sees. A node that cannot answer is a
   * 502, like any other node failure (the funding check's funded:null
   * degradation does not apply here — there is no decision to keep, only
   * the balances). With `?agentId=` both figures are that agent's own
   * ravend wallet (v0.43.0: the agent's wallet, provisioned when it has
   * none, and its wallet address inside it), so an agent sees only the
   * assets its own wallet holds (v0.42.0). Without it the read is the
   * default wallet — the operator wallet — which no longer includes any
   * agent's activity. Under auth, a per-agent key may only read its own
   * agent's balances.
   */
  app.get('/v1/wallet/balances', async (req, reply) => {
    const q = (req.query ?? {}) as Record<string, unknown>;
    const agentId = typeof q.agentId === 'string' && q.agentId ? q.agentId : undefined;
    if (agentId !== undefined) {
      const forbidden = await checkAgentParam(req, agentId);
      if (forbidden) return reply.code(403).send({ error: forbidden });
    }
    try {
      if (agentId === undefined) return await node.listWalletBalances();
      const walletNode = await walletNodeFor(agentId);
      const address = await getOrCreateWalletAddress(store, walletNode, agentId);
      return await walletNode.listWalletBalances(address);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.code(502).send({ error: `node balance read failed: ${message}` });
    }
  });

  /**
   * Per-agent wallet address (v0.41.0): the agent's stable wallet
   * address, minted from the node on first call and tracked in the
   * store afterwards — the same address on every call. Funding checks
   * and fee debiting use this address, so one agent cannot spend
   * another's RVN. Since v0.43.0 the address is minted inside the
   * agent's own ravend wallet (provisioned when it has none), so it
   * belongs to the wallet the funding check and execution use. Under
   * auth, a per-agent key may only read its own agent's address. A
   * node or store failure is a 502: an address the API cannot trust is
   * worse than an error.
   */
  app.get('/v1/wallet/address/:agentId', async (req, reply) => {
    const agentId = (req.params as { agentId: string }).agentId;
    const forbidden = await checkAgentParam(req, agentId);
    if (forbidden) return reply.code(403).send({ error: forbidden });
    try {
      const walletNode = await walletNodeFor(agentId);
      const address = await getOrCreateWalletAddress(store, walletNode, agentId);
      return { agentId, address };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.code(502).send({ error: `wallet address provisioning failed: ${message}` });
    }
  });

  app.post('/v1/wallets', async () => {
    const address = await node.getNewAddress(`agent-${Date.now()}`);
    return { address };
  });

  app.post('/v1/assets/issue', async (req, reply) => {
    const b = req.body as Record<string, string>;
    if (!b.name || !b.qty || !b.toAddress) {
      return reply.code(400).send({ error: 'name, qty and toAddress are required' });
    }
    const expected = expectedSha256FromBody(b);
    if (expected.error) return reply.code(400).send({ error: expected.error });
    const resolved = await resolveAgentId(req, b.agentId);
    if ('status' in resolved) return reply.code(resolved.status).send({ error: resolved.error });
    const intent: RvnIntent = {
      id: randomUUID(),
      agentId: resolved.agentId,
      kind: 'issue_asset',
      assetName: String(b.name).toUpperCase(),
      qtyBaseUnits: String(b.qty),
      destination: String(b.toAddress),
      requestedAtMs: Date.now(),
      // Captured so approval-time execution replays the same node params.
      execParams: {
        units: b.units !== undefined ? Number(b.units) : 0,
        reissuable: !((b.reissuable as unknown) === false || b.reissuable === 'false'),
        ipfsHash: b.ipfsHash,
        // Verified at submit time when a gateway is configured (v0.53.0).
        expectedSha256: expected.value,
      },
    };
    return submit(intent, (walletNode, fromAddress) => executeIntent(walletNode, intent, fromAddress), reply);
  });

  /**
   * Reissue additional supply of an existing reissuable asset, policy-gated
   * exactly like an issue (per-op cap, 24h issue budget, approval threshold,
   * destination allowlist, asset-name pattern). Optional extras:
   * reissuable (flip the reissuable flag), newUnits (0..8, replace decimals),
   * newIpfsHash (replace the asset's IPFS/Txid hash — ravend's params are
   * positional, so newUnits is required when newIpfsHash is set).
   */
  app.post('/v1/assets/reissue', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const { name, qty, toAddress } = b;
    if (
      typeof name !== 'string' || !name ||
      typeof qty !== 'string' || !qty ||
      typeof toAddress !== 'string' || !toAddress
    ) {
      return reply.code(400).send({ error: 'name, qty and toAddress are required' });
    }
    const reissuable =
      b.reissuable === true || b.reissuable === 'true'
        ? true
        : b.reissuable === false || b.reissuable === 'false'
          ? false
          : undefined;
    const newUnits = b.newUnits === undefined ? undefined : Number(b.newUnits);
    const newIpfsHash =
      typeof b.newIpfsHash === 'string' && b.newIpfsHash ? b.newIpfsHash : undefined;
    if (newUnits !== undefined && (!Number.isInteger(newUnits) || newUnits < 0 || newUnits > 8)) {
      return reply.code(400).send({ error: 'newUnits must be an integer in 0..8' });
    }
    if (newIpfsHash !== undefined && newUnits === undefined) {
      return reply.code(400).send({
        error: 'newUnits is required when newIpfsHash is set (ravend params are positional)',
      });
    }
    const expected = expectedSha256FromBody(b);
    if (expected.error) return reply.code(400).send({ error: expected.error });
    const resolved = await resolveAgentId(req, b.agentId);
    if ('status' in resolved) return reply.code(resolved.status).send({ error: resolved.error });
    const intent: RvnIntent = {
      id: randomUUID(),
      agentId: resolved.agentId,
      kind: 'reissue_asset',
      assetName: name.toUpperCase(),
      qtyBaseUnits: qty,
      destination: toAddress,
      requestedAtMs: Date.now(),
      execParams: { reissuable, newUnits, newIpfsHash, expectedSha256: expected.value },
    };
    return submit(intent, (walletNode, fromAddress) => executeIntent(walletNode, intent, fromAddress), reply);
  });

  /**
   * Issue a sub-asset under an existing parent asset, policy-gated exactly
   * like an issue (per-op cap, 24h issue budget, approval threshold,
   * destination allowlist) — except the asset-name pattern is applied to
   * every slash-separated segment, and the node requires the parent asset
   * to exist (unknown parent -> 502, like reissue's unknown asset). Nested
   * sub-assets (PARENT/CHILD/GRAND) work the same way: the immediate
   * parent must exist.
   */
  app.post('/v1/assets/issue-subasset', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const { name, qty, toAddress } = b;
    if (
      typeof name !== 'string' || !name ||
      typeof qty !== 'string' || !qty ||
      typeof toAddress !== 'string' || !toAddress
    ) {
      return reply.code(400).send({ error: 'name, qty and toAddress are required' });
    }
    if (!name.includes('/')) {
      return reply.code(400).send({
        error: "sub-asset name must contain '/' (PARENT/SUB); use /v1/assets/issue for a root asset",
      });
    }
    const expected = expectedSha256FromBody(b);
    if (expected.error) return reply.code(400).send({ error: expected.error });
    const resolved = await resolveAgentId(req, b.agentId);
    if ('status' in resolved) return reply.code(resolved.status).send({ error: resolved.error });
    const intent: RvnIntent = {
      id: randomUUID(),
      agentId: resolved.agentId,
      kind: 'issue_subasset',
      assetName: name.toUpperCase(),
      qtyBaseUnits: qty,
      destination: toAddress,
      requestedAtMs: Date.now(),
      execParams: {
        units: b.units !== undefined ? Number(b.units) : 0,
        reissuable: !((b.reissuable as unknown) === false || b.reissuable === 'false'),
        ipfsHash: typeof b.ipfsHash === 'string' ? b.ipfsHash : undefined,
        expectedSha256: expected.value,
      },
    };
    return submit(intent, (walletNode, fromAddress) => executeIntent(walletNode, intent, fromAddress), reply);
  });

  /**
   * Issue a unique asset (Ravencoin NFT) under an existing root asset,
   * policy-gated exactly like an issue (per-op cap, 24h issue budget,
   * approval threshold, destination allowlist) — except the name is
   * `ROOT#TAG`, the root must exist (unknown root -> 502, like reissue's
   * unknown asset), and the asset is a singleton: qty is fixed at 1, so
   * the body qty is optional and must be '1' when given; units are 0 and
   * the asset is never reissuable. The root may itself be a sub-asset
   * (`ART/DAVINCI#MONALISA`). An optional ipfsHash is attached.
   */
  app.post('/v1/assets/issue-unique', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const { name, toAddress } = b;
    if (
      typeof name !== 'string' || !name ||
      typeof toAddress !== 'string' || !toAddress
    ) {
      return reply.code(400).send({ error: 'name and toAddress are required' });
    }
    if (!name.includes('#')) {
      return reply.code(400).send({
        error: "unique asset name must contain '#' (ROOT#TAG); use /v1/assets/issue for a root asset",
      });
    }
    if (b.qty !== undefined && String(b.qty) !== '1') {
      return reply.code(400).send({
        error: 'unique assets are singletons — qty must be 1 when given (and defaults to 1)',
      });
    }
    const expected = expectedSha256FromBody(b);
    if (expected.error) return reply.code(400).send({ error: expected.error });
    const resolved = await resolveAgentId(req, b.agentId);
    if ('status' in resolved) return reply.code(resolved.status).send({ error: resolved.error });
    const intent: RvnIntent = {
      id: randomUUID(),
      agentId: resolved.agentId,
      kind: 'issue_unique',
      assetName: name.toUpperCase(),
      qtyBaseUnits: '1',
      destination: toAddress,
      requestedAtMs: Date.now(),
      execParams: {
        ipfsHash: typeof b.ipfsHash === 'string' ? b.ipfsHash : undefined,
        expectedSha256: expected.value,
      },
    };
    return submit(intent, (walletNode, fromAddress) => executeIntent(walletNode, intent, fromAddress), reply);
  });

  /**
   * Issue a restricted asset (Ravencoin `$NAME`) with a verifier string,
   * policy-gated exactly like an issue (per-op cap, 24h issue budget,
   * approval threshold, destination allowlist) — except the name is
   * `$`-prefixed (the root may itself be a restricted sub-asset, e.g.
   * `$PARENT/CHILD`) and the asset-name pattern is applied to the name
   * after the leading `$`, so the default pattern denies every
   * restricted issue until the operator opts in with a pattern like
   * `^\$?[A-Z0-9._]{3,30}$`. The verifier string is a boolean expression
   * over `#QUALIFIER` tags (e.g. `#KYC & #ACCREDITED`) a transfer of
   * this asset must satisfy; it is carried on `execParams` and replayed
   * at approval time, so a held intent issues with the verifier it was
   * submitted with. The funding gate covers the 100 RVN restricted
   * issuance fee plus the estimated miner fee. Unknown verifier syntax
   * or a duplicate name fails at the node with a 502, like reissue's
   * unknown asset.
   */
  app.post('/v1/assets/issue-restricted', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const { name, qty, toAddress } = b;
    if (
      typeof name !== 'string' || !name ||
      typeof qty !== 'string' || !qty ||
      typeof toAddress !== 'string' || !toAddress
    ) {
      return reply.code(400).send({ error: 'name, qty and toAddress are required' });
    }
    if (!name.startsWith('$')) {
      return reply.code(400).send({
        error: "restricted asset names start with '$' (e.g. $MYCOIN); use /v1/assets/issue for a plain asset",
      });
    }
    if (b.verifierString !== undefined && typeof b.verifierString !== 'string') {
      return reply.code(400).send({ error: 'verifierString must be a string when given' });
    }
    const expected = expectedSha256FromBody(b);
    if (expected.error) return reply.code(400).send({ error: expected.error });
    const resolved = await resolveAgentId(req, b.agentId);
    if ('status' in resolved) return reply.code(resolved.status).send({ error: resolved.error });
    const intent: RvnIntent = {
      id: randomUUID(),
      agentId: resolved.agentId,
      kind: 'issue_restricted',
      assetName: name.toUpperCase(),
      qtyBaseUnits: qty,
      destination: toAddress,
      requestedAtMs: Date.now(),
      execParams: {
        units: b.units !== undefined ? Number(b.units) : 0,
        reissuable: !((b.reissuable as unknown) === false || b.reissuable === 'false'),
        ipfsHash: typeof b.ipfsHash === 'string' ? b.ipfsHash : undefined,
        verifierString:
          typeof b.verifierString === 'string' && b.verifierString ? b.verifierString.toUpperCase() : undefined,
        expectedSha256: expected.value,
      },
    };
    return submit(intent, (walletNode, fromAddress) => executeIntent(walletNode, intent, fromAddress), reply);
  });

  /**
   * Issue a qualifier asset (Ravencoin `#NAME`), policy-gated exactly
   * like an issue (per-op cap, 24h issue budget, approval threshold,
   * destination allowlist) — except the name is `#`-prefixed (the root
   * may itself be a sub-qualifier, e.g. `#PARENT/CHILD`) and the
   * asset-name pattern is applied to the name after the leading `#`, so
   * the default pattern matches the remainder and does not block a
   * qualifier issue by itself (the documented opt-in pattern is
   * `^#?[A-Z0-9._]{3,30}$`). The issued qualifier is recorded in the
   * mock's qualifier set, so `addTag` / `removeTag` can enforce that
   * the qualifier was actually issued. The funding gate covers the 1000
   * RVN qualifier issuance fee plus the estimated miner fee. A name
   * without `#` is a 400 (use `/v1/assets/issue` for a plain asset); a
   * malformed name or a duplicate name fails at the node with a 502,
   * like reissue's unknown asset.
   */
  app.post('/v1/assets/issue-qualifier', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const { name, qty, toAddress } = b;
    if (
      typeof name !== 'string' || !name ||
      typeof qty !== 'string' || !qty ||
      typeof toAddress !== 'string' || !toAddress
    ) {
      return reply.code(400).send({ error: 'name, qty and toAddress are required' });
    }
    if (!name.startsWith('#')) {
      return reply.code(400).send({
        error: "qualifier asset names start with '#' (e.g. #KYC); use /v1/assets/issue for a plain asset",
      });
    }
    const expected = expectedSha256FromBody(b);
    if (expected.error) return reply.code(400).send({ error: expected.error });
    const resolved = await resolveAgentId(req, b.agentId);
    if ('status' in resolved) return reply.code(resolved.status).send({ error: resolved.error });
    const intent: RvnIntent = {
      id: randomUUID(),
      agentId: resolved.agentId,
      kind: 'issue_qualifier',
      assetName: name.toUpperCase(),
      qtyBaseUnits: qty,
      destination: toAddress,
      requestedAtMs: Date.now(),
      execParams: {
        units: b.units !== undefined ? Number(b.units) : 0,
        reissuable: !((b.reissuable as unknown) === false || b.reissuable === 'false'),
        ipfsHash: typeof b.ipfsHash === 'string' ? b.ipfsHash : undefined,
        expectedSha256: expected.value,
      },
    };
    return submit(intent, (walletNode, fromAddress) => executeIntent(walletNode, intent, fromAddress), reply);
  });

  /**
   * Freeze an address for a restricted asset (v0.47.0): after this the
   * address can no longer send or receive that asset until it is
   * unfrozen. Policy-gated exactly
   * like a transfer (per-op transfer cap, transfer approval threshold,
   * destination allowlist) — the asset-name pattern is applied to the
   * name after the leading `$`, so the default pattern (which rejects
   * `$`) denies every freeze until the operator opts in with a pattern
   * like `^\$?[A-Z0-9._]{3,30}$`. The address is the freeze target, not
   * a funds destination — but it is still the intent's `destination`,
   * so the allowlist/blocked gates read it like a transfer's. A freeze
   * has no quantity: qty is fixed at 1 (omit it, or pass "1" — anything
   * else is a 400). Unknown or non-restricted asset, or an already-frozen
   * address: 502, like reissue's unknown asset.
   */
  app.post('/v1/assets/freeze', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const { name } = b;
    const address =
      typeof b.address === 'string' && b.address
        ? b.address
        : typeof b.toAddress === 'string' && b.toAddress
          ? b.toAddress
          : undefined;
    if (typeof name !== 'string' || !name || !address) {
      return reply.code(400).send({ error: 'name and address are required (toAddress accepted as an alias for address)' });
    }
    if (b.qty !== undefined && String(b.qty) !== '1') {
      return reply.code(400).send({ error: 'freeze has no quantity — qty must be 1 when given (and defaults to 1)' });
    }
    const resolved = await resolveAgentId(req, b.agentId);
    if ('status' in resolved) return reply.code(resolved.status).send({ error: resolved.error });
    const intent: RvnIntent = {
      id: randomUUID(),
      agentId: resolved.agentId,
      kind: 'freeze_asset_address',
      assetName: name.toUpperCase(),
      qtyBaseUnits: '1',
      destination: address,
      requestedAtMs: Date.now(),
    };
    return submit(intent, (walletNode, fromAddress) => executeIntent(walletNode, intent, fromAddress), reply);
  });

  /**
   * Unfreeze an address for a restricted asset (v0.48.0): the mirror of
   * the freeze route — after this the address can send or receive that
   * asset again. Policy-gated exactly like a freeze (and therefore like
   * a transfer): the asset-name pattern is applied to the name after the
   * leading `$`, the address is the intent's `destination` so the
   * allowlist/blocked gates read it like a transfer's, and qty is fixed
   * at 1. Unknown or non-restricted asset, or an address that is not
   * currently frozen: 502, like freeze's already-frozen refusal.
   */
  app.post('/v1/assets/unfreeze', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const { name } = b;
    const address =
      typeof b.address === 'string' && b.address
        ? b.address
        : typeof b.toAddress === 'string' && b.toAddress
          ? b.toAddress
          : undefined;
    if (typeof name !== 'string' || !name || !address) {
      return reply.code(400).send({ error: 'name and address are required (toAddress accepted as an alias for address)' });
    }
    if (b.qty !== undefined && String(b.qty) !== '1') {
      return reply.code(400).send({ error: 'unfreeze has no quantity — qty must be 1 when given (and defaults to 1)' });
    }
    const resolved = await resolveAgentId(req, b.agentId);
    if ('status' in resolved) return reply.code(resolved.status).send({ error: resolved.error });
    const intent: RvnIntent = {
      id: randomUUID(),
      agentId: resolved.agentId,
      kind: 'unfreeze_asset_address',
      assetName: name.toUpperCase(),
      qtyBaseUnits: '1',
      destination: address,
      requestedAtMs: Date.now(),
    };
    return submit(intent, (walletNode, fromAddress) => executeIntent(walletNode, intent, fromAddress), reply);
  });

  /**
   * Assign a qualifier tag to an address (v0.50.0): after this the
   * address holds the `#QUALIFIER` tag, so it can receive restricted
   * assets that require it. Policy-gated exactly like a freeze (and
   * therefore like a transfer): the asset-name pattern is applied to
   * the name after the leading `#`, the address is the intent's
   * `destination` so the allowlist/blocked gates read it like a
   * transfer's, and qty is fixed at 1. Unknown or malformed qualifier,
   * or an address that already holds the tag: 502, like freeze's
   * already-frozen refusal.
   */
  app.post('/v1/assets/add-tag', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const qualifier =
      typeof b.qualifier === 'string' && b.qualifier
        ? b.qualifier
        : typeof b.name === 'string' && b.name
          ? b.name
          : undefined;
    const address =
      typeof b.address === 'string' && b.address
        ? b.address
        : typeof b.toAddress === 'string' && b.toAddress
          ? b.toAddress
          : undefined;
    if (typeof qualifier !== 'string' || !qualifier || !address) {
      return reply.code(400).send({ error: 'qualifier and address are required (name accepted as an alias for qualifier, toAddress for address)' });
    }
    if (b.qty !== undefined && String(b.qty) !== '1') {
      return reply.code(400).send({ error: 'addtag has no quantity — qty must be 1 when given (and defaults to 1)' });
    }
    const resolved = await resolveAgentId(req, b.agentId);
    if ('status' in resolved) return reply.code(resolved.status).send({ error: resolved.error });
    const intent: RvnIntent = {
      id: randomUUID(),
      agentId: resolved.agentId,
      kind: 'add_tag',
      assetName: qualifier.toUpperCase(),
      qtyBaseUnits: '1',
      destination: address,
      requestedAtMs: Date.now(),
    };
    return submit(intent, (walletNode, fromAddress) => executeIntent(walletNode, intent, fromAddress), reply);
  });

  /**
   * Remove a qualifier tag from an address (v0.50.0): the mirror of
   * the add-tag route — after this the address no longer holds the
   * `#QUALIFIER` tag. Policy-gated exactly like an addtag (and
   * therefore like a transfer): the asset-name pattern is applied to
   * the name after the leading `#`, the address is the intent's
   * `destination` so the allowlist/blocked gates read it like a
   * transfer's, and qty is fixed at 1. Unknown or malformed qualifier,
   * or an address that does not currently hold the tag: 502, like
   * unfreeze's not-frozen refusal.
   */
  app.post('/v1/assets/remove-tag', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const qualifier =
      typeof b.qualifier === 'string' && b.qualifier
        ? b.qualifier
        : typeof b.name === 'string' && b.name
          ? b.name
          : undefined;
    const address =
      typeof b.address === 'string' && b.address
        ? b.address
        : typeof b.toAddress === 'string' && b.toAddress
          ? b.toAddress
          : undefined;
    if (typeof qualifier !== 'string' || !qualifier || !address) {
      return reply.code(400).send({ error: 'qualifier and address are required (name accepted as an alias for qualifier, toAddress for address)' });
    }
    if (b.qty !== undefined && String(b.qty) !== '1') {
      return reply.code(400).send({ error: 'removetag has no quantity — qty must be 1 when given (and defaults to 1)' });
    }
    const resolved = await resolveAgentId(req, b.agentId);
    if ('status' in resolved) return reply.code(resolved.status).send({ error: resolved.error });
    const intent: RvnIntent = {
      id: randomUUID(),
      agentId: resolved.agentId,
      kind: 'remove_tag',
      assetName: qualifier.toUpperCase(),
      qtyBaseUnits: '1',
      destination: address,
      requestedAtMs: Date.now(),
    };
    return submit(intent, (walletNode, fromAddress) => executeIntent(walletNode, intent, fromAddress), reply);
  });

  /**
   * Qualifier tag checks (v0.49.0): read-only views over the
   * chain-global tag assignments — which `#QUALIFIER` tags an address
   * holds, whether it holds one, and which addresses hold one. An
   * address holding a qualifier tag is allowed to receive restricted
   * assets that require it, so these are the checks a monitoring agent
   * runs before (or after) a restricted transfer. Read-only — the
   * reads write nothing (no intents, no audit entries), so polling
   * them cannot change what the next submit sees. A node that cannot
   * answer is a 502, like the balances read. GETs, so a `read`-scope
   * key suffices under auth. Qualifier names are uppercased like asset
   * names; the assignment verbs (addtag / removetag) are the v0.50.0
   * POST routes above.
   */
  app.get('/v1/assets/tags/:address', async (req, reply) => {
    const { address } = req.params as { address: string };
    if (!address) return reply.code(400).send({ error: 'address is required' });
    try {
      const tags = await node.listTagsForAddress(address);
      return { address, tags };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.code(502).send({ error: `node tag read failed: ${message}` });
    }
  });

  app.get('/v1/assets/check-tag', async (req, reply) => {
    const q = (req.query ?? {}) as Record<string, unknown>;
    const address = typeof q.address === 'string' && q.address ? q.address : undefined;
    const qualifier =
      typeof q.qualifier === 'string' && q.qualifier ? q.qualifier.toUpperCase() : undefined;
    if (!address || !qualifier) {
      return reply.code(400).send({ error: 'address and qualifier query parameters are required' });
    }
    try {
      const tagged = await node.checkTag(qualifier, address);
      return { address, qualifier, tagged };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.code(502).send({ error: `node tag read failed: ${message}` });
    }
  });

  app.get('/v1/assets/addresses-for-tag', async (req, reply) => {
    const q = (req.query ?? {}) as Record<string, unknown>;
    const qualifier =
      typeof q.qualifier === 'string' && q.qualifier ? q.qualifier.toUpperCase() : undefined;
    if (!qualifier) {
      return reply.code(400).send({ error: 'qualifier query parameter is required' });
    }
    try {
      const addresses = await node.listAddressesForTag(qualifier);
      return { qualifier, addresses };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.code(502).send({ error: `node tag read failed: ${message}` });
    }
  });

  app.post('/v1/assets/transfer', async (req, reply) => {
    const b = req.body as Record<string, string>;
    if (!b.assetName || !b.qty || !b.destination) {
      return reply.code(400).send({ error: 'assetName, qty and destination are required' });
    }
    const resolved = await resolveAgentId(req, b.agentId);
    if ('status' in resolved) return reply.code(resolved.status).send({ error: resolved.error });
    const intent: RvnIntent = {
      id: randomUUID(),
      agentId: resolved.agentId,
      kind: 'transfer_asset',
      assetName: String(b.assetName).toUpperCase(),
      qtyBaseUnits: String(b.qty),
      destination: String(b.destination),
      requestedAtMs: Date.now(),
    };
    return submit(intent, (walletNode, fromAddress) => executeIntent(walletNode, intent, fromAddress), reply);
  });

  app.get('/v1/assets', async (req) => {
    const q = req.query as { pattern?: string };
    return { assets: await node.listAssets(q.pattern ?? '*') };
  });

  app.get('/v1/assets/:name', async (req, reply) => {
    const { name } = req.params as { name: string };
    const asset = await node.getAssetData(name);
    if (!asset) return reply.code(404).send({ error: 'unknown asset' });
    return asset;
  });

  /**
   * Agent Asset Registry explorer (v0.46.0, spec §6): read-only routes
   * over the indexed DB (src/registry/), never the live node — a search
   * answers from SQLite, so the explorer works offline on a seeded DB.
   * The index itself is built by the indexer CLI (`pnpm registry:index`
   * against a live node) or the seed script (`pnpm registry:seed`).
   * GETs, so a per-agent key needs only the 'read' scope when auth is on.
   */
  app.get('/v1/registry', async (_req, reply) => {
    return reply.type('text/html; charset=utf-8').send(renderRegistryExplorerHtml());
  });

  app.get('/v1/registry/assets', async (req, reply) => {
    const q = (req.query ?? {}) as Record<string, unknown>;
    const evalMin = q.eval_min === undefined ? undefined : Number(q.eval_min);
    if (evalMin !== undefined && (!Number.isFinite(evalMin) || evalMin < 0 || evalMin > 1)) {
      return reply.code(400).send({ error: 'eval_min must be a number in [0, 1]' });
    }
    const limit = q.limit === undefined ? undefined : Number(q.limit);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      return reply.code(400).send({ error: 'limit must be a positive integer' });
    }
    const assets = registry.search({
      kind: typeof q.kind === 'string' && q.kind ? q.kind : undefined,
      agent: typeof q.agent === 'string' && q.agent ? q.agent : undefined,
      baseModel: typeof q.base_model === 'string' && q.base_model ? q.base_model : undefined,
      evalMin,
      nameContains: typeof q.name === 'string' && q.name ? q.name : undefined,
      limit,
    });
    return { assets, count: assets.length };
  });

  app.get('/v1/registry/assets/:name', async (req, reply) => {
    const { name } = req.params as { name: string };
    const asset = registry.get(name);
    if (!asset) return reply.code(404).send({ error: 'unknown asset' });
    return asset;
  });

  app.get('/v1/registry/verify', async (req, reply) => {
    const q = (req.query ?? {}) as Record<string, unknown>;
    const assetName = typeof q.asset === 'string' && q.asset ? q.asset : '';
    const supplied = typeof q.sha256 === 'string' && q.sha256 ? q.sha256 : '';
    if (!assetName || !supplied) {
      return reply.code(400).send({ error: 'asset and sha256 are required' });
    }
    const stored = registry.get(assetName);
    if (!stored) {
      return reply.code(404).send({
        asset: assetName.toUpperCase(),
        storedSha256: null,
        suppliedSha256: supplied.toLowerCase(),
        result: 'unverifiable',
        reason: 'asset is not in the registry index',
      });
    }
    const storedSha = stored.metadata?.sha256 ?? null;
    if (!storedSha) {
      return {
        asset: stored.name,
        storedSha256: null,
        suppliedSha256: supplied.toLowerCase(),
        result: 'unverifiable',
        reason:
          stored.metadataStatus === 'unverifiable'
            ? 'asset metadata could not be verified (no ipfs hash or fetch failed)'
            : 'asset metadata carries no sha256',
        evalTrusted: stored.evalTrusted,
      };
    }
    const match = storedSha.toLowerCase() === supplied.toLowerCase();
    return {
      asset: stored.name,
      storedSha256: storedSha.toLowerCase(),
      suppliedSha256: supplied.toLowerCase(),
      result: match ? 'match' : 'mismatch',
      reason: match
        ? 'supplied sha256 equals the sha256 in the indexed metadata'
        : 'supplied sha256 differs from the sha256 in the indexed metadata',
      evalTrusted: stored.evalTrusted,
    };
  });

  app.get('/v1/registry/agents/:agentId/assets', async (req) => {
    const { agentId } = req.params as { agentId: string };
    const assets = registry.assetsForAgent(agentId);
    return { agentId, assets, count: assets.length };
  });

  app.post('/v1/intents/:id/approve', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as Record<string, string>;
    const { status, body: out } = await resolveApproval(id, 'approve', body.approver ?? 'human');
    return reply.code(status).send(out);
  });

  app.post('/v1/intents/:id/deny', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as Record<string, string>;
    const { status, body: out } = await resolveApproval(id, 'deny', body.approver ?? 'human');
    return reply.code(status).send(out);
  });

  /**
   * Dry-run an intent through the policy engine. Returns the decision the
   * policy WOULD make, without persisting the intent, recording issue spend,
   * appending to the audit chain, notifying approvers, or executing anything.
   * The returned decision id refers to nothing stored — approving it 404s.
   *
   * Balance-aware (v0.36.0): when the policy decision is ALLOW, the wallet
   * balance is also checked (read-only node lookups — a transfer needs the
   * wallet to hold qty of the asset plus enough RVN for the estimated miner
   * fee, a supply-creating op needs enough RVN for the issuance fee plus
   * the estimated miner fee, v0.39.0). An ALLOW the wallet cannot fund is reported as
   * DENY with INSUFFICIENT_ASSET_BALANCE / INSUFFICIENT_RVN_BALANCE, and
   * the `funding` object carries the requirement and the balance seen, so
   * agents stop submitting doomed intents. A policy DENY or hold is
   * reported as-is — the funding check runs only on ALLOW — and a node
   * that cannot answer leaves the ALLOW untouched (`funded: null`).
   *
   * IPFS metadata (v0.53.0): when a gateway is configured
   * (`RVN_IPFS_GATEWAY_URL`) and the intent carries an ipfs hash
   * (issue / reissue / sub-asset / unique, via `ipfsHash` /
   * `newIpfsHash`), the hash is verified to resolve through the
   * gateway — and, when `expectedSha256` is given, the fetched content
   * is hashed and compared. A dead hash (gateway 404) or a digest
   * mismatch turns the ALLOW into a DENY with
   * IPFS_METADATA_UNRESOLVABLE / IPFS_METADATA_MISMATCH, and the
   * `metadata` object carries the verdict; a gateway that cannot answer
   * leaves the ALLOW untouched (`verified: null`). With no gateway
   * configured the check never runs and no `metadata` object appears.
   *
   * Body: { op: 'issue'|'transfer'|'reissue'|'subasset'|'unique'|'restricted'|'qualifier'|'freeze'|'unfreeze'|'addtag'|'removetag', agentId?,
   *         assetName|name, qty, destination|toAddress }. Quantities are
   * base-unit decimal strings, like the rest of the API. Reissue,
   * sub-asset, and unique-asset issuance are simulated like an issue (same
   * caps/budget/thresholds); the node-level "asset exists" checks are not run.
   * For op:'unique' the qty is normalized to '1' when omitted or '1' (a
   * unique asset is a singleton); any other qty is a 400. For op:'freeze',
   * op:'unfreeze', op:'addtag', and op:'removetag' the qty is normalized
   * the same way (a freeze / unfreeze / tag assignment has no quantity)
   * and the asset-name pattern is applied to the name after the leading
   * `$` (freeze / unfreeze) or `#` (addtag / removetag).
   */
  app.post('/v1/intents/simulate', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, string>;
    const op = b.op;
    if (op !== 'issue' && op !== 'transfer' && op !== 'reissue' && op !== 'subasset' && op !== 'unique' && op !== 'restricted' && op !== 'qualifier' && op !== 'freeze' && op !== 'unfreeze' && op !== 'addtag' && op !== 'removetag') {
      return reply.code(400).send({ error: "op must be 'issue', 'transfer', 'reissue', 'subasset', 'unique', 'restricted', 'qualifier', 'freeze', 'unfreeze', 'addtag' or 'removetag'" });
    }
    const assetName = String(b.assetName ?? b.name ?? '').toUpperCase();
    const destination = String(b.destination ?? b.toAddress ?? '');
    // Unique assets are singletons, and a freeze / unfreeze / tag
    // assignment has no quantity: qty defaults to '1' for all five;
    // anything else is a 400.
    const qty = op === 'unique' || op === 'freeze' || op === 'unfreeze' || op === 'addtag' || op === 'removetag' ? (b.qty === undefined ? '1' : b.qty) : b.qty;
    if ((op === 'unique' || op === 'freeze' || op === 'unfreeze' || op === 'addtag' || op === 'removetag') && String(qty) !== '1') {
      return reply.code(400).send({ error: `op '${op}' has a fixed qty of 1 — qty must be 1 when given (and defaults to 1)` });
    }
    if (!assetName || !qty || !destination) {
      return reply
        .code(400)
        .send({ error: 'assetName, qty and destination are required (name and toAddress accepted as aliases)' });
    }
    try {
      BigInt(qty);
    } catch {
      return reply.code(400).send({ error: 'qty must be an integer decimal string in base units' });
    }
    const resolved = await resolveAgentId(req, b.agentId);
    if ('status' in resolved) return reply.code(resolved.status).send({ error: resolved.error });
    // IPFS metadata (v0.53.0): a reissue verifies its new hash, every
    // other hash-carrying op its ipfsHash; the expected digest rides
    // execParams so the check can compare the fetched content.
    const expected = expectedSha256FromBody(b);
    if (expected.error) return reply.code(400).send({ error: expected.error });
    const simIpfsHash =
      op === 'reissue'
        ? (typeof b.newIpfsHash === 'string' && b.newIpfsHash ? b.newIpfsHash : undefined)
        : (typeof b.ipfsHash === 'string' && b.ipfsHash ? b.ipfsHash : undefined);
    // A restricted simulation carries the verifier string the issue
    // would record, so the simulated intent has the same shape as a
    // real one (it is never executed, so the string is not validated
    // here — the node validates it at execution time).
    const simVerifier =
      op === 'restricted' && typeof b.verifierString === 'string' && b.verifierString
        ? b.verifierString.toUpperCase()
        : undefined;
    const intent: RvnIntent = {
      id: `sim-${randomUUID()}`,
      agentId: resolved.agentId,
      kind:
        op === 'issue' ? 'issue_asset'
        : op === 'reissue' ? 'reissue_asset'
        : op === 'subasset' ? 'issue_subasset'
        : op === 'unique' ? 'issue_unique'
        : op === 'restricted' ? 'issue_restricted'
        : op === 'qualifier' ? 'issue_qualifier'
        : op === 'freeze' ? 'freeze_asset_address'
        : op === 'unfreeze' ? 'unfreeze_asset_address'
        : op === 'addtag' ? 'add_tag'
        : op === 'removetag' ? 'remove_tag'
        : 'transfer_asset',
      assetName,
      qtyBaseUnits: String(qty),
      destination,
      requestedAtMs: Date.now(),
      ...(simIpfsHash !== undefined || expected.value !== undefined || simVerifier !== undefined
        ? {
            execParams: {
              ...(op === 'reissue' ? { newIpfsHash: simIpfsHash } : { ipfsHash: simIpfsHash }),
              ...(simVerifier !== undefined ? { verifierString: simVerifier } : {}),
              expectedSha256: expected.value,
            },
          }
        : {}),
    };
    // Deliberately pure: no intents.set, no decisions.set, no ledger writes,
    // no audit entries, no approver notifications, no node calls.
    // History is read-only here: a simulation runs the same anomaly gate
    // as a real submit but never enters the baseline itself. The rate
    // limit is peeked, not consumed: a simulation reports the DENY it
    // would get from an exhausted bucket without spending a token.
    const simPolicy = await policyFor(intent.agentId);
    const simNow = Date.now();
    if (!rateLimitWouldAllow(intent.agentId, intent.kind, simPolicy, simNow)) {
      return {
        simulated: true,
        decision: {
          intentId: intent.id,
          agentId: intent.agentId,
          kind: 'DENY',
          reasonCodes: ['RATE_LIMIT_EXCEEDED'],
          decidedAtMs: simNow,
          expiresAtMs: simNow + simPolicy.decisionTtlSeconds * 1000,
        },
        note: 'dry run — no intent stored, no spend recorded, no audit entry, nothing executed, no rate-limit token spent',
      };
    }
    const decision = await evaluateIntent(
      intent,
      simPolicy,
      store.ledger,
      simNow,
      await store.intents.history(intent.agentId),
    );
    // Balance-aware (v0.36.0): a policy ALLOW the wallet cannot fund is
    // a DENY, not an ALLOW — checked here, after the policy engine, so
    // the funding verdict never masks a policy DENY or hold, and only
    // with read-only balance lookups (no state moves anywhere).
    if (decision.kind !== 'ALLOW') {
      return {
        simulated: true,
        decision,
        note: 'dry run — no intent stored, no spend recorded, no audit entry, nothing executed',
      };
    }
    // Balance-aware (v0.36.0): a policy ALLOW the wallet cannot fund is
    // a DENY, not an ALLOW — checked here, after the policy engine, so
    // the funding verdict never masks a policy DENY or hold, and only
    // with read-only balance lookups (no state moves anywhere). The
    // check reads the agent's wallet address when one is already
    // tracked (v0.41.0) and its ravend wallet when one is already
    // loaded (v0.43.0); it never provisions either — a simulation must
    // not create persistent state — so an agent with no wallet yet is
    // checked against the wallet-wide balance. Provision the address
    // first (GET /v1/wallet/address/:agentId) for an exact prediction.
    let walletAddress: string | undefined;
    try {
      walletAddress = await getWalletAddress(store, intent.agentId);
    } catch (err) {
      app.log.warn({ err, agentId: intent.agentId }, 'per-agent wallet address read failed — simulate falls back to the wallet-wide balance');
    }
    const walletNode = await getAgentWallet(node, intent.agentId);
    const funding = await checkFunding(intent, walletNode, walletAddress);
    // IPFS metadata (v0.53.0): a policy ALLOW whose ipfs hash does not
    // resolve through the configured gateway (or whose fetched content
    // misses the expected sha256) is a DENY, not an ALLOW — checked
    // here, after the funding check, so the metadata verdict never masks
    // a policy DENY, a hold, or an unfunded ALLOW, and only with a
    // read-only gateway GET. A gateway that cannot answer leaves the
    // ALLOW untouched (verified: null).
    let metadata: IpfsMetadataCheck | undefined;
    let finalDecision = applyFunding(decision, funding);
    if (finalDecision.kind === 'ALLOW' && ipfs.enabled && ipfsHashFor(intent) !== undefined) {
      metadata = await checkIpfsMetadata(intent, ipfs);
      finalDecision = applyIpfsMetadataCheck(finalDecision, metadata);
    }
    // Restricted-tag gate (v0.57.0): a simulated restricted transfer to
    // an address whose tags do not satisfy the verifier reports the DENY
    // it would get, with the tagCheck object — read-only node lookups,
    // like funding. A node that cannot answer leaves the ALLOW untouched
    // (satisfied: null).
    let tagCheck: RestrictedTagCheck | undefined;
    if (finalDecision.kind === 'ALLOW' && isRestrictedTransfer(intent)) {
      tagCheck = await checkRestrictedTags(intent, node);
      finalDecision = applyRestrictedTagCheck(finalDecision, tagCheck);
    }
    return {
      simulated: true,
      decision: finalDecision,
      funding,
      ...(metadata !== undefined ? { metadata } : {}),
      ...(tagCheck !== undefined ? { tagCheck } : {}),
      note: 'dry run — no intent stored, no spend recorded, no audit entry, nothing executed; wallet balance checked (read-only)',
    };
  });

  /**
   * Telegram webhook: receives callback queries when the owner taps the
   * Approve/Deny buttons on a hold notification. The secret header check
   * (when TELEGRAM_WEBHOOK_SECRET is set) proves the update came from
   * Telegram. The webhook always answers 200 so Telegram never retries; the
   * human outcome is surfaced through answerCallbackQuery and by editing the
   * hold message in place.
   */
  app.post('/v1/telegram/webhook', async (req, reply) => {
    if (WEBHOOK_SECRET) {
      const got = req.headers['x-telegram-bot-api-secret-token'];
      if (got !== WEBHOOK_SECRET) {
        return reply.code(403).send({ error: 'bad webhook secret' });
      }
    }
    const update = (req.body ?? {}) as TelegramUpdate;
    const cq = update.callback_query;
    if (!cq) return { ok: true, ignored: 'not a callback query' };

    const fromName = cq.from?.first_name ?? cq.from?.username ?? 'telegram';
    const approver = `telegram:${fromName}`;

    const answer = async (text: string): Promise<void> => {
      if (!telegramApi) {
        app.log.warn('telegram webhook: no bot token configured, cannot answer callback');
        return;
      }
      try {
        await telegramApi.answerCallbackQuery(cq.id, text);
      } catch (err) {
        app.log.warn({ err }, 'telegram answerCallbackQuery failed');
      }
    };

    const parsed = parseCallbackData(cq.data ?? '');
    if (!parsed) {
      await answer('Unknown action — tap the Approve/Deny buttons on a fresh hold message.');
      return { ok: true };
    }
    const { status, body } = await resolveApproval(parsed.intentId, parsed.action, approver);
    const intent = (body as { intent?: RvnIntent }).intent;
    const summary =
      status === 200 && parsed.action === 'approve'
        ? `Approved — txid ${(body as { txid?: string }).txid}`
        : status === 202
          ? // Quorum hold: this tap counted, but more approvers are needed —
            // the hold message stays up (only a 200 edits it) and the toast
            // reports the count.
            `Approval ${(body as { approvalsReceived?: number }).approvalsReceived}/${(body as { approvalsRequired?: number }).approvalsRequired} recorded — waiting for more approvers`
          : status === 200
            ? 'Denied — the intent will not execute'
            : `Not resolved: ${(body as { error?: string }).error ?? `status ${status}`}`;
    await answer(summary);

    if (status === 200 && telegramApi && intent && cq.message) {
      const resolvedDecision = await store.intents.getDecision(parsed.intentId);
      try {
        await telegramApi.editMessageText(
          cq.message.chat.id,
          cq.message.message_id,
          formatResolvedMessage(
            intent,
            resolvedDecision!,
            parsed.action,
            approver,
            (body as { txid?: string }).txid,
          ),
        );
      } catch (err) {
        app.log.warn({ err }, 'telegram editMessageText failed');
      }
    }
    return { ok: true };
  });

  /**
   * Intent history query (v0.59.0): past intents with their stored
   * decisions, newest first, so "what did this agent do yesterday" is
   * one read instead of an audit-log scrape. Filters (all optional,
   * combined with AND): `agentId`, `kind` (intent kind), `decision`
   * (ALLOW / REQUIRE_APPROVAL / DENY — the stored decision's kind, so a
   * hold later approved reads ALLOW and a denied hold reads DENY),
   * `since` / `until` (inclusive bounds on the intent's
   * requestedAtMs, each either epoch ms or an ISO 8601 date/time), and
   * `limit` (default 50, clamped to max 500). An unknown kind/decision,
   * an unparseable since/until, a since after until, or a non-positive
   * / non-integer limit is a 400 — a typo'd filter must never silently
   * widen the result. Read-only: listing writes nothing and never
   * touches the audit chain. Under auth a per-agent key queries only
   * its own agent (omitted agentId defaults to it; another agent is a
   * 403, audited like the other agent bindings); the operator (and
   * auth-off) may query any agent, or all of them by omitting agentId.
   * A GET, so a read-scope key may use it.
   */
  app.get('/v1/intents', async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const bad = (error: string) => reply.code(400).send({ error });
    // A repeated parameter arrives as an array; every filter here is a
    // single value, so anything but a string is malformed.
    for (const name of ['agentId', 'kind', 'decision', 'since', 'until', 'limit']) {
      if (q[name] !== undefined && typeof q[name] !== 'string') {
        return bad(`${name} must be a single value`);
      }
    }
    const agentParam = q.agentId as string | undefined;
    if (agentParam !== undefined && !agentParam) return bad('agentId must not be empty');
    const INTENT_KINDS: IntentKind[] = [
      'issue_asset', 'transfer_asset', 'reissue_asset', 'issue_subasset',
      'issue_unique', 'issue_restricted', 'issue_qualifier',
      'freeze_asset_address', 'unfreeze_asset_address', 'add_tag', 'remove_tag',
    ];
    const kind = q.kind as string | undefined;
    if (kind !== undefined && !INTENT_KINDS.includes(kind as IntentKind)) {
      return bad(`unknown kind '${kind}' (expected one of ${INTENT_KINDS.join(', ')})`);
    }
    const DECISION_KINDS: DecisionKind[] = ['ALLOW', 'REQUIRE_APPROVAL', 'DENY'];
    const decision = q.decision as string | undefined;
    if (decision !== undefined && !DECISION_KINDS.includes(decision as DecisionKind)) {
      return bad(`unknown decision '${decision}' (expected one of ${DECISION_KINDS.join(', ')})`);
    }
    // since/until: epoch ms (digits only) or ISO 8601. The ISO shape is
    // checked before Date.parse so loose strings Date.parse happens to
    // accept ('tomorrow', 'Dec 13') stay 400s; a date-only value reads
    // as UTC midnight, a date-time without an offset as local time —
    // pass an offset (Z) to be unambiguous.
    const parseWhen = (value: string): number | undefined => {
      if (/^\d+$/.test(value)) {
        const ms = Number(value);
        return Number.isSafeInteger(ms) ? ms : undefined;
      }
      if (/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(value)) {
        const ms = Date.parse(value);
        return Number.isFinite(ms) ? ms : undefined;
      }
      return undefined;
    };
    let sinceMs: number | undefined;
    let untilMs: number | undefined;
    if (q.since !== undefined) {
      sinceMs = parseWhen(q.since as string);
      if (sinceMs === undefined) return bad('since must be epoch ms or an ISO 8601 date/time');
    }
    if (q.until !== undefined) {
      untilMs = parseWhen(q.until as string);
      if (untilMs === undefined) return bad('until must be epoch ms or an ISO 8601 date/time');
    }
    if (sinceMs !== undefined && untilMs !== undefined && sinceMs > untilMs) {
      return bad('since must not be after until');
    }
    let limit = 50;
    if (q.limit !== undefined) {
      if (!/^\d+$/.test(q.limit as string) || Number(q.limit) < 1) {
        return bad('limit must be a positive integer (default 50, max 500)');
      }
      limit = Math.min(Number(q.limit), 500);
    }
    // Per-agent binding: a non-operator key defaults to its own agent
    // and cannot name another (403, audited); the operator may name
    // any agent or none (all agents).
    const identity = authOf(req);
    let agentId = agentParam;
    if (!identity.operator) {
      if (agentId === undefined) {
        agentId = identity.agentId;
      } else {
        const forbidden = await checkAgentParam(req, agentId);
        if (forbidden) return reply.code(403).send({ error: forbidden });
      }
    }
    const intents = await store.intents.query({
      ...(agentId !== undefined ? { agentId } : {}),
      ...(kind !== undefined ? { kind: kind as IntentKind } : {}),
      ...(decision !== undefined ? { decision: decision as DecisionKind } : {}),
      ...(sinceMs !== undefined ? { sinceMs } : {}),
      ...(untilMs !== undefined ? { untilMs } : {}),
      limit,
    });
    return { intents, count: intents.length };
  });

  app.get('/v1/intents/pending', async () => {
    const pending = await store.intents.pending();
    return { pending };
  });

  /**
   * Rate-limit stats for one agent (read-only: the snapshot never spends
   * a token and never advances the bucket's clock, so polling it can
   * neither throttle nor un-throttle the agent). Agents without a
   * rate-limit pair report { limited: false }; a fresh limited agent
   * reports a full bucket. Per-kind buckets (v0.21.0) are reported under
   * `kinds`, keyed by intent kind, for every kind the policy limits —
   * including when there is no agent-wide bucket at all.
   */
  app.get('/v1/ratelimit/:agentId', async (req, reply) => {
    const { agentId } = req.params as { agentId: string };
    const forbidden = await checkAgentParam(req, agentId);
    if (forbidden) return reply.code(403).send({ error: forbidden });
    const policy = await policyFor(agentId);
    const config = rateLimitFromPolicy(policy);
    const kindLimits = rateLimitsPerKindFromPolicy(policy);
    const kinds: Record<string, ReturnType<TokenBucket['snapshot']>> = {};
    for (const [kind, kindConfig] of Object.entries(kindLimits)) {
      kinds[kind] = rateLimiter.snapshot(rateLimitKindKey(agentId, kind as RvnIntent['kind']), kindConfig);
    }
    if (!config && Object.keys(kinds).length === 0) return { agentId, limited: false, kinds };
    if (!config) return { agentId, limited: true, kinds };
    return { agentId, limited: true, ...rateLimiter.snapshot(agentId, config), kinds };
  });

  /**
   * Anomaly stats for one agent (read-only, v0.22.0): how many anomaly
   * holds the gate raised over a recent window, broken down by signal,
   * plus the thresholds currently in force — so the hold-not-deny gate
   * is observable without scraping the audit log.
   *
   * A hold counts when the intent's stored decision carries
   * ANOMALY_SUSPECTED: that covers holds still waiting, holds denied by
   * the owner, and holds approved while the signal still fired at
   * re-evaluation. A hold whose re-evaluation no longer flags (thresholds
   * moved, baseline shifted) is not counted — the stats describe
   * decisions as recorded, not a re-run. The per-signal split re-runs
   * the detector over each counted intent against the history that
   * preceded it, under the agent's CURRENT thresholds, so the split can
   * differ from the thresholds in force when the hold was raised; the
   * thresholds in the response say which ones were used.
   *
   * `windowHours` (query, default 24, clamped to 1..168) bounds the
   * window; history is capped at the store's 200 most recent intents.
   */
  app.get('/v1/anomaly/:agentId', async (req, reply) => {
    const { agentId } = req.params as { agentId: string };
    const forbidden = await checkAgentParam(req, agentId);
    if (forbidden) return reply.code(403).send({ error: forbidden });
    const q = req.query as { windowHours?: string };
    const parsedWindow = Number(q.windowHours);
    const windowHours =
      Number.isFinite(parsedWindow) && parsedWindow >= 1 && parsedWindow <= 168
        ? Math.floor(parsedWindow)
        : 24;
    const policy = await policyFor(agentId);
    const config = anomalyConfigFromPolicy(policy);
    const nowMs = Date.now();
    const windowStartMs = nowMs - windowHours * 60 * 60 * 1000;
    const history = await store.intents.history(agentId);
    const inWindow = history.filter((h) => h.requestedAtMs >= windowStartMs);
    const bySignal: Record<AnomalySignal, number> = {
      QTY_OUTLIER: 0,
      FIRST_SEEN_DESTINATION_BURST: 0,
    };
    let anomalyHolds = 0;
    for (const intent of inWindow) {
      const decision = await store.intents.getDecision(intent.id);
      if (!decision || !decision.reasonCodes.includes('ANOMALY_SUSPECTED')) continue;
      anomalyHolds++;
      // Attribute the signals: re-run the detector as of the intent's
      // own submit time, against the full history (which the detector
      // filters to priors itself), under the current thresholds.
      for (const signal of detectAnomalies(intent, history, intent.requestedAtMs, config)) {
        bySignal[signal]++;
      }
    }
    const pending = await store.intents.pending(nowMs);
    const anomalyHoldsPending = pending.filter(
      (p) => p.intent.agentId === agentId && p.decision.reasonCodes.includes('ANOMALY_SUSPECTED'),
    ).length;
    return {
      agentId,
      windowHours,
      intentsInWindow: inWindow.length,
      anomalyHolds,
      anomalyHoldsPending,
      bySignal,
      thresholds: {
        qtyMultiple: Number(config.qtyMultiple),
        minHistory: config.minHistory,
        burstWindowSeconds: config.burstWindowMs / 1000,
        burstMinCount: config.burstMinCount,
      },
    };
  });

  app.get('/v1/audit', async (req) => {
    const q = req.query as { limit?: string };
    // `oldest` (v0.68.0) is the retained chain's first entry — the anchor
    // an archive's continuity proof checks (its seq must be the archive's
    // lastSeq + 1 and its prevHash the archive head hash) without shipping
    // the whole retained chain. Null when the chain is empty.
    return {
      chainValid: (await store.audit.verify()) === -1,
      entries: await store.audit.tail(Number(q.limit ?? 50)),
      oldest: (await store.audit.oldest()) ?? null,
    };
  });

  /**
   * Archive + prune the audit chain (retention, v0.24.0): export every
   * entry older than the cutoff to a JSON archive file with a
   * chain-verification proof, then prune the archived entries from the
   * live chain. The newest entry is always kept as the chain anchor, so
   * the retained chain stays verifiable — its oldest entry links to the
   * archive's head hash (verifyContinuity), and the full history
   * (archive + retained chain) verifies end to end across the boundary.
   *
   * Body: { beforeMs? } — epoch-ms cutoff; omitted means "older than the
   * retention policy" (RVN_AUDIT_RETENTION_DAYS, default 90 days). At most
   * MAX_ARCHIVE_ENTRIES are archived per call (moreMayRemain says to call
   * again). The archive file is written before anything is pruned, so a
   * failed write prunes nothing; a broken chain refuses with 500 instead
   * of archiving history away. The proof is recorded in-chain as an
   * AUDIT_ARCHIVED entry (firstSeq/lastSeq/headHash/archiveFile).
   */
  app.post('/v1/audit/archive', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    let cutoffMs: number;
    if (b.beforeMs === undefined) {
      cutoffMs = Date.now() - retention.retentionDays * 24 * 3600 * 1000;
    } else if (typeof b.beforeMs === 'number' && Number.isFinite(b.beforeMs)) {
      cutoffMs = b.beforeMs;
    } else {
      return reply.code(400).send({ error: 'beforeMs must be a number (epoch ms)' });
    }
    const newest = (await store.audit.tail(1))[0];
    if (!newest) {
      return { archived: false, entries: 0, cutoffMs, reason: 'audit chain is empty' };
    }
    const fetched = await store.audit.beforeMs(cutoffMs, MAX_ARCHIVE_ENTRIES + 1);
    const candidates = fetched.filter((e) => e.seq < newest.seq);
    if (candidates.length === 0) {
      return {
        archived: false,
        entries: 0,
        cutoffMs,
        reason: 'no entries older than the cutoff (the newest entry is always kept as the chain anchor)',
      };
    }
    const moreMayRemain = candidates.length > MAX_ARCHIVE_ENTRIES;
    const batch = candidates.slice(0, MAX_ARCHIVE_ENTRIES);
    let archive: AuditArchive;
    try {
      archive = buildArchive(batch);
    } catch (err) {
      app.log.error({ err }, 'audit archive refused: chain broken');
      return reply
        .code(500)
        .send({ error: `audit chain is broken, refusing to archive: ${(err as Error).message}` });
    }
    const fileName = `audit-archive-${archive.firstSeq}-${archive.lastSeq}.json`;
    try {
      await mkdir(retention.archiveDir, { recursive: true });
      await writeFile(join(retention.archiveDir, fileName), `${JSON.stringify(archive, null, 2)}\n`, 'utf8');
    } catch (err) {
      app.log.error({ err }, 'audit archive file write failed');
      return reply.code(500).send({ error: `could not write archive file: ${(err as Error).message}` });
    }
    // Entries appended concurrently get a seq above lastSeq, so they
    // survive this prune and are picked up by the next archive run —
    // nothing is pruned that the archive does not contain.
    const pruned = await store.audit.prune(archive.lastSeq + 1);
    const retainedOldest = await store.audit.oldest();
    const continuityOk = verifyContinuity(archive, retainedOldest ? [retainedOldest] : []);
    if (!continuityOk) {
      app.log.error('audit archive continuity check failed after prune');
    }
    await store.audit.append('AUDIT_ARCHIVED', 'audit-archive', 'operator', {
      firstSeq: archive.firstSeq,
      lastSeq: archive.lastSeq,
      entries: batch.length,
      headHash: archive.headHash,
      archiveFile: fileName,
      pruned,
      continuityOk,
    });
    return {
      archived: true,
      entries: batch.length,
      firstSeq: archive.firstSeq,
      lastSeq: archive.lastSeq,
      headHash: archive.headHash,
      archiveFile: fileName,
      archiveDir: retention.archiveDir,
      pruned,
      continuityOk,
      moreMayRemain,
      cutoffMs,
    };
  });

  /**
   * Webhook dead letters (v0.58.0): deliveries that exhausted their
   * retries, persisted with their exact payload so a missed decision or
   * execution event can be recovered once the endpoint is back. The list
   * is pending letters newest first (`?includeResolved=true` also shows
   * letters a replay already landed, `?limit=` caps the rows, default
   * 50, max 500). Under auth a per-agent key sees and replays only its
   * own agent's letters; the operator sees all. Read-only: listing
   * writes nothing.
   */
  app.get('/v1/webhooks/dead-letters', async (req) => {
    const q = req.query as { limit?: string; includeResolved?: string };
    const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 500);
    const includeResolved = q.includeResolved === 'true';
    const identity = authOf(req);
    const letters = await store.deadLetters.list({ limit, includeResolved });
    const visible = identity.operator
      ? letters
      : letters.filter((l) => l.payload.agentId === identity.agentId);
    return { deadLetters: visible, pending: await store.deadLetters.countPending() };
  });

  /**
   * Replay every pending dead letter, oldest first (v0.58.0), so an
   * endpoint that just recovered catches up in event order. Body:
   * { limit? } — at most that many letters (default 50, max 200);
   * `moreMayRemain` says to call again. Each letter is re-sent with its
   * stored payload; successes resolve, failures stay pending with
   * updated attempts/lastError. Always 200 with per-letter results —
   * a still-down endpoint is reported, not an API error. Registered
   * before the :id route so 'replay' never resolves as a letter id.
   */
  app.post('/v1/webhooks/dead-letters/replay', async (req) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const limit = Math.min(Math.max(Number(b.limit) || 50, 1), 200);
    const identity = authOf(req);
    const pending = await store.deadLetters.pending(500);
    const mine = identity.operator
      ? pending
      : pending.filter((l) => l.payload.agentId === identity.agentId);
    const batch = mine.slice(0, limit);
    const results: Array<{ id: string; event: string; endpoint: string; ok: boolean; attempts: number; error?: string; filtered?: boolean }> = [];
    for (const letter of batch) {
      const outcome = await replayDeadLetter(letter);
      results.push({
        id: letter.id,
        event: letter.event,
        endpoint: letter.endpoint,
        ok: outcome.ok,
        attempts: outcome.attempts,
        ...(outcome.ok ? {} : { error: outcome.error }),
        ...(outcome.filtered ? { filtered: true } : {}),
      });
    }
    return {
      attempted: results.length,
      delivered: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      // Letters refused by the endpoint's per-agent filter (v0.67.0):
      // counted in `failed` (not delivered) and named here so a script
      // can tell a config refusal from a still-down endpoint.
      filtered: results.filter((r) => r.filtered).length,
      moreMayRemain: mine.length > batch.length,
      pending: await store.deadLetters.countPending(),
      results,
    };
  });

  /**
   * Replay one dead letter (v0.58.0): re-send its stored payload to its
   * endpoint. Unknown id -> 404; an already-resolved letter -> 409 (it
   * landed — replaying again would duplicate the event); another
   * agent's letter under a per-agent key -> 403. A replay the endpoint
   * still refuses answers 502 with the updated letter (attempts and
   * lastError moved, still pending); a landed replay answers 200 with
   * the resolved letter.
   */
  app.post('/v1/webhooks/dead-letters/:id/replay', async (req, reply) => {
    const { id } = req.params as { id: string };
    const letter = await store.deadLetters.get(id);
    if (!letter) return reply.code(404).send({ error: 'unknown dead letter' });
    const identity = authOf(req);
    if (!identity.operator && letter.payload.agentId !== identity.agentId) {
      const error = `API key is issued for agent '${identity.agentId}' and cannot replay another agent's dead letter`;
      await store.audit
        .append('AUTH_FAILED', 'auth', identity.agentId, { reason: 'agent_mismatch', deadLetterId: id })
        .catch((err) => app.log.warn({ err }, 'auth failure audit failed'));
      return reply.code(403).send({ error });
    }
    if (letter.resolvedAtMs !== undefined) {
      return reply.code(409).send({ error: 'dead letter already resolved — the event landed', deadLetter: letter });
    }
    const outcome = await replayDeadLetter(letter);
    if (outcome.filtered) {
      return reply.code(409).send({
        error: `replay refused by the endpoint's per-agent filter: ${outcome.error ?? 'agent excluded'} — widen the filter or remove the endpoint to replay`,
        delivered: false,
        filtered: true,
        attempts: 0,
        deadLetter: outcome.letter,
      });
    }
    if (!outcome.ok) {
      return reply.code(502).send({
        error: `endpoint still did not accept the event: ${outcome.error ?? 'delivery failed after retries'}`,
        delivered: false,
        attempts: outcome.attempts,
        deadLetter: outcome.letter,
      });
    }
    return { delivered: true, attempts: outcome.attempts, deadLetter: outcome.letter };
  });

  // Static route first: Fastify matches it ahead of /v1/policies/:agentId,
  // so GET /v1/policies/presets never resolves 'presets' as an agent id.
  app.get('/v1/policies/presets', async () => ({ presets: POLICY_PRESETS }));

  app.get('/v1/policies/:agentId', async (req, reply) => {
    const { agentId } = req.params as { agentId: string };
    const forbidden = await checkAgentParam(req, agentId);
    if (forbidden) return reply.code(403).send({ error: forbidden });
    return policyFor(agentId);
  });

  /**
   * Apply a named preset to an agent, optionally with per-agent overrides
   * (any overridable policy field — caps, budgets, thresholds, destination
   * lists, name pattern, TTL). Same replace semantics as PUT
   * /v1/policies/:agentId, plus a POLICY_REPLACED audit entry naming the
   * preset. Unknown preset / field / malformed value -> 400, nothing stored.
   */
  app.post('/v1/policies/:agentId/preset', async (req, reply) => {
    const { agentId } = req.params as { agentId: string };
    const forbidden = await checkAgentParam(req, agentId);
    if (forbidden) return reply.code(403).send({ error: forbidden });
    const b = (req.body ?? {}) as Record<string, unknown>;
    const presetId = b.preset;
    if (typeof presetId !== 'string' || !presetId) {
      return reply.code(400).send({ error: "preset is required ('conservative', 'balanced' or 'permissive')" });
    }
    const overrides = b.overrides ?? {};
    if (typeof overrides !== 'object' || Array.isArray(overrides)) {
      return reply.code(400).send({ error: 'overrides must be an object of policy fields' });
    }
    let policy: RvnPolicy;
    try {
      policy = applyPreset(presetId, agentId, overrides as Record<string, unknown>);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
    await replacePolicy(agentId, policy, 'preset', { preset: presetId });
    await store.audit.append('DECISION', 'policy-update', agentId, {
      kind: 'POLICY_REPLACED',
      preset: presetId,
      overrides: Object.keys(overrides as Record<string, unknown>),
    });
    return { preset: presetId, policy };
  });

  app.put('/v1/policies/:agentId', async (req, reply) => {
    const { agentId } = req.params as { agentId: string };
    const forbidden = await checkAgentParam(req, agentId);
    if (forbidden) return reply.code(403).send({ error: forbidden });
    const b = req.body as Partial<RvnPolicy>;
    // Whole-document validation, shared with the impact preview
    // (v0.65.0) so the two can never disagree about a policy.
    const validationError = validatePolicyDocument(b, agentId);
    if (validationError) {
      return reply.code(400).send({ error: validationError });
    }
    await replacePolicy(agentId, b as RvnPolicy, 'put');
    await store.audit.append('DECISION', 'policy-update', agentId, { kind: 'POLICY_REPLACED' });
    return { policy: b };
  });

  /**
   * Policy change impact preview (v0.65.0): re-evaluate the agent's
   * recent intents under a proposed policy — the same document PUT
   * would store, or a preset + overrides — and report how many stored
   * decisions would have changed (ALLOW->hold, hold->DENY, ...), with
   * the changed intents listed newest first. Read-only in every sense
   * that matters: nothing is stored, no ledger spend is recorded, no
   * audit entry is written, and the live policy is untouched, so an
   * operator can preview freely before committing. The replay is the
   * policy engine only (src/policy/preview.ts): rate-limit, funding,
   * IPFS, and restricted-tag gates are not replayed, and the comparison
   * is against the stored decision. `limit` caps the recent window
   * (default 100, clamped 1..500 like the intent history query); a
   * non-positive or non-integer limit is a 400. Same per-agent binding
   * as the other policy routes; the method scope gate makes it a
   * write-scope route, like simulate.
   */
  app.post('/v1/policies/:agentId/preview', async (req, reply) => {
    const { agentId } = req.params as { agentId: string };
    const forbidden = await checkAgentParam(req, agentId);
    if (forbidden) return reply.code(403).send({ error: forbidden });
    const b = (req.body ?? {}) as Record<string, unknown>;
    const hasPolicy = b.policy !== undefined;
    const hasPreset = b.preset !== undefined;
    if (hasPolicy === hasPreset) {
      return reply.code(400).send({
        error: "preview needs exactly one of 'policy' (a full policy document) or 'preset' (with optional 'overrides')",
      });
    }
    let proposed: RvnPolicy;
    if (hasPreset) {
      if (typeof b.preset !== 'string' || !b.preset) {
        return reply.code(400).send({ error: "preset is required ('conservative', 'balanced' or 'permissive')" });
      }
      const overrides = b.overrides ?? {};
      if (typeof overrides !== 'object' || Array.isArray(overrides)) {
        return reply.code(400).send({ error: 'overrides must be an object of policy fields' });
      }
      try {
        proposed = applyPreset(b.preset, agentId, overrides as Record<string, unknown>);
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    } else {
      const validationError = validatePolicyDocument(b.policy, agentId);
      if (validationError) {
        return reply.code(400).send({ error: validationError });
      }
      proposed = b.policy as RvnPolicy;
    }
    let limit = 100;
    if (b.limit !== undefined) {
      if (typeof b.limit !== 'number' || !Number.isInteger(b.limit) || b.limit <= 0) {
        return reply.code(400).send({ error: 'limit must be a positive integer' });
      }
      limit = Math.min(b.limit, 500);
    }
    const entries = await store.intents.query({ agentId, limit });
    const preview = await previewPolicyImpact(agentId, entries, proposed);
    return { ...preview, limit, proposedPolicy: proposed };
  });

  /**
   * Policy history (v0.35.0): the superseded versions for an agent, newest
   * first. The live policy is never in the list. `?limit=` caps the rows
   * returned (default = the configured history limit, clamped 1..100).
   * Same per-agent binding as the other policy routes.
   */
  app.get('/v1/policies/:agentId/history', async (req, reply) => {
    const { agentId } = req.params as { agentId: string };
    const forbidden = await checkAgentParam(req, agentId);
    if (forbidden) return reply.code(403).send({ error: forbidden });
    const q = req.query as { limit?: string };
    const limit = q.limit === undefined
      ? policyHistoryLimit
      : Math.min(Math.max(Number(q.limit) || policyHistoryLimit, 1), 100);
    const versions = await store.policies.history(agentId, limit);
    return { agentId, limit, versions };
  });

  /**
   * Roll back an agent's policy to a named history version (v0.35.0):
   * the version's policy becomes live, the policy it replaces is archived
   * as a new version (so a rollback is itself undoable), and the change is
   * audited as POLICY_REPLACED naming the source version. Unknown
   * versionId -> 404, nothing changed.
   */
  app.post('/v1/policies/:agentId/rollback', async (req, reply) => {
    const { agentId } = req.params as { agentId: string };
    const forbidden = await checkAgentParam(req, agentId);
    if (forbidden) return reply.code(403).send({ error: forbidden });
    const b = (req.body ?? {}) as Record<string, unknown>;
    const versionId = b.versionId;
    if (typeof versionId !== 'string' || !versionId) {
      return reply.code(400).send({ error: 'versionId is required' });
    }
    const version = await store.policies.getVersion(agentId, versionId);
    if (!version) return reply.code(404).send({ error: 'unknown policy version' });
    const policy: RvnPolicy = { ...version.policy, agentId };
    await replacePolicy(agentId, policy, 'rollback', { sourceVersionId: versionId });
    await store.audit.append('DECISION', 'policy-update', agentId, {
      kind: 'POLICY_REPLACED',
      rollbackFrom: versionId,
    });
    return { policy, restoredFrom: versionId };
  });

  /**
   * API-key admin surface (v0.29.0; scopes added v0.31.0). The onRequest
   * hook already requires the operator key for every /v1/admin/* route,
   * so these handlers only do the key work. The raw key is returned
   * exactly once, at issue time — it is never stored and can never be
   * listed again. Listings carry the public view (id, agent, prefix,
   * scopes, timestamps, revocation) and never a hash. Revocation takes
   * effect immediately: the next request with that key gets 401. Every
   * issue and revoke is audited.
   */
  app.post('/v1/admin/api-keys', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const agentId = b.agentId;
    if (typeof agentId !== 'string' || !agentId.trim()) {
      return reply.code(400).send({ error: 'agentId is required' });
    }
    // Optional scopes: a non-empty array of 'read' / 'write'. Omitted
    // means full access. Anything else is a 400 — a half-valid scope
    // list must never silently become a full-access key.
    let scopes: ApiScope[] | undefined;
    if (b.scopes !== undefined) {
      scopes = parseScopes(b.scopes);
      if (!scopes) {
        return reply.code(400).send({ error: "scopes must be a non-empty array of 'read' and/or 'write'" });
      }
    }
    const { key, record } = generateApiKey(agentId.trim(), Date.now(), scopes);
    await store.apikeys.issue(record);
    await store.audit.append('API_KEY_ISSUED', record.id, agentId.trim(), {
      keyId: record.id,
      keyPrefix: record.keyPrefix,
      scopes: record.scopes,
    });
    return { key, record: publicApiKey(record) };
  });

  app.get('/v1/admin/api-keys', async (req) => {
    const q = req.query as { agentId?: string };
    const records = await store.apikeys.list(
      typeof q.agentId === 'string' && q.agentId ? q.agentId : undefined,
    );
    return { keys: records.map(publicApiKey) };
  });

  app.post('/v1/admin/api-keys/:id/revoke', async (req, reply) => {
    const { id } = req.params as { id: string };
    const record = await store.apikeys.getById(id);
    if (!record) return reply.code(404).send({ error: 'unknown API key' });
    const revokedAtMs = record.revokedAtMs ?? Date.now();
    await store.apikeys.revoke(id, revokedAtMs);
    await store.audit.append('API_KEY_REVOKED', id, record.agentId, {
      keyId: id,
      keyPrefix: record.keyPrefix,
    });
    return { record: publicApiKey({ ...record, revokedAtMs }) };
  });

  /**
   * Store backup export (v0.63.0): one sealed JSON document with every
   * durable seam — policies + history, intents/decisions, ledger spends,
   * the retained audit chain with its verification proof, rate-limit
   * buckets, API-key records (hashes included, so a restore keeps issued
   * keys working), wallet addresses, dead letters — plus a SHA-256
   * checksum over the whole document (src/store/backup.ts). Operator
   * key only via the /v1/admin/* gate; treat the document like a secret.
   * The export is audited as BACKUP_EXPORTED after the snapshot is built,
   * so the document never contains its own export entry (the next export
   * does).
   */
  app.get('/v1/admin/backup/export', async () => {
    const backup = await buildBackup(store);
    await store.audit.append('BACKUP_EXPORTED', 'backup', '*', {
      checksum: backup.checksum,
      counts: backup.counts,
      chainValid: backup.audit.proof.brokenSeq === -1,
    });
    return backup;
  });

  /**
   * Store backup restore (v0.64.0): POST a document from the export route
   * and it is replayed into this store — but only into an empty one (the
   * seeded default '*' policy aside), so a restore can never merge into
   * or overwrite live state. The document is verified first (checksum,
   * chain, proof, counts, record shapes): an invalid document is a 400,
   * a non-empty target a 409 naming the blockers, and a refusal writes
   * nothing — deliberately not even an audit entry, which would itself
   * make the target non-empty and block the corrected retry. On success
   * the in-memory rate limiter reloads the restored buckets (the gate
   * reads memory, not the store), and BACKUP_RESTORED is appended onto
   * the restored chain head. Operator key only via the admin gate; the
   * body limit is raised because a real backup outgrows Fastify's 1 MiB
   * default. One restore at a time; quiesce other writes, like export.
   */
  let restoreInProgress = false;
  app.post('/v1/admin/backup/restore', { bodyLimit: 64 * 1024 * 1024 }, async (req, reply) => {
    if (restoreInProgress) {
      return reply.code(409).send({ error: 'a backup restore is already in progress' });
    }
    restoreInProgress = true;
    try {
      const result = await restoreBackup(store, req.body);
      const doc = req.body as { ratelimits?: Array<{ key: string; state: { tokens: number; updatedMs: number } }> };
      for (const bucket of doc.ratelimits ?? []) rateLimiter.restore(bucket.key, bucket.state);
      await store.audit.append('BACKUP_RESTORED', 'backup', '*', {
        checksum: result.checksum,
        counts: result.counts,
        exportedAtMs: result.exportedAtMs,
      });
      return {
        restored: true,
        checksum: result.checksum,
        counts: result.counts,
        chainValid: (await store.audit.verify()) === -1,
      };
    } catch (err) {
      if (err instanceof BackupRestoreError) {
        return reply.code(err.code === 'invalid' ? 400 : 409).send({
          error: err.message,
          ...(err.verification ? { verification: err.verification } : {}),
          ...(err.problems?.length ? { problems: err.problems } : {}),
          ...(err.blockers ? { blockers: err.blockers } : {}),
        });
      }
      throw err;
    } finally {
      restoreInProgress = false;
    }
  });

  /**
   * Webhook test ping (v0.66.0): POST a signed `webhook.test` payload to
   * one configured endpoint (body `{ endpoint }`) or to all of them
   * (empty body), so a receiver can verify reachability, its secret, and
   * its signature handling before a real decision happens. Operator key
   * only via the /v1/admin/* gate — an agent key must not be able to make
   * the API POST to operator-configured URLs. Per-event subscriptions
   * are ignored (an executed-only endpoint still needs verifying); each
   * endpoint's own secret and retry options apply. Every outcome is
   * audited as WEBHOOK_DELIVERY / WEBHOOK_DELIVERY_FAILED with
   * `test: true` and the payload's testId (metrics exclude test pings),
   * and a failure is never dead-lettered — there is no missed event to
   * recover. Always 200 with per-endpoint results when a ping was
   * attempted; 409 when no endpoint is configured, 404 when `endpoint`
   * names none of them, 400 on a malformed body.
   */
  app.post('/v1/admin/webhooks/test', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (typeof b !== 'object' || Array.isArray(b)) {
      return reply.code(400).send({ error: 'body must be an object: { endpoint? }' });
    }
    const unknown = Object.keys(b).filter((k) => k !== 'endpoint');
    if (unknown.length > 0) {
      return reply.code(400).send({ error: `unknown field(s): ${unknown.join(', ')} — only 'endpoint' is accepted` });
    }
    let endpoint: string | undefined;
    if (b.endpoint !== undefined) {
      if (typeof b.endpoint !== 'string' || !b.endpoint.trim()) {
        return reply.code(400).send({ error: 'endpoint must be a non-empty string (a configured webhook URL)' });
      }
      endpoint = b.endpoint.trim();
    }
    if (!webhookDispatcher.enabled) {
      return reply.code(409).send({ error: 'no webhook endpoints are configured — set RVN_WEBHOOK_URL or RVN_WEBHOOKS_JSON' });
    }
    const ping = await webhookDispatcher.testPing(endpoint);
    if (!ping) {
      return reply.code(404).send({ error: 'unknown webhook endpoint — not one of the configured URLs' });
    }
    for (const result of ping.results) {
      await store.audit.append(
        result.ok ? 'WEBHOOK_DELIVERY' : 'WEBHOOK_DELIVERY_FAILED',
        ping.payload.testId,
        'operator',
        {
          event: 'webhook.test',
          endpoint: result.endpoint,
          test: true,
          testId: ping.payload.testId,
          attempts: result.attempts,
          ...(result.ok ? {} : { error: result.error }),
        },
      );
    }
    return {
      event: ping.payload.event,
      version: ping.payload.version,
      testId: ping.payload.testId,
      atMs: ping.payload.atMs,
      delivered: ping.results.filter((r) => r.ok).length,
      failed: ping.results.filter((r) => !r.ok).length,
      results: ping.results,
    };
  });

  /**
   * Hold-expiry sweep (v0.44.0): resolve holds whose decision TTL has
   * passed as DENY with reason code DECISION_EXPIRED. The audit entry
   * mirrors the approval-time DENY shape (a DECISION with kind DENY,
   * `expired: true`) and the webhook is the existing `intent.denied`
   * event, so subscribers learn the hold ended without a new event
   * type to subscribe to — the reason code is what distinguishes an
   * expiry from an owner deny. Since v0.45.0 the sweep also edits the
   * hold's Telegram message in place (when the decision recorded one
   * at notify time), so approvers stop seeing a stale Approve/Deny
   * prompt; a failed edit is logged and never fails the expiry — the
   * hold is already resolved by then. The sweep runs on a small interval
   * inside the server (unref'd) and once at boot, before the aging
   * sweep, so a hold that is both expired and aging-due expires
   * instead of alerting. A sweep failure is logged, never thrown into
   * a request.
   */
  const checkHoldExpiryOnce = async (): Promise<void> => {
    try {
      const pending = await store.intents.expiredPending();
      await checkHoldExpiry({
        pending,
        expire: async (intent, decision) => {
          const expired: Decision = {
            ...decision,
            kind: 'DENY',
            reasonCodes: ['DECISION_EXPIRED', ...decision.reasonCodes],
          };
          await store.audit.append('DECISION', intent.id, intent.agentId, {
            kind: 'DENY',
            reasonCodes: expired.reasonCodes,
            expired: true,
          });
          await store.intents.putDecision(intent.id, expired);
          await deliverWebhook('intent.denied', intent, { decision: expired });
          if (decision.telegramMessage && telegramApi) {
            try {
              await telegramApi.editMessageText(
                decision.telegramMessage.chatId,
                decision.telegramMessage.messageId,
                formatHoldExpiredMessage(intent, expired),
              );
            } catch (err) {
              app.log.warn({ err, intentId: intent.id }, 'telegram hold-expiry edit failed');
            }
          }
        },
        log: (message) => app.log.warn(message),
      });
    } catch (err) {
      app.log.error({ err }, 'hold-expiry check failed');
    }
  };
  const holdExpiryTimer = setInterval(() => {
    void checkHoldExpiryOnce();
  }, holdExpiry.checkIntervalMs);
  holdExpiryTimer.unref();
  // Sweep once at boot, before the aging sweep: holds that expired while
  // the server was down leave the pending list promptly instead of
  // alerting first.
  void checkHoldExpiryOnce();

  /**
   * Hold-aging + escalation sweeps (v0.34.0 / v0.69.0): re-notify
   * approvers about holds past the aging threshold, then escalate
   * holds past the (opt-in, later) escalation delay to the fallback
   * approver — each exactly once per hold. Both run on the aging
   * interval (unref'd, so they never keep the process alive on their
   * own) and once at boot, so a restart re-alerts / escalates holds
   * that aged while the server was down — unless the persisted flag
   * on the decision says it already fired. Escalation fetches a fresh
   * pending list after aging, and both mark functions merge their
   * flag into the currently stored decision (only while it is still
   * a hold), so the two flags — and any quorum approvals recorded in
   * the meantime — can never clobber each other. Sweeps never overlap;
   * a failure is logged, never thrown into a request.
   */
  const markHoldFlag = async (
    intentId: string,
    flag: 'holdAlertedAtMs' | 'holdEscalatedAtMs',
    atMs: number,
  ): Promise<void> => {
    const current = await store.intents.getDecision(intentId);
    if (!current || current.kind !== 'REQUIRE_APPROVAL') return;
    await store.intents.putDecision(intentId, { ...current, [flag]: atMs });
  };
  let holdAlertsRunning = false;
  const checkHoldAlertsOnce = async (): Promise<void> => {
    if (holdAlertsRunning) return;
    holdAlertsRunning = true;
    try {
      try {
        const pending = await store.intents.pending();
        await checkHoldAging(holdAging, {
          pending,
          notifyAging: (intent, decision, ageMs) => approvalNotifier.notifyAging(intent, decision, ageMs),
          deliverWebhook: (event, intent, extra) => deliverWebhook(event, intent, extra),
          audit: (kind, intentId, agentId, detail) =>
            store.audit.append(kind as 'HOLD_AGING_ALERT', intentId, agentId, detail),
          markAlerted: (intentId, decision) =>
            markHoldFlag(intentId, 'holdAlertedAtMs', decision.holdAlertedAtMs ?? Date.now()),
          log: (message) => app.log.warn(message),
        });
      } catch (err) {
        app.log.error({ err }, 'hold-aging check failed');
      }
      if (holdEscalation.enabled) {
        try {
          const pending = await store.intents.pending();
          await checkHoldEscalation(holdEscalation, {
            pending,
            notifyEscalation: (intent, decision, ageMs) =>
              approvalNotifier.notifyEscalation(intent, decision, ageMs),
            deliverWebhook: (event, intent, extra) => deliverWebhook(event, intent, extra),
            audit: (kind, intentId, agentId, detail) =>
              store.audit.append(kind as 'HOLD_ESCALATED', intentId, agentId, detail),
            markEscalated: (intentId, decision) =>
              markHoldFlag(intentId, 'holdEscalatedAtMs', decision.holdEscalatedAtMs ?? Date.now()),
            log: (message) => app.log.warn(message),
          });
        } catch (err) {
          app.log.error({ err }, 'hold-escalation check failed');
        }
      }
    } finally {
      holdAlertsRunning = false;
    }
  };
  const holdAgingTimer = setInterval(() => {
    void checkHoldAlertsOnce();
  }, holdAging.checkIntervalMs);
  holdAgingTimer.unref();
  // Sweep once at boot: holds that aged while the server was down alert
  // (and escalate, when enabled) promptly instead of waiting a full interval.
  void checkHoldAlertsOnce();

  /**
   * Dead-letter auto-replay sweep (v0.61.0): when enabled, replay
   * pending webhook dead letters oldest-first through the same
   * replayDeadLetter path as the manual routes, so a recovered
   * endpoint heals without an operator. The eligibility guards
   * (per-letter cooldown, max age, one probe per down endpoint per
   * sweep, batch limit) live in src/webhooks/auto-replay.ts. Sweeps
   * never overlap — a slow sweep (a down endpoint burning its retries)
   * skips the next tick instead of racing itself — and a sweep failure
   * is logged, never thrown into a request. Runs once at boot so
   * letters persisted before a restart are picked up promptly, subject
   * to the same cooldown.
   */
  if (deadLetterAutoReplay.enabled) {
    let autoReplayRunning = false;
    const checkDeadLetterAutoReplayOnce = async (): Promise<void> => {
      if (autoReplayRunning) return;
      autoReplayRunning = true;
      try {
        // Examine up to the store's 500-letter window; ineligible
        // letters do not consume the batch limit, so a cooling-down
        // queue head cannot starve eligible letters behind it.
        const pending = await store.deadLetters.pending(500);
        const result = await checkDeadLetterAutoReplay(deadLetterAutoReplay, {
          pending,
          replay: (letter) => replayDeadLetter(letter, { auto: true }),
          log: (message) => app.log.warn(message),
        });
        if (result.attempted > 0) {
          app.log.info(
            `dead-letter auto-replay: attempted ${result.attempted}, delivered ${result.delivered}, ` +
              `failed ${result.failed} (${result.checked} pending examined)`,
          );
        }
      } catch (err) {
        app.log.error({ err }, 'dead-letter auto-replay check failed');
      } finally {
        autoReplayRunning = false;
      }
    };
    const deadLetterAutoReplayTimer = setInterval(() => {
      void checkDeadLetterAutoReplayOnce();
    }, deadLetterAutoReplay.intervalMs);
    deadLetterAutoReplayTimer.unref();
    void checkDeadLetterAutoReplayOnce();
  }

  // Mainnet guardrail (v0.40.0): refuse to boot against a mainnet chain
  // unless RVN_ALLOW_MAINNET=true is set explicitly. The check runs
  // before the server listens, so a misconfigured RPC URL fails loudly
  // at startup instead of moving real funds. A node that cannot answer
  // leaves the chain unverified — logged loudly — and the API still
  // boots: an unreachable node cannot move funds, and submits against
  // it fail with 502. The mock reports chain 'mock' (or MOCK_CHAIN),
  // so the demo loop is unaffected.
  const allowMainnet = mainnetAllowedFromEnv();
  try {
    const info = await node.getInfo();
    checkChainGuardrail(info.chain, allowMainnet);
    app.log.info(`node chain: ${info.chain} (${info.blocks} blocks)`);
  } catch (err) {
    if (err instanceof MainnetGuardrailError) throw err;
    app.log.warn(
      { err },
      'mainnet guardrail: could not read the node chain — cannot verify the node is not mainnet',
    );
  }

  await app.listen({ port: PORT, host: '127.0.0.1' });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
