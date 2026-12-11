/**
 * Restricted-transfer tag enforcement (v0.57.0).
 *
 * A restricted asset (`$NAME`) carries a verifier string — a boolean
 * expression over `#QUALIFIER` tags (e.g. `#KYC & #ACCREDITED`,
 * `!(#SANCTIONED)`) recorded at issuance (v0.55.0). Until now the tag
 * checks (v0.49.0) were reads only: a transfer to an address that does
 * not satisfy the verifier still executed, so the restriction was
 * advisory. This gate closes that: in the same position as the funding
 * check (after it, before execution, and re-checked at approval time
 * for held transfers), a policy-ALLOW transfer of a restricted asset
 * whose destination tags do not satisfy the verifier becomes a DENY
 * with DESTINATION_MISSING_QUALIFIER_TAG and a `tagCheck` object naming
 * the verifier and the tags the destination actually holds.
 *
 * Semantics, mirroring funding/IPFS:
 *   - only `transfer_asset` intents for `$`-prefixed names are checked;
 *     every other kind (including issuing the restricted asset itself)
 *     is untouched.
 *   - an empty/absent verifier means no tag restriction — satisfied.
 *   - a node that cannot answer (asset lookup or tag list throws), an
 *     unknown asset, or a malformed verifier string on chain is
 *     `satisfied: null` — unknown, never a denial — so a flaky node
 *     cannot flip an ALLOW; execution (and ravend itself on a real
 *     node) is the fallback verdict, exactly like `funded: null`.
 *   - the check is read-only: `getAssetData` + `listTagsForAddress`.
 */
import type { RvnNode } from '../rvn/types.js';
import type { Decision, RvnIntent } from './types.js';

export type RestrictedTagReasonCode = 'DESTINATION_MISSING_QUALIFIER_TAG';

/** True when the intent is a transfer of a `$`-prefixed restricted asset. */
export function isRestrictedTransfer(intent: RvnIntent): boolean {
  return intent.kind === 'transfer_asset' && intent.assetName.startsWith('$');
}

type Token = { kind: 'qual' | 'op' | 'lp' | 'rp'; text: string };

function tokenizeVerifier(value: string): Token[] | null {
  const tokens: Token[] = [];
  let i = 0;
  while (i < value.length) {
    const ch = value[i];
    if (ch === ' ' || ch === '\t' || ch === '\n') { i++; continue; }
    if (ch === '&' || ch === '|' || ch === '!') { tokens.push({ kind: 'op', text: ch }); i++; continue; }
    if (ch === '(') { tokens.push({ kind: 'lp', text: ch }); i++; continue; }
    if (ch === ')') { tokens.push({ kind: 'rp', text: ch }); i++; continue; }
    if (ch === '#') {
      const m = /^#[A-Z0-9._]{3,30}(\/[A-Z0-9._]{3,30})*/.exec(value.slice(i));
      if (!m) return null;
      tokens.push({ kind: 'qual', text: m[0] });
      i += m[0].length;
      continue;
    }
    return null;
  }
  return tokens;
}

/**
 * Evaluate a verifier string against the tags an address holds.
 * Grammar: expr := or; or := and ('|' and)*; and := unary ('&' unary)*;
 * unary := '!' unary | primary; primary := qualifier | '(' expr ')'.
 * An empty verifier is satisfied (no restriction). Returns null when
 * the expression is malformed — the caller treats that as unknown,
 * never as a denial. Qualifier refs and tags are compared uppercased,
 * like asset names everywhere they enter the API.
 */
export function evaluateVerifierString(
  verifierString: string,
  destinationTags: Iterable<string>,
): boolean | null {
  const value = verifierString.toUpperCase();
  const tokens = tokenizeVerifier(value);
  if (tokens === null) return null;
  if (tokens.length === 0) return true;
  const tags = new Set([...destinationTags].map((t) => t.toUpperCase()));
  let pos = 0;
  const parseExpr = (): boolean | null => parseOr();
  const parseOr = (): boolean | null => {
    let left = parseAnd();
    if (left === null) return null;
    while (pos < tokens.length && tokens[pos].text === '|') {
      pos++;
      const right = parseAnd();
      if (right === null) return null;
      left = left || right;
    }
    return left;
  };
  const parseAnd = (): boolean | null => {
    let left = parseUnary();
    if (left === null) return null;
    while (pos < tokens.length && tokens[pos].text === '&') {
      pos++;
      const right = parseUnary();
      if (right === null) return null;
      left = left && right;
    }
    return left;
  };
  const parseUnary = (): boolean | null => {
    if (pos < tokens.length && tokens[pos].text === '!') {
      pos++;
      const inner = parseUnary();
      return inner === null ? null : !inner;
    }
    return parsePrimary();
  };
  const parsePrimary = (): boolean | null => {
    if (pos >= tokens.length) return null;
    const t = tokens[pos];
    if (t.kind === 'qual') { pos++; return tags.has(t.text); }
    if (t.kind === 'lp') {
      pos++;
      const inner = parseExpr();
      if (inner === null) return null;
      if (pos >= tokens.length || tokens[pos].kind !== 'rp') return null;
      pos++;
      return inner;
    }
    return null;
  };
  const result = parseExpr();
  if (result === null || pos !== tokens.length) return null;
  return result;
}

