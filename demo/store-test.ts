/**
 * store-test: checks for the persistence seam (src/store).
 *
 *  pnpm test:store
 *
 * Runs the same suite against:
 *   1. the in-memory store (always)
 *   2. the Postgres store, when TEST_DATABASE_URL (or RVN_DATABASE_URL) is
 *      set — skipped otherwise, since CI/dev machines may not run Postgres
 *   3. storeFromEnv fallback: an unreachable database URL must degrade to
 *      the in-memory store instead of crashing startup
 *
 * The suite covers: policy get/set round-trip, intent + decision put/get,
 * pending() listing and expiry, the rolling issue ledger, audit chain
 * append/verify, hash-chain tamper detection, the rate-limit bucket
 * seam (set/get/all round-trip), the API-key seam (issue/getByHash/
 * list/revoke round-trip, hashes only), and the per-agent wallet
 * address seam (v0.41.0: set/get round-trip, per-agent isolation), and
 * the webhook dead-letter seam (v0.58.0: add/list/pending/markReplay), and
 * the intent-history query seam (v0.59.0: query filters/ordering/limit).
 */
import { Pool } from 'pg';
import { verifyChain, type AuditEntry } from '../src/audit.js';
import { generateApiKey, hashApiKey, verifyApiKey } from '../src/auth/keys.js';
import { defaultPolicy, newPolicyVersion, type Decision, type RvnIntent, type RvnPolicy } from '../src/policy/index.js';
import { MemoryStore, PostgresStore, storeFromEnv, type Store } from '../src/store/index.js';
import { newDeadLetter } from '../src/webhooks/dead-letter.js';
import { buildWebhookPayload } from '../src/webhooks/dispatcher.js';

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) {
    failures++;
    if (detail !== undefined) console.log('      ', detail);
  }
}

function makeIntent(id: string, agentId = 'store-agent'): RvnIntent {
  return {
    id,
    agentId,
    kind: 'transfer_asset',
    assetName: 'STORECOIN',
    qtyBaseUnits: '100',
    destination: 'RXdest1111111111111111111111111',
    requestedAtMs: Date.now(),
  };
}

function makeDecision(intent: RvnIntent, kind: Decision['kind'] = 'REQUIRE_APPROVAL', ttlMs = 60_000): Decision {
  const now = Date.now();
  return { intentId: intent.id, agentId: intent.agentId, kind, reasonCodes: ['WITHIN_POLICY'], decidedAtMs: now, expiresAtMs: now + ttlMs };
}

