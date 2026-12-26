/**
 * Outbound webhooks: POST decision/execution events to configured URLs so
 * an operator's own services (a dashboard, a SIEM, a Discord relay) can
 * react to what the policy engine does without polling /v1/audit.
 *
 * Slice 1: one URL, four event types, HMAC signing. Slice 4 (v0.34.0)
 * adds a fifth: `intent.hold_aging`, fired once per hold that sits
 * unapproved past the configured age threshold (see
 * src/approvals/hold-aging.ts). Escalation (v0.69.0) adds a sixth,
 * `intent.hold_escalated`, fired once per hold that sits past the
 * (later, opt-in) escalation delay and routes to a fallback approver
 * (see src/approvals/escalation.ts).
 * Slice 2: multiple endpoints with per-event subscriptions. Config comes
 * from the environment:
 *
 *   RVN_WEBHOOK_URL    — the legacy single POST target; unset (or not
 *                        http/https) means no legacy endpoint. Still
 *                        supported alongside RVN_WEBHOOKS_JSON.
 *   RVN_WEBHOOK_SECRET — optional shared secret for the legacy endpoint.
 *   RVN_WEBHOOKS_JSON  — JSON array of endpoints, each
 *                        { url, secret?, events?, agents? } where `events`
 *                        is a subset of the six event types (omitted =
 *                        all events) and `agents` is a per-agent filter
 *                        (v0.67.0: exact agentIds, or `*` for all agents;
 *                        omitted = all agents), so a receiver for one
 *                        agent never sees another agent's activity.
 *                        Malformed JSON, malformed entries, non-http(s)
 *                        URLs, and entries whose events or agents filter
 *                        down to nothing are skipped (degraded
 *                        gracefully, never a startup crash) — the same
 *                        stance as the Telegram config parser.
 *
 * Slice 3: configurable retry/backoff. Global defaults come from the
 * environment (RVN_WEBHOOK_MAX_ATTEMPTS, RVN_WEBHOOK_RETRY_DELAY_MS,
 * RVN_WEBHOOK_RETRY_BACKOFF_FACTOR, RVN_WEBHOOK_RETRY_MAX_DELAY_MS);
 * a RVN_WEBHOOKS_JSON entry may override any of them per endpoint
 * (maxAttempts, retryDelayMs, backoffFactor, maxDelayMs). Invalid values
 * fall back to the default for that field, never a startup crash. The
 * delay before retry N (1-based, after the Nth failed attempt) is
 * min(baseDelayMs * backoffFactor^(N-1), maxDelayMs). maxAttempts counts
 * total attempts, so the historical default of 2 means one retry.
 *
 * Delivery failures never fail the request that produced the event — the
 * dispatcher throws after its retries and the server audits that as
 * WEBHOOK_DELIVERY_FAILED, exactly like approval-notification failures.
 * The payload carries only public intent facts: no secrets, no policy
 * internals beyond the decision's reason codes.
 *
 * Test ping + payload versioning (v0.66.0): every payload is stamped
 * with `version: WEBHOOK_PAYLOAD_VERSION` and every delivery carries an
 * `x-rvn-version` header with the same value, so a receiver can branch
 * on the schema before parsing the body. `testPing()` sends a signed
 * `webhook.test` payload to one or all configured endpoints — ignoring
 * per-event subscriptions, since the point is verifying the endpoint,
 * secret, and signature handling before a real decision happens. It is
 * not a subscribable event type and its failures are never dead-lettered
 * (the server audits them with `test: true` instead).
 *
 * Per-agent filtering (v0.67.0) is honored at dispatch and at replay:
 * a replay routes to the configured entry for its URL whose agent
 * filter matches the payload's agent (duplicate URLs with different
 * filters/secrets each serve their own agents), and when every entry
 * for the URL excludes that agent the replay is refused as `filtered`
 * without sending — the endpoint declared it does not want that
 * agent's events, so resending would leak them. An endpoint removed
 * from the config entirely still replays unsigned, as before: removing
 * it is the operator's explicit override. Test pings ignore the agent
 * filter (the payload carries no agent), exactly like event
 * subscriptions.
 *
 * Dead-letter replay (v0.58.0): `deliverDetailed` also returns each
 * failed endpoint's payload, attempt count and last error so the server
 * can persist it as a dead letter, and `replay()` re-sends a stored
 * payload to its endpoint (with the endpoint's current secret/retry
 * config when it is still configured, unsigned otherwise) once the
 * endpoint recovers — a missed event is recoverable without re-running
 * the intent that produced it.
 */
