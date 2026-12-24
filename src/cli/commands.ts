/**
 * Operator CLI commands (v0.68.0) — the hold workflow (pending / approve /
 * deny, v0.51.0), audit-chain verification and policy read/set (v0.52.0),
 * webhook dead-letter listing and replay (v0.60.0), plus offline audit
 * archive verification with an optional live continuity proof (v0.68.0).
 *
 * Everything here is pure over a `CliTransport`: `runCli` takes the
 * transport and the raw argv and returns `{ exitCode, stdout, stderr }`,
 * so the units run against a fake transport and the entrypoint
 * (`src/cli.ts`) only builds the real client and prints. Exit codes:
 * 0 = the command did what it said, 1 = the API answered with an error
 * or could not be reached, 2 = usage error.
 *
 * The audit command trusts nothing it did not check itself: the server
 * reports `chainValid` for the whole retained chain, and the CLI
 * recomputes every hash in the returned tail with `verifyChain` (the
 * tail arrives newest-first, so it is reversed to ascending seq first
 * and anchored at the oldest returned entry's prevHash — exactly the
 * anchor the server uses after a retention prune). Either check failing
 * is exit 1 with the broken seq named.
 *
 * Dead-letter replay mirrors the routes: a single replay that the
 * endpoint still refuses is exit 1 (the letter stays pending with its
 * attempts/lastError updated server-side); a batch replay prints every
 * per-letter outcome and is exit 1 when any letter failed, so a script
 * can tell a clean drain from a partial one.
 *
 * Policy set is read-modify-write: GET the agent's live policy, apply
 * the `field=value` overrides, PUT the merged policy back. The server
 * still validates the whole policy (unknown fields never reach it — the
 * CLI rejects them first — but ranges, half-pairs, and bad regexes are
 * the server's 400, surfaced verbatim).
 */
import { readFile } from 'node:fs/promises';
import { formatAgeMs } from '../approvals/hold-aging.js';
import { verifyChain, type AuditEntry } from '../audit.js';
import {
  assessContinuity,
  chainArchives,
  verifyArchiveDocument,
  type ContinuityVerdict,
} from '../audit/archive-verify.js';
import type { AuditArchive } from '../audit/archive.js';

export interface CliTransport {
  get(path: string): Promise<{ status: number; body: unknown }>;
  post(path: string, body: unknown): Promise<{ status: number; body: unknown }>;
  put(path: string, body: unknown): Promise<{ status: number; body: unknown }>;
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
  audit [--limit <n>]                    verify the audit chain (server verdict + local hash recompute)
  policy get <agentId>                   show an agent's policy
  policy set <agentId> <field=value>...  change policy fields (GET, apply, PUT back)
  dead-letters [--resolved] [--limit n]  list webhook dead letters (pending first)
  replay <dead-letter-id>                re-send one dead letter to its endpoint
  replay --all [--limit n]               replay pending dead letters, oldest first
  verify-archive <file>... [--live]      verify audit archive file(s) offline; --live also
                                         proves continuity with the retained chain
  help                                   show this help

Policy fields (set): maxIssueQtyBaseUnits, approvalAboveIssueQtyBaseUnits,
  dailyIssueBudgetBaseUnits, maxTransferQtyBaseUnits,
  approvalAboveTransferQtyBaseUnits, assetNamePattern, decisionTtlSeconds,
  allowedDestinations, blockedDestinations, rateLimitMaxOps,
  rateLimitWindowSeconds, rateLimitKindLimits, anomalyQtyMultiple,
  anomalyMinHistory, anomalyBurstWindowSeconds, anomalyBurstMinCount,
  quorumApprovals, quorumAboveIssueQtyBaseUnits,
  quorumAboveTransferQtyBaseUnits, quorumApprovers.
  Numbers take integers; lists take a JSON array or a comma-separated list;
  rateLimitKindLimits takes a JSON object; an empty value (field=) clears
  an optional field.

Examples:
  pnpm cli pending
  pnpm cli approve 9f2c1e5a-... --approver paul
  pnpm cli audit
  pnpm cli policy get agent-1
  pnpm cli policy set agent-1 decisionTtlSeconds=300 allowedDestinations=addr1,addr2
  pnpm cli dead-letters
  pnpm cli replay --all
  pnpm cli verify-archive audit-archives/audit-archive-0-999.json
  pnpm cli verify-archive audit-archives/*.json --live
  RVN_API_KEY=rvn_... pnpm cli pending --json`;

interface ParsedArgs {
  command?: string;
  positionals: string[];
  apiUrl: string;
  apiKey?: string;
  json: boolean;
  approver: string;
  agentId?: string;
  /** Audit tail size / dead-letter list size / batch replay size. */
  limit?: number;
  /** dead-letters: also show letters a replay already landed. */
  resolved: boolean;
  /** replay: batch-drain every pending letter instead of one id. */
  all: boolean;
  /** verify-archive: also prove continuity against the live API. */
  live: boolean;
  error?: string;
}

