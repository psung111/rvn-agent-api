/**
 * Scheduled dead-letter auto-replay (v0.61.0): manual replay (v0.58.0)
 * recovers a missed webhook once an operator notices, but an endpoint
 * that recovers at 3am waits for that operator. This opt-in sweep
 * replays pending letters on an interval, oldest first, through the
 * exact same replay path as the manual routes — same stored payload,
 * same audit entries (plus `autoReplay: true`) — so transient outages
 * heal themselves.
 *
 * Three guards keep a still-down endpoint from being hammered:
 *
 *   - a per-letter cooldown: a letter is eligible only once
 *     `cooldownMs` has passed since its creation or its last replay,
 *     whichever is later, so a fresh failure is not retried instantly
 *     and a repeatedly failing letter backs off to the cooldown cadence;
 *   - a per-endpoint stop: after one letter to an endpoint fails in a
 *     sweep, the remaining letters for that endpoint are skipped for
 *     that sweep (their cooldowns are untouched) — one probe per sweep
 *     per down endpoint, not one per queued letter;
 *   - the per-agent filter (v0.67.0): a letter whose agent the
 *     endpoint's filter now excludes is skipped without sending (and
 *     without consuming the batch limit or marking the endpoint down);
 *   - a max age: letters older than `maxAgeMs` are never auto-replayed.
 *     They stay pending for an operator to inspect and replay (or not)
 *     manually — auto-replay never drops a letter, it only declines to
 *     resend a very stale event on its own.
 *
 * Config comes from the environment and is opt-in: the sweep runs only
 * when RVN_WEBHOOK_AUTO_REPLAY_INTERVAL_MS is set to a valid interval.
 * An unset, zero, or malformed interval disables it — a typo must never
 * silently enable (or silently retime) background resends. The other
 * knobs are lenient like the webhook retry config: an invalid value
 * falls back to its default, never a startup crash.
 *
 *   RVN_WEBHOOK_AUTO_REPLAY_INTERVAL_MS — ms between sweeps
 *     (1000..3600000; unset/0/invalid = disabled).
 *   RVN_WEBHOOK_AUTO_REPLAY_COOLDOWN_MS — per-letter cooldown
 *     (default 300000 = 5m; 0..86400000).
 *   RVN_WEBHOOK_AUTO_REPLAY_MAX_AGE_MS — oldest letter age the sweep
 *     will resend (default 604800000 = 7d; 60000..31536000000).
 *   RVN_WEBHOOK_AUTO_REPLAY_BATCH_LIMIT — max letters attempted per
 *     sweep (default 50; 1..200, matching the manual batch replay).
 */
import type { WebhookDeadLetter } from './dead-letter.js';

export interface DeadLetterAutoReplayConfig {
  /** True only when a valid interval was configured. */
  enabled: boolean;
  /** ms between sweeps; 0 when disabled. */
  intervalMs: number;
  /** Per-letter cooldown since creation / last replay. */
  cooldownMs: number;
  /** Letters older than this are left for manual replay. */
  maxAgeMs: number;
  /** Max letters attempted per sweep. */
  batchLimit: number;
}

export const DEFAULT_AUTO_REPLAY_COOLDOWN_MS = 300_000; // 5 minutes
export const DEFAULT_AUTO_REPLAY_MAX_AGE_MS = 604_800_000; // 7 days
export const DEFAULT_AUTO_REPLAY_BATCH_LIMIT = 50;

const MIN_INTERVAL_MS = 1000;
const MAX_INTERVAL_MS = 3600_000; // 1 hour
const MAX_COOLDOWN_MS = 86_400_000; // 1 day
const MIN_MAX_AGE_MS = 60_000; // 1 minute
const MAX_MAX_AGE_MS = 31_536_000_000; // 365 days
const MAX_BATCH_LIMIT = 200;

function parseIntInRange(
  value: string | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

/**
 * Parse the auto-replay config. The interval is the opt-in switch and
 * is parsed strictly (anything unusable disables the sweep); the other
 * fields fall back to their defaults when malformed.
 */
export function deadLetterAutoReplayConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): DeadLetterAutoReplayConfig {
  const intervalMs = parseIntInRange(
    env.RVN_WEBHOOK_AUTO_REPLAY_INTERVAL_MS,
    MIN_INTERVAL_MS,
    MAX_INTERVAL_MS,
    0,
  );
  return {
    enabled: intervalMs > 0,
    intervalMs,
    cooldownMs: parseIntInRange(
      env.RVN_WEBHOOK_AUTO_REPLAY_COOLDOWN_MS,
      0,
      MAX_COOLDOWN_MS,
      DEFAULT_AUTO_REPLAY_COOLDOWN_MS,
    ),
    maxAgeMs: parseIntInRange(
      env.RVN_WEBHOOK_AUTO_REPLAY_MAX_AGE_MS,
      MIN_MAX_AGE_MS,
      MAX_MAX_AGE_MS,
      DEFAULT_AUTO_REPLAY_MAX_AGE_MS,
    ),
    batchLimit: parseIntInRange(
      env.RVN_WEBHOOK_AUTO_REPLAY_BATCH_LIMIT,
      1,
      MAX_BATCH_LIMIT,
      DEFAULT_AUTO_REPLAY_BATCH_LIMIT,
    ),
  };
}

