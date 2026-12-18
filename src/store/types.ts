import type { ApiKeyRecord } from '../auth/keys.js';
import type { AuditEntry, AuditKind } from '../audit.js';
import type { PolicyVersion } from '../policy/history.js';
import type { Decision, DecisionKind, IntentKind, IssueLedger, RvnIntent, RvnPolicy } from '../policy/index.js';
import type { WebhookDeadLetter } from '../webhooks/dead-letter.js';

/** Policy documents keyed by agent id ('*' is the default). */
export interface PolicyStore {
  get(agentId: string): Promise<RvnPolicy | undefined>;
  /** Every live policy, by agentId (for the store backup export, v0.63.0). */
  all(): Promise<RvnPolicy[]>;
  /** Every superseded policy version, newest first (backup export). */
  allHistory(): Promise<PolicyVersion[]>;
  set(policy: RvnPolicy): Promise<void>;
  /**
   * Superseded policy versions for one agent (v0.35.0), newest first.
   * The live policy is never in the list — only versions it replaced.
   */
  history(agentId: string, limit?: number): Promise<PolicyVersion[]>;
  /** One superseded version, by id. */
  getVersion(agentId: string, versionId: string): Promise<PolicyVersion | undefined>;
  /**
   * Append a superseded version, keeping at most `limit` per agent
   * (oldest dropped). The caller records the previous policy before
   * storing the replacement.
   */
  recordVersion(version: PolicyVersion, limit: number): Promise<void>;
}

/** Submitted intents and their latest decisions, keyed by intent id. */
export interface IntentStore {
  putIntent(intent: RvnIntent): Promise<void>;
  getIntent(id: string): Promise<RvnIntent | undefined>;
  putDecision(intentId: string, decision: Decision): Promise<void>;
  getDecision(intentId: string): Promise<Decision | undefined>;
  /** Held intents whose approval window has not expired yet. */
  pending(nowMs?: number): Promise<Array<{ intent: RvnIntent; decision: Decision }>>;
  /**
   * Held intents whose approval window HAS expired (v0.44.0): the
   * hold-expiry sweep's input. A hold is expired when nowMs is past its
   * decision's expiresAtMs; resolved (approved/denied) decisions never
   * appear here.
   */
  expiredPending(nowMs?: number): Promise<Array<{ intent: RvnIntent; decision: Decision }>>;
  /**
   * Most recent intents for one agent, newest first, for the anomaly
   * detector's baseline. The caller asks before storing the intent under
   * evaluation, so the current intent is not in the result.
   */
  history(agentId: string, limit?: number): Promise<RvnIntent[]>;
  /**
   * Past intents with their stored decisions, newest first (v0.59.0) —
   * the intent history query behind GET /v1/intents. Every filter is
   * optional and they combine (AND): agentId, intent kind, decision
   * kind, and an inclusive requestedAtMs range (sinceMs..untilMs).
   * `limit` defaults to 50 and is clamped to 1..500. An intent with no
   * stored decision (never produced by the submit path, which always
   * stores one) comes back without a `decision` and never matches a
   * decision filter. Ties on requestedAtMs break by intent id
   * descending, so both backends order identically. Read-only.
   */
  query(filter?: IntentQuery): Promise<IntentHistoryEntry[]>;
  /** Every intent with its decision, oldest first, uncapped (backup export). */
  all(): Promise<IntentHistoryEntry[]>;
}

/** Filters for IntentStore.query (v0.59.0); all optional, combined with AND. */
export interface IntentQuery {
  agentId?: string;
  kind?: IntentKind;
  decision?: DecisionKind;
  /** Inclusive lower bound on the intent's requestedAtMs (epoch ms). */
  sinceMs?: number;
  /** Inclusive upper bound on the intent's requestedAtMs (epoch ms). */
  untilMs?: number;
  /** Max rows (default 50, clamped to 1..500). */
  limit?: number;
}

/** One intent-history row: the intent plus its stored decision, when it has one. */
export interface IntentHistoryEntry {
  intent: RvnIntent;
  decision?: Decision;
}

/** Hash-chained audit log. Implementations must preserve chain order. */
export interface AuditStore {
  append(
    kind: AuditKind,
    intentId: string,
    agentId: string,
    detail?: Record<string, unknown>,
  ): Promise<AuditEntry>;
  /** Newest first. */
  tail(limit?: number): Promise<AuditEntry[]>;
  /** Every retained entry, ascending by seq (for ops metrics aggregation). */
  all(): Promise<AuditEntry[]>;
  /** First broken seq, or -1 when the chain is intact. */
  verify(): Promise<number>;
  /** Oldest retained entry, or undefined when the chain is empty. */
  oldest(): Promise<AuditEntry | undefined>;
  /** Entries older than cutoffMs, ascending by seq, capped at limit (default 10_000). */
  beforeMs(cutoffMs: number, limit?: number): Promise<AuditEntry[]>;
  /**
   * Delete entries with seq < beforeSeq, always keeping the newest entry
   * as the chain anchor for future appends. Returns the deleted count.
   * The caller must have archived the deleted slice first (see
   * src/audit/archive.ts) — prune on its own loses history.
   */
  prune(beforeSeq: number): Promise<number>;
  /**
   * Restore entries verbatim (seq, hashes, timestamps) into an empty log
   * (v0.64.0 backup restore). Throws when the log already holds entries;
   * the caller must have verified the chain first. Future appends chain
   * from the restored head.
   */
  restore(entries: AuditEntry[]): Promise<void>;
}