export const AUDIT_DEFAULT_LIMIT = 50;
export const AUDIT_MAX_LIMIT = 500;

const VALUE_FLAGS = new Set(['--api', '--key', '--approver', '--agent', '--limit']);

/** Parse argv (flags may appear before or after the command). */
export function parseArgs(argv: string[], env: CliEnv): ParsedArgs {
  const parsed: ParsedArgs = {
    positionals: [],
    apiUrl: env.RVN_API_URL ?? DEFAULT_API_URL,
    apiKey: env.RVN_API_KEY,
    json: false,
    approver: DEFAULT_APPROVER,
    resolved: false,
    all: false,
    live: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--json') {
      parsed.json = true;
      continue;
    }
    if (arg === '--resolved') {
      parsed.resolved = true;
      continue;
    }
    if (arg === '--all') {
      parsed.all = true;
      continue;
    }
    if (arg === '--live') {
      parsed.live = true;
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
      else if (name === '--limit') {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 1 || n > AUDIT_MAX_LIMIT) {
          parsed.error = `--limit needs an integer 1..${AUDIT_MAX_LIMIT}`;
          return parsed;
        }
        parsed.limit = n;
      }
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

async function runAudit(client: CliTransport, parsed: ParsedArgs): Promise<CliResult> {
  const limit = parsed.limit ?? AUDIT_DEFAULT_LIMIT;
  let res: { status: number; body: unknown };
  try {
    res = await client.get(`/v1/audit?limit=${limit}`);
  } catch (err) {
    return { exitCode: 1, stdout: '', stderr: `error: ${err instanceof Error ? err.message : String(err)}\n` };
  }
  if (
    res.status !== 200 ||
    !isRecord(res.body) ||
    typeof res.body.chainValid !== 'boolean' ||
    !Array.isArray(res.body.entries)
  ) {
    return { exitCode: 1, stdout: '', stderr: `${apiError(res.status, res.body)}\n` };
  }
  const entries = res.body.entries as unknown[];
  // tail() returns newest-first; verify ascending, anchored at the oldest
  // returned entry's prevHash (GENESIS for a full chain, the archive head
  // hash after a retention prune — the same anchor the server uses).
  const ascending = [...entries].reverse();
  let localValid = true;
  let localBrokenSeq = -1;
  if (ascending.length > 0) {
    if (!ascending.every(isAuditEntry)) {
      return { exitCode: 1, stdout: '', stderr: 'error: the API returned malformed audit entries\n' };
    }
    localBrokenSeq = verifyChain(ascending as AuditEntry[], (ascending[0] as AuditEntry).prevHash);
    localValid = localBrokenSeq === -1;
  }
  const serverValid = res.body.chainValid as boolean;
  if (parsed.json) {
    return {
      exitCode: serverValid && localValid ? 0 : 1,
      stdout: `${JSON.stringify({ chainValid: serverValid, localValid, localBrokenSeq, entries }, null, 2)}\n`,
      stderr: '',
    };
  }
  if (!serverValid || !localValid) {
    const broken = localBrokenSeq >= 0 ? ` — local recompute: first broken seq ${localBrokenSeq}` : '';
    const verdict = !serverValid ? 'INVALID (server verdict)' : 'INVALID (local recompute)';
    return {
      exitCode: 1,
      stdout: '',
      stderr: `error: audit chain ${verdict} over ${entries.length} entries${broken}\n`,
    };
  }
  if (entries.length === 0) {
    return { exitCode: 0, stdout: 'audit chain valid: 0 entries\n', stderr: '' };
  }
  const first = ascending[0] as AuditEntry;
  const last = ascending[ascending.length - 1] as AuditEntry;
  return {
    exitCode: 0,
    stdout: `audit chain valid: ${entries.length} entries (seq ${first.seq}–${last.seq}), head ${last.hash.slice(0, 12)}…\n`,
    stderr: '',
  };
}

function isAuditEntry(v: unknown): v is AuditEntry {
  return (
    isRecord(v) &&
    typeof v.seq === 'number' &&
    typeof v.prevHash === 'string' &&
    typeof v.hash === 'string' &&
    typeof v.atMs === 'number' &&
    typeof v.kind === 'string' &&
    typeof v.intentId === 'string' &&
    isRecord(v.detail)
  );
}

// ---- policy get / set ----

/** Policy fields that carry base-unit quantities as decimal strings. */
const POLICY_QTY_FIELDS = new Set([
  'maxIssueQtyBaseUnits',
  'approvalAboveIssueQtyBaseUnits',
  'dailyIssueBudgetBaseUnits',
  'maxTransferQtyBaseUnits',
  'approvalAboveTransferQtyBaseUnits',
  'quorumAboveIssueQtyBaseUnits',
  'quorumAboveTransferQtyBaseUnits',
]);

/** Policy fields that carry plain integers. */
const POLICY_NUMBER_FIELDS = new Set([
  'decisionTtlSeconds',
  'rateLimitMaxOps',
  'rateLimitWindowSeconds',
  'anomalyQtyMultiple',
  'anomalyMinHistory',
  'anomalyBurstWindowSeconds',
  'anomalyBurstMinCount',
  'quorumApprovals',
]);

/** Policy fields that carry string lists. */
const POLICY_ARRAY_FIELDS = new Set(['allowedDestinations', 'blockedDestinations', 'quorumApprovers']);

/** The nine fields a PUT must carry (the server 400s without them). */
const POLICY_REQUIRED_FIELDS = new Set([
  ...POLICY_QTY_FIELDS,
  'allowedDestinations',
  'blockedDestinations',
  'assetNamePattern',
  'decisionTtlSeconds',
]);

const POLICY_SET_ORDER = [
  'maxIssueQtyBaseUnits',
  'approvalAboveIssueQtyBaseUnits',
  'dailyIssueBudgetBaseUnits',
  'maxTransferQtyBaseUnits',
  'approvalAboveTransferQtyBaseUnits',
  'allowedDestinations',
  'blockedDestinations',
  'assetNamePattern',
  'decisionTtlSeconds',
  'rateLimitMaxOps',
  'rateLimitWindowSeconds',
  'rateLimitKindLimits',
  'anomalyQtyMultiple',
  'anomalyMinHistory',
  'anomalyBurstWindowSeconds',
  'anomalyBurstMinCount',
  'quorumApprovals',
  'quorumAboveIssueQtyBaseUnits',
  'quorumAboveTransferQtyBaseUnits',
  'quorumApprovers',
];

type PolicyOverride =
  | { field: string; value: unknown }
  | { field: string; clear: true };

/** Parse one `field=value` override. Returns an error string on a usage problem. */
function parsePolicyOverride(raw: string): PolicyOverride | { error: string } {
  const eq = raw.indexOf('=');
  if (eq < 0) return { error: `override ${raw} needs field=value` };
  const field = raw.slice(0, eq);
  const value = raw.slice(eq + 1);
  const known =
    POLICY_QTY_FIELDS.has(field) ||
    POLICY_NUMBER_FIELDS.has(field) ||
    POLICY_ARRAY_FIELDS.has(field) ||
    field === 'assetNamePattern' ||
    field === 'rateLimitKindLimits';
  if (!known) return { error: `unknown policy field ${field}` };
  if (value === '') {
    if (POLICY_REQUIRED_FIELDS.has(field)) {
      return { error: `field ${field} is required and cannot be cleared` };
    }
    return { field, clear: true };
  }
  if (POLICY_NUMBER_FIELDS.has(field)) {
    if (!/^\d+$/.test(value)) return { error: `field ${field} needs an integer, got ${value}` };
    return { field, value: Number(value) };
  }
  if (POLICY_ARRAY_FIELDS.has(field)) {
    if (value.startsWith('[')) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        return { error: `field ${field} needs a JSON array, got ${value}` };
      }
      if (!Array.isArray(parsed) || !parsed.every((v) => typeof v === 'string')) {
        return { error: `field ${field} needs a JSON array of strings, got ${value}` };
      }
      return { field, value: parsed };
    }
    return { field, value: value.split(',').map((s) => s.trim()).filter((s) => s !== '') };
  }
  if (field === 'rateLimitKindLimits') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return { error: `field ${field} needs a JSON object, got ${value}` };
    }
    if (!isRecord(parsed)) return { error: `field ${field} needs a JSON object, got ${value}` };
    return { field, value: parsed };
  }
  // Quantity strings and the name pattern pass through verbatim; the
  // server validates the shape (bad regex, non-integer qty -> 400).
  return { field, value };
}

