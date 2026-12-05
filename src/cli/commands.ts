/**
 * Operator CLI commands (v0.51.0) — the hold workflow: list pending holds,
 * approve one, deny one. Audit verification and policy read/set are the
 * next slice; this module grows by one command function each.
 *
 * Everything here is pure over a `CliTransport`: `runCli` takes the
 * transport and the raw argv and returns `{ exitCode, stdout, stderr }`,
 * so the units run against a fake transport and the entrypoint
 * (`src/cli.ts`) only builds the real client and prints. Exit codes:
 * 0 = the command did what it said, 1 = the API answered with an error
 * or could not be reached, 2 = usage error.
 */
import { formatAgeMs } from '../approvals/hold-aging.js';

export interface CliTransport {
  get(path: string): Promise<{ status: number; body: unknown }>;
  post(path: string, body: unknown): Promise<{ status: number; body: unknown }>;
}

export interface CliEnv {
  RVN_API_URL?: string;
  RVN_API_KEY?: string;
}

export interface CliResult {
  exitCode: number;
  /** Text for stdout (empty when nothing to print). */
  stdout: string;
  /** Text for stderr (empty when nothing to print). */
  stderr: string;
}

export const DEFAULT_API_URL = 'http://127.0.0.1:3001';
export const DEFAULT_APPROVER = 'operator';

export const USAGE = `rvn-agent-api operator CLI — one-liners over the REST API.

Usage:
  pnpm cli [--api <url>] [--key <key>] [--json] <command> [args]

Global flags:
  --api <url>    API base URL (default: $RVN_API_URL or ${DEFAULT_API_URL})
  --key <key>    API key (default: $RVN_API_KEY; sent as Bearer, never printed)
  --json         print the raw API response as JSON instead of the human table

Commands:
  pending [--agent <agentId>]            list intents awaiting approval
  approve <intent-id> [--approver <n>]   approve a held intent (default approver: ${DEFAULT_APPROVER})
  deny <intent-id> [--approver <n>]      deny a held intent (any single approver ends the hold)
  help                                   show this help

Examples:
  pnpm cli pending
  pnpm cli approve 9f2c1e5a-... --approver paul
  RVN_API_KEY=rvn_... pnpm cli pending --json`;

interface ParsedArgs {
  command?: string;
  positionals: string[];
  apiUrl: string;
  apiKey?: string;
  json: boolean;
  approver: string;
  agentId?: string;
  error?: string;
}

const VALUE_FLAGS = new Set(['--api', '--key', '--approver', '--agent']);

/** Parse argv (flags may appear before or after the command). */
export function parseArgs(argv: string[], env: CliEnv): ParsedArgs {
  const parsed: ParsedArgs = {
    positionals: [],
    apiUrl: env.RVN_API_URL ?? DEFAULT_API_URL,
    apiKey: env.RVN_API_KEY,
    json: false,
    approver: DEFAULT_APPROVER,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--json') {
      parsed.json = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      parsed.command = 'help';
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq >= 0 ? arg.slice(0, eq) : arg;
      if (!VALUE_FLAGS.has(name)) {
        parsed.error = `unknown flag ${name}`;
        return parsed;
      }
      const value = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
      if (value === undefined || value === '') {
        parsed.error = `${name} needs a value`;
        return parsed;
      }
      if (name === '--api') parsed.apiUrl = value;
      else if (name === '--key') parsed.apiKey = value;
      else if (name === '--approver') parsed.approver = value;
      else if (name === '--agent') parsed.agentId = value;
      continue;
    }
    if (arg.startsWith('-')) {
      parsed.error = `unknown flag ${arg}`;
      return parsed;
    }
    if (parsed.command === undefined) parsed.command = arg;
    else parsed.positionals.push(arg);
  }
  return parsed;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function bodyError(body: unknown): string | undefined {
  if (isRecord(body) && typeof body.error === 'string') return body.error;
  return undefined;
}

function apiError(status: number, body: unknown): string {
  if (status === 401) return 'error: authentication failed (401) — check --key / RVN_API_KEY';
  const detail = bodyError(body);
  return detail ? `error: ${detail}` : `error: the API answered ${status}`;
}

