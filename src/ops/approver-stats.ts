/**
 * Approver activity stats (v0.62.0): the payload behind
 * GET /v1/approvers/stats — who resolved what over a recent window, so an
 * operator can see whether approval duty is balanced or one person is the
 * bottleneck. Ops metrics (v0.26.0) count decisions and hold age, but not
 * the approvers behind them; this fills that gap.
 *
 * Derived from the retained audit chain at request time (pure
 * `computeApproverStats`, no I/O), like the metrics: an APPROVAL entry is
 * one recorded approval (a repeat tap by the same approver and a
 * non-roster rejection write no entry, so neither inflates the count), a
 * DENIAL entry is one owner deny, and an APPROVAL carrying
 * `approvalsRequired > 1` is additionally a quorum contribution. Archived
 * slices are not counted — once retention pruning removes entries from
 * the live chain, those resolutions leave the stats (they live in the
 * archive files); `audit.entries` says how much chain the counts cover.
 *
 * Time-to-resolve for a resolution is its entry time minus the hold's
 * DECISION (REQUIRE_APPROVAL) entry time for the same intent. The hold
 * lookup spans the whole retained chain, not just the window, so a hold
 * raised before the window but resolved inside it still contributes its
 * (long) resolve time. A resolution whose hold entry is gone (pruned) or
 * whose duration would be negative still counts toward the approver's
 * totals; it just contributes no duration sample, and
 * `medianTimeToResolveMs` is null when an approver has no samples.
 *
 * The payload carries approver identities (the point of the endpoint)
 * and counts only — no policy internals, no secrets.
 */
import type { AuditEntry } from '../audit.js';

/** Approver key for APPROVAL/DENIAL entries with no usable approver identity. */
export const UNKNOWN_APPROVER = 'unknown';

export interface ApproverActivity {
  approver: string;
  /** Recorded approvals in the window (quorum contributions included). */
  approvals: number;
  /** Owner denies in the window. */
  denies: number;
  /** approvals + denies. */
  total: number;
  /** Of the approvals, how many counted toward a multi-approver quorum. */
  quorumContributions: number;
  /**
   * Median ms from hold raised to this approver's resolution, over the
   * resolutions whose hold entry is in the retained chain; null when
   * there are no such samples.
   */
  medianTimeToResolveMs: number | null;
  /** Most recent approval/deny by this approver in the window (epoch ms). */
  lastActivityAtMs: number;
}

export interface ApproverStats {
  generatedAtMs: number;
  /** Window length in hours (the route clamps it to 1..168, default 24). */
  windowHours: number;
  /** Resolutions at or after this instant (epoch ms) are counted. */
  windowStartMs: number;
  audit: {
    /** Entries in the retained chain (the slice these counts cover). */
    entries: number;
  };
  totals: {
    approvals: number;
    denies: number;
    total: number;
    quorumContributions: number;
    /** Distinct approver identities active in the window. */
    approvers: number;
  };
  /** Busiest first (total desc, then approver name for a stable order). */
  approvers: ApproverActivity[];
}

function median(sorted: number[]): number | null {
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/**
 * Aggregate approver activity from the retained audit entries (ascending
 * by seq) over the window ending at `nowMs`. Pure: reads nothing, writes
 * nothing, never throws on malformed detail (a non-string approver counts
 * under `unknown`, a non-numeric approvalsRequired is not a quorum
 * contribution).
 */
export function computeApproverStats(
  entries: AuditEntry[],
  nowMs: number,
  windowHours: number,
): ApproverStats {
  const windowStartMs = nowMs - windowHours * 60 * 60 * 1000;

  // Hold-raised time per intent, from the whole retained chain: the
  // earliest DECISION entry that held the intent. Later DECISION entries
  // for the same intent (approval-time re-evaluation DENYs, expiry) must
  // not move the start.
  const holdRaisedAtMs = new Map<string, number>();
  for (const entry of entries) {
    if (entry.kind !== 'DECISION' || entry.detail.kind !== 'REQUIRE_APPROVAL') continue;
    const existing = holdRaisedAtMs.get(entry.intentId);
    if (existing === undefined || entry.atMs < existing) {
      holdRaisedAtMs.set(entry.intentId, entry.atMs);
    }
  }

  interface Bucket {
    approvals: number;
    denies: number;
    quorumContributions: number;
    durationsMs: number[];
    lastActivityAtMs: number;
  }
  const buckets = new Map<string, Bucket>();
  for (const entry of entries) {
    if (entry.kind !== 'APPROVAL' && entry.kind !== 'DENIAL') continue;
    if (entry.atMs < windowStartMs) continue;
    const approver =
      typeof entry.detail.approver === 'string' && entry.detail.approver.trim() !== ''
        ? entry.detail.approver
        : UNKNOWN_APPROVER;
    let bucket = buckets.get(approver);
    if (!bucket) {
      bucket = { approvals: 0, denies: 0, quorumContributions: 0, durationsMs: [], lastActivityAtMs: entry.atMs };
      buckets.set(approver, bucket);
    }
    if (entry.kind === 'APPROVAL') {
      bucket.approvals++;
      const required = entry.detail.approvalsRequired;
      if (typeof required === 'number' && required > 1) bucket.quorumContributions++;
    } else {
      bucket.denies++;
    }
    if (entry.atMs > bucket.lastActivityAtMs) bucket.lastActivityAtMs = entry.atMs;
    const raisedAtMs = holdRaisedAtMs.get(entry.intentId);
    if (raisedAtMs !== undefined && entry.atMs >= raisedAtMs) {
      bucket.durationsMs.push(entry.atMs - raisedAtMs);
    }
  }

  const approvers: ApproverActivity[] = [...buckets.entries()]
    .map(([approver, b]) => ({
      approver,
      approvals: b.approvals,
      denies: b.denies,
      total: b.approvals + b.denies,
      quorumContributions: b.quorumContributions,
      medianTimeToResolveMs: median([...b.durationsMs].sort((x, y) => x - y)),
      lastActivityAtMs: b.lastActivityAtMs,
    }))
    .sort((a, b) => b.total - a.total || a.approver.localeCompare(b.approver));

  return {
    generatedAtMs: nowMs,
    windowHours,
    windowStartMs,
    audit: { entries: entries.length },
    totals: {
      approvals: approvers.reduce((n, a) => n + a.approvals, 0),
      denies: approvers.reduce((n, a) => n + a.denies, 0),
      total: approvers.reduce((n, a) => n + a.total, 0),
      quorumContributions: approvers.reduce((n, a) => n + a.quorumContributions, 0),
      approvers: approvers.length,
    },
    approvers,
  };
}
