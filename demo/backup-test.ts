/**
 * backup-test: checks for the store backup export (v0.63.0) and the
 * restore-into-empty-store path (v0.64.0).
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
 *  - restore units: a fresh store has no blockers, a restored store
 *    re-exports byte-identically (same checksum), appends chain from the
 *    restored head, a second restore refuses as non-empty, an invalid
 *    document writes nothing (the corrected restore still lands), a
 *    resealed document with duplicate ids is caught by shape validation,
 *    and a customized default policy blocks
 *  - booted-API restore: invalid document 400s without polluting the
 *    fresh store, the export restores with BACKUP_RESTORED chaining onto
 *    the restored head, policy/intent state is live, a re-restore 409s
 *  - auth-on legs: keyless 401, a per-agent key 403 (admin gate), the
 *    operator key exports; and on a fresh auth-on API the operator
 *    restores first, after which the restored per-agent key works
 *
 * Nothing touches the network: the API is localhost-only.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  BackupRestoreError, backupRestoreBlockers, buildBackup, canonicalJson,
  restoreBackup, verifyBackup,
} from '../src/store/backup.js';
import { MemoryStore } from '../src/store/memory.js';
import { generateApiKey } from '../src/auth/keys.js';

const repo = process.cwd();
const tsx = join(repo, 'node_modules', '.bin', 'tsx');
const API_PORT = 3170;
const API = `http://127.0.0.1:${API_PORT}`;
const AUTH_PORT = 3171;
const AUTH_API = `http://127.0.0.1:${AUTH_PORT}`;
const RESTORE_PORT = 3172;
const RESTORE_API = `http://127.0.0.1:${RESTORE_PORT}`;
const AUTH_RESTORE_PORT = 3173;
const AUTH_RESTORE_API = `http://127.0.0.1:${AUTH_RESTORE_PORT}`;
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

  // ---- 0b. restore units ----
  const target = new MemoryStore();
  check('fresh store has no restore blockers (seeded default policy aside)',
    (await backupRestoreBlockers(target)).length === 0);
  const restoreResult = await restoreBackup(target, JSON.parse(JSON.stringify(backup)));
  check('restore reports counts and checksum',
    restoreResult.checksum === backup.checksum && restoreResult.counts.intents === 1);
  const reexported = await buildBackup(target, 9999);
  check('restored store re-exports byte-identically (same checksum)',
    reexported.checksum === backup.checksum,
    { before: backup.counts, after: reexported.counts });
  const appended = await target.audit.append('BACKUP_RESTORED', 'backup', '*', {});
  check('append after restore chains from the restored head',
    appended.seq === 2 && appended.prevHash === backup.audit.proof.headHash &&
    (await target.audit.verify()) === -1);
  let secondRestore: unknown = null;
  try {
    await restoreBackup(target, JSON.parse(JSON.stringify(backup)));
  } catch (err) {
    secondRestore = err;
  }
  check('second restore refuses as non-empty, naming blockers',
    secondRestore instanceof BackupRestoreError && secondRestore.code === 'not_empty' &&
    (secondRestore.blockers ?? []).some((b) => b.startsWith('auditEntries')),
    secondRestore);

  const target2 = new MemoryStore();
  let invalidRestore: unknown = null;
  try {
    await restoreBackup(target2, edited);
  } catch (err) {
    invalidRestore = err;
  }
  check('tampered document refuses as invalid and writes nothing',
    invalidRestore instanceof BackupRestoreError && invalidRestore.code === 'invalid' &&
    (await backupRestoreBlockers(target2)).length === 0);
  await restoreBackup(target2, JSON.parse(JSON.stringify(backup)));
  check('corrected restore still lands after the refusal',
    (await target2.audit.verify()) === -1 && (await target2.intents.all()).length === 1);

  // A resealed document (checksum recomputed) with duplicate key ids must
  // still be caught — by shape validation, before any write.
  const duped = JSON.parse(JSON.stringify(backup));
  duped.apiKeys.push({ ...duped.apiKeys[0] });
  duped.counts.apiKeys = duped.apiKeys.length;
  const { checksum: _old, ...dupedRest } = duped;
  duped.checksum = createHash('sha256').update(canonicalJson(dupedRest)).digest('hex');
  check('resealed duplicate document passes the seal', verifyBackup(duped).valid);
  const target3 = new MemoryStore();
  let dupRestore: unknown = null;
  try {
    await restoreBackup(target3, duped);
  } catch (err) {
    dupRestore = err;
  }
  check('duplicate ids refuse as invalid, target untouched',
    dupRestore instanceof BackupRestoreError && dupRestore.code === 'invalid' &&
    (dupRestore.problems ?? []).some((p) => p.includes('duplicate api key id')) &&
    (await backupRestoreBlockers(target3)).length === 0, dupRestore);

  const customized = new MemoryStore();
  const defaultPol = (await customized.policies.get('*'))!;
  await customized.policies.set({ ...defaultPol, decisionTtlSeconds: 61 });
  check('customized default policy blocks restore',
    (await backupRestoreBlockers(customized)).some((b) => b.startsWith('policies')));

  // ---- 1. booted API integration ----
  let exportedDoc: any = null;
  let agentRawKey = '';
  let agentAddress = '';
  const api = await bootApi(API_PORT);
  const { get, post, put } = makeReq(API);
  try {
    const address = (await get('/v1/wallet/address/agent-1')).json?.address as string;
    agentAddress = address;
    const policy1 = (await get('/v1/policies/agent-1')).json;
    await put('/v1/policies/agent-1', { ...policy1, agentId: 'agent-1', allowedDestinations: [address] });
    const issue = await post('/v1/assets/issue', {
      agentId: 'agent-1', name: 'BACKUPTEST', qty: '1000', toAddress: address,
    });
    check('issue ALLOWs', issue.status === 200 && issue.json.decision?.kind === 'ALLOW', issue.json);
    const issued = await post('/v1/admin/api-keys', { agentId: 'agent-1' });
    check('api key issued', issued.status === 200 && !!issued.json.key, issued.json);
    agentRawKey = issued.json.key as string;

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
    exportedDoc = exp2.json;
  } finally {
    api.kill();
  }

  // ---- 1b. booted-API restore into a fresh store ----
  const restoreApi = await bootApi(RESTORE_PORT);
  try {
    const r = makeReq(RESTORE_API);
    const bad = await r.post('/v1/admin/backup/restore', { version: 1 });
    check('invalid document 400s with the verification verdict',
      bad.status === 400 && bad.json?.verification?.valid === false, bad.json);
    const restored = await r.post('/v1/admin/backup/restore', exportedDoc);
    check('export restores into the fresh store, chain valid',
      restored.status === 200 && restored.json?.restored === true &&
      restored.json?.chainValid === true &&
      restored.json?.checksum === exportedDoc.checksum, restored.json);
    const audit = await r.get('/v1/audit?limit=5');
    const restoredEntry = audit.json?.entries?.find((e: any) => e.kind === 'BACKUP_RESTORED');
    check('BACKUP_RESTORED chains onto the restored head',
      audit.json?.chainValid === true && !!restoredEntry &&
      restoredEntry.prevHash === exportedDoc.audit.proof.headHash &&
      restoredEntry.detail?.checksum === exportedDoc.checksum, audit.json);
    const history = await r.get('/v1/intents?agentId=agent-1');
    check('restored intent history is live',
      history.json?.intents?.some((e: any) => e.intent?.assetName === 'BACKUPTEST'),
      history.json);
    const restoredPolicy = await r.get('/v1/policies/agent-1');
    check('restored policy is live (allowlist intact)',
      (restoredPolicy.json?.allowedDestinations ?? []).includes(agentAddress),
      restoredPolicy.json);
    const again = await r.post('/v1/admin/backup/restore', exportedDoc);
    check('re-restore 409s as non-empty, naming blockers',
      again.status === 409 && Array.isArray(again.json?.blockers) &&
      again.json.blockers.length > 0, again.json);
  } finally {
    restoreApi.kill();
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
    check('auth-on: keyless restore 401, per-agent key restore 403',
      (await keyless.post('/v1/admin/backup/restore', exportedDoc)).status === 401 &&
      (await agentKey.post('/v1/admin/backup/restore', exportedDoc)).status === 403);
    const refused = await operator.post('/v1/admin/backup/restore', exportedDoc);
    check('auth-on: operator restore into the used store 409s',
      refused.status === 409 && Array.isArray(refused.json?.blockers), refused.json);
  } finally {
    authApi.kill();
  }

  // ---- 3. auth-on restore-first leg: the restored key then works ----
  const authRestoreApi = await bootApi(AUTH_RESTORE_PORT, { RVN_OPERATOR_API_KEY: OPERATOR_KEY });
  try {
    const operator = makeReq(AUTH_RESTORE_API, OPERATOR_KEY);
    const restored = await operator.post('/v1/admin/backup/restore', exportedDoc);
    check('auth-on: operator restores into the fresh store',
      restored.status === 200 && restored.json?.chainValid === true, restored.json);
    const restoredKey = makeReq(AUTH_RESTORE_API, agentRawKey);
    const ownPolicy = await restoredKey.get('/v1/policies/agent-1');
    check('restored per-agent key authenticates for its own agent',
      ownPolicy.status === 200 &&
      (ownPolicy.json?.allowedDestinations ?? []).includes(agentAddress), ownPolicy.json);
    check('auth-on: keyless export still 401 after restore',
      (await makeReq(AUTH_RESTORE_API).get('/v1/admin/backup/export')).status === 401);
  } finally {
    authRestoreApi.kill();
  }

  console.log(failures === 0 ? '\nbackup-test: all checks passed' : `\nbackup-test: ${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
