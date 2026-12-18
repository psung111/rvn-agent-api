import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { makeChainedEntry, verifyChain, type AuditEntry, type AuditKind } from '../audit.js';
import type { ApiKeyRecord, ApiScope } from '../auth/keys.js';
import type { PolicyVersion } from '../policy/history.js';
import type { Decision, IssueLedger, LedgerSpend, RvnIntent, RvnPolicy } from '../policy/index.js';
import { applyMigrations, loadMigrations, type Migration } from './migrations.js';
import { auditPartitionDdl, auditPartitionFor } from './partitions.js';
import type { WebhookDeadLetter } from '../webhooks/dead-letter.js';
import type { ApiKeyStore, AuditStore, IntentHistoryEntry, IntentQuery, IntentStore, PolicyStore, RateLimitBucketState, RateLimitStore, Store, WalletStore, WebhookDeadLetterStore } from './types.js';

function rowToEntry(r: {
  seq: string | number; prev_hash: string; hash: string; at_ms: string | number;
  kind: string; intent_id: string; agent_id: string; detail: string;
}): AuditEntry {
  return {
    seq: Number(r.seq),
    prevHash: r.prev_hash,
    hash: r.hash,
    atMs: Number(r.at_ms),
    kind: r.kind as AuditEntry['kind'],
    intentId: r.intent_id,
    agentId: r.agent_id,
    detail: JSON.parse(r.detail) as Record<string, unknown>,
  };
}

function rowToPolicyVersion(r: {
  version_id: string; agent_id: string; policy: RvnPolicy;
  replaced_at_ms: string | number; replaced_by: string;
  preset: string | null; source_version_id: string | null;
}): PolicyVersion {
  return {
    versionId: r.version_id,
    agentId: r.agent_id,
    policy: r.policy,
    replacedAtMs: Number(r.replaced_at_ms),
    replacedBy: r.replaced_by as PolicyVersion['replacedBy'],
    ...(r.preset === null ? {} : { preset: r.preset }),
    ...(r.source_version_id === null ? {} : { sourceVersionId: r.source_version_id }),
  };
}

