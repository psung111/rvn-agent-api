/**
 * Approval escalation to a fallback approver (v0.69.0): hold-aging
 * reminders (v0.34.0) go to the same approvers who already ignored the
 * hold, so a vacationing approver can stall a hold until it expires.
 * Escalation is the second, later threshold: once a pending hold is
 * older than `escalateAfterMs`, the server routes it to a fallback —
 * a fallback Telegram chat (TELEGRAM_APPROVAL_FALLBACK_CHAT_ID, with
 * per-agent overrides; see notifier.ts) plus an
 * `intent.hold_escalated` webhook event — exactly once per hold,
 * audited as HOLD_ESCALATED. The fallback message carries the same
 * Approve/Deny buttons, so the fallback approver can act on it
 * directly; for a quorum hold their identity still has to be on the
 * roster to count, exactly like any other approver.
 *
 * Opt-in on purpose: escalation only runs when
 * RVN_HOLD_ESCALATE_AFTER_MS is set to a valid delay AND at least one
 * channel can carry it (a fallback chat or a webhook endpoint) — the
 * server resolves that into `enabled`. With no channel the sweep
 * never marks a hold escalated, so configuring a channel later still
 * escalates holds that crossed the delay in the meantime (subject to
 * expiry). A malformed delay disables escalation rather than falling
 * back to a guessed default: escalating to a fallback person at a
 * time the operator never chose is worse than not escalating.
 *
 * The "once" is a persisted flag on the decision itself
 * (`Decision.holdEscalatedAtMs`), mirroring the aging alert, so a
 * restart cannot lose it or double-fire it. Approving or denying the
 * hold replaces the decision, so the flag clears with the hold.
 *
 *   RVN_HOLD_ESCALATE_AFTER_MS — ms a hold must sit before it
 *                                escalates (1000..7d; unset or
 *                                malformed disables escalation).
 *                                Set it past the aging threshold and
 *                                inside the decision TTL, or the hold
 *                                expires before it can escalate.
 */
import type { Decision, RvnIntent } from '../policy/types.js';
import type { WebhookEvent } from '../webhooks/dispatcher.js';
import { quorumProgressOf, type QuorumProgress } from './hold-aging.js';

export interface HoldEscalationConfig {
  /**
   * Whether the sweep runs: a valid delay is configured and at least
   * one channel (fallback chat or webhook) can carry the escalation.
   * The server resolves the channel half; `escalationConfigFromEnv`
   * alone reports the delay half.
   */
  enabled: boolean;
  /** ms a hold must sit unapproved before it escalates; null when unset/malformed. */
  escalateAfterMs: number | null;
}

const MAX_ESCALATE_AFTER_MS = 7 * 24 * 3600 * 1000; // 7 days

/**
 * Lenient env parsing with an opt-in stance: unset, non-integer, or
 * out-of-range delays disable escalation (never a startup crash, and
 * never a guessed default delay). `enabled` here means only "a valid
 * delay is set" — the server ANDs in channel availability.
 */
export function escalationConfigFromEnv(env: NodeJS.ProcessEnv = process.env): HoldEscalationConfig {
  const raw = env.RVN_HOLD_ESCALATE_AFTER_MS;
  if (raw === undefined) return { enabled: false, escalateAfterMs: null };
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1000 || n > MAX_ESCALATE_AFTER_MS) {
    return { enabled: false, escalateAfterMs: null };
  }
  return { enabled: true, escalateAfterMs: n };
}

/** The escalation payload carried on the webhook event and the audit entry. */
export interface HoldEscalationInfo {
  ageMs: number;
  escalateAfterMs: number;
  quorum?: QuorumProgress;
}

export function holdEscalationInfoOf(decision: Decision, ageMs: number, escalateAfterMs: number): HoldEscalationInfo {
  const quorum = quorumProgressOf(decision);
  return { ageMs, escalateAfterMs, ...(quorum ? { quorum } : {}) };
}

