/**
 * Registry indexer (spec §6).
 *
 * Polls ravend through the existing RvnNode interface — listassets /
 * getassetdata, the same calls the /v1/assets routes use — for the
 * registry patterns (AGENT*, DATASET*, OUTPUT*, LICENSE*, CREDENTIAL*),
 * fetches each asset's ipfsHash metadata, validates it against §3,
 * and upserts the result into the RegistryStore.
 *
 * Honest limits, recorded on every row rather than hidden:
 *  - listassets / getassetdata report no owner address, no txid, and
 *    no issuance block height, so those fields are null. `indexedAtHeight`
 *    is the chain height at index time (from getInfo), i.e. "indexed as
 *    of", not "issued at".
 *  - A fetch/parse failure is `unverifiable` (the gateway may be down,
 *    the pin may be gone) — it is not proof the asset is fake, only
 *    that the claim cannot be checked right now. A schema failure is
 *    `invalid`.
 *  - eval trust is a second pass after the whole batch lands: a score
 *    counts only when its eval_issuer names a CREDENTIAL# asset that
 *    is itself indexed (§3, §8). An asset indexed before its verifier
 *    credential lands gets its trust flag corrected on the next run.
 */
import type { AssetInfo, RvnNode } from '../rvn/types.js';
import { gatewayMetadataResolver, type MetadataResolver } from './ipfs.js';
import { RegistryStore } from './store.js';
import { REGISTRY_PATTERNS, type IndexedAsset, type MetadataStatus } from './types.js';
import { inferKind, isCredentialAssetName, validateMetadata } from './validate.js';

export interface IndexSummary {
  seen: number;
  indexed: number;
  verified: number;
  unverifiable: number;
  invalid: number;
  errors: string[];
  indexedAtHeight: number | null;
}

export class RegistryIndexer {
  constructor(
    private node: RvnNode,
    private store: RegistryStore,
    private resolveMetadata: MetadataResolver = gatewayMetadataResolver(),
  ) {}

  async index(patterns: readonly string[] = REGISTRY_PATTERNS): Promise<IndexSummary> {
    let indexedAtHeight: number | null = null;
    try {
      indexedAtHeight = (await this.node.getInfo()).blocks;
    } catch {
      indexedAtHeight = null; // height is advisory; indexing proceeds without it
    }
    const seen = new Map<string, AssetInfo>();
    const errors: string[] = [];
    for (const pattern of patterns) {
      let assets: AssetInfo[];
      try {
        assets = await this.node.listAssets(pattern);
      } catch (err) {
        errors.push(`listassets ${pattern}: ${(err as Error).message}`);
        continue;
      }
      for (const a of assets) seen.set(a.name.toUpperCase(), a);
    }

    const summary: IndexSummary = {
      seen: seen.size,
      indexed: 0,
      verified: 0,
      unverifiable: 0,
      invalid: 0,
      errors,
      indexedAtHeight,
    };
    const nowMs = Date.now();
    for (const info of [...seen.values()].sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const row = await this.indexOne(info, indexedAtHeight, nowMs);
      summary.indexed++;
      summary[row.metadataStatus]++;
    }

    // Second pass — eval trust (§3): a score counts only when its
    // eval_issuer is an indexed CREDENTIAL# asset.
    const indexedNames = new Set(this.store.names());
    for (const info of seen.values()) {
      const stored = this.store.get(info.name);
      if (!stored?.metadata || typeof stored.metadata.eval_score !== 'number') continue;
      const issuer = stored.metadata.eval_issuer;
      const trusted =
        typeof issuer === 'string' && isCredentialAssetName(issuer) && indexedNames.has(issuer.toUpperCase());
      if (stored.evalTrusted !== trusted) this.store.setEvalTrusted(info.name, trusted);
    }
    return summary;
  }

