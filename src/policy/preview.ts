import { createsSupply, evaluateIntent, InMemoryIssueLedger } from './evaluate.js';
import type { Decision, DecisionKind, RvnIntent, RvnPolicy } from './types.js';

/**
 * Policy change impact preview (v0.65.0): re-evaluate an agent's recent
 * intents under a proposed policy and report how many stored decisions
 * would have come out differently, so tightening a cap is an informed
 * change instead of a surprise.
 *
 * The replay is chronological (oldest first), each intent evaluated at
 * its own requestedAtMs against a fresh in-memory issue ledger and the
 * intents before it as the anomaly baseline — the same inputs the live
 * submit path saw, except the policy. A supply-creating intent the
 * proposed policy ALLOWs records against the replay ledger (it would
 * have executed); a hold records nothing, exactly like the live path,
 * where the ledger is written at execution time. The live store,
 * ledger, rate-limit buckets, and audit chain are never touched.
 *
 * Scope, stated plainly: this is the policy engine's verdict only. The
 * submit-time gates that are not policy — rate limiting, funding, IPFS
 * metadata, restricted-tag checks — are not replayed (their inputs,
 * like the wallet balance at the time, are not recorded), and the
 * comparison is against the stored decision, which approval, denial,
 * and expiry may have rewritten since submit. A change therefore means
 * "the proposed policy's verdict differs from the decision on record",
 * which is the number an operator tightening a cap needs.
 */

export interface PolicyPreviewEntry {
  intent: RvnIntent;
  decision?: Decision;
}

export interface PolicyPreviewChange {
  intentId: string;
  kind: RvnIntent['kind'];
  assetName: string;
  qtyBaseUnits: string;
  destination: string;
  requestedAtMs: number;
  stored: { kind: DecisionKind; reasonCodes: string[] };
  proposed: { kind: DecisionKind; reasonCodes: string[]; quorumRequired?: number };
}

export interface PolicyPreview {
  agentId: string;
  /** Intents replayed (the recent window the caller fetched). */
  evaluated: number;
  /** Replayed intents with a stored decision to compare against. */
  compared: number;
  /** Replayed intents with no stored decision (counted in the replay, not compared). */
  withoutStoredDecision: number;
  changed: number;
  unchanged: number;
  /** Zero-filled counts keyed `STORED->PROPOSED`, e.g. `ALLOW->DENY`. */
  transitions: Record<string, number>;
  byStoredKind: Record<DecisionKind, number>;
  byProposedKind: Record<DecisionKind, number>;
  /** Only the intents whose verdict would change, newest first. */
  changes: PolicyPreviewChange[];
}

const KINDS: DecisionKind[] = ['ALLOW', 'REQUIRE_APPROVAL', 'DENY'];

export async function previewPolicyImpact(
  agentId: string,
  entries: PolicyPreviewEntry[],
  proposed: RvnPolicy,
): Promise<PolicyPreview> {
  const chronological = [...entries].sort(
    (a, b) =>
      a.intent.requestedAtMs - b.intent.requestedAtMs ||
      a.intent.id.localeCompare(b.intent.id),
  );
  const transitions: Record<string, number> = {};
  for (const from of KINDS) {
    for (const to of KINDS) transitions[`${from}->${to}`] = 0;
  }
  const byStoredKind: Record<DecisionKind, number> = {
    ALLOW: 0,
    REQUIRE_APPROVAL: 0,
    DENY: 0,
  };
  const byProposedKind: Record<DecisionKind, number> = {
    ALLOW: 0,
    REQUIRE_APPROVAL: 0,
    DENY: 0,
  };
  const changes: PolicyPreviewChange[] = [];
  let compared = 0;
  let withoutStoredDecision = 0;

  const ledger = new InMemoryIssueLedger();
  const history: RvnIntent[] = [];
  for (const { intent, decision } of chronological) {
    const verdict = await evaluateIntent(
      intent,
      proposed,
      ledger,
      intent.requestedAtMs,
      history,
    );
    // The replay ledger mirrors the live one: written at execution,
    // which a proposed ALLOW would have reached. Holds and denies
    // record nothing, so a tightened budget binds exactly where the
    // counterfactual executions would have spent it.
    if (verdict.kind === 'ALLOW' && createsSupply(intent.kind)) {
      await ledger.recordIssue(
        intent.agentId,
        BigInt(intent.qtyBaseUnits),
        intent.requestedAtMs,
      );
    }
    history.push(intent);

    if (!decision) {
      withoutStoredDecision++;
      continue;
    }
    compared++;
    byStoredKind[decision.kind]++;
    byProposedKind[verdict.kind]++;
    transitions[`${decision.kind}->${verdict.kind}`]++;
    if (verdict.kind !== decision.kind) {
      changes.push({
        intentId: intent.id,
        kind: intent.kind,
        assetName: intent.assetName,
        qtyBaseUnits: intent.qtyBaseUnits,
        destination: intent.destination,
        requestedAtMs: intent.requestedAtMs,
        stored: { kind: decision.kind, reasonCodes: decision.reasonCodes },
        proposed: {
          kind: verdict.kind,
          reasonCodes: verdict.reasonCodes,
          ...(verdict.quorumRequired !== undefined
            ? { quorumRequired: verdict.quorumRequired }
            : {}),
        },
      });
    }
  }

  return {
    agentId,
    evaluated: chronological.length,
    compared,
    withoutStoredDecision,
    changed: changes.length,
    unchanged: compared - changes.length,
    transitions,
    byStoredKind,
    byProposedKind,
    // Newest first, like every other history surface.
    changes: changes.reverse(),
  };
}
