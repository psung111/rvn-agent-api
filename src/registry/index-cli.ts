/**
 * Indexer CLI — run the registry indexer against a ravend node.
 *
 *   pnpm registry:index [--db <path>]
 *
 * Mock mode (MOCK_RVN=true, the default) indexes the mock node's
 * asset registry — useful as a smoke test, but a fresh mock node
 * holds no registry assets, so the interesting path is live mode:
 * set MOCK_RVN=false with RVN_RPC_URL / RVN_RPC_USER / RVN_RPC_PASS
 * (the same env the server uses) and the indexer polls listassets
 * and fetches each asset's metadata from the public IPFS gateway
 * (5s timeout, no local node, no pinning — MVP scope).
 * No credentials are stored or printed by this CLI.
 */
import { join } from 'node:path';
import { RvnRpcClient } from '../rvn/client.js';
import { MockRvnNode } from '../rvn/mock.js';
import type { RvnNode } from '../rvn/types.js';
import { RegistryIndexer } from './indexer.js';
import { RegistryStore } from './store.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function getNode(): RvnNode {
  if (process.env.MOCK_RVN !== 'false') return new MockRvnNode();
  const { RVN_RPC_URL, RVN_RPC_USER, RVN_RPC_PASS } = process.env;
  if (!RVN_RPC_URL || !RVN_RPC_USER || !RVN_RPC_PASS) {
    throw new Error('live mode needs RVN_RPC_URL, RVN_RPC_USER and RVN_RPC_PASS');
  }
  return new RvnRpcClient({ url: RVN_RPC_URL, user: RVN_RPC_USER, pass: RVN_RPC_PASS });
}

async function main(): Promise<void> {
  const dbPath = arg('--db') ?? process.env.RVN_REGISTRY_DB ?? join(process.cwd(), 'data', 'registry.sqlite');
  const store = new RegistryStore(dbPath);
  try {
    const indexer = new RegistryIndexer(getNode(), store);
    const summary = await indexer.index();
    console.log(
      `registry index: seen ${summary.seen}, indexed ${summary.indexed} ` +
        `(${summary.verified} verified, ${summary.unverifiable} unverifiable, ${summary.invalid} invalid)` +
        ` at height ${summary.indexedAtHeight ?? 'unknown'} into ${dbPath}`,
    );
    if (summary.errors.length) {
      for (const e of summary.errors) console.log(`  error: ${e}`);
    }
    console.log(`registry store: ${store.count()} asset(s) total`);
  } finally {
    store.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
