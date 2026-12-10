import type { IntentKind, RvnPolicy } from './types.js';

/**
 * Rate limiting (v0.18.0 slice 1, v0.19.0 slice 2, v0.20.0 slice 3,
 * v0.21.0 slice 4): per-agent token-bucket operation limits as a policy
 * dimension.
 *
 * A policy opts in by setting BOTH fields; either one missing (or
 * invalid) means unlimited, so every pre-existing policy keeps working
 * unchanged:
 *
 *   rateLimitMaxOps        — bucket capacity: the burst size, in operations
 *   rateLimitWindowSeconds — the window over which a full bucket refills
 *
 * The bucket refills continuously at maxOps / windowSeconds tokens per
 * second, so a 10-op / 60s bucket allows a burst of 10, then roughly one
 * op every 6s sustained. Tokens are fractional internally; an operation
 * needs a whole token. A fresh bucket starts full.
 *
 * Slice 1 scope: one bucket per agent, shared across all operation kinds
 * (issue / reissue / sub-asset / unique / transfer) — the limit is on how
 * fast an agent submits, not on any single kind.
 *
 * Slice 4 adds per-kind buckets: `rateLimitKindLimits` maps an intent
 * kind to its own { maxOps, windowSeconds }. A kind bucket layers on top
 * of the agent-wide bucket — a submit must pass both, spending a token
 * from each — so an operator can cap the fast, cheap op (transfers) or
 * the supply-creating ops (issues) separately from the agent's total
 * velocity. A kind bucket is keyed `${agentId}:${kind}` in the same
 * TokenBucket, so it persists through the same store seam (v0.20.0)
 * with no schema change, and the stats endpoint reports it under
 * `kinds`. A submit that fails either gate spends from neither bucket,
 * so a kind-limit 429 never burns an agent-wide token (and vice versa);
 * the refilled level of an exhausted bucket is still recorded, exactly
 * as the single-bucket gate already did, so a restart cannot
 * double-count refill.
 *
 * Slice 3 persists buckets in the store (see src/store/types.ts): the
 * server restores every saved bucket at boot and writes a bucket back
 * after every gate evaluation, so a restart no longer refills an
 * exhausted bucket. A bucket saved under a policy that has since changed
 * is simply reinterpreted under the new config — refill math clamps the
 * balance to the new capacity, and a bucket whose window shrank refills
 * faster, never slower than the saved state implies. Persistence is
 * best-effort: a failed write is logged and never fails the submit that
 * produced it, and the in-memory bucket still enforces the limit for the
 * life of the process.
 *
 * Slice 2 adds a read-only snapshot (GET /v1/ratelimit/:agentId): the
 * current whole-token balance, refill rate, and time until the next token
 * and until full — computed from the same refill math as wouldAllow, but
 * never spending a token and never advancing the bucket's clock, so
 * reading stats can neither throttle nor un-throttle an agent.
 *
 * The gate lives in the server, not in evaluateIntent: it consumes a
 * token on every real submit (even one the policy engine would deny, so
 * a flood of denied attempts still throttles), never on simulate (which
 * peeks via wouldAllow instead, so a dry run reports the DENY it would
 * get without spending a token), and never on approve/deny (resolving a
 * hold is not a new operation).
 */

export interface RateLimitConfig {
  maxOps: number;
  windowSeconds: number;
}

/** Every intent kind a per-kind bucket may be configured for. */
export const KNOWN_RATE_LIMIT_KINDS: readonly IntentKind[] = [
  'issue_asset',
  'transfer_asset',
  'reissue_asset',
  'issue_subasset',
  'issue_unique',
  'issue_restricted',
  'issue_qualifier',
  'freeze_asset_address',
  'unfreeze_asset_address',
  'add_tag',
  'remove_tag',
];

/**
 * Store / TokenBucket key for one kind bucket. Agent ids never contain
 * ':', and intent kinds never do either, so `${agentId}:${kind}` cannot
 * collide with a bare agent key or with another kind's bucket.
 */
export function rateLimitKindKey(agentId: string, kind: IntentKind): string {
  return `${agentId}:${kind}`;
}

/**
 * Lenient parse of the per-kind limits for stored policies: returns only
 * the valid entries — unknown kinds, non-object entries, half pairs,
 * and non-positive / non-integer values are skipped, so a malformed
 * entry degrades to unlimited for that kind, never a crash.
 */