function formatPolicyValue(value: unknown): string {
  if (Array.isArray(value)) return value.map((v) => String(v)).join(', ') || '(empty)';
  if (isRecord(value)) return JSON.stringify(value);
  return String(value);
}

/** Human-readable policy: identity first, then fields in POLICY_SET_ORDER. */
function formatPolicy(policy: Record<string, unknown>): string {
  const lines: string[] = [];
  if (typeof policy.agentId === 'string') lines.push(`agent: ${policy.agentId}`);
  if (typeof policy.version === 'number') lines.push(`version: ${policy.version}`);
  for (const field of POLICY_SET_ORDER) {
    if (policy[field] !== undefined) lines.push(`${field}: ${formatPolicyValue(policy[field])}`);
  }
  return lines.join('\n');
}

async function runPolicy(client: CliTransport, parsed: ParsedArgs): Promise<CliResult> {
  const sub = parsed.positionals[0];
  const agentId = parsed.positionals[1];
  if (sub !== 'get' && sub !== 'set') {
    return { exitCode: 2, stdout: '', stderr: `error: policy needs get or set\n${USAGE}\n` };
  }
  if (agentId === undefined) {
    return { exitCode: 2, stdout: '', stderr: `error: policy ${sub} needs an agent id\n${USAGE}\n` };
  }
  if (sub === 'get') {
    if (parsed.positionals.length > 2) {
      return { exitCode: 2, stdout: '', stderr: `error: policy get takes exactly one agent id\n${USAGE}\n` };
    }
    let res: { status: number; body: unknown };
    try {
      res = await client.get(`/v1/policies/${encodeURIComponent(agentId)}`);
    } catch (err) {
      return { exitCode: 1, stdout: '', stderr: `error: ${err instanceof Error ? err.message : String(err)}\n` };
    }
    if (res.status === 200 && isRecord(res.body)) {
      if (parsed.json) return { exitCode: 0, stdout: `${JSON.stringify(res.body, null, 2)}\n`, stderr: '' };
      return { exitCode: 0, stdout: `${formatPolicy(res.body)}\n`, stderr: '' };
    }
    return { exitCode: 1, stdout: '', stderr: `${apiError(res.status, res.body)}\n` };
  }
  // set: parse every override before touching the API.
  const rawOverrides = parsed.positionals.slice(2);
  if (rawOverrides.length === 0) {
    return { exitCode: 2, stdout: '', stderr: `error: policy set needs at least one field=value\n${USAGE}\n` };
  }
  const overrides: PolicyOverride[] = [];
  for (const raw of rawOverrides) {
    const parsedOverride = parsePolicyOverride(raw);
    if ('error' in parsedOverride) {
      return { exitCode: 2, stdout: '', stderr: `error: ${parsedOverride.error}\n${USAGE}\n` };
    }
    overrides.push(parsedOverride);
  }
  let current: { status: number; body: unknown };
  try {
    current = await client.get(`/v1/policies/${encodeURIComponent(agentId)}`);
  } catch (err) {
    return { exitCode: 1, stdout: '', stderr: `error: ${err instanceof Error ? err.message : String(err)}\n` };
  }
  if (current.status !== 200 || !isRecord(current.body)) {
    return { exitCode: 1, stdout: '', stderr: `${apiError(current.status, current.body)}\n` };
  }
  const merged: Record<string, unknown> = { ...current.body, version: 1, agentId };
  for (const o of overrides) {
    if ('clear' in o) delete merged[o.field];
    else merged[o.field] = o.value;
  }
  let res: { status: number; body: unknown };
  try {
    res = await client.put(`/v1/policies/${encodeURIComponent(agentId)}`, merged);
  } catch (err) {
    return { exitCode: 1, stdout: '', stderr: `error: ${err instanceof Error ? err.message : String(err)}\n` };
  }
  if (res.status === 200 && isRecord(res.body)) {
    if (parsed.json) return { exitCode: 0, stdout: `${JSON.stringify(res.body, null, 2)}\n`, stderr: '' };
    const changes = overrides
      .map((o) =>
        'clear' in o ? `  ${o.field}: (cleared)` : `  ${o.field}: ${formatPolicyValue(o.value)}`,
      )
      .join('\n');
    return { exitCode: 0, stdout: `policy updated for ${agentId}:\n${changes}\n`, stderr: '' };
  }
  return { exitCode: 1, stdout: '', stderr: `${apiError(res.status, res.body)}\n` };
}

