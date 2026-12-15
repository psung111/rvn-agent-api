/**
 * auto-replay-test: checks for scheduled dead-letter auto-replay
 * (v0.61.0).
 *
 *  pnpm test:auto-replay
 *
 * Unit: env config parsing (opt-in interval — unset/0/invalid disables;
 * lenient fallbacks for cooldown/max-age/batch), eligibility boundaries
 * (cooldown, max age, resolved), and the sweep itself (oldest-first,
 * ineligible letters never consume the batch limit, one probe per down
 * endpoint per sweep, a throwing replay counts as a failure and never
 * aborts the sweep). Integration: boots the real API with auto-replay
 * on against a stub receiver that starts down — an ALLOW issue
 * dead-letters decided+executed, the sweep probes only the oldest
 * letter while the receiver is down, then the receiver recovers and
 * the sweep resolves both letters with no manual replay, audited with
 * autoReplay:true; a second API without the interval reports the sweep
 * disabled on /v1/health. Nothing touches the network beyond localhost.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import {
  autoReplayEligibility,
  checkDeadLetterAutoReplay,
  deadLetterAutoReplayConfigFromEnv,
  type DeadLetterAutoReplayConfig,
} from '../src/webhooks/auto-replay.js';
import { buildWebhookPayload } from '../src/webhooks/dispatcher.js';
import { newDeadLetter, type WebhookDeadLetter } from '../src/webhooks/dead-letter.js';
import type { RvnIntent } from '../src/policy/types.js';

const repo = process.cwd();
const tsx = join(repo, 'node_modules', '.bin', 'tsx');
const API_PORT = 3165;
const STUB_PORT = 3166;
const DISABLED_PORT = 3167;
const API = `http://127.0.0.1:${API_PORT}`;

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) {
    failures++;
    if (detail !== undefined) console.log('      ', detail);
  }
}

const intent: RvnIntent = {
  id: 'intent-auto-1',
  agentId: 'agent-1',
  kind: 'issue_asset',
  assetName: 'AUTOCOIN',
  qtyBaseUnits: '1000',
  destination: 'mtest1wallet00000000000000000000',
  requestedAtMs: 0,
};

function letterAt(createdAtMs: number, endpoint = 'http://127.0.0.1:9/hook'): WebhookDeadLetter {
  const payload = buildWebhookPayload('intent.decided', intent, {}, createdAtMs);
  return newDeadLetter({ endpoint, payload, attempts: 2, error: 'HTTP 500' }, createdAtMs);
}

const CONFIG: DeadLetterAutoReplayConfig = {
  enabled: true,
  intervalMs: 60_000,
  cooldownMs: 300_000,
  maxAgeMs: 604_800_000,
  batchLimit: 50,
};

async function unitChecks(): Promise<void> {
  // Config: opt-in interval, strict; other knobs lenient with defaults.
  const unset = deadLetterAutoReplayConfigFromEnv({});
  check('unset interval disables auto-replay', !unset.enabled && unset.intervalMs === 0, unset);
  check('defaults fill cooldown/max-age/batch',
    unset.cooldownMs === 300_000 && unset.maxAgeMs === 604_800_000 && unset.batchLimit === 50, unset);
  for (const bad of ['0', '-5', '999', '3600001', 'abc', '1.5', '']) {
    const cfg = deadLetterAutoReplayConfigFromEnv({ RVN_WEBHOOK_AUTO_REPLAY_INTERVAL_MS: bad });
    check(`interval '${bad}' disables auto-replay`, !cfg.enabled && cfg.intervalMs === 0, cfg);
  }
  const on = deadLetterAutoReplayConfigFromEnv({
    RVN_WEBHOOK_AUTO_REPLAY_INTERVAL_MS: '60000',
    RVN_WEBHOOK_AUTO_REPLAY_COOLDOWN_MS: '0',
    RVN_WEBHOOK_AUTO_REPLAY_MAX_AGE_MS: '86400000',
    RVN_WEBHOOK_AUTO_REPLAY_BATCH_LIMIT: '200',
  });
  check('valid env enables with the configured knobs',
    on.enabled && on.intervalMs === 60_000 && on.cooldownMs === 0 &&
      on.maxAgeMs === 86_400_000 && on.batchLimit === 200, on);
  const sloppy = deadLetterAutoReplayConfigFromEnv({
    RVN_WEBHOOK_AUTO_REPLAY_INTERVAL_MS: '1000',
    RVN_WEBHOOK_AUTO_REPLAY_COOLDOWN_MS: 'soon',
    RVN_WEBHOOK_AUTO_REPLAY_MAX_AGE_MS: '10',
    RVN_WEBHOOK_AUTO_REPLAY_BATCH_LIMIT: '9999',
  });
  check('malformed knobs fall back to defaults, sweep stays enabled',
    sloppy.enabled && sloppy.cooldownMs === 300_000 &&
      sloppy.maxAgeMs === 604_800_000 && sloppy.batchLimit === 50, sloppy);

  // Eligibility boundaries (inclusive on both guards).
  const now = 10_000_000;
  const fresh = letterAt(now - 1000);
  check('fresh letter is in cooldown', autoReplayEligibility(fresh, CONFIG, now) === 'cooldown');
  const cooled = letterAt(now - CONFIG.cooldownMs);
  check('letter exactly past cooldown is eligible',
    autoReplayEligibility(cooled, CONFIG, now) === 'eligible');
  const replayedRecently: WebhookDeadLetter = {
    ...letterAt(now - 10 * CONFIG.cooldownMs),
    replayCount: 1,
    lastReplayAtMs: now - 1000,
  };
  check('cooldown runs from the last replay, not creation',
    autoReplayEligibility(replayedRecently, CONFIG, now) === 'cooldown');
  const atMaxAge = letterAt(now - CONFIG.maxAgeMs);
  check('letter exactly at max age is eligible',
    autoReplayEligibility(atMaxAge, CONFIG, now) === 'eligible');
  const tooOld = letterAt(now - CONFIG.maxAgeMs - 1);
  check('letter past max age is too_old', autoReplayEligibility(tooOld, CONFIG, now) === 'too_old');
  const resolved: WebhookDeadLetter = { ...cooled, resolvedAtMs: now - 1 };
  check('resolved letter is never eligible',
    autoReplayEligibility(resolved, CONFIG, now) === 'resolved');

  // Sweep: oldest first, guards skip without consuming the batch.
  const order: string[] = [];
  const a = letterAt(now - 900_000);
  const b = letterAt(now - 800_000);
  const c = letterAt(now - 700_000);
  const cooling = letterAt(now - 1000);
  const ancient = letterAt(now - CONFIG.maxAgeMs - 1000);
  const sweep = await checkDeadLetterAutoReplay(
    { ...CONFIG, batchLimit: 2 },
    {
      pending: [c, cooling, b, ancient, a], // deliberately unordered
      replay: async (l) => { order.push(l.id); return { ok: true }; },
    },
    now,
  );
  check('sweep replays oldest first up to the batch limit',
    order.length === 2 && order[0] === a.id && order[1] === b.id, order);
  check('sweep counts checked/attempted/delivered/skips',
    sweep.checked === 5 && sweep.attempted === 2 && sweep.delivered === 2 &&
      sweep.failed === 0 && sweep.skippedCooldown === 1 && sweep.skippedTooOld === 1 &&
      sweep.skippedBatchLimit === 1 && sweep.skippedEndpointDown === 0, sweep);

  // One probe per down endpoint: a failure skips the rest of that
  // endpoint's letters this sweep, other endpoints still replay.
  const d1 = letterAt(now - 900_000, 'http://down/hook');
  const d2 = letterAt(now - 800_000, 'http://down/hook');
  const e1 = letterAt(now - 700_000, 'http://up/hook');
  const probed: string[] = [];
  const probe = await checkDeadLetterAutoReplay(CONFIG, {
    pending: [d1, d2, e1],
    replay: async (l) => { probed.push(l.id); return { ok: l.endpoint.includes('up') }; },
  }, now);
  check('down endpoint is probed once per sweep',
    probed.length === 2 && probed[0] === d1.id && probed[1] === e1.id, probed);
  check('probe sweep counts delivered/failed/endpoint-down skip',
    probe.attempted === 2 && probe.delivered === 1 && probe.failed === 1 &&
      probe.skippedEndpointDown === 1, probe);

  // A throwing replay counts as a failure, logs, and never aborts.
  const logs: string[] = [];
  const f1 = letterAt(now - 900_000, 'http://boom/hook');
  const f2 = letterAt(now - 800_000, 'http://up/hook');
  const thrown = await checkDeadLetterAutoReplay(CONFIG, {
    pending: [f1, f2],
    replay: async (l) => {
      if (l.id === f1.id) throw new Error('store exploded');
      return { ok: true };
    },
    log: (m) => logs.push(m),
  }, now);
  check('throwing replay is a counted failure, sweep continues',
    thrown.attempted === 2 && thrown.failed === 1 && thrown.delivered === 1 &&
      logs.length === 1 && logs[0].includes(f1.id), { thrown, logs });

  const empty = await checkDeadLetterAutoReplay(CONFIG, {
    pending: [],
    replay: async () => ({ ok: true }),
  }, now);
  check('empty sweep is all zeros',
    empty.checked === 0 && empty.attempted === 0 && empty.delivered === 0, empty);
}

// ---- stub receiver + API harness ----
interface StubCall { headers: Record<string, string | string[] | undefined>; body: any }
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
      stubCalls.push({ headers: req.headers, body });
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
      RVN_WEBHOOK_RETRY_DELAY_MS: '0',
      // Never inherit an operator's auto-replay config into the test.
      RVN_WEBHOOK_AUTO_REPLAY_INTERVAL_MS: '',
      RVN_WEBHOOK_AUTO_REPLAY_COOLDOWN_MS: '',
      RVN_WEBHOOK_AUTO_REPLAY_MAX_AGE_MS: '',
      RVN_WEBHOOK_AUTO_REPLAY_BATCH_LIMIT: '',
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

async function req(base: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let json: any = null;
  try { json = await res.json(); } catch { json = null; }
  return { status: res.status, json };
}

async function waitFor(name: string, probe: () => Promise<boolean>, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probe()) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  check(name, false, 'timed out');
  return false;
}

async function main(): Promise<void> {
  await unitChecks();
  await startStub();
  const api = await startApi(API_PORT, {
    RVN_WEBHOOK_AUTO_REPLAY_INTERVAL_MS: '1000',
    RVN_WEBHOOK_AUTO_REPLAY_COOLDOWN_MS: '0',
  });
  try {
    const health = (await req(API, 'GET', '/v1/health')).json;
    check('health reports auto-replay enabled with its config',
      health.webhooks?.autoReplay?.enabled === true &&
        health.webhooks.autoReplay.intervalMs === 1000 &&
        health.webhooks.autoReplay.cooldownMs === 0 &&
        health.webhooks.autoReplay.maxAgeMs === 604_800_000 &&
        health.webhooks.autoReplay.batchLimit === 50, health.webhooks);

    const address = (await req(API, 'GET', '/v1/wallet/address/agent-1')).json.address as string;
    const policy = (await req(API, 'GET', '/v1/policies/agent-1')).json;
    await req(API, 'PUT', '/v1/policies/agent-1',
      { ...policy, agentId: 'agent-1', allowedDestinations: [address] });

    // Receiver down: ALLOW issue dead-letters decided + executed.
    const issue = await req(API, 'POST', '/v1/assets/issue',
      { agentId: 'agent-1', name: 'AUTOCOIN', qty: '1000', toAddress: address });
    check('issue ALLOWs while the receiver is down',
      issue.status === 200 && issue.json.decision?.kind === 'ALLOW', issue.json);
    const listed = await req(API, 'GET', '/v1/webhooks/dead-letters');
    check('two dead letters persisted', listed.json.pending === 2, listed.json);
    const originalAtMs = new Map(
      (listed.json.deadLetters as any[]).map((l) => [l.event, l.payload.atMs]));

    // While down, sweeps probe only the oldest letter (one per endpoint
    // per sweep): its replayCount climbs, the other's stays 0.
    const probed = await waitFor('sweep probes while the receiver is down', async () => {
      const l = (await req(API, 'GET', '/v1/webhooks/dead-letters?includeResolved=true')).json;
      const letters = l.deadLetters as any[];
      return letters.some((x) => x.replayCount >= 1);
    });
    if (probed) {
      const l = (await req(API, 'GET', '/v1/webhooks/dead-letters?includeResolved=true')).json;
      const letters = l.deadLetters as any[];
      const oldest = [...letters].sort((x, y) => x.createdAtMs - y.createdAtMs)[0];
      const newest = [...letters].sort((x, y) => x.createdAtMs - y.createdAtMs)[1];
      check('only the oldest letter is probed while the endpoint is down',
        oldest.replayCount >= 1 && newest.replayCount === 0 &&
          letters.every((x) => x.resolvedAtMs === undefined), letters);
    }

    // Receiver recovers: the sweep resolves both with no manual replay.
    stubFail = false;
    const healed = await waitFor('sweep resolves both letters after recovery', async () => {
      const l = (await req(API, 'GET', '/v1/webhooks/dead-letters?includeResolved=true')).json;
      return l.pending === 0 &&
        (l.deadLetters as any[]).every((x) => x.resolvedAtMs !== undefined);
    });
    if (healed) {
      const l = (await req(API, 'GET', '/v1/webhooks/dead-letters?includeResolved=true')).json;
      check('both letters resolved by auto-replay alone',
        (l.deadLetters as any[]).length === 2 &&
          (l.deadLetters as any[]).every((x) => x.replayCount >= 1), l.deadLetters);
      const replayCalls = stubCalls.filter((c) => c.headers['x-rvn-replay'] === '1' && !stubFail);
      check('receiver got the stored payloads unchanged via replay',
        ['intent.decided', 'intent.executed'].every((event) =>
          replayCalls.some((c) => c.body?.event === event &&
            c.body?.atMs === originalAtMs.get(event))), replayCalls.map((c) => c.body));
      const audit = (await req(API, 'GET', '/v1/audit?limit=100')).json;
      check('auto-replays are audited like manual replays, marked autoReplay',
        audit.chainValid === true &&
          audit.entries.filter((e: any) =>
            e.kind === 'WEBHOOK_DELIVERY' && e.detail?.replay === true &&
            e.detail?.autoReplay === true).length === 2 &&
          audit.entries.some((e: any) =>
            e.kind === 'WEBHOOK_DELIVERY_FAILED' && e.detail?.autoReplay === true), audit.entries);
      const healthAfter = (await req(API, 'GET', '/v1/health')).json;
      check('health pending count drains to zero',
        healthAfter.webhooks?.deadLetters === 0, healthAfter.webhooks);
    }
  } finally {
    api.kill();
  }

  // Disabled by default: no interval, no sweep, health says so.
  const disabledApi = await startApi(DISABLED_PORT);
  try {
    const health = (await req(`http://127.0.0.1:${DISABLED_PORT}`, 'GET', '/v1/health')).json;
    check('health reports auto-replay disabled without the interval',
      health.webhooks?.autoReplay?.enabled === false &&
        health.webhooks.autoReplay.intervalMs === 0, health.webhooks);
  } finally {
    disabledApi.kill();
  }

  stub.close();
  console.log(failures === 0 ? '\nALL GREEN' : `\n${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
