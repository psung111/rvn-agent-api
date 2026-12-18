import { AuditLog } from '../audit.js';
import type { ApiKeyRecord } from '../auth/keys.js';
import { defaultPolicy, InMemoryIssueLedger, pruneVersions } from '../policy/index.js';
import type { PolicyVersion } from '../policy/history.js';
import type { AuditEntry, AuditKind } from '../audit.js';
import type { Decision, RvnIntent, RvnPolicy } from '../policy/index.js';
import type { WebhookDeadLetter } from '../webhooks/dead-letter.js';
import type { ApiKeyStore, AuditStore, IntentHistoryEntry, IntentQuery, IntentStore, PolicyStore, RateLimitBucketState, RateLimitStore, Store, WalletStore, WebhookDeadLetterStore } from './types.js';

class MemoryPolicyStore implements PolicyStore {
  private policies = new Map<string, RvnPolicy>([['*', defaultPolicy()]]);
  /** Superseded versions per agent, newest first. */
  private versions = new Map<string, PolicyVersion[]>();
  async get(agentId: string): Promise<RvnPolicy | undefined> {
    return this.policies.get(agentId);
  }
  async set(policy: RvnPolicy): Promise<void> {
    this.policies.set(policy.agentId, policy);
  }
  async all(): Promise<RvnPolicy[]> {
    return [...this.policies.values()].sort((a, b) => a.agentId.localeCompare(b.agentId));
  }
  async allHistory(): Promise<PolicyVersion[]> {
    return [...this.versions.values()].flat()
      .sort((a, b) => b.replacedAtMs - a.replacedAtMs || b.versionId.localeCompare(a.versionId))
      .map((v) => ({ ...v, policy: { ...v.policy } }));
  }
  async history(agentId: string, limit = 100): Promise<PolicyVersion[]> {
    const n = Math.min(Math.max(limit, 1), 1000);
    return (this.versions.get(agentId) ?? [])
      .slice(0, n)
      .map((v) => ({ ...v, policy: { ...v.policy } }));
  }
  async getVersion(agentId: string, versionId: string): Promise<PolicyVersion | undefined> {
    const v = (this.versions.get(agentId) ?? []).find((x) => x.versionId === versionId);
    return v ? { ...v, policy: { ...v.policy } } : undefined;
  }
  async recordVersion(version: PolicyVersion, limit: number): Promise<void> {
    const list = this.versions.get(version.agentId) ?? [];
    // Newest first; pruneVersions keeps the newest `limit`.
    list.unshift({ ...version, policy: { ...version.policy } });
    this.versions.set(version.agentId, pruneVersions(list, limit));
  }
}

class MemoryIntentStore implements IntentStore {
  private intents = new Map<string, RvnIntent>();
  private decisions = new Map<string, Decision>();