// ---- webhook dead letters ----

export const DEAD_LETTERS_DEFAULT_LIMIT = 50;
export const REPLAY_ALL_MAX_LIMIT = 200;

interface DeadLetter {
  id: string;
  event: string;
  endpoint: string;
  payload?: { agentId?: string; intentId?: string };
  attempts: number;
  lastError: string;
  createdAtMs: number;
  replayCount: number;
  resolvedAtMs?: number;
}

function formatDeadLetter(letter: DeadLetter, nowMs: number): string {
  const agent = letter.payload?.agentId ? `  agent ${letter.payload.agentId}` : '';
  const intent = letter.payload?.intentId ? `  intent ${truncate(letter.payload.intentId, 13)}` : '';
  const state =
    letter.resolvedAtMs !== undefined
      ? `resolved ${formatAgeMs(Math.max(0, nowMs - letter.resolvedAtMs))} ago`
      : `pending for ${formatAgeMs(Math.max(0, nowMs - letter.createdAtMs))}`;
  return (
    `${letter.id}  ${letter.event}  ->  ${truncate(letter.endpoint, 48)}${agent}${intent}` +
    `  attempts ${letter.attempts}  replays ${letter.replayCount}  ${state}` +
    `  last error: ${truncate(letter.lastError, 80)}`
  );
}

