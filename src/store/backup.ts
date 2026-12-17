/**
 * Store backup export (v0.63.0): a portable, self-verifying snapshot of
 * every durable seam behind GET /v1/admin/backup/export, so moving hosts
 * does not mean hand-copying tables.
 *
 * The document carries policies (live + superseded history),
 * intents/decisions, the issue-ledger spends, the retained audit chain
 * with its verification proof (anchor prevHash, head hash, seq range,
 * broken seq), rate-limit buckets, API-key records (hashes included —
 * that is what makes a restore keep issued keys working, and why the
 * route is operator-only), agent wallet addresses, and webhook dead
 * letters (pending and resolved). A SHA-256 checksum over the canonical
 * JSON of everything else seals the document: `verifyBackup` recomputes
 * it plus the chain, so a truncated or edited file is detectable before
 * a restore ever trusts it.
 *
 * Reads are sequential across seams, not one cross-table transaction:
 * quiesce writes (or accept a snapshot that is each seam as of a
 * slightly different instant) for an exact cut. Archived audit slices
 * are not included — they live in their archive files; the proof's
 * prevHash names where the retained chain starts.
 */
import { createHash } from 'node:crypto';
import { verifyChain, type AuditEntry } from '../audit.js';
import type { ApiKeyRecord } from '../auth/keys.js';
import type { PolicyVersion } from '../policy/history.js';
import type { LedgerSpend, RvnPolicy } from '../policy/index.js';
import type { WebhookDeadLetter } from '../webhooks/dead-letter.js';
import type { IntentHistoryEntry, RateLimitBucketState, Store } from './types.js';

export interface StoreBackup {
  version: 1;
  exportedAtMs: number;
  store: { kind: 'memory' | 'postgres'; appliedMigrations: readonly string[] };
  counts: {
    policies: number;
    policyHistory: number;
    intents: number;
    ledgerSpends: number;
    auditEntries: number;
    rateLimitBuckets: number;
    apiKeys: number;
    wallets: number;
    deadLetters: number;
  };
  policies: RvnPolicy[];
  policyHistory: PolicyVersion[];
  intents: IntentHistoryEntry[];
  ledger: LedgerSpend[];
  audit: {
    entries: AuditEntry[];
    proof: {
      /** prevHash of the oldest retained entry ('GENESIS' unless pruned). */
      prevHash: string;
      /** Hash of the newest entry; null when the chain is empty. */
      headHash: string | null;
      firstSeq: number | null;
      lastSeq: number | null;
      /** First broken seq, or -1 when the chain verifies. */
      brokenSeq: number;
    };
  };
  ratelimits: Array<{ key: string; state: RateLimitBucketState }>;
  /** Full records incl. keyHash — operator-only document, store it like a secret. */
  apiKeys: ApiKeyRecord[];
  wallets: Array<{ agentId: string; address: string }>;
  deadLetters: WebhookDeadLetter[];
  /** SHA-256 hex of the canonical JSON of this document without this field. */
  checksum: string;
}

/** Recursively key-sorted JSON, so the checksum is field-order independent. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const parts = Object.keys(value as Record<string, unknown>)
      .sort()
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function checksumOf(doc: Omit<StoreBackup, 'checksum'>): string {
  return createHash('sha256').update(canonicalJson(doc)).digest('hex');
}

/** Gather every seam into one sealed backup document. Read-only. */
export async function buildBackup(store: Store, exportedAtMs: number = Date.now()): Promise<StoreBackup> {
  const [policies, policyHistory, intents, ledger, auditEntries, ratelimits, apiKeys, wallets, deadLetters] =
    await Promise.all([
      store.policies.all(),
      store.policies.allHistory(),
      store.intents.all(),
      store.ledger.all(),
      store.audit.all(),
      store.ratelimits.all(),
      store.apikeys.list(),
      store.wallets.all(),
      store.deadLetters.all(),
    ]);
  const first = auditEntries[0];
  const last = auditEntries[auditEntries.length - 1];
  const doc: Omit<StoreBackup, 'checksum'> = {
    version: 1,
    exportedAtMs,
    store: { kind: store.kind, appliedMigrations: store.appliedMigrations },
    counts: {
      policies: policies.length,
      policyHistory: policyHistory.length,
      intents: intents.length,
      ledgerSpends: ledger.length,
      auditEntries: auditEntries.length,
      rateLimitBuckets: ratelimits.length,
      apiKeys: apiKeys.length,
      wallets: wallets.length,
      deadLetters: deadLetters.length,
    },
    policies,
    policyHistory,
    intents,
    ledger,
    audit: {
      entries: auditEntries,
      proof: {
        prevHash: first?.prevHash ?? 'GENESIS',
        headHash: last?.hash ?? null,
        firstSeq: first?.seq ?? null,
        lastSeq: last?.seq ?? null,
        brokenSeq: verifyChain(auditEntries, first?.prevHash ?? 'GENESIS'),
      },
    },
    ratelimits,
    apiKeys,
    wallets,
    deadLetters,
  };
  return { ...doc, checksum: checksumOf(doc) };
}

export interface BackupVerification {
  valid: boolean;
  checksumValid: boolean;
  chainValid: boolean;
  /** First broken audit seq, or -1. */
  brokenSeq: number;
  countsValid: boolean;
  proofValid: boolean;
}

/**
 * Verify a backup document without trusting it: checksum, audit chain,
 * proof header against the entries, and counts against the arrays.
 * Never throws on malformed input — a bad document is simply invalid.
 */
export function verifyBackup(doc: unknown): BackupVerification {
  const bad: BackupVerification = {
    valid: false, checksumValid: false, chainValid: false, brokenSeq: -1,
    countsValid: false, proofValid: false,
  };
  if (doc === null || typeof doc !== 'object') return bad;
  const d = doc as Partial<StoreBackup>;
  if (d.version !== 1 || typeof d.checksum !== 'string') return bad;
  const { checksum, ...rest } = d as StoreBackup;
  const checksumValid = checksumOf(rest as Omit<StoreBackup, 'checksum'>) === checksum;

  const entries = Array.isArray(d.audit?.entries) ? d.audit.entries : [];
  const proof = d.audit?.proof;
  const brokenSeq = verifyChain(entries, entries[0]?.prevHash ?? 'GENESIS');
  const chainValid = brokenSeq === -1;
  const proofValid = proof !== undefined
    && proof.prevHash === (entries[0]?.prevHash ?? 'GENESIS')
    && proof.headHash === (entries[entries.length - 1]?.hash ?? null)
    && proof.firstSeq === (entries[0]?.seq ?? null)
    && proof.lastSeq === (entries[entries.length - 1]?.seq ?? null)
    && proof.brokenSeq === brokenSeq;
  const c = d.counts;
  const countsValid = c !== undefined
    && c.policies === d.policies?.length
    && c.policyHistory === d.policyHistory?.length
    && c.intents === d.intents?.length
    && c.ledgerSpends === d.ledger?.length
    && c.auditEntries === entries.length
    && c.rateLimitBuckets === d.ratelimits?.length
    && c.apiKeys === d.apiKeys?.length
    && c.wallets === d.wallets?.length
    && c.deadLetters === d.deadLetters?.length;
  return {
    valid: checksumValid && chainValid && proofValid && countsValid,
    checksumValid, chainValid, brokenSeq, countsValid, proofValid,
  };
}