export function rateLimitsPerKindFromPolicy(
  policy: RvnPolicy,
): Partial<Record<IntentKind, RateLimitConfig>> {
  const raw = policy.rateLimitKindLimits;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Partial<Record<IntentKind, RateLimitConfig>> = {};
  for (const [kind, cfg] of Object.entries(raw)) {
    if (!(KNOWN_RATE_LIMIT_KINDS as readonly string[]).includes(kind)) continue;
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
    const { maxOps, windowSeconds } = cfg as Partial<RateLimitConfig>;
    if (
      typeof maxOps !== 'number' ||
      typeof windowSeconds !== 'number' ||
      !Number.isInteger(maxOps) ||
      !Number.isInteger(windowSeconds) ||
      maxOps <= 0 ||
      windowSeconds <= 0
    ) {
      continue;
    }
    out[kind as IntentKind] = { maxOps, windowSeconds };
  }
  return out;
}

/**
 * Strict validation for PUT / preset-override writes: returns an error
 * string, or undefined when valid. The map itself must be an object;
 * every key must be a known intent kind, and every entry must carry
 * both maxOps and windowSeconds as positive integers.
 */
export function validateRateLimitKindFields(
  policy: Partial<Pick<RvnPolicy, 'rateLimitKindLimits'>>,
): string | undefined {
  const raw = policy.rateLimitKindLimits;
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return 'rateLimitKindLimits must be an object mapping intent kind to { maxOps, windowSeconds }';
  }
  for (const [kind, cfg] of Object.entries(raw)) {
    if (!(KNOWN_RATE_LIMIT_KINDS as readonly string[]).includes(kind)) {
      return `rateLimitKindLimits has unknown kind '${kind}' (known: ${KNOWN_RATE_LIMIT_KINDS.join(', ')})`;
    }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
      return `rateLimitKindLimits['${kind}'] must be an object with maxOps and windowSeconds`;
    }
    const { maxOps, windowSeconds } = cfg as Partial<RateLimitConfig>;
    if (maxOps === undefined || windowSeconds === undefined) {
      return `rateLimitKindLimits['${kind}'] must set both maxOps and windowSeconds`;
    }
    if (typeof maxOps !== 'number' || !Number.isInteger(maxOps) || maxOps <= 0) {
      return `rateLimitKindLimits['${kind}'].maxOps must be a positive integer`;
    }
    if (typeof windowSeconds !== 'number' || !Number.isInteger(windowSeconds) || windowSeconds <= 0) {
      return `rateLimitKindLimits['${kind}'].windowSeconds must be a positive integer`;
    }
  }
  return undefined;
}

/** Lenient parse for stored policies: anything malformed degrades to unlimited, never a crash. */
export function rateLimitFromPolicy(policy: RvnPolicy): RateLimitConfig | undefined {
  const { rateLimitMaxOps, rateLimitWindowSeconds } = policy;
  if (
    typeof rateLimitMaxOps !== 'number' ||
    typeof rateLimitWindowSeconds !== 'number' ||
    !Number.isInteger(rateLimitMaxOps) ||
    !Number.isInteger(rateLimitWindowSeconds) ||
    rateLimitMaxOps <= 0 ||
    rateLimitWindowSeconds <= 0
  ) {
    return undefined;
  }
  return { maxOps: rateLimitMaxOps, windowSeconds: rateLimitWindowSeconds };
}

/** Strict validation for PUT / preset-override writes: returns an error string, or undefined when valid. */
export function validateRateLimitFields(
  policy: Partial<Pick<RvnPolicy, 'rateLimitMaxOps' | 'rateLimitWindowSeconds'>>,
): string | undefined {
  const { rateLimitMaxOps, rateLimitWindowSeconds } = policy;
  const maxSet = rateLimitMaxOps !== undefined;
  const windowSet = rateLimitWindowSeconds !== undefined;
  if (maxSet !== windowSet) {
    return 'rateLimitMaxOps and rateLimitWindowSeconds must be set together';
  }
  if (!maxSet) return undefined;
  if (
    typeof rateLimitMaxOps !== 'number' ||
    !Number.isInteger(rateLimitMaxOps) ||
    rateLimitMaxOps <= 0
  ) {
    return 'rateLimitMaxOps must be a positive integer';
  }
  if (
    typeof rateLimitWindowSeconds !== 'number' ||
    !Number.isInteger(rateLimitWindowSeconds) ||
    rateLimitWindowSeconds <= 0
  ) {
    return 'rateLimitWindowSeconds must be a positive integer';
  }
  return undefined;
}

/**
 * Durable bucket state, as stored in the store seam. `tokens` is
 * fractional (refill is continuous); `updatedMs` is the instant the
 * balance was last computed, so refill across a restart is exactly the
 * elapsed time since this timestamp — never a double-count.
 */
export interface BucketState {
  tokens: number;
  updatedMs: number;
}

// Fractional refill accumulates in floating point, so a bucket refilled
// to exactly one token can compute as 0.9999999999. Treat anything within
// this epsilon of a whole token as that token — the error this admits is
// microseconds of refill, not a real extra operation.
const TOKEN_EPSILON = 1e-9;

/** In-memory token buckets keyed by an opaque string (the server keys by agentId). */
export class TokenBucket {
  private buckets = new Map<string, BucketState>();