import { createHmac, randomUUID } from 'node:crypto';
import type { Decision, RvnIntent } from '../policy/types.js';

export type WebhookEvent =
  | 'intent.decided'
  | 'intent.executed'
  | 'intent.denied'
  | 'intent.execution_failed'
  | 'intent.hold_aging'
  | 'intent.hold_escalated';

/** Schema version stamped on every webhook payload (body + header). */
export const WEBHOOK_PAYLOAD_VERSION = 1 as const;

export interface WebhookPayload {
  event: WebhookEvent;
  version: typeof WEBHOOK_PAYLOAD_VERSION;
  atMs: number;
  intentId: string;
  agentId: string;
  intent: {
    kind: RvnIntent['kind'];
    assetName: string;
    qtyBaseUnits: string;
    destination: string;
  };
  /** Present on decided events (and denied events, as the final decision). */
  decision?: { kind: Decision['kind']; reasonCodes: string[] };
  /** Present on executed events. */
  txid?: string;
  /** Present on execution-failed events. */
  error?: string;
  /**
   * Present on hold-aging events (v0.34.0): how long the hold has sat
   * unapproved, plus the quorum progress (n/N of M) when a quorum is
   * in force for the hold.
   */
  holdAging?: {
    ageMs: number;
    quorum?: {
      approvalsReceived: number;
      approvalsRequired: number;
      approversTotal?: number;
    };
  };
  /**
   * Present on hold-escalated events (v0.69.0): how long the hold has
   * sat, the escalation delay it crossed, and the quorum progress
   * when a quorum is in force.
   */
  escalation?: {
    ageMs: number;
    escalateAfterMs: number;
    quorum?: {
      approvalsReceived: number;
      approvalsRequired: number;
      approversTotal?: number;
    };
  };
}

export function buildWebhookPayload(
  event: WebhookEvent,
  intent: RvnIntent,
  extra: {
    decision?: Decision;
    txid?: string;
    error?: string;
    holdAging?: WebhookPayload['holdAging'];
    escalation?: WebhookPayload['escalation'];
  } = {},
  atMs: number = Date.now(),
): WebhookPayload {
  return {
    event,
    version: WEBHOOK_PAYLOAD_VERSION,
    atMs,
    intentId: intent.id,
    agentId: intent.agentId,
    intent: {
      kind: intent.kind,
      assetName: intent.assetName,
      qtyBaseUnits: intent.qtyBaseUnits,
      destination: intent.destination,
    },
    ...(extra.decision
      ? { decision: { kind: extra.decision.kind, reasonCodes: extra.decision.reasonCodes } }
      : {}),
    ...(extra.txid !== undefined ? { txid: extra.txid } : {}),
    ...(extra.error !== undefined ? { error: extra.error } : {}),
    ...(extra.holdAging !== undefined ? { holdAging: extra.holdAging } : {}),
    ...(extra.escalation !== undefined ? { escalation: extra.escalation } : {}),
  };
}

/**
 * The operator test-ping payload (v0.66.0): deliberately carries no
 * intent facts — there is no intent — just enough for a receiver to
 * verify reachability, the secret, and its signature handling. The
 * `testId` matches the audit entries and the ping response, so a
 * receiver log line can be tied back to the operator action.
 */
export interface WebhookTestPayload {
  event: 'webhook.test';
  version: typeof WEBHOOK_PAYLOAD_VERSION;
  atMs: number;
  testId: string;
  message: string;
}

export function buildWebhookTestPayload(
  testId: string = randomUUID(),
  atMs: number = Date.now(),
): WebhookTestPayload {
  return {
    event: 'webhook.test',
    version: WEBHOOK_PAYLOAD_VERSION,
    atMs,
    testId,
    message: 'Test ping from rvn-agent-api — no intent was decided or executed.',
  };
}

/** Per-endpoint outcome of a test ping. */
export interface WebhookTestResult {
  endpoint: string;
  ok: boolean;
  attempts: number;
  error?: string;
}

