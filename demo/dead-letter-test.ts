/**
 * dead-letter-test: checks for webhook dead-letter replay (v0.58.0).
 *
 *  pnpm test:dead-letters
 *
 * Unit: deliverDetailed failure records (payload/attempts/error for both
 * HTTP failures and throwing senders), replay() signing + replay header +
 * unconfigured-endpoint behavior, newDeadLetter shape, and the memory
 * store seam (list/pending/countPending/markReplay). Integration: boots
 * the real API with the webhook receiver down — an ALLOW issue persists
 * two dead letters (decided + executed), a replay against the still-down
 * receiver 502s and accumulates attempts, then the receiver recovers and
 * single + batch replay land the stored payloads unchanged; plus an
 * auth-on leg proving per-agent visibility/replay binding and the
 * read-scope gate. Nothing touches the network beyond localhost.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { WebhookDispatcher, buildWebhookPayload } from '../src/webhooks/dispatcher.js';
import { newDeadLetter } from '../src/webhooks/dead-letter.js';
import { MemoryStore } from '../src/store/memory.js';
import type { RvnIntent } from '../src/policy/types.js';

const repo = process.cwd();
const tsx = join(repo, 'node_modules', '.bin', 'tsx');
const API_PORT = 3141;
const STUB_PORT = 3142;
const AUTH_PORT = 3143;
const API = `http://127.0.0.1:${API_PORT}`;
const SECRET = 'test-dead-letter-secret';

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) {
    failures++;
    if (detail !== undefined) console.log('      ', detail);
  }
}

const intent: RvnIntent = {
  id: 'intent-dead-1',
  agentId: 'agent-1',
  kind: 'issue_asset',
  assetName: 'DEADCOIN',
  qtyBaseUnits: '1000',
  destination: 'mtest1wallet00000000000000000000',
  requestedAtMs: Date.now(),
};

async function unitChecks(): Promise<void> {
  // HTTP failure: failure record carries payload, attempts, status error.
  let calls = 0;
  const down = new WebhookDispatcher(
    { url: 'http://127.0.0.1:9/hook', secret: SECRET },
    async () => { calls++; return { ok: false, status: 503 }; },
    { sleep: async () => {} },
  );
  const detailed = await down.deliverDetailed('intent.decided', intent, {
    decision: { kind: 'ALLOW', reasonCodes: ['WITHIN_POLICY'] } as never,
  });
  check('deliverDetailed reports the failed endpoint', detailed.failed.length === 1 && detailed.delivered.length === 0);
  check('failure record carries attempts + HTTP error',
    detailed.failures[0]?.attempts === 2 && calls === 2 &&
      detailed.failures[0]?.error === 'endpoint answered HTTP 503', detailed.failures);
  check('failure record carries the exact payload',
    detailed.failures[0]?.payload.event === 'intent.decided' &&
      detailed.failures[0]?.payload.intentId === intent.id &&
      detailed.failures[0]?.payload.decision?.kind === 'ALLOW');

  // Throwing sender: retried like an HTTP failure, error message recorded.
  let throwCalls = 0;
  const throwing = new WebhookDispatcher(
    { url: 'http://127.0.0.1:9/hook' },
    async () => { throwCalls++; throw new Error('connect ECONNREFUSED'); },
    { sleep: async () => {} },
  );
  const thrown = await throwing.deliverDetailed('intent.executed', intent, { txid: 'tx-1' });
  check('throwing sender is retried and recorded',
    throwCalls === 2 && thrown.failures[0]?.attempts === 2 &&
      thrown.failures[0]?.error === 'connect ECONNREFUSED', thrown.failures);

  // newDeadLetter shape.
  const letter = newDeadLetter(detailed.failures[0], 123456);
  check('newDeadLetter is pending with zero replays',
    !!letter.id && letter.event === 'intent.decided' && letter.attempts === 2 &&
      letter.replayCount === 0 && letter.resolvedAtMs === undefined &&
      letter.createdAtMs === 123456 && letter.updatedAtMs === 123456, letter);

  // Replay to a configured endpoint: stored payload, replay header, signed
  // with the current secret.
  const seen: Array<{ url: string; body: string; headers: Record<string, string> }> = [];
  const up = new WebhookDispatcher(
    { url: 'http://127.0.0.1:9/hook', secret: SECRET },
    async (url, body, headers) => { seen.push({ url, body, headers }); return { ok: true, status: 200 }; },
    { sleep: async () => {} },
  );
  const replayed = await up.replay('http://127.0.0.1:9/hook', letter.payload);
  const expectedSig = `sha256=${createHmac('sha256', SECRET).update(seen[0]?.body ?? '').digest('hex')}`;
  check('replay lands in one attempt', replayed.ok && replayed.attempts === 1, replayed);
  check('replay sends the stored payload unchanged',
    JSON.parse(seen[0]?.body ?? '{}').atMs === letter.payload.atMs &&
      JSON.parse(seen[0]?.body ?? '{}').intentId === intent.id);
  check('replay carries the replay header and a valid signature',
    seen[0]?.headers['x-rvn-replay'] === '1' && seen[0]?.headers['x-rvn-signature'] === expectedSig,
    seen[0]?.headers);

  // Replay to an endpoint no longer configured: still sent, unsigned.
  const bare = new WebhookDispatcher([], async (url, body, headers) => {
    seen.push({ url, body, headers });
    return { ok: true, status: 200 };
  }, { sleep: async () => {} });
  const bareReplay = await bare.replay('http://127.0.0.1:9/gone', letter.payload);
  check('replay to an unconfigured endpoint still sends, unsigned',
    bareReplay.ok && seen[1]?.url === 'http://127.0.0.1:9/gone' &&
      seen[1]?.headers['x-rvn-signature'] === undefined, seen[1]);

  // Replay failure reports, never throws.
  const stillDown = new WebhookDispatcher(
    { url: 'http://127.0.0.1:9/hook' },
    async () => { throw new Error('still down'); },
    { sleep: async () => {} },
  );
  const failedReplay = await stillDown.replay('http://127.0.0.1:9/hook', letter.payload);
  check('failed replay reports ok:false with the error',
    !failedReplay.ok && failedReplay.attempts === 2 && failedReplay.error === 'still down', failedReplay);

  // Memory store seam.
  const store = new MemoryStore();
  const payload = buildWebhookPayload('intent.executed', intent, { txid: 'tx-9' }, 1000);
  const a = newDeadLetter({ endpoint: 'http://x/hook', payload, attempts: 2, error: 'HTTP 500' }, 1000);
  const b = newDeadLetter({ endpoint: 'http://x/hook', payload, attempts: 2, error: 'HTTP 500' }, 2000);
  await store.deadLetters.add(a);
  await store.deadLetters.add(b);
  check('store counts pending letters', (await store.deadLetters.countPending()) === 2);
  const listed = await store.deadLetters.list();
  check('list is newest first', listed[0]?.id === b.id && listed[1]?.id === a.id);
  const pending = await store.deadLetters.pending();
  check('pending is oldest first (replay-all order)', pending[0]?.id === a.id && pending[1]?.id === b.id);
  const afterFail = await store.deadLetters.markReplay(a.id, { atMs: 3000, attempts: 2, ok: false, error: 'HTTP 502' });
  check('failed markReplay accumulates attempts and updates lastError',
    afterFail?.attempts === 4 && afterFail?.replayCount === 1 &&
      afterFail?.lastError === 'HTTP 502' && afterFail?.resolvedAtMs === undefined, afterFail);
  const afterOk = await store.deadLetters.markReplay(a.id, { atMs: 4000, attempts: 1, ok: true });
  check('successful markReplay resolves the letter',
    afterOk?.resolvedAtMs === 4000 && afterOk?.attempts === 5 && afterOk?.replayCount === 2, afterOk);
  check('resolved letters leave the pending list',
    (await store.deadLetters.countPending()) === 1 &&
      (await store.deadLetters.list()).length === 1 &&
      (await store.deadLetters.list({ includeResolved: true })).length === 2);
  check('markReplay of an unknown id is undefined',
    (await store.deadLetters.markReplay('nope', { atMs: 1, attempts: 1, ok: true })) === undefined);
  check('get of an unknown id is undefined', (await store.deadLetters.get('nope')) === undefined);
}

// ---- stub receiver + API harness ----
interface StubCall { headers: Record<string, string | string[] | undefined>; raw: string; body: any }
const stubCalls: StubCall[] = [];
let stubFail = true;
let stub: Server;

async function startStub(): Promise<void> {
  stub = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: string) => (raw += c));
    req.on('end', () => {
      let body: unknown = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
      stubCalls.push({ headers: req.headers, raw, body });
      res.writeHead(stubFail ? 500 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(stubFail ? { error: 'receiver down' } : { ok: true }));
    });
  });
  await new Promise<void>((resolve) => stub.listen(STUB_PORT, '127.0.0.1', resolve));
}

async function startApi(port: number, extraEnv: Record<string, string> = {}): Promise<ChildProcess> {
  const child = spawn(tsx, [join(repo, 'src', 'server.ts')], {
    cwd: repo,
    env: {
      ...process.env,
      PORT: String(port),
      MOCK_RVN: 'true',
      RVN_WEBHOOK_URL: `http://127.0.0.1:${STUB_PORT}/hook`,
      RVN_WEBHOOK_SECRET: SECRET,
      RVN_WEBHOOK_RETRY_DELAY_MS: '0',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', () => {});
  child.stderr?.on('data', () => {});
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/v1/health`);
      if (r.ok) return child;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('API did not come up in time');
}

async function req(base: string, method: string, path: string, body?: unknown, key?: string) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let json: any = null;
  try { json = await res.json(); } catch { json = null; }
  return { status: res.status, json };
}

function signatureValid(call: StubCall): boolean {
  const expected = `sha256=${createHmac('sha256', SECRET).update(call.raw).digest('hex')}`;
  return call.headers['x-rvn-signature'] === expected;
}

async function main(): Promise<void> {
  await unitChecks();
  await startStub();
  const api = await startApi(API_PORT);
  try {
    const health0 = (await req(API, 'GET', '/v1/health')).json;
    check('health reports zero pending dead letters', health0.webhooks?.deadLetters === 0, health0.webhooks);

    const address = (await req(API, 'GET', '/v1/wallet/address/agent-1')).json.address as string;
    const policy = (await req(API, 'GET', '/v1/policies/agent-1')).json;
    const put = await req(API, 'PUT', '/v1/policies/agent-1',
      { ...policy, agentId: 'agent-1', allowedDestinations: [address] });
    check('policy allowlists the agent wallet', put.status === 200);

    // Receiver down: ALLOW issue still succeeds, both events dead-letter.
    const issue = await req(API, 'POST', '/v1/assets/issue',
      { agentId: 'agent-1', name: 'DEADCOIN', qty: '1000', toAddress: address });
    check('issue ALLOWs while the receiver is down', issue.status === 200 && issue.json.decision?.kind === 'ALLOW', issue.json);

    const list = await req(API, 'GET', '/v1/webhooks/dead-letters');
    const letters = list.json.deadLetters as any[];
    check('two dead letters persisted (decided + executed)',
      list.status === 200 && letters.length === 2 && list.json.pending === 2, list.json);
    check('letters carry endpoint, attempts, error, payload',
      letters.every((l) => l.endpoint === `http://127.0.0.1:${STUB_PORT}/hook` &&
        l.attempts === 2 && l.lastError === 'endpoint answered HTTP 500' &&
        l.payload.intentId === issue.json.intent.id && l.replayCount === 0 &&
        l.resolvedAtMs === undefined), letters);
    check('letter events are decided and executed',
      new Set(letters.map((l) => l.event)).size === 2 &&
        letters.some((l) => l.event === 'intent.decided') &&
        letters.some((l) => l.event === 'intent.executed' && l.payload.txid === issue.json.txid));
    const health1 = (await req(API, 'GET', '/v1/health')).json;
    check('health reports two pending dead letters', health1.webhooks?.deadLetters === 2, health1.webhooks);

    const audit1 = (await req(API, 'GET', '/v1/audit?limit=50')).json;
    check('audit failure entries name their dead letter',
      audit1.chainValid === true && letters.every((l) =>
        audit1.entries.some((e: any) => e.kind === 'WEBHOOK_DELIVERY_FAILED' && e.detail?.deadLetterId === l.id)));

    // Replay while still down: 502, attempts accumulate, still pending.
    const decided = letters.find((l) => l.event === 'intent.decided');
    const downReplay = await req(API, 'POST', `/v1/webhooks/dead-letters/${decided.id}/replay`, {});
    check('replay against a down receiver 502s',
      downReplay.status === 502 && downReplay.json.delivered === false, downReplay.json);
    check('failed replay accumulates attempts and replayCount',
      downReplay.json.deadLetter?.attempts === 4 && downReplay.json.deadLetter?.replayCount === 1 &&
        downReplay.json.deadLetter?.resolvedAtMs === undefined, downReplay.json.deadLetter);

    // Receiver recovers: single replay lands the stored payload unchanged.
    stubFail = false;
    const mark = stubCalls.length;
    const replay = await req(API, 'POST', `/v1/webhooks/dead-letters/${decided.id}/replay`, {});
    check('replay lands once the receiver recovers',
      replay.status === 200 && replay.json.delivered === true && replay.json.attempts === 1, replay.json);
    check('landed replay resolves the letter',
      replay.json.deadLetter?.resolvedAtMs !== undefined && replay.json.deadLetter?.replayCount === 2);
    const replayCall = stubCalls[mark];
    check('receiver got the stored payload with the replay header',
      replayCall?.body?.atMs === decided.payload.atMs &&
        replayCall?.headers['x-rvn-replay'] === '1' && signatureValid(replayCall), replayCall?.headers);

    const again = await req(API, 'POST', `/v1/webhooks/dead-letters/${decided.id}/replay`, {});
    check('replaying a resolved letter 409s', again.status === 409, again.json);
    const unknown = await req(API, 'POST', '/v1/webhooks/dead-letters/no-such-id/replay', {});
    check('replaying an unknown letter 404s', unknown.status === 404, unknown.json);

    // Batch replay drains the rest.
    const batch = await req(API, 'POST', '/v1/webhooks/dead-letters/replay', {});
    check('batch replay delivers the remaining letter',
      batch.status === 200 && batch.json.attempted === 1 && batch.json.delivered === 1 &&
        batch.json.failed === 0 && batch.json.pending === 0 && batch.json.moreMayRemain === false, batch.json);
    const emptyBatch = await req(API, 'POST', '/v1/webhooks/dead-letters/replay', {});
    check('batch replay with nothing pending is a no-op 200',
      emptyBatch.status === 200 && emptyBatch.json.attempted === 0, emptyBatch.json);

    const pendingList = await req(API, 'GET', '/v1/webhooks/dead-letters');
    check('pending list is empty after recovery',
      pendingList.json.deadLetters.length === 0 && pendingList.json.pending === 0, pendingList.json);
    const allList = await req(API, 'GET', '/v1/webhooks/dead-letters?includeResolved=true');
    check('includeResolved shows both recovered letters',
      allList.json.deadLetters.length === 2 &&
        allList.json.deadLetters.every((l: any) => l.resolvedAtMs !== undefined), allList.json);

    const audit2 = (await req(API, 'GET', '/v1/audit?limit=50')).json;
    check('replays are audited as deliveries with replay:true',
      audit2.chainValid === true &&
        audit2.entries.filter((e: any) => e.kind === 'WEBHOOK_DELIVERY' && e.detail?.replay === true).length === 2 &&
        audit2.entries.some((e: any) => e.kind === 'WEBHOOK_DELIVERY_FAILED' && e.detail?.replay === true));

    // Auth leg: per-agent visibility + replay binding + read scope.
    stubFail = true;
    const operatorKey = 'operator-dead-letter-key-0123456789';
    const authApi = await startApi(AUTH_PORT, { RVN_OPERATOR_API_KEY: operatorKey });
    const AUTH = `http://127.0.0.1:${AUTH_PORT}`;
    try {
      const key1 = (await req(AUTH, 'POST', '/v1/admin/api-keys', { agentId: 'agent-1' }, operatorKey)).json.key as string;
      const key2 = (await req(AUTH, 'POST', '/v1/admin/api-keys', { agentId: 'agent-2' }, operatorKey)).json.key as string;
      const readKey = (await req(AUTH, 'POST', '/v1/admin/api-keys',
        { agentId: 'agent-1', scopes: ['read'] }, operatorKey)).json.key as string;
      check('auth leg keys issued', !!key1 && !!key2 && !!readKey);

      // Over-cap issue DENYs and emits intent.decided -> one dead letter.
      const denied = await req(AUTH, 'POST', '/v1/assets/issue',
        { agentId: 'agent-1', name: 'DEADCOIN2', qty: '500000', toAddress: address }, operatorKey);
      check('auth leg deny emits a dead letter', denied.status === 403, denied.json);

      const mine = await req(AUTH, 'GET', '/v1/webhooks/dead-letters', undefined, key1);
      check('owning agent sees its letter', mine.json.deadLetters.length === 1, mine.json);
      const theirs = await req(AUTH, 'GET', '/v1/webhooks/dead-letters', undefined, key2);
      check('another agent sees no letters', theirs.json.deadLetters.length === 0, theirs.json);
      const letterId = mine.json.deadLetters[0]?.id as string;
      const foreignReplay = await req(AUTH, 'POST', `/v1/webhooks/dead-letters/${letterId}/replay`, {}, key2);
      check('another agent cannot replay the letter (403)', foreignReplay.status === 403, foreignReplay.json);
      const readReplay = await req(AUTH, 'POST', `/v1/webhooks/dead-letters/${letterId}/replay`, {}, readKey);
      check('read-only key cannot replay (403 scope)', readReplay.status === 403, readReplay.json);
      const keyless = await req(AUTH, 'GET', '/v1/webhooks/dead-letters');
      check('keyless list 401s with auth on', keyless.status === 401, keyless.json);

      stubFail = false;
      const ownReplay = await req(AUTH, 'POST', `/v1/webhooks/dead-letters/${letterId}/replay`, {}, key1);
      check('owning agent replays its letter', ownReplay.status === 200 && ownReplay.json.delivered === true, ownReplay.json);
    } finally {
      authApi.kill();
    }
  } finally {
    api.kill();
    await new Promise<void>((resolve) => stub.close(() => resolve()));
  }

  if (failures) {
    console.error(`${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('all dead-letter checks passed');
}

main().catch((e) => {
  console.error('FAIL: unexpected error', e);
  process.exit(1);
});
