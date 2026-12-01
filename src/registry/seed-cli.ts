/**
 * Seed CLI — populate a registry DB with the 8 offline seed assets.
 *
 *   pnpm registry:seed [--db <path>]
 *
 * Default DB is RVN_REGISTRY_DB or data/registry.sqlite (the same
 * default the server uses), so a seeded DB is what the server serves.
 * No node, no network, no credentials — the seed resolver is a local
 * map. Re-running is idempotent (upserts by asset name).
 */
import { join } from 'node:path';
import { RegistryStore } from './store.js';
import { seedRegistry } from './seed.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const dbPath = arg('--db') ?? process.env.RVN_REGISTRY_DB ?? join(process.cwd(), 'data', 'registry.sqlite');
  const store = new RegistryStore(dbPath);
  try {
    const summary = await seedRegistry(store);
    console.log(`registry seed: ${summary.indexed} indexed (${summary.verified} verified, ${summary.unverifiable} unverifiable, ${summary.invalid} invalid) into ${dbPath}`);
    if (summary.errors.length) {
      for (const e of summary.errors) console.log(`  error: ${e}`);
    }
    console.log(`registry store: ${store.count()} asset(s), migrations ${store.appliedMigrations.join(',')}`);
  } finally {
    store.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