/** Quorum progress as the server reports it, e.g. "1/2 of 3" or "1/2". */
function quorumSuffix(body: Record<string, unknown>): string {
  const received = body.approvalsReceived;
  const required = body.approvalsRequired;
  if (typeof received !== 'number' || typeof required !== 'number') return '';
  const total = typeof body.approversTotal === 'number' ? ` of ${body.approversTotal}` : '';
  return ` ${received}/${required}${total}`;
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

interface PendingHold {
  intent: {
    id: string;
    agentId: string;
    kind: string;
    assetName: string;
    qtyBaseUnits: string;
    destination: string;
  };
  decision: {
    reasonCodes: string[];
    expiresAtMs: number;
    quorumRequired?: number;
    approvals?: string[];
    quorumApprovers?: string[];
  };
}

function formatHold(hold: PendingHold, nowMs: number): string {
  const { intent, decision } = hold;
  const remaining = decision.expiresAtMs - nowMs;
  const expiry = remaining <= 0 ? 'expired' : `expires in ${formatAgeMs(remaining)}`;
  let quorum = '';
  if (typeof decision.quorumRequired === 'number') {
    const received = decision.approvals?.length ?? 0;
    const total = decision.quorumApprovers ? ` of ${decision.quorumApprovers.length}` : '';
    quorum = `  quorum ${received}/${decision.quorumRequired}${total}`;
  }
  return (
    `${intent.id}  ${intent.agentId}  ${intent.kind}  ${intent.assetName}  ${intent.qtyBaseUnits}` +
    `  ->  ${truncate(intent.destination, 24)}  [${decision.reasonCodes.join(', ')}]  ${expiry}${quorum}`
  );
}

function formatPending(holds: PendingHold[], nowMs: number): string {
  if (holds.length === 0) return 'No pending holds.';
  const lines = holds.map((h) => formatHold(h, nowMs));
  return `${holds.length} pending hold(s):\n${lines.join('\n')}`;
}

async function runPending(client: CliTransport, parsed: ParsedArgs): Promise<CliResult> {
  let res: { status: number; body: unknown };
  try {
    res = await client.get('/v1/intents/pending');
  } catch (err) {
    return { exitCode: 1, stdout: '', stderr: `error: ${err instanceof Error ? err.message : String(err)}\n` };
  }
  if (res.status === 200 && isRecord(res.body) && Array.isArray(res.body.pending)) {
    let holds = res.body.pending as PendingHold[];
    // The route has no agent filter; --agent filters the list locally.
    if (parsed.agentId !== undefined) {
      holds = holds.filter((h) => h.intent.agentId === parsed.agentId);
    }
    if (parsed.json) return { exitCode: 0, stdout: `${JSON.stringify({ pending: holds }, null, 2)}\n`, stderr: '' };
    return { exitCode: 0, stdout: `${formatPending(holds, Date.now())}\n`, stderr: '' };
  }
  return { exitCode: 1, stdout: '', stderr: `${apiError(res.status, res.body)}\n` };
}

async function runResolve(
  client: CliTransport,
  parsed: ParsedArgs,
  action: 'approve' | 'deny',
): Promise<CliResult> {
  const id = parsed.positionals[0];
  if (id === undefined) {
    return { exitCode: 2, stdout: '', stderr: `error: ${action} needs an intent id\n${USAGE}\n` };
  }
  if (parsed.positionals.length > 1) {
    return { exitCode: 2, stdout: '', stderr: `error: ${action} takes exactly one intent id\n${USAGE}\n` };
  }
  let res: { status: number; body: unknown };
  try {
    res = await client.post(`/v1/intents/${encodeURIComponent(id)}/${action}`, { approver: parsed.approver });
  } catch (err) {
    return { exitCode: 1, stdout: '', stderr: `error: ${err instanceof Error ? err.message : String(err)}\n` };
  }
  if (parsed.json) {
    const ok = res.status === 200 || res.status === 202;
    return {
      exitCode: ok ? 0 : 1,
      stdout: ok ? `${JSON.stringify(res.body, null, 2)}\n` : '',
      stderr: ok ? '' : `${apiError(res.status, res.body)}\n`,
    };
  }
  if (res.status === 200 && isRecord(res.body)) {
    if (action === 'deny') {
      return { exitCode: 0, stdout: `denied ${id} by ${parsed.approver}\n`, stderr: '' };
    }
    const txid = typeof res.body.txid === 'string' ? `, txid ${res.body.txid}` : '';
    return { exitCode: 0, stdout: `approved ${id}: executed${txid}\n`, stderr: '' };
  }
  if (res.status === 202 && isRecord(res.body) && action === 'approve') {
    const progress = quorumSuffix(res.body);
    if (res.body.alreadyCounted === true) {
      return { exitCode: 0, stdout: `approval already recorded for ${id}:${progress}\n`, stderr: '' };
    }
    const required = res.body.approvalsRequired;
    const received = res.body.approvalsReceived;
    const waiting =
      typeof required === 'number' && typeof received === 'number'
        ? ` — waiting for ${required - received} more approver(s)`
        : '';
    return { exitCode: 0, stdout: `approval recorded for ${id}:${progress}${waiting}\n`, stderr: '' };
  }
  if (res.status === 403 && isRecord(res.body) && action === 'approve') {
    const detail = bodyError(res.body) ?? 'approver is not on the quorum roster';
    return { exitCode: 1, stdout: '', stderr: `error: ${detail}${quorumSuffix(res.body)}\n` };
  }
  if (res.status === 404) {
    return { exitCode: 1, stdout: '', stderr: `error: unknown intent ${id}\n` };
  }
  return { exitCode: 1, stdout: '', stderr: `${apiError(res.status, res.body)}\n` };
}

/** Run one CLI invocation against a transport. Never throws for API or usage errors. */
export async function runCli(
  client: CliTransport,
  argv: string[],
  env: CliEnv,
): Promise<CliResult> {
  const parsed = parseArgs(argv, env);
  if (parsed.error !== undefined) {
    return { exitCode: 2, stdout: '', stderr: `error: ${parsed.error}\n${USAGE}\n` };
  }
  switch (parsed.command) {
    case undefined:
    case 'help':
      return { exitCode: 0, stdout: `${USAGE}\n`, stderr: '' };
    case 'pending':
      return runPending(client, parsed);
    case 'approve':
      return runResolve(client, parsed, 'approve');
    case 'deny':
      return runResolve(client, parsed, 'deny');
    default:
      return { exitCode: 2, stdout: '', stderr: `error: unknown command ${parsed.command}\n${USAGE}\n` };
  }
}