/** A hold is due for its (single) escalation at nowMs. */
export function isHoldEscalationDue(decision: Decision, escalateAfterMs: number, nowMs: number): boolean {
  if (decision.kind !== 'REQUIRE_APPROVAL') return false;
  if (decision.holdEscalatedAtMs !== undefined) return false;
  return nowMs - decision.decidedAtMs >= escalateAfterMs;
}

export interface HoldEscalationDeps {
  /** Pending holds (REQUIRE_APPROVAL, unexpired) at sweep time. */
  pending: Array<{ intent: RvnIntent; decision: Decision }>;
  /**
   * Notify the fallback approver (Telegram fallback chat). Resolves
   * true when a message actually went to a fallback chat distinct
   * from the primary chat; false when no fallback is configured for
   * this agent or it is the same chat (no duplicate ping). Throws
   * only on a send failure.
   */
  notifyEscalation: (intent: RvnIntent, decision: Decision, ageMs: number) => Promise<boolean>;
  /** Deliver the webhook event; never throws into the sweep (mirrors the server helper). */
  deliverWebhook: (
    event: WebhookEvent,
    intent: RvnIntent,
    extra: { decision?: Decision; escalation?: HoldEscalationInfo },
  ) => Promise<void>;
  /** Append the HOLD_ESCALATED audit entry. */
  audit: (kind: string, intentId: string, agentId: string, detail: Record<string, unknown>) => Promise<unknown>;
  /** Persist the escalated flag on the decision. */
  markEscalated: (intentId: string, decision: Decision) => Promise<void>;
  /** Optional log sink for per-hold failures (the sweep never throws). */
  log?: (message: string) => void;
}

export interface HoldEscalationResult {
  /** Pending holds examined. */
  checked: number;
  /** Intent ids that escalated this sweep. */
  escalated: string[];
}

/**
 * One sweep: escalate every due hold exactly once. Mirrors the aging
 * sweep's failure stance — a channel failure never blocks the other
 * channel, the audit, or the flag, but a hold whose flag could not be
 * persisted is NOT counted as escalated, so the next sweep retries it
 * instead of silently dropping the escalation. A disabled config (or
 * a null delay) examines nothing and marks nothing.
 */
export async function checkHoldEscalation(
  config: HoldEscalationConfig,
  deps: HoldEscalationDeps,
  nowMs: number = Date.now(),
): Promise<HoldEscalationResult> {
  const result: HoldEscalationResult = { checked: deps.pending.length, escalated: [] };
  if (!config.enabled || config.escalateAfterMs === null) return result;
  const escalateAfterMs = config.escalateAfterMs;
  for (const { intent, decision } of deps.pending) {
    if (!isHoldEscalationDue(decision, escalateAfterMs, nowMs)) continue;
    const ageMs = nowMs - decision.decidedAtMs;
    const info = holdEscalationInfoOf(decision, ageMs, escalateAfterMs);
    let notified = false;
    try {
      notified = await deps.notifyEscalation(intent, decision, ageMs);
    } catch (err) {
      deps.log?.(`hold-escalation notify failed for ${intent.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      await deps.deliverWebhook('intent.hold_escalated', intent, { decision, escalation: info });
    } catch (err) {
      deps.log?.(`hold-escalation webhook failed for ${intent.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      await deps.markEscalated(intent.id, { ...decision, holdEscalatedAtMs: nowMs });
    } catch (err) {
      deps.log?.(`hold-escalation mark failed for ${intent.id}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    try {
      await deps.audit('HOLD_ESCALATED', intent.id, intent.agentId, {
        ageMs,
        escalateAfterMs,
        notified,
        ...(info.quorum
          ? {
              approvalsReceived: info.quorum.approvalsReceived,
              approvalsRequired: info.quorum.approvalsRequired,
              ...(info.quorum.approversTotal !== undefined ? { approversTotal: info.quorum.approversTotal } : {}),
            }
          : {}),
      });
    } catch (err) {
      deps.log?.(`hold-escalation audit failed for ${intent.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
    result.escalated.push(intent.id);
  }
  return result;
}