/** The distinct qualifier refs a verifier string names, sorted. Empty for a malformed or empty verifier. */
export function qualifiersInVerifier(verifierString: string): string[] {
  if (evaluateVerifierString(verifierString, []) === null) return [];
  const tokens = tokenizeVerifier(verifierString.toUpperCase());
  if (tokens === null) return [];
  return [...new Set(tokens.filter((t) => t.kind === 'qual').map((t) => t.text))].sort();
}

/**
 * The outcome of the restricted-tag check, carried on the simulate
 * response (and on the 403 body when the submit/approval gate flips an
 * ALLOW). `satisfied` is true when the destination's tags satisfy the
 * asset's verifier (or there is no verifier), false only for a
 * definitive miss, and null when the check could not answer. A null
 * verdict never flips a decision.
 */
export interface RestrictedTagCheck {
  /** The restricted asset being transferred. */
  asset: string;
  /** Destination address whose tags were checked. */
  destination: string;
  /** The asset's verifier string (uppercased), or null when it carries none / is unknown. */
  verifierString: string | null;
  /** Qualifier refs the verifier names, sorted. */
  requiredQualifiers: string[];
  /** Tags the destination actually holds, sorted (empty when not read). */
  destinationTags: string[];
  /** True when satisfied, false on a definitive miss, null when unknown. */
  satisfied: boolean | null;
  /** Reason code reported when satisfied is false. */
  reasonCode?: RestrictedTagReasonCode;
  /** Human-readable reason for the verdict. */
  reason?: string;
  /** Node error message when the check could not answer; never a secret. */
  error?: string;
}

/**
 * Check a restricted transfer against the destination's tags. Never
 * throws: every failure mode is reported on the returned check. The
 * check is read-only — two node reads, no state moves anywhere.
 */
export async function checkRestrictedTags(
  intent: RvnIntent,
  node: RvnNode,
): Promise<RestrictedTagCheck> {
  const base = { asset: intent.assetName, destination: intent.destination };
  let verifierString: string | null;
  try {
    const asset = await node.getAssetData(intent.assetName);
    if (asset === null) {
      return {
        ...base, verifierString: null, requiredQualifiers: [], destinationTags: [],
        satisfied: null, reason: 'asset is unknown to the node — verifier cannot be read',
      };
    }
    verifierString = asset.verifierString?.trim() ? asset.verifierString.toUpperCase() : null;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ...base, verifierString: null, requiredQualifiers: [], destinationTags: [],
      satisfied: null, reason: 'asset lookup failed', error: message,
    };
  }
  if (verifierString === null) {
    return {
      ...base, verifierString: null, requiredQualifiers: [], destinationTags: [],
      satisfied: true, reason: 'restricted asset carries no verifier string — no tag restriction',
    };
  }
  const requiredQualifiers = qualifiersInVerifier(verifierString);
  let destinationTags: string[];
  try {
    destinationTags = [...(await node.listTagsForAddress(intent.destination))]
      .map((t) => t.toUpperCase())
      .sort();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ...base, verifierString, requiredQualifiers, destinationTags: [],
      satisfied: null, reason: 'destination tag lookup failed', error: message,
    };
  }
  const satisfied = evaluateVerifierString(verifierString, destinationTags);
  if (satisfied === null) {
    return {
      ...base, verifierString, requiredQualifiers, destinationTags,
      satisfied: null, reason: 'verifier string on the asset is malformed — cannot evaluate',
    };
  }
  return {
    ...base, verifierString, requiredQualifiers, destinationTags,
    satisfied,
    ...(satisfied
      ? { reason: 'destination tags satisfy the verifier string' }
      : {
          reasonCode: 'DESTINATION_MISSING_QUALIFIER_TAG' as const,
          reason: `destination tags do not satisfy verifier ${verifierString}`,
        }),
  };
}

/**
 * Apply a restricted-tag check to a policy-ALLOW decision: a definitive
 * miss becomes a DENY carrying only the tag reason code — the same
 * shape as applyFunding. A satisfied or unknown check leaves the
 * decision untouched.
 */
export function applyRestrictedTagCheck(
  decision: Decision,
  check: RestrictedTagCheck,
): Decision {
  if (check.satisfied !== false || check.reasonCode === undefined) return decision;
  return { ...decision, kind: 'DENY', reasonCodes: [check.reasonCode] };
}
