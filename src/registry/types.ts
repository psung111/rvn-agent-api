/**
 * Agent Asset Registry — shared types (spec §3, §6).
 *
 * The registry is read-only against the chain: it indexes assets that
 * already exist on Ravencoin and validates the IPFS metadata they point
 * at. It never issues, transfers, or reissues anything — issuance stays
 * on the existing policy-gated /v1/assets/* routes.
 */

export const REGISTRY_VERSION = 'rvn-agent-registry/1';

/** Metadata kinds from spec §3. */
export const REGISTRY_KINDS = ['MODEL', 'DATASET', 'OUTPUT', 'LICENSE', 'CREDENTIAL', 'AGENT'] as const;
export type RegistryKind = (typeof REGISTRY_KINDS)[number];

/** Kinds for which a content hash is mandatory (spec §3). */
export const HASH_REQUIRED_KINDS: ReadonlySet<string> = new Set(['MODEL', 'DATASET', 'OUTPUT']);

/** Asset-name patterns the indexer watches (spec §6). */
export const REGISTRY_PATTERNS = ['AGENT*', 'DATASET*', 'OUTPUT*', 'LICENSE*', 'CREDENTIAL*'];

/** Off-chain metadata document (§3), as fetched from IPFS. */
export interface RegistryMetadata {
  registry?: string;
  kind?: string;
  name?: string;
  version?: string;
  sha256?: string;
  ipfs_cid?: string;
  base_model?: string;
  license?: string;
  price_usd?: number;
  royalty_pct?: number;
  expires?: string;
  issuer_agent?: string;
  eval_score?: number;
  eval_issuer?: string;
  issued_at?: string;
  [key: string]: unknown;
}

/** How far validation got for one indexed asset. */
export type MetadataStatus =
  | 'verified' // metadata fetched, parses, and passes the §3 checks
  | 'unverifiable' // no ipfsHash, or the metadata could not be fetched/parsed
  | 'invalid'; // metadata fetched but fails a §3 check (see metadataError)

/** One indexed registry asset — a row in the registry DB. */
export interface IndexedAsset {
  name: string;
  kind: string;
  amount: string;
  units: number;
  reissuable: boolean;
  /** On-chain ipfsHash pointer (a CID), when the asset carries one. */
  ipfsHash?: string;
  /** Owner address / txid / issuance height: ravend's listassets /
   * getassetdata do not report them, so they are null unless a future
   * node RPC supplies them — never invented. */
  ownerAddress?: string | null;
  txid?: string | null;
  blockHeight?: number | null;
  /** Block height at index time (from getInfo), for "indexed as of". */
  indexedAtHeight?: number | null;
  metadata?: RegistryMetadata | null;
  metadataStatus: MetadataStatus;
  metadataError?: string | null;
  /** True only when eval_score is backed by a verifier-issued
   * CREDENTIAL# asset that is itself indexed (§3, §8). */
  evalTrusted: boolean;
  indexedAtMs: number;
}

/** Search filters for GET /v1/registry/assets. */
export interface RegistrySearch {
  kind?: string;
  /** '7F3A' or 'AGENT/7F3A' — matches issuer_agent or the AGENT/<id> name prefix. */
  agent?: string;
  baseModel?: string;
  evalMin?: number;
  /** Case-insensitive substring on the asset name. */
  nameContains?: string;
  limit?: number;
}

/** Result of GET /v1/registry/verify. */
export type VerifyResult = 'match' | 'mismatch' | 'unverifiable';

export interface VerifyOutcome {
  asset: string;
  storedSha256: string | null;
  suppliedSha256: string;
  result: VerifyResult;
  /** Why the result is what it is (e.g. no hash on record). */
  reason: string;
  evalTrusted?: boolean;
}