  private async indexOne(info: AssetInfo, indexedAtHeight: number | null, nowMs: number): Promise<IndexedAsset> {
    const name = info.name.toUpperCase();
    const base: Omit<IndexedAsset, 'metadata' | 'metadataStatus' | 'metadataError' | 'evalTrusted'> = {
      name,
      kind: inferKind(name),
      amount: info.amount,
      units: info.units,
      reissuable: info.reissuable,
      ipfsHash: info.ipfsHash,
      ownerAddress: null,
      txid: null,
      blockHeight: null,
      indexedAtHeight,
      indexedAtMs: nowMs,
    };
    if (!info.ipfsHash) {
      return this.upsert({ ...base, metadata: null, metadataStatus: 'unverifiable', metadataError: 'no ipfs hash on asset', evalTrusted: false });
    }
    let metadata: unknown;
    try {
      metadata = await this.resolveMetadata(info.ipfsHash);
    } catch (err) {
      const row: IndexedAsset = {
        ...base,
        metadata: null,
        metadataStatus: 'unverifiable',
        metadataError: `metadata fetch failed: ${(err as Error).message}`,
        evalTrusted: false,
      };
      return this.upsert(row);
    }
    const validation = validateMetadata(name, metadata);
    if (!validation.valid) {
      const row: IndexedAsset = {
        ...base,
        kind: validation.kind,
        metadata: metadata as IndexedAsset['metadata'],
        metadataStatus: 'invalid',
        metadataError: validation.error,
        evalTrusted: false,
      };
      return this.upsert(row);
    }
    const row: IndexedAsset = {
      ...base,
      kind: validation.kind,
      metadata: metadata as IndexedAsset['metadata'],
      metadataStatus: 'verified',
      metadataError: null,
      // Trust is corrected by the second pass in index(); default false here.
      evalTrusted: false,
    };
    return this.upsert(row);
  }

  private upsert(row: IndexedAsset): IndexedAsset {
    this.store.upsert(row);
    return row;
  }
}

/** A stub RvnNode whose listAssets answers from a fixed list (used by
 * the seed script and the tests — no live node, no listassets
 * round-trip). getInfo reports a fixed height; every other method
 * throws, so a test that accidentally calls one fails loudly. */
export function stubNodeFromAssets(assets: AssetInfo[], blocks = 3_100_000): RvnNode {
  const fail = (m: string): never => {
    throw new Error(`stub node does not implement ${m}`);
  };
  return {
    walletName: undefined,
    getInfo: async () => ({ chain: 'mock', blocks, connections: 0 }),
    getNewAddress: async () => fail('getNewAddress'),
    createWallet: async () => fail('createWallet'),
    loadWallet: async () => fail('loadWallet'),
    listWallets: async () => fail('listWallets'),
    withWallet: () => fail('withWallet'),
    issueAsset: async () => fail('issueAsset'),
    transferAsset: async () => fail('transferAsset'),
    reissueAsset: async () => fail('reissueAsset'),
    issueSubAsset: async () => fail('issueSubAsset'),
    issueUniqueAsset: async () => fail('issueUniqueAsset'),
    issueRestrictedAsset: async () => fail('issueRestrictedAsset'),
    issueQualifierAsset: async () => fail('issueQualifierAsset'),
    freezeAddress: async () => fail('freezeAddress'),
    unfreezeAddress: async () => fail('unfreezeAddress'),
    listTagsForAddress: async () => fail('listTagsForAddress'),
    checkTag: async () => fail('checkTag'),
    listAddressesForTag: async () => fail('listAddressesForTag'),
    addTag: async () => fail('addTag'),
    removeTag: async () => fail('removeTag'),
    listAssets: async () => assets.map((a) => ({ ...a })),
    getAssetData: async (name: string) =>
      assets.find((a) => a.name.toUpperCase() === name.toUpperCase()) ?? null,
    getAssetBalance: async () => fail('getAssetBalance'),
    getRvnBalance: async () => fail('getRvnBalance'),
    estimateFeeRateBaseUnitsPerKb: async () => fail('estimateFeeRateBaseUnitsPerKb'),
    listWalletBalances: async () => fail('listWalletBalances'),
  };
}
