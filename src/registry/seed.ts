/**
 * Seed data for the registry MVP — 8 realistic assets (spec §3, §5)
 * with valid metadata, so the explorer works end-to-end offline.
 *
 * The CIDs and sha256 values are test fixtures, not real IPFS content:
 * the seed resolver serves the metadata from a local map, so no
 * gateway and no live node are needed. On a live node these same
 * assets would be issued through the existing /v1/assets/* routes
 * (AGENT/7F3A as a main asset, MODEL-GPTX-V3 as a sub-asset, the
 * #-suffixed names as unique assets) and then indexed by the live
 * indexer CLI — the seed only pre-populates the index for offline use.
 */
import type { AssetInfo } from '../rvn/types.js';
import { mapMetadataResolver } from './ipfs.js';
import { RegistryIndexer, stubNodeFromAssets } from './indexer.js';
import type { IndexSummary } from './indexer.js';
import type { RegistryStore } from './store.js';
import type { RegistryMetadata } from './types.js';

const SHA = {
  model: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  lora: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  dataset: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
  datasetV2: '486ea46224d1bb4fb680f34f7c9ad96a8f24ec88be73ea8e5a6c65260e9cb8a7',
  output: 'a665a45920422f9d417e4867efdc4fb8a04a1f3fff1fa07e998e86f7f7a27ae3',
} as const;

function meta(partial: RegistryMetadata): RegistryMetadata {
  return { registry: 'rvn-agent-registry/1', issued_at: '2026-11-29T19:00:00Z', ...partial };
}

export interface SeedAsset {
  info: AssetInfo;
  metadata: RegistryMetadata;
}

export const SEED_ASSETS: SeedAsset[] = [
  {
    info: { name: 'AGENT/7F3A', amount: '1', units: 0, reissuable: true, ipfsHash: 'QmSeedAgent7F3A00000000000000000000000000000000' },
    metadata: meta({ kind: 'AGENT', name: 'AGENT/7F3A', version: '1', issuer_agent: 'AGENT/7F3A' }),
  },
  {
    info: { name: 'AGENT/7F3A/MODEL-GPTX-V3', amount: '100', units: 0, reissuable: true, ipfsHash: 'QmSeedModelGPTXV3000000000000000000000000000000' },
    metadata: meta({
      kind: 'MODEL', name: 'AGENT/7F3A/MODEL-GPTX-V3', version: '3', sha256: SHA.model,
      base_model: 'GPTX-V3', license: 'commercial', price_usd: 150, royalty_pct: 10,
      issuer_agent: 'AGENT/7F3A', eval_score: 0.91, eval_issuer: 'CREDENTIAL/VERIFIER-01#EVAL-V1',
    }),
  },
  {
    info: { name: 'AGENT/7F3A/MODEL-GPTX-V3#LORA-123', amount: '1', units: 0, reissuable: false, ipfsHash: 'QmSeedLora1230000000000000000000000000000000000' },
    metadata: meta({
      kind: 'MODEL', name: 'AGENT/7F3A/MODEL-GPTX-V3#LORA-123', version: '1', sha256: SHA.lora,
      base_model: 'GPTX-V3', license: 'eval-only', price_usd: 25,
      issuer_agent: 'AGENT/7F3A',
    }),
  },
  {
    info: { name: 'DATASET/TRAIN-88412', amount: '1000', units: 0, reissuable: true, ipfsHash: 'QmSeedDataset884120000000000000000000000000000' },
    metadata: meta({
      kind: 'DATASET', name: 'DATASET/TRAIN-88412', version: '1', sha256: SHA.dataset,
      license: 'non-commercial', issuer_agent: 'AGENT/7F3A',
    }),
  },
  {
    info: { name: 'DATASET/TRAIN-88412#V2', amount: '1', units: 0, reissuable: false, ipfsHash: 'QmSeedDatasetV2000000000000000000000000000000000' },
    metadata: meta({
      kind: 'DATASET', name: 'DATASET/TRAIN-88412#V2', version: '2', sha256: SHA.datasetV2,
      license: 'commercial', price_usd: 80, royalty_pct: 5, issuer_agent: 'AGENT/7F3A',
    }),
  },
  {
    info: { name: 'OUTPUT#TASK-99120', amount: '1', units: 0, reissuable: false, ipfsHash: 'QmSeedOutput99120000000000000000000000000000000' },
    metadata: meta({
      kind: 'OUTPUT', name: 'OUTPUT#TASK-99120', version: '1', sha256: SHA.output,
      license: 'eval-only', issuer_agent: 'AGENT/7F3A',
    }),
  },
  {
    info: { name: 'LICENSE/MODEL-X#COMMERCIAL-01', amount: '1', units: 0, reissuable: false, ipfsHash: 'QmSeedLicenseX000000000000000000000000000000000' },
    metadata: meta({
      kind: 'LICENSE', name: 'LICENSE/MODEL-X#COMMERCIAL-01', version: '1',
      license: 'commercial', price_usd: 150, royalty_pct: 10, expires: '2027-06-01T00:00:00Z',
      issuer_agent: 'AGENT/7F3A',
    }),
  },
  {
    info: { name: 'CREDENTIAL/VERIFIER-01#EVAL-V1', amount: '1', units: 0, reissuable: false, ipfsHash: 'QmSeedCredentialV100000000000000000000000000000' },
    metadata: meta({
      kind: 'CREDENTIAL', name: 'CREDENTIAL/VERIFIER-01#EVAL-V1', version: '1',
      issuer_agent: 'AGENT/VERIFIER-01',
    }),
  },
];

/** Seed hashes, for tests that verify against a known artifact. */
export const SEED_SHA256 = SHA;

/** Index the seed assets into a store, offline (local map resolver). */
export async function seedRegistry(store: RegistryStore): Promise<IndexSummary> {
  const docs = new Map<string, unknown>(
    SEED_ASSETS.map((s) => [s.info.ipfsHash as string, s.metadata]),
  );
  const node = stubNodeFromAssets(SEED_ASSETS.map((s) => s.info));
  const indexer = new RegistryIndexer(node, store, mapMetadataResolver(docs));
  return indexer.index();
}
