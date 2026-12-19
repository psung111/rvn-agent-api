import { validateAnomalyFields } from './anomaly.js';
import { validateQuorumFields } from './quorum.js';
import {
  validateRateLimitFields,
  validateRateLimitKindFields,
} from './ratelimit.js';
import type { RvnPolicy } from './types.js';

/**
 * Whole-document policy validation (v0.65.0), shared by PUT
 * /v1/policies/:agentId and the policy-change impact preview so a
 * preview can never accept a policy the PUT would reject (or reject
 * one it would accept). Returns an error string, or undefined when
 * valid. The core quantity fields must be non-negative integer decimal
 * strings — the evaluator feeds them to BigInt, so a malformed value
 * stored by an earlier, laxer PUT would have crashed every later
 * submit for the agent; it is a 400 here instead.
 */
const REQUIRED_FIELDS = [
  'maxIssueQtyBaseUnits',
  'approvalAboveIssueQtyBaseUnits',
  'dailyIssueBudgetBaseUnits',
  'maxTransferQtyBaseUnits',
  'approvalAboveTransferQtyBaseUnits',
  'allowedDestinations',
  'blockedDestinations',
  'assetNamePattern',
  'decisionTtlSeconds',
] as const;

const QTY_FIELDS = [
  'maxIssueQtyBaseUnits',
  'approvalAboveIssueQtyBaseUnits',
  'dailyIssueBudgetBaseUnits',
  'maxTransferQtyBaseUnits',
  'approvalAboveTransferQtyBaseUnits',
] as const;

export function validatePolicyDocument(
  body: unknown,
  agentId: string,
): string | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return 'policy needs version:1 and a matching agentId';
  }
  const b = body as Partial<RvnPolicy> & Record<string, unknown>;
  if (b.version !== 1 || b.agentId !== agentId) {
    return 'policy needs version:1 and a matching agentId';
  }
  for (const k of REQUIRED_FIELDS) {
    if (b[k] === undefined) {
      return `missing policy field: ${k}`;
    }
  }
  for (const k of QTY_FIELDS) {
    if (typeof b[k] !== 'string' || !/^\d+$/.test(b[k] as string)) {
      return `${k} must be a non-negative integer decimal string`;
    }
  }
  for (const k of ['allowedDestinations', 'blockedDestinations'] as const) {
    const v = b[k];
    if (!Array.isArray(v) || v.some((d) => typeof d !== 'string')) {
      return `${k} must be an array of destination strings`;
    }
  }
  if (typeof b.assetNamePattern !== 'string') {
    return 'assetNamePattern is not a valid regex';
  }
  try {
    new RegExp(b.assetNamePattern);
  } catch {
    return 'assetNamePattern is not a valid regex';
  }
  if (
    typeof b.decisionTtlSeconds !== 'number' ||
    !Number.isInteger(b.decisionTtlSeconds) ||
    b.decisionTtlSeconds <= 0
  ) {
    return 'decisionTtlSeconds must be a positive integer';
  }
  return (
    validateRateLimitFields(b) ??
    validateRateLimitKindFields(b) ??
    validateAnomalyFields(b) ??
    validateQuorumFields(b)
  );
}