/** HMAC-SHA256 over the raw body, in the `sha256=<hex>` form receivers check. */
export function signPayload(secret: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

/** Retry/backoff for one endpoint. maxAttempts counts total attempts. */
export interface WebhookRetryOptions {
  maxAttempts: number;
  baseDelayMs: number;
  backoffFactor: number;
  maxDelayMs: number;
}

export const DEFAULT_WEBHOOK_RETRY: WebhookRetryOptions = {
  maxAttempts: 2,
  baseDelayMs: 500,
  backoffFactor: 2,
  maxDelayMs: 30000,
};

/** Delay before retry N (1-based: after the Nth failed attempt), capped. */
export function retryDelayMs(options: WebhookRetryOptions, failedAttempt: number): number {
  return Math.min(
    options.baseDelayMs * Math.pow(options.backoffFactor, Math.max(0, failedAttempt - 1)),
    options.maxDelayMs,
  );
}

function parseIntInRange(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN;
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

function parsePositiveNumber(value: unknown, fallback: number): number {
  const n = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN;
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return n;
}

function parseNonNegativeInt(value: unknown, max: number, fallback: number): number {
  const n = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN;
  if (!Number.isInteger(n) || n < 0 || n > max) return fallback;
  return n;
}

/** Global retry defaults from the environment; invalid values fall back. */
export function webhookRetryFromEnv(env: NodeJS.ProcessEnv = process.env): WebhookRetryOptions {
  return {
    maxAttempts: parseIntInRange(env.RVN_WEBHOOK_MAX_ATTEMPTS, 1, 10, DEFAULT_WEBHOOK_RETRY.maxAttempts),
    baseDelayMs: parseNonNegativeInt(env.RVN_WEBHOOK_RETRY_DELAY_MS, 60000, DEFAULT_WEBHOOK_RETRY.baseDelayMs),
    backoffFactor: parsePositiveNumber(env.RVN_WEBHOOK_RETRY_BACKOFF_FACTOR, DEFAULT_WEBHOOK_RETRY.backoffFactor),
    maxDelayMs: parseNonNegativeInt(env.RVN_WEBHOOK_RETRY_MAX_DELAY_MS, 600000, DEFAULT_WEBHOOK_RETRY.maxDelayMs),
  };
}

/** Per-endpoint retry overrides from a JSON entry; only valid fields kept. */
function parseEndpointRetry(entry: Record<string, unknown>): Partial<WebhookRetryOptions> {
  const retry: Partial<WebhookRetryOptions> = {};
  if (entry.maxAttempts !== undefined) {
    const n = parseIntInRange(entry.maxAttempts, 1, 10, -1);
    if (n !== -1) retry.maxAttempts = n;
  }
  if (entry.retryDelayMs !== undefined) {
    const n = parseNonNegativeInt(entry.retryDelayMs, 60000, -1);
    if (n !== -1) retry.baseDelayMs = n;
  }
  if (entry.backoffFactor !== undefined) {
    const n = parsePositiveNumber(entry.backoffFactor, -1);
    if (n !== -1) retry.backoffFactor = n;
  }
  if (entry.maxDelayMs !== undefined) {
    const n = parseNonNegativeInt(entry.maxDelayMs, 600000, -1);
    if (n !== -1) retry.maxDelayMs = n;
  }
  return retry;
}

export function resolveWebhookRetry(
  global: WebhookRetryOptions,
  override: Partial<WebhookRetryOptions> | undefined,
): WebhookRetryOptions {
  return { ...global, ...override };
}

export interface WebhookConfig {
  url: string;
  secret?: string;
  /** Subscribed event types; undefined (or absent) means all events. */
  events?: WebhookEvent[];
  /**
   * Per-agent filter (v0.67.0): exact agentIds this endpoint receives
   * events for, or `*` for all agents. Undefined (or absent) means all
   * agents — the legacy RVN_WEBHOOK_URL endpoint is always unfiltered.
   */
  agents?: string[];
  /** Per-endpoint retry overrides; absent means the global defaults. */
  retry?: Partial<WebhookRetryOptions>;
}

const ALL_EVENTS: WebhookEvent[] = [
  'intent.decided',
  'intent.executed',
  'intent.denied',
  'intent.execution_failed',
  'intent.hold_aging',
  'intent.hold_escalated',
];

function isWebhookEvent(value: unknown): value is WebhookEvent {
  return typeof value === 'string' && (ALL_EVENTS as string[]).includes(value);
}

function isHttpUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Whether an endpoint's agent filter admits this agent (v0.67.0): no
 * filter, or a `*` entry, admits everyone; otherwise the agentId must
 * be listed exactly.
 */
export function endpointMatchesAgent(config: WebhookConfig, agentId: string): boolean {
  return !config.agents || config.agents.includes('*') || config.agents.includes(agentId);
}

/** Parse one endpoint entry; returns null for anything unusable. */
function parseEndpointEntry(entry: unknown): WebhookConfig | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const { url, secret, events, agents } = entry as Record<string, unknown>;
  if (!isHttpUrl(url)) return null;
  const config: WebhookConfig = { url };
  if (typeof secret === 'string' && secret) config.secret = secret;
  const retry = parseEndpointRetry(entry as Record<string, unknown>);
  if (Object.keys(retry).length > 0) config.retry = retry;
  if (events !== undefined) {
    if (!Array.isArray(events)) return null;
    const filtered = events.filter(isWebhookEvent);
    if (filtered.length === 0) return null;
    config.events = filtered;
  }
  if (agents !== undefined) {
    if (!Array.isArray(agents)) return null;
    // Trim, drop empty / non-string entries, dedup — the roster stance.
    // A filter that names nobody is a config error, not "all agents":
    // skip the entry rather than silently widening who it receives.
    const filtered = [
      ...new Set(
        agents
          .filter((a): a is string => typeof a === 'string')
          .map((a) => a.trim())
          .filter((a) => a.length > 0),
      ),
    ];
    if (filtered.length === 0) return null;
    config.agents = filtered;
  }
  return config;
}

/**
 * Parse all webhook endpoints from the environment: the RVN_WEBHOOKS_JSON
 * list first, then the legacy single RVN_WEBHOOK_URL endpoint. Returns []
 * when nothing usable is configured. Never throws.
 */
export function webhookConfigsFromEnv(env: NodeJS.ProcessEnv = process.env): WebhookConfig[] {
  const configs: WebhookConfig[] = [];
  const raw = env.RVN_WEBHOOKS_JSON;
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          const config = parseEndpointEntry(entry);
          if (config) configs.push(config);
        }
      }
    } catch {
      // Malformed JSON degrades to "no list endpoints", same as slice 1.
    }
  }
  const legacy = webhookConfigFromEnv(env);
  if (legacy) configs.push(legacy);
  return configs;
}