class PostgresPolicyStore implements PolicyStore {
  constructor(private pool: Pool) {}
  async get(agentId: string): Promise<RvnPolicy | undefined> {
    const { rows } = await this.pool.query('SELECT policy FROM policies WHERE agent_id = $1', [agentId]);
    return rows[0]?.policy as RvnPolicy | undefined;
  }
  async set(policy: RvnPolicy): Promise<void> {
    await this.pool.query(
      `INSERT INTO policies (agent_id, policy, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (agent_id) DO UPDATE SET policy = EXCLUDED.policy, updated_at = now()`,
      [policy.agentId, JSON.stringify(policy)],
    );
  }
  async all(): Promise<RvnPolicy[]> {
    const { rows } = await this.pool.query('SELECT policy FROM policies ORDER BY agent_id ASC');
    return rows.map((r) => r.policy as RvnPolicy);
  }
  async allHistory(): Promise<PolicyVersion[]> {
    const { rows } = await this.pool.query(
      `SELECT version_id, agent_id, policy, replaced_at_ms, replaced_by, preset, source_version_id
       FROM policy_history ORDER BY replaced_at_ms DESC, version_id DESC`,
    );
    return rows.map(rowToPolicyVersion);
  }
  async history(agentId: string, limit = 100): Promise<PolicyVersion[]> {
    const n = Math.min(Math.max(limit, 1), 1000);
    const { rows } = await this.pool.query(
      `SELECT version_id, agent_id, policy, replaced_at_ms, replaced_by, preset, source_version_id
       FROM policy_history WHERE agent_id = $1
       ORDER BY replaced_at_ms DESC, version_id DESC LIMIT $2`,
      [agentId, n],
    );
    return rows.map(rowToPolicyVersion);
  }
  async getVersion(agentId: string, versionId: string): Promise<PolicyVersion | undefined> {
    const { rows } = await this.pool.query(
      `SELECT version_id, agent_id, policy, replaced_at_ms, replaced_by, preset, source_version_id
       FROM policy_history WHERE agent_id = $1 AND version_id = $2`,
      [agentId, versionId],
    );
    return rows[0] ? rowToPolicyVersion(rows[0]) : undefined;
  }
  async recordVersion(version: PolicyVersion, limit: number): Promise<void> {
    await this.pool.query(
      `INSERT INTO policy_history
         (version_id, agent_id, policy, replaced_at_ms, replaced_by, preset, source_version_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        version.versionId,
        version.agentId,
        JSON.stringify(version.policy),
        version.replacedAtMs,
        version.replacedBy,
        version.preset ?? null,
        version.sourceVersionId ?? null,
      ],
    );
    // Prune the oldest beyond `limit`, keeping the newest `limit`.
    // version_id breaks replaced_at_ms ties deterministically.
    await this.pool.query(
      `DELETE FROM policy_history WHERE agent_id = $1 AND version_id NOT IN (
         SELECT version_id FROM policy_history WHERE agent_id = $1
         ORDER BY replaced_at_ms DESC, version_id DESC LIMIT $2)`,
      [version.agentId, Math.max(limit, 1)],
    );
  }
}

class PostgresIntentStore implements IntentStore {
  constructor(private pool: Pool) {}
  async putIntent(intent: RvnIntent): Promise<void> {
    await this.pool.query(
      `INSERT INTO intents (id, intent) VALUES ($1, $2)
       ON CONFLICT (id) DO UPDATE SET intent = EXCLUDED.intent`,
      [intent.id, JSON.stringify(intent)],
    );
  }
  async getIntent(id: string): Promise<RvnIntent | undefined> {
    const { rows } = await this.pool.query('SELECT intent FROM intents WHERE id = $1', [id]);
    return rows[0]?.intent as RvnIntent | undefined;
  }
  async putDecision(intentId: string, decision: Decision): Promise<void> {
    await this.pool.query(
      `INSERT INTO decisions (intent_id, decision, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (intent_id) DO UPDATE SET decision = EXCLUDED.decision, updated_at = now()`,
      [intentId, JSON.stringify(decision)],
    );
  }
  async getDecision(intentId: string): Promise<Decision | undefined> {
    const { rows } = await this.pool.query('SELECT decision FROM decisions WHERE intent_id = $1', [intentId]);
    return rows[0]?.decision as Decision | undefined;
  }
  async pending(nowMs: number = Date.now()): Promise<Array<{ intent: RvnIntent; decision: Decision }>> {
    const { rows } = await this.pool.query(
      `SELECT i.intent, d.decision FROM intents i
       JOIN decisions d ON d.intent_id = i.id
       WHERE d.decision->>'kind' = 'REQUIRE_APPROVAL'
         AND (d.decision->>'expiresAtMs')::bigint > $1`,
      [nowMs],
    );
    return rows.map((r) => ({ intent: r.intent as RvnIntent, decision: r.decision as Decision }));
  }
  async expiredPending(nowMs: number = Date.now()): Promise<Array<{ intent: RvnIntent; decision: Decision }>> {
    const { rows } = await this.pool.query(
      `SELECT i.intent, d.decision FROM intents i
       JOIN decisions d ON d.intent_id = i.id
       WHERE d.decision->>'kind' = 'REQUIRE_APPROVAL'
         AND (d.decision->>'expiresAtMs')::bigint <= $1`,
      [nowMs],
    );
    return rows.map((r) => ({ intent: r.intent as RvnIntent, decision: r.decision as Decision }));
  }
  async history(agentId: string, limit = 200): Promise<RvnIntent[]> {
    const n = Math.min(Math.max(limit, 1), 1000);
    const { rows } = await this.pool.query(
      `SELECT intent FROM intents
       WHERE intent->>'agentId' = $1
       ORDER BY (intent->>'requestedAtMs')::bigint DESC
       LIMIT $2`,
      [agentId, n],
    );
    return rows.map((r) => r.intent as RvnIntent);
  }
  async query(filter: IntentQuery = {}): Promise<IntentHistoryEntry[]> {
    const n = Math.min(Math.max(filter.limit ?? 50, 1), 500);
    // LEFT JOIN: an intent with no stored decision still lists (without
    // one) unless a decision filter is set, which only matches rows
    // whose decision kind equals it. Filters are bound parameters, never
    // interpolated; the clause list is built from fixed strings only.
    const clauses: string[] = [];
    const params: unknown[] = [];
    const bind = (clause: string, value: unknown) => {
      params.push(value);
      clauses.push(clause.replace('?', `$${params.length}`));
    };
    if (filter.agentId !== undefined) bind("i.intent->>'agentId' = ?", filter.agentId);
    if (filter.kind !== undefined) bind("i.intent->>'kind' = ?", filter.kind);
    if (filter.decision !== undefined) bind("d.decision->>'kind' = ?", filter.decision);
    if (filter.sinceMs !== undefined) bind("(i.intent->>'requestedAtMs')::bigint >= ?", filter.sinceMs);
    if (filter.untilMs !== undefined) bind("(i.intent->>'requestedAtMs')::bigint <= ?", filter.untilMs);
    params.push(n);
    const { rows } = await this.pool.query(
      `SELECT i.intent, d.decision FROM intents i
       LEFT JOIN decisions d ON d.intent_id = i.id
       ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
       ORDER BY (i.intent->>'requestedAtMs')::bigint DESC, i.id DESC
       LIMIT $${params.length}`,
      params,
    );
    return rows.map((r) => (r.decision
      ? { intent: r.intent as RvnIntent, decision: r.decision as Decision }
      : { intent: r.intent as RvnIntent }));
  }
  async all(): Promise<IntentHistoryEntry[]> {
    const { rows } = await this.pool.query(
      `SELECT i.intent, d.decision FROM intents i
       LEFT JOIN decisions d ON d.intent_id = i.id
       ORDER BY (i.intent->>'requestedAtMs')::bigint ASC, i.id ASC`,
    );
    return rows.map((r) => (r.decision
      ? { intent: r.intent as RvnIntent, decision: r.decision as Decision }
      : { intent: r.intent as RvnIntent }));
  }
}

class PostgresAuditStore implements AuditStore {
  constructor(private pool: Pool) {}
  async append(
    kind: AuditKind,
    intentId: string,
    agentId: string,
    detail: Record<string, unknown> = {},
  ): Promise<AuditEntry> {
    // Serialize appends with an advisory lock so the chain can never fork:
    // prev/seq are read and the row inserted in one locked transaction.
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('rvn_agent_api_audit_append'))`);
      const { rows } = await client.query(
        'SELECT seq, prev_hash, hash, at_ms, kind, intent_id, agent_id, detail FROM audit_entries ORDER BY seq DESC LIMIT 1',
      );
      const prev = rows[0] ? rowToEntry(rows[0]) : undefined;
      const entry = makeChainedEntry(prev, kind, intentId, agentId, detail);
      // The audit table is monthly-partitioned on at_ms (migration 0003):
      // make sure the entry's month has a partition before inserting, so
      // a month boundary can never fail an append. Appends are serialized
      // by the advisory lock above, so two appends can never race the
      // CREATE; IF NOT EXISTS makes it a no-op in the common case.
      await client.query(auditPartitionDdl(auditPartitionFor(entry.atMs)));
      await client.query(
        `INSERT INTO audit_entries (seq, prev_hash, hash, at_ms, kind, intent_id, agent_id, detail)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [entry.seq, entry.prevHash, entry.hash, entry.atMs, entry.kind, entry.intentId, entry.agentId, JSON.stringify(entry.detail)],
      );
      await client.query('COMMIT');
      return entry;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
  async tail(limit = 50): Promise<AuditEntry[]> {
    const n = Math.min(Math.max(limit, 1), 500);
    const { rows } = await this.pool.query(
      'SELECT seq, prev_hash, hash, at_ms, kind, intent_id, agent_id, detail FROM audit_entries ORDER BY seq DESC LIMIT $1',
      [n],
    );
    return rows.map(rowToEntry);
  }
  async all(): Promise<AuditEntry[]> {
    const { rows } = await this.pool.query(
      'SELECT seq, prev_hash, hash, at_ms, kind, intent_id, agent_id, detail FROM audit_entries ORDER BY seq ASC',
    );
    return rows.map(rowToEntry);
  }
  async verify(): Promise<number> {
    const { rows } = await this.pool.query(
      'SELECT seq, prev_hash, hash, at_ms, kind, intent_id, agent_id, detail FROM audit_entries ORDER BY seq ASC',
    );
    if (rows.length === 0) return -1;
    // Anchor at the oldest retained entry's prevHash: after a retention
    // prune that is the archived head hash, not 'GENESIS' (see
    // verifyChain in src/audit.ts); unpruned chains anchor at 'GENESIS'.
    return verifyChain(rows.map(rowToEntry), rows[0].prev_hash as string);
  }
  async oldest(): Promise<AuditEntry | undefined> {
    const { rows } = await this.pool.query(
      'SELECT seq, prev_hash, hash, at_ms, kind, intent_id, agent_id, detail FROM audit_entries ORDER BY seq ASC LIMIT 1',
    );
    return rows[0] ? rowToEntry(rows[0]) : undefined;
  }
  async beforeMs(cutoffMs: number, limit = 10_000): Promise<AuditEntry[]> {
    const n = Math.min(Math.max(limit, 1), 50_000);
    const { rows } = await this.pool.query(
      'SELECT seq, prev_hash, hash, at_ms, kind, intent_id, agent_id, detail FROM audit_entries WHERE at_ms < $1 ORDER BY seq ASC LIMIT $2',
      [cutoffMs, n],
    );
    return rows.map(rowToEntry);
  }
  async prune(beforeSeq: number): Promise<number> {
    // Always keep the newest row as the chain anchor for future appends,
    // even when the caller asks to prune past it.
    const { rowCount } = await this.pool.query(
      `DELETE FROM audit_entries
        WHERE seq < $1 AND seq < (SELECT MAX(seq) FROM audit_entries)`,
      [beforeSeq],
    );
    return rowCount ?? 0;
  }
  async restore(entries: AuditEntry[]): Promise<void> {
    // Verbatim replay (v0.64.0 backup restore) in one transaction under
    // the same advisory lock appends take, so a concurrent append can
    // never interleave with the restored chain. The table must be empty:
    // restoring over an existing chain would fork history.
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('rvn_agent_api_audit_append'))`);
      const { rows } = await client.query('SELECT COUNT(*)::int AS n FROM audit_entries');
      if (Number(rows[0].n) > 0) {
        throw new Error('audit restore refused: log is not empty');
      }
      // One partition per month the restored entries span (migration
      // 0003 partitions on at_ms); IF NOT EXISTS makes existing months a
      // no-op, exactly like append.
      const months = new Set(entries.map((e) => auditPartitionFor(e.atMs).name));
      for (const entry of entries) {
        if (months.delete(auditPartitionFor(entry.atMs).name)) {
          await client.query(auditPartitionDdl(auditPartitionFor(entry.atMs)));
        }
        await client.query(
          `INSERT INTO audit_entries (seq, prev_hash, hash, at_ms, kind, intent_id, agent_id, detail)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [entry.seq, entry.prevHash, entry.hash, entry.atMs, entry.kind, entry.intentId, entry.agentId, JSON.stringify(entry.detail)],
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}

class PostgresRateLimitStore implements RateLimitStore {
  constructor(private pool: Pool) {}
  async get(key: string): Promise<RateLimitBucketState | undefined> {
    const { rows } = await this.pool.query(
      'SELECT tokens, updated_ms FROM ratelimit_buckets WHERE key = $1',
      [key],
    );
    if (!rows[0]) return undefined;
    const tokens = Number(rows[0].tokens);
    const updatedMs = Number(rows[0].updated_ms);
    // A corrupt row (NaN tokens can be stored in a DOUBLE PRECISION
    // column) reads as absent: the bucket restores as full rather than
    // taking the gate down, and the next write overwrites the row.
    if (!Number.isFinite(tokens) || !Number.isFinite(updatedMs) || tokens < 0 || updatedMs < 0) {
      return undefined;
    }
    return { tokens, updatedMs };
  }
  async set(key: string, state: RateLimitBucketState): Promise<void> {
    await this.pool.query(
      `INSERT INTO ratelimit_buckets (key, tokens, updated_ms, updated_at) VALUES ($1, $2, $3, now())
       ON CONFLICT (key) DO UPDATE SET tokens = EXCLUDED.tokens, updated_ms = EXCLUDED.updated_ms, updated_at = now()`,
      [key, state.tokens, state.updatedMs],
    );
  }
  async all(): Promise<Array<{ key: string; state: RateLimitBucketState }>> {
    const { rows } = await this.pool.query('SELECT key, tokens, updated_ms FROM ratelimit_buckets');
    const out: Array<{ key: string; state: RateLimitBucketState }> = [];
    for (const r of rows) {
      const tokens = Number(r.tokens);
      const updatedMs = Number(r.updated_ms);
      if (Number.isFinite(tokens) && Number.isFinite(updatedMs) && tokens >= 0 && updatedMs >= 0) {
        out.push({ key: r.key as string, state: { tokens, updatedMs } });
      }
    }
    return out;
  }
}

function rowToApiKey(r: {
  id: string; agent_id: string; key_hash: string; key_prefix: string;
  created_at_ms: string | number; revoked_at_ms: string | number | null;
  scopes: string[] | null;
}): ApiKeyRecord {
  return {
    id: r.id,
    agentId: r.agent_id,
    keyHash: r.key_hash,
    keyPrefix: r.key_prefix,
    createdAtMs: Number(r.created_at_ms),
    ...(r.revoked_at_ms === null ? {} : { revokedAtMs: Number(r.revoked_at_ms) }),
    // NULL means full access (a key issued before v0.31.0); the server
    // resolves it leniently via scopesOf, so the column is only written
    // through when scopes were set at issue time.
    ...(r.scopes === null ? {} : { scopes: r.scopes as ApiScope[] }),
  };
}

class PostgresApiKeyStore implements ApiKeyStore {
  constructor(private pool: Pool) {}
  async issue(record: ApiKeyRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO api_keys (id, agent_id, key_hash, key_prefix, created_at_ms, revoked_at_ms, scopes)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [record.id, record.agentId, record.keyHash, record.keyPrefix, record.createdAtMs, record.revokedAtMs ?? null, record.scopes ?? null],
    );
  }
  async getByHash(keyHash: string): Promise<ApiKeyRecord | undefined> {
    const { rows } = await this.pool.query('SELECT * FROM api_keys WHERE key_hash = $1', [keyHash]);
    return rows[0] ? rowToApiKey(rows[0]) : undefined;
  }
  async getById(id: string): Promise<ApiKeyRecord | undefined> {
    const { rows } = await this.pool.query('SELECT * FROM api_keys WHERE id = $1', [id]);
    return rows[0] ? rowToApiKey(rows[0]) : undefined;
  }
  async list(agentId?: string): Promise<ApiKeyRecord[]> {
    const { rows } = agentId === undefined
      ? await this.pool.query('SELECT * FROM api_keys ORDER BY created_at_ms ASC')
      : await this.pool.query('SELECT * FROM api_keys WHERE agent_id = $1 ORDER BY created_at_ms ASC', [agentId]);
    return rows.map(rowToApiKey);
  }
  async revoke(id: string, revokedAtMs: number): Promise<boolean> {
    // Only set the timestamp when it is still NULL, so a second revoke
    // keeps the original revocation time instead of moving it.
    const { rowCount } = await this.pool.query(
      'UPDATE api_keys SET revoked_at_ms = $2 WHERE id = $1 AND revoked_at_ms IS NULL',
      [id, revokedAtMs],
    );
    if (rowCount !== null && rowCount > 0) return true;
    // Either unknown, or already revoked — distinguish by existence.
    const { rows } = await this.pool.query('SELECT id FROM api_keys WHERE id = $1', [id]);
    return rows.length > 0;
  }
}

class PostgresWalletStore implements WalletStore {
  constructor(private pool: Pool) {}
  async all(): Promise<Array<{ agentId: string; address: string }>> {
    const { rows } = await this.pool.query(
      'SELECT agent_id, address FROM agent_wallets ORDER BY agent_id ASC');
    return rows.map((r) => ({ agentId: r.agent_id as string, address: r.address as string }));
  }
  async get(agentId: string): Promise<string | undefined> {
    const { rows } = await this.pool.query('SELECT address FROM agent_wallets WHERE agent_id = $1', [agentId]);
    return rows[0]?.address as string | undefined;
  }
  async set(agentId: string, address: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO agent_wallets (agent_id, address, created_at_ms) VALUES ($1, $2, $3)
       ON CONFLICT (agent_id) DO UPDATE SET address = EXCLUDED.address`,
      [agentId, address, Date.now()],
    );
  }
}

function rowToDeadLetter(r: {
  id: string; event: string; endpoint: string; payload: WebhookDeadLetter['payload'];
  attempts: string | number; last_error: string;
  created_at_ms: string | number; updated_at_ms: string | number;
  replay_count: string | number;
  last_replay_at_ms: string | number | null; resolved_at_ms: string | number | null;
}): WebhookDeadLetter {
  return {
    id: r.id,
    event: r.event as WebhookDeadLetter['event'],
    endpoint: r.endpoint,
    payload: r.payload,
    attempts: Number(r.attempts),
    lastError: r.last_error,
    createdAtMs: Number(r.created_at_ms),
    updatedAtMs: Number(r.updated_at_ms),
    replayCount: Number(r.replay_count),
    ...(r.last_replay_at_ms === null ? {} : { lastReplayAtMs: Number(r.last_replay_at_ms) }),
    ...(r.resolved_at_ms === null ? {} : { resolvedAtMs: Number(r.resolved_at_ms) }),
  };
}

class PostgresWebhookDeadLetterStore implements WebhookDeadLetterStore {
  constructor(private pool: Pool) {}
  async add(letter: WebhookDeadLetter): Promise<void> {
    await this.pool.query(
      `INSERT INTO webhook_dead_letters
         (id, event, endpoint, payload, attempts, last_error, created_at_ms, updated_at_ms,
          replay_count, last_replay_at_ms, resolved_at_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        letter.id, letter.event, letter.endpoint, JSON.stringify(letter.payload),
        letter.attempts, letter.lastError, letter.createdAtMs, letter.updatedAtMs,
        letter.replayCount, letter.lastReplayAtMs ?? null, letter.resolvedAtMs ?? null,
      ],
    );
  }
  async get(id: string): Promise<WebhookDeadLetter | undefined> {
    const { rows } = await this.pool.query('SELECT * FROM webhook_dead_letters WHERE id = $1', [id]);
    return rows[0] ? rowToDeadLetter(rows[0]) : undefined;
  }
  async list(options: { limit?: number; includeResolved?: boolean } = {}): Promise<WebhookDeadLetter[]> {
    const n = Math.min(Math.max(options.limit ?? 50, 1), 500);
    const { rows } = options.includeResolved
      ? await this.pool.query(
          'SELECT * FROM webhook_dead_letters ORDER BY created_at_ms DESC, id DESC LIMIT $1', [n])
      : await this.pool.query(
          `SELECT * FROM webhook_dead_letters WHERE resolved_at_ms IS NULL
           ORDER BY created_at_ms DESC, id DESC LIMIT $1`, [n]);
    return rows.map(rowToDeadLetter);
  }
  async pending(limit = 50): Promise<WebhookDeadLetter[]> {
    const n = Math.min(Math.max(limit, 1), 500);
    const { rows } = await this.pool.query(
      `SELECT * FROM webhook_dead_letters WHERE resolved_at_ms IS NULL
       ORDER BY created_at_ms ASC, id ASC LIMIT $1`, [n]);
    return rows.map(rowToDeadLetter);
  }
  async all(): Promise<WebhookDeadLetter[]> {
    const { rows } = await this.pool.query(
      'SELECT * FROM webhook_dead_letters ORDER BY created_at_ms ASC, id ASC');
    return rows.map(rowToDeadLetter);
  }
  async countPending(): Promise<number> {
    const { rows } = await this.pool.query(
      'SELECT COUNT(*)::int AS n FROM webhook_dead_letters WHERE resolved_at_ms IS NULL');
    return Number(rows[0].n);
  }
  async markReplay(
    id: string,
    outcome: { atMs: number; attempts: number; ok: boolean; error?: string },
  ): Promise<WebhookDeadLetter | undefined> {
    const { rows } = await this.pool.query(
      `UPDATE webhook_dead_letters SET
         attempts = attempts + $2,
         replay_count = replay_count + 1,
         last_replay_at_ms = $3,
         updated_at_ms = $3,
         resolved_at_ms = CASE WHEN $4 THEN $3 ELSE resolved_at_ms END,
         last_error = CASE WHEN $4 THEN last_error ELSE COALESCE($5, last_error) END
       WHERE id = $1
       RETURNING *`,
      [id, outcome.attempts, outcome.atMs, outcome.ok, outcome.error ?? null],
    );
    return rows[0] ? rowToDeadLetter(rows[0]) : undefined;
  }
}

class PostgresLedger implements IssueLedger {
  constructor(private pool: Pool) {}
  async recordIssue(agentId: string, qtyBaseUnits: bigint, atMs: number): Promise<void> {
    await this.pool.query('INSERT INTO ledger_spend (agent_id, at_ms, qty_base_units) VALUES ($1, $2, $3)', [
      agentId,
      atMs,
      qtyBaseUnits.toString(),
    ]);
  }
  async issuedInWindow(agentId: string, windowMs: number, nowMs: number): Promise<bigint> {
    const { rows } = await this.pool.query(
      `SELECT COALESCE(SUM(qty_base_units::numeric), 0)::text AS total FROM ledger_spend
       WHERE agent_id = $1 AND at_ms >= $2`,
      [agentId, nowMs - windowMs],
    );
    return BigInt(rows[0].total as string);
  }
  async all(): Promise<LedgerSpend[]> {
    const { rows } = await this.pool.query(
      'SELECT agent_id, at_ms, qty_base_units FROM ledger_spend ORDER BY at_ms ASC, agent_id ASC');
    return rows.map((r) => ({
      agentId: r.agent_id as string,
      qtyBaseUnits: String(r.qty_base_units),
      atMs: Number(r.at_ms),
    }));
  }
}

/** Postgres-backed store. Use PostgresStore.connect(); it runs the versioned migrations. */
export class PostgresStore implements Store {
  readonly kind = 'postgres' as const;
  readonly appliedMigrations: readonly string[];
  readonly policies: PolicyStore;
  readonly intents: IntentStore;
  readonly ledger: IssueLedger;
  readonly audit: AuditStore;
  readonly ratelimits: RateLimitStore;
  readonly apikeys: ApiKeyStore;
  readonly wallets: WalletStore;
  readonly deadLetters: WebhookDeadLetterStore;

  private constructor(private pool: Pool, appliedMigrations: readonly string[]) {
    this.appliedMigrations = appliedMigrations;
    this.policies = new PostgresPolicyStore(pool);
    this.intents = new PostgresIntentStore(pool);
    this.ledger = new PostgresLedger(pool);
    this.audit = new PostgresAuditStore(pool);
    this.ratelimits = new PostgresRateLimitStore(pool);
    this.apikeys = new PostgresApiKeyStore(pool);
    this.wallets = new PostgresWalletStore(pool);
    this.deadLetters = new PostgresWebhookDeadLetterStore(pool);
  }

  /**
   * Connects, runs pending versioned migrations from src/store/migrations/
   * (each in its own transaction), and smoke-tests the connection. Throws
   * on any failure; a MigrationError means the schema is in a state the
   * code cannot trust, and it must fail fast (see storeFromEnv) rather
   * than silently falling back to memory and splitting the audit chain.
   */
  static async connect(databaseUrl: string): Promise<PostgresStore> {
    const pool = new Pool({ connectionString: databaseUrl, max: 5, connectionTimeoutMillis: 5000 });
    try {
      const migrations: Migration[] = loadMigrations(
        fileURLToPath(new URL('./migrations/', import.meta.url)),
      );
      const applied = await applyMigrations(pool, migrations);
      await pool.query('SELECT 1');
      return new PostgresStore(pool, applied);
    } catch (err) {
      await pool.end().catch(() => undefined);
      throw err;
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
