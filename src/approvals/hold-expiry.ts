/**
 * Hold expiry (v0.44.0): a decision's TTL already makes approving a stale
 * hold fail with 410, but nothing ever closes the hold — it sits in the
 * pending list forever, approvers keep seeing an intent they can no longer
 * act on, and no audit entry or webhook records that it died. The sweep
 * resolves expired holds as DENY with reason code DECISION_EXPIRED, audited
 * as a DECISION with `expired: true` and announced with the existing
 * `intent.denied` webhook event, so the pending list only ever holds
 * actionable intents and subscribers learn the hold ended.
 *
 * Expiry needs no threshold of its own: the deadline is the decision's own
 * `expiresAtMs`, set from the policy's `decisionTtlSeconds` at submit
 * time. The only config is the sweep interval.
 *
 * Config comes from the environment, lenient like the hold-aging and
 * rate-limit config: an invalid value falls back to the default, never a
 * startup crash.
 *
 *   RVN_HOLD_EXPIRY_CHECK_MS — ms between sweeps inside the server
 *                               (default 60000; 1000..1h).
 */
import { isExpired } from '../policy/evaluate.js';
import type { Decision, RvnIntent } from '../policy/types.js';

export interface HoldExpiryConfig {
  /** ms between sweeps inside the server. */
  checkIntervalMs: number;
}

export const DEFAULT_HOLD_EXPIRY: HoldExpiryConfig = {
  checkIntervalMs: 60000,
};

const MAX_CHECK_INTERVAL_MS = 3600 * 1000; // 1 hour

function parseIntInRange(value: string | undefined, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

/** Lenient env parsing: anything malformed falls back to the default. */
export function holdExpiryConfigFromEnv(env: NodeJS.ProcessEnv = process.env): HoldExpiryConfig {
  return {
    checkIntervalMs: parseIntInRange(
      env.RVN_HOLD_EXPIRY_CHECK_MS,
      1000,
      MAX_CHECK_INTERVAL_MS,
      DEFAULT_HOLD_EXPIRY.checkIntervalMs,
    ),
  };
}

/** A hold is expired once its decision TTL has passed. */
export function isHoldExpired(decision: Decision, nowMs: number): boolean {
  return decision.kind === 'REQUIRE_APPROVAL' && isExpired(decision, nowMs);
}

export interface HoldExpiryDeps {
  /** Expired pending holds (REQUIRE_APPROVAL, past their TTL) at sweep time. */
  pending: Array<{ intent: RvnIntent; decision: Decision }>;
  /**
   * Resolve one expired hold: audit the DECISION, mark it DENY with
   * DECISION_EXPIRED, and deliver the intent.denied webhook. Throws on
   * failure — the sweep logs it and retries the hold on the next sweep
   * (it is still pending, so it is not lost).
   */
  expire: (intent: RvnIntent, decision: Decision, nowMs: number) => Promise<void>;
  /** Optional log sink for per-hold failures (the sweep never throws). */
  log?: (message: string) => void;
}

export interface HoldExpiryResult {
  /** Pending holds examined. */
  checked: number;
  /** Intent ids whose holds expired this sweep. */
  expired: string[];
}

/**
 * One sweep: expire every due hold. A failure on one hold never blocks
 * the others, and a hold whose expiry failed is not counted — it stays
 * pending, so the next sweep retries it instead of silently dropping it.
 */
export async function checkHoldExpiry(
  deps: HoldExpiryDeps,
  nowMs: number = Date.now(),
): Promise<HoldExpiryResult> {
  const result: HoldExpiryResult = { checked: deps.pending.length, expired: [] };
  for (const { intent, decision } of deps.pending) {
    if (!isHoldExpired(decision, nowMs)) continue;
    try {
      await deps.expire(intent, decision, nowMs);
    } catch (err) {
      deps.log?.(`hold-expiry failed for ${intent.id}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    result.expired.push(intent.id);
  }
  return result;
}
