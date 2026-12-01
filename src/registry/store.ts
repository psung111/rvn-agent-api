/**
 * Registry store — SQLite (Node 24 built-in `node:sqlite`, no new
 * dependency), self-contained under src/registry/ with its own
 * migration, following the repo's versioned-migration convention
 * (src/store/migrations.ts) in miniature: one migration table,
 * versions applied in order, never partially.
 *
 * The store is deliberately separate from the main Store seam
 * (Postgres / memory): the registry is a read-only index that must
 * work offline in a seeded file, and the main store's Postgres
 * migrations are for the policy/audit chain, not for a chain index.
 * The server opens it at boot from RVN_REGISTRY_DB (default
 * data/registry.sqlite); tests pass ':memory:' or a temp file.
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { IndexedAsset, MetadataStatus, RegistryMetadata, RegistrySearch } from './types.js';

const MIGRATIONS: Array<{ version: string; name: string; sql: string }> = [
  {
    version: '0001',
    name: 'registry_assets',
    sql: `
      CREATE TABLE IF NOT EXISTS registry_assets (
        name TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        amount TEXT NOT NULL,
        units INTEGER NOT NULL,
        reissuable INTEGER NOT NULL,
        ipfs_hash TEXT,
        owner_address TEXT,
        txid TEXT,
        block_height INTEGER,
        indexed_at_height INTEGER,
        metadata_json TEXT,
        metadata_status TEXT NOT NULL,
        metadata_error TEXT,
        eval_trusted INTEGER NOT NULL DEFAULT 0,
        indexed_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_registry_assets_kind ON registry_assets(kind);
      CREATE INDEX IF NOT EXISTS idx_registry_assets_issuer ON registry_assets(json_extract(metadata_json, '$.issuer_agent'));
      CREATE INDEX IF NOT EXISTS idx_registry_assets_base_model ON registry_assets(json_extract(metadata_json, '$.base_model'));
    `,
  },
];

function rowToAsset(row: Record<string, unknown>): IndexedAsset {
  const metadata =
    typeof row.metadata_json === 'string' && row.metadata_json
      ? (JSON.parse(row.metadata_json) as RegistryMetadata)
      : null;
  return {
    name: String(row.name),
    kind: String(row.kind),
    amount: String(row.amount),
    units: Number(row.units),
    reissuable: Number(row.reissuable) === 1,
    ipfsHash: (row.ipfs_hash as string | null) ?? undefined,
    ownerAddress: (row.owner_address as string | null) ?? null,
    txid: (row.txid as string | null) ?? null,
    blockHeight: (row.block_height as number | null) ?? null,
    indexedAtHeight: (row.indexed_at_height as number | null) ?? null,
    metadata,
    metadataStatus: row.metadata_status as MetadataStatus,
    metadataError: (row.metadata_error as string | null) ?? null,
    evalTrusted: Number(row.eval_trusted) === 1,
    indexedAtMs: Number(row.indexed_at_ms),
  };
}

export class RegistryStore {
  private db: DatabaseSync;
  readonly path: string;

  constructor(path: string) {
    this.path = path;
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS registry_migrations (version TEXT PRIMARY KEY, name TEXT NOT NULL, applied_at_ms INTEGER NOT NULL)`,
    );
    const applied = new Set<string>(
      (this.db.prepare('SELECT version FROM registry_migrations').all() as Array<{ version: string }>).map(
        (r) => r.version,
      ),
    );
    for (const m of MIGRATIONS) {
      if (applied.has(m.version)) continue;
      // One migration, one transaction — a failed migration rolls back
      // entirely, like the Postgres runner (src/store/migrations.ts).
      this.db.exec('BEGIN');
      try {
        this.db.exec(m.sql);
        this.db
          .prepare('INSERT INTO registry_migrations (version, name, applied_at_ms) VALUES (?, ?, ?)')
          .run(m.version, m.name, Date.now());
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
  }

  get appliedMigrations(): string[] {
    return (this.db.prepare('SELECT version FROM registry_migrations ORDER BY version').all() as Array<{
      version: string;
    }>).map((r) => r.version);
  }

  upsert(asset: IndexedAsset): void {
    this.db
      .prepare(
        `INSERT INTO registry_assets
          (name, kind, amount, units, reissuable, ipfs_hash, owner_address, txid, block_height,
           indexed_at_height, metadata_json, metadata_status, metadata_error, eval_trusted, indexed_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
          kind=excluded.kind, amount=excluded.amount, units=excluded.units,
          reissuable=excluded.reissuable, ipfs_hash=excluded.ipfs_hash,
          owner_address=excluded.owner_address, txid=excluded.txid,
          block_height=excluded.block_height, indexed_at_height=excluded.indexed_at_height,
          metadata_json=excluded.metadata_json, metadata_status=excluded.metadata_status,
          metadata_error=excluded.metadata_error, eval_trusted=excluded.eval_trusted,
          indexed_at_ms=excluded.indexed_at_ms`,
      )
      .run(
        asset.name,
        asset.kind,
        asset.amount,
        asset.units,
        asset.reissuable ? 1 : 0,
        asset.ipfsHash ?? null,
        asset.ownerAddress ?? null,
        asset.txid ?? null,
        asset.blockHeight ?? null,
        asset.indexedAtHeight ?? null,
        asset.metadata ? JSON.stringify(asset.metadata) : null,
        asset.metadataStatus,
        asset.metadataError ?? null,
        asset.evalTrusted ? 1 : 0,
        asset.indexedAtMs,
      );
  }

  get(name: string): IndexedAsset | undefined {
    const row = this.db.prepare('SELECT * FROM registry_assets WHERE name = ?').get(name.toUpperCase()) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToAsset(row) : undefined;
  }

  count(): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM registry_assets').get() as { n: number }).n);
  }

  countByStatus(): Record<MetadataStatus, number> {
    const out: Record<MetadataStatus, number> = { verified: 0, unverifiable: 0, invalid: 0 };
    for (const row of this.db.prepare(
      'SELECT metadata_status AS s, COUNT(*) AS n FROM registry_assets GROUP BY metadata_status',
    ).all() as Array<{ s: string; n: number }>) {
      if (row.s in out) out[row.s as MetadataStatus] = Number(row.n);
    }
    return out;
  }

  /** All indexed asset names (for the eval-trust second pass). */
  names(): string[] {
    return (this.db.prepare('SELECT name FROM registry_assets').all() as Array<{ name: string }>).map(
      (r) => r.name,
    );
  }

  setEvalTrusted(name: string, trusted: boolean): void {
    this.db.prepare('UPDATE registry_assets SET eval_trusted = ? WHERE name = ?').run(trusted ? 1 : 0, name);
  }

  search(filters: RegistrySearch): IndexedAsset[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filters.kind) {
      where.push('kind = ?');
      params.push(filters.kind.toUpperCase());
    }
    if (filters.baseModel) {
      where.push(`json_extract(metadata_json, '$.base_model') = ?`);
      params.push(filters.baseModel);
    }
    if (filters.evalMin !== undefined) {
      where.push(`CAST(json_extract(metadata_json, '$.eval_score') AS REAL) >= ?`);
      params.push(filters.evalMin);
    }
    if (filters.nameContains) {
      where.push('name LIKE ?');
      params.push(`%${filters.nameContains.toUpperCase()}%`);
    }
    if (filters.agent) {
      // '7F3A' or 'AGENT/7F3A': match the metadata issuer_agent, or
      // the AGENT/<id> name prefix (AGENT/7F3A, AGENT/7F3A/..., AGENT/7F3A#...).
      const agent = filters.agent.toUpperCase().startsWith('AGENT/')
        ? filters.agent.toUpperCase()
        : `AGENT/${filters.agent.toUpperCase()}`;
      where.push(`(json_extract(metadata_json, '$.issuer_agent') = ? OR name = ? OR name LIKE ? OR name LIKE ?)`);
      params.push(agent, agent, `${agent}/%`, `${agent}#%`);
    }
    const limit = Math.min(Math.max(filters.limit ?? 100, 1), 500);
    const sql = `SELECT * FROM registry_assets${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY name LIMIT ?`;
    const rows = this.db
      .prepare(sql)
      .all(...(params as Array<string | number>), limit) as Array<Record<string, unknown>>;
    return rows.map(rowToAsset);
  }

  /** Assets for one agent — same match as search({ agent }). */
  assetsForAgent(agentId: string): IndexedAsset[] {
    return this.search({ agent: agentId, limit: 500 });
  }

  close(): void {
    this.db.close();
  }
}
