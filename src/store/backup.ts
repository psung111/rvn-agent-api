/**
 * Store backup export (v0.63.0) and restore (v0.64.0): a portable,
 * self-verifying snapshot of every durable seam behind
 * GET /v1/admin/backup/export and POST /v1/admin/backup/restore, so
 * moving hosts does not mean hand-copying tables.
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
import { defaultPolicy, type LedgerSpend, type RvnPolicy } from '../policy/index.js';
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

/** Why a restore was refused: a bad document, or a non-empty target. */
export class BackupRestoreError extends Error {
  readonly code: 'invalid' | 'not_empty';
  readonly verification?: BackupVerification;
  readonly problems?: string[];
  readonly blockers?: string[];
  constructor(
    code: 'invalid' | 'not_empty',
    message: string,
    extra: { verification?: BackupVerification; problems?: string[]; blockers?: string[] } = {},
  ) {
    super(message);
    this.code = code;
    this.verification = extra.verification;
    this.problems = extra.problems;
    this.blockers = extra.blockers;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
function isStr(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}
function isNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * Structural validation beyond verifyBackup's checksum/chain/counts: a
 * checksum only proves the document is the one that was sealed, so a
 * hand-crafted (or corrupted-then-resealed) document must still prove
 * every record is replayable — right field types, decimal-string ledger
 * quantities, strictly increasing audit seqs, and no duplicate ids that
 * would overwrite or conflict halfway through the replay. Runs before
 * any write, so a refused restore leaves the target untouched (and
 * still empty, so a corrected document can follow). Returns the list of
 * problems; empty means replayable.
 */
export function backupShapeProblems(doc: unknown): string[] {
  const problems: string[] = [];
  if (!isRecord(doc)) return ['document is not an object'];
  const d = doc as Partial<StoreBackup>;
  if (!isNum(d.exportedAtMs)) problems.push('exportedAtMs is not a number');
  const sections = ['policies', 'policyHistory', 'intents', 'ledger', 'ratelimits', 'apiKeys', 'wallets', 'deadLetters'] as const;
  for (const s of sections) {
    if (!Array.isArray(d[s])) problems.push(`${s} is not an array`);
  }
  if (!Array.isArray(d.audit?.entries)) problems.push('audit.entries is not an array');
  if (problems.length > 0) return problems;

  const dupes = (label: string, keys: string[]) => {
    const seen = new Set<string>();
    for (const k of keys) {
      if (seen.has(k)) problems.push(`duplicate ${label}: ${k}`);
      seen.add(k);
    }
  };

  for (const p of d.policies!) {
    if (!isRecord(p) || !isStr(p.agentId)) problems.push('policy without an agentId');
  }
  dupes('policy agentId', d.policies!.map((p) => String(p?.agentId)));
  for (const v of d.policyHistory!) {
    if (!isRecord(v) || !isStr(v.versionId) || !isStr(v.agentId) || !isRecord(v.policy) || !isNum(v.replacedAtMs)) {
      problems.push('policy history version is malformed');
    }
  }
  dupes('policy history versionId', d.policyHistory!.map((v) => String(v?.versionId)));
  for (const e of d.intents!) {
    if (!isRecord(e) || !isRecord(e.intent) || !isStr(e.intent.id) || !isStr(e.intent.agentId)
      || !isStr(e.intent.kind) || !isNum(e.intent.requestedAtMs)
      || (e.decision !== undefined && (!isRecord(e.decision) || !isStr(e.decision.kind)))) {
      problems.push('intent entry is malformed');
    }
  }
  dupes('intent id', d.intents!.map((e) => String(e?.intent?.id)));
  for (const s of d.ledger!) {
    if (!isRecord(s) || !isStr(s.agentId) || typeof s.qtyBaseUnits !== 'string'
      || !/^\d+$/.test(s.qtyBaseUnits) || !isNum(s.atMs)) {
      problems.push('ledger spend is malformed');
    }
  }
  let lastSeq = -Infinity;
  for (const e of d.audit!.entries) {
    if (!isRecord(e) || !Number.isInteger(e.seq) || !isStr(e.prevHash) || !isStr(e.hash)
      || !isNum(e.atMs) || !isStr(e.kind) || typeof e.intentId !== 'string'
      || typeof e.agentId !== 'string' || !isRecord(e.detail)) {
      problems.push('audit entry is malformed');
      continue;
    }
    if (e.seq <= lastSeq) problems.push(`audit seq ${e.seq} is not strictly increasing`);
    lastSeq = e.seq;
  }
  for (const b of d.ratelimits!) {
    if (!isRecord(b) || !isStr(b.key) || !isRecord(b.state)
      || !isNum(b.state.tokens) || b.state.tokens < 0
      || !isNum(b.state.updatedMs) || b.state.updatedMs < 0) {
      problems.push('rate-limit bucket is malformed');
    }
  }
  dupes('rate-limit bucket key', d.ratelimits!.map((b) => String(b?.key)));
  for (const k of d.apiKeys!) {
    if (!isRecord(k) || !isStr(k.id) || !isStr(k.agentId) || !isStr(k.keyHash)
      || !isStr(k.keyPrefix) || !isNum(k.createdAtMs)
      || (k.revokedAtMs !== undefined && !isNum(k.revokedAtMs))
      || (k.scopes !== undefined && (!Array.isArray(k.scopes)
        || k.scopes.some((s) => s !== 'read' && s !== 'write')))) {
      problems.push('api key record is malformed');
    }
  }
  dupes('api key id', d.apiKeys!.map((k) => String(k?.id)));
  dupes('api key hash', d.apiKeys!.map((k) => String(k?.keyHash)));
  for (const w of d.wallets!) {
    if (!isRecord(w) || !isStr(w.agentId) || !isStr(w.address)) {
      problems.push('wallet entry is malformed');
    }
  }
  dupes('wallet agentId', d.wallets!.map((w) => String(w?.agentId)));
  for (const l of d.deadLetters!) {
    if (!isRecord(l) || !isStr(l.id) || !isStr(l.event) || !isStr(l.endpoint)
      || !isRecord(l.payload) || !isNum(l.attempts) || typeof l.lastError !== 'string'
      || !isNum(l.createdAtMs) || !isNum(l.updatedAtMs) || !isNum(l.replayCount)) {
      problems.push('dead letter is malformed');
    }
  }
  dupes('dead letter id', d.deadLetters!.map((l) => String(l?.id)));
  return problems;
}

/**
 * What makes a store non-empty for restore purposes (v0.64.0). A freshly
 * booted store is not literally empty — the default '*' policy is seeded
 * at startup — so that one seeded policy does not block; anything else
 * does, including a customized '*' policy, one audit entry (a failed
 * auth attempt counts), or one wallet. Restore is therefore the first
 * write on a new host, before the API serves traffic. Returns one
 * blocker string per non-empty seam; empty means restore may proceed.
 */
export async function backupRestoreBlockers(store: Store): Promise<string[]> {
  const [policies, policyHistory, intents, ledger, audit, ratelimits, apiKeys, wallets, deadLetters] =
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
  const blockers: string[] = [];
  const seededDefault = canonicalJson(defaultPolicy());
  const nonDefault = policies.filter(
    (p) => !(p.agentId === '*' && canonicalJson(p) === seededDefault),
  );
  if (nonDefault.length > 0) blockers.push(`policies (${nonDefault.length} non-default)`);
  const counts: Array<[string, number]> = [
    ['policyHistory', policyHistory.length],
    ['intents', intents.length],
    ['ledgerSpends', ledger.length],
    ['auditEntries', audit.length],
    ['rateLimitBuckets', ratelimits.length],
    ['apiKeys', apiKeys.length],
    ['wallets', wallets.length],
    ['deadLetters', deadLetters.length],
  ];
  for (const [name, n] of counts) {
    if (n > 0) blockers.push(`${name} (${n})`);
  }
  return blockers;
}

export interface BackupRestoreResult {
  counts: StoreBackup['counts'];
  checksum: string;
  exportedAtMs: number;
}

/**
 * Restore a backup document into an empty store (v0.64.0): verify the
 * seal (checksum, chain, proof, counts), validate the shape, refuse a
 * non-empty target, then replay every seam — policies, history (oldest
 * first, with a per-agent limit that keeps every restored version),
 * intents/decisions, ledger spends, rate-limit buckets, API keys
 * (revoked ones included, so they stay revoked), wallets, dead letters,
 * and finally the audit chain verbatim, so the next append chains from
 * the restored head. Refusals write nothing. A write failure mid-replay
 * (e.g. a Postgres constraint) propagates and leaves a partial restore:
 * there is no cross-seam transaction, so wipe the target and retry —
 * the non-empty guard will refuse a retry onto the partial state rather
 * than merge into it. The caller audits the restore (BACKUP_RESTORED)
 * after this returns, so that entry chains onto the restored head.
 */
export async function restoreBackup(store: Store, doc: unknown): Promise<BackupRestoreResult> {
  const verification = verifyBackup(doc);
  const problems = backupShapeProblems(doc);
  if (!verification.valid || problems.length > 0) {
    throw new BackupRestoreError('invalid', 'backup document failed verification', {
      verification, problems,
    });
  }
  const backup = doc as StoreBackup;
  const blockers = await backupRestoreBlockers(store);
  if (blockers.length > 0) {
    throw new BackupRestoreError(
      'not_empty',
      `restore refused: target store is not empty (${blockers.join(', ')})`,
      { blockers },
    );
  }

  for (const policy of backup.policies) await store.policies.set(policy);
  const historyPerAgent = new Map<string, number>();
  for (const v of backup.policyHistory) {
    historyPerAgent.set(v.agentId, (historyPerAgent.get(v.agentId) ?? 0) + 1);
  }
  // allHistory is newest first; recordVersion prepends, so replay oldest
  // first to land in the original order.
  for (const version of [...backup.policyHistory].reverse()) {
    await store.policies.recordVersion(version, historyPerAgent.get(version.agentId) ?? 1);
  }
  for (const entry of backup.intents) {
    await store.intents.putIntent(entry.intent);
    if (entry.decision) await store.intents.putDecision(entry.intent.id, entry.decision);
  }
  for (const spend of backup.ledger) {
    await store.ledger.recordIssue(spend.agentId, BigInt(spend.qtyBaseUnits), spend.atMs);
  }
  for (const bucket of backup.ratelimits) await store.ratelimits.set(bucket.key, bucket.state);
  for (const record of backup.apiKeys) await store.apikeys.issue(record);
  for (const wallet of backup.wallets) await store.wallets.set(wallet.agentId, wallet.address);
  for (const letter of backup.deadLetters) await store.deadLetters.add(letter);
  await store.audit.restore(backup.audit.entries);

  return { counts: backup.counts, checksum: backup.checksum, exportedAtMs: backup.exportedAtMs };
}