  private refilled(key: string, config: RateLimitConfig, nowMs: number): BucketState {
    const existing = this.buckets.get(key);
    if (!existing) {
      return { tokens: config.maxOps, updatedMs: nowMs };
    }
    // A backwards clock must never drain the bucket.
    const elapsedMs = Math.max(0, nowMs - existing.updatedMs);
    const refill = (elapsedMs / (config.windowSeconds * 1000)) * config.maxOps;
    return {
      tokens: Math.min(config.maxOps, existing.tokens + refill),
      updatedMs: nowMs,
    };
  }

  /** True when an operation right now would find a whole token — without spending one. */
  wouldAllow(key: string, config: RateLimitConfig, nowMs: number = Date.now()): boolean {
    return this.refilled(key, config, nowMs).tokens >= 1 - TOKEN_EPSILON;
  }

  /** Spend one token when available; returns false (and spends nothing) when the bucket is empty. */
  tryConsume(key: string, config: RateLimitConfig, nowMs: number = Date.now()): boolean {
    const state = this.refilled(key, config, nowMs);
    if (state.tokens < 1 - TOKEN_EPSILON) {
      // Persist the refilled level so a later call does not double-count
      // the same elapsed refill, but do not spend what is not there.
      this.buckets.set(key, state);
      return false;
    }
    this.buckets.set(key, { tokens: Math.max(0, state.tokens - 1), updatedMs: nowMs });
    return true;
  }

  /**
   * The bucket's stored state for one key, for persistence — a copy, so
   * callers cannot mutate the live bucket through it. Undefined when the
   * key has never been touched (a fresh bucket, which restores as full).
   */
  stored(key: string): BucketState | undefined {
    const state = this.buckets.get(key);
    return state ? { ...state } : undefined;
  }

  /**
   * Dump every bucket's stored state, for persistence. Fresh (never
   * touched) keys are absent — they restore as full, which is what a
   * dump of a full bucket would round-trip to anyway.
   */
  dump(): Array<{ key: string; state: BucketState }> {
    return [...this.buckets.entries()].map(([key, state]) => ({ key, state: { ...state } }));
  }

  /**
   * Restore one bucket from persisted state. Malformed states (non-finite
   * numbers, negative tokens, negative timestamps) are ignored, never
   * stored — a corrupt row must not take the gate down. A restored
   * balance above the current capacity is harmless: refill math clamps
   * it on the next evaluation.
   */
  restore(key: string, state: BucketState): void {
    if (
      !state ||
      typeof state.tokens !== 'number' ||
      typeof state.updatedMs !== 'number' ||
      !Number.isFinite(state.tokens) ||
      !Number.isFinite(state.updatedMs) ||
      state.tokens < 0 ||
      state.updatedMs < 0
    ) {
      return;
    }
    this.buckets.set(key, { ...state });
  }

  /**
   * Read-only snapshot of a bucket: the current whole-token balance,
   * refill rate, and time until the next token and until full. Pure —
   * it uses the same refill math as wouldAllow but neither spends a
   * token nor stores the refilled level, so reading stats never changes
   * what the next submit sees. A never-touched bucket reports full.
   */
  snapshot(key: string, config: RateLimitConfig, nowMs: number = Date.now()): RateLimitStats {
    const tokens = this.refilled(key, config, nowMs).tokens;
    const rate = config.maxOps / config.windowSeconds;
    const whole = Math.min(config.maxOps, Math.floor(tokens + TOKEN_EPSILON));
    const full = tokens >= config.maxOps - TOKEN_EPSILON;
    // Time until the next whole token: a bucket at exactly N tokens
    // needs one full token's worth of refill, not zero.
    const secondsUntilNextToken = full ? 0 : (whole + 1 - tokens) / rate;
    return {
      maxOps: config.maxOps,
      windowSeconds: config.windowSeconds,
      tokensAvailable: whole,
      refillRatePerSecond: rate,
      secondsUntilNextToken,
      secondsUntilFull: full ? 0 : (config.maxOps - tokens) / rate,
      wouldAllow: tokens >= 1 - TOKEN_EPSILON,
    };
  }
}

/** Read-only rate-limit state for one agent, as served by GET /v1/ratelimit/:agentId. */
export interface RateLimitStats {
  maxOps: number;
  windowSeconds: number;
  /** Whole tokens available right now (fractional refill rounded down). */
  tokensAvailable: number;
  /** Continuous refill rate, in tokens per second. */
  refillRatePerSecond: number;
  /** Seconds until the next whole token refills (0 when the bucket is full). */
  secondsUntilNextToken: number;
  /** Seconds until the bucket is completely full (0 when full). */
  secondsUntilFull: number;
  /** Whether a submit right now would find a whole token. */
  wouldAllow: boolean;
}
