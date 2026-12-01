/**
 * Registry metadata validation (spec §3).
 *
 * Rules, in order:
 *  - kind must be one of the six §3 kinds; otherwise the metadata is
 *    invalid (an unknown kind proves nothing about the artifact).
 *  - name, when present, must equal the on-chain asset name — a
 *    metadata document for a different asset is invalid for this one.
 *  - sha256 is mandatory for MODEL / DATASET / OUTPUT, and when present
 *    must be 64 lowercase/uppercase hex chars.
 *  - eval_score, when present, must be a number in [0, 1]. Whether it
 *    is *trusted* is not decided here — the indexer re-checks it after
 *    the whole batch is indexed, against the indexed CREDENTIAL# set
 *    (§3: a score counts only when eval_issuer names a verifier-issued
 *    CREDENTIAL# asset). validateMetadata only reports whether the
 *    score is well-formed and whether an eval_issuer was supplied.
 */
import { HASH_REQUIRED_KINDS, REGISTRY_KINDS, type RegistryMetadata } from './types.js';

export interface ValidationOutcome {
  valid: boolean;
  /** The kind to store: the metadata kind when valid, else the
   * name-inferred kind, else 'UNKNOWN'. */
  kind: string;
  error?: string;
  evalScoreWellFormed: boolean;
}

const SHA256_RE = /^[0-9a-fA-F]{64}$/;

/** Kind inferred from the asset name alone (used when metadata is absent). */
export function inferKind(name: string): string {
  const upper = name.toUpperCase();
  if (upper.startsWith('AGENT')) return 'AGENT';
  if (upper.startsWith('DATASET')) return 'DATASET';
  if (upper.startsWith('OUTPUT')) return 'OUTPUT';
  if (upper.startsWith('LICENSE')) return 'LICENSE';
  if (upper.startsWith('CREDENTIAL')) return 'CREDENTIAL';
  return 'UNKNOWN';
}

export function validateMetadata(assetName: string, metadata: unknown): ValidationOutcome {
  const fallback = inferKind(assetName);
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return { valid: false, kind: fallback, error: 'metadata is not a JSON object', evalScoreWellFormed: false };
  }
  const m = metadata as RegistryMetadata;
  if (typeof m.kind !== 'string' || !(REGISTRY_KINDS as readonly string[]).includes(m.kind)) {
    return {
      valid: false,
      kind: fallback,
      error: `kind must be one of ${REGISTRY_KINDS.join(', ')}`,
      evalScoreWellFormed: false,
    };
  }
  if (m.name !== undefined && m.name !== assetName) {
    return {
      valid: false,
      kind: m.kind,
      error: `metadata name ${JSON.stringify(m.name)} does not match asset ${assetName}`,
      evalScoreWellFormed: false,
    };
  }
  if (m.registry !== undefined && m.registry !== 'rvn-agent-registry/1') {
    return {
      valid: false,
      kind: m.kind,
      error: `registry must be 'rvn-agent-registry/1'`,
      evalScoreWellFormed: false,
    };
  }
  let evalScoreWellFormed = true;
  if (m.eval_score !== undefined) {
    evalScoreWellFormed =
      typeof m.eval_score === 'number' && Number.isFinite(m.eval_score) && m.eval_score >= 0 && m.eval_score <= 1;
    if (!evalScoreWellFormed) {
      return {
        valid: false,
        kind: m.kind,
        error: 'eval_score must be a number in [0, 1]',
        evalScoreWellFormed: false,
      };
    }
  }
  if (HASH_REQUIRED_KINDS.has(m.kind)) {
    if (typeof m.sha256 !== 'string' || !SHA256_RE.test(m.sha256)) {
      return {
        valid: false,
        kind: m.kind,
        error: `sha256 is mandatory for ${m.kind} and must be 64 hex chars`,
        evalScoreWellFormed,
      };
    }
  } else if (m.sha256 !== undefined && (typeof m.sha256 !== 'string' || !SHA256_RE.test(m.sha256))) {
    return {
      valid: false,
      kind: m.kind,
      error: 'sha256, when present, must be 64 hex chars',
      evalScoreWellFormed,
    };
  }
  return { valid: true, kind: m.kind, evalScoreWellFormed };
}

/**
 * Is this eval_issuer string shaped like a verifier-issued credential
 * asset (CREDENTIAL/<name>#<tag>)? Shape alone is not trust — the
 * indexer also requires the credential to be indexed.
 */
export function isCredentialAssetName(name: string): boolean {
  return /^CREDENTIAL\/[A-Z0-9._-]{1,30}#[A-Z0-9._-]{1,30}$/.test(name.toUpperCase());
}
