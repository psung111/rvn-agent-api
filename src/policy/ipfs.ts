/**
 * IPFS metadata verification for issue intents (v0.53.0).
 *
 * `ipfsHash` is accepted blind today: an agent can mint an asset pointing
 * at a hash that resolves to nothing (or to the wrong content) and only
 * find out later. When a gateway is configured, the hash is verified at
 * simulate/submit time — the same gate position as the funding check
 * (v0.36.0/v0.37.0) — and the verdict is reported in a `metadata` object
 * on the response, shaped like the `funding` object.
 *
 *   - the gateway answers 2xx: the hash resolves. The content bytes are
 *     SHA-256 hashed and reported; when the caller supplied an expected
 *     digest (`expectedSha256`, carried on the intent's execParams) the
 *     fetched hash must equal it, or the check fails as a mismatch.
 *   - the gateway answers 404: the hash does not resolve — a dead hash.
 *     A policy ALLOW becomes a DENY with IPFS_METADATA_UNRESOLVABLE.
 *   - a 404 is the only definitive failure: any other gateway status, a
 *     timeout, a network error, or an over-large body is `verified: null`
 *     (unknown, not denied) — a flaky gateway must never flip an ALLOW
 *     into a DENY, exactly like the funding check's `funded: null`.
 *
 * Verification runs only when a gateway is configured
 * (`RVN_IPFS_GATEWAY_URL`) and the intent actually carries a hash
 * (issue / sub-asset / unique via `execParams.ipfsHash`, reissue via
 * `execParams.newIpfsHash`). With no gateway configured the API behaves
 * exactly as before — verification is opt-in, so the demo loop and the
 * existing suites never need a gateway. A policy DENY or hold is
 * reported as-is: the check runs only on ALLOW, like funding.
 *
 * A held intent is re-checked at approval time (v0.54.0): the
 * submit-time gate never runs on a hold, so a hold whose hash was
 * unverifiable at submit (gateway down) — or whose hash died or whose
 * content changed while it waited — gets its definitive answer in
 * `resolveApproval`, before it can execute. A definitive failure there
 * ends the hold as a DENY with `atApproval: true`; an unverifiable
 * gateway at approval time leaves the approval untouched.
 *
 * The fetcher is injectable so tests drive the check against a stub
 * gateway instead of the network; the default is the global fetch with
 * an AbortSignal timeout. The check is read-only (one GET) and never
 * throws.
 */
import { createHash } from 'node:crypto';
import type { Decision, RvnIntent } from './types.js';

/** Reason codes the metadata check can flip an ALLOW into a DENY with. */
export type IpfsMetadataReasonCode = 'IPFS_METADATA_UNRESOLVABLE' | 'IPFS_METADATA_MISMATCH';

/** Default gateway request timeout (ms). */
export const DEFAULT_IPFS_TIMEOUT_MS = 5_000;
/** Default cap on a fetched metadata document (bytes). */
export const DEFAULT_IPFS_MAX_BYTES = 10 * 1024 * 1024;

/**
 * IPFS verification config, from the environment. Lenient like the
 * webhook / rate-limit / retention config: anything malformed falls
 * back to disabled / the default, never a startup crash.
 *
 *   RVN_IPFS_GATEWAY_URL — base URL of the gateway, e.g.
 *     https://ipfs.io/ipfs/ or http://127.0.0.1:8080/ipfs/ . Unset or
 *     non-http(s) means verification is disabled. A missing trailing
 *     slash is added.
 *   RVN_IPFS_TIMEOUT_MS — gateway request timeout, default 5000,
 *     clamped to 100..60000.
 *   RVN_IPFS_MAX_BYTES — largest fetchable document, default 10 MiB,
 *     clamped to 1 KiB..100 MiB. A larger body is unverifiable (null),
 *     never a denial.
 */
export interface IpfsConfig {
  /** False when no usable gateway URL is configured. */
  enabled: boolean;
  /** Gateway base URL with a trailing slash, or null when disabled. */
  gateway: string | null;
  /** Gateway request timeout in ms. */
  timeoutMs: number;
  /** Largest fetchable document in bytes. */
  maxBytes: number;
}

function parseTimeoutMs(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_IPFS_TIMEOUT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return DEFAULT_IPFS_TIMEOUT_MS;
  return Math.min(60_000, Math.max(100, n));
}

function parseMaxBytes(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_IPFS_MAX_BYTES;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return DEFAULT_IPFS_MAX_BYTES;
  return Math.min(100 * 1024 * 1024, Math.max(1024, n));
}

export function ipfsConfigFromEnv(env: NodeJS.ProcessEnv = process.env): IpfsConfig {
  const rawGateway = (env.RVN_IPFS_GATEWAY_URL ?? '').trim();
  let gateway: string | null = null;
  if (rawGateway) {
    try {
      const url = new URL(rawGateway);
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        gateway = url.toString();
        if (!gateway.endsWith('/')) gateway += '/';
      }
    } catch {
      gateway = null;
    }
  }
  return {
    enabled: gateway !== null,
    gateway,
    timeoutMs: parseTimeoutMs(env.RVN_IPFS_TIMEOUT_MS),
    maxBytes: parseMaxBytes(env.RVN_IPFS_MAX_BYTES),
  };
}

/**
 * The IPFS hash an intent would attach, if any. Issue / sub-asset /
 * unique / restricted / qualifier carry `execParams.ipfsHash`; a reissue replaces the
 * hash, so its `execParams.newIpfsHash` is what gets verified. Every
 * other kind carries no hash.
 */