export type AutoReplayEligibility = 'eligible' | 'resolved' | 'too_old' | 'cooldown';

/**
 * Whether one letter may be auto-replayed at `nowMs`. Boundaries are
 * inclusive: a letter exactly `maxAgeMs` old, or exactly `cooldownMs`
 * past its last attempt, is eligible.
 */
export function autoReplayEligibility(
  letter: WebhookDeadLetter,
  config: DeadLetterAutoReplayConfig,
  nowMs: number,
): AutoReplayEligibility {
  if (letter.resolvedAtMs !== undefined) return 'resolved';
  if (nowMs - letter.createdAtMs > config.maxAgeMs) return 'too_old';
  const lastAttemptMs = Math.max(letter.createdAtMs, letter.lastReplayAtMs ?? 0);
  if (nowMs - lastAttemptMs < config.cooldownMs) return 'cooldown';
  return 'eligible';
}

export interface DeadLetterAutoReplayDeps {
  /** Pending letters (any order; the sweep sorts oldest first). */
  pending: WebhookDeadLetter[];
  /**
   * Replay one letter through the manual-replay path. Resolves with
   * whether the endpoint accepted it; a throw counts as a failure for
   * that letter (and its endpoint) and never aborts the sweep.
   */
  replay: (letter: WebhookDeadLetter) => Promise<{ ok: boolean; filtered?: boolean }>;
  /** Optional log sink for per-letter failures (the sweep never throws). */
  log?: (message: string) => void;
}

export interface DeadLetterAutoReplayResult {
  /** Letters examined. */
  checked: number;
  /** Letters actually re-sent this sweep (<= batchLimit). */
  attempted: number;
  /** Attempted letters the endpoint accepted. */
  delivered: number;
  /** Attempted letters the endpoint still refused (or that threw). */
  failed: number;
  /** Letters skipped: still inside their cooldown. */
  skippedCooldown: number;
  /** Letters skipped: older than maxAgeMs (left for manual replay). */
  skippedTooOld: number;
  /** Eligible letters skipped because their endpoint already failed this sweep. */
  skippedEndpointDown: number;
  /** Eligible letters not reached because the batch limit was spent. */
  skippedBatchLimit: number;
  /**
   * Letters the endpoint's per-agent filter now excludes (v0.67.0):
   * not sent, not counted as attempted, and the endpoint is not marked
   * down — its other agents' letters still replay this sweep.
   */
  skippedFiltered: number;
}

/**
 * One sweep: replay eligible pending letters oldest first, at most
 * `batchLimit` attempts. Ineligible letters never consume the batch
 * limit, so a queue head of cooling-down or too-old letters cannot
 * starve newer eligible ones behind it.
 */
export async function checkDeadLetterAutoReplay(
  config: DeadLetterAutoReplayConfig,
  deps: DeadLetterAutoReplayDeps,
  nowMs: number = Date.now(),
): Promise<DeadLetterAutoReplayResult> {
  const result: DeadLetterAutoReplayResult = {
    checked: deps.pending.length,
    attempted: 0,
    delivered: 0,
    failed: 0,
    skippedCooldown: 0,
    skippedTooOld: 0,
    skippedEndpointDown: 0,
    skippedBatchLimit: 0,
    skippedFiltered: 0,
  };
  const ordered = [...deps.pending].sort(
    (a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id),
  );
  const downEndpoints = new Set<string>();
  for (const letter of ordered) {
    const eligibility = autoReplayEligibility(letter, config, nowMs);
    if (eligibility === 'resolved') continue;
    if (eligibility === 'too_old') {
      result.skippedTooOld++;
      continue;
    }
    if (eligibility === 'cooldown') {
      result.skippedCooldown++;
      continue;
    }
    if (downEndpoints.has(letter.endpoint)) {
      result.skippedEndpointDown++;
      continue;
    }
    if (result.attempted >= config.batchLimit) {
      result.skippedBatchLimit++;
      continue;
    }
    result.attempted++;
    let ok: boolean;
    let filtered = false;
    try {
      const outcome = await deps.replay(letter);
      ok = outcome.ok;
      filtered = outcome.filtered === true;
    } catch (err) {
      deps.log?.(
        `dead-letter auto-replay failed for ${letter.id}: ` +
          (err instanceof Error ? err.message : String(err)),
      );
      ok = false;
    }
    if (filtered) {
      // Nothing was sent (v0.67.0 agent filter): the letter does not
      // consume the batch limit and the endpoint is not down.
      result.attempted--;
      result.skippedFiltered++;
      continue;
    }
    if (ok) {
      result.delivered++;
    } else {
      result.failed++;
      downEndpoints.add(letter.endpoint);
    }
  }
  return result;
}
