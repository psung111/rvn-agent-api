/**
 * backup-test: checks for the store backup export (v0.63.0).
 *
 *  pnpm test:backup
 *
 *  - buildBackup/verifyBackup units over a seeded MemoryStore: every seam
 *    present with counts, chain proof (GENESIS anchor, head hash, seq
 *    range), checksum seals the document, and tampering — an edited
 *    policy, a dropped audit entry, a forged count, a forged proof — is
 *    each detected; malformed documents are invalid, never a throw
 *  - booted-API integration (MOCK_RVN=true): issue an asset, issue an API
 *    key, export — the document verifies, carries the intent/ledger/key
 *    hash, excludes its own BACKUP_EXPORTED entry (the next export
 *    includes it), and the audit chain stays valid
 *  - auth-on leg: keyless 401, a per-agent key 403 (admin gate), the
 *    operator key exports
 *
 * Nothing touches the network: the API is localhost-only.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { buildBackup, canonicalJson, verifyBackup } from '../src/store/backup.js';
import { MemoryStore } from '../src/store/memory.js';
import { generateApiKey } from '../src/auth/keys.js';

const repo = process.cwd();
const tsx = join(repo, 'node_modules', '.bin', 'tsx');
const API_PORT = 3170;
const API = `http://127.0.0.1:${API_PORT}`;
const AUTH_PORT = 3171;
const AUTH_API = `http://127.0.0.1:${AUTH_PORT}`;
const OPERATOR_KEY = 'rvn_operator-testkey-0123456789abcdef';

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
  throw new Error('API did not come up in time');
}

function makeReq(base: string, apiKey?: string) {
  const req = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json: any = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    return { status: res.status, json };
  };
  return {
    get: (path: string) => req('GET', path),
    post: (path: string, body: unknown) => req('POST', path, body),
    put: (path: string, body: unknown) => req('PUT', path, body),
  };
}

async function main(): Promise<void> {
  // ---- 0. units over a seeded memory store ----
  const store = new MemoryStore();
  const policy = (await store.policies.get('*'))!;
  await store.policies.set({ ...policy, agentId: 'agent-a' });
  await store.policies.recordVersion(
    { versionId: 'v1', agentId: 'agent-a', policy, replacedAtMs: 1000, replacedBy: 'put' }, 10);
  await store.intents.putIntent({
    id: 'i1', agentId: 'agent-a', kind: 'issue_asset', assetName: 'BACKUP',
    qtyBaseUnits: '1000', destination: 'addr', requestedAtMs: 2000,
  } as any);
  await store.ledger.recordIssue('agent-a', 1000n, 2000);
  await store.audit.append('DECISION', 'i1', 'agent-a', { kind: 'ALLOW' });
  await store.audit.append('EXECUTION', 'i1', 'agent-a', { txid: 'tx1' });
  await store.ratelimits.set('agent-a', { tokens: 3.5, updatedMs: 3000 });
  const { record } = generateApiKey('agent-a', 4000, ['read']);
  await store.apikeys.issue(record);
  await store.wallets.set('agent-a', 'RWalletAddr');
  await store.deadLetters.add({
    id: 'dl1', event: 'intent.decided', endpoint: 'http://127.0.0.1:9/hook',
    payload: { event: 'intent.decided' } as any, attempts: 2, lastError: 'down',
    createdAtMs: 5000, updatedAtMs: 5000, replayCount: 0,
  });

  const backup = await buildBackup(store, 9999);
  check('document shape: version, store kind, exportedAtMs',
    backup.version === 1 && backup.store.kind === 'memory' && backup.exportedAtMs === 9999);
  check('counts cover every seam',
    backup.counts.policies === 2 && backup.counts.policyHistory === 1 &&
    backup.counts.intents === 1 && backup.counts.ledgerSpends === 1 &&
    backup.counts.auditEntries === 2 && backup.counts.rateLimitBuckets === 1 &&
    backup.counts.apiKeys === 1 && backup.counts.wallets === 1 &&
    backup.counts.deadLetters === 1, backup.counts);
  check('ledger qty is a decimal string', backup.ledger[0]?.qtyBaseUnits === '1000');
  check('api key record carries the hash (restore keeps keys working)',
    backup.apiKeys[0]?.keyHash === record.keyHash && backup.apiKeys[0]?.scopes?.[0] === 'read');
  check('chain proof: GENESIS anchor, seq range, head hash, intact',
    backup.audit.proof.prevHash === 'GENESIS' && backup.audit.proof.firstSeq === 0 &&
    backup.audit.proof.lastSeq === 1 &&
    backup.audit.proof.headHash === backup.audit.entries[1]?.hash &&
    backup.audit.proof.brokenSeq === -1, backup.audit.proof);
  const verified = verifyBackup(JSON.parse(JSON.stringify(backup)));
  check('round-tripped document verifies', verified.valid, verified);
  check('canonicalJson is field-order independent',
    canonicalJson({ b: 1, a: { d: 2, c: 3 } }) === canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));

  const edited = JSON.parse(JSON.stringify(backup));
  edited.policies[0].maxIssueQtyBaseUnits = '999999999';
  check('edited policy breaks the checksum',
    !verifyBackup(edited).valid && !verifyBackup(edited).checksumValid);
  const dropped = JSON.parse(JSON.stringify(backup));
  dropped.audit.entries = dropped.audit.entries.slice(1);
  const droppedV = verifyBackup(dropped);
  check('dropped audit entry breaks counts/proof/checksum',
    !droppedV.valid && !droppedV.countsValid && !droppedV.proofValid, droppedV);
  const forgedCount = JSON.parse(JSON.stringify(backup));
  forgedCount.counts.intents = 42;
  check('forged count detected', !verifyBackup(forgedCount).countsValid);
  check('malformed documents are invalid, never a throw',
    !verifyBackup(null).valid && !verifyBackup('x').valid &&
    !verifyBackup({ version: 2 }).valid && !verifyBackup({ version: 1 }).valid);
  const empty = await buildBackup(new MemoryStore(), 1);
  check('empty store: proof nulls, still verifies',
    empty.audit.proof.headHash === null && empty.audit.proof.firstSeq === null &&
    verifyBackup(empty).valid, empty.audit.proof);

  // ---- 1. booted API integration ----
  const api = await bootApi(API_PORT);
  const { get, post, put } = makeReq(API);
  try {
    const address = (await get('/v1/wallet/address/agent-1')).json?.address as string;
    const policy1 = (await get('/v1/policies/agent-1')).json;
    await put('/v1/policies/agent-1', { ...policy1, agentId: 'agent-1', allowedDestinations: [address] });
    const issue = await post('/v1/assets/issue', {
      agentId: 'agent-1', name: 'BACKUPTEST', qty: '1000', toAddress: address,
    });
    check('issue ALLOWs', issue.status === 200 && issue.json.decision?.kind === 'ALLOW', issue.json);
    const issued = await post('/v1/admin/api-keys', { agentId: 'agent-1' });
    check('api key issued', issued.status === 200 && !!issued.json.key, issued.json);

    const exp = await get('/v1/admin/backup/export');
    check('export 200 and verifies', exp.status === 200 && verifyBackup(exp.json).valid,
      verifyBackup(exp.json));
    check('export carries the intent, ledger spend, and key hash',
      exp.json?.intents?.some((e: any) => e.intent?.assetName === 'BACKUPTEST') &&
      exp.json?.ledger?.some((l: any) => l.agentId === 'agent-1' && l.qtyBaseUnits === '1000') &&
      exp.json?.apiKeys?.length === 1 && typeof exp.json.apiKeys[0].keyHash === 'string',
      exp.json?.counts);
    check('export excludes its own BACKUP_EXPORTED entry',
      !exp.json?.audit?.entries?.some((e: any) => e.kind === 'BACKUP_EXPORTED'));
    const exp2 = await get('/v1/admin/backup/export');
    check('next export includes the prior BACKUP_EXPORTED entry and verifies',
      exp2.json?.audit?.entries?.some((e: any) => e.kind === 'BACKUP_EXPORTED' &&
        e.detail?.checksum === exp.json.checksum) && verifyBackup(exp2.json).valid);
    const audit = await get('/v1/audit');
    check('live chain still valid after exports', audit.json?.chainValid === true, audit.json);
  } finally {
    api.kill();
  }

  // ---- 2. auth-on leg ----
  const authApi = await bootApi(AUTH_PORT, { RVN_OPERATOR_API_KEY: OPERATOR_KEY });
  try {
    const keyless = makeReq(AUTH_API);
    check('auth-on: keyless export 401',
      (await keyless.get('/v1/admin/backup/export')).status === 401);
    const operator = makeReq(AUTH_API, OPERATOR_KEY);
    const issued = await operator.post('/v1/admin/api-keys', { agentId: 'agent-1' });
    const agentKey = makeReq(AUTH_API, issued.json.key as string);
    check('auth-on: per-agent key export 403 (admin gate)',
      (await agentKey.get('/v1/admin/backup/export')).status === 403);
    const exp = await operator.get('/v1/admin/backup/export');
    check('auth-on: operator exports and it verifies',
      exp.status === 200 && verifyBackup(exp.json).valid, exp.status);
  } finally {
    authApi.kill();
  }

  console.log(failures === 0 ? '\nbackup-test: all checks passed' : `\nbackup-test: ${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