/**
 * Parse the legacy single-endpoint webhook config from the environment.
 * A missing URL disables it; a malformed or non-http(s) URL also disables
 * it (loudly, via the caller's log) rather than crashing startup — same
 * degraded-gracefully stance as the Telegram config parser.
 */
export function webhookConfigFromEnv(env: NodeJS.ProcessEnv = process.env): WebhookConfig | null {
  const url = env.RVN_WEBHOOK_URL;
  if (!isHttpUrl(url)) return null;
  const secret = env.RVN_WEBHOOK_SECRET;
  return { url, ...(secret ? { secret } : {}) };
}

/**
 * Low-level sender, injectable so tests can assert on the outgoing payload
 * without touching the network. `sender(url, body, headers)` behaves like a
 * fetch POST and reports ok/status.
 */
export type WebhookSender = (
  url: string,
  body: string,
  headers: Record<string, string>,
) => Promise<{ ok: boolean; status: number }>;

export const defaultSender: WebhookSender = async (url, body, headers) => {
  const res = await fetch(url, { method: 'POST', headers, body });
  return { ok: res.ok, status: res.status };
};

export interface WebhookDispatcherOptions {
  /** Global retry defaults; per-endpoint overrides in WebhookConfig win. */
  retry?: WebhookRetryOptions;
  /** Injectable sleep so tests can record delays without waiting. */
  sleep?: (ms: number) => Promise<void>;
}