export function ipfsHashFor(intent: RvnIntent): string | undefined {
  if (intent.kind === 'reissue_asset') return intent.execParams?.newIpfsHash;
  if (
    intent.kind === 'issue_asset' ||
    intent.kind === 'issue_subasset' ||
    intent.kind === 'issue_unique' ||
    intent.kind === 'issue_restricted' ||
    intent.kind === 'issue_qualifier'
  ) {
    return intent.execParams?.ipfsHash;
  }
  return undefined;
}

/** A lowercase 64-hex SHA-256 digest, as `expectedSha256` must be. */
export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-fA-F]{64}$/.test(value);
}

/**
 * The outcome of the metadata check, carried on the simulate response
 * (and on the 403 body when the submit gate flips an ALLOW). `verified`
 * is true when the hash resolved (and matched the expected digest, when
 * one was given), false only for a definitive failure (a 404, or a
 * digest mismatch), and null when the check could not answer — no
 * gateway, no hash, a gateway error, a timeout, or an over-large body.
 * A null verdict never flips a decision.
 */
export interface IpfsMetadataCheck {
  /** The hash that was verified, or null when the intent carries none. */
  ipfsHash: string | null;
  /** True when the hash resolved (and matched), false on a definitive failure, null when unknown. */
  verified: boolean | null;
  /** Gateway base URL the check used, or null when verification is disabled. */
  gateway: string | null;
  /** SHA-256 hex of the fetched content, when content was fetched. */
  sha256?: string;
  /** Expected digest the content was compared against, when one was given. */
  expectedSha256?: string;
  /** Reason code reported when verified is false. */
  reasonCode?: IpfsMetadataReasonCode;
  /** Human-readable reason for the verdict (dead hash, mismatch, or why it is unknown). */
  reason?: string;
  /** Gateway / fetch error message when the check could not answer. */
  error?: string;
}

/** Minimal fetch surface the check needs, so tests can inject a stub. The global fetch satisfies it. */
export type IpfsFetcher = (
  url: string,
  init: { signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; arrayBuffer: () => Promise<ArrayBuffer> }>;

const defaultFetcher: IpfsFetcher = (url, init) => fetch(url, init);

/**
 * Verify the intent's IPFS hash through the configured gateway. Never
 * throws: every failure mode is reported on the returned check. The
 * check is read-only — one GET, no state moves anywhere.
 */
export async function checkIpfsMetadata(
  intent: RvnIntent,
  config: IpfsConfig,
  fetchImpl: IpfsFetcher = defaultFetcher,
): Promise<IpfsMetadataCheck> {
  const hash = ipfsHashFor(intent);
  if (!config.enabled || config.gateway === null) {
    return {
      ipfsHash: hash ?? null,
      verified: null,
      gateway: null,
      reason: 'ipfs verification is not configured (set RVN_IPFS_GATEWAY_URL)',
    };
  }
  if (hash === undefined) {
    return {
      ipfsHash: null,
      verified: null,
      gateway: config.gateway,
      reason: 'intent carries no ipfs hash',
    };
  }
  const expectedSha256 = intent.execParams?.expectedSha256;
  let res: { ok: boolean; status: number; arrayBuffer: () => Promise<ArrayBuffer> };
  try {
    res = await fetchImpl(`${config.gateway}${encodeURIComponent(hash)}`, {
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ipfsHash: hash,
      verified: null,
      gateway: config.gateway,
      ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
      reason: 'gateway request failed',
      error: message,
    };
  }
  if (!res.ok) {
    if (res.status === 404) {
      return {
        ipfsHash: hash,
        verified: false,
        gateway: config.gateway,
        ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
        reasonCode: 'IPFS_METADATA_UNRESOLVABLE',
        reason: `gateway returned 404 — hash does not resolve`,
      };
    }
    return {
      ipfsHash: hash,
      verified: null,
      gateway: config.gateway,
      ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
      reason: `gateway returned ${res.status}`,
      error: `gateway returned ${res.status} for ${hash}`,
    };
  }
  let bytes: ArrayBuffer;
  try {
    bytes = await res.arrayBuffer();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ipfsHash: hash,
      verified: null,
      gateway: config.gateway,
      ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
      reason: 'gateway response could not be read',
      error: message,
    };
  }
  if (bytes.byteLength > config.maxBytes) {
    return {
      ipfsHash: hash,
      verified: null,
      gateway: config.gateway,
      ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
      reason: `content exceeds RVN_IPFS_MAX_BYTES (${config.maxBytes})`,
      error: `content is ${bytes.byteLength} bytes, over the ${config.maxBytes} byte cap`,
    };
  }
  const sha256 = createHash('sha256').update(Buffer.from(bytes)).digest('hex');
  if (expectedSha256 !== undefined && sha256.toLowerCase() !== expectedSha256.toLowerCase()) {
    return {
      ipfsHash: hash,
      verified: false,
      gateway: config.gateway,
      sha256,
      expectedSha256,
      reasonCode: 'IPFS_METADATA_MISMATCH',
      reason: 'fetched content does not match the expected sha256',
    };
  }
  return {
    ipfsHash: hash,
    verified: true,
    gateway: config.gateway,
    sha256,
    ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
    reason: 'hash resolves through the gateway',
  };
}

/**
 * Apply a metadata check to a policy-ALLOW decision: a definitively
 * failed verification (dead hash, digest mismatch) becomes a DENY
 * carrying only the metadata reason code — the same shape as
 * applyFunding. A verified or unknown check leaves the decision
 * untouched.
 */
export function applyIpfsMetadataCheck(
  decision: Decision,
  check: IpfsMetadataCheck,
): Decision {
  if (check.verified !== false || check.reasonCode === undefined) return decision;
  return { ...decision, kind: 'DENY', reasonCodes: [check.reasonCode] };
}
