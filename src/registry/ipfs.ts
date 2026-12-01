/**
 * IPFS metadata fetch (spec §3, §8).
 *
 * The on-chain ipfsHash is a CID pointing at the metadata JSON. The
 * indexer fetches it from a public gateway with a short timeout — no
 * local IPFS node is required, and pinning is out of scope for the MVP
 * (unpinned / unfetchable metadata is flagged `unverifiable`, never
 * silently treated as verified).
 *
 * The fetcher is injectable: the seed script and the tests pass a
 * local map resolver instead of hitting the network, so the whole
 * indexer works offline. The default gateway fetch is only used by
 * the live indexer CLI.
 */
import type { RegistryMetadata } from './types.js';

export type MetadataResolver = (ipfsHash: string) => Promise<unknown>;

export const IPFS_GATEWAY = 'https://ipfs.io/ipfs/';
export const IPFS_FETCH_TIMEOUT_MS = 5_000;

export function gatewayMetadataResolver(
  gateway: string = IPFS_GATEWAY,
  timeoutMs: number = IPFS_FETCH_TIMEOUT_MS,
): MetadataResolver {
  return async (ipfsHash: string): Promise<unknown> => {
    const url = `${gateway}${encodeURIComponent(ipfsHash)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`ipfs gateway ${res.status} for ${ipfsHash}`);
    const text = await res.text();
    try {
      return JSON.parse(text) as RegistryMetadata;
    } catch {
      throw new Error(`metadata for ${ipfsHash} is not valid JSON`);
    }
  };
}

/** In-memory resolver for seeds and tests: CID -> metadata document. */
export function mapMetadataResolver(docs: ReadonlyMap<string, unknown>): MetadataResolver {
  return async (ipfsHash: string): Promise<unknown> => {
    if (!docs.has(ipfsHash)) throw new Error(`no local metadata for ${ipfsHash} (offline resolver)`);
    return docs.get(ipfsHash);
  };
}