export class WebhookDispatcher {
  readonly name = 'webhook';
  readonly enabled: boolean;
  private readonly configs: WebhookConfig[];
  private readonly retry: WebhookRetryOptions;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    config: WebhookConfig | WebhookConfig[] | null,
    private readonly sender: WebhookSender = defaultSender,
    options: WebhookDispatcherOptions = {},
  ) {
    this.configs = config === null ? [] : Array.isArray(config) ? config : [config];
    this.enabled = this.configs.length > 0;
    this.retry = options.retry ?? DEFAULT_WEBHOOK_RETRY;
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** The effective global retry options (per-endpoint overrides excluded). */
  get retryOptions(): WebhookRetryOptions {
    return this.retry;
  }

  /** Number of configured endpoints (0 when disabled). */
  get endpointCount(): number {
    return this.configs.length;
  }

  /** Endpoints carrying a per-agent filter (v0.67.0; for /v1/health). */
  get agentFilteredEndpointCount(): number {
    return this.configs.filter((c) => c.agents !== undefined).length;
  }

  /**
   * Endpoints subscribed to this event (all events when `events` is
   * absent) and, when `agentId` is given, admitting that agent under
   * their per-agent filter (v0.67.0).
   */
  endpointsFor(event: WebhookEvent, agentId?: string): WebhookConfig[] {
    return this.configs.filter(
      (c) =>
        (!c.events || c.events.includes(event)) &&
        (agentId === undefined || endpointMatchesAgent(c, agentId)),
    );
  }

  /**
   * One endpoint, with retries: ok when an attempt came back ok, plus how
   * many attempts were made and the last failure seen (HTTP status or the
   * sender's error message) for the dead-letter record. A sender that
   * throws (network error) counts as a failed attempt and is retried like
   * a non-ok status — `deliver()` rethrows it after retries to keep its
   * historical behavior, `deliverDetailed()` reports it per endpoint.
   */
  private async attemptEndpoint(
    config: WebhookConfig,
    body: string,
    event: WebhookEvent | 'webhook.test',
    extraHeaders: Record<string, string> = {},
    version: number = WEBHOOK_PAYLOAD_VERSION,
  ): Promise<{ ok: boolean; attempts: number; error?: string; thrown?: unknown }> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-rvn-event': event,
      'x-rvn-version': String(version),
      ...extraHeaders,
      ...(config.secret ? { 'x-rvn-signature': signPayload(config.secret, body) } : {}),
    };
    // Retries with exponential backoff per the effective retry options;
    // then give up on this endpoint — the caller audits the failure and
    // never fails the original request.
    const retry = resolveWebhookRetry(this.retry, config.retry);
    let error: string | undefined;
    let thrown: unknown;
    for (let attempt = 1; ; attempt++) {
      try {
        const { ok, status } = await this.sender(config.url, body, headers);
        if (ok) return { ok: true, attempts: attempt };
        error = `endpoint answered HTTP ${status}`;
        thrown = undefined;
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
        thrown = err;
      }
      if (attempt >= retry.maxAttempts) return { ok: false, attempts: attempt, error, thrown };
      await this.sleep(retryDelayMs(retry, attempt));
    }
  }

  /**
   * Deliver one event to every subscribed endpoint. Returns the number of
   * endpoints attempted (0 when no endpoint subscribes to the event).
   * A failure at one endpoint never blocks the others; after all attempts,
   * throws listing the failed endpoints (URLs only, never secrets) so the
   * caller can audit the failure. No-op when unconfigured.
   */
  async deliver(
    event: WebhookEvent,
    intent: RvnIntent,
    extra: { decision?: Decision; txid?: string; error?: string; holdAging?: WebhookPayload['holdAging']; escalation?: WebhookPayload['escalation'] } = {},
  ): Promise<number> {
    const targets = this.endpointsFor(event, intent.agentId);
    if (targets.length === 0) return 0;
    const body = JSON.stringify(buildWebhookPayload(event, intent, extra));
    const failed: string[] = [];
    for (const config of targets) {
      const result = await this.attemptEndpoint(config, body, event);
      if (!result.ok) {
        // A sender that threw on the final attempt propagates, exactly as
        // it did before dead letters recorded the error instead.
        if (result.thrown !== undefined) throw result.thrown;
        failed.push(config.url);
      }
    }
    if (failed.length > 0) {
      throw new Error(`webhook delivery failed for ${failed.length} endpoint(s): ${failed.join(', ')}`);
    }
    return targets.length;
  }

  /**
   * Per-endpoint outcomes for one event: the URLs that accepted it and
   * the URLs that gave up after retries. Unlike `deliver()`, a sender
   * that throws marks that endpoint failed instead of aborting the
   * fan-out, and nothing throws — the caller audits each endpoint's
   * outcome separately (v0.26.0: WEBHOOK_DELIVERY / WEBHOOK_DELIVERY_FAILED
   * entries carry the endpoint URL, so GET /v1/metrics can report
   * deliveries by endpoint). No-op when unconfigured.
   */
  async deliverDetailed(
    event: WebhookEvent,
    intent: RvnIntent,
    extra: { decision?: Decision; txid?: string; error?: string; holdAging?: WebhookPayload['holdAging']; escalation?: WebhookPayload['escalation'] } = {},
  ): Promise<{
    delivered: string[];
    failed: string[];
    failures: Array<{ endpoint: string; payload: WebhookPayload; attempts: number; error: string }>;
  }> {
    const targets = this.endpointsFor(event, intent.agentId);
    if (targets.length === 0) return { delivered: [], failed: [], failures: [] };
    const payload = buildWebhookPayload(event, intent, extra);
    const body = JSON.stringify(payload);
    const delivered: string[] = [];
    const failed: string[] = [];
    const failures: Array<{ endpoint: string; payload: WebhookPayload; attempts: number; error: string }> = [];
    for (const config of targets) {
      const result = await this.attemptEndpoint(config, body, event);
      if (result.ok) {
        delivered.push(config.url);
      } else {
        failed.push(config.url);
        failures.push({
          endpoint: config.url,
          payload,
          attempts: result.attempts,
          error: result.error ?? 'endpoint did not accept the event after retries',
        });
      }
    }
    return { delivered, failed, failures };
  }

  /**
   * Send a `webhook.test` ping (v0.66.0) to every configured endpoint,
   * or only to the endpoint(s) whose URL matches `endpoint` when given
   * (duplicate URLs with different secrets each get their own ping, so
   * every secret is verified). Per-event subscriptions are ignored on
   * purpose: an endpoint subscribed only to `intent.executed` still
   * needs its reachability and signature handling verified; the
   * per-agent filter is ignored too (the ping carries no agent). Each
   * endpoint's own secret and retry options apply, exactly like a real
   * event. Returns null when `endpoint` names no configured endpoint;
   * an empty `results` when nothing is configured at all. Never throws
   * and never dead-letters — the caller audits each outcome.
   */
  async testPing(
    endpoint?: string,
  ): Promise<{ payload: WebhookTestPayload; results: WebhookTestResult[] } | null> {
    const targets = endpoint === undefined ? this.configs : this.configs.filter((c) => c.url === endpoint);
    if (endpoint !== undefined && targets.length === 0) return null;
    const payload = buildWebhookTestPayload();
    const body = JSON.stringify(payload);
    const results: WebhookTestResult[] = [];
    for (const config of targets) {
      const result = await this.attemptEndpoint(config, body, 'webhook.test');
      results.push({
        endpoint: config.url,
        ok: result.ok,
        attempts: result.attempts,
        ...(result.ok ? {} : { error: result.error ?? 'endpoint did not accept the test ping after retries' }),
      });
    }
    return { payload, results };
  }

  /**
   * Re-send a stored dead-letter payload to its endpoint (v0.58.0). The
   * payload is sent as recorded — same event, same atMs, same intent
   * facts — with an `x-rvn-replay: 1` header so a receiver can tell a
   * replay from the original attempt. When the endpoint is still
   * configured its current secret and retry options apply (so a rotated
   * secret signs the replay); an endpoint that is no longer configured
   * is still replayed to, unsigned, because the operator explicitly
   * asked for the recovery. Never throws: the outcome is reported.
   *
   * Per-agent filtering (v0.67.0): when several entries share the URL,
   * the replay routes to the first whose agent filter admits the
   * payload's agent, so it is signed with that entry's secret. When
   * entries exist for the URL but every one excludes the agent, the
   * replay is refused as `filtered` (attempts 0, nothing sent) — the
   * endpoint declared it does not want that agent's events. Only a URL
   * with no entry at all keeps the unsigned explicit-recovery path.
   */
  async replay(
    endpoint: string,
    payload: WebhookPayload,
  ): Promise<{ ok: boolean; attempts: number; error?: string; filtered?: boolean }> {
    const candidates = this.configs.filter((c) => c.url === endpoint);
    const config = candidates.find((c) => endpointMatchesAgent(c, payload.agentId));
    if (candidates.length > 0 && !config) {
      return {
        ok: false,
        attempts: 0,
        filtered: true,
        error: `endpoint agent filter excludes agent '${payload.agentId}' — nothing sent`,
      };
    }
    const target = config ?? { url: endpoint };
    const result = await this.attemptEndpoint(
      target,
      JSON.stringify(payload),
      payload.event,
      { 'x-rvn-replay': '1' },
      // A stored payload replays under its own schema version; one
      // recorded before versioning existed reads as version 1.
      typeof payload.version === 'number' ? payload.version : WEBHOOK_PAYLOAD_VERSION,
    );
    return { ok: result.ok, attempts: result.attempts, ...(result.error ? { error: result.error } : {}) };
  }
}

/** Build the active dispatcher from the environment; disabled when unconfigured. */
export function webhookDispatcherFromEnv(env: NodeJS.ProcessEnv = process.env): WebhookDispatcher {
  return new WebhookDispatcher(webhookConfigsFromEnv(env), defaultSender, {
    retry: webhookRetryFromEnv(env),
  });
}