async function runDeadLetters(client: CliTransport, parsed: ParsedArgs): Promise<CliResult> {
  if (parsed.positionals.length > 0) {
    return { exitCode: 2, stdout: '', stderr: `error: dead-letters takes no arguments\n${USAGE}\n` };
  }
  const limit = parsed.limit ?? DEAD_LETTERS_DEFAULT_LIMIT;
  const query = `?limit=${limit}${parsed.resolved ? '&includeResolved=true' : ''}`;
  let res: { status: number; body: unknown };
  try {
    res = await client.get(`/v1/webhooks/dead-letters${query}`);
  } catch (err) {
    return { exitCode: 1, stdout: '', stderr: `error: ${err instanceof Error ? err.message : String(err)}\n` };
  }
  if (res.status !== 200 || !isRecord(res.body) || !Array.isArray(res.body.deadLetters)) {
    return { exitCode: 1, stdout: '', stderr: `${apiError(res.status, res.body)}\n` };
  }
  if (parsed.json) return { exitCode: 0, stdout: `${JSON.stringify(res.body, null, 2)}\n`, stderr: '' };
  const letters = res.body.deadLetters as DeadLetter[];
  if (letters.length === 0) {
    return {
      exitCode: 0,
      stdout: parsed.resolved ? 'No dead letters.\n' : 'No pending dead letters.\n',
      stderr: '',
    };
  }
  const pending = typeof res.body.pending === 'number' ? `, ${res.body.pending} pending` : '';
  const lines = letters.map((l) => formatDeadLetter(l, Date.now()));
  return { exitCode: 0, stdout: `${letters.length} dead letter(s) shown${pending}:\n${lines.join('\n')}\n`, stderr: '' };
}