  async putIntent(intent: RvnIntent): Promise<void> {
    this.intents.set(intent.id, intent);
  }
  async getIntent(id: string): Promise<RvnIntent | undefined> {
    return this.intents.get(id);
  }
  async putDecision(intentId: string, decision: Decision): Promise<void> {
    this.decisions.set(intentId, decision);
  }
  async getDecision(intentId: string): Promise<Decision | undefined> {
    return this.decisions.get(intentId);
  }
  async pending(nowMs: number = Date.now()): Promise<Array<{ intent: RvnIntent; decision: Decision }>> {
    const out: Array<{ intent: RvnIntent; decision: Decision }> = [];
    for (const [id, intent] of this.intents) {
      const d = this.decisions.get(id);
      if (d && d.kind === 'REQUIRE_APPROVAL' && nowMs <= d.expiresAtMs) {
        out.push({ intent, decision: d });
      }
    }
    return out;
  }
  async expiredPending(nowMs: number = Date.now()): Promise<Array<{ intent: RvnIntent; decision: Decision }>> {
    const out: Array<{ intent: RvnIntent; decision: Decision }> = [];
    for (const [id, intent] of this.intents) {
      const d = this.decisions.get(id);
      if (d && d.kind === 'REQUIRE_APPROVAL' && nowMs > d.expiresAtMs) {
        out.push({ intent, decision: d });
      }
    }
    return out;
  }
  async history(agentId: string, limit = 200): Promise<RvnIntent[]> {
    const n = Math.min(Math.max(limit, 1), 1000);
    return [...this.intents.values()]
      .filter((intent) => intent.agentId === agentId)
      .sort((a, b) => b.requestedAtMs - a.requestedAtMs)
      .slice(0, n);
  }
  async query(filter: IntentQuery = {}): Promise<IntentHistoryEntry[]> {
    const n = Math.min(Math.max(filter.limit ?? 50, 1), 500);
    const out: IntentHistoryEntry[] = [];
    for (const intent of this.intents.values()) {
      if (filter.agentId !== undefined && intent.agentId !== filter.agentId) continue;
      if (filter.kind !== undefined && intent.kind !== filter.kind) continue;
      if (filter.sinceMs !== undefined && intent.requestedAtMs < filter.sinceMs) continue;
      if (filter.untilMs !== undefined && intent.requestedAtMs > filter.untilMs) continue;
      const decision = this.decisions.get(intent.id);
      if (filter.decision !== undefined && decision?.kind !== filter.decision) continue;
      out.push(decision ? { intent, decision } : { intent });
    }
    out.sort((a, b) =>
      b.intent.requestedAtMs - a.intent.requestedAtMs ||
      (a.intent.id < b.intent.id ? 1 : a.intent.id > b.intent.id ? -1 : 0));
    return out.slice(0, n);
  }
  async all(): Promise<IntentHistoryEntry[]> {
    return [...this.intents.values()]
      .sort((a, b) => a.requestedAtMs - b.requestedAtMs || a.id.localeCompare(b.id))
      .map((intent) => {
        const decision = this.decisions.get(intent.id);
        return decision ? { intent, decision } : { intent };
      });
  }
}

class MemoryAuditStore implements AuditStore {
  private log = new AuditLog();
  async append(kind: AuditKind, intentId: string, agentId: string, detail: Record<string, unknown> = {}): Promise<AuditEntry> {
    return this.log.append(kind, intentId, agentId, detail);
  }
  async tail(limit = 50): Promise<AuditEntry[]> {
    return this.log.tail(limit);
  }
  async all(): Promise<AuditEntry[]> {
    return this.log.all();
  }
  async verify(): Promise<number> {
    return this.log.verify();
  }
  async oldest(): Promise<AuditEntry | undefined> {
    return this.log.oldest();
  }
  async beforeMs(cutoffMs: number, limit?: number): Promise<AuditEntry[]> {
    return this.log.beforeMs(cutoffMs, limit);
  }
  async prune(beforeSeq: number): Promise<number> {
    return this.log.prune(beforeSeq);
  }
  async restore(entries: AuditEntry[]): Promise<void> {
    this.log.restore(entries);
  }
}

class MemoryRateLimitStore implements RateLimitStore {
  private buckets = new Map<string, RateLimitBucketState>();
  async get(key: string): Promise<RateLimitBucketState | undefined> {
    const state = this.buckets.get(key);
    return state ? { ...state } : undefined;
  }
  async set(key: string, state: RateLimitBucketState): Promise<void> {
    this.buckets.set(key, { ...state });
  }
  async all(): Promise<Array<{ key: string; state: RateLimitBucketState }>> {
    return [...this.buckets.entries()].map(([key, state]) => ({ key, state: { ...state } }));
  }
}

class MemoryApiKeyStore implements ApiKeyStore {
  private keys = new Map<string, ApiKeyRecord>();
  async issue(record: ApiKeyRecord): Promise<void> {
    this.keys.set(record.id, { ...record });
  }
  async getByHash(keyHash: string): Promise<ApiKeyRecord | undefined> {
    for (const record of this.keys.values()) {
      if (record.keyHash === keyHash) return { ...record };
    }
    return undefined;
  }
  async getById(id: string): Promise<ApiKeyRecord | undefined> {
    const record = this.keys.get(id);
    return record ? { ...record } : undefined;
  }
  async list(agentId?: string): Promise<ApiKeyRecord[]> {
    return [...this.keys.values()]
      .filter((r) => agentId === undefined || r.agentId === agentId)
      .sort((a, b) => a.createdAtMs - b.createdAtMs)
      .map((r) => ({ ...r }));
  }
  async revoke(id: string, revokedAtMs: number): Promise<boolean> {
    const record = this.keys.get(id);
    if (!record) return false;
    if (record.revokedAtMs === undefined) {
      this.keys.set(id, { ...record, revokedAtMs });
    }
    return true;
  }
}

