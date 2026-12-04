/**
 * tag-check-test: checks for the qualifier tag-check reads (v0.49.0).
 *
 *  pnpm test:tag-check
 *
 * Boots the real API as a child process (MOCK_RVN=true) and asserts:
 *   - GET /v1/assets/tags/:address lists the `#QUALIFIER` tags an
 *     address holds (sorted, empty when none)
 *   - GET /v1/assets/check-tag?address=&qualifier= reports whether the
 *     address holds the tag (false for unknown addresses/qualifiers;
 *     the qualifier is uppercased like asset names)
 *   - GET /v1/assets/addresses-for-tag?qualifier= lists the addresses
 *     holding a tag (sorted, empty when none)
 *   - missing query parameters -> 400; the static tag routes win over
 *     GET /v1/assets/:name (a bare /v1/assets/check-tag answers 400,
 *     not 404 "unknown asset")
 *   - the reads write nothing: audit seq unchanged, no pending intents
 *   - auth-on: keyless 401, read-only key 200, write-only key 403,
 *     operator key 200 (GETs need the `read` scope)
 *   - the audit chain stays valid
 *
 * Plus mock-direct units (node seam + the mock-only seedTag/unseedTag
 * seeding helpers) and stubbed-fetch units (real client sends
 * `listtagsforaddress` / `checktag` / `listaddressesfortag`).
 *
 * The booted API assigns tags through the v0.50.0 addtag / removetag
 * routes — the positive assignment paths are covered by
 * `pnpm test:tag-assign` — so this integration asserts the empty-state
 * reads, validation, auth, and purity; the positive read paths are
 * proven by the mock units and the stubbed-fetch units.
 *
 * Nothing touches the network: the API is localhost-only.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { MockRvnNode } from '../src/rvn/mock.js';
import { RvnRpcClient } from '../src/rvn/client.js';

const repo = process.cwd();
const tsx = join(repo, 'node_modules', '.bin', 'tsx');

const API1_PORT = 3156;
const API1 = `http://127.0.0.1:${API1_PORT}`;
const API2_PORT = 3157;
const API2 = `http://127.0.0.1:${API2_PORT}`;
const OPERATOR_KEY = 'rvn_operator-testkey-0123456789abcdef';
const ADDR_A = 'mtest1tagcheckA00000000000001';
const ADDR_B = 'mtest1tagcheckB00000000000002';

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) {
    failures++;
    if (detail !== undefined) console.log('      ', detail);
  }
}

async function bootApi(port: number, extraEnv: Record<string, string> = {}): Promise<ChildProcess> {
  const child = spawn(tsx, [join(repo, 'src', 'server.ts')], {
    env: { ...process.env, PORT: String(port), MOCK_RVN: 'true', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', () => {});
  child.stderr?.on('data', () => {});
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/v1/health`);
      if (r.ok) return child;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`API on ${port} did not come up in time`);
}

async function get(api: string, path: string, key?: string) {
  const headers: Record<string, string> = {};
  if (key) headers.authorization = `Bearer ${key}`;
  const res = await fetch(`${api}${path}`, { headers });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function post(api: string, path: string, body: unknown, key?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (key) headers.authorization = `Bearer ${key}`;
  const res = await fetch(`${api}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function main() {
  // ================= units: mock node seam =================
  const mock = new MockRvnNode();
  check('mock: fresh address holds no tags',
    JSON.stringify(await mock.listTagsForAddress(ADDR_A)) === '[]');
  check('mock: fresh address fails the tag check',
    (await mock.checkTag('#KYC', ADDR_A)) === false);
  check('mock: fresh qualifier tags no addresses',
    JSON.stringify(await mock.listAddressesForTag('#KYC')) === '[]');

  mock.seedTag('#KYC', ADDR_A);
  check('mock: address holds the tag after seeding',
    (await mock.checkTag('#KYC', ADDR_A)) === true);
  check('mock: listTagsForAddress returns the seeded tag',
    JSON.stringify(await mock.listTagsForAddress(ADDR_A)) === JSON.stringify(['#KYC']));
  check('mock: listAddressesForTag names the seeded address',
    JSON.stringify(await mock.listAddressesForTag('#KYC')) === JSON.stringify([ADDR_A]));

  // Qualifier names are uppercased like asset names.
  mock.seedTag('#accredited', ADDR_A);
  check('mock: lowercase qualifier is stored uppercased',
    JSON.stringify(await mock.listTagsForAddress(ADDR_A)) === JSON.stringify(['#ACCREDITED', '#KYC']));
  check('mock: checkTag matches case-insensitively',
    (await mock.checkTag('#kyc', ADDR_A)) === true &&
    (await mock.checkTag('#Accredited', ADDR_A)) === true);

  mock.seedTag('#KYC', ADDR_B);
  check('mock: a second address can hold the same tag',
    (await mock.checkTag('#KYC', ADDR_B)) === true);
  check('mock: listAddressesForTag is sorted',
    JSON.stringify(await mock.listAddressesForTag('#KYC')) === JSON.stringify([ADDR_A, ADDR_B]));
  check('mock: tags are per-address (B holds only #KYC)',
    JSON.stringify(await mock.listTagsForAddress(ADDR_B)) === JSON.stringify(['#KYC']));

  mock.unseedTag('#KYC', ADDR_A);
  check('mock: removed tag no longer checks',
    (await mock.checkTag('#KYC', ADDR_A)) === false);
  check('mock: listTagsForAddress drops the removed tag',
    JSON.stringify(await mock.listTagsForAddress(ADDR_A)) === JSON.stringify(['#ACCREDITED']));
  check('mock: listAddressesForTag drops the removed address',
    JSON.stringify(await mock.listAddressesForTag('#KYC')) === JSON.stringify([ADDR_B]));
  mock.unseedTag('#KYC', ADDR_A);
  check('mock: removing an absent tag is a no-op',
    JSON.stringify(await mock.listTagsForAddress(ADDR_A)) === JSON.stringify(['#ACCREDITED']));
  let seedErr = '';
  try {
    mock.seedTag('', ADDR_A);
  } catch (err) {
    seedErr = err instanceof Error ? err.message : String(err);
  }
  check('mock: seeding an empty qualifier throws', /required/.test(seedErr), seedErr);
  check('mock: unknown qualifier tags nobody',
    JSON.stringify(await mock.listAddressesForTag('#NOSUCH')) === '[]');
  check('mock: unknown address checks false',
    (await mock.checkTag('#KYC', 'mtest1unknownxxxxxxxxxxxx')) === false);

  // ================= units: real client (stubbed fetch) =================
  const realFetch = globalThis.fetch;
  try {
    const seenCalls: Array<{ method: string; params: unknown[] }> = [];
    let stubResult: unknown = ['#ZULU', '#KYC'];
    globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
      seenCalls.push(JSON.parse(String(init?.body ?? '{}')) as { method: string; params: unknown[] });
      return new Response(JSON.stringify({ result: stubResult, error: null }), { status: 200 });
    }) as unknown as typeof fetch;
    const client = new RvnRpcClient({ url: 'http://127.0.0.1:1', user: 'u', pass: 'p' });
    const tags = await client.listTagsForAddress(ADDR_A);
    check('real client: listtagsforaddress returns the tags sorted',
      JSON.stringify(tags) === JSON.stringify(['#KYC', '#ZULU']), tags);
    check('real client: listtagsforaddress called with [address]',
      seenCalls[0]?.method === 'listtagsforaddress' &&
      JSON.stringify(seenCalls[0]?.params) === JSON.stringify([ADDR_A]), seenCalls);
    stubResult = null;
    const empty = await client.listTagsForAddress(ADDR_A);
    check('real client: null tag list reads as empty', JSON.stringify(empty) === '[]', empty);
    stubResult = true;
    const tagged = await client.checkTag('#kyc', ADDR_A);
    check('real client: checktag returns the verdict', tagged === true);
    check('real client: checktag called with [QUALIFIER, address] (uppercased)',
      seenCalls[2]?.method === 'checktag' &&
      JSON.stringify(seenCalls[2]?.params) === JSON.stringify(['#KYC', ADDR_A]), seenCalls);
    stubResult = [ADDR_B, ADDR_A];
    const holders = await client.listAddressesForTag('#kyc');
    check('real client: listaddressesfortag returns the addresses sorted',
      JSON.stringify(holders) === JSON.stringify([ADDR_A, ADDR_B]), holders);
    check('real client: listaddressesfortag called with [QUALIFIER] (uppercased)',
      seenCalls[3]?.method === 'listaddressesfortag' &&
      JSON.stringify(seenCalls[3]?.params) === JSON.stringify(['#KYC']), seenCalls);
    stubResult = null;
    const noHolders = await client.listAddressesForTag('#NOSUCH');
    check('real client: null holder list reads as empty', JSON.stringify(noHolders) === '[]', noHolders);
  } finally {
    globalThis.fetch = realFetch;
  }

  // ================= integration: booted API (auth off) =================
  const api1 = await bootApi(API1_PORT);
  try {
    const health = await get(API1, '/v1/health');
    check('API booted in mock mode', health.json?.ok === true && health.json?.mock === true);

    // --- 1. empty-state reads ---
    const t1 = await get(API1, `/v1/assets/tags/${ADDR_A}`);
    check('list tags for a fresh address -> 200 with an empty list',
      t1.status === 200 && t1.json?.address === ADDR_A && JSON.stringify(t1.json?.tags) === '[]', t1.json);
    const c1 = await get(API1, `/v1/assets/check-tag?address=${ADDR_A}&qualifier=%23KYC`);
    check('check-tag for a fresh address -> 200 with tagged:false',
      c1.status === 200 && c1.json?.address === ADDR_A && c1.json?.qualifier === '#KYC' &&
      c1.json?.tagged === false, c1.json);
    const a1 = await get(API1, '/v1/assets/addresses-for-tag?qualifier=%23KYC');
    check('addresses-for-tag for an untagged qualifier -> 200 with an empty list',
      a1.status === 200 && a1.json?.qualifier === '#KYC' && JSON.stringify(a1.json?.addresses) === '[]', a1.json);

    // --- 2. qualifier is uppercased in the response ---
    const c2 = await get(API1, `/v1/assets/check-tag?address=${ADDR_A}&qualifier=%23kyc`);
    check('lowercase qualifier is uppercased in the check-tag response',
      c2.status === 200 && c2.json?.qualifier === '#KYC', c2.json);
    const a2 = await get(API1, '/v1/assets/addresses-for-tag?qualifier=%23kyc');
    check('lowercase qualifier is uppercased in the addresses-for-tag response',
      a2.status === 200 && a2.json?.qualifier === '#KYC', a2.json);

    // --- 3. missing parameters -> 400 ---
    const b1 = await get(API1, '/v1/assets/check-tag?qualifier=%23KYC');
    check('check-tag without address -> 400', b1.status === 400, b1.json);
    const b2 = await get(API1, '/v1/assets/check-tag?address=' + ADDR_A);
    check('check-tag without qualifier -> 400', b2.status === 400, b2.json);
    const b3 = await get(API1, '/v1/assets/check-tag');
    check('check-tag with neither parameter -> 400 (static route wins over /v1/assets/:name)',
      b3.status === 400, b3.json);
    const b4 = await get(API1, '/v1/assets/addresses-for-tag');
    check('addresses-for-tag without qualifier -> 400', b4.status === 400, b4.json);

    // --- 4. read purity: no intents, no audit entries ---
    const lastSeq = async (): Promise<number> => {
      const tail = await get(API1, '/v1/audit?limit=1');
      return tail.json?.entries?.length ? tail.json.entries[0].seq : 0;
    };
    const seqBefore = await lastSeq();
    await get(API1, `/v1/assets/tags/${ADDR_A}`);
    await get(API1, `/v1/assets/check-tag?address=${ADDR_A}&qualifier=%23KYC`);
    await get(API1, '/v1/assets/addresses-for-tag?qualifier=%23KYC');
    check('audit seq unchanged by the tag-check reads', (await lastSeq()) === seqBefore);
    const pending = await get(API1, '/v1/intents/pending');
    check('tag-check reads create no pending intents',
      Array.isArray(pending.json?.pending) && pending.json.pending.length === 0, pending.json);

    // --- 5. chain valid ---
    const audit = await get(API1, '/v1/audit?limit=50');
    check('audit chain is valid', audit.json?.chainValid === true);
  } finally {
    api1.kill();
  }

  // ================= integration: auth-on API =================
  const api2 = await bootApi(API2_PORT, {
    RVN_AUTH_ENABLED: 'true',
    RVN_OPERATOR_API_KEY: OPERATOR_KEY,
  });
  try {
    const keyless = await get(API2, `/v1/assets/tags/${ADDR_A}`);
    check('auth-on: keyless tag read 401s', keyless.status === 401, keyless);
    const readOnly = await post(API2, '/v1/admin/api-keys', { agentId: 'reader', scopes: ['read'] }, OPERATOR_KEY);
    check('auth-on: read-only key issued',
      readOnly.status === 200 && typeof readOnly.json?.key === 'string', readOnly.json);
    const readerKey = readOnly.json.key as string;
    const r1 = await get(API2, `/v1/assets/tags/${ADDR_A}`, readerKey);
    check('auth-on: read-only key lists tags (GET needs read scope)',
      r1.status === 200 && JSON.stringify(r1.json?.tags) === '[]', r1.json);
    const r2 = await get(API2, `/v1/assets/check-tag?address=${ADDR_A}&qualifier=%23KYC`, readerKey);
    check('auth-on: read-only key checks a tag',
      r2.status === 200 && r2.json?.tagged === false, r2.json);
    const r3 = await get(API2, '/v1/assets/addresses-for-tag?qualifier=%23KYC', readerKey);
    check('auth-on: read-only key lists addresses for a tag',
      r3.status === 200 && JSON.stringify(r3.json?.addresses) === '[]', r3.json);
    const writeOnly = await post(API2, '/v1/admin/api-keys', { agentId: 'writer', scopes: ['write'] }, OPERATOR_KEY);
    check('auth-on: write-only key issued',
      writeOnly.status === 200 && typeof writeOnly.json?.key === 'string', writeOnly.json);
    const writerKey = writeOnly.json.key as string;
    const w1 = await get(API2, `/v1/assets/tags/${ADDR_A}`, writerKey);
    check('auth-on: write-only key 403s on the tag list', w1.status === 403, w1.json);
    const w2 = await get(API2, `/v1/assets/check-tag?address=${ADDR_A}&qualifier=%23KYC`, writerKey);
    check('auth-on: write-only key 403s on the tag check', w2.status === 403, w2.json);
    const w3 = await get(API2, '/v1/assets/addresses-for-tag?qualifier=%23KYC', writerKey);
    check('auth-on: write-only key 403s on the addresses-for-tag read', w3.status === 403, w3.json);
    const op1 = await get(API2, `/v1/assets/tags/${ADDR_A}`, OPERATOR_KEY);
    check('auth-on: operator key lists tags', op1.status === 200, op1.json);
    const audit2 = await get(API2, '/v1/audit?limit=50', OPERATOR_KEY);
    check('auth-on: audit chain is valid', audit2.json?.chainValid === true);
  } finally {
    api2.kill();
  }

  console.log(failures ? `tag-check-test: ${failures} FAILURES` : 'tag-check-test: all green');
  if (failures) process.exitCode = 1;
}

main().catch((e) => {
  console.error('FAIL: unexpected error', e);
  process.exit(1);
});