async function runReplay(client: CliTransport, parsed: ParsedArgs): Promise<CliResult> {
  const id = parsed.positionals[0];
  if (parsed.all && id !== undefined) {
    return { exitCode: 2, stdout: '', stderr: `error: replay takes either a dead-letter id or --all, not both\n${USAGE}\n` };
  }
  if (!parsed.all && id === undefined) {
    return { exitCode: 2, stdout: '', stderr: `error: replay needs a dead-letter id or --all\n${USAGE}\n` };
  }
  if (parsed.positionals.length > 1) {
    return { exitCode: 2, stdout: '', stderr: `error: replay takes exactly one dead-letter id\n${USAGE}\n` };
  }
  if (!parsed.all && parsed.limit !== undefined) {
    return { exitCode: 2, stdout: '', stderr: `error: --limit only applies to replay --all\n${USAGE}\n` };
  }
  if (parsed.all && parsed.limit !== undefined && parsed.limit > REPLAY_ALL_MAX_LIMIT) {
    return {
      exitCode: 2,
      stdout: '',
      stderr: `error: --limit for replay --all needs an integer 1..${REPLAY_ALL_MAX_LIMIT}\n${USAGE}\n`,
    };
  }
  let res: { status: number; body: unknown };
  try {
    res = parsed.all
      ? await client.post('/v1/webhooks/dead-letters/replay', parsed.limit === undefined ? {} : { limit: parsed.limit })
      : await client.post(`/v1/webhooks/dead-letters/${encodeURIComponent(id!)}/replay`, {});
  } catch (err) {
    return { exitCode: 1, stdout: '', stderr: `error: ${err instanceof Error ? err.message : String(err)}\n` };
  }
  if (!parsed.all) {
    if (res.status === 200 && isRecord(res.body)) {
      if (parsed.json) return { exitCode: 0, stdout: `${JSON.stringify(res.body, null, 2)}\n`, stderr: '' };
      const letter = isRecord(res.body.deadLetter) ? (res.body.deadLetter as unknown as DeadLetter) : undefined;
      const where = letter ? `: ${letter.event} delivered to ${letter.endpoint}` : ': delivered';
      const attempts = typeof res.body.attempts === 'number' ? ` (attempts ${res.body.attempts})` : '';
      return { exitCode: 0, stdout: `replayed ${id}${where}${attempts}\n`, stderr: '' };
    }
    if (res.status === 404) {
      return { exitCode: 1, stdout: '', stderr: `error: unknown dead letter ${id}\n` };
    }
    if (res.status === 409) {
      return { exitCode: 1, stdout: '', stderr: `error: dead letter ${id} is already resolved — the event landed\n` };
    }
    if (res.status === 502 && isRecord(res.body)) {
      const detail = bodyError(res.body) ?? 'endpoint still did not accept the event';
      const attempts = typeof res.body.attempts === 'number' ? ` (attempts ${res.body.attempts}, still pending)` : ' (still pending)';
      return { exitCode: 1, stdout: '', stderr: `error: replay of ${id} failed: ${detail}${attempts}\n` };
    }
    return { exitCode: 1, stdout: '', stderr: `${apiError(res.status, res.body)}\n` };
  }
  // Batch: the route always answers 200 with per-letter results; any
  // failure makes the command exit 1 so scripts see the partial drain.
  if (res.status !== 200 || !isRecord(res.body) || !Array.isArray(res.body.results)) {
    return { exitCode: 1, stdout: '', stderr: `${apiError(res.status, res.body)}\n` };
  }
  const failed = typeof res.body.failed === 'number' ? res.body.failed : 0;
  if (parsed.json) {
    return { exitCode: failed > 0 ? 1 : 0, stdout: `${JSON.stringify(res.body, null, 2)}\n`, stderr: '' };
  }
  const attempted = typeof res.body.attempted === 'number' ? res.body.attempted : 0;
  if (attempted === 0) return { exitCode: 0, stdout: 'No pending dead letters to replay.\n', stderr: '' };
  const delivered = typeof res.body.delivered === 'number' ? res.body.delivered : 0;
  const pending = typeof res.body.pending === 'number' ? `, ${res.body.pending} pending` : '';
  const more = res.body.moreMayRemain === true ? ' (more may remain — run again)' : '';
  const lines = (res.body.results as Array<Record<string, unknown>>).map((r) =>
    r.ok === true
      ? `delivered ${String(r.id)}  ${String(r.event)}  ->  ${truncate(String(r.endpoint), 48)} (attempts ${String(r.attempts)})`
      : `FAILED ${String(r.id)}  ${String(r.event)}  ->  ${truncate(String(r.endpoint), 48)}: ${truncate(String(r.error ?? 'delivery failed'), 80)} (attempts ${String(r.attempts)})`,
  );
  return {
    exitCode: failed > 0 ? 1 : 0,
    stdout: `replayed ${attempted}: ${delivered} delivered, ${failed} failed${pending}${more}\n${lines.join('\n')}\n`,
    stderr: '',
  };
}