async function runSuite(label: string, store: Store) {
  console.log(`--- ${label} (${store.kind}) ---`);

  // Policies: default seeded, set/get round-trip.
  const seeded = await store.policies.get('*');
  check('default policy seeded', seeded?.agentId === '*' && seeded.version === 1, seeded);
  const custom: RvnPolicy = { ...defaultPolicy('agent-7'), maxIssueQtyBaseUnits: '42' };
  await store.policies.set(custom);
  const fetched = await store.policies.get('agent-7');
  check('policy set/get round-trip', fetched?.maxIssueQtyBaseUnits === '42', fetched);
  check('unknown agent policy is undefined', (await store.policies.get('nope')) === undefined);

  // Policy history (v0.35.0): superseded versions, newest first, capped
  // per agent; getVersion looks one up by id.
  const histAgent = `${label}-policy-hist-agent`;
  check('policy history starts empty', (await store.policies.history(histAgent)).length === 0);
  check('getVersion for an unknown id is undefined',
    (await store.policies.getVersion(histAgent, 'nope')) === undefined);
  const pA: RvnPolicy = { ...defaultPolicy(histAgent), maxIssueQtyBaseUnits: '111' };
  const pB: RvnPolicy = { ...defaultPolicy(histAgent), maxIssueQtyBaseUnits: '222' };
  const pC: RvnPolicy = { ...defaultPolicy(histAgent), maxIssueQtyBaseUnits: '333' };
  await store.policies.recordVersion(newPolicyVersion(pA, 'put', 1000), 10);
  await store.policies.recordVersion(newPolicyVersion(pB, 'preset', 2000, { preset: 'balanced' }), 10);
  const versions = await store.policies.history(histAgent);
  check('policy history newest-first with source + preset',
    versions.length === 2 && versions[0].policy.maxIssueQtyBaseUnits === '222' &&
    versions[0].replacedBy === 'preset' && versions[0].preset === 'balanced' &&
    versions[1].policy.maxIssueQtyBaseUnits === '111' && versions[1].replacedBy === 'put',
    versions);
  check('policy history limit is honored', (await store.policies.history(histAgent, 1)).length === 1);
  check('getVersion returns the named version',
    (await store.policies.getVersion(histAgent, versions[1].versionId))?.policy.maxIssueQtyBaseUnits === '111');
  check('policy history is per-agent', (await store.policies.history('nobody')).length === 0);
  await store.policies.recordVersion(newPolicyVersion(pC, 'rollback', 3000, { sourceVersionId: versions[0].versionId }), 2);
  const capped = await store.policies.history(histAgent);
  check('recordVersion prunes to the limit, oldest dropped',
    capped.length === 2 && capped[0].policy.maxIssueQtyBaseUnits === '333' &&
    capped[0].replacedBy === 'rollback' && capped[0].sourceVersionId === versions[0].versionId &&
    capped[1].policy.maxIssueQtyBaseUnits === '222', capped);
  check('pruned version is gone', (await store.policies.getVersion(histAgent, versions[1].versionId)) === undefined);

  // Intents + decisions.
  const intent = makeIntent(`${label}-intent-1`);
  await store.intents.putIntent(intent);
  const decision = makeDecision(intent);
  await store.intents.putDecision(intent.id, decision);
  check('intent put/get', (await store.intents.getIntent(intent.id))?.assetName === 'STORECOIN');
  check('decision put/get', (await store.intents.getDecision(intent.id))?.kind === 'REQUIRE_APPROVAL');
  // Telegram hold message (v0.45.0): the ref recorded at notify time
  // round-trips with the decision on both backends (no migration — the
  // decision is JSON-serialized), so the expiry sweep can find it.
  await store.intents.putDecision(intent.id, {
    ...decision,
    telegramMessage: { chatId: '111', messageId: 777 },
  });
  const reloaded = await store.intents.getDecision(intent.id);
  check('decision keeps its telegramMessage ref across the store',
    reloaded?.telegramMessage?.chatId === '111' && reloaded?.telegramMessage?.messageId === 777, reloaded);
  check('unknown intent is undefined', (await store.intents.getIntent('missing')) === undefined);

  // Pending: held intent listed, expired one filtered, resolved one filtered.
  const expired = makeIntent(`${label}-intent-expired`);
  await store.intents.putIntent(expired);
  await store.intents.putDecision(expired.id, makeDecision(expired, 'REQUIRE_APPROVAL', -1000));
  const resolved = makeIntent(`${label}-intent-resolved`);
  await store.intents.putIntent(resolved);
  await store.intents.putDecision(resolved.id, makeDecision(resolved, 'ALLOW'));
  const pending = await store.intents.pending();
  const ids = pending.map((p) => p.intent.id);
  check('pending lists the held intent', ids.includes(intent.id), ids);
  check('pending excludes expired and resolved intents', !ids.includes(expired.id) && !ids.includes(resolved.id), ids);

  // Expired pending (v0.44.0): the hold-expiry sweep's input — the exact
  // complement of pending() over held intents.
  const expiredPending = await store.intents.expiredPending();
  const expiredIds = expiredPending.map((p) => p.intent.id);
  check('expiredPending lists the expired hold', expiredIds.includes(expired.id), expiredIds);
  check('expiredPending excludes unexpired and resolved intents',
    !expiredIds.includes(intent.id) && !expiredIds.includes(resolved.id), expiredIds);

  // History: newest-first, filtered by agent (the anomaly baseline).
  const h1 = { ...makeIntent(`${label}-hist-1`, 'hist-agent'), requestedAtMs: 1000 };
  const h2 = { ...makeIntent(`${label}-hist-2`, 'hist-agent'), requestedAtMs: 3000 };
  const h3 = { ...makeIntent(`${label}-hist-3`, 'hist-agent'), requestedAtMs: 2000 };
  const other = { ...makeIntent(`${label}-hist-other`, 'other-hist-agent'), requestedAtMs: 9999 };
  await store.intents.putIntent(h1);
  await store.intents.putIntent(h2);
  await store.intents.putIntent(h3);
  await store.intents.putIntent(other);
  const hist = await store.intents.history('hist-agent');
  check('history returns only the agent\'s intents, newest first',
    hist.length === 3 && hist[0].id === h2.id && hist[1].id === h3.id && hist[2].id === h1.id,
    hist.map((i) => i.id));
  check('history limit is honored', (await store.intents.history('hist-agent', 2)).length === 2);
  check('history for an unknown agent is empty', (await store.intents.history('nobody')).length === 0);

  // Ledger: rolling window accounting.
  const now = Date.now();
  await store.ledger.recordIssue('ledger-agent', 100n, now - 1000);
  await store.ledger.recordIssue('ledger-agent', 50n, now - 2000);
  await store.ledger.recordIssue('ledger-agent', 999n, now - 25 * 3600 * 1000); // outside the 24h window
  const day = 24 * 3600 * 1000;
  check('ledger sums in-window spend', (await store.ledger.issuedInWindow('ledger-agent', day, now)) === 150n);
  check('ledger ignores other agents', (await store.ledger.issuedInWindow('other-agent', day, now)) === 0n);

  // Audit: appends chain, verify passes, tampering is detected.
  const e1 = await store.audit.append('DECISION', intent.id, intent.agentId, { kind: 'REQUIRE_APPROVAL' });
  const e2 = await store.audit.append('APPROVAL', intent.id, intent.agentId, { approver: 'tester' });
  check('audit seq chains', e1.seq + 1 === e2.seq && e2.prevHash === e1.hash, { e1, e2 });
  check('audit verify clean', (await store.audit.verify()) === -1);
  const tail = await store.audit.tail(10);
  check('audit tail newest-first', tail.length >= 2 && tail[0].seq === e2.seq, tail.map((e) => e.seq));
  const tampered: AuditEntry[] = [
    { ...e1 },
    { ...e2, detail: { approver: 'mallory' } }, // hash no longer matches detail
  ];
  check('tampered chain detected at seq', verifyChain(tampered) === e2.seq, e2.seq);

  // Audit retention (v0.24.0): oldest / beforeMs / prune, with the
  // anchored verify() of a pruned chain. Runs against both backends.
  const oldest = await store.audit.oldest();
  check('audit oldest is the genesis entry', oldest?.seq === 0 && oldest?.prevHash === 'GENESIS', oldest);
  const aged = await store.audit.beforeMs(Date.now() + 1000);
  check('audit beforeMs returns entries ascending by seq',
    aged.length >= 2 && aged[0].seq === 0 && aged.every((e, i) => i === 0 || e.seq > aged[i - 1].seq),
    aged.map((e) => e.seq));
  check('audit beforeMs with an ancient cutoff returns nothing',
    (await store.audit.beforeMs(0)).length === 0);
  check('audit beforeMs limit is honored',
    (await store.audit.beforeMs(Date.now() + 1000, 1)).length === 1);
  // Ops metrics (v0.26.0): all() returns every retained entry ascending.
  const allEntries = await store.audit.all();
  check('audit all() returns every entry ascending by seq',
    allEntries.length >= 2 && allEntries[0].seq === 0 &&
      allEntries.every((e, i) => i === 0 || e.seq > allEntries[i - 1].seq),
    allEntries.map((e) => e.seq));
  const pruned = await store.audit.prune(e2.seq);
  check('audit prune deletes entries below the cutoff',
    pruned === e2.seq && (await store.audit.oldest())?.seq === e2.seq,
    { pruned, oldest: await store.audit.oldest() });
  check('pruned chain still verifies (anchored at the archived head hash)',
    (await store.audit.verify()) === -1);
  const kept = await store.audit.prune(Number.MAX_SAFE_INTEGER);
  check('prune past the newest keeps the anchor entry',
    kept === 0 && (await store.audit.oldest())?.seq === e2.seq, { kept });
  const e3 = await store.audit.append('DECISION', intent.id, intent.agentId, { kind: 'POST_PRUNE' });
  check('append after a prune chains onto the anchor',
    e3.seq === e2.seq + 1 && e3.prevHash === e2.hash, e3);
  check('chain verifies after append-on-pruned-chain', (await store.audit.verify()) === -1);
  // Backup restore seam (v0.64.0): verbatim replay is refused over a
  // non-empty log on both backends (the empty-log replay itself is
  // covered by demo/backup-test.ts).
  let auditRestoreRefused = false;
  try {
    await store.audit.restore([]);
  } catch {
    auditRestoreRefused = true;
  }
  check('audit restore over a non-empty log throws', auditRestoreRefused);

  // Rate-limit buckets: set/get/all round-trip (the v0.20.0 persistence seam).
  await store.ratelimits.set(`${label}-rl-agent`, { tokens: 0.5, updatedMs: 4242 });
  const rl = await store.ratelimits.get(`${label}-rl-agent`);
  check('ratelimit bucket set/get round-trips fractional tokens',
    rl?.tokens === 0.5 && rl?.updatedMs === 4242, rl);
  check('ratelimit bucket unknown key is undefined',
    (await store.ratelimits.get(`${label}-rl-nobody`)) === undefined);
  await store.ratelimits.set(`${label}-rl-agent`, { tokens: 2, updatedMs: 5000 });
  check('ratelimit bucket set overwrites',
    (await store.ratelimits.get(`${label}-rl-agent`))?.tokens === 2);
  const rlAll = await store.ratelimits.all();
  check('ratelimit buckets all() includes the stored bucket',
    rlAll.some((b) => b.key === `${label}-rl-agent` && b.state.updatedMs === 5000), rlAll);

  // API keys (v0.29.0): issue/getByHash/list/revoke round-trip. Only
  // hashes are stored — the seam never sees a raw key.
  const { key, record } = generateApiKey(`${label}-key-agent`);
  await store.apikeys.issue(record);
  const byHash = await store.apikeys.getByHash(record.keyHash);
  check('api key getByHash round-trips the record',
    byHash?.id === record.id && byHash?.agentId === `${label}-key-agent`, byHash);
  check('stored record verifies against the raw key', verifyApiKey(byHash, key));
  check('api key unknown hash is undefined',
    (await store.apikeys.getByHash(hashApiKey('rvn_00000000000000000000000000000000'))) === undefined);
  const { record: record2 } = generateApiKey(`${label}-key-agent`);
  await store.apikeys.issue(record2);
  const listed = await store.apikeys.list(`${label}-key-agent`);
  check('api key list filters by agent, oldest first',
    listed.length === 2 && listed[0].id === record.id && listed[1].id === record2.id, listed.map((r) => r.id));
  // Scoped keys (v0.31.0): the scope list round-trips through the seam,
  // and a legacy record built without scopes reads back without one —
  // the server resolves that to full access via scopesOf.
  const { record: scopedRecord } = generateApiKey(`${label}-key-agent`, Date.now(), ['read']);
  await store.apikeys.issue(scopedRecord);
  const scopedByHash = await store.apikeys.getByHash(scopedRecord.keyHash);
  check('scoped api key round-trips its scope list',
    JSON.stringify(scopedByHash?.scopes) === '["read"]', scopedByHash);
  const { record: legacyBase } = generateApiKey(`${label}-key-agent`);
  const legacyRecord = { ...legacyBase, scopes: undefined };
  await store.apikeys.issue(legacyRecord);
  check('unscoped api key reads back without scopes',
    (await store.apikeys.getById(legacyRecord.id))?.scopes === undefined,
    await store.apikeys.getById(legacyRecord.id));
  check('api key list without a filter includes the agent keys',
    (await store.apikeys.list()).some((r) => r.id === record.id));
  const revoked = await store.apikeys.revoke(record.id, 4242);
  const afterRevoke = await store.apikeys.getById(record.id);
  check('api key revoke returns true and stamps the time',
    revoked === true && afterRevoke?.revokedAtMs === 4242, afterRevoke);
  check('revoked key still resolves by hash (the verifier refuses it)',
    (await store.apikeys.getByHash(record.keyHash))?.revokedAtMs === 4242);
  check('revoking twice keeps the original time',
    (await store.apikeys.revoke(record.id, 9999)) === true &&
      (await store.apikeys.getById(record.id))?.revokedAtMs === 4242);
  check('revoking an unknown id returns false',
    (await store.apikeys.revoke('no-such-key', 1)) === false);
  check('api key unknown id is undefined',
    (await store.apikeys.getById('no-such-key')) === undefined);

  // Per-agent wallet addresses (v0.41.0): one stable address per agent.
  check('wallet address unknown agent is undefined',
    (await store.wallets.get(`${label}-wallet-nobody`)) === undefined);
  await store.wallets.set(`${label}-wallet-agent`, 'mtest1wallet000001xxxxxxxxxxxx');
  check('wallet address set/get round-trips',
    (await store.wallets.get(`${label}-wallet-agent`)) === 'mtest1wallet000001xxxxxxxxxxxx');
  await store.wallets.set(`${label}-wallet-agent`, 'mtest1wallet000002xxxxxxxxxxxx');
  check('wallet address set overwrites (last provision wins)',
    (await store.wallets.get(`${label}-wallet-agent`)) === 'mtest1wallet000002xxxxxxxxxxxx');
  await store.wallets.set(`${label}-wallet-agent-2`, 'mtest1wallet000003xxxxxxxxxxxx');
  check('wallet addresses are per-agent',
    (await store.wallets.get(`${label}-wallet-agent-2`)) === 'mtest1wallet000003xxxxxxxxxxxx' &&
    (await store.wallets.get(`${label}-wallet-agent`)) === 'mtest1wallet000002xxxxxxxxxxxx');

  // Webhook dead letters (v0.58.0): persist, list, replay bookkeeping.
  const dlPayload = buildWebhookPayload('intent.executed', makeIntent(`${label}-dl-intent`), { txid: 'tx-dl' }, 5000);
  const dlA = newDeadLetter({ endpoint: 'http://127.0.0.1:9/hook', payload: dlPayload, attempts: 2, error: 'endpoint answered HTTP 500' }, 5000);
  const dlB = newDeadLetter({ endpoint: 'http://127.0.0.1:9/hook', payload: dlPayload, attempts: 2, error: 'endpoint answered HTTP 500' }, 6000);
  await store.deadLetters.add(dlA);
  await store.deadLetters.add(dlB);
  check('dead letters count as pending', (await store.deadLetters.countPending()) === 2);
  const dlFetched = await store.deadLetters.get(dlA.id);
  check('dead letter get round-trips payload and attempts',
    dlFetched?.payload.txid === 'tx-dl' && dlFetched?.attempts === 2 &&
      dlFetched?.endpoint === 'http://127.0.0.1:9/hook' && dlFetched?.replayCount === 0, dlFetched);
  check('dead letter list is newest first',
    (await store.deadLetters.list())[0]?.id === dlB.id);
  check('dead letter pending is oldest first',
    (await store.deadLetters.pending())[0]?.id === dlA.id);
  const dlFailed = await store.deadLetters.markReplay(dlA.id, { atMs: 7000, attempts: 2, ok: false, error: 'endpoint answered HTTP 502' });
  check('failed replay accumulates attempts, stays pending',
    dlFailed?.attempts === 4 && dlFailed?.replayCount === 1 &&
      dlFailed?.lastError === 'endpoint answered HTTP 502' && dlFailed?.resolvedAtMs === undefined, dlFailed);
  const dlOk = await store.deadLetters.markReplay(dlA.id, { atMs: 8000, attempts: 1, ok: true });
  check('successful replay resolves the letter',
    dlOk?.resolvedAtMs === 8000 && dlOk?.attempts === 5, dlOk);
  check('resolved letter leaves pending, stays in includeResolved list',
    (await store.deadLetters.countPending()) === 1 &&
      (await store.deadLetters.list({ includeResolved: true })).length === 2);
  check('dead letter unknown id is undefined',
    (await store.deadLetters.get('no-such-letter')) === undefined &&
      (await store.deadLetters.markReplay('no-such-letter', { atMs: 1, attempts: 1, ok: true })) === undefined);

  // Backup-export enumeration seams (v0.63.0): all() on each store,
  // label-scoped assertions since the lists are global.
  check('policies.all includes the default policy',
    (await store.policies.all()).some((pol) => pol.agentId === '*'));
  check('deadLetters.all includes resolved letters, oldest first',
    (await store.deadLetters.all()).filter((l) => l.id === dlA.id || l.id === dlB.id)
      .map((l) => l.id).join(',') === `${dlA.id},${dlB.id}`);
  await store.wallets.set(`${label}-wallet-agent`, 'RBackupAddr');
  check('wallets.all includes the seeded wallet',
    (await store.wallets.all()).some((w) => w.agentId === `${label}-wallet-agent` && w.address === 'RBackupAddr'));
  await store.ledger.recordIssue(`${label}-ledger-agent`, 777n, 1234);
  check('ledger.all includes the seeded spend as a decimal string',
    (await store.ledger.all()).some((s) => s.agentId === `${label}-ledger-agent` &&
      s.qtyBaseUnits === '777' && s.atMs === 1234));

  // Intent history query (v0.59.0): filters, ordering, limit — scoped
  // to a label-unique agent so the suite's other intents cannot leak in
  // (the Postgres leg shares tables with the memory leg's leftovers
  // only after its TRUNCATE, but other agents' rows exist either way).
  const queryAgent = `${label}-hist-agent`;
  const querySeed: Array<[string, RvnIntent['kind'], number, Decision['kind'] | undefined]> = [
    [`${label}-hist-1`, 'issue_asset', 1000, 'ALLOW'],
    [`${label}-hist-2`, 'transfer_asset', 2000, 'REQUIRE_APPROVAL'],
    [`${label}-hist-3`, 'issue_asset', 3000, 'DENY'],
    [`${label}-hist-4`, 'issue_asset', 4000, undefined],
  ];
  for (const [id, kind, atMs, decisionKind] of querySeed) {
    const intent = { ...makeIntent(id, queryAgent), kind, requestedAtMs: atMs };
    await store.intents.putIntent(intent);
    if (decisionKind) await store.intents.putDecision(id, makeDecision(intent, decisionKind));
  }
  const queryAll = await store.intents.query({ agentId: queryAgent });
  check('intent query is newest first with stored decisions',
    queryAll.map((e) => e.intent.id).join(',') ===
      `${label}-hist-4,${label}-hist-3,${label}-hist-2,${label}-hist-1` &&
      queryAll[0]?.decision === undefined && queryAll[1]?.decision?.kind === 'DENY',
    queryAll.map((e) => e.intent.id));
  check('intent query kind + decision filters combine',
    (await store.intents.query({ agentId: queryAgent, kind: 'issue_asset', decision: 'ALLOW' }))
      .map((e) => e.intent.id).join(',') === `${label}-hist-1`);
  check('intent query time window is inclusive',
    (await store.intents.query({ agentId: queryAgent, sinceMs: 2000, untilMs: 3000 }))
      .map((e) => e.intent.id).join(',') === `${label}-hist-3,${label}-hist-2`);
  check('intent query limit caps rows',
    (await store.intents.query({ agentId: queryAgent, limit: 2 })).length === 2);
  check('intents.all is oldest first and uncapped',
    (await store.intents.all()).filter((e) => e.intent.agentId === queryAgent)
      .map((e) => e.intent.id).join(',') ===
      `${label}-hist-1,${label}-hist-2,${label}-hist-3,${label}-hist-4`);
  check('intent query unknown agent is empty',
    (await store.intents.query({ agentId: `${label}-hist-nobody` })).length === 0);

  await store.close();
}