class MemoryWalletStore implements WalletStore {
  private addresses = new Map<string, string>();
  async get(agentId: string): Promise<string | undefined> {
    return this.addresses.get(agentId);
  }
  async set(agentId: string, address: string): Promise<void> {
    this.addresses.set(agentId, address);
  }
  async all(): Promise<Array<{ agentId: string; address: string }>> {
    return [...this.addresses.entries()]
      .map(([agentId, address]) => ({ agentId, address }))
      .sort((a, b) => a.agentId.localeCompare(b.agentId));
  }
}

class MemoryWebhookDeadLetterStore implements WebhookDeadLetterStore {
  private letters = new Map<string, WebhookDeadLetter>();
  async add(letter: WebhookDeadLetter): Promise<void> {
    this.letters.set(letter.id, { ...letter, payload: { ...letter.payload } });
  }
  async get(id: string): Promise<WebhookDeadLetter | undefined> {
    const letter = this.letters.get(id);
    return letter ? { ...letter, payload: { ...letter.payload } } : undefined;
  }
  async list(options: { limit?: number; includeResolved?: boolean } = {}): Promise<WebhookDeadLetter[]> {
    const n = Math.min(Math.max(options.limit ?? 50, 1), 500);
    return [...this.letters.values()]
      .filter((l) => options.includeResolved || l.resolvedAtMs === undefined)
      .sort((a, b) => b.createdAtMs - a.createdAtMs || b.id.localeCompare(a.id))
      .slice(0, n)
      .map((l) => ({ ...l, payload: { ...l.payload } }));
  }
  async pending(limit = 50): Promise<WebhookDeadLetter[]> {
    const n = Math.min(Math.max(limit, 1), 500);
    return [...this.letters.values()]
      .filter((l) => l.resolvedAtMs === undefined)
      .sort((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id))
      .slice(0, n)
      .map((l) => ({ ...l, payload: { ...l.payload } }));
  }
  async countPending(): Promise<number> {
    return [...this.letters.values()].filter((l) => l.resolvedAtMs === undefined).length;
  }
  async all(): Promise<WebhookDeadLetter[]> {
    return [...this.letters.values()]
      .sort((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id))
      .map((l) => ({ ...l, payload: { ...l.payload } }));
  }
  async markReplay(
    id: string,
    outcome: { atMs: number; attempts: number; ok: boolean; error?: string },
  ): Promise<WebhookDeadLetter | undefined> {
    const letter = this.letters.get(id);
    if (!letter) return undefined;
    const updated: WebhookDeadLetter = {
      ...letter,
      attempts: letter.attempts + outcome.attempts,
      replayCount: letter.replayCount + 1,
      lastReplayAtMs: outcome.atMs,
      updatedAtMs: outcome.atMs,
      ...(outcome.ok
        ? { resolvedAtMs: outcome.atMs }
        : { lastError: outcome.error ?? letter.lastError }),
    };
    this.letters.set(id, updated);
    return { ...updated, payload: { ...updated.payload } };
  }
}

/** Ephemeral backend: everything lives in process memory. */
export class MemoryStore implements Store {
  readonly kind = 'memory' as const;
  /** No schema to migrate: the memory store never applies migrations. */
  readonly appliedMigrations: readonly string[] = [];
  readonly policies = new MemoryPolicyStore();
  readonly intents = new MemoryIntentStore();
  readonly ledger = new InMemoryIssueLedger();
  readonly audit = new MemoryAuditStore();
  readonly ratelimits = new MemoryRateLimitStore();
  readonly apikeys = new MemoryApiKeyStore();
  readonly wallets = new MemoryWalletStore();
  readonly deadLetters = new MemoryWebhookDeadLetterStore();
  async close(): Promise<void> {
    // Nothing to release.
  }
}