// ---- audit archive verification (v0.68.0) ----

/** Injectable file reader so units verify archives without touching disk. */
export interface CliDeps {
  readFile?: (path: string) => Promise<string>;
}

interface ArchiveFileResult {
  file: string;
  ok: boolean;
  firstSeq?: number;
  lastSeq?: number;
  entries?: number;
  headHash?: string;
  error?: string;
}

async function runVerifyArchive(
  client: CliTransport,
  parsed: ParsedArgs,
  deps: CliDeps,
): Promise<CliResult> {
  if (parsed.positionals.length === 0) {
    return { exitCode: 2, stdout: '', stderr: `error: verify-archive needs at least one archive file\n${USAGE}\n` };
  }
  if (parsed.limit !== undefined || parsed.all || parsed.resolved) {
    return { exitCode: 2, stdout: '', stderr: `error: --limit/--all/--resolved do not apply to verify-archive\n${USAGE}\n` };
  }
  const read = deps.readFile ?? ((path: string) => readFile(path, 'utf8'));
  const results: ArchiveFileResult[] = [];
  const verified: AuditArchive[] = [];
  for (const file of parsed.positionals) {
    let text: string;
    try {
      text = await read(file);
    } catch (err) {
      results.push({ file, ok: false, error: `cannot read file: ${err instanceof Error ? err.message : String(err)}` });
      continue;
    }
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch {
      results.push({ file, ok: false, error: 'file is not valid JSON' });
      continue;
    }
    const verdict = verifyArchiveDocument(doc);
    if (!verdict.ok) {
      results.push({ file, ok: false, error: verdict.error });
      continue;
    }
    verified.push(verdict.archive);
    results.push({
      file,
      ok: true,
      firstSeq: verdict.archive.firstSeq,
      lastSeq: verdict.archive.lastSeq,
      entries: verdict.archive.entries.length,
      headHash: verdict.archive.headHash,
    });
  }

  // The set must chain together (sorted by firstSeq, so a shell glob in
  // lexicographic order still works) before continuity means anything.
  let setError: string | undefined;
  let sorted: AuditArchive[] = [];
  if (results.every((r) => r.ok)) {
    const chained = chainArchives(verified);
    if (chained.ok) sorted = chained.archives;
    else setError = chained.error;
  }

  let continuity: ContinuityVerdict | undefined;
  let liveError: string | undefined;
  if (parsed.live && setError === undefined && results.every((r) => r.ok)) {
    let res: { status: number; body: unknown };
    try {
      res = await client.get(`/v1/audit?limit=${AUDIT_MAX_LIMIT}`);
    } catch (err) {
      liveError = err instanceof Error ? err.message : String(err);
      res = { status: 0, body: undefined };
    }
    if (liveError === undefined) {
      if (
        res.status !== 200 ||
        !isRecord(res.body) ||
        typeof res.body.chainValid !== 'boolean' ||
        !Array.isArray(res.body.entries) ||
        !(res.body.oldest === null || isAuditEntry(res.body.oldest))
      ) {
        liveError =
          res.status === 200
            ? 'the API returned a malformed audit response (oldest entry missing — is it running v0.68.0 or later?)'
            : apiError(res.status, res.body).replace(/^error: /, '');
      } else if (res.body.chainValid !== true) {
        continuity = { status: 'broken', detail: 'the live retained chain does not verify (server verdict)' };
      } else {
        const tail = res.body.entries as unknown[];
        if (!tail.every(isAuditEntry)) {
          liveError = 'the API returned malformed audit entries';
        } else {
          // Trust nothing not recomputed: the returned tail must verify
          // locally, anchored at its oldest entry's prevHash, like `audit`.
          const ascending = [...(tail as AuditEntry[])].reverse();
          const localBroken =
            ascending.length === 0 ? -1 : verifyChain(ascending, ascending[0]!.prevHash);
          if (localBroken !== -1) {
            continuity = {
              status: 'broken',
              detail: `the live audit tail does not recompute locally (first broken seq ${localBroken})`,
            };
          } else {
            continuity = assessContinuity(
              sorted[sorted.length - 1]!,
              res.body.oldest as AuditEntry | null,
              tail as AuditEntry[],
            );
          }
        }
      }
    }
  }

  const ok =
    results.every((r) => r.ok) &&
    setError === undefined &&
    liveError === undefined &&
    (continuity === undefined || continuity.status === 'proven');

  if (parsed.json) {
    return {
      exitCode: ok ? 0 : 1,
      stdout: `${JSON.stringify(
        {
          ok,
          archives: results,
          ...(setError !== undefined ? { setError } : {}),
          ...(continuity !== undefined ? { continuity } : {}),
          ...(liveError !== undefined ? { liveError } : {}),
        },
        null,
        2,
      )}\n`,
      stderr: '',
    };
  }

  const lines = results.map((r) =>
    r.ok
      ? `OK    ${r.file}: seq ${r.firstSeq}–${r.lastSeq} (${r.entries} entries), head ${r.headHash!.slice(0, 12)}…`
      : `FAIL  ${r.file}: ${r.error}`,
  );
  if (setError !== undefined) lines.push(`FAIL  archive set: ${setError}`);
  if (liveError !== undefined) lines.push(`FAIL  live continuity: ${liveError}`);
  if (continuity !== undefined) {
    const label =
      continuity.status === 'proven' ? 'OK   ' : continuity.status === 'broken' ? 'FAIL ' : 'UNKNOWN';
    lines.push(`${label} continuity: ${continuity.detail}`);
  }
  if (ok && sorted.length > 0) {
    const first = sorted[0]!;
    const last = sorted[sorted.length - 1]!;
    lines.push(
      `archive set valid: seq ${first.firstSeq}–${last.lastSeq} across ${sorted.length} file(s)` +
        (continuity !== undefined ? ', continuous with the retained chain' : ' (offline; pass --live to prove continuity)'),
    );
  }
  return { exitCode: ok ? 0 : 1, stdout: `${lines.join('\n')}\n`, stderr: '' };
}

/** Run one CLI invocation against a transport. Never throws for API or usage errors. */
export async function runCli(
  client: CliTransport,
  argv: string[],
  env: CliEnv,
  deps: CliDeps = {},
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
    case 'audit':
      return runAudit(client, parsed);
    case 'policy':
      return runPolicy(client, parsed);
    case 'dead-letters':
      return runDeadLetters(client, parsed);
    case 'replay':
      return runReplay(client, parsed);
    case 'verify-archive':
      return runVerifyArchive(client, parsed, deps);
    default:
      return { exitCode: 2, stdout: '', stderr: `error: unknown command ${parsed.command}\n${USAGE}\n` };
  }
}
