/**
 * ipfs-test: checks for IPFS metadata verification (v0.53.0, slice 1;
 * approval-time re-check in v0.54.0, slice 2).
 *
 *  pnpm test:ipfs
 *
 * Units: env config parsing (gateway normalization, non-http/disabled,
 * timeout and max-bytes clamping), ipfsHashFor per intent kind,
 * isValidSha256Hex, and checkIpfsMetadata against stub fetchers — a
 * resolving hash verifies with its SHA-256, a matching expected digest
 * verifies, a mismatch fails as IPFS_METADATA_MISMATCH, a 404 fails as
 * IPFS_METADATA_UNRESOLVABLE, a 500 / throwing fetcher / over-large body
 * degrades to verified:null (never a denial), and a disabled config or a
 * hash-less intent never verifies — plus applyIpfsMetadataCheck's
 * ALLOW->DENY flip (only on verified:false with a reason code).
 *
 * Integration: boots the real API as a child process (MOCK_RVN=true)
 * with RVN_IPFS_GATEWAY_URL pointing at a local stub gateway, then
 * asserts:
 *   - /v1/health reports ipfs.enabled with the gateway
 *   - simulate issue with a resolving hash ALLOWs with metadata
 *     verified:true and the right sha256; with a matching expected
 *     digest it still ALLOWs; with a wrong digest it DENYs
 *     IPFS_METADATA_MISMATCH; with a dead hash it DENYs
 *     IPFS_METADATA_UNRESOLVABLE; with a 500ing gateway it ALLOWs with
 *     verified:null; with no hash (or a transfer) it ALLOWs with no
 *     metadata object; a policy DENY with a dead hash carries the policy
 *     code and no metadata object
 *   - simulate reissue verifies newIpfsHash, simulate subasset and
 *     unique verify ipfsHash
 *   - a real issue with a dead hash is refused 403 (no asset created),
 *     a real issue with a resolving hash executes (asset created with
 *     the ipfs hash), a real reissue with a dead new hash is refused,
 *     and a malformed expectedSha256 is a 400 on issue and simulate
 *   - simulations have zero side effects (audit seq, pending list, no
 *     asset created)
 *   - a second API with no gateway configured ALLOWs a dead-hash issue
 *     (verification off) and reports ipfs.enabled:false on /v1/health
 *   - a third API where every issue holds (approval threshold 0):
 *     the submit-time gate never runs on a hold, so the approval-time
 *     re-check is what stands between a held dead-hash issue and
 *     execution — a held dead-hash issue is refused at approve time
 *     (403 IPFS_METADATA_UNRESOLVABLE, audited with atApproval: true,
 *     no asset, no EXECUTION_FAILED, re-approve 409), a held
 *     resolving-hash issue approves and executes, a held issue whose
 *     gateway still 500s at approve time executes (verified: null
 *     leaves the approval untouched), a held issue whose content
 *     changed while it waited is refused at approve time with
 *     IPFS_METADATA_MISMATCH, and a held reissue with a dead new hash
 *     is refused the same way
 *
 * Nothing touches the network beyond localhost: the "gateway" is a
 * local stub HTTP server.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import {
  applyIpfsMetadataCheck,
  checkIpfsMetadata,
  DEFAULT_IPFS_MAX_BYTES,
  DEFAULT_IPFS_TIMEOUT_MS,
  ipfsConfigFromEnv,
  ipfsHashFor,
  isValidSha256Hex,
  type IpfsConfig,
  type IpfsFetcher,
} from '../src/policy/ipfs.js';
import type { Decision, RvnIntent } from '../src/policy/types.js';

const repo = process.cwd();
const tsx = join(repo, 'node_modules', '.bin', 'tsx');

const API1_PORT = 3129;
const STUB_PORT = 3130;
const API2_PORT = 3131;
const API3_PORT = 3132;
const STUB3_PORT = 3133;
const API1 = `http://127.0.0.1:${API1_PORT}`;
const API2 = `http://127.0.0.1:${API2_PORT}`;
const API3 = `http://127.0.0.1:${API3_PORT}`;
const AGENT = 'ipfs-agent';
const DEST = 'mtest1wallet000001xxxxxxxxxxxx';

const GOOD_CID = 'QmGoodHashForIpfsTest00000000000000000000001';
const DEAD_CID = 'QmDeadHashForIpfsTest00000000000000000000002';
const FLAKY_CID = 'QmFlakyHashForIpfsTest000000000000000000003';
const GOOD_BODY = Buffer.from(JSON.stringify({ name: 'Test metadata', description: 'ipfs-test fixture' }));
const GOOD_SHA256 = createHash('sha256').update(GOOD_BODY).digest('hex');
const WRONG_SHA256 = '0'.repeat(64);
// Content the stub serves for GOOD_CID after it "changes" while a hold
// waits — same hash, different bytes, so the expected digest no longer
// matches at approval time.
const CHANGED_BODY = Buffer.from(JSON.stringify({ name: 'Test metadata', description: 'changed while the hold waited' }));
const CHANGED_SHA256 = createHash('sha256').update(CHANGED_BODY).digest('hex');

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) {
    failures++;
    if (detail !== undefined) console.log('      ', detail);
  }
}

function intent(kind: RvnIntent['kind'], assetName: string, qty = '100'): RvnIntent {
  return {
    id: 'test-intent',
    agentId: AGENT,
    kind,
    assetName,
    qtyBaseUnits: qty,
    destination: DEST,
    requestedAtMs: Date.now(),
  };
}

function intentWithHash(kind: RvnIntent['kind'], assetName: string, hash: string, expectedSha256?: string): RvnIntent {
  const it = intent(kind, assetName);
  it.execParams = kind === 'reissue_asset'
    ? { newUnits: 0, newIpfsHash: hash, expectedSha256 }
    : { ipfsHash: hash, expectedSha256 };
  return it;
}

function allowDecision(): Decision {
  return {
    intentId: 'test-intent',
    agentId: AGENT,
    kind: 'ALLOW',
    reasonCodes: ['WITHIN_POLICY'],
    decidedAtMs: 1_000,
    expiresAtMs: 2_000,
  };
}

function stubFetcher(map: Record<string, { status: number; body?: Buffer } | Error>): IpfsFetcher {
  return async (url: string) => {
    const hash = decodeURIComponent(url.split('/').pop() ?? '');
    const entry = map[hash];
    if (entry instanceof Error) throw entry;
    if (!entry) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
    const body = entry.body ?? Buffer.alloc(0);
    return {
      ok: entry.status >= 200 && entry.status < 300,
      status: entry.status,
      arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer,
    };
  };
}

const enabledConfig: IpfsConfig = {
  enabled: true,
  gateway: 'https://ipfs.io/ipfs/',
  timeoutMs: 5_000,
  maxBytes: 10 * 1024 * 1024,
};

async function bootApi(port: number, extraEnv: Record<string, string> = {}): Promise<ChildProcess> {
  const child = spawn(tsx, [join(repo, 'src', 'server.ts')], {
    env: { ...process.env, PORT: String(port), MOCK_RVN: 'true', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', () => {});
  child.stderr?.on('data', () => {});
  const api = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`${api}/v1/health`);
      if (r.ok) return child;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('API did not come up in time');
}

function reqFor(api: string) {
  return {
    post: async (path: string, body: unknown) => {
      const res = await fetch(`${api}${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as any };
    },
    put: async (path: string, body: unknown) => {
      const res = await fetch(`${api}${path}`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as any };
    },
    get: async (path: string) => {
      const res = await fetch(`${api}${path}`);
      return { status: res.status, json: (await res.json()) as any };
    },
  };
}

async function main() {
  // ================= units =================
  // --- 1. env config parsing ---
  const cfgDefault = ipfsConfigFromEnv({});
  check('no gateway URL means disabled', cfgDefault.enabled === false && cfgDefault.gateway === null);
  check('defaults are 5000ms / 10 MiB',
    cfgDefault.timeoutMs === DEFAULT_IPFS_TIMEOUT_MS && cfgDefault.maxBytes === DEFAULT_IPFS_MAX_BYTES);
  const cfgSlash = ipfsConfigFromEnv({ RVN_IPFS_GATEWAY_URL: 'https://ipfs.io/ipfs' });
  check('gateway without trailing slash gains one',
    cfgSlash.enabled === true && cfgSlash.gateway === 'https://ipfs.io/ipfs/');
  const cfgKept = ipfsConfigFromEnv({ RVN_IPFS_GATEWAY_URL: 'http://127.0.0.1:8080/ipfs/' });
  check('gateway with trailing slash is kept',
    cfgKept.enabled === true && cfgKept.gateway === 'http://127.0.0.1:8080/ipfs/');
  check('non-http gateway is disabled',
    ipfsConfigFromEnv({ RVN_IPFS_GATEWAY_URL: 'ftp://example.com/ipfs/' }).enabled === false);
  check('garbage gateway URL is disabled, never a throw',
    ipfsConfigFromEnv({ RVN_IPFS_GATEWAY_URL: '::::' }).enabled === false);
  check('timeout clamps to 100..60000',
    ipfsConfigFromEnv({ RVN_IPFS_GATEWAY_URL: 'https://x/', RVN_IPFS_TIMEOUT_MS: '50' }).timeoutMs === 100 &&
    ipfsConfigFromEnv({ RVN_IPFS_GATEWAY_URL: 'https://x/', RVN_IPFS_TIMEOUT_MS: '999999' }).timeoutMs === 60_000 &&
    ipfsConfigFromEnv({ RVN_IPFS_GATEWAY_URL: 'https://x/', RVN_IPFS_TIMEOUT_MS: 'abc' }).timeoutMs === DEFAULT_IPFS_TIMEOUT_MS);
  check('max bytes clamps to 1 KiB..100 MiB',
    ipfsConfigFromEnv({ RVN_IPFS_GATEWAY_URL: 'https://x/', RVN_IPFS_MAX_BYTES: '10' }).maxBytes === 1024 &&
    ipfsConfigFromEnv({ RVN_IPFS_GATEWAY_URL: 'https://x/', RVN_IPFS_MAX_BYTES: '999999999' }).maxBytes === 100 * 1024 * 1024);

  // --- 2. ipfsHashFor per kind ---
  check('issue reads ipfsHash', ipfsHashFor(intentWithHash('issue_asset', 'A', GOOD_CID)) === GOOD_CID);
  check('subasset reads ipfsHash', ipfsHashFor(intentWithHash('issue_subasset', 'A/B', GOOD_CID)) === GOOD_CID);
  check('unique reads ipfsHash', ipfsHashFor(intentWithHash('issue_unique', 'A#T', GOOD_CID)) === GOOD_CID);
  check('reissue reads newIpfsHash', ipfsHashFor(intentWithHash('reissue_asset', 'A', GOOD_CID)) === GOOD_CID);
  check('transfer carries no hash', ipfsHashFor(intent('transfer_asset', 'A')) === undefined);
  check('freeze carries no hash', ipfsHashFor(intent('freeze_asset_address', '$A')) === undefined);
  const noHash = intent('issue_asset', 'A');
  check('issue without a hash reads undefined', ipfsHashFor(noHash) === undefined);

  // --- 3. sha256 validation ---
  check('64 lowercase hex is valid', isValidSha256Hex(GOOD_SHA256));
  check('64 uppercase hex is valid', isValidSha256Hex(GOOD_SHA256.toUpperCase()));
  check('63 chars is invalid', !isValidSha256Hex('a'.repeat(63)));
  check('non-hex is invalid', !isValidSha256Hex('g'.repeat(64)));
  check('non-string is invalid', !isValidSha256Hex(42) && !isValidSha256Hex(undefined));

  // --- 4. checkIpfsMetadata against stub fetchers ---
  const fetchMap = stubFetcher({
    [GOOD_CID]: { status: 200, body: GOOD_BODY },
    [FLAKY_CID]: { status: 500 },
  });
  const good = await checkIpfsMetadata(intentWithHash('issue_asset', 'A', GOOD_CID), enabledConfig, fetchMap);
  check('resolving hash verifies with its sha256',
    good.verified === true && good.sha256 === GOOD_SHA256 && good.ipfsHash === GOOD_CID, good);
  const goodExpected = await checkIpfsMetadata(
    intentWithHash('issue_asset', 'A', GOOD_CID, GOOD_SHA256), enabledConfig, fetchMap);
  check('matching expected digest verifies',
    goodExpected.verified === true && goodExpected.expectedSha256 === GOOD_SHA256, goodExpected);
  const badExpected = await checkIpfsMetadata(
    intentWithHash('issue_asset', 'A', GOOD_CID, WRONG_SHA256), enabledConfig, fetchMap);
  check('mismatched digest fails as IPFS_METADATA_MISMATCH',
    badExpected.verified === false && badExpected.reasonCode === 'IPFS_METADATA_MISMATCH' &&
    badExpected.sha256 === GOOD_SHA256, badExpected);
  const dead = await checkIpfsMetadata(intentWithHash('issue_asset', 'A', DEAD_CID), enabledConfig, fetchMap);
  check('gateway 404 fails as IPFS_METADATA_UNRESOLVABLE',
    dead.verified === false && dead.reasonCode === 'IPFS_METADATA_UNRESOLVABLE', dead);
  const flaky = await checkIpfsMetadata(intentWithHash('issue_asset', 'A', FLAKY_CID), enabledConfig, fetchMap);
  check('gateway 500 degrades to verified:null, never a denial',
    flaky.verified === null && flaky.error !== undefined, flaky);
  const throwing = await checkIpfsMetadata(
    intentWithHash('issue_asset', 'A', GOOD_CID), enabledConfig,
    stubFetcher({ [GOOD_CID]: new Error('gateway down') }));
  check('throwing fetcher degrades to verified:null with the error',
    throwing.verified === null && throwing.error === 'gateway down', throwing);
  const tinyConfig: IpfsConfig = { ...enabledConfig, maxBytes: 4 };
  const big = await checkIpfsMetadata(intentWithHash('issue_asset', 'A', GOOD_CID), tinyConfig, fetchMap);
  check('over-large body degrades to verified:null',
    big.verified === null && /exceeds/.test(big.reason ?? ''), big);
  const disabled = await checkIpfsMetadata(
    intentWithHash('issue_asset', 'A', GOOD_CID), { ...enabledConfig, enabled: false, gateway: null }, fetchMap);
  check('disabled config never verifies', disabled.verified === null && disabled.gateway === null, disabled);
  const hashless = await checkIpfsMetadata(intent('issue_asset', 'A'), enabledConfig, fetchMap);
  check('hash-less intent never verifies', hashless.verified === null && hashless.ipfsHash === null, hashless);
  const reissueGood = await checkIpfsMetadata(intentWithHash('reissue_asset', 'A', GOOD_CID), enabledConfig, fetchMap);
  check('reissue verifies its newIpfsHash', reissueGood.verified === true && reissueGood.ipfsHash === GOOD_CID, reissueGood);

  // --- 5. applyIpfsMetadataCheck flips only a definitive failure ---
  const flipped = applyIpfsMetadataCheck(allowDecision(), {
    ipfsHash: DEAD_CID, verified: false, gateway: enabledConfig.gateway,
    reasonCode: 'IPFS_METADATA_UNRESOLVABLE',
  });
  check('dead hash flips ALLOW to DENY with only that reason code',
    flipped.kind === 'DENY' && flipped.reasonCodes.length === 1 &&
    flipped.reasonCodes[0] === 'IPFS_METADATA_UNRESOLVABLE', flipped);
  check('flipped decision keeps intent, agent, and TTL window',
    flipped.intentId === 'test-intent' && flipped.agentId === AGENT &&
    flipped.decidedAtMs === 1_000 && flipped.expiresAtMs === 2_000);
  const kept = applyIpfsMetadataCheck(allowDecision(), {
    ipfsHash: GOOD_CID, verified: true, gateway: enabledConfig.gateway, sha256: GOOD_SHA256,
  });
  check('verified ALLOW is untouched', kept.kind === 'ALLOW' && kept.reasonCodes[0] === 'WITHIN_POLICY');
  const unknownKept = applyIpfsMetadataCheck(allowDecision(), {
    ipfsHash: FLAKY_CID, verified: null, gateway: enabledConfig.gateway, error: 'gateway 500',
  });
  check('unknown verdict leaves the ALLOW untouched', unknownKept.kind === 'ALLOW');

  // ================= integration: stub gateway + booted API =================
  let stub: Server;
  const stubHits: string[] = [];
  stub = createServer((req, res) => {
    const hash = decodeURIComponent((req.url ?? '').replace(/^\/ipfs\//, ''));
    stubHits.push(hash);
    if (hash === GOOD_CID) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(GOOD_BODY);
    } else if (hash === FLAKY_CID) {
      res.writeHead(500);
      res.end('gateway error');
    } else {
      res.writeHead(404);
      res.end('not found');
    }
  });
  await new Promise<void>((resolve) => stub.listen(STUB_PORT, '127.0.0.1', resolve));
  const gatewayUrl = `http://127.0.0.1:${STUB_PORT}/ipfs/`;
  const api1 = await bootApi(API1_PORT, { RVN_IPFS_GATEWAY_URL: gatewayUrl });
  const req1 = reqFor(API1);
  try {
    const health = (await req1.get('/v1/health')).json;
    check('health reports ipfs verification enabled with the gateway',
      health.ipfs?.enabled === true && health.ipfs?.gateway === gatewayUrl, health.ipfs);

    // The agent's own wallet address, allowlisted, so issues ALLOW
    // (the default policy's empty allowlist would hold everything).
    const address = (await req1.get(`/v1/wallet/address/${AGENT}`)).json.address as string;
    const base = (await req1.get(`/v1/policies/${AGENT}`)).json;
    const putPolicy = await req1.put(`/v1/policies/${AGENT}`, {
      ...base, agentId: AGENT, allowedDestinations: [address], dailyIssueBudgetBaseUnits: '100000',
    });
    check('policy updated for ipfs-agent', putPolicy.status === 200);
    const auditBefore = (await req1.get('/v1/audit?limit=1')).json;
    const seqBefore = (auditBefore.entries?.[0]?.seq ?? 0) as number;

    const sim = async (body: Record<string, unknown>) => req1.post('/v1/intents/simulate', body);
    const goodSim = await sim({ op: 'issue', agentId: AGENT, assetName: 'IPFSGOOD', qty: '100', destination: address, ipfsHash: GOOD_CID });
    check('simulate resolving hash ALLOWs with metadata verified:true + sha256',
      goodSim.json.decision?.kind === 'ALLOW' && goodSim.json.metadata?.verified === true &&
      goodSim.json.metadata?.sha256 === GOOD_SHA256 && goodSim.json.metadata?.ipfsHash === GOOD_CID, goodSim.json);
    const matchSim = await sim({ op: 'issue', agentId: AGENT, assetName: 'IPFSMATCH', qty: '100', destination: address, ipfsHash: GOOD_CID, expectedSha256: GOOD_SHA256 });
    check('simulate matching expected digest ALLOWs',
      matchSim.json.decision?.kind === 'ALLOW' && matchSim.json.metadata?.verified === true, matchSim.json);
    const mismatchSim = await sim({ op: 'issue', agentId: AGENT, assetName: 'IPFSMISMATCH', qty: '100', destination: address, ipfsHash: GOOD_CID, expectedSha256: WRONG_SHA256 });
    check('simulate digest mismatch DENYs IPFS_METADATA_MISMATCH with metadata',
      mismatchSim.json.decision?.kind === 'DENY' &&
      mismatchSim.json.decision?.reasonCodes?.[0] === 'IPFS_METADATA_MISMATCH' &&
      mismatchSim.json.metadata?.verified === false && mismatchSim.json.metadata?.sha256 === GOOD_SHA256, mismatchSim.json);
    const deadSim = await sim({ op: 'issue', agentId: AGENT, assetName: 'IPFSDEAD', qty: '100', destination: address, ipfsHash: DEAD_CID });
    check('simulate dead hash DENYs IPFS_METADATA_UNRESOLVABLE with metadata',
      deadSim.json.decision?.kind === 'DENY' &&
      deadSim.json.decision?.reasonCodes?.[0] === 'IPFS_METADATA_UNRESOLVABLE' &&
      deadSim.json.metadata?.verified === false, deadSim.json);
    const flakySim = await sim({ op: 'issue', agentId: AGENT, assetName: 'IPFSFLAKY', qty: '100', destination: address, ipfsHash: FLAKY_CID });
    check('simulate 500ing gateway ALLOWs with verified:null',
      flakySim.json.decision?.kind === 'ALLOW' && flakySim.json.metadata?.verified === null, flakySim.json);
    const noHashSim = await sim({ op: 'issue', agentId: AGENT, assetName: 'IPFSNOHASH', qty: '100', destination: address });
    check('simulate without a hash ALLOWs with no metadata object',
      noHashSim.json.decision?.kind === 'ALLOW' && noHashSim.json.metadata === undefined, noHashSim.json);
    const overCapSim = await sim({ op: 'issue', agentId: AGENT, assetName: 'IPFSOVERCAP', qty: '999999999', destination: address, ipfsHash: DEAD_CID });
    check('policy DENY with a dead hash carries the policy code and no metadata object',
      overCapSim.json.decision?.kind === 'DENY' &&
      overCapSim.json.decision?.reasonCodes?.[0] === 'ISSUE_CAP_EXCEEDED' &&
      overCapSim.json.metadata === undefined, overCapSim.json);
    const badDigestSim = await sim({ op: 'issue', agentId: AGENT, assetName: 'IPFSBAD', qty: '100', destination: address, ipfsHash: GOOD_CID, expectedSha256: 'not-hex' });
    check('simulate with a malformed expectedSha256 is a 400',
      badDigestSim.status === 400, badDigestSim.json);
    const reissueSim = await sim({ op: 'reissue', agentId: AGENT, assetName: 'IPFSGOOD', qty: '100', destination: address, newIpfsHash: GOOD_CID, expectedSha256: GOOD_SHA256 });
    check('simulate reissue verifies newIpfsHash',
      reissueSim.json.decision?.kind === 'ALLOW' && reissueSim.json.metadata?.verified === true &&
      reissueSim.json.metadata?.ipfsHash === GOOD_CID, reissueSim.json);
    const subSim = await sim({ op: 'subasset', agentId: AGENT, assetName: 'IPFSGOOD/SUB', qty: '100', destination: address, ipfsHash: GOOD_CID });
    check('simulate subasset verifies ipfsHash',
      subSim.json.decision?.kind === 'ALLOW' && subSim.json.metadata?.verified === true, subSim.json);
    const uniqueSim = await sim({ op: 'unique', agentId: AGENT, assetName: 'IPFSGOOD#TAG1', qty: '1', destination: address, ipfsHash: DEAD_CID });
    check('simulate unique with a dead hash DENYs IPFS_METADATA_UNRESOLVABLE',
      uniqueSim.json.decision?.kind === 'DENY' &&
      uniqueSim.json.decision?.reasonCodes?.[0] === 'IPFS_METADATA_UNRESOLVABLE', uniqueSim.json);

    // Simulations have zero side effects.
    const auditAfterSim = (await req1.get('/v1/audit?limit=1')).json;
    const seqAfterSim = (auditAfterSim.entries?.[0]?.seq ?? 0) as number;
    check('simulations wrote no audit entries', seqAfterSim === seqBefore, { seqBefore, seqAfterSim });
    const pending = (await req1.get('/v1/intents/pending')).json;
    check('simulations left no pending intents', (pending.pending ?? []).length === 0, pending);
    const simAsset = await req1.get('/v1/assets/IPFSGOOD');
    check('simulations created no asset', simAsset.status === 404, simAsset.json);

    // Real submits: the gate refuses a dead hash and executes a good one.
    const deadIssue = await req1.post('/v1/assets/issue', {
      agentId: AGENT, name: 'IPFSDEAD', qty: '100', toAddress: address, ipfsHash: DEAD_CID,
    });
    check('real issue with a dead hash is refused 403 with metadata',
      deadIssue.status === 403 && deadIssue.json.decision?.reasonCodes?.[0] === 'IPFS_METADATA_UNRESOLVABLE' &&
      deadIssue.json.metadata?.verified === false, deadIssue.json);
    const deadAsset = await req1.get('/v1/assets/IPFSDEAD');
    check('refused issue created no asset', deadAsset.status === 404, deadAsset.json);
    const goodIssue = await req1.post('/v1/assets/issue', {
      agentId: AGENT, name: 'IPFSGOOD', qty: '100', toAddress: address, ipfsHash: GOOD_CID, expectedSha256: GOOD_SHA256,
    });
    check('real issue with a resolving hash executes', goodIssue.status === 200 && typeof goodIssue.json.txid === 'string', goodIssue.json);
    const created = (await req1.get('/v1/assets/IPFSGOOD')).json;
    check('executed issue stored the ipfs hash', created.ipfsHash === GOOD_CID, created);
    // The agent now holds IPFSGOOD, so a transfer simulation is funded —
    // a transfer carries no hash and gets no metadata object.
    const transferSim = await sim({ op: 'transfer', agentId: AGENT, assetName: 'IPFSGOOD', qty: '1', destination: address });
    check('simulate transfer (no hash) ALLOWs with no metadata object',
      transferSim.json.decision?.kind === 'ALLOW' && transferSim.json.metadata === undefined, transferSim.json);
    const badDigestIssue = await req1.post('/v1/assets/issue', {
      agentId: AGENT, name: 'IPFSBAD2', qty: '100', toAddress: address, ipfsHash: GOOD_CID, expectedSha256: 'xyz',
    });
    check('real issue with a malformed expectedSha256 is a 400', badDigestIssue.status === 400, badDigestIssue.json);
    const deadReissue = await req1.post('/v1/assets/reissue', {
      agentId: AGENT, name: 'IPFSGOOD', qty: '10', toAddress: address, newUnits: 0, newIpfsHash: DEAD_CID,
    });
    check('real reissue with a dead new hash is refused 403',
      deadReissue.status === 403 && deadReissue.json.decision?.reasonCodes?.[0] === 'IPFS_METADATA_UNRESOLVABLE', deadReissue.json);
    const goodReissue = await req1.post('/v1/assets/reissue', {
      agentId: AGENT, name: 'IPFSGOOD', qty: '10', toAddress: address, newUnits: 0, newIpfsHash: GOOD_CID,
    });
    check('real reissue with a resolving new hash executes', goodReissue.status === 200, goodReissue.json);
    const chain = (await req1.get('/v1/audit?limit=1')).json;
    check('audit chain still valid after the gate refusals and executions',
      chain.chainValid === true, chain);
  } finally {
    api1.kill('SIGTERM');
    stub.close();
  }

  // ================= integration: no gateway configured =================
  const api2 = await bootApi(API2_PORT);
  const req2 = reqFor(API2);
  try {
    const health2 = (await req2.get('/v1/health')).json;
    check('health reports ipfs verification disabled with no gateway',
      health2.ipfs?.enabled === false && health2.ipfs?.gateway === null, health2.ipfs);
    const address2 = (await req2.get(`/v1/wallet/address/${AGENT}`)).json.address as string;
    const base2 = (await req2.get(`/v1/policies/${AGENT}`)).json;
    await req2.put(`/v1/policies/${AGENT}`, {
      ...base2, agentId: AGENT, allowedDestinations: [address2], dailyIssueBudgetBaseUnits: '100000',
    });
    const deadIssue2 = await req2.post('/v1/assets/issue', {
      agentId: AGENT, name: 'IPFSOFF', qty: '100', toAddress: address2, ipfsHash: DEAD_CID,
    });
    check('with no gateway configured a dead-hash issue executes (verification off)',
      deadIssue2.status === 200 && typeof deadIssue2.json.txid === 'string', deadIssue2.json);
  } finally {
    api2.kill('SIGTERM');
  }

  // ================= integration: approval-time re-check =================
  // API3: every issue/reissue holds (approval threshold 0), gateway is a
  // mutable stub so the test can change what the gateway serves between
  // submit and approval — the hold-waits-then-content-changes case.
  const stub3Responses: Record<string, { status: number; body?: Buffer }> = {
    [GOOD_CID]: { status: 200, body: GOOD_BODY },
    [FLAKY_CID]: { status: 500 },
  };
  let stub3: Server;
  stub3 = createServer((req, res) => {
    const hash = decodeURIComponent((req.url ?? '').replace(/^\/ipfs\//, ''));
    const entry = stub3Responses[hash];
    if (!entry) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(entry.status, { 'content-type': 'application/json' });
    res.end(entry.body ?? Buffer.alloc(0));
  });
  await new Promise<void>((resolve) => stub3.listen(STUB3_PORT, '127.0.0.1', resolve));
  const api3 = await bootApi(API3_PORT, { RVN_IPFS_GATEWAY_URL: `http://127.0.0.1:${STUB3_PORT}/ipfs/` });
  const req3 = reqFor(API3);
  try {
    const address3 = (await req3.get(`/v1/wallet/address/${AGENT}`)).json.address as string;
    const base3 = (await req3.get(`/v1/policies/${AGENT}`)).json;
    const put3 = await req3.put(`/v1/policies/${AGENT}`, {
      ...base3, agentId: AGENT, allowedDestinations: [address3],
      dailyIssueBudgetBaseUnits: '100000', approvalAboveIssueQtyBaseUnits: '0',
    });
    check('policy updated for ipfs-agent on the holds API (every issue holds)', put3.status === 200);
    const auditFor3 = async (intentId: string) => {
      const tail = (await req3.get('/v1/audit?limit=200')).json;
      return (tail.entries as any[]).filter((e) => e.intentId === intentId);
    };
    const approve3 = async (intentId: string) =>
      req3.post(`/v1/intents/${intentId}/approve`, { approver: 'paul' });

    // --- A. a held dead-hash issue is refused at approval time ---
    const heldDead = await req3.post('/v1/assets/issue', {
      agentId: AGENT, name: 'IPFSHOLDDEAD', qty: '100', toAddress: address3, ipfsHash: DEAD_CID,
    });
    check('held dead-hash issue submits as a hold with no metadata object (the submit gate never runs on a hold)',
      heldDead.status === 202 && heldDead.json.decision?.kind === 'REQUIRE_APPROVAL' &&
      heldDead.json.metadata === undefined, heldDead.json);
    const approveDead = await approve3(heldDead.json.intent?.id);
    check('approving a held dead-hash issue -> 403 DENY IPFS_METADATA_UNRESOLVABLE',
      approveDead.status === 403 && approveDead.json.decision?.kind === 'DENY' &&
      approveDead.json.decision?.reasonCodes?.length === 1 &&
      approveDead.json.decision?.reasonCodes?.[0] === 'IPFS_METADATA_UNRESOLVABLE', approveDead.json);
    check('approval-time 403 carries the metadata object',
      approveDead.json.metadata?.verified === false && approveDead.json.metadata?.ipfsHash === DEAD_CID &&
      approveDead.json.metadata?.reasonCode === 'IPFS_METADATA_UNRESOLVABLE', approveDead.json.metadata);
    check('approval-time metadata deny carries the ipfs error text, no txid',
      approveDead.json.txid === undefined && approveDead.json.error !== undefined &&
      /ipfs metadata check/.test(approveDead.json.error), approveDead.json);
    const deadEntries = await auditFor3(heldDead.json.intent?.id);
    check('approval-time metadata deny audited as a DECISION with atApproval: true',
      deadEntries.some((e) => e.kind === 'DECISION' && e.detail?.atApproval === true &&
        (e.detail?.reasonCodes as string[])?.includes('IPFS_METADATA_UNRESOLVABLE')), deadEntries);
    check('no EXECUTION_FAILED entry for the approval-time metadata denial',
      !deadEntries.some((e) => e.kind === 'EXECUTION_FAILED'), deadEntries.map((e) => e.kind));
    const reApproveDead = await approve3(heldDead.json.intent?.id);
    check('metadata-denied hold is not pending (approve -> 409)',
      reApproveDead.status === 409, reApproveDead.json);
    const noDeadAsset = await req3.get('/v1/assets/IPFSHOLDDEAD');
    check('metadata-denied held issue created no asset', noDeadAsset.status === 404, noDeadAsset.json);

    // --- B. a held resolving-hash issue approves and executes ---
    const heldGood = await req3.post('/v1/assets/issue', {
      agentId: AGENT, name: 'IPFSHOLDGOOD', qty: '100', toAddress: address3, ipfsHash: GOOD_CID, expectedSha256: GOOD_SHA256,
    });
    check('held resolving-hash issue submits as a hold (202)',
      heldGood.status === 202 && heldGood.json.decision?.kind === 'REQUIRE_APPROVAL', heldGood.json);
    const approveGood = await approve3(heldGood.json.intent?.id);
    check('approving a held resolving-hash issue executes (200 + txid)',
      approveGood.status === 200 && typeof approveGood.json.txid === 'string', approveGood.json);
    const goodAsset = (await req3.get('/v1/assets/IPFSHOLDGOOD')).json;
    check('approved held issue stored the ipfs hash', goodAsset.ipfsHash === GOOD_CID, goodAsset);

    // --- C. a gateway that still cannot answer at approval time leaves the approval untouched ---
    const heldFlaky = await req3.post('/v1/assets/issue', {
      agentId: AGENT, name: 'IPFSHOLDFLAKY', qty: '100', toAddress: address3, ipfsHash: FLAKY_CID,
    });
    check('held flaky-gateway issue submits as a hold (202)',
      heldFlaky.status === 202 && heldFlaky.json.decision?.kind === 'REQUIRE_APPROVAL', heldFlaky.json);
    const approveFlaky = await approve3(heldFlaky.json.intent?.id);
    check('approving a held issue while the gateway still 500s executes (verified:null never denies)',
      approveFlaky.status === 200 && typeof approveFlaky.json.txid === 'string', approveFlaky.json);

    // --- D. content that changed while the hold waited is refused at approval time ---
    const heldMismatch = await req3.post('/v1/assets/issue', {
      agentId: AGENT, name: 'IPFSHOLDMISMATCH', qty: '100', toAddress: address3, ipfsHash: GOOD_CID, expectedSha256: GOOD_SHA256,
    });
    check('held issue with a matching expected digest submits as a hold (202)',
      heldMismatch.status === 202 && heldMismatch.json.decision?.kind === 'REQUIRE_APPROVAL', heldMismatch.json);
    stub3Responses[GOOD_CID] = { status: 200, body: CHANGED_BODY };
    const approveMismatch = await approve3(heldMismatch.json.intent?.id);
    check('approving a held issue whose content changed -> 403 DENY IPFS_METADATA_MISMATCH',
      approveMismatch.status === 403 && approveMismatch.json.decision?.kind === 'DENY' &&
      approveMismatch.json.decision?.reasonCodes?.[0] === 'IPFS_METADATA_MISMATCH', approveMismatch.json);
    check('approval-time mismatch carries the fetched sha256 of the changed content',
      approveMismatch.json.metadata?.verified === false &&
      approveMismatch.json.metadata?.sha256 === CHANGED_SHA256 &&
      approveMismatch.json.metadata?.expectedSha256 === GOOD_SHA256, approveMismatch.json.metadata);
    const mismatchEntries = await auditFor3(heldMismatch.json.intent?.id);
    check('approval-time mismatch deny audited as a DECISION with atApproval: true',
      mismatchEntries.some((e) => e.kind === 'DECISION' && e.detail?.atApproval === true &&
        (e.detail?.reasonCodes as string[])?.includes('IPFS_METADATA_MISMATCH')), mismatchEntries);
    const noMismatchAsset = await req3.get('/v1/assets/IPFSHOLDMISMATCH');
    check('mismatch-denied held issue created no asset', noMismatchAsset.status === 404, noMismatchAsset.json);
    stub3Responses[GOOD_CID] = { status: 200, body: GOOD_BODY };

    // --- E. a held reissue with a dead new hash is refused at approval time ---
    const heldReissue = await req3.post('/v1/assets/reissue', {
      agentId: AGENT, name: 'IPFSHOLDGOOD', qty: '10', toAddress: address3, newUnits: 0, newIpfsHash: DEAD_CID,
    });
    check('held reissue with a dead new hash submits as a hold (202)',
      heldReissue.status === 202 && heldReissue.json.decision?.kind === 'REQUIRE_APPROVAL', heldReissue.json);
    const approveReissue = await approve3(heldReissue.json.intent?.id);
    check('approving a held reissue with a dead new hash -> 403 DENY IPFS_METADATA_UNRESOLVABLE',
      approveReissue.status === 403 && approveReissue.json.decision?.kind === 'DENY' &&
      approveReissue.json.decision?.reasonCodes?.[0] === 'IPFS_METADATA_UNRESOLVABLE' &&
      approveReissue.json.metadata?.ipfsHash === DEAD_CID, approveReissue.json);
    const reissueEntries = await auditFor3(heldReissue.json.intent?.id);
    check('approval-time reissue denial audited as a DECISION with atApproval: true',
      reissueEntries.some((e) => e.kind === 'DECISION' && e.detail?.atApproval === true &&
        (e.detail?.reasonCodes as string[])?.includes('IPFS_METADATA_UNRESOLVABLE')), reissueEntries);
    const goodAfter = (await req3.get('/v1/assets/IPFSHOLDGOOD')).json;
    check('refused reissue left the asset\'s ipfs hash unchanged', goodAfter.ipfsHash === GOOD_CID, goodAfter);

    const chain3 = (await req3.get('/v1/audit?limit=1')).json;
    check('API3 audit chain valid', chain3.chainValid === true, chain3);
  } finally {
    api3.kill('SIGTERM');
    stub3.close();
  }
}

main().then(() => {
  console.log(failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
});