/**
 * Durable rate-limit bucket state, keyed by agent id (the server keys its
 * token buckets by agent). `tokens` is fractional; `updatedMs` is the
 * instant the balance was last computed, so refill across a restart is
 * the elapsed time since that timestamp. Mirrors the TokenBucket's
 * BucketState (src/policy/ratelimit.ts) without importing policy code
 * into the store seam.
 */
export interface RateLimitBucketState {
  tokens: number;
  updatedMs: number;
}

/** Persisted token buckets for the rate-limit gate. */
export interface RateLimitStore {
  get(key: string): Promise<RateLimitBucketState | undefined>;
  set(key: string, state: RateLimitBucketState): Promise<void>;
  /** Every stored bucket, for restore at boot. */
  all(): Promise<Array<{ key: string; state: RateLimitBucketState }>>;
}

/**
 * Stored API keys (v0.29.0). Only SHA-256 hashes are persisted — the raw
 * key is shown once at issue time and never again. Revocation sets
 * `revokedAtMs` instead of deleting the row, so a revoked key stays
 * auditable and its hash can never be re-issued as a live key by
 * accident. `getByHash` returns the record even when revoked; the
 * verifier (src/auth/keys.ts) is what refuses revoked keys.
 */
export interface ApiKeyStore {
  issue(record: ApiKeyRecord): Promise<void>;
  getByHash(keyHash: string): Promise<ApiKeyRecord | undefined>;
  getById(id: string): Promise<ApiKeyRecord | undefined>;
  /** Every stored key, oldest first; optionally filtered to one agent. */
  list(agentId?: string): Promise<ApiKeyRecord[]>;
  /** Set revokedAtMs; returns false when the id is unknown. */
  revoke(id: string, revokedAtMs: number): Promise<boolean>;
}

/**
 * Per-agent wallet addresses (v0.41.0). One stable address per agentId,
 * minted from the node on first use (`rvn-agent-api:<agentId>` label)
 * and tracked here, so funding checks and fee debiting can be
 * per-agent. `get` returns undefined for an agent with no address yet;
 * `set` overwrites (the caller provisions first, then records).
 */
export interface WalletStore {
  get(agentId: string): Promise<string | undefined>;
  /** Every agent wallet address, by agentId (backup export). */
  all(): Promise<Array<{ agentId: string; address: string }>>;
  set(agentId: string, address: string): Promise<void>;
}

/**
 * Persisted webhook dead letters (v0.58.0): deliveries that exhausted
 * their retries, kept so they can be replayed once the endpoint
 * recovers. A letter is pending until a replay lands (`resolvedAtMs`
 * set); resolved letters stay listed on request so an operator can
 * confirm the recovery. `markReplay` folds one replay outcome into the
 * record — attempts accumulate, replayCount/lastReplayAtMs move, a
 * success resolves, a failure updates lastError — and returns the
 * updated record, or undefined for an unknown id.
 */
export interface WebhookDeadLetterStore {
  add(letter: WebhookDeadLetter): Promise<void>;
  get(id: string): Promise<WebhookDeadLetter | undefined>;
  /** Newest first; pending only unless includeResolved. */
  list(options?: { limit?: number; includeResolved?: boolean }): Promise<WebhookDeadLetter[]>;
  /** Pending letters, oldest first (the replay-all order). */
  pending(limit?: number): Promise<WebhookDeadLetter[]>;
  /** How many letters are still pending. */
  countPending(): Promise<number>;
  /** Every letter incl. resolved, oldest first, uncapped (backup export). */
  all(): Promise<WebhookDeadLetter[]>;
  markReplay(
    id: string,
    outcome: { atMs: number; attempts: number; ok: boolean; error?: string },
  ): Promise<WebhookDeadLetter | undefined>;
}

/**
 * All durable state behind one seam. The server only talks to this interface;
 * `kind` tells operators which backend is actually serving (also on /v1/health).
 */
export interface Store {
  readonly kind: 'memory' | 'postgres';
  /**
   * Schema migrations applied to this store, oldest first. The in-memory
   * store reports [] (nothing to migrate); the Postgres store reports the
   * versions from schema_migrations (also on /v1/health).
   */
  readonly appliedMigrations: readonly string[];
  readonly policies: PolicyStore;
  readonly intents: IntentStore;
  readonly ledger: IssueLedger;
  readonly audit: AuditStore;
  readonly ratelimits: RateLimitStore;
  readonly apikeys: ApiKeyStore;
  readonly wallets: WalletStore;
  readonly deadLetters: WebhookDeadLetterStore;
  close(): Promise<void>;
}