async function main() {
  await runSuite('memory', new MemoryStore());

  const pgUrl = process.env.TEST_DATABASE_URL ?? process.env.RVN_DATABASE_URL;
  if (pgUrl) {
    // Go through storeFromEnv (the same path the server uses) so default
    // seeding and backend selection are exercised too.
    const saved = process.env.RVN_DATABASE_URL;
    process.env.RVN_DATABASE_URL = pgUrl;
    const lines: string[] = [];
    try {
      const pgStore = await storeFromEnv((m) => lines.push(m));
      check('postgres backend selected', pgStore.kind === 'postgres', lines);
      // Wipe the non-policy tables so the suite is isolated from earlier
      // runs (policies keep the seeded default the suite asserts on).
      const admin = new Pool({ connectionString: pgUrl });
      await admin.query('TRUNCATE intents, decisions, audit_entries, ledger_spend, ratelimit_buckets, api_keys, agent_wallets, webhook_dead_letters');
      await admin.end();
      await runSuite('postgres', pgStore);
    } catch (err) {
      check('postgres suite ran', false, (err as Error).message);
    }
    process.env.RVN_DATABASE_URL = saved;
  } else {
    console.log('--- postgres: skipped (set TEST_DATABASE_URL to run against a live DB) ---');
  }

  // Fallback: unreachable database must not take the API down.
  const saved = process.env.RVN_DATABASE_URL;
  process.env.RVN_DATABASE_URL = 'postgres://127.0.0.1:1/unreachable_db';
  const lines: string[] = [];
  const fallback = await storeFromEnv((m) => lines.push(m));
  process.env.RVN_DATABASE_URL = saved;
  check('unreachable DB falls back to memory', fallback.kind === 'memory', lines);
  check('fallback still seeds the default policy', (await fallback.policies.get('*'))?.version === 1);
  check('fallback logs the reason', lines.some((l) => l.includes('falling back')), lines);
  await fallback.close();

  console.log(failures === 0 ? '\nAll store checks passed.' : `\n${failures} check(s) FAILED.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
