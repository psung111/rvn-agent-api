# Changelog
## 2026-12-26 — v0.69.0 (Approval escalation to a fallback approver, item complete)

- Approval escalation: hold-aging reminders went to the same approvers
  who already ignored the hold, so a vacationing approver could stall
  it until expiry. Escalation is the opt-in second threshold — set
  `RVN_HOLD_ESCALATE_AFTER_MS` (1000..7d; unset or malformed disables
  it, never a guessed default) past the aging threshold and inside
  the decision TTL, plus a fallback channel, and a hold still pending
  past the delay routes once to the fallback approver. New
  `src/approvals/escalation.ts` (`escalationConfigFromEnv`,
  `isHoldEscalationDue`, `checkHoldEscalation`) mirrors the aging
  sweep's failure stance: a channel failure never blocks the other
  channel, the mark, or the audit, and a hold whose flag could not be
  persisted is not counted, so the next sweep retries instead of
  silently dropping the escalation.
- Channels: a fallback Telegram chat
  (`TELEGRAM_APPROVAL_FALLBACK_CHAT_ID`, per-agent overrides in
  `TELEGRAM_APPROVAL_FALLBACK_CHAT_IDS_JSON`; bot token and primary
  chat still required) carrying the same Approve/Deny buttons, and/or
  the new subscribable `intent.hold_escalated` webhook event
  (`{ ageMs, escalateAfterMs, quorum? }`). Either alone suffices —
  webhook-only escalation audits `notified: false` — but with neither
  configured the server keeps escalation disabled and marks nothing,
  so adding a channel later still escalates stale holds. A fallback
  chat equal to the agent's primary chat sends nothing: that approver
  already has the reminder. Audited as `HOLD_ESCALATED` (new audit
  kind) with age, delay, notified, and quorum progress; the once is
  `Decision.holdEscalatedAtMs`, persisted like the aging flag (no
  migration — decisions JSON-serialize in both stores), and approving
  or denying clears it. The aging and escalation sweeps now run
  sequentially in one non-overlapping sweep, each fetching a fresh
  pending list and merging its flag into the currently stored
  decision, so the two flags — and any quorum approvals recorded in
  the meantime — can never clobber each other. For a quorum hold the
  fallback approver's identity must be on the `quorumApprovers`
  roster to count, exactly like any other approver. `/v1/health`
  reports `holdEscalation` (enabled, delay, fallback configured,
  per-agent fallback routes).
- No new route or tool: escalation is operator routing, never
  agent-facing, and the MCP/LangChain adapters already proxy
  health/audit/pending, so the new fields ride through. The OpenAPI
  spec's webhook event enums gained `intent.hold_escalated` plus the
  `escalation` payload field (the drift test covers them).
  `initialize` now reports server version 0.69.0 (`src/mcp.ts`,
  `package.json`, `langchain_rvn/pyproject.toml`, OpenAPI
  `info.version`); README gained an "Approval escalation" section and
  the Webhooks section lists the sixth event; `.env.example`
  documents the knobs. The mcp-smoke and mcp-auth version assertions
  moved to 0.69.0.
- New checks: `pnpm test:hold-escalation`
  (`demo/hold-escalation-test.ts`, 70 checks — opt-in config parsing
  incl. malformed-disables, due/once logic, payload/quorum shape,
  webhook subscription acceptance, fallback routing (per-agent,
  default, none, env parsing), escalation message contents, notifier
  send behavior (fallback distinct, per-agent, same-as-primary sends
  nothing, no-fallback, noop), sweep failure stances (disabled marks
  nothing, notified=false still escalates, notify/webhook/mark
  failures); plus three booted-API legs against Telegram/webhook
  stubs — fallback+webhook: primary gets hold + aging reminder only,
  fallback gets one escalation with buttons, webhook fires once,
  `HOLD_ESCALATED` audited `notified: true`, both flags persist on
  the pending decision, no repeat across sweeps, the fallback
  approver approves and executes; webhook-only: fires with
  `notified: false`; delay set with no channel: health reports
  disabled, no event, no audit entry, hold left unmarked).
  `pnpm build` clean, `pnpm demo` green (ALLOW/DENY/REQUIRE_APPROVAL
  → approve, audit chain valid), `pnpm mcp-smoke` all green (fresh
  API), all 52 `demo/*-test.ts` suites swept individually, exit 0
  each, plus `pnpm test:langchain` ALL GREEN (116 PASS).
- Environment note: no `pnpm` binary on this VM — verification ran
  the direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:hold-escalation`
  script. No local Postgres on this VM, so the Postgres live legs
  were skipped, as in recent sessions; the slice needs no migration.
- The approval escalation item is complete; the backlog still holds
  six items, so none were appended. The next top item is the
  TypeScript client SDK.
## 2026-12-24 — v0.68.0 (Archive verification CLI, item complete)

- Archive verification CLI: a retention archive back from cold storage
  no longer needs hand-rolled code to trust. New
  `pnpm cli verify-archive <file>... [--live]` — offline by default
  (the API is never touched), it checks each file's header against its
  entries (firstSeq/lastSeq/prevHash/headHash), seq contiguity, and
  the internal hash chain, naming the exact disagreement instead of a
  bare broken seq: a tampered entry, a header mismatch, a dropped
  entry, a malformed entry, an unreadable or non-JSON file. Multiple
  files must chain together as one unbroken run (sorted by firstSeq,
  so a lexicographic shell glob works; overlaps, gaps, and hash-link
  mismatches are named), which is how a multi-archive history is
  verified end to end. New `src/audit/archive-verify.ts` —
  `verifyArchiveDocument()` (shape-first parsing of an untrusted
  document, never a throw), `chainArchives()`, and
  `assessContinuity()`.
- `--live` additionally proves continuity with the retained chain: it
  fetches `GET /v1/audit?limit=500`, requires the server's
  `chainValid` verdict, recomputes the returned tail locally (like
  the `audit` command), and checks the boundary from the oldest
  retained entry — which `GET /v1/audit` now reports as `oldest`
  (null when the chain is empty; the OpenAPI spec documents it and
  the tail order is corrected to newest-first). The verdict is
  three-valued on purpose: proven (retained chain starts exactly at
  lastSeq + 1 linking to the archive head hash, the boundary entry in
  the tail links, or nothing is retained), broken (seqs between the
  archive set and the retained chain are unaccounted for, or the link
  hash differs), or indeterminate (archive not yet pruned and the
  boundary entry is beyond the returned tail — reported UNKNOWN,
  never as proven). A pre-v0.68.0 API without `oldest` fails plainly.
  `--json` prints the structured verdict; exit 0 only when everything
  asked for verified, 1 on any failure, 2 on usage errors.
- No new MCP/LangChain tool: archive files are operator cold storage,
  never agent-facing; the adapters proxy the audit route, so `oldest`
  rides through unchanged. `initialize` now reports server version
  0.68.0 (`src/mcp.ts`, `package.json`, `langchain_rvn/pyproject.toml`,
  OpenAPI `info.version`); README "Operator CLI" gained the command
  and its semantics. The mcp-smoke and mcp-auth version assertions
  moved to 0.68.0.
- New checks: `pnpm test:archive-verify`
  (`demo/archive-verify-test.ts`, 43 checks — verifier verdicts per
  failure mode, set chaining incl. overlap/gap/unlinked, continuity
  proven/broken/indeterminate/empty, CLI offline/multi-file/--json/
  usage and --live proven/gap/unknown/server-invalid/locally-broken
  tail/pre-v0.68.0 API/unreachable over a fake transport + injected
  file reader; plus a booted-API leg — a real archive file verified
  offline and --live through the real client, the spawned CLI binary,
  a tampered copy failing, and `oldest` reported by the audit route).
  `pnpm build` clean, `pnpm demo` green (ALLOW/DENY/REQUIRE_APPROVAL
  → approve, audit chain valid), `pnpm mcp-smoke` all green (fresh
  API), all 51 `demo/*-test.ts` suites swept individually, exit 0
  each, plus `pnpm test:langchain` ALL GREEN (116 PASS).
- Environment note: no `pnpm` binary on this VM — verification ran
  the direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:archive-verify`
  script. No local Postgres on this VM, so the Postgres live legs
  were skipped, as in recent sessions; the slice needs no migration
  (`oldest` reads through the existing audit seam).
- The archive verification CLI item is complete; the backlog was down
  to two items, so five new items were appended to ROADMAP.md from
  real product needs: idempotency keys for submits, scheduled audit
  auto-archive, backup verification CLI, issue-budget remaining
  endpoint, and rate-limit response headers. The next top item is
  approval escalation to a fallback approver.
## 2026-12-22 — v0.67.0 (Per-agent webhook filtering, item complete)

- Per-agent webhook filtering: a receiver for one agent no longer
  sees every agent's activity. `RVN_WEBHOOKS_JSON` entries take an
  optional `agents` filter — exact agentIds, or `["*"]` for all
  agents; omitted means all agents, and the legacy `RVN_WEBHOOK_URL`
  endpoint stays unfiltered. Parsing trims and dedups, and an entry
  whose filter names nobody (empty list, blanks only, non-array) is
  skipped rather than silently widened to all agents — the same
  stance as the `events` subscription. New `endpointMatchesAgent()`
  in `src/webhooks/dispatcher.ts`; `endpointsFor(event, agentId)`
  composes the agent filter with the event subscription, and
  `deliver`/`deliverDetailed` route on `intent.agentId`, so holds,
  executions, denials, and hold-aging events all respect it.
- Dead-letter replay honors the filter: a replay routes to the
  configured entry for its URL whose filter admits the payload's
  agent — duplicate URLs with different filters/secrets each serve
  their own agents, signed with the matching entry's secret — and
  when every entry for the URL excludes that agent (the operator
  narrowed the filter after the letter persisted) the replay is
  refused as `filtered` without sending, since resending would leak
  that agent's events to a receiver that declared it does not want
  them. Single replay answers 409 with `filtered: true`, the letter
  untouched (no attempt recorded, so widening the filter makes it
  replayable again) and the refusal audited as
  `WEBHOOK_DELIVERY_FAILED` with `filtered: true`; batch replay
  reports `filtered` per letter plus a top-level count (included in
  `failed`); auto-replay skips filtered letters silently — no audit
  spam every sweep, no batch-limit consumption, endpoint not marked
  down (`skippedFiltered` in the sweep result). Removing the endpoint
  from the config entirely keeps the existing unsigned
  explicit-recovery replay. Test pings ignore the agent filter,
  exactly like event subscriptions (the payload carries no agent).
- `/v1/health` reports `webhooks.agentFilteredEndpoints`. No new
  route or tool: the OpenAPI spec's dead-letter replay
  descriptions/schemas document the filtered refusal (the drift test
  covers them). `initialize` now reports server version 0.67.0
  (`src/mcp.ts`, `package.json`, `langchain_rvn/pyproject.toml`);
  README gained the previously undocumented multi-endpoint
  `RVN_WEBHOOKS_JSON` paragraph (events/agents/retry fields) and
  `.env.example` a Webhooks section. The mcp-smoke and mcp-auth
  version assertions moved to 0.67.0.
- New checks: `pnpm test:webhook-agent-filter`
  (`demo/webhook-agent-filter-test.ts`, 24 checks — parse units:
  exact/`*`/messy kept, empty/blank/non-array entries skipped;
  match units; dispatch routing for alice/bob/unlisted agents with
  event+agent composition; duplicate-URL replay signing per agent;
  filtered refusal sending nothing; unconfigured-endpoint unsigned
  replay intact; ping bypass; auto-replay sweep skip accounting;
  a booted-API integration — alice/bob issues reach only their
  endpoints plus `*` and legacy, health counts — and a
  duplicate-URL API whose receiver starts down, proving each
  agent's replay lands signed with the matching entry's secret and
  the chain stays valid). The filtered-replay 409 itself needs a
  config change across a restart with a persistent store (letters
  do not survive a memory-store restart), so it is covered at the
  dispatcher/sweep unit level. `pnpm build` clean, `pnpm demo`
  green (ALLOW/DENY/REQUIRE_APPROVAL → approve, audit chain valid),
  `pnpm mcp-smoke` all green (fresh API), all 50 `demo/*-test.ts`
  suites swept individually, exit 0 each, plus
  `pnpm test:langchain` ALL GREEN.
- Environment note: no `pnpm` binary on this VM — verification ran
  the direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new
  `test:webhook-agent-filter` script. No local Postgres on this VM,
  so the Postgres live legs were skipped, as in recent sessions;
  the slice needs no migration.
- The per-agent webhook filtering item is complete; the backlog
  still holds three items, so none were appended. The next top item
  is the archive verification CLI.
## 2026-12-20 — v0.66.0 (Webhook test ping + payload versioning, item complete)

- Webhook test ping: a receiver no longer has to wait for a real
  decision to verify its endpoint, secret, or signature handling.
  New `POST /v1/admin/webhooks/test` (operator key only via the
  existing admin gate — an agent key must not make the API POST to
  operator-configured URLs) sends a signed `webhook.test` payload to
  one configured endpoint (body `{ endpoint }`) or all of them (empty
  body), ignoring per-event subscriptions (an executed-only endpoint
  still gets verified) and using each endpoint's own secret and retry
  options; duplicate URLs with different secrets each get a ping, so
  every secret is verified. The payload carries no intent facts —
  `event`, `version`, `atMs`, a `testId` matching the audit entries
  and the response, and a message saying no intent was decided or
  executed. Outcomes audit as `WEBHOOK_DELIVERY` /
  `WEBHOOK_DELIVERY_FAILED` with `test: true` and the testId, and
  `computeMetrics` excludes them so pings never skew the delivery
  counts; failures are never dead-lettered, since there is no missed
  event to recover. Always 200 with per-endpoint results when a ping
  was attempted; 409 when no endpoint is configured, 404 when
  `endpoint` names none of them, 400 on a malformed body (unknown
  fields included — a typo'd `url` never silently pings everything).
- Payload versioning is explicit now: `WEBHOOK_PAYLOAD_VERSION` (1)
  in `src/webhooks/dispatcher.ts` stamps every payload body (intent
  events already carried `version: 1`; the constant is the single
  source) and every delivery — real, replay, and test ping — carries
  an `x-rvn-version` header with the same value, so a receiver can
  branch on the schema before parsing the body; replays carry their
  stored payload's version. `webhook.test` is deliberately not a
  subscribable event type. `/v1/health` reports
  `webhooks.payloadVersion`. New `buildWebhookTestPayload()` and
  `WebhookDispatcher.testPing()` (null for an unknown endpoint, empty
  results when nothing is configured, never throws).
- No new MCP/LangChain tool: like backup export/restore and the
  api-key admin surface, the ping is operator-only and never
  agent-facing. The OpenAPI spec gained the route plus a
  `WebhookTestPayload` schema (the drift test covers them), and the
  `WebhookPayload` schema now documents the version header.
  `initialize` now reports server version 0.66.0 (`src/mcp.ts`,
  `package.json`, `langchain_rvn/pyproject.toml`); README route table
  gained the row and the Webhooks section documents versioning + the
  ping. The mcp-smoke and mcp-auth version assertions moved to
  0.66.0.
- New checks: `pnpm test:webhook-ping`
  (`demo/webhook-ping-test.ts`, 34 checks — version stamps and test
  payload shape, dispatcher units with injected senders: ping all
  despite an executed-only subscription, one payload/one testId,
  event+version headers, per-endpoint signing, single-endpoint ping,
  unknown endpoint null, retry-then-failure and network-error
  reporting, nothing-configured empties, metrics exclusion; a
  booted-API integration with two stub endpoints — health
  payloadVersion, ping all/one with signature verification at the
  receiver, 404/400 bodies, a down receiver reported with no dead
  letter and metrics unmoved, audit `test: true` entries (3
  delivered + 2 failed), chain valid; a no-webhook API 409s; an
  auth-on leg — keyless 401, per-agent key 403, operator 200).
  `pnpm build` clean, `pnpm demo` green (ALLOW/DENY/REQUIRE_APPROVAL
  → approve, audit chain valid), `pnpm mcp-smoke` all green (170
  checks, fresh API), all 49 `demo/*-test.ts` suites swept
  individually, exit 0 each, plus `pnpm test:langchain` ALL GREEN
  (116 PASS).
- Environment note: no `pnpm` binary on this VM — verification ran
  the direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:webhook-ping`
  script. No local Postgres on this VM, so the Postgres live legs
  were skipped, as in recent sessions; the slice needs no migration.
  One harness note: the first sweep run failed only the new ping
  suite's audit count — its cleanup SIGKILLed the tsx wrapper and
  orphaned the API servers, so the sweep re-run talked to stale
  state; cleanup is SIGTERM now (tsx forwards it) and the suite
  passes back-to-back with no leftover servers.
- The webhook test ping + payload versioning item is complete; the
  backlog still holds four items, so none were appended. The next
  top item is per-agent webhook filtering.
## 2026-12-19 — v0.65.0 (Policy change impact preview, item complete)

- Policy change impact preview: PUT no longer replaces a policy blind.
  New `POST /v1/policies/:agentId/preview` takes exactly one of
  `policy` (the full document PUT would store) or `preset` with
  optional `overrides`, plus an optional `limit` (default 100, clamped
  1..500; non-positive/fractional/string limits 400), and re-evaluates
  the agent's recent intents under the proposed policy. The response
  reports evaluated/compared/withoutStoredDecision counts, changed vs
  unchanged, zero-filled `transitions` keyed `STORED->PROPOSED`
  (ALLOW->DENY, REQUIRE_APPROVAL->ALLOW, …), counts by stored and
  proposed kind, the changed intents newest first with both verdicts
  and reason codes (a proposed quorum hold carries `quorumRequired`),
  the applied limit, and the proposed policy. New
  `src/policy/preview.ts` — `previewPolicyImpact()` replays
  chronologically, each intent at its own `requestedAtMs` against a
  fresh in-memory issue ledger and the prior intents as the anomaly
  baseline, the same inputs the live submit path saw except the
  policy: a proposed ALLOW records its spend (it would have executed),
  holds and denies record nothing, mirroring the live ledger which is
  written at execution time; a decision-less intent is replayed (its
  spend counts) but never compared. Scope is stated plainly in the
  route, README, and OpenAPI: policy engine only — rate-limit,
  funding, IPFS, and restricted-tag gates are not replayed, since
  their at-the-time inputs are not recorded — and the comparison is
  against the stored decision, which approval, denial, or expiry may
  have rewritten since submit. Read-only: nothing is stored, no
  ledger spend is recorded, no audit entry is written, and the live
  policy is untouched. Same per-agent binding as the other policy
  routes; the method scope gate makes it a write-scope route, like
  simulate.
- Whole-document policy validation extracted to
  `src/policy/validate.ts` (`validatePolicyDocument`) and PUT now
  shares it, so preview and PUT can never disagree about a policy.
  The shared validator is stricter than the old inline PUT checks in
  three places, all previously-storable crash-or-nonsense values: the
  five core qty fields must be non-negative integer decimal strings
  (a malformed string used to store fine and would have crashed the
  evaluator's BigInt on the agent's next submit), destination lists
  must be arrays of strings, and `decisionTtlSeconds` must be a
  positive integer.
- New `preview_policy_change` MCP tool (41 MCP tools) and LangChain
  client method + tool (43 tools), keeping the "adapters cover every
  route" invariant, and the OpenAPI spec gained the route plus a
  `PolicyPreview` schema (the drift test covers them). `initialize`
  now reports server version 0.65.0 (`src/mcp.ts`, `package.json`,
  `langchain_rvn/pyproject.toml`); README route table gained the row
  and a new "Policy change impact preview" section documents the
  semantics. The mcp-smoke and mcp-auth version assertions moved to
  0.65.0.
- New checks: `pnpm test:policy-preview`
  (`demo/policy-preview-test.ts`, 42 checks — units: empty window,
  chronological budget replay (second issue busts a tightened budget,
  third ALLOWs again past the rolling 24h), a proposed hold recording
  no spend, a decision-less intent replayed but not compared, a
  proposed quorum hold, shared-validation rejections; a booted-API
  integration — ALLOW + two holds + DENY seeded, tightened cap
  previews ALLOW->DENY and REQUIRE_APPROVAL->DENY with changes newest
  first, live policy previews zero changes, permissive preset
  previews hold->ALLOW and DENY->ALLOW, limit window and clamp,
  unknown agent evaluates zero, nine bad bodies 400, the same bad
  policy 400s on PUT, read purity across audit count / live policy /
  pending holds; plus an auth-on leg — keyless 401, read-scope 403,
  write-scope own-agent 200 and foreign-agent 403, operator any
  agent), a new MCP smoke section (40; 170 checks, all green against
  a fresh API), and `pnpm test:langchain` (43 tools, client + tool
  preview shape, neither-policy-nor-preset error; 116 PASS).
  `pnpm build` clean, `pnpm demo` green (ALLOW/DENY/REQUIRE_APPROVAL
  → approve, audit chain valid), and all 48 `demo/*-test.ts` suites
  swept individually, exit 0 each.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:policy-preview`
  script. No local Postgres on this VM, so the Postgres live legs
  were skipped, as in recent sessions; the slice needs no migration
  and reads through the existing `intents.query` seam.
- The policy change impact preview item is complete; the backlog
  still holds five items, so none were appended. The next top item is
  webhook test ping + payload versioning.
## 2026-12-18 — v0.64.0 (Store backup restore, slice 2 — item complete)

- Store backup restore: the v0.63.0 export document now has its matching
  restore path, so moving hosts is export → boot fresh → restore. New
  `POST /v1/admin/backup/restore` (operator key only via the existing
  admin gate, 64 MiB body limit since a real backup outgrows Fastify's
  1 MiB default) takes the document as the body. `restoreBackup()` in
  `src/store/backup.ts` verifies the seal first (`verifyBackup`:
  checksum, audit chain, proof, counts), then shape-validates every
  record — field types, decimal-string ledger quantities, strictly
  increasing audit seqs, duplicate policy/intent/key/wallet/dead-letter
  ids and key hashes — so even a resealed hand-crafted document cannot
  conflict halfway through the replay, and refuses a non-empty target
  with 409 naming the blockers per seam (`backupRestoreBlockers()`).
  "Empty" allows the seeded default `*` policy and nothing else: a
  customized default, one audit entry (a failed auth attempt counts),
  or one wallet blocks, so restore is the first write on a new host,
  before the API serves traffic. A refusal writes nothing — deliberately
  not even an audit entry, which would itself make the target non-empty
  and block the corrected retry. Replay: policies, superseded history
  (oldest first, with a per-agent limit that keeps every restored
  version), intents/decisions, ledger spends, rate-limit buckets, API
  keys (revoked ones included, so they stay revoked), wallet addresses,
  dead letters, and finally the audit chain verbatim through a new
  `AuditStore.restore()` seam — memory `AuditLog.restore()` and a
  Postgres replay in one advisory-locked transaction that creates a
  partition per restored month; both throw over a non-empty log. The
  server then reloads the in-memory rate limiter from the restored
  buckets (the gate reads memory, not the store) and appends
  `BACKUP_RESTORED` (new audit kind) onto the restored chain head, so
  the restore itself is in-chain. One restore at a time (in-process
  guard; a concurrent attempt 409s). No cross-seam transaction: a write
  failure mid-replay leaves a partial restore that the non-empty guard
  refuses to merge into — wipe the target and restore again.
- No new MCP/LangChain tool: like export and the api-key admin surface,
  restore is operator-only and never agent-facing. The OpenAPI spec
  gained the route (the drift test covers it; its probe POSTs `{}` and
  gets the 400 verification verdict). `initialize` now reports server
  version 0.64.0 (`src/mcp.ts`, `package.json`,
  `langchain_rvn/pyproject.toml`); README route table gained the row
  and the "Store backup export" section is now "Store backup export &
  restore". The mcp-smoke and mcp-auth version assertions moved to
  0.64.0.
- New checks: `pnpm test:backup` extended (now 43 checks — restore
  units: fresh store has no blockers, a restored store re-exports
  byte-identically at the same exportedAtMs (same checksum), an append
  chains from the restored head, a second restore refuses as non-empty
  naming blockers, a tampered document writes nothing and the corrected
  restore still lands, a resealed document with duplicate key ids is
  caught by shape validation with the target untouched, a customized
  default policy blocks; a booted-API leg — invalid document 400s
  without polluting the fresh store, the export restores with
  `BACKUP_RESTORED` chaining onto the restored head, intent history and
  policy allowlist live, re-restore 409s; auth-on legs — keyless 401,
  per-agent key 403, operator restore into the used store 409s, and a
  restore-first leg on a fresh auth-on API where the restored per-agent
  key then authenticates for its own agent), plus an audit-restore
  refusal check in `pnpm test:store` (both backends). `pnpm build`
  clean, `pnpm demo` green (ALLOW/DENY/REQUIRE_APPROVAL → approve, audit
  chain valid), `pnpm mcp-smoke` all green (164 checks), all 47
  `demo/*-test.ts` suites swept individually, exit 0 each, plus
  `pnpm test:langchain` ALL GREEN (112 PASS).
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`, `node_modules/.bin/tsx`,
  plus a fresh venv Python with langchain-core for the adapter test);
  `package.json` scripts are unchanged in content. No local Postgres on
  this VM, so the Postgres live legs (including the new audit-restore
  replay) were skipped, as in recent sessions; the replay follows the
  append path's advisory lock and partition DDL, and the memory leg plus
  the store suite's shared refusal assertion cover the semantics. The
  slice needs no migration.
- The store backup item is complete; the backlog still holds six items,
  so none were appended. The next top item is policy change impact
  preview.
## 2026-12-17 — v0.63.0 (Store backup export, slice 1 — item partial)

- Store backup export: moving hosts no longer means hand-copying
  tables. New `GET /v1/admin/backup/export` (operator key only via the
  existing admin gate) returns one sealed JSON document from new
  `src/store/backup.ts` — policies plus superseded history,
  intents/decisions, issue-ledger spends (decimal strings, never
  floats), the retained audit chain with its verification proof
  (anchor prevHash, head hash, seq range, broken seq), rate-limit
  buckets, API-key records (hashes included, so a restore keeps issued
  keys working — treat the document like a secret), wallet addresses,
  and webhook dead letters (pending and resolved) — with per-section
  counts and a SHA-256 checksum over the canonical (key-sorted) JSON.
  `verifyBackup()` recomputes checksum, chain, proof header, and
  counts without trusting the document, so a truncated or edited file
  is detectable before a restore ever trusts it; malformed input is
  simply invalid, never a throw. New uncapped `all()` enumeration
  seams on policies/history, intents, ledger, wallets, and dead
  letters on both backends (no migration — every table already carries
  the fields). The export is audited as `BACKUP_EXPORTED` (new audit
  kind) after the snapshot is built, so the document never contains
  its own export entry and the next export proves the prior one.
  Archived audit slices are not included — they live in their archive
  files and the proof's prevHash names where the retained chain
  starts. Reads are sequential across seams, not one cross-table
  transaction: quiesce writes for an exact cut.
- No new MCP/LangChain tool: like the api-key admin surface, backup
  export is operator-only and never agent-facing (it carries key
  hashes). The OpenAPI spec gained the route plus a `StoreBackup`
  schema (the drift test covers them). `initialize` now reports server
  version 0.63.0 (`src/mcp.ts`, `package.json`,
  `langchain_rvn/pyproject.toml`); README route table gained the row
  and a new "Store backup export" section documents the semantics.
  The mcp-smoke and mcp-auth version assertions moved to 0.63.0.
- New checks: `pnpm test:backup` (`demo/backup-test.ts`, 22 checks —
  seeded MemoryStore units: every seam with counts, decimal-string
  ledger, key hash + scopes, chain proof, round-trip verification,
  canonical-JSON order independence, tamper detection for an edited
  policy / dropped audit entry / forged count, malformed documents,
  empty-store proof nulls; a booted-API integration — issue + key
  issue, export verifies and carries intent/ledger/hash, excludes its
  own BACKUP_EXPORTED entry while the next export includes it, live
  chain valid; plus an auth-on leg — keyless 401, per-agent key 403,
  operator exports), and new `all()` enumeration checks in
  `pnpm test:store` (both backends). `pnpm build` clean, `pnpm demo`
  green (ALLOW/DENY/REQUIRE_APPROVAL → approve, audit chain valid),
  `pnpm mcp-smoke` all green, all 47 `demo/*-test.ts` suites swept
  individually, exit 0 each, plus `pnpm test:langchain` ALL GREEN.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:backup` script. No
  local Postgres on this VM, so the Postgres live legs (including the
  new `all()` queries) were skipped, as in recent sessions; the
  queries follow the existing list patterns and the memory leg plus
  the store suite's shared assertions cover the semantics. The slice
  needs no migration.
- Remainder of the store backup item: restore-into-empty-store —
  verify the document, refuse a non-empty target, replay every seam,
  audit the restore. That is the next top slice.
## 2026-12-16 — v0.62.0 (Approver activity stats, item complete)

- Approver activity stats: who resolved what is now one read instead
  of an audit-log scrape. New `GET /v1/approvers/stats?windowHours=`
  (default 24, clamped 1..168 like the anomaly stats) reports
  per-approver approvals, denies, quorum contributions, median
  time-to-resolve, and last activity over the window, busiest first
  (total desc, then name), with window totals — so an operator can
  see whether approval duty is balanced or one person is the
  bottleneck. New pure `computeApproverStats()` in
  `src/ops/approver-stats.ts` aggregates the retained audit chain at
  request time, like the ops metrics: an APPROVAL entry is one
  recorded approval (a repeat quorum tap and a non-roster rejection
  write no entry, so neither inflates a count), a DENIAL entry is one
  owner deny, and an APPROVAL carrying `approvalsRequired > 1` is
  additionally a quorum contribution. Archived slices are not counted
  — once retention pruning removes entries, those resolutions leave
  the stats — and `audit.entries` says how much chain the counts
  cover. Time-to-resolve runs from the hold's DECISION
  (REQUIRE_APPROVAL) entry to the resolution, with the hold lookup
  spanning the whole retained chain so a hold raised before the
  window but resolved inside it still contributes its full duration;
  a resolution whose hold entry was pruned counts toward totals but
  contributes no duration sample (median null when an approver has
  none), and malformed approver detail counts under `unknown`. Same
  auth treatment and read purity as `/v1/metrics` — operator-wide,
  not agent-scoped; a read-scope key when auth is on, polling writes
  nothing.
- New `get_approver_stats` MCP tool (40 MCP tools) and LangChain
  client method + tool (42 tools), keeping the "adapters cover every
  route" invariant, and the OpenAPI spec gained the route plus
  `ApproverStats` / `ApproverActivity` schemas (the drift test covers
  them). `initialize` now reports server version 0.62.0 (`src/mcp.ts`,
  `package.json`, `langchain_rvn/pyproject.toml`); README route table
  gained the row and a new "Approver activity stats" section
  documents the semantics. The mcp-smoke and mcp-auth version
  assertions moved to 0.62.0 with it.
- New checks: `pnpm test:approver-stats`
  (`demo/approver-stats-test.ts`, 29 checks — units: empty chain,
  per-approver counts incl. quorum contributions, odd/even medians,
  window filtering with a pre-window hold still contributing its
  duration, pruned-hold counting without a sample, malformed approver
  under `unknown`, busiest-first ordering with the name tie-break;
  a booted-API integration — alice approves a hold, bob denies one,
  both approve a 2-of-2 quorum hold with alice's repeat tap counted
  once, stats/totals/medians/last-activity asserted, windowHours
  clamp + 168 accepted, read purity, chain valid; plus an auth-on
  leg — keyless 401, read-scope key reads, write-only key 403s), a
  new MCP smoke section (39; 164 checks, all green against a fresh
  API), and `pnpm test:langchain` (42 tools, client + tool stats
  shape; 112 PASS). `pnpm build` clean, `pnpm demo` green
  (ALLOW/DENY/REQUIRE_APPROVAL → approve, audit chain valid), and all
  46 `demo/*-test.ts` suites swept individually, exit 0 each.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:approver-stats`
  script. No local Postgres on this VM, so the Postgres live legs
  were skipped, as in recent sessions; the slice needs no migration
  and reads through the existing `audit.all()` seam.
- The approver activity stats item is complete; the backlog was down
  to two items, so five new items were appended to ROADMAP.md from
  real product needs: webhook test ping + payload versioning,
  per-agent webhook filtering, archive verification CLI, approval
  escalation to a fallback approver, and a TypeScript client SDK.
  The next top item is store backup export.
## 2026-12-15 — v0.61.0 (Scheduled dead-letter auto-replay, item complete)

- Scheduled dead-letter auto-replay: a webhook endpoint that recovers
  at 3am no longer waits for an operator. New
  `src/webhooks/auto-replay.ts` — an opt-in sweep enabled only when
  `RVN_WEBHOOK_AUTO_REPLAY_INTERVAL_MS` is set to a valid interval
  (1000..3600000; unset, zero, or malformed disables it, so a typo
  never silently enables or retimes background resends). Each sweep
  replays pending letters oldest-first through the exact same
  `replayDeadLetter` path as the manual routes — same stored payload,
  same `x-rvn-replay` header, same current-secret signing, audited as
  `WEBHOOK_DELIVERY` / `WEBHOOK_DELIVERY_FAILED` with `replay: true`
  plus an `autoReplay: true` marker so an operator can tell who (or
  what) resent it, and metrics count the recovery like any replay.
  Guards against hammering a still-down endpoint: a per-letter
  cooldown (`RVN_WEBHOOK_AUTO_REPLAY_COOLDOWN_MS`, default 300000,
  counted from creation or the last replay, whichever is later), one
  probe per down endpoint per sweep (after a letter to an endpoint
  fails, that endpoint's remaining letters are skipped for the sweep
  with their cooldowns untouched), a batch limit
  (`RVN_WEBHOOK_AUTO_REPLAY_BATCH_LIMIT`, default 50, max 200 —
  ineligible letters never consume it, so a cooling-down or too-old
  queue head cannot starve eligible letters behind it), and a max age
  (`RVN_WEBHOOK_AUTO_REPLAY_MAX_AGE_MS`, default 604800000 = 7 days)
  past which a letter is left pending for manual replay instead of
  being resent automatically — auto-replay never drops a letter.
  Sweeps never overlap (a slow sweep skips the next tick), run once at
  boot so letters persisted before a restart are picked up subject to
  the same cooldown, and examine up to the store's 500-letter pending
  window. `/v1/health` reports the config under
  `webhooks.autoReplay`; `.env.example` documents the knobs.
- No new route or tool: the sweep is server-side over the v0.58.0
  dead-letter surface, so the OpenAPI spec is unchanged (the drift
  test covers it) and the MCP/LangChain counts are unchanged.
  `initialize` now reports server version 0.61.0 (`src/mcp.ts`,
  `package.json`, `langchain_rvn/pyproject.toml`); README "Webhooks"
  section gained the auto-replay paragraph. The mcp-smoke and
  mcp-auth version assertions moved to 0.61.0 with it.
- New checks: `pnpm test:auto-replay` (`demo/auto-replay-test.ts`, 31
  checks — config units: unset/zero/negative/too-small/too-large/
  malformed intervals all disable, defaults fill the other knobs,
  malformed knobs fall back while the sweep stays enabled; eligibility
  boundaries: cooldown from creation and from last replay, inclusive
  cooldown and max-age boundaries, resolved never eligible; sweep
  units: oldest-first under the batch limit with skip accounting, one
  probe per down endpoint while other endpoints still replay, a
  throwing replay counted as a failure without aborting, empty sweep;
  plus a booted-API leg whose stub receiver starts down — health
  reports the config, an ALLOW issue dead-letters decided+executed,
  only the oldest letter is probed while down, both letters resolve
  by auto-replay alone once the receiver recovers with stored
  payloads unchanged and audit entries marked `autoReplay`, chain
  valid — and a second API without the interval reporting the sweep
  disabled). `pnpm build` clean, `pnpm demo` green
  (ALLOW/DENY/REQUIRE_APPROVAL → approve, audit chain valid),
  `pnpm mcp-smoke` all green (161 checks, fresh API), and all 45
  `demo/*-test.ts` suites swept individually, exit 0 each, plus
  `pnpm test:langchain` ALL GREEN.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:auto-replay` script.
  No local Postgres on this VM, so the Postgres live legs were
  skipped, as in recent sessions; the slice needs no migration and
  reads pending letters through the existing `deadLetters.pending`
  seam. One harness note: the first mcp-smoke run failed only the two
  hardcoded version assertions (still 0.60.0), and the immediate
  re-run against the same API failed on rate-limit/funding state the
  first run had spent — both harness issues, green against a fresh
  API with the assertions updated.
- The scheduled dead-letter auto-replay item is complete; the backlog
  still holds three items, so none were appended. The next top item
  is approver activity stats.
## 2026-12-14 — v0.60.0 (Operator CLI dead letters, item complete)

- Operator CLI dead letters: recovering a missed webhook is now
  one-liners like the rest of the operator surface, instead of
  hand-rolled curl against the v0.58.0 dead-letter routes. New
  `dead-letters [--resolved] [--limit n]` — pending letters newest
  first (`--resolved` also shows letters a replay already landed,
  `--limit` default 50, max 500), each row naming the event, endpoint,
  agent, intent, attempts, replay count, how long it has been pending
  (or when it resolved), and the last error, with the pending total in
  the header; an empty list says so plainly. New `replay <id>` —
  re-sends one letter's stored payload: a landed replay prints the
  event, endpoint and attempt count (exit 0), a still-refusing endpoint
  is exit 1 with the server's error, attempts, and still-pending named,
  an unknown id is 404, an already-resolved letter is 409 (never
  duplicated), and another agent's letter under a per-agent key
  surfaces the server's 403. New `replay --all [--limit n]` —
  batch-drains pending letters oldest first (limit max 200, validated
  client-side), prints a `replayed N: X delivered, Y failed, Z pending`
  summary (with a more-may-remain hint) plus one delivered/FAILED line
  per letter, and exits 1 when any letter failed so a script can tell a
  clean drain from a partial one; nothing pending says so, exit 0.
  `--json` prints the raw API response for all three forms (a partial
  batch still exits 1). Usage errors — an id together with `--all`,
  `--limit` on a single replay, a batch limit over 200, stray
  positionals — are exit 2 before any request is sent; the API key
  rides the existing Bearer transport and is never printed.
- No new route or tool: the CLI is a client of the existing REST
  surface, so the OpenAPI spec is unchanged (the drift test covers it).
  `initialize` now reports server version 0.60.0 (`src/mcp.ts`,
  `package.json`, `langchain_rvn/pyproject.toml`); README "Operator
  CLI" section gained the dead-letter commands.
- New checks: `pnpm test:cli` extended (now 139 checks — fake-transport
  units: listing shape/query/empty states/--json/401, single replay
  200/502/404/409/403, batch clean/partial/empty/more-may-remain with
  exit codes, and every usage error; plus a booted-API leg whose
  webhook endpoint starts down — an ALLOW issue persists
  decided+executed letters, the CLI lists them, a single replay fails
  while down, an unknown id 404s, a stub receiver then lets
  `replay --all` drain both letters, `--resolved` lists them, a
  re-replay 409s, and an empty `--all` exits 0 — and auth-on keyless
  dead-letters/replay 401s with an operator-key listing). `pnpm build`
  clean, `pnpm demo` green (ALLOW/DENY/REQUIRE_APPROVAL → approve, audit
  chain valid), `pnpm mcp-smoke` all green, and all 44 `demo/*-test.ts`
  suites swept individually, exit 0 each, plus `pnpm test:langchain`
  ALL GREEN.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content. No local Postgres on this VM, so the Postgres
  live legs were skipped, as in recent sessions; the slice needs no
  migration and touches no server code beyond the version strings.
- The operator CLI dead-letters item is complete; the backlog still
  holds four items, so none were appended. The next top item is
  scheduled dead-letter auto-replay.
## 2026-12-13 — v0.59.0 (Intent history query, item complete)

- Intent history query: `GET /v1/intents` lists past intents with
  their stored decisions, newest first, so "what did this agent do
  yesterday" is one read instead of an audit-log scrape. Filters
  combine (AND): `agentId`, `kind` (intent kind), `decision` (`ALLOW`
  / `REQUIRE_APPROVAL` / `DENY` — the stored decision's kind, so a
  hold later approved reads ALLOW and a denied hold reads DENY),
  `since` / `until` (inclusive bounds on the intent's
  `requestedAtMs`, each either epoch ms or an ISO 8601 date/time), and
  `limit` (default 50, max 500; larger values clamp, like the
  dead-letter list). An unknown kind/decision, an unparseable
  since/until (the ISO shape is checked before `Date.parse`, so loose
  strings it happens to accept stay 400s), a since after until, an
  empty or repeated parameter, or a non-positive/non-integer limit is
  a 400 — a typo'd filter never silently widens the result. The
  response is `{ intents, count }`, each row an `{ intent, decision }`
  pair. New `IntentStore.query()` seam (`IntentQuery` /
  `IntentHistoryEntry` in `src/store/types.ts`) on both backends:
  memory filter/sort and a Postgres `LEFT JOIN` with bound parameters
  (filters are never interpolated), identical ordering
  (`requestedAtMs` desc, intent id desc on ties); an intent stored
  without a decision (the submit path always stores one) lists
  without one and never matches a decision filter. No migration — the
  intents/decisions JSONB already carries every filtered field.
  Read-only: listing writes nothing and never touches the audit
  chain. Under auth a per-agent key queries only its own agent
  (omitted `agentId` defaults to it; naming another agent is a 403
  audited as `AUTH_FAILED` with reason `agent_mismatch`, like the
  other agent bindings), the operator (and auth-off) may query any
  agent or all of them by omitting `agentId`, and the method scope
  gate makes it a read-scope route.
- New `list_intents` MCP tool (39 MCP tools — the MCP surface has no
  `get_asset` / `create_wallet`, which is why it trails the LangChain
  count) and LangChain client method + tool (41 tools), keeping the
  "adapters cover every route" invariant, and the OpenAPI spec gained
  the route plus an `IntentHistoryEntry` schema (the drift test covers
  them). `initialize` now reports server version 0.59.0
  (`src/mcp.ts`, `package.json`, `langchain_rvn/pyproject.toml`);
  README route table gained the row and a new "Intent history"
  section documents the filters.
- New checks: `pnpm test:intent-history`
  (`demo/intent-history-test.ts`, 86 checks — store-seam units:
  empty store, newest-first with the id tie-break, stored decisions,
  the decision-less row, agent/kind/decision filters, AND
  combinations, inclusive since/until windows, limit cap/clamp and
  the 50-row default against 60 seeded intents; a booted-API
  integration seeding ALLOW / DENY / REQUIRE_APPROVAL intents for two
  agents and querying every filter and combination, epoch-ms and ISO
  8601 bounds (incl. date-only), limit, 17 bad-query 400s, read
  purity — the audit chain does not move, the hold stays pending;
  plus an auth-on leg — keyless 401, omitted agentId defaults to the
  key's agent, foreign agent 403 audited as `AUTH_FAILED`
  agent_mismatch, operator sees all / may name any, read-scope key
  allowed, write-only key 403, bad filter still 400), intent-query
  checks in `pnpm test:store` (both backends; 74 PASS on the memory
  leg), a new MCP smoke section (38; 161 checks, all green), and
  `pnpm test:langchain` (41 tools, client + tool history shape,
  unknown kind/decision error shapes; 110 PASS). `pnpm build` clean,
  `pnpm demo` green (ALLOW/DENY/REQUIRE_APPROVAL → approve, audit
  chain valid), and all 44 `demo/*-test.ts` suites swept
  individually, exit 0 each.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:intent-history`
  script. No local Postgres on this VM, so the Postgres live legs
  (including the new `query()` LEFT JOIN) were skipped, as in recent
  sessions; the query follows the existing pending/history patterns
  with bound parameters only, and the memory leg plus the store
  suite's shared assertions cover the semantics. The slice needs no
  migration.
- The intent history query item is complete; the backlog still holds
  five items, so none were appended. The next top item is operator
  CLI dead letters.
## 2026-12-12 — v0.58.0 (Webhook dead-letter replay, item complete)

- Webhook dead-letter replay: a delivery that exhausts its retries is
  persisted instead of vanishing, so a missed decision or execution
  event can be recovered once the endpoint is back — without re-running
  the intent that produced it. `WebhookDispatcher.deliverDetailed` now
  returns each failure's exact payload, attempt count and last error
  (a sender that throws is retried like an HTTP failure and its message
  recorded — previously it aborted that endpoint's retries; `deliver()`
  still rethrows after retries). The server stores the failure via the
  new `deadLetters` seam on the `Store` interface
  (`src/webhooks/dead-letter.ts`; memory backend plus Postgres over
  migration `0008_webhook_dead_letters`, payload as JSONB, pending =
  `resolved_at_ms IS NULL`) before auditing `WEBHOOK_DELIVERY_FAILED`
  with the `deadLetterId`; a failed persist is logged and the audit
  entry still lands. New routes: `GET /v1/webhooks/dead-letters`
  (pending newest first, `?includeResolved=true` also shows recovered
  letters, `?limit=` default 50 max 500), `POST
  /v1/webhooks/dead-letters/:id/replay` (re-sends the stored payload
  unchanged — same atMs — with an `x-rvn-replay: 1` header, signed with
  the endpoint's current secret/retry config when it is still
  configured and unsigned when it is not; 404 unknown, 409 already
  resolved so a landed event is never duplicated, 502 while the
  endpoint still refuses with attempts/replayCount/lastError updated),
  and `POST /v1/webhooks/dead-letters/replay` (batch drain, oldest
  first, limit default 50 max 200, `moreMayRemain`, always 200 with
  per-letter results). Replays audit as WEBHOOK_DELIVERY /
  WEBHOOK_DELIVERY_FAILED with `replay: true` and the letter id, so
  metrics count the recovery; `/v1/health` reports
  `webhooks.deadLetters` (pending count, best-effort). Under auth a
  per-agent key lists and replays only its own agent's letters (403
  otherwise, audited), and the read/write scope gate applies by method
  as everywhere else.
- New `list_dead_letters` / `replay_dead_letter` /
  `replay_dead_letters` MCP tools and LangChain client methods + tools
  (40 tools now), keeping the "adapters cover every route" invariant,
  and the OpenAPI spec gained the three routes plus `WebhookPayload` /
  `WebhookDeadLetter` schemas (the drift test covers them).
  `initialize` now reports server version 0.58.0 (`src/mcp.ts`,
  `package.json`, `langchain_rvn/pyproject.toml`); README route table
  gained the rows and the Webhooks section gained the replay flow.
- New checks: `pnpm test:dead-letters` (`demo/dead-letter-test.ts`, 47
  checks — dispatcher failure-record and replay units incl. throwing
  senders, unconfigured-endpoint replay, and signature/header proofs;
  memory-seam units; and booted-API integrations against a stub
  receiver that starts down: ALLOW issue persists decided+executed
  letters, health/audit name them, replay-while-down 502s and
  accumulates attempts, recovery replay lands the stored payload
  unchanged and resolves, re-replay 409s, unknown 404s, batch drain,
  includeResolved, replay audit entries, plus an auth-on leg —
  per-agent visibility, foreign-replay 403, read-only-key 403, keyless
  401, owner replay), dead-letter checks in `pnpm test:store` (both
  backends), migration/partition test updates for 0008, a new MCP
  smoke section (37), and `pnpm test:langchain` (40 tools, client +
  tool dead-letter shape). `pnpm build` clean, `pnpm demo` green
  (ALLOW/DENY/REQUIRE_APPROVAL → approve, audit chain valid),
  `pnpm mcp-smoke` all green, and all 43 `demo/*-test.ts` suites swept
  individually, exit 0 each.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`, `node_modules/.bin/tsx`,
  plus a fresh venv Python with langchain-core for the adapter test);
  `package.json` scripts are unchanged in content apart from the new
  `test:dead-letters` script. No local Postgres on this VM, so the
  Postgres live legs (including the new 0008 table and the Postgres
  dead-letter seam) were skipped, as in recent sessions; the migration
  and seam follow the existing api_keys/wallets patterns and the fake-
  pool migration runner covers 0008's apply/record path.
- The webhook dead-letter replay item is complete; the backlog was down
  to one item, so five new items were appended to ROADMAP.md from real
  product needs: operator CLI dead letters, scheduled dead-letter
  auto-replay, approver activity stats, store backup export, and
  policy change impact preview. The next top item is the intent
  history query.

## 2026-12-11 — v0.57.0 (Restricted-transfer tag enforcement, item complete)

- Restricted-transfer tag enforcement: the verifier string recorded at
  restricted issuance (v0.55.0) is now enforced on transfer, so the
  restriction is no longer advisory. New
  `src/policy/restricted-tags.ts` — `evaluateVerifierString()` (the
  boolean grammar over `#QUALIFIER` tags: `&` / `|` / `!` /
  parentheses, `&` binding tighter than `|`; an empty verifier is
  satisfied, a malformed one returns null), `qualifiersInVerifier()`,
  `checkRestrictedTags()` (read-only `getAssetData` +
  `listTagsForAddress`; an unknown asset, a node error, or a malformed
  verifier is `satisfied: null` — unknown, never a denial — exactly
  like the funding check's `funded: null`), and
  `applyRestrictedTagCheck()`. The gate sits in the same position as
  funding — after it, only while the decision is still ALLOW, only for
  `transfer_asset` intents with a `$`-prefixed name: a destination
  whose qualifier tags do not satisfy the verifier becomes a 403 DENY
  (`DESTINATION_MISSING_QUALIFIER_TAG`) with a `tagCheck` object
  (verifier, required qualifiers, destination tags) instead of
  executing — nothing moves, no `EXECUTION_FAILED`, approve 409s.
  `simulate` reports the same verdict with zero side effects (an
  unfunded restricted transfer still DENYs on funding first, with no
  `tagCheck`), and held restricted transfers are re-checked at
  approval time: an untagged hold, or a tag removed while the hold
  waited, ends as a 403 DENY audited with `atApproval: true` and the
  `intent.denied` webhook, mirroring the funding/IPFS approval gates.
  The asset-name pattern is now applied to the name after the leading
  `$` for transfers too (like freeze/issue-restricted), so the default
  pattern matches the remainder and does not block a restricted
  transfer by itself — the tag gate decides instead. The real client
  now maps ravend's `verifier_string` onto `AssetInfo.verifierString`
  in `getAssetData` / `listAssets`; it was previously dropped, so on a
  live node the gate would have read no verifier and enforced nothing.
- No new route or tool: the MCP `transfer_asset` / `simulate_intent` /
  `approve_intent` and LangChain client/tool descriptions now name the
  gate (37 tools, count unchanged), and the OpenAPI spec gained the
  reason code plus a `RestrictedTagCheck` schema referenced from
  simulate and `SubmitResult` (the drift test's expected-code list
  updated). `initialize` now reports server version 0.57.0
  (`src/mcp.ts`, `package.json`, `langchain_rvn/pyproject.toml`);
  README transfer row updated and the "Restricted assets" section
  gained the enforcement paragraph.
- New checks: `pnpm test:restricted-transfer`
  (`demo/restricted-transfer-test.ts`, 80 checks — evaluator units
  incl. AND/OR/NOT/parens/precedence/sub-qualifier/case/malformed,
  stub-node degradation units, the stubbed-fetch real-client
  `verifier_string` mapping, and a booted-API integration under the
  default name pattern: simulate DENY/ALLOW with `tagCheck` and zero
  side effects, untagged and partial-tag 403s with audit proof and
  approve-409, tagged execution, OR/NOT/empty verifiers, a plain asset
  untouched with no `tagCheck`, funding-first on an unknown restricted
  asset, and both approval-time re-checks — untagged hold and
  tag-removed-while-waiting), a new MCP smoke section (36), and
  `pnpm test:langchain` (37 tools, client + tool restricted-transfer
  shape; the tag-check holder expectations updated since the agent's
  own address holds `#KYC` again by then). `pnpm demo`,
  `pnpm mcp-smoke`, and every `test:*` suite still green (all 42
  `demo/*-test.ts` files swept individually, exit 0 each).
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:restricted-transfer`
  script. No local Postgres on this VM, so the Postgres live legs were
  skipped (as in recent sessions); the slice needs no migration. The
  real-node `verifier_string` mapping is implemented against the
  documented `getassetdata` shape and is NOT verified against a live
  ravend (no live node here) — the mock leg and the stubbed-fetch unit
  are what the suite exercises. One harness note: the first MCP smoke
  run failed only the new simulate check — a simulate DENY surfaces as
  `isError` through MCP, so the check asserts `!ok` with the DENY
  payload; re-run against a fresh API green, no product code at fault.
- The restricted-transfer item is complete; the next top item is
  webhook dead-letter replay.

## 2026-12-10 — v0.56.0 (Qualifier asset issuance, item complete)

- Qualifier asset issuance: `POST /v1/assets/issue-qualifier` mints
  a `#`-prefixed qualifier asset through the policy-gated flow, so a
  qualifier asset no longer has to come into being outside it (the
  mock's addtag accepted any well-formed `#NAME` as an existing
  qualifier from v0.50.0 only because no route existed to create one).
  New `issueQualifierAsset` on the node seam — the mock enforces the
  `#` shape (exactly one leading `#`, slash-separated segments of
  3..30 asset-alphabet chars) and the 1000 RVN qualifier issuance fee
  plus the estimated miner fee; the real client calls ravend's
  `issuequalifierasset` with the positional params (wallet RPC, like
  issue). New `issue_qualifier` intent kind, evaluated exactly like an
  issue (per-op cap, shared 24h issue budget, approval threshold,
  allowlist, name pattern applied after the leading `#`, issue quorum
  threshold, per-kind rate-limit bucket). Extra params
  (`units`/`reissuable`/`ipfsHash`) are captured on `execParams` and
  replayed at approval time, exactly like issue/reissue. The issued
  qualifier is recorded in the mock's qualifier set (chain-global, like
  restricted-ness on `AssetInfo`), so `GET /v1/assets/:name` and the
  tag-check reads can see it. The v0.50.0 deferral is closed in the
  same slice: the mock's `addTag` / `removeTag` now enforce that the
  qualifier asset was actually issued (an unissued qualifier fails with
  `unknown qualifier`), so tag assignment has something real to assign
  — the tag-assign, MCP smoke, and LangChain suites issue their
  qualifiers first now. `simulate` accepts `op: 'qualifier'`, and the
  funding gate covers the 1000 RVN fee + 5000 sat miner fee
  (100,000,005,000 sat total at the default fee rate).
- No new route or tool beyond the issuance verb itself: new
  `issue_qualifier_asset` MCP tool and LangChain client method + tool
  (37 tools now), keeping the "adapters cover every route" invariant,
  and the OpenAPI spec gained the route plus `op: 'qualifier'` and the
  new intent kind (the drift test covers them). `initialize` now
  reports server version 0.56.0 (`src/mcp.ts`, `package.json`,
  `langchain_rvn/pyproject.toml`); README route table gained the row
  and a new "Qualifier assets" section now covers issuance.
- New checks: `pnpm test:qualifier-issue`
  (`demo/qualifier-issue-test.ts`, 108 checks — qualifier-name shape
  units, mock units incl. the exact 100,000,005,000 sat fee debit and
  the 0-RVN throw leaving no qualifier, stubbed-fetch real-client units
  proving the `issuequalifierasset` params, and booted-API integrations
  — ALLOW + qualifier recorded + add-tag of the issued qualifier,
  add-tag of an unissued qualifier 502s, duplicate 502, bad bodies,
  hold → approve replays the params, deny, threshold hold, blocked
  dest, issue cap, budget consumption, per-kind 429, simulate
  zero-side-effect proofs with the 100000005000 sat funding
  requirement, and a 0-RVN API proving the funding DENY on submit and
  in simulate), a new MCP smoke section (8 checks, plus 1 new check in
  the tag-assign section), `pnpm test:tag-assign` extended (now 125
  checks), and `pnpm test:langchain` (37 tools, client + tool qualifier
  shape). `pnpm demo`, `pnpm mcp-smoke`,
  `pnpm test:approvals`, `pnpm test:telegram-callback`,
  `pnpm test:simulate`, `pnpm test:reissue`, `pnpm test:subasset`,
  `pnpm test:unique`, `pnpm test:presets`, `pnpm test:anomaly`,
  `pnpm test:store`, `pnpm test:archive`, `pnpm test:migrations`,
  `pnpm test:partition`, `pnpm test:webhooks`,
  `pnpm test:ratelimit`, `pnpm test:metrics`,
  `pnpm test:prometheus`, `pnpm test:quorum`, `pnpm test:auth`,
  `pnpm test:mcp-auth`, `pnpm test:openapi`, `pnpm test:docs`,
  `pnpm test:hold-aging`, `pnpm test:policy-history`,
  `pnpm test:funding`, `pnpm test:funding-gate`,
  `pnpm test:miner-fee`, `pnpm test:wallet`,
  `pnpm test:guardrail`, `pnpm test:wallets`,
  `pnpm test:per-address-assets`, `pnpm test:agent-wallets`,
  `pnpm test:hold-expiry`, `pnpm test:registry`,
  `pnpm test:freeze`, `pnpm test:unfreeze`,
  `pnpm test:tag-check`, `pnpm test:tag-assign`,
  `pnpm test:cli`, `pnpm test:langchain` still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:qualifier-issue`
  script. No local Postgres on this VM, so the Postgres live legs were
  skipped (as in recent sessions); the slice needs no migration. The
  real-node `issuequalifierasset` path is implemented against the
  documented RPC shape and is NOT verified against a live ravend (no
  live node here) — the mock leg and the stubbed-fetch units are what
  the suite exercises. One harness note: the sweep loop's final-line
  grep missed sixteen suites' verdict lines (they print "all checks
  passed", not "all green") — all sixteen were re-run individually and
  confirmed green with exit 0.
- One doc correction found while testing: the qualifier-tags README and
  the tag-assign test claimed the default pattern rejects `#`, but
  `nameMatchesPattern` strips the leading `#` before testing (like `$`
  for restricted assets), so the default pattern matches the remainder
  and never blocked an assignment — the claim was never tested. The
  README and the test comments now state the accurate semantics.
- The qualifier-assets item is complete; the next top item is
  restricted-transfer tag enforcement.

## 2026-12-09 — v0.55.0 (Restricted-asset issuance, item complete)

- Restricted-asset issuance: `POST /v1/assets/issue-restricted` mints
  a `$`-prefixed restricted asset with a verifier string through the
  policy-gated flow, so a restricted asset no longer has to come into
  being outside it (the mock's plain-issue `$` stand-in from v0.47.0
  only ever recorded the name). New `issueRestrictedAsset` on the node
  seam — the mock enforces the `$` shape (exactly one leading `$`,
  slash-separated segments), the verifier-string grammar (a boolean
  expression over `#QUALIFIER` tags — `&`, `|`, `!`, parentheses;
  empty means no tag restriction), and the 100 RVN restricted
  issuance fee plus the estimated miner fee; the real client calls
  ravend's `issuerestrictedasset` with the positional params (wallet
  RPC, like issue). New `issue_restricted` intent kind, evaluated
  exactly like an issue (per-op cap, shared 24h issue budget,
  approval threshold, allowlist, name pattern applied after the
  leading `$`, issue quorum threshold, per-kind rate-limit bucket)
  except the verifier string is carried on `execParams` (uppercased,
  like qualifier names) and replayed at approval time — a held issue
  approves with the verifier it was submitted with. The issued asset
  is recorded in the restricted set with its verifier string on
  `AssetInfo` (`GET /v1/assets/:name` shows it), so it can be frozen
  and unfrozen like any restricted asset. `simulate` accepts
  `op: 'restricted'` (the verifier rides along, never validated there
  — the node validates it at execution, like an unknown sub-asset
  parent), and the funding gate covers the 100 RVN fee + 5000 sat
  miner fee (10,000,005,000 sat total at the default fee rate).
- No new route or tool beyond the issuance verb itself: new
  `issue_restricted_asset` MCP tool and LangChain client method + tool
  (36 tools now), keeping the "adapters cover every route" invariant,
  and the OpenAPI spec gained the route plus `op: 'restricted'` and the
  new intent kind (the drift test covers them). `initialize` now
  reports server version 0.55.0 (`src/mcp.ts`, `package.json`,
  `langchain_rvn/pyproject.toml`); README route table gained the row
  and the "Restricted assets" section now covers issuance.
- New checks: `pnpm test:restricted-issue`
  (`demo/restricted-issue-test.ts`, 106 checks — verifier-grammar
  units, mock units incl. the exact 10,000,005,000 sat fee debit and
  the 0-RVN throw leaving no asset, stubbed-fetch real-client units
  proving the `issuerestrictedasset` params, and booted-API
  integrations — ALLOW + verifier recorded + freeze/unfreeze of the
  issued asset, duplicate/bad-verifier 502s, bad bodies, hold →
  approve replays the verifier, deny, threshold hold, blocked dest,
  issue cap, budget consumption, per-kind 429, simulate zero-side-
  effect proofs with the 10000005000 sat funding requirement, and a
  0-RVN API proving the funding DENY on submit and in simulate), a
  new MCP smoke section (34), and `pnpm test:langchain` (36 tools,
  client + tool restricted shape). `pnpm demo`, `pnpm mcp-smoke`,
  `pnpm test:approvals`, `pnpm test:telegram-callback`,
  `pnpm test:simulate`, `pnpm test:reissue`, `pnpm test:subasset`,
  `pnpm test:unique`, `pnpm test:presets`, `pnpm test:anomaly`,
  `pnpm test:store`, `pnpm test:archive`, `pnpm test:migrations`,
  `pnpm test:partition`, `pnpm test:webhooks`,
  `pnpm test:ratelimit`, `pnpm test:metrics`,
  `pnpm test:prometheus`, `pnpm test:quorum`, `pnpm test:auth`,
  `pnpm test:mcp-auth`, `pnpm test:openapi`, `pnpm test:docs`,
  `pnpm test:hold-aging`, `pnpm test:policy-history`,
  `pnpm test:funding`, `pnpm test:funding-gate`,
  `pnpm test:miner-fee`, `pnpm test:wallet`,
  `pnpm test:guardrail`, `pnpm test:wallets`,
  `pnpm test:per-address-assets`, `pnpm test:agent-wallets`,
  `pnpm test:hold-expiry`, `pnpm test:registry`,
  `pnpm test:freeze`, `pnpm test:unfreeze`,
  `pnpm test:tag-check`, `pnpm test:tag-assign`,
  `pnpm test:cli`, `pnpm test:langchain` still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:restricted-issue`
  script. No local Postgres on this VM, so the Postgres live legs were
  skipped (as in recent sessions); the slice needs no migration. The
  real-node `issuerestrictedasset` path is implemented against the
  documented RPC shape and is NOT verified against a live ravend (no
  live node here) — the mock leg and the stubbed-fetch units are what
  the suite exercises.
- One doc correction found while testing: the freeze/unfreeze README
  claimed the default pattern rejects `$`, but `nameMatchesPattern`
  strips the leading `$` before testing (like `#` for tags), so the
  default pattern matches the remainder and never blocked a freeze —
  the claim was never tested. The README now states the accurate
  semantics for restricted issuance and freeze (the same strip-first
  rule); the tag section carries the same loose wording and is left
  for a later slice.
- The restricted-assets item is complete; the next top item is
  qualifier asset issuance.

## 2026-12-08 — v0.54.0 (IPFS metadata re-check at approval time, slice 2 — item complete)

- IPFS metadata re-check at approval time: the submit-time gate never
  ran on a hold, so a held issue's hash was never verified — a hold
  raised while the gateway was down, or whose hash died / content
  changed while it waited, could have executed against a dead hash.
  `resolveApproval` now re-checks after the funding gate and before
  execution, in the same position and shape: only when a gateway is
  configured and the intent carries a hash (issue / sub-asset / unique
  via `execParams.ipfsHash`, reissue via `execParams.newIpfsHash`), a
  definitive failure (`verified: false`) ends the hold as a DENY
  carrying only the metadata reason code
  (`IPFS_METADATA_UNRESOLVABLE` / `IPFS_METADATA_MISMATCH`), audited as
  a DECISION with `atApproval: true`, announced with the `intent.denied`
  webhook, and answered 403 with the `metadata` object in the body — no
  asset created, no `EXECUTION_FAILED`. A gateway that still cannot
  answer (`verified: null`) leaves the approval untouched and execution
  is attempted, exactly like the funding gate's `funded: null`. The
  Telegram callback path shares `resolveApproval`, so a tap gets the
  same re-check; quorum holds are re-checked once, when the Nth
  approver triggers execution.
- No new route or tool: the MCP `approve_intent` and LangChain
  `approve_intent` descriptions now name the re-check, and the OpenAPI
  approve route does too (the drift test covers it). `initialize` now
  reports server version 0.54.0 (`src/mcp.ts`, `package.json`,
  `langchain_rvn/pyproject.toml`); README "IPFS metadata verification"
  section gained the approval-time re-check.
- New checks: `pnpm test:ipfs` extended (now 79 checks — 18 new: a held
  dead-hash issue is refused at approve time with the metadata object,
  the `atApproval: true` audit entry, no asset and no
  `EXECUTION_FAILED`, re-approve 409; a held resolving-hash issue
  approves and executes with the hash stored; a held issue whose gateway
  still 500s at approve time executes; a held issue whose content
  changed while it waited is refused with `IPFS_METADATA_MISMATCH`
  carrying the fetched sha256; a held reissue with a dead new hash is
  refused the same way and leaves the asset's hash unchanged).
  `pnpm demo`, `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:archive`, `pnpm test:migrations`,
  `pnpm test:partition`, `pnpm test:webhooks`,
  `pnpm test:ratelimit`, `pnpm test:metrics`,
  `pnpm test:prometheus`, `pnpm test:quorum`, `pnpm test:auth`,
  `pnpm test:mcp-auth`, `pnpm test:openapi`, `pnpm test:docs`,
  `pnpm test:hold-aging`, `pnpm test:policy-history`,
  `pnpm test:funding`, `pnpm test:funding-gate`,
  `pnpm test:miner-fee`, `pnpm test:wallet`,
  `pnpm test:guardrail`, `pnpm test:wallets`,
  `pnpm test:per-address-assets`, `pnpm test:agent-wallets`,
  `pnpm test:hold-expiry`, `pnpm test:registry`,
  `pnpm test:freeze`, `pnpm test:unfreeze`,
  `pnpm test:tag-check`, `pnpm test:tag-assign`,
  `pnpm test:cli`, `pnpm test:langchain` still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content. No local Postgres on this VM, so the Postgres
  live legs were skipped (as in recent sessions); the slice needs no
  migration. One harness note: the sweep loop's filename globs missed
  seven suites (`approval-notify`, `preset`, `migration`, `webhook`,
  `per-agent-wallet`, `per-address-asset`, `per-agent-ravend-wallet`
  for `approvals`/`presets`/`migrations`/`webhooks`/`wallets`/
  `per-address-assets`/`agent-wallets`) plus `funding`/`wallet`
  matching the wrong files — those suites failed the harness, not the
  product, and all passed on re-run with the correct names.
- The IPFS metadata verification item is complete; the backlog was empty
  after it, so five new items were appended to ROADMAP.md from real
  product needs: restricted-asset issuance, qualifier asset issuance,
  restricted-transfer tag enforcement, webhook dead-letter replay, and
  an intent history query endpoint. The next top item is
  restricted-asset issuance.

## 2026-12-07 — v0.53.0 (IPFS metadata verification, slice 1 — item partial)

- IPFS metadata verification: `ipfsHash` is no longer accepted blind
  when a gateway is configured. New `src/policy/ipfs.ts` —
  `ipfsConfigFromEnv()` (lenient: `RVN_IPFS_GATEWAY_URL` enables
  verification, http(s) only, trailing slash normalized;
  `RVN_IPFS_TIMEOUT_MS`, default 5000, clamped 100..60000;
  `RVN_IPFS_MAX_BYTES`, default 10 MiB, clamped 1 KiB..100 MiB;
  anything malformed falls back, never a startup crash),
  `ipfsHashFor()` (issue / sub-asset / unique read
  `execParams.ipfsHash`, reissue reads `execParams.newIpfsHash`, every
  other kind carries no hash), `checkIpfsMetadata()` (one gateway GET
  with an injectable fetcher; a 2xx verifies the hash resolves and
  SHA-256s the fetched bytes, a 404 fails as
  `IPFS_METADATA_UNRESOLVABLE`, a digest mismatch against the caller's
  `expectedSha256` fails as `IPFS_METADATA_MISMATCH`, and any other
  gateway status, timeout, network error, or over-large body degrades to
  `verified: null` — unknown, never a denial — exactly like the funding
  check's `funded: null`), and `applyIpfsMetadataCheck()` (a definitive
  failure flips an ALLOW into a DENY carrying only the metadata reason
  code). New optional `expectedSha256` on the intent's `execParams`
  (64 hex chars; a malformed value is a 400 on the issue / reissue /
  sub-asset / unique routes and on simulate). The gate sits in the same
  position as the funding gate: it runs in `submit()` after funding,
  only while the decision is still ALLOW and only when a gateway is
  configured and the intent carries a hash, before the decision is stored
  and audited, so the audit trail carries one DECISION entry with the
  final verdict (403 with the `metadata` object in the body); `simulate`
  runs it the same way after funding and reports the `metadata` object.
  `/v1/health` reports `ipfs: { enabled, gateway, timeoutMs }`.
- No new route or tool: the MCP `simulate_intent` / issue tools and the
  LangChain client methods + tools (35 tools — count unchanged) accept
  `ipfsHash` / `newIpfsHash` / `expectedSha256` and forward them, and the
  OpenAPI spec gained the two reason codes plus the `metadata` object on
  the simulate response (the drift test covers them). `initialize` now
  reports server version 0.53.0 (`src/mcp.ts`, `package.json`,
  `langchain_rvn/pyproject.toml`); README gained an "IPFS metadata
  verification" section.
- New checks: `pnpm test:ipfs` (`demo/ipfs-test.ts`, 61 checks — config
  parsing, hash extraction, sha256 validation, stub-fetcher check units
  incl. every degradation path, and booted-API integrations against a
  local stub gateway: simulate verdicts per path, zero side effects, the
  submit gate refusing a dead hash and executing a good one, the reissue
  mirror, and a gateway-less API executing a dead-hash issue unchanged).
  `pnpm demo`, `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:archive`, `pnpm test:migrations`,
  `pnpm test:partition`, `pnpm test:webhooks`,
  `pnpm test:ratelimit`, `pnpm test:metrics`,
  `pnpm test:prometheus`, `pnpm test:quorum`, `pnpm test:auth`,
  `pnpm test:mcp-auth`, `pnpm test:openapi`, `pnpm test:docs`,
  `pnpm test:hold-aging`, `pnpm test:policy-history`,
  `pnpm test:funding`, `pnpm test:funding-gate`,
  `pnpm test:miner-fee`, `pnpm test:wallet`,
  `pnpm test:guardrail`, `pnpm test:wallets`,
  `pnpm test:per-address-assets`, `pnpm test:agent-wallets`,
  `pnpm test:hold-expiry`, `pnpm test:registry`,
  `pnpm test:freeze`, `pnpm test:unfreeze`,
  `pnpm test:tag-check`, `pnpm test:tag-assign`,
  `pnpm test:langchain` still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:ipfs` script.
  No local Postgres on this VM, so the Postgres live legs were skipped
  (as in recent sessions); the slice needs no migration.
- Remainder of the IPFS metadata verification item: re-check at
  approval time (a hold whose hash was unverifiable at submit — gateway
  down — gets a definitive answer before it can execute), mirroring the
  funding gate's approval-time re-check (v0.37.0).

## 2026-12-06 — v0.52.0 (Operator CLI audit + policy, slice 2 — item complete)

- Operator CLI, audit-chain verification and policy read/set: the four
  everyday operator jobs are now all one-liners. New `audit
  [--limit <n>]` (default 50, 1..500) — it reports the server's verdict
  on the whole retained chain AND recomputes every hash in the returned
  tail itself, with `verifyChain` over the entries reversed to ascending
  seq and anchored at the oldest returned entry's `prevHash` (GENESIS
  for a full chain, the archive head hash after a retention prune — the
  same anchor the server uses), so a pruned chain still verifies.
  Either check failing is exit 1 with the broken seq named (`INVALID
  (server verdict)` vs `INVALID (local recompute)`); `--json` carries
  both verdicts plus `localBrokenSeq`. New `policy get <agentId>` —
  the live policy as `agent:` / `version:` plus each field in a stable
  order (lists comma-joined, objects compact JSON) — and `policy set
  <agentId> field=value ...`, which is read-modify-write: GET the live
  policy, apply the overrides, PUT the merged policy back with
  `version: 1` and the target `agentId` forced (a GET of an agent with
  no stored policy returns the `*` default, so the force is what makes
  the PUT land on the right agent). Value shapes: integers for the
  numeric fields, decimal strings passed through for the qty fields,
  JSON arrays or comma-separated lists for the destination/roster
  fields, a JSON object for `rateLimitKindLimits`, and an empty value
  clears an optional field (a required field cannot be cleared —
  usage error). Unknown fields, missing `=`, and non-integer numbers
  are usage errors (exit 2) before any request is sent; server-side
  validation (half rate-limit pairs, bad regexes) still surfaces as
  the server's 400.
- The transport gained `put()` on `CliTransport` / `CliClient`. No new
  route or tool: the CLI is a client of the existing REST surface, so
  the OpenAPI spec is unchanged (the drift test covers it).
  `initialize` now reports server version 0.52.0 (`src/mcp.ts`,
  `package.json`, `langchain_rvn/pyproject.toml`); README "Operator
  CLI" section rewritten around the four jobs.
- New checks: `pnpm test:cli` extended (now 102 checks — audit units
  with a real `makeChainedEntry` chain: server-invalid vs
  locally-broken, the empty chain, malformed entries, `--limit`
  parsing and the limit=50 default; policy units: get formatting, the
  full read-modify-write with the PUT body asserted, every value
  shape, unknown fields, bad integers, clearing, and the PUT 400;
  plus booted-API integrations — audit on a live chain and
  `--limit 2`, policy get/set round-tripping a real TTL change with
  the allowlist untouched, a bad field exiting 2, and the auth-on leg
  extended with keyless audit/policy 401s and an operator-key audit).
  `pnpm demo`, `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:archive`, `pnpm test:migrations`,
  `pnpm test:partition`, `pnpm test:webhooks`,
  `pnpm test:ratelimit`, `pnpm test:metrics`,
  `pnpm test:prometheus`, `pnpm test:quorum`, `pnpm test:auth`,
  `pnpm test:mcp-auth`, `pnpm test:openapi`, `pnpm test:docs`,
  `pnpm test:hold-aging`, `pnpm test:policy-history`,
  `pnpm test:funding`, `pnpm test:funding-gate`,
  `pnpm test:miner-fee`, `pnpm test:wallet`,
  `pnpm test:guardrail`, `pnpm test:wallets`,
  `pnpm test:per-address-assets`, `pnpm test:agent-wallets`,
  `pnpm test:hold-expiry`, `pnpm test:registry`,
  `pnpm test:freeze`, `pnpm test:unfreeze`,
  `pnpm test:tag-check`, `pnpm test:tag-assign`,
  `pnpm test:langchain` still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content. No local Postgres on this VM, so the Postgres
  live legs were skipped (as in recent sessions); the slice needs no
  migration. One test finding, not product code: the auth-on leg's
  "fresh" API already held 4 audit entries at operator-audit time —
  the four AUTH_FAILED entries from the keyless/wrong-key 401s
  earlier in the leg — so the check now asserts the valid pattern
  instead of 0 entries.
- The operator CLI item is complete; the next top item is IPFS
  metadata verification for issue intents.

## 2026-12-05 — v0.51.0 (Operator CLI hold workflow, slice 1 — item partial)

- Operator CLI, the hold workflow: the everyday operator jobs are now
  one-liners instead of hand-rolled curl. New `src/cli/client.ts` —
  stdlib-only transport (global fetch, no dependencies; the API key
  rides a Bearer header and is never logged or echoed in any error
  message) — plus `src/cli/commands.ts` (arg parsing, the three
  commands, and the human/JSON formatting, all pure over a
  `CliTransport` so the units run against a fake) and the thin
  `src/cli.ts` entrypoint (`pnpm cli`). `pending [--agent <id>]` lists
  held intents with kind, asset, qty, destination, reason codes, an
  expiry countdown (reusing `formatAgeMs`), and quorum progress
  (`quorum 1/2 of 3`); the route has no agent filter, so `--agent`
  filters locally and the help says so. `approve` / `deny <intent-id>
  [--approver <name>]` (default approver `operator`) resolve the hold
  through the normal path: executed approvals print the txid, quorum
  partials print `1/2 of 3 — waiting for 1 more approver(s)`, repeats
  print already-counted, roster outsiders print the 403 with progress,
  and 404/409/410 surface the server's error text; a 401 prints an
  auth hint without ever echoing the key. `--api` / `--key` / `--json`
  are global flags (env defaults `RVN_API_URL` / `RVN_API_KEY`, API
  default `http://127.0.0.1:3001`); exit codes 0 done / 1 API or
  transport error / 2 usage error.
- No new route or tool: the CLI is a client of the existing REST
  surface, so the OpenAPI spec is unchanged (the drift test covers
  it). `initialize` now reports server version 0.51.0 (`src/mcp.ts`,
  `package.json`, `langchain_rvn/pyproject.toml`); README gained an
  "Operator CLI" section.
- New checks: `pnpm test:cli` (`demo/cli-test.ts`, 58 checks —
  arg-parsing and formatting units, every approve/deny status path
  against a fake transport, and a booted-API integration spawning the
  real binary — pending, approve with txid, deny, re-approve 409,
  unknown 404, a 2-of-3 quorum hold through 202 partial /
  already-counted / roster 403 / executed, --json, and an auth-on leg
  proving keyless and wrong-key 401s with the key never echoed).
  `pnpm demo`, `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:archive`, `pnpm test:migrations`,
  `pnpm test:partition`, `pnpm test:webhooks`,
  `pnpm test:ratelimit`, `pnpm test:metrics`,
  `pnpm test:prometheus`, `pnpm test:quorum`, `pnpm test:auth`,
  `pnpm test:mcp-auth`, `pnpm test:openapi`, `pnpm test:docs`,
  `pnpm test:hold-aging`, `pnpm test:policy-history`,
  `pnpm test:funding`, `pnpm test:funding-gate`,
  `pnpm test:miner-fee`, `pnpm test:wallet`,
  `pnpm test:guardrail`, `pnpm test:wallets`,
  `pnpm test:per-address-assets`, `pnpm test:agent-wallets`,
  `pnpm test:hold-expiry`, `pnpm test:registry`,
  `pnpm test:freeze`, `pnpm test:unfreeze`,
  `pnpm test:tag-check`, `pnpm test:tag-assign`,
  `pnpm test:langchain` still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `cli` and `test:cli`
  scripts. No local Postgres on this VM, so the Postgres live legs
  were skipped (as in recent sessions); the slice needs no migration.
  One harness note: the first sweep run failed mcp-smoke only because
  no API was running on :3001 (the smoke test expects one, it does not
  boot it) — it passed 133 checks on re-run against a booted API, no
  product code at fault.
- Remainder of the operator CLI item: audit-chain verification and
  policy read/set as CLI commands.

## 2026-12-04 — v0.50.0 (Qualifier tag assignment, slice 4 — item complete)

- Qualifier tag assignment: the assignment half of ravend's
  qualifier/tag flow is now exposed as policy-gated intents. New
  `addTag` / `removeTag` on the node seam — the chain-global tag
  assignments, via ravend's `addtag` / `removetag` on the real client
  (wallet-scoped like freeze, since only the wallet that owns the
  qualifier can assign its tags; a null list reads as empty on the
  check half, never an error). The mock enforces qualifier shape
  (exactly one leading `#`, non-empty segments), that an addtag target
  does not already hold the tag, and that a removetag target currently
  holds it, and debits the estimated miner fee (350 vB, 3,500 sat at
  the default rate) only once the assignment has succeeded — a failed
  call charges nothing and leaves the tag state untouched. The mock
  does not enforce that the qualifier asset itself was issued (no
  `issuequalifierasset` route exists yet), so any well-formed `#NAME`
  counts as an existing qualifier there; on a real node ravend
  enforces qualifier ownership itself. New `POST /v1/assets/add-tag`
  and `POST /v1/assets/remove-tag` (`{ qualifier, address }`, with
  `name` / `toAddress` accepted as aliases) and the `add_tag` /
  `remove_tag` intent kinds, evaluated exactly like a freeze (per-op
  transfer cap, transfer approval threshold, transfer quorum
  threshold, destination allowlist/blocked, per-kind rate-limit
  bucket) except the asset-name pattern is applied to the name after
  the leading `#` — the default pattern rejects `#`, so an operator
  must opt in with a pattern like `^#?[A-Z0-9._]{3,30}$` before any
  assignment can ALLOW. A tag assignment has no quantity (qty fixed
  at 1) and pays no issuance fee: the funding check requires only the
  estimated miner fee, so a 0-RVN wallet is refused with
  `INSUFFICIENT_RVN_BALANCE` on submit and in simulate. `simulate`
  accepts `op: 'addtag'` / `op: 'removetag'` (qty normalized to '1').
  Hold notifications name the op ADDTAG / REMOVETAG. The mock-only
  tag-seeding helpers are renamed `seedTag` / `unseedTag`. One latent
  bug fixed in passing: the Telegram resolve/expired messages labelled
  an unfreeze hold "TRANSFER" (the notifier already said UNFREEZE);
  both now name UNFREEZE, ADDTAG, and REMOVETAG.
- No new route or tool beyond the assignment verbs themselves: new
  `add_tag` / `remove_tag` MCP tools and LangChain client methods +
  tools (35 tools now), keeping the "adapters cover every route"
  invariant, and the OpenAPI spec gained the two routes plus the new
  ops and intent kinds (the drift test covers them). `initialize`
  now reports server version 0.50.0 (`src/mcp.ts`, `package.json`,
  `langchain_rvn/pyproject.toml`); README route table gained the rows
  and the "Qualifier tags" section now covers assignment.
- New checks: `pnpm test:tag-assign` (`demo/tag-assign-test.ts`, 117
  checks — mock units incl. the exact 3,500 sat miner-fee debit on
  both verbs, malformed-qualifier throws, and the 0-RVN throw leaving
  tag state untouched; stubbed-fetch real-client units proving
  `addtag` / `removetag` are called with `[QUALIFIER, address]`
  uppercased; and booted-API integrations — ALLOW + already-has-tag /
  does-not-have-tag 502s, allowlist/threshold/blocked holds and deny,
  no-`#` and `##` paths, bad bodies, `name` / `toAddress` aliases,
  simulate zero-side-effect proofs with the tag-check reads proving
  nothing moved, the per-kind-bucket 429, and a 0-RVN API proving the
  funding DENY on submit and in simulate for both verbs), a new MCP
  smoke section (33), and `pnpm test:langchain` (35 tools, client +
  tool tag-assign shape). `pnpm demo`, `pnpm mcp-smoke`,
  `pnpm test:approvals`, `pnpm test:telegram-callback`,
  `pnpm test:simulate`, `pnpm test:reissue`,
  `pnpm test:subasset`, `pnpm test:unique`, `pnpm test:presets`,
  `pnpm test:anomaly`, `pnpm test:store`, `pnpm test:archive`,
  `pnpm test:migrations`, `pnpm test:partition`,
  `pnpm test:webhooks`, `pnpm test:ratelimit`,
  `pnpm test:metrics`, `pnpm test:prometheus`, `pnpm test:quorum`,
  `pnpm test:auth`, `pnpm test:mcp-auth`, `pnpm test:openapi`,
  `pnpm test:docs`, `pnpm test:hold-aging`,
  `pnpm test:policy-history`, `pnpm test:funding`,
  `pnpm test:funding-gate`, `pnpm test:miner-fee`,
  `pnpm test:wallet`, `pnpm test:guardrail`,
  `pnpm test:wallets`, `pnpm test:per-address-assets`,
  `pnpm test:agent-wallets`, `pnpm test:hold-expiry`,
  `pnpm test:registry`, `pnpm test:freeze`,
  `pnpm test:unfreeze`, `pnpm test:tag-check`,
  `pnpm test:langchain` still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:tag-assign` script.
  No local Postgres on this VM, so the Postgres live legs were skipped
  (as in recent sessions); the slice needs no migration. The real-node
  `addtag` / `removetag` paths are implemented against the documented
  RPC shapes and are NOT verified against a live ravend (no live node
  here) — the mock leg and the stubbed-fetch units are what the suite
  exercises.
- The restricted-assets item is complete; the next top item is the
  operator CLI.

## 2026-12-03 — v0.49.0 (Qualifier tag checks, slice 3 — item partial)

- Qualifier tag checks: the check half of ravend's qualifier/tag flow
  is now exposed as read-only routes. New `listTagsForAddress` /
  `checkTag` / `listAddressesForTag` on the node seam — the
  chain-global tag assignments, via ravend's `listtagsforaddress` /
  `checktag` / `listaddressesfortag` on the real client (always the
  base URL, like the asset registry; a null list reads as empty, never
  an error). The mock tracks tags per address chain-globally and seeds
  them through mock-only `addTag` / `removeTag` helpers — the addtag /
  removetag assignment verbs are the next slice, so the mock is the
  only way tags exist in tests. Qualifier names are uppercased like
  asset names. New `GET /v1/assets/tags/:address` (the `#QUALIFIER`
  tags an address holds, sorted, empty when none), `GET
  /v1/assets/check-tag?address=&qualifier=` (`tagged: true/false` —
  false for unknown addresses or qualifiers, the gate check before a
  restricted transfer), and `GET
  /v1/assets/addresses-for-tag?qualifier=` (the addresses holding a
  tag, sorted, empty when none). Read-only: no intents, no audit
  entries, so polling cannot change what the next submit sees; 400 on
  missing parameters, 502 when the node cannot answer, `read`-scope
  under auth. The static tag routes win over `GET /v1/assets/:name`
  (a bare `/v1/assets/check-tag` answers 400, not 404).
- No new route or tool beyond the checks themselves: new
  `list_tags_for_address` / `check_tag` / `list_addresses_for_tag` MCP
  tools and LangChain client methods + tools (33 tools now), keeping
  the "adapters cover every route" invariant, and the OpenAPI spec
  gained the three routes (the drift test covers them). `initialize`
  now reports server version 0.49.0 (`src/mcp.ts`, `package.json`,
  `langchain_rvn/pyproject.toml`); README route table gained the rows
  and a new "Qualifier tags" section.
- New checks: `pnpm test:tag-check` (`demo/tag-check-test.ts`, 51
  checks — mock units incl. case-insensitive matching, per-address
  isolation, and the seeding helpers; stubbed-fetch real-client units
  proving the three RPC names and parameters; and booted-API
  integrations — empty-state reads, qualifier uppercasing in the
  responses, 400s incl. the static-route proof, read purity, and the
  auth-on leg proving keyless 401 / read-only 200 / write-only 403 /
  operator 200), a new MCP smoke section (32), and
  `pnpm test:langchain` (33 tools, client + tool tag-check shape).
  `pnpm demo`, `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:archive`, `pnpm test:migrations`,
  `pnpm test:partition`, `pnpm test:webhooks`,
  `pnpm test:ratelimit`, `pnpm test:metrics`,
  `pnpm test:prometheus`, `pnpm test:quorum`, `pnpm test:auth`,
  `pnpm test:mcp-auth`, `pnpm test:openapi`, `pnpm test:docs`,
  `pnpm test:hold-aging`, `pnpm test:policy-history`,
  `pnpm test:funding`, `pnpm test:funding-gate`,
  `pnpm test:miner-fee`, `pnpm test:wallet`,
  `pnpm test:guardrail`, `pnpm test:wallets`,
  `pnpm test:per-address-assets`, `pnpm test:agent-wallets`,
  `pnpm test:hold-expiry`, `pnpm test:registry`,
  `pnpm test:freeze`, `pnpm test:unfreeze`,
  `pnpm test:langchain` still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:tag-check` script.
  No local Postgres on this VM, so the Postgres live legs were skipped
  (as in recent sessions); the slice needs no migration. The real-node
  `listtagsforaddress` / `checktag` / `listaddressesfortag` paths are
  implemented against the documented RPC shapes and are NOT verified
  against a live ravend (no live node here) — the mock leg and the
  stubbed-fetch units are what the suite exercises. The booted-API
  integration asserts empty-state reads only: the API has no addtag
  route yet, so a booted mock holds no tags — the positive paths are
  proven by the mock units and the stubbed-fetch units.
- Remainder of the restricted-assets item: the addtag / removetag
  assignment verbs as policy-gated intents.

## 2026-12-02 — v0.48.0 (Restricted-asset unfreeze, slice 2 — item partial)

- Restricted-asset unfreeze: `POST /v1/assets/unfreeze` unfreezes an
  address for a `$`-prefixed restricted asset, so it can send or receive
  that asset again — the mirror of the v0.47.0 freeze verb. New
  `unfreeze_asset_address` intent kind, evaluated exactly like a freeze
  (per-op transfer cap, transfer approval threshold, transfer quorum
  threshold, destination allowlist/blocked, per-kind rate-limit bucket)
  except the asset-name pattern is applied to the name after the leading
  `$`: the default pattern rejects `$`, so an operator must opt in with
  a pattern like `^\$?[A-Z0-9._]{3,30}$` before any unfreeze can ALLOW.
  An unfreeze has no quantity (qty fixed at 1, like a freeze) and pays
  no issuance fee: the funding check requires only the estimated miner
  fee (350 vB at the node's fee rate), so a 0-RVN wallet is refused with
  `INSUFFICIENT_RVN_BALANCE` on submit and in simulate. New
  `unfreezeAddress` on the node seam — the mock enforces asset-exists +
  restricted + currently-frozen and debits the miner fee before any
  state moves (a failed unfreeze charges nothing and leaves the freeze
  in place; frozen state is chain-global), the real client calls
  ravend's `unfreezeaddress` wallet-scoped like freeze — and `simulate`
  accepts `op: 'unfreeze'` (qty normalized to '1'). Hold notifications
  name the op UNFREEZE.
- No new route or tool beyond the unfreeze itself: new
  `unfreeze_asset_address` MCP tool and LangChain client method + tool
  (30 tools now), keeping the "adapters cover every route" invariant,
  and the OpenAPI spec gained the route plus `op: 'unfreeze'` and the new
  intent kind (the drift test covers them). `initialize` now reports
  server version 0.48.0 (`src/mcp.ts`, `package.json`,
  `langchain_rvn/pyproject.toml`); README route table gained the row
  and the "Restricted assets" section now covers freeze/unfreeze.
- New checks: `pnpm test:unfreeze` (`demo/unfreeze-test.ts`, 85 checks —
  mock units incl. the exact 3,500 sat miner-fee debit and the 0-RVN
  throw leaving the freeze in place, a stubbed-fetch real-client unit
  proving `unfreezeaddress` is called with `[asset, address]`, and
  booted-API integrations — ALLOW + not-frozen 502 (surfaced at
  approval time for a held second unfreeze), allowlist/threshold/
  blocked holds and deny, no-`$` and unknown-asset paths, bad bodies,
  simulate zero-side-effect proofs, the per-kind-bucket 429, and a 0-RVN
  API proving the funding DENY on submit and in simulate), a new MCP
  smoke section (31), and `pnpm test:langchain` (30 tools, client +
  tool unfreeze shape). Two version stragglers caught by the smoke test
  and fixed in the same session: the mcp-smoke openapi/docs and
  mcp-auth initialize expectations, all now 0.48.0. `pnpm demo`,
  `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:archive`, `pnpm test:migrations`,
  `pnpm test:partition`, `pnpm test:webhooks`,
  `pnpm test:ratelimit`, `pnpm test:metrics`,
  `pnpm test:prometheus`, `pnpm test:quorum`, `pnpm test:auth`,
  `pnpm test:mcp-auth`, `pnpm test:openapi`, `pnpm test:docs`,
  `pnpm test:hold-aging`, `pnpm test:policy-history`,
  `pnpm test:funding`, `pnpm test:funding-gate`,
  `pnpm test:miner-fee`, `pnpm test:wallet`,
  `pnpm test:guardrail`, `pnpm test:wallets`,
  `pnpm test:per-address-assets`, `pnpm test:agent-wallets`,
  `pnpm test:hold-expiry`, `pnpm test:registry`,
  `pnpm test:freeze`, `pnpm test:langchain` still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:unfreeze` script.
  No local Postgres on this VM, so the Postgres live legs were skipped
  (as in recent sessions); the slice needs no migration. The real-node
  `unfreezeaddress` path is implemented against the documented RPC shape
  and is NOT verified against a live ravend (no live node here) — the
  mock leg and the stubbed-fetch unit are what the suite exercises.
  One harness note: the mcp-smoke run shares one API with the demo run,
  so running the smoke suite twice against the same API exhausts the
  shared smoke agent's rate-limit buckets — re-run against a fresh API
  when the smoke suite reports 429s, no product code at fault.
- Remainder of the restricted-assets item: the qualifier/tag checks
  named in the item.

## 2026-12-01 — v0.47.0 (Restricted-asset freeze, slice 1 — item partial)

- Restricted-asset freeze: `POST /v1/assets/freeze` freezes an address
  for a `$`-prefixed restricted asset, so a compromised address can no
  longer send or receive that asset until it is unfrozen (the unfreeze
  verb is the next slice). New `freeze_asset_address` intent kind,
  evaluated exactly like a transfer — per-op transfer cap, transfer
  approval threshold, transfer quorum threshold, destination
  allowlist/blocked, per-kind rate-limit bucket — except the asset-name
  pattern is applied to the name after the leading `$`: the default
  pattern rejects `$`, so an operator must opt in with a pattern like
  `^\$?[A-Z0-9._]{3,30}$` before any freeze can ALLOW. A freeze has no
  quantity (qty fixed at 1, like a unique asset) and pays no issuance
  fee: the funding check requires only the estimated miner fee (350 vB
  at the node's fee rate), so a 0-RVN wallet is refused with
  `INSUFFICIENT_RVN_BALANCE` on submit and in simulate. New
  `freezeAddress` on the node seam — the mock enforces asset-exists +
  restricted + not-already-frozen and debits the miner fee before any
  state moves (a failed freeze charges nothing; frozen state is
  chain-global), the real client calls ravend's `freezeaddress`
  wallet-scoped like issue/transfer — and `simulate` accepts
  `op: 'freeze'` (qty normalized to '1'). The mock accepts `$`-prefixed
  names on issue as a stand-in for ravend's `issuerestrictedasset`
  (no restricted-issuance route exists yet) and tracks restricted-ness
  chain-globally. The miner-fee debit is now a shared check-then-debit
  pair in the mock (`checkMinerFee` / `debitMinerFee`): the fee is
  checked before any state moves and debited only once the op succeeds,
  so a transfer that fails on its own balance still charges nothing —
  transfer keeps its exact behavior and error text. Hold notifications
  name the op FREEZE.
- No new route or tool beyond the freeze itself: new
  `freeze_asset_address` MCP tool and LangChain client method + tool
  (29 tools now), keeping the "adapters cover every route" invariant,
  and the OpenAPI spec gained the route plus `op: 'freeze'` and the new
  intent kind (the drift test covers them). `initialize` now reports
  server version 0.47.0 (`src/mcp.ts`, `package.json`,
  `langchain_rvn/pyproject.toml`); README route table gained the row
  and a new "Restricted assets — freeze" section.
- New checks: `pnpm test:freeze` (`demo/freeze-test.ts`, 76 checks —
  mock units incl. the exact 3,500 sat miner-fee debit and the 0-RVN
  throw, a stubbed-fetch real-client unit proving `freezeaddress` is
  called with `[asset, address]`, and booted-API integrations — ALLOW +
  already-frozen 502 (surfaced at approval time for a held second
  freeze), allowlist/threshold/blocked holds and deny, no-`$` and
  unknown-asset paths, bad bodies, simulate zero-side-effect proofs,
  the per-kind-bucket 429, and a 0-RVN API proving the funding DENY on
  submit and in simulate), a new MCP smoke section (30), and
  `pnpm test:langchain` (29 tools, client + tool freeze shape).
  One real bug caught by the existing suites before landing: the first
  version of the shared miner-fee helper debited the fee up front, so a
  transfer that failed on its own balance was charged — the
  per-address-asset and agent-wallets suites both failed on exactly one
  check (3,500 sat) until the helper was split into check-then-debit.
  `pnpm demo`, `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:archive`, `pnpm test:migrations`,
  `pnpm test:partition`, `pnpm test:webhooks`,
  `pnpm test:ratelimit`, `pnpm test:metrics`,
  `pnpm test:prometheus`, `pnpm test:quorum`, `pnpm test:auth`,
  `pnpm test:mcp-auth`, `pnpm test:openapi`, `pnpm test:docs`,
  `pnpm test:hold-aging`, `pnpm test:policy-history`,
  `pnpm test:funding`, `pnpm test:funding-gate`,
  `pnpm test:miner-fee`, `pnpm test:wallet`,
  `pnpm test:guardrail`, `pnpm test:wallets`,
  `pnpm test:per-address-assets`, `pnpm test:agent-wallets`,
  `pnpm test:hold-expiry`, `pnpm test:registry`,
  `pnpm test:langchain` still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:freeze` script.
  No local Postgres on this VM, so the Postgres live legs were skipped
  (as in recent sessions); the slice needs no migration. The real-node
  `freezeaddress` path is implemented against the documented RPC shape
  and is NOT verified against a live ravend (no live node here) — the
  mock leg and the stubbed-fetch unit are what the suite exercises.
- Remainder of the restricted-assets item: unfreeze (the mirror verb),
  plus the qualifier/tag checks named in the item.

## 2026-11-30 — v0.46.0 (Prometheus-format metrics export, item complete)

- Prometheus-format metrics export: `GET /v1/metrics` is JSON, so an
  operator running Prometheus/Grafana had to scrape it through a shim.
  New `src/ops/prometheus.ts` — pure `renderPrometheusMetrics()`
  turning the same `OpsMetrics` snapshot behind `GET /v1/metrics` into
  exposition text (`text/plain; version=0.0.4`). Every series is a
  gauge under the `rvn_agent_api_` prefix (the counts describe the
  retained audit chain, which archiving can shrink, so they are not
  counters); totals are the sums of the per-kind / per-agent /
  per-endpoint series, so nothing is lost. Label values are escaped per
  the format (`\`, `"`, newline); output is deterministic (sorted label
  values, all three decision kinds always emitted even at zero,
  HELP/TYPE lines even for empty families); the oldest-pending-hold age
  is omitted when no hold is pending, and non-finite numbers degrade to
  0 so a strange snapshot can never break a scrape. No timestamps —
  the scrape time is the sample time. New
  `GET /v1/metrics/prometheus` (same auth treatment and read purity as
  `/v1/metrics` — a key with read scope when auth is on; the two routes
  share a `loadOpsMetrics()` helper).
- No new route or tool beyond the export itself: new
  `get_metrics_prometheus` MCP tool (via the existing `apiText` path)
  and LangChain client method + tool (28 tools now), keeping the
  "adapters cover every route" invariant, and the OpenAPI spec gained
  the route (the drift test covers it). `initialize` now reports server
  version 0.46.0 (`src/mcp.ts`, `package.json`,
  `langchain_rvn/pyproject.toml`); README route table gained the row
  and a new "Prometheus metrics" section.
- New checks: `pnpm test:prometheus` (`demo/prometheus-test.ts`, 29
  checks — label-escaping and render units incl. sorted/escaped output
  and the non-finite fallback, a booted-API integration — fresh zeros,
  ALLOW/DENY/hold series, pending cleared on approve, read purity,
  JSON/Prometheus agreement on the decision total, chain valid — and an
  auth-on leg proving keyless 401 / read-only 200 / write-only 403 /
  operator 200), a new MCP smoke section (29), and
  `pnpm test:langchain` (28 tools, client + tool prometheus shape).
  `pnpm demo`, `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:archive`, `pnpm test:migrations`,
  `pnpm test:partition`, `pnpm test:webhooks`,
  `pnpm test:ratelimit`, `pnpm test:metrics`,
  `pnpm test:quorum`, `pnpm test:auth`, `pnpm test:mcp-auth`,
  `pnpm test:openapi`, `pnpm test:docs`,
  `pnpm test:hold-aging`, `pnpm test:policy-history`,
  `pnpm test:funding`, `pnpm test:funding-gate`,
  `pnpm test:miner-fee`, `pnpm test:wallet`,
  `pnpm test:guardrail`, `pnpm test:wallets`,
  `pnpm test:per-address-assets`, `pnpm test:agent-wallets`,
  `pnpm test:hold-expiry`, `pnpm test:registry`,
  `pnpm test:langchain` still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:prometheus` script.
  No local Postgres on this VM, so the Postgres live legs were skipped
  (as in recent sessions); the slice needs no migration.
- The Prometheus-format metrics export item is complete; the next top
  item is restricted-asset freeze/unfreeze.



## 2026-11-29 — v0.45.0 (Hold expiry, slice 2 — item complete)

- Hold expiry, Telegram notice + metrics count: the sweep now edits the
  hold's Telegram message in place when it expires, so approvers stop
  seeing a stale Approve/Deny prompt. The sweep has no callback query
  to learn the message from, so the server records where the hold
  notification landed: `TelegramApprovalNotifier.notify` now returns
  the sent message's `{ chatId, messageId }` (parsed leniently from the
  sendMessage response — `result.message_id`; a stub answering
  `result: true` or no body yields null, never a throw), and the server
  persists it on the decision as `Decision.telegramMessage` (both
  stores JSON-serialize decisions, so no migration was needed; the
  write re-reads the decision first, so an approver resolving the hold
  between the notify and the write can never be clobbered back to
  pending). The expiry sweep edits that message with
  `formatHoldExpiredMessage` (same shape as the resolve message —
  "⌛ Hold expired", expired time, "nothing executed", no inline
  keyboard) — a failed edit is logged and never fails the expiry, since
  the hold is already resolved. `GET /v1/metrics` counts expiries under
  `approvals.expired` (one per DECISION entry with `expired: true`;
  they also appear as DENYs with reason code DECISION_EXPIRED, so the
  dedicated count is the "how many holds died unapproved" read).
- No new route or tool: the adapters keep the "cover every route"
  invariant unchanged, and the OpenAPI Metrics description now names
  the expiry count. `initialize` now reports server version 0.45.0
  (`src/mcp.ts`, `package.json`, `langchain_rvn/pyproject.toml`);
  README "Hold expiry" section gained the notice and the count.
- New checks: `pnpm test:hold-expiry` extended (now 48 checks — the
  expiry-message format, a stub Telegram Bot API proving the hold
  notification sent once, the stored decision recording the message
  ref, the sweep editing that message in place with the keyboard
  dropped, metrics counting the expiry, an owner deny not inflating
  it), new `parseTelegramMessageId` / notify-return checks in
  `pnpm test:approvals`, a `telegramMessage` round-trip check in
  `pnpm test:store` (both backends), and expiry-count units plus
  fresh-zero checks in `pnpm test:metrics`. `pnpm demo`,
  `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:archive`, `pnpm test:migrations`,
  `pnpm test:partition`, `pnpm test:webhooks`,
  `pnpm test:ratelimit`, `pnpm test:metrics`,
  `pnpm test:quorum`, `pnpm test:auth`, `pnpm test:mcp-auth`,
  `pnpm test:openapi`, `pnpm test:docs`,
  `pnpm test:hold-aging`, `pnpm test:policy-history`,
  `pnpm test:funding`, `pnpm test:funding-gate`,
  `pnpm test:miner-fee`, `pnpm test:wallet`,
  `pnpm test:guardrail`, `pnpm test:wallets`,
  `pnpm test:per-address-assets`, `pnpm test:agent-wallets`,
  `pnpm test:hold-expiry`, `pnpm test:langchain` still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content. No local Postgres on this VM, so the Postgres
  live legs were skipped (as in recent sessions); the slice needs no
  migration, and the new `telegramMessage` field rides the existing
  JSON-serialized decision column. One harness note: `pnpm demo`
  expects an already-running API on localhost:3001 (it is a client,
  not a booter) — the loop was verified by booting the API first.
- The hold-expiry item is complete; the next top item is the
  Prometheus-format metrics export.

## 2026-11-28 — v0.44.0 (Hold expiry, slice 1 — item partial)

- Hold expiry: a decision's TTL already made approving a stale hold fail
  with 410, but nothing ever closed the hold — it sat in the pending
  list forever, approvers kept seeing an intent they could no longer act
  on, and no audit entry or webhook recorded that it died. New
  `src/approvals/hold-expiry.ts` — `holdExpiryConfigFromEnv()` (lenient:
  `RVN_HOLD_EXPIRY_CHECK_MS`, default 60000, 1000..1h; invalid values
  fall back, never a startup crash), `isHoldExpired()` (REQUIRE_APPROVAL
  past its own `expiresAtMs`), and the `checkHoldExpiry()` sweep worker.
  The server resolves each expired hold as DENY with reason code
  `DECISION_EXPIRED` (audited as a DECISION with `expired: true`, and
  announced with the existing `intent.denied` webhook event — the reason
  code is what distinguishes an expiry from an owner deny, so no new
  event type to subscribe to). The sweep runs on an `unref`'d interval
  inside the server plus once at boot, before the aging sweep, so a hold
  that is both expired and aging-due expires instead of alerting.
  `/v1/health` reports `holdExpiry` (the sweep interval). No new route
  or tool: the adapters keep the "cover every route" invariant
  unchanged, and the new reason code is in the OpenAPI enum (the drift
  test covers it) so `GET /v1/metrics` counts expiries as DENYs with
  that reason automatically.
- The sweep needed a new store seam: `pending()` on both backends
  deliberately excludes expired holds, so the sweep could never see
  one. New `expiredPending` on the `IntentStore` interface (memory +
  Postgres, the exact complement of `pending()` over held intents) and
  new checks for it in `pnpm test:store` (both backends).
- `initialize` now reports server version 0.44.0 (`src/mcp.ts`,
  `package.json`, `langchain_rvn/pyproject.toml`); README gained a
  "Hold expiry" section.
- New `pnpm test:hold-expiry` (`demo/hold-expiry-test.ts`, 35 checks):
  config parsing, expiry detection incl. the strictly-past boundary and
  ALLOW/DENY never expiring as holds, sweep-worker units (expires only
  the due hold, a failing expiry never blocks the next hold and is not
  counted, empty pending is a quiet no-op), and a booted-API
  integration — a hold on a 2s TTL leaves pending as a DENY with
  DECISION_EXPIRED, audited with `expired: true`, one `intent.denied`
  webhook carrying the expired decision, approving afterwards is a 409,
  and a second hold on a restored 60s TTL stays pending through the
  same sweeps. `pnpm demo`, `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:archive`, `pnpm test:migrations`,
  `pnpm test:partition`, `pnpm test:webhooks`,
  `pnpm test:ratelimit`, `pnpm test:metrics`,
  `pnpm test:quorum`, `pnpm test:auth`, `pnpm test:mcp-auth`,
  `pnpm test:openapi`, `pnpm test:docs`,
  `pnpm test:hold-aging`, `pnpm test:policy-history`,
  `pnpm test:funding`, `pnpm test:funding-gate`,
  `pnpm test:miner-fee`, `pnpm test:wallet`,
  `pnpm test:guardrail`, `pnpm test:wallets`,
  `pnpm test:per-address-assets`, `pnpm test:agent-wallets`,
  `pnpm test:langchain` still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:hold-expiry` script.
  No local Postgres on this VM, so the Postgres live legs were skipped
  (as in recent sessions); the slice needs no migration, and the new
  Postgres `expiredPending` query is the same shape as `pending()` with
  the comparison flipped — it is NOT verified against a live Postgres.
  Two real findings from the test before landing: the first run proved
  the sweep could never see an expired hold through `pending()` (that
  is what the new seam fixes), and the integration initially asserted
  the audit/webhook immediately after the hold dropped out of
  `pending()` — which excludes expired holds up to a sweep tick before
  the sweep resolves them — so the test now polls for the resolution
  itself. Two version stragglers caught by the drift checks and fixed
  in the same session: the mcp-auth and mcp-smoke version expectations,
  both now 0.44.0.
- The backlog was empty at the start of this session (every item
  complete; the v0.43.0 note pointed at five newly appended items that
  were never actually written), so five new items were appended to
  ROADMAP.md from real product needs: hold expiry (this slice),
  Prometheus-format metrics export, restricted-asset freeze/unfreeze,
  an operator CLI, and IPFS metadata verification for issue intents.
- Remainder of the hold-expiry item: a Telegram expiry notice on the
  hold message (edited in place, like the resolve path), and an expiry
  count in `GET /v1/metrics`.

## 2026-11-27 — v0.43.0 (Per-agent ravend wallets on a real node, slice 3 — item complete)

- Per-agent ravend wallets on a real node: the funding check is no
  longer the only enforcement point on a real node — each agent's
  submits now execute inside its own ravend wallet. New multi-wallet
  seam on `RvnNode` — `createWallet` / `loadWallet` / `listWallets` /
  `withWallet` (plus a `walletName` on scoped views). The real client
  routes wallet RPCs to the `/wallet/<name>` endpoint (the name
  percent-encoded, so spaces and other specials still route) and keeps
  node-level RPCs (chain info, fee estimate) and the chain-global
  asset registry (`listassets`, `getassetdata`) on the base URL, as
  well as the management RPCs themselves (`createwallet` /
  `loadwallet` / `listwallets`). The mock simulates it with one
  isolated ledger per wallet — per-wallet RVN and asset holdings, each
  wallet's operator address seeded on creation like the default
  wallet's — while the asset registry stays chain-global, so
  `listAssets` sees an asset from any wallet and the same name cannot
  be issued twice anywhere, exactly as on a real node. A view of a
  wallet that was never created throws on use, like a real node's
  `/wallet/<name>` endpoint for an unloaded wallet.
- New `src/rvn/wallets.ts` helpers: `agentWalletName` (sanitized
  `rvn-agent-api-<agentId>`; the name IS the mapping, so no store seam
  was needed and no migration was required) and
  `getOrCreateAgentWallet` (list -> load an existing-but-unloaded
  wallet, e.g. after a node restart -> create, with a create-race
  re-check so a concurrent provision still succeeds) plus read-only
  `getAgentWallet` (simulate never provisions). The server resolves
  the agent's wallet once per submit/approval and runs the funding
  check and execution through it, minting the agent's address inside
  that wallet; the balances and address routes do the same, and
  simulate uses the read-only resolution. The default wallet is now
  the operator wallet only: a wallet-wide read shows its 1,000,000 RVN
  seed and none of any agent's assets. A wallet-layer failure degrades
  to the base node (the old shared-wallet behavior) instead of failing
  a decision the policy engine already made. `/v1/health` reports
  `wallets.perAgent`.
- Adapters keep the "cover every route" invariant with no new tool: the
  MCP / LangChain `get_wallet_balances` / `get_wallet_address`
  descriptions now name the ravend wallet, and the OpenAPI spec's
  balances and address descriptions do too (plus the new `wallets`
  field on the Health schema; the drift test covers it).
  `initialize` now reports server version 0.43.0 (`src/mcp.ts`,
  `package.json`, `langchain_rvn/pyproject.toml`); README "Per-agent
  wallets" section rewritten around the ravend wallet.
- New `pnpm test:agent-wallets`
  (`demo/per-agent-ravend-wallet-test.ts`, 71 checks): name
  sanitization and provisioning units incl. the load path, the create
  race, and the no-seam throw; mock multi-wallet units incl.
  cross-wallet invisibility, the global registry, and a 600 RVN drain
  that cannot touch the other wallet; stubbed-fetch routing units
  incl. the URL-encoded wallet path and the base-URL exceptions; and
  booted-API integrations — wallet isolation at the API level, the
  funding-gate refusal for a second agent at submit and approval time,
  simulate agreement with zero side effects, and the 600 RVN
  funding-isolation proof. The wallet, per-agent-wallet, and
  per-address-asset suites' wallet-wide expectations were updated for
  the operator-wallet semantics. `pnpm demo`, `pnpm mcp-smoke`,
  `pnpm test:approvals`, `pnpm test:telegram-callback`,
  `pnpm test:simulate`, `pnpm test:reissue`, `pnpm test:subasset`,
  `pnpm test:unique`, `pnpm test:presets`, `pnpm test:anomaly`,
  `pnpm test:store`, `pnpm test:archive`, `pnpm test:migrations`,
  `pnpm test:partition`, `pnpm test:webhooks`,
  `pnpm test:ratelimit`, `pnpm test:metrics`,
  `pnpm test:quorum`, `pnpm test:auth`, `pnpm test:mcp-auth`,
  `pnpm test:openapi`, `pnpm test:docs`,
  `pnpm test:hold-aging`, `pnpm test:policy-history`,
  `pnpm test:funding`, `pnpm test:funding-gate`,
  `pnpm test:miner-fee`, `pnpm test:wallet`,
  `pnpm test:guardrail`, `pnpm test:wallets`,
  `pnpm test:per-address-assets`, `pnpm test:agent-wallets`,
  `pnpm test:langchain` still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:agent-wallets`
  script. No local Postgres on this VM, so the Postgres live legs were
  skipped (as in recent sessions); the slice needs no migration. The
  real-node `createwallet` / `loadwallet` / `listwallets` / `/wallet/`
  routing is implemented against the documented RPC shapes and is NOT
  verified against a live ravend (no live node here) — the mock leg
  and the stubbed-fetch units are what the suite exercises. One
  harness note: the sweep loop used six wrong filenames
  (`presets`/`migrations`/`webhooks`/`wallets`/`per-address-assets`/
  `agent-wallets` for `preset`/`migration`/`webhook`/
  `per-agent-wallet`/`per-address-asset`/`per-agent-ravend-wallet`)
  plus `approvals` for `approval-notify` — those suites failed the
  harness, not the product, and all passed on re-run with the correct
  names.
- The per-agent wallets item is complete; the next top item is the
  first of the five newly appended backlog items (see ROADMAP.md).

## 2026-11-26 — v0.42.0 (Per-address asset balances, slice 2 — item partial)

- Per-address asset balances: the funding check's asset leg and the
  transfer debit are now per-address, so an agent cannot transfer
  another agent's assets. `getAssetBalance(assetName, address?)` on the
  node seam scopes the read to one address — the mock reads that
  address's holding of the asset (null when it holds none), the real
  client reads it via `listassetbalancesbyaddress` plus `getassetdata`
  for the units — and `checkFunding` passes the submitting agent's
  wallet address, so a transfer is funded only when that address holds
  the qty. The mock's `transferAsset` debits only the `fromAddress`
  holding when one is given (a short holding throws and charges no
  miner fee), while a transfer without one keeps the old
  debit-from-wherever behavior for direct node calls.
  `listWalletBalances(address)` is per-address on the mock too (only
  the assets that address holds), matching the real client, which
  already read per-address assets that way — so `GET
  /v1/wallet/balances?agentId=` now scopes both figures to the agent's
  address. On a real node the funding check is the enforcement point,
  as with RVN in v0.41.0: ravend's `transfer` still moves wallet-owned
  assets regardless of address.
- Adapters keep the "cover every route" invariant with no new tool: the
  MCP / LangChain `get_wallet_balances` / `get_wallet_address`
  descriptions now name the per-address asset list, and the OpenAPI
  spec's balances and address descriptions do too (the drift test
  covers them). `initialize` now reports server version 0.42.0
  (`src/mcp.ts`, `package.json`, `langchain_rvn/pyproject.toml`);
  README "Per-agent wallets" section rewritten around the per-address
  asset leg.
- New `pnpm test:per-address-assets`
  (`demo/per-address-asset-test.ts`, 35 checks): mock per-address
  reads and debiting incl. the insufficient-holding throw and the
  no-fromAddress fallback, real-client stubbed-fetch units incl. the
  null per-address list, and booted-API integrations — agent-1 issues
  to its own address and transfers onward while the agent-scoped list
  shows only what it still holds (400 of 500), agent-2's submit and
  simulate are refused with `INSUFFICIENT_ASSET_BALANCE` and a null
  balance, and a held transfer by agent-2 is refused at approval time
  with the hold ending and nothing moved. The suites whose flows
  issued to a throwaway address and then transferred had to move the
  issue onto the transferring agent's own wallet address (funding,
  funding-gate, miner-fee, simulate, telegram-callback, metrics,
  hold-aging, webhook, quorum §6, mcp-smoke §8/§27, per-agent-wallet
  mock units, wallet-test, the LangChain adapter test);
  ratelimit-test's helpers now issue to each agent's own address and
  transfer to it, so the rate-limit buckets are exercised without
  tripping the anomaly burst flag (a transfer to a first-seen
  destination would hold on `ANOMALY_SUSPECTED` instead). `pnpm demo`,
  `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:archive`, `pnpm test:migrations`,
  `pnpm test:partition`, `pnpm test:webhooks`,
  `pnpm test:ratelimit`, `pnpm test:metrics`,
  `pnpm test:quorum`, `pnpm test:auth`, `pnpm test:mcp-auth`,
  `pnpm test:openapi`, `pnpm test:docs`,
  `pnpm test:hold-aging`, `pnpm test:policy-history`,
  `pnpm test:funding`, `pnpm test:funding-gate`,
  `pnpm test:miner-fee`, `pnpm test:wallet`,
  `pnpm test:guardrail`, `pnpm test:wallets`,
  `pnpm test:per-address-assets`, `pnpm test:langchain` still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:per-address-assets`
  script. No local Postgres on this VM, so the Postgres live legs were
  skipped (as in recent sessions); the slice needs no migration. The
  real-node `listassetbalancesbyaddress` path is implemented against
  the documented RPC shape and is NOT verified against a live ravend
  (no live node here) — the mock leg and the stubbed-fetch units are
  what the suite exercises. Two harness notes: the sweep's back-to-back
  runs left stale API children holding test ports (telegram-callback
  then failed on a leftover DEMOCOIN, and three suites crashed on
  `EADDRINUSE`-style boot failures) — killing the strays and re-running
  individually went green, no product code at fault; and the sweep
  loop itself used three wrong filenames (`presets`/`migrations`/
  `webhooks` for `preset`/`migration`/`webhook`), which also only
  failed the harness, not the product.
- Remainder of the per-agent wallets item: per-agent ravend wallets on
  a real node.

## 2026-11-25 — v0.41.0 (Per-agent wallets, slice 1 — item partial)

- Per-agent wallet addresses + per-agent RVN funding: the API no longer
  runs every agent against one shared wallet balance for fees. New
  `src/rvn/wallets.ts` — `getOrCreateWalletAddress()` mints an agent's
  stable wallet address from the node on first use (label
  `rvn-agent-api:<agentId>`), records it in the store, and returns the
  same address on every later call; a mint or store failure throws
  instead of returning a half-provisioned address, so the next call
  retries cleanly. `getWalletAddress()` is the read-only half — it
  never provisions, so simulate stays side-effect-free. New `wallets`
  seam on the `Store` interface (memory + Postgres behind migration
  `0007_agent_wallets`); `GET /v1/wallet/address/:agentId` exposes the
  address (per-agent binding under auth, 502 when the node or store
  cannot be trusted), and `GET /v1/wallet/balances?agentId=` scopes
  the RVN figure to that agent while the asset list stays wallet-wide.
  The funding check's RVN legs now read the submitting agent's own
  wallet address (submit, approval-time gate, and simulate when an
  address is already tracked), and execution debits the issuance/miner
  fee from the same address — so on a 600 RVN mock, agent-1 issuing
  once and then DENYing its second issue does not stop agent-2
  issuing from its own untouched 600 RVN. A wallet-layer failure (node
  down, store error) degrades to the wallet-wide check and the old
  execution path instead of failing a decision the policy engine
  already made.
- Node seam: `getRvnBalance` / `listWalletBalances` take an optional
  address, and all five execution methods take an optional
  `fromAddress`. The mock tracks RVN per address — an operator seed at
  construction (the old shared balance, so a fresh mock still reports
  1,000,000 RVN wallet-wide), each agent-labelled address seeded with
  `MOCK_RVN_BALANCE_BASE_UNITS` on mint like a faucet, throwaway
  addresses unseeded, and the wallet-wide total is the sum of the
  seeded addresses — and debits fees from the issuing agent's address
  (or the operator address when no fromAddress is given, so direct
  node calls keep their previous behavior). The real client reads
  per-address RVN by summing the address's UTXOs (`listunspent`) and
  per-address assets via `listassetbalancesbyaddress`, and ignores
  `fromAddress` at execution: ravend pays fees from the wallet UTXO
  pool regardless of address, so on a real node the funding check is
  the enforcement point — true wallet separation (a ravend wallet per
  agent) is a follow-up, as are per-address asset balances (the
  funding check's asset leg and the transfer debit still read the
  wallet-wide ledger in this slice).
- Adapters keep the "cover every route" invariant: new
  `get_wallet_address` MCP tool and LangChain client method + tool
  (`langchain_rvn` now builds 27 tools), and `get_wallet_balances`
  takes an optional agent id on both. `initialize` now reports server
  version 0.41.0 (`src/mcp.ts`, `package.json`,
  `langchain_rvn/pyproject.toml`); README route table gained the
  address row and a new "Per-agent wallets" section; the OpenAPI spec
  gained the route plus the balances `agentId` query parameter (the
  drift test covers it).
- New `pnpm test:wallets` (`demo/per-agent-wallet-test.ts`, 38 checks):
  mock per-address units (operator seed, agent-label seeding,
  throwaways unseeded, per-address fee debiting and isolation, the
  100 RVN refusal naming the balance), wallets-module units (stable
  per agent, distinct across agents, label passed to the node, blank
  ids and empty node replies throw, a failed store write leaves
  nothing half-provisioned and retries cleanly), real-client
  stubbed-fetch units (listunspent sums, the
  listassetbalancesbyaddress leg), and booted-API integrations —
  stable/distinct addresses, simulate provisions nothing (the
  wallet-wide total unmoved), per-agent balances with the wallet-wide
  sum, the 600 RVN funding-isolation proof, and the auth-on binding
  leg (keyless 401, per-agent key reads its own address/balances and
  403s on another's, operator reads any). `pnpm test:store` gained
  wallets-seam checks (both backends); `demo/migration-test.ts` and
  `demo/partition-test.ts` updated for migration 0007 (including two
  stale reconnect expectations that encoded the wrong count);
  `demo/mcp-smoke.ts` gained a `get_wallet_address` section (28) and
  its balances section now reads agent-scoped; `pnpm test:langchain`
  updated (27 tools, client + tool address shape);
  `demo/wallet-test.ts` updated to the new semantics (the agent-scoped
  read carries the exact fee assertions; the wallet-wide total is now
  the operator seed plus the agent's balance). `pnpm demo`,
  `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:archive`, `pnpm test:migrations`,
  `pnpm test:partition`, `pnpm test:webhooks`,
  `pnpm test:ratelimit`, `pnpm test:metrics`,
  `pnpm test:quorum`, `pnpm test:auth`, `pnpm test:mcp-auth`,
  `pnpm test:openapi`, `pnpm test:docs`,
  `pnpm test:hold-aging`, `pnpm test:policy-history`,
  `pnpm test:funding`, `pnpm test:funding-gate`,
  `pnpm test:miner-fee`, `pnpm test:wallet`,
  `pnpm test:guardrail`, `pnpm test:langchain` still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:wallets` script. No
  local Postgres on this VM, so the Postgres live legs were skipped
  (as in recent sessions); the migration is validated by the fake-pool
  runner in `pnpm test:migrations` and the new seam by the shared
  store-suite checks. The real-node `listunspent` /
  `listassetbalancesbyaddress` paths are implemented against the
  documented RPC shapes and are NOT verified against a live ravend (no
  live node here) — the mock leg and the stubbed-fetch units are what
  the suite exercises. One harness note: the wallets suite failed once
  in the first back-to-back sweep run on a port collision and passed on
  every re-run — no product code at fault.
- Remainder of the per-agent wallets item: per-address asset balances
  (funding check asset leg + transfer debit) and per-agent ravend
  wallets on a real node.

## 2026-11-24 — v0.40.0 (Mainnet guardrail, item complete)

- Mainnet guardrail: "never touch mainnet" no longer rests on the
  operator pointing the API at the right node. New
  `src/rvn/guardrail.ts` — `mainnetAllowedFromEnv()` (only the literal
  `RVN_ALLOW_MAINNET=true` opts in, like `RVN_AUTH_ENABLED`, so a
  half-set env var can never silently open mainnet), `isMainnetChain()`,
  and `checkChainGuardrail()` (throws a named `MainnetGuardrailError`
  on chain `main` without the opt-in). The server asks the node for its
  chain (`getblockchaininfo` via the existing `getInfo()` seam) before
  it listens, and a mainnet chain without the opt-in stops the process
  with exit 1 before any route is served — a misconfigured RPC URL
  fails loudly at startup instead of moving real funds. A node that
  cannot answer leaves the chain unverified (logged loudly) and the API
  still boots: an unreachable node cannot move funds, and submits
  against it fail with 502. The mock reports chain `mock` by default,
  overridable with `MOCK_CHAIN` so the refusal is exercisable without a
  live node; `/v1/health` reports the chain (`chain` / `blocks` /
  `connections`, already spread from `getInfo()` — now also documented
  in the OpenAPI `Health` schema). No new route or tool: the guardrail
  is a boot-time check, and the adapters keep the "cover every route"
  invariant unchanged.
- `initialize` now reports server version 0.40.0 (`src/mcp.ts`,
  `package.json`, `langchain_rvn/pyproject.toml`); README "Going live"
  section gained the guardrail.
- New `pnpm test:guardrail` (`demo/guardrail-test.ts`, 36 checks): env
  parsing incl. the exact-'true' rule, the check function and its error
  message, the mock's `MOCK_CHAIN` handling (default `mock`, `main` /
  `test` pass through, empty/whitespace falls back), and booted-API
  integrations — a mainnet mock without the opt-in exits 1 with
  `/v1/health` never answering and the refusal naming the guardrail and
  `RVN_ALLOW_MAINNET=true` on stderr, the same mock with the opt-in
  boots and reports chain `main`, a testnet mock reports `test`, and
  the default mock reports `mock` with a block height. `pnpm demo`,
  `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:archive`, `pnpm test:migrations`,
  `pnpm test:partition`, `pnpm test:webhooks`,
  `pnpm test:ratelimit`, `pnpm test:metrics`,
  `pnpm test:quorum`, `pnpm test:auth`, `pnpm test:mcp-auth`,
  `pnpm test:openapi`, `pnpm test:docs`,
  `pnpm test:hold-aging`, `pnpm test:policy-history`,
  `pnpm test:funding`, `pnpm test:funding-gate`,
  `pnpm test:miner-fee`, `pnpm test:wallet`,
  `pnpm test:langchain` still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:guardrail` script. No
  local Postgres on this VM, so the Postgres live legs were skipped
  (as in recent sessions); the guardrail needs no migration. The
  real-node `getblockchaininfo` path is the existing `getInfo()` seam,
  unchanged — the mock leg and the booted-API integrations are what
  the suite exercises.
- The mainnet guardrail item is complete; the next top item is
  per-agent wallets.

## 2026-11-23 — v0.39.0 (Miner-fee estimation in the funding check, item complete)

- Miner-fee estimation in the funding check: the v0.36.0 check covered
  the issuance fee but not the variable per-transaction miner fee, so a
  wallet holding exactly the issuance fee simulated as funded and then
  failed at execution. New `estimateFeeRateBaseUnitsPerKb()` seam on
  `RvnNode` — the current fee rate in RVN base units per kilobyte, via
  ravend's `estimatesmartfee` (6-block target) on the real client (null
  on an RPC error, a feerate of -1, an errors list, or a missing
  feerate) and a fixed 10,000 sat/kB default on the mock (override with
  `MOCK_FEE_RATE_BASE_UNITS_PER_KB`; the literal `null` makes it
  unestimable). New in `src/policy/funding.ts` — the per-op
  `ESTIMATED_TX_SIZE_VBYTES` table (issue/sub-asset 500 vB,
  reissue/unique 400 vB, transfer 350 vB — padded estimates for a
  1-input P2PKH asset transaction, so the fee is never understated) and
  `estimateMinerFeeBaseUnits()` (ceiling division, so a partial
  kilobyte still pays the per-byte rate). `checkFunding` asks the node
  for the rate and folds the miner fee into the requirement: a
  supply-creating op needs issuance fee + miner fee in RVN, a transfer
  needs the asset qty plus enough RVN for the miner fee as a second leg
  (checked only once the asset leg passes, so an unfundable transfer
  never spends a node call on the RVN side). The response carries a
  `minerFee` leg (estimated fee, rate, size, and — for transfers — the
  RVN balance behind it). When the node cannot estimate a rate the
  check degrades to the issuance fee / asset qty alone — a throwing,
  malformed, or missing estimate method degrades the same way, never a
  throw and never a flipped ALLOW. The mock debits the miner fee at
  execution too (issuance + miner fee on supply-creating ops, miner fee
  on transfers, checked before any asset moves so a failed call charges
  nothing), so check and execution still agree.
- Adapters keep the "cover every route" invariant with no new tool: the
  MCP / LangChain `simulate_intent` descriptions now name the miner
  fee, and the OpenAPI spec's simulate `funding` schema gained the
  `minerFee` object (the drift test covers it). `initialize` now
  reports server version 0.39.0 (`src/mcp.ts`, `package.json`,
  `langchain_rvn/pyproject.toml`); README funding section rewritten
  around the miner fee.
- New `pnpm test:miner-fee` (`demo/miner-fee-test.ts`, 61 checks): size
  table and fee math incl. the ceiling, checkFunding units incl. the
  RVN-shortfall transfer DENY (`INSUFFICIENT_RVN_BALANCE`) and every
  degradation path (null / throwing / malformed / missing estimate),
  stubbed-fetch `estimatesmartfee` parsing (rate conversion, feerate -1
  / missing feerate / RPC error all -> null), mock debiting incl. a
  wallet with exactly fee + miner fee issuing to 0 RVN and then
  refusing a transfer, and three booted-API integrations — the default
  wallet, a 100 RVN wallet where a reissue at exactly the 100 RVN
  issuance fee now DENYs (the headline case) while a unique still
  ALLOWs, and a 100 RVN + 4,000 sat wallet where the reissue ALLOWs at
  the boundary. The funding, funding-gate, and wallet suites' exact
  RVN-balance expectations were updated for the miner-fee debit
  (a reissue at exactly the balance now DENYs in `pnpm test:funding`
  too). `pnpm demo`, `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:archive`, `pnpm test:migrations`,
  `pnpm test:partition`, `pnpm test:webhooks`,
  `pnpm test:ratelimit`, `pnpm test:metrics`,
  `pnpm test:quorum`, `pnpm test:auth`, `pnpm test:mcp-auth`,
  `pnpm test:openapi`, `pnpm test:docs`,
  `pnpm test:hold-aging`, `pnpm test:policy-history`,
  `pnpm test:funding`, `pnpm test:funding-gate`,
  `pnpm test:wallet`, `pnpm test:langchain` still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:miner-fee` script. No
  local Postgres on this VM, so the Postgres live legs were skipped
  (as in recent sessions); the miner-fee seam needs no migration. The
  real-node `estimatesmartfee` path is implemented against the
  documented RPC shape and is NOT verified against a live ravend (no
  live node here) — the mock leg and the stubbed-fetch units are what
  the suite exercises.
- The miner-fee estimation item is complete; the next top item is the
  mainnet guardrail.

## 2026-11-22 — v0.38.0 (Wallet balances endpoint, item complete)

- Wallet balances endpoint: new `GET /v1/wallet/balances` (read-only)
  returns the wallet's RVN balance plus every asset balance it holds,
  so an operator or monitoring agent can see what the wallet can fund
  without simulating an intent for each asset. New
  `listWalletBalances()` seam on `RvnNode` — `{ rvnBaseUnits, assets:
  [{ name, balanceBaseUnits, units }] }`, assets sorted by name, only
  nonzero balances listed (an asset fully transferred out disappears,
  matching ravend's `listmyassets`). The mock sums its ledger balances
  (the same wallet semantics as `getAssetBalance`, so the funding check
  and execution agree); the real client reads `listmyassets` (verbose,
  with the plain-number fallback through `getassetdata` for the units)
  plus `getbalance`. A node that cannot answer is a 502 — there is no
  decision to keep, only the balances, so the funding check's
  `funded: null` degradation does not apply. The read writes nothing
  (no intents, no audit entries), so polling it cannot change what the
  next submit sees; it is a GET, so a `read`-scope key suffices under
  auth.
- Adapters keep the "cover every route" invariant: new
  `get_wallet_balances` MCP tool and LangChain client method + tool
  (`langchain_rvn` now builds 26 tools). The OpenAPI spec gained the
  route plus a `WalletBalances` schema (the drift test covers it).
  `initialize` now reports server version 0.38.0 (`src/mcp.ts`,
  `package.json`, `langchain_rvn/pyproject.toml`); README route table
  gained the row and a new "Wallet balances" section.
- New `pnpm test:wallet` (`demo/wallet-test.ts`, 19 checks): mock units
  (fresh wallet, fee debiting, sorting, units carriage, transfer
  keeping the mock total, unique singleton), real-client units against
  a stubbed fetch (verbose + plain-number entries, zero-balance skip,
  null list, a throwing node rejecting so the route can answer 502),
  and a booted-API integration (fresh wallet, issues appearing with
  balance + units and the RVN fee debited, read purity, and an auth-on
  leg — keyless 401, read-only key 200, write-only key 403, operator
  200). `demo/mcp-smoke.ts` gained section 27 (issue, balances list the
  coin, RVN below the 1,000,000 start, no audit entries) and the
  tools/list check now includes `get_wallet_balances`;
  `pnpm test:langchain` updated (26 tools, client + tool balances
  shape). `pnpm demo`, `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:archive`, `pnpm test:migrations`,
  `pnpm test:partition`, `pnpm test:webhooks`,
  `pnpm test:ratelimit`, `pnpm test:metrics`,
  `pnpm test:quorum`, `pnpm test:auth`, `pnpm test:mcp-auth`,
  `pnpm test:openapi`, `pnpm test:docs`,
  `pnpm test:hold-aging`, `pnpm test:policy-history`,
  `pnpm test:funding`, `pnpm test:funding-gate`,
  `pnpm test:langchain` still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:wallet` script. No
  local Postgres on this VM, so the Postgres live legs were skipped
  (as in recent sessions); the balances seam needs no migration. Two
  harness notes: the mcp-smoke section needed a fresh agent (the shared
  smoke agent's per-kind issue bucket from section 18 is exhausted for
  the hour) and the default policy's empty allowlist (the wallet test
  allowlists a provisioned address first, the funding test's pattern);
  four suites crashed in the first back-to-back sweep run (approvals,
  presets, migrations, webhooks) on port collisions between runs and
  all passed on re-run — no product code at fault.
- The wallet balances item is complete; the next top item is miner-fee
  estimation in the funding check.

## 2026-11-21 — v0.37.0 (Funding gate on real submits, item complete)

- Funding gate on real submits: the v0.36.0 funding check lived in
  simulate only, so a real submit that policy-ALLOWed but the wallet
  could not fund went to the node, failed there, and landed as a 502
  with an `EXECUTION_FAILED` audit entry. The gate now runs the same
  `checkFunding` / `applyFunding` check on the real path, in both
  places execution can happen. In `submit()`, a policy ALLOW is
  checked before the decision is stored and audited, so a doomed
  submit becomes a DENY carrying only `INSUFFICIENT_ASSET_BALANCE` /
  `INSUFFICIENT_RVN_BALANCE` (403, with the `funding` object in the
  body) — one `DECISION` audit entry with the final verdict, nothing
  executed, no `EXECUTION_FAILED`. A policy DENY or hold is reported
  exactly as evaluated, and a node that cannot answer (`funded: null`)
  leaves the ALLOW untouched, so execution itself stays the fallback
  verdict. In `resolveApproval()`, a hold that became unfundable while
  it waited is caught after re-evaluation and before execution — 403
  with the funding DENY, audited as a `DECISION` with `atApproval:
  true`, webhook `intent.denied`, and the hold ends instead of failing
  at the node.
- No new route or tool: the MCP / LangChain submit and approve
  descriptions now name the gate, and the OpenAPI spec's issue and
  approve descriptions do too (the transfer route already defers to
  issue's status codes). `initialize` now reports server version
  0.37.0 (`src/mcp.ts`, `package.json`,
  `langchain_rvn/pyproject.toml`); README funding section gained the
  gate.
- New `pnpm test:funding-gate` (`demo/funding-gate-test.ts`, 27 checks):
  funded issue / transfer / sub-asset / unique still execute; an
  over-balance transfer and a never-issued transfer 403 with the
  funding object, debit nothing (the full balance still transfers
  afterwards), are audited as decisions with no `EXECUTION_FAILED`,
  and are not pending (approve -> 409); a funded hold still approves
  and executes; and on a 100 RVN wallet a held issue is refused at
  approval time with the funding DENY audited `atApproval: true`.
  `demo/funding-test.ts` updated: the low-RVN real issue now expects
  the 403 gate refusal instead of the old 502. `pnpm demo`,
  `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:archive`, `pnpm test:migrations`,
  `pnpm test:partition`, `pnpm test:webhooks`,
  `pnpm test:ratelimit`, `pnpm test:metrics`,
  `pnpm test:quorum`, `pnpm test:auth`, `pnpm test:mcp-auth`,
  `pnpm test:openapi`, `pnpm test:docs`,
  `pnpm test:hold-aging`, `pnpm test:policy-history`,
  `pnpm test:funding`, `pnpm test:langchain` still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:funding-gate` script.
  No local Postgres on this VM, so the Postgres live legs were skipped
  (as in recent sessions). One mock-semantics note for future tests:
  the mock's `getAssetBalance` sums balances across all addresses, so
  a transfer can never drain the balance the funding check sees — the
  approval-time gate was proven with the RVN-fee case (a held issue on
  a 100 RVN wallet), not with a drained asset balance.
- The funding-gate item is complete; the next top item is the wallet
  balances endpoint.

## 2026-11-20 — v0.36.0 (Balance-aware simulate, item complete)

- Balance-aware simulate: `simulate` now answers the funding question
  as well as the policy question. New `src/policy/funding.ts` — the
  Ravencoin consensus issuance fees in base units (issue 500 RVN,
  reissue 100 RVN, sub-asset 100 RVN, unique 5 RVN),
  `fundingRequirementFor()` (a transfer needs the wallet to hold qty
  of the asset; a supply-creating op needs the RVN fee), read-only
  `checkFunding()` against the node, and `applyFunding()`, which flips
  a policy-ALLOW the wallet cannot fund into a DENY carrying only
  `INSUFFICIENT_ASSET_BALANCE` / `INSUFFICIENT_RVN_BALANCE`. The check
  runs only on ALLOW: a policy DENY or hold is reported as-is with no
  `funding` object, and a node that cannot answer leaves the ALLOW
  untouched (`funded: null`, error carried) instead of failing the
  simulation. The response carries the `funding` object (asset,
  requiredBaseUnits, balanceBaseUnits — null when the wallet holds
  none of the asset — funded, reasonCode) whenever the check ran.
- New `getAssetBalance` / `getRvnBalance` seam on `RvnNode`. The mock
  sums its ledger balances (its transfer can debit exactly that, so
  check and execution agree) and holds a wallet RVN balance seeded
  from `MOCK_RVN_BALANCE_BASE_UNITS` (default 1,000,000 RVN), debited
  by the issuance fee on every real issue / reissue / sub-asset /
  unique call — a failed call charges no fee, and a low-RVN mock
  refuses an issue the same way the simulation predicts. The real
  client reads `listmyassets` (verbose, with a plain-number fallback
  via `getassetdata`) and `getbalance`, converting decimals to base
  units with the new float-free `decimalToBaseUnits()`. The variable
  miner fee is deliberately not checked.
- No new route or tool: the MCP `simulate_intent` and LangChain
  `simulate_intent` descriptions now name the funding verdict, and the
  OpenAPI spec gained both reason codes plus the `funding` object on
  the simulate response. `initialize` now reports server version
  0.36.0 (`src/mcp.ts`, `package.json`,
  `langchain_rvn/pyproject.toml`); README route table gained the
  balance-aware note and a new "Balance-aware simulate" section.
- New `pnpm test:funding` (`demo/funding-test.ts`, 53 checks): fee
  constants, requirement mapping, decimal conversion, applyFunding
  flip and TTL preservation, checkFunding against the mock incl. a
  throwing node degrading to funded:null, mock fee debiting, and
  booted-API integrations — issue / transfer / sub-asset / unique
  funding reports, over-balance and never-issued transfers DENY,
  policy DENY / hold carry no funding object, zero side effects, and
  a second low-RVN API (100 RVN) proving an issue DENYs at 500 vs
  100 RVN while a unique ALLOWs at 5 RVN and a reissue ALLOWs at
  exactly the balance, with a real issue failing 502 the same way.
  `demo/simulate-test.ts` updated (the transfer ALLOW case now uses
  a really-issued asset; a never-issued transfer DENYs on funding).
  `pnpm demo`, `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:archive`, `pnpm test:migrations`,
  `pnpm test:partition`, `pnpm test:webhooks`,
  `pnpm test:ratelimit`, `pnpm test:metrics`,
  `pnpm test:quorum`, `pnpm test:auth`, `pnpm test:mcp-auth`,
  `pnpm test:openapi`, `pnpm test:docs`,
  `pnpm test:hold-aging`, `pnpm test:policy-history`,
  `pnpm test:langchain` still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:funding` script. No
  local Postgres on this VM, so the Postgres live legs were skipped
  (as in recent sessions). The real-node `listmyassets` /
  `getbalance` path is implemented against the documented RPC shapes
  and is NOT verified against a live ravend (no live node here) — the
  mock leg is what the suite exercises. One real bug caught by the
  test before landing: `decimalToBaseUnits` rejected small RPC
  amounts because `String(0.00000001)` is `'1e-8'` — the converter
  now expands scientific notation before parsing.
- The balance-aware simulate item is complete; the next top items are
  the five newly appended backlog items (funding gate on real
  submits, wallet balances endpoint, miner-fee estimation, mainnet
  guardrail, per-agent wallets).

## 2026-11-19 — v0.35.0 (Policy history + rollback, item complete)

- Policy history + rollback: a PUT or preset apply no longer loses the
  old policy. New `src/policy/history.ts` — `PolicyVersion` (versionId,
  agentId, the snapshotted policy, replacedAtMs, replacedBy `put` /
  `preset` / `rollback`, plus `preset` when the version came from a
  preset apply and `sourceVersionId` when it was replaced by a
  rollback), `policyHistoryLimitFromEnv()` (lenient:
  `RVN_POLICY_HISTORY_LIMIT`, default 10, range 1..100; malformed
  values fall back to the default, never a startup crash),
  `newPolicyVersion()`, and `pruneVersions()` (newest N).
- New `history` / `getVersion` / `recordVersion` seam on `PolicyStore`
  (memory + Postgres): the server archives the agent's own stored
  policy before every replacement — the `*` default is never archived,
  and an agent with no stored policy has nothing to archive — keeping
  the last N versions per agent. Migration `0006_policy_history`
  (`policy_history` table: JSONB policy, `replaced_by` CHECK, agent
  index). New `GET /v1/policies/:agentId/history` (newest first,
  `?limit=` clamped 1..100, same per-agent binding as the other policy
  routes) and `POST /v1/policies/:agentId/rollback` (body `versionId`;
  unknown id 404s, missing id 400s, nothing changes; the restored
  policy becomes live and the policy it replaces is archived as a new
  version with `sourceVersionId`, so a rollback is itself undoable;
  audited as POLICY_REPLACED naming the source version). `/v1/health`
  reports `policyHistory.limit`.
- Adapters keep the "cover every route" invariant: new
  `get_policy_history` / `rollback_policy` MCP tools and LangChain
  client methods + tools (`langchain_rvn` now builds 25 tools).
  `initialize` now reports server version 0.35.0 (`src/mcp.ts`,
  `package.json`, `langchain_rvn/pyproject.toml`); README route table
  gained the history and rollback rows. The OpenAPI spec gained both
  routes plus a `PolicyVersion` schema and a new shared `NotFound`
  response component (the rollback route's 404 previously had no
  component to reference).
- New `pnpm test:policy-history` (`demo/policy-history-test.ts`, 47
  checks): limit parsing (defaults, valid, non-numeric / below-min /
  above-max / fractional fallbacks, max value), version snapshot
  fields (distinct ids, preset / sourceVersionId carriage), prune
  (newest N, under-limit, limit 0 keeps one), and a booted-API
  integration — health reports the limit; fresh history empty; first
  PUT archives nothing (no previous own policy); second PUT archives
  the first policy with source `put`; preset apply archives newest-
  first with source `preset` and the preset name; `?limit=1` caps the
  rows; rollback restores the named version and the live policy reads
  back; the rollback archives the replaced policy with
  `sourceVersionId`, and rolling back that version restores the preset
  policy (rollback is undoable); unknown version 404s, missing
  versionId 400s, both leave the live policy alone; the rollback is
  audited as POLICY_REPLACED with `rollbackFrom`; chain valid. A
  second API with `RVN_POLICY_HISTORY_LIMIT=2` proves the cap (4 PUTs
  → 2 versions, oldest dropped and no longer rollbackable), and an
  auth-on API proves a per-agent key reads only its own history (403
  on another agent's history and rollback). `pnpm test:store` gained
  history-seam checks in the shared suite (both backends);
  `demo/migration-test.ts` and `demo/partition-test.ts` updated for
  migration 0006; `demo/mcp-smoke.ts` gained a policy-history section
  (6 checks) and its openapi/docs version expectations moved to
  0.35.0; `pnpm test:langchain` updated (25 tools, client + tool
  history/rollback shape). `pnpm demo`, `pnpm mcp-smoke`,
  `pnpm test:approvals`, `pnpm test:telegram-callback`,
  `pnpm test:simulate`, `pnpm test:reissue`,
  `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:archive`, `pnpm test:migrations`,
  `pnpm test:partition`, `pnpm test:webhooks`,
  `pnpm test:ratelimit`, `pnpm test:metrics`,
  `pnpm test:quorum`, `pnpm test:auth`, `pnpm test:mcp-auth`,
  `pnpm test:openapi`, `pnpm test:docs`, `pnpm test:langchain`
  still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:policy-history`
  script. No local Postgres on this VM, so the Postgres live legs
  were skipped (as in recent sessions); the migration is validated by
  the fake-pool runner in `pnpm test:migrations` and the new SQL by
  the shared store-suite seam checks. Two version stragglers caught
  by the drift checks and fixed in the same session: the partition
  test's hardcoded five-migration expectations and the mcp-auth
  version expectation, both now six migrations / 0.35.0.
- The policy history + rollback item is complete; the next top item
  is balance-aware simulate.

## 2026-11-18 — v0.34.0 (Hold-aging alerts, item complete)

- Hold-aging alerts: a hold that sits unapproved is silent no more. New
  `src/approvals/hold-aging.ts` — `holdAgingConfigFromEnv()` (lenient:
  `RVN_HOLD_ALERT_AFTER_MS`, default 3600000 = 1h, range 1000..7d;
  `RVN_HOLD_ALERT_CHECK_MS`, default 60000, range 1000..1h; invalid
  values fall back to the defaults, never a startup crash),
  `formatAgeMs()` ("45s" / "5m" / "1h 5m" / "2d 3h"),
  `quorumProgressOf()` / `holdAgingInfoOf()` (the n/N of M progress for
  the payload), `isHoldAgingDue()`, and the `checkHoldAging()` sweep
  worker. Once a pending hold is older than the threshold the sweep
  re-notifies the approvers exactly once per hold: a Telegram reminder
  (`notifyAging` on the notifier interface — `formatHoldAgingMessage`
  carries the hold's age and quorum progress, with the same
  Approve/Deny buttons so the approver can act from the reminder) plus
  a new `intent.hold_aging` webhook event (the fifth event type;
  `holdAging: { ageMs, quorum? }` on the payload, subscribable per
  endpoint like the other four). The alert is audited as
  `HOLD_AGING_ALERT` (new audit kind, with ageMs, notified, and the
  quorum counts).
- The "once" is a persisted `Decision.holdAlertedAtMs` flag — both
  stores JSON-serialize decisions, so no migration was needed — and the
  sweep runs on an `unref`'d interval inside the server plus once at
  boot, so a restart re-alerts holds that aged while the server was
  down but never double-fires one that already alerted. A channel
  failure never blocks the other channel, the audit, or the flag; a
  hold whose flag could not be persisted is not counted as alerted, so
  the next sweep retries it instead of silently dropping the alert.
  Approving or denying a hold clears the alert inherently: the decision
  leaves REQUIRE_APPROVAL, so it is no longer pending and the sweep
  never sees it again. `/v1/health` reports `holdAging` (threshold,
  interval, whether any channel is configured). No new route or tool:
  the adapters keep the "cover every route" invariant unchanged.
- New `pnpm test:hold-aging` (`demo/hold-aging-test.ts`, 71 checks):
  config parsing (defaults, valid, non-numeric / below-min / above-max /
  fractional fallbacks, max values), age formatting, due/once-per-hold
  logic (young, old, exactly-at-threshold, already-alerted, ALLOW/DENY
  never due), quorum progress (no quorum, with/without roster, payload
  shape), the aging message (age, quorum line, approve curl), sweep
  worker units (young silent, old alerts once with notify + webhook +
  audit + mark, second sweep silent, quorum counts in webhook and
  audit, notifier failure still webhooks/audits/marks, webhook failure
  still notifies/audits/marks, mark failure not counted and retried),
  and a booted-API integration (health reports the config; a transfer
  hold alerts after 1.5s with one Telegram reminder and one
  `intent.hold_aging` event carrying age >= threshold; the
  `HOLD_AGING_ALERT` audit entry lands; the hold stays pending; no
  second alert on later sweeps; approving clears it; a quorum hold's
  payload and reminder report 0/2, and denying it clears it too).
  `pnpm demo`, `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:archive`, `pnpm test:migrations`,
  `pnpm test:partition`, `pnpm test:webhooks`,
  `pnpm test:ratelimit`, `pnpm test:metrics`,
  `pnpm test:quorum`, `pnpm test:auth`, `pnpm test:mcp-auth`,
  `pnpm test:openapi`, `pnpm test:docs`, `pnpm test:langchain`
  still green. `initialize` now reports server version 0.34.0
  (`src/mcp.ts`, `package.json`, `langchain_rvn/pyproject.toml`);
  README gained the hold-aging section and the webhook event list now
  names `intent.hold_aging`.
- Two version stragglers caught by the drift checks and fixed in the
  same session: `src/openapi.ts` `info.version` still said 0.33.0
  (the openapi/docs tests compare it against package.json), and the
  mcp-auth / mcp-smoke version expectations updated to 0.34.0.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:hold-aging` script. No
  local Postgres on this VM, so the Postgres live legs were skipped (as
  in recent sessions); the decision flag needs no migration since both
  stores serialize decisions as JSON. Two test-harness issues fixed
  while verifying (no product code at fault): the mcp-smoke suite
  needs a live API on port 3001 first (its first check is "API is
  running"), and the hold-aging integration initially used a 400ms
  sweep interval below the enforced 1000ms minimum and the transfer
  route's `destination` field (not the `toAddress` alias).
- The hold-aging alerts item is complete; the next top item is policy
  history + rollback.

## 2026-11-17 — v0.33.0 (Generated docs page, slice 2 — item complete)

- OpenAPI spec, slice 2: the contract now renders as a human-readable HTML
  docs page, completing the item. New `src/docs.ts` — pure
  `renderDocsHtml(openApiDocument)`, no dependencies: a single
  self-contained HTML page (inline CSS, no external assets, no
  JavaScript) with the title/version, a link to `/v1/openapi.json`, a
  decision-model section (ALLOW / REQUIRE_APPROVAL / DENY plus the full
  reason-code list from the Decision schema), and every operation grouped
  by tag with its method badge, path, summary, description, parameters
  table, request-body schema, and responses. Schemas render readably:
  `$ref`s inline one level deep (deeper or cyclic refs render by name),
  objects as property lists with required flags, arrays as "array of …",
  enums as their values. Everything from the document is HTML-escaped, so
  a description carrying markup renders as text, never as markup.
- New `GET /v1/docs` (in the spec, so the drift check covers it):
  regenerates the page from the spec on every request, so it can never
  drift from the contract the way a separately maintained docs page
  would; unauthenticated like `/v1/openapi.json` — the docs are the same
  public contract, rendered for reading — and the auth exemption is
  specific (the auth-on test proves `/v1/metrics` still 401s without a
  key). Served as `text/html; charset=utf-8`.
- Adapters keep the "cover every route" invariant: new `get_docs` MCP
  tool (a new `apiText()` fetch path, since the route returns HTML rather
  than JSON) and a LangChain client method + tool (`langchain_rvn` now
  builds 23 tools; the client gained a `_call_text()` transport for the
  HTML route). `initialize` now reports server version 0.33.0
  (`src/mcp.ts`, `package.json`, `langchain_rvn/pyproject.toml`); README
  route table gained the docs row and the OpenAPI contract section now
  names the page, and the auth section names the docs exemption.
- New `pnpm test:docs` (`demo/docs-test.ts`, 15 checks): render units on
  the real spec (title/version, contract link, no external assets, every
  one of the 28 spec operations, all 14 reason codes, the Decision schema
  properties, the decision-model section), hostile-document escaping
  (`<script>` in a description renders as `&lt;script&gt;`, an unknown
  `$ref` renders its name instead of crashing), a minimal doc rendering,
  and a booted-API integration (200 text/html, served page byte-identical
  to the rendered spec, every spec path present, auth-on exemption
  specific). `demo/mcp-smoke.ts` gained a `get_docs` section (5th check
  family: tools/list exposes it, the call returns the HTML at the package
  version with every spec path and the decision model) and its
  `get_openapi` section now asserts `/v1/docs` is in the spec;
  `pnpm test:langchain` updated (23 tools, client + tool docs shape).
  `pnpm demo`, `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:archive`, `pnpm test:migrations`,
  `pnpm test:partition`, `pnpm test:webhooks`,
  `pnpm test:ratelimit`, `pnpm test:metrics`,
  `pnpm test:quorum`, `pnpm test:auth`, `pnpm test:mcp-auth`,
  `pnpm test:openapi` still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:docs` script. No local
  Postgres on this VM, so the Postgres live legs were skipped (as in
  recent sessions). One harness quirk caught while verifying: a
  verification loop whose `ls` glob matched nothing fed an empty
  argument to `tsx`, which sat at a REPL waiting on stdin — the suites
  were re-run individually with `timeout` guards instead; no product
  code was at fault.
- The OpenAPI spec item is complete; the next top item is hold-aging
  alerts.

## 2026-11-16 — v0.32.0 (OpenAPI spec + drift test, slice 1 — item partial)

- OpenAPI spec, slice 1: the API's machine-readable contract is now
  hand-maintained in `src/openapi.ts` and served verbatim at
  `GET /v1/openapi.json` (OpenAPI 3.0.3, 27 routes: every route,
  decision shape, the full reason-code enum, per-route request/response
  shapes and error statuses — 400/401/403/404/409/410/429/502 where each
  applies). The route is unauthenticated like `/v1/health`: the contract
  is public, so agents can fetch it before they hold a key.
- New `pnpm test:openapi` (`demo/openapi-test.ts`): document-shape checks
  (OpenAPI 3.0.3, `info.version` matches `package.json`, every operation
  has a summary and responses, every tag exists, every `$ref` resolves to
  a declared component, every `{param}` in a path is declared, and the
  reason-code enum covers every code the policy evaluator and the server
  gates can emit); the drift check (the route registrations parsed out of
  `src/server.ts` must be exactly the spec's method+path set, in both
  directions — a route added without a spec entry, or a spec entry for a
  removed route, fails the build); and a booted-API integration (the served
  document is byte-identical to the module, every spec operation is probed
  against the live server and never answers Fastify's route-not-found 404,
  and on a second auth-on API the contract stays open without a key while
  `/v1/metrics` still 401s — the exemption is specific, not auth broken).
- Adapters keep the "cover every route" invariant: new `get_openapi` MCP
  tool (a section 24 in `pnpm mcp-smoke` proves tools/list exposes it and
  the call returns the 3.0.3 contract at the package version with the
  Decision reason-code enum) and a LangChain client method + tool
  (`langchain_rvn` now builds 22 tools). `initialize` now reports server
  version 0.32.0 (`src/mcp.ts`, `package.json`,
  `langchain_rvn/pyproject.toml`); README route table gained the openapi
  row (plus the previously missing sub-asset, unique-asset, and Telegram
  webhook rows) and a new "OpenAPI contract" section, and the auth section
  now names the openapi exemption.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:openapi` script. No
  local Postgres on this VM, so the Postgres live legs were skipped
  (as in recent sessions).
- Remainder of the OpenAPI spec item: generated docs (an HTML docs page
  served from the spec).

## 2026-11-15 — v0.31.0 (Per-key scopes, slice 3 — item complete)

- API-key authentication, slice 3: per-key scopes, completing the item.
  Every issued key now carries an optional scope list — `'read'`
  (GET/HEAD routes) and `'write'` (POST/PUT/DELETE) — so an operator
  can hand out read-only keys for monitoring agents and write-only keys
  for submitters that never need to read. New in `src/auth/keys.ts`:
  the `ApiScope` type, `parseScopes()` (strict: a non-empty array of
  known scopes, deduplicated and returned in canonical order; anything
  else is invalid), `scopesOf()` (lenient: a missing or malformed
  stored list degrades to full access, never a crash — so keys issued
  before v0.31.0 keep working unchanged), and `keyAllowsScope()`;
  `generateApiKey()` takes optional scopes and defaults to full
  access. Migration `0005_api_key_scopes` adds a nullable `scopes
  TEXT[]` column to `api_keys` (NULL = full access, with a CHECK
  keeping garbage out of the column); the Postgres store round-trips
  the array and the memory store carries it on the record.
- The server's auth gate enforces scopes after the admin check: a
  non-operator key without the needed scope gets 403, audited as
  `AUTH_FAILED` with reason `scope_insufficient` (key prefix only,
  never the key). The rule is method-based on purpose: `POST
  /v1/intents/simulate` needs the `write` scope even though it has no
  side effects, so there are no per-route carve-outs to forget. The
  operator key is always full-scope. `POST /v1/admin/api-keys`
  accepts optional `scopes` in the issue body — an invalid list
  (unknown scope, empty array, non-array) is a 400, so a half-valid
  request can never silently mint a full-access key — and listings
  show each key's scopes; the `API_KEY_ISSUED` audit entry records
  them too. No new route or tool: a scoped key's MCP/LangChain submits
  surface the 403 as an error through the existing error paths, while
  its reads work unchanged.
- `pnpm test:auth` extended (now 85 checks): scope parse/resolve
  units (canonical ordering, dedup, empty/unknown/non-array/non-string
  rejections, unscoped and malformed records degrading to full access,
  `generateApiKey` storing the requested scopes, public view carrying
  scopes but no hash) and an auth-on integration — a read-only key
  lists assets and reads its own policy but gets 403 on submit, policy
  PUT, simulate, and approve; a write-only key gets 403 on GETs and
  submits; unknown/empty/non-array scope lists 400 at issue time;
  omitted scopes issue a full-access key that submits; the admin list
  shows each key's scopes; scope denials are audited with reason
  `scope_insufficient`. `pnpm test:store` gained scoped-key round-trip
  checks (scope list preserved, legacy unscoped record reads back
  without scopes) on both backends; `demo/mcp-auth-test.ts` gained a
  read-only MCP section (list and policy read work, issue 403s as an
  error); `demo/migration-test.ts` and `demo/partition-test.ts` updated
  for migration 0005. `pnpm demo`, `pnpm mcp-smoke`,
  `pnpm test:approvals`, `pnpm test:telegram-callback`,
  `pnpm test:simulate`, `pnpm test:reissue`,
  `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:archive`, `pnpm test:migrations`,
  `pnpm test:partition`, `pnpm test:webhooks`,
  `pnpm test:ratelimit`, `pnpm test:metrics`,
  `pnpm test:quorum`, `pnpm test:auth`, `pnpm test:mcp-auth`,
  `pnpm test:langchain` still green. `initialize` now reports server
  version 0.31.0 (`src/mcp.ts`, `package.json`,
  `langchain_rvn/pyproject.toml`); README route table and auth section
  document scopes.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content. No local Postgres on this VM, so the Postgres
  live legs were skipped (as in recent sessions); the migration is
  validated by the fake-pool runner in `pnpm test:migrations`. One
  pre-existing quirk re-confirmed while verifying: `pnpm mcp-smoke`
  is not idempotent against a reused server — the second run 429s on
  the rate-limit bucket the first run left behind — so it was verified
  once per fresh server, as the documented flow does.
- The API-key authentication item is complete; the next top item is
  the OpenAPI spec.

## 2026-11-14 — v0.30.0 (MCP + LangChain key passthrough, slice 2 — item partial)

- API-key authentication, slice 2: the MCP server and the LangChain
  client pass the key through, so both adapters work against an
  auth-on API. The MCP server reads `RVN_API_KEY` from its
  environment and sends it as `Authorization: Bearer <key>` on every
  proxied request (an empty value counts as unset, so auth-off APIs
  work exactly as before); the startup log says only whether a key is
  set — the key itself never appears in logs. A 401 from the API now
  surfaces as `isError` on every tool, including the three submit
  tools (`issue_asset`, `reissue_asset`, `transfer_asset`) that
  previously treated only 403/429 as errors, so a missing or revoked
  key is loud instead of a success-shaped payload.
- The LangChain client takes an `api_key` argument (an explicit key
  wins over the `RVN_API_KEY` env var, which is the fallback; an
  empty string means no key) and sends the same Bearer header on
  every request. A 401 raises `RvnApiError` with status 401 — the
  submit routes' 403 pass-through is untouched, so DENY decisions
  still return their payload — and the LangChain tools turn the 401
  into `{"error", "status": 401}`. No new tools: the key rides the
  existing client and proxies.
- `initialize` now reports server version 0.30.0 (`src/mcp.ts`,
  `package.json`, `langchain_rvn/pyproject.toml`); README gained the
  `RVN_API_KEY` config for the MCP server and the `api_key` example
  for the LangChain client, and the auth section no longer says the
  adapters need auth off (it also corrects the stale "17 tools" to
  21).
- New `pnpm test:mcp-auth` (`demo/mcp-auth-test.ts`, 14 checks):
  boots its own auth-on API, issues a per-agent key through the
  operator key, and proves the keyed MCP server lists assets, issues
  as its own agent (ALLOW), and 403s as another agent (policy read
  included); a keyless MCP server 401s on list/issue/transfer, a
  wrong-key server 401s on list, and the keyed server's stderr is
  asserted to never contain the raw key; the audit chain stays
  valid. `pnpm test:langchain` gained an auth-on section (keyless
  and wrong-key clients raise 401, health stays open, keyed client
  issues ALLOW, env-var pickup with explicit-argument override,
  agent-mismatch 403 payload, keyed tool issue, keyless tool 401).
  `pnpm demo`, `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:archive`, `pnpm test:migrations`,
  `pnpm test:partition`, `pnpm test:webhooks`,
  `pnpm test:ratelimit`, `pnpm test:metrics`,
  `pnpm test:quorum`, `pnpm test:auth` still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:mcp-auth` script. No
  local Postgres on this VM, so the Postgres live legs were skipped
  (as in recent sessions).
- Remainder of the API-key authentication item: per-key scopes (e.g.
  read-only keys).

## 2026-11-13 — v0.29.0 (API-key authentication, slice 1 — item partial)

- API-key authentication, slice 1: the core auth — key issuance and
  verification, the REST gate, per-agent binding, and the admin surface.
  New `src/auth/keys.ts`: `generateApiKey()` issues `rvn_` + 32 random
  hex chars (128 bits of entropy) and stores only the SHA-256 hash, so
  the raw key is shown once at issue time and can never be recovered
  from the record; `verifyApiKey()` compares hashes in constant time
  (a revoked record never verifies, a malformed stored hash never
  throws); `authConfigFromEnv()` turns auth on when
  `RVN_AUTH_ENABLED=true` or when `RVN_OPERATOR_API_KEY` is set — a
  shorter-than-16-characters operator key is ignored entirely rather
  than becoming a weak credential; `verifyOperatorKey()` verifies the
  env-seeded operator key in memory; `parseBearerHeader()` extracts
  the token from `Authorization: Bearer <key>`; `publicApiKey()`
  strips the hash for listings.
- New `apikeys` seam on the `Store` interface — issue / getByHash /
  getById / list / revoke — implemented on the memory store and on
  Postgres behind migration `0004_api_keys` (`id`, `agent_id`,
  `key_hash` unique, `key_prefix`, `created_at_ms`, `revoked_at_ms`).
  Revocation sets the timestamp instead of deleting the row, so a
  revoked key stays auditable and its hash can never be re-issued as a
  live key by accident; `getByHash` returns revoked records unchanged
  and the verifier is what refuses them. The memory store's revoke
  keeps the original revocation time on a second call, matching the
  Postgres `UPDATE ... WHERE revoked_at_ms IS NULL`.
- The server gates the REST surface in an `onRequest` hook: with auth
  on, every `/v1` route except `/v1/health` (liveness) and
  `/v1/telegram/webhook` (which has its own Telegram secret check)
  requires a Bearer key — the env-seeded operator key, or an issued
  key resolved by hash from the store. A missing or wrong key gets 401
  and the attempt is audited as `AUTH_FAILED` (new audit kind) with
  the key prefix only, never the key itself. The admin surface
  additionally requires the operator key (403 otherwise, also
  audited). A non-operator key may only act as its own agent: submits
  (`issue` / `reissue` / `subasset` / `unique` / `transfer` /
  `simulate`) and the agent-scoped reads and writes (policies,
  ratelimit, anomaly) return 403 on a mismatch — audited as
  AUTH_FAILED with reason `agent_mismatch` — and an omitted `agentId`
  defaults to the key's agent instead of `agent-1`. The operator key
  may act as any agent. Approve/deny and the global reads (assets,
  pending, audit, metrics, archive) need any valid key, with no agent
  binding in this slice.
- Admin surface (operator key only): `POST /v1/admin/api-keys`
  (`{ agentId }` → `{ key, record }`, audited as `API_KEY_ISSUED`,
  new audit kind), `GET /v1/admin/api-keys` (optional `?agentId=`,
  public view only — id, agent, prefix, timestamps, revocation — no
  hash, no raw key), `POST /v1/admin/api-keys/:id/revoke` (audited as
  `API_KEY_REVOKED`, new audit kind; revocation takes effect
  immediately — the next request with that key gets 401; unknown id
  404s; a second revoke keeps the original time). `/v1/health`
  reports `auth: { enabled, operatorKeyConfigured, keys }` (live-key
  count, best-effort so a store read failure never takes the liveness
  check down). With auth off — the default — the hook is a no-op and
  the identity is the operator, so the demo loop and every existing
  suite run exactly as before.
- `initialize` now reports server version 0.29.0 (`src/mcp.ts`,
  `package.json`, `langchain_rvn/pyproject.toml`); README route table
  gained the admin rows and a new API-key authentication section.
- New `pnpm test:auth` (`demo/auth-test.ts`, 55 checks): key/hash/
  verify/Bearer/env units (format, uniqueness, hash-only storage,
  wrong/revoked/malformed keys, short operator key ignored, operator
  verification, public view carries no hash); an auth-off integration
  (health reports disabled, admin issues and submits work without a
  key); and an auth-on integration (health stays open and reports
  enabled with the live-key count, 401 without a key or with a wrong
  key, metrics gated, Telegram webhook exempt, operator issues a
  per-agent key shown once, listing carries the prefix but no hash,
  agent key submits as its own agent and defaults to it when agentId
  is omitted, 403 acting as another agent or on the admin surface,
  operator acts as any agent, revoke → immediate 401, revoked key
  stays listed with its time, unknown revoke 404s, missing agentId
  400s, AUTH_FAILED / API_KEY_ISSUED / API_KEY_REVOKED audit entries,
  chain valid). `pnpm test:store` gained api-key seam checks (both
  backends; Postgres leg skipped here, no local Postgres) and its
  TRUNCATE now includes `api_keys`; `demo/migration-test.ts` and
  `demo/partition-test.ts` updated for migration 0004. `pnpm demo`,
  `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:archive`, `pnpm test:migrations`,
  `pnpm test:partition`, `pnpm test:webhooks`,
  `pnpm test:ratelimit`, `pnpm test:metrics`,
  `pnpm test:quorum`, `pnpm test:langchain` still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:auth` script. No local
  Postgres on this VM, so the Postgres live legs were skipped (as in
  recent sessions); the migration is validated by the fake-pool runner
  in `pnpm test:migrations`. One pre-existing quirk confirmed while
  verifying: `pnpm mcp-smoke` is not idempotent against a reused
  server — a second run 429s on the rate-limit bucket the first run
  left behind — so it was verified once per fresh server, as the
  documented flow does.
- Remainder of the API-key authentication item: the MCP server and
  LangChain client passing the key through, and per-key scopes (e.g.
  read-only keys).

## 2026-11-12 — v0.28.0 (Approver roster for multi-approver quorum, slice 2 — item complete)

- Approver roster (M) for multi-approver quorum, completing the item:
  a policy-defined set of approver identities, so only roster members
  count toward quorum and a pending hold reports n/N of M. New optional
  policy field `quorumApprovers` (string array). `normalizeRoster()` in
  `src/policy/quorum.ts` parses it leniently for stored policies
  (trim, drop empty/non-string entries, dedup; a non-array or
  all-empty value means no roster, never a crash), and
  `validateQuorumFields()` enforces it strictly on PUT and preset
  overrides — a roster with no count or no threshold is half-configured,
  empty/non-string entries are rejected, and a required count above the
  roster size is rejected (a quorum that can never be met is a config
  error, not a policy). A quorum without a roster keeps the v0.27.0
  behavior: any N distinct approvers count.
- `evaluateIntent` snapshots the roster onto the decision
  (`Decision.quorumApprovers`) with the count, so the stored decision is
  the authority at approval time: a policy change after the hold can
  neither add nor remove approvers from that hold. `resolveApproval`
  rejects a non-roster approver with 403 (the count does not move,
  nothing is recorded) and reports `approversTotal: M` on every quorum
  response — the 202 partial approval, the 202 already-counted reply,
  the 403, and the final 200 — so a pending hold reports n/N of M
  through its decision, pending list included, with no route change.
  A deny by any single approver still ends a hold outright, roster or
  not: the roster gates approvals toward quorum, not the deny. The
  Telegram webhook shares the same path, so a tap from a non-roster
  `telegram:<name>` identity gets the not-on-the-roster toast and the
  hold message stays up. `simulate` reports the roster with zero side
  effects, like every other gate.
- Adapters keep the "cover every route" invariant with no new tool:
  the MCP `approve_intent` / `set_policy` / `pending_intents` and
  LangChain `approve_intent` descriptions now name the roster, and
  `applyPreset` accepts `quorumApprovers` as an override.
  `initialize` now reports server version 0.28.0 (`src/mcp.ts`,
  `package.json`, `langchain_rvn/pyproject.toml`); README approve row
  gained the roster note.
- New `pnpm test:quorum` coverage (now 93 checks): roster
  normalization and strict-validation units (trim/dedup/drop-empties,
  non-array and all-empty degrade to no roster, count above roster
  size / roster-only / empty / non-string entries all rejected); PUT
  400s for the roster cases that leave the stored policy untouched;
  preset overrides (count above roster rejected, valid roster
  applies); and a full roster integration — a hold snapshots M=3
  with quorumRequired 2, pending reports 0/2 of 3, an outsider gets
  403 with the count unmoved, a roster member approves 1/2 of 3, a
  repeat still counts 1, a policy roster swapped after the hold
  cannot approve it (the stored roster governs), the second roster
  member executes 2/2 of 3, a non-roster deny still ends a hold, and
  simulate reports the roster. `demo/mcp-smoke.ts` gained a roster
  section (5 checks). `pnpm demo`, `pnpm mcp-smoke`,
  `pnpm test:approvals`, `pnpm test:telegram-callback`,
  `pnpm test:simulate`, `pnpm test:reissue`,
  `pnpm test:subasset`, `pnpm test:unique`, `pnpm test:presets`,
  `pnpm test:anomaly`, `pnpm test:store`, `pnpm test:archive`,
  `pnpm test:migrations`, `pnpm test:partition`,
  `pnpm test:webhooks`, `pnpm test:ratelimit`,
  `pnpm test:metrics`, `pnpm test:langchain` still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content.
- The multi-approver quorum item is complete; the next top item is
  API-key authentication (first of five newly appended backlog items).

## 2026-11-11 — v0.27.0 (Multi-approver quorum, slice 1 — item partial)

- Multi-approver quorum for high-value holds, slice 1: policy fields
  plus approval counting on the HTTP approve path (the Telegram button
  path shares the same resolution code, so distinct-approver counting
  rides along). New optional policy fields — `quorumApprovals`
  (distinct approvers required, integer >= 2), `quorumAboveIssueQtyBaseUnits`
  and `quorumAboveTransferQtyBaseUnits` (non-negative integer decimal
  strings): intents whose qty sits above the applicable threshold need
  N distinct approvers instead of one; below it a single approver
  still suffices, so every existing flow is unchanged.
- New `src/policy/quorum.ts`, following the established lenient/strict
  split: `quorumConfigFromPolicy()` resolves a stored policy leniently
  (quorum is active only when the count is an integer >= 2 AND at least
  one threshold parses — a count of 1, a missing side, or a malformed
  threshold degrades to no quorum, never a crash), and
  `validateQuorumFields()` rejects strictly on PUT and preset
  overrides (count below 2, a count with no threshold, a threshold
  with no count, malformed/negative thresholds all 400, nothing
  stored). `applyPreset` accepts all three fields as overrides with
  the same checks.
- `evaluateIntent` marks quorum holds on the decision itself
  (`Decision.quorumRequired: N`): the count is attached to every
  REQUIRE_APPROVAL decision whose qty is above the quorum threshold,
  whatever else held it, and a would-be-ALLOW intent above the
  threshold is held with reason code `QUORUM_REQUIRED` instead of
  being allowed. The stored decision is the authority at approval
  time, so a policy change after the hold can neither silently drop
  nor add a quorum.
- `resolveApproval` counts distinct approver identities on the stored
  decision (`Decision.approvals`, persisted with the decision in both
  the memory and Postgres stores, so a restart cannot lose the count):
  the first approval returns 202 with `approvalsReceived` /
  `approvalsRequired` and executes nothing; the same approver approving
  again returns 202 with `alreadyCounted: true` and the count
  unchanged; the Nth distinct approver re-evaluates and executes
  (200 + txid, with the full count in the response). A deny by any
  single approver still ends the hold outright. Each recorded approval
  is audited as an `APPROVAL` entry carrying the running count. The
  Telegram webhook answers a partial approval with an n/N toast and
  leaves the hold message up (only a final 200 edits it); a tap from
  the same `telegram:<name>` identity counts once, so one person
  tapping Approve twice cannot meet a quorum alone. `simulate`
  reports the quorum decision with zero side effects, like every other
  gate.
- Adapters keep the "cover every route" invariant with no new tool:
  the MCP `approve_intent` and LangChain `approve_intent` already
  proxy the route (a 202 is a success, not an error), and their
  descriptions now name the quorum progress. `initialize` now reports
  server version 0.27.0 (`src/mcp.ts`, `package.json`,
  `langchain_rvn/pyproject.toml`); README approve row gained the
  quorum note.
- New `pnpm test:quorum` (`demo/quorum-test.ts`, 57 checks):
  parse/validate units (lenient degradation, strict rejections incl.
  half-configured quorums); PUT 400s that leave the stored policy
  untouched and the same validation on preset overrides; a
  below-threshold hold executing on one approval with no
  `quorumRequired`; a quorum hold — 202 with 1/2 and no txid, still
  pending, no supply created, repeat approval still 1, second distinct
  approver executes 2/2 and the hold leaves pending, re-approve 409;
  a single deny ending a quorum hold; a transfer above the transfer
  quorum threshold (but below the approval threshold) holding with
  `QUORUM_REQUIRED` and executing on the second approver; simulate
  reporting the quorum decision with no audit entries and no pending
  intent, and a 404 on approving the simulated id; chain valid at the
  end. `demo/mcp-smoke.ts` gained a quorum section (5 checks: set
  policy, hold with quorumRequired 2, first approval 202 1/2, repeat
  still 1, second approver executes). `pnpm test:langchain` updated
  (21 tools, approve docstring) — all green. `pnpm demo`,
  `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:archive`, `pnpm test:migrations`,
  `pnpm test:partition`, `pnpm test:webhooks`,
  `pnpm test:ratelimit`, `pnpm test:metrics` still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:quorum` script.
- Remainder of the multi-approver quorum item: an approver roster (M)
  — a policy-defined set of approver identities, so only roster
  members count toward quorum.

## 2026-11-10 — v0.26.0 (Ops metrics endpoint, item complete)

- New `GET /v1/metrics` (JSON, no new deps): decision counts by kind
  and reason code, rate-limit 429s by agent and kind, webhook delivery
  successes/failures by endpoint, approval hold age (oldest pending),
  and the store backend — so an operator can monitor the API without
  scraping the audit log. Read-only and unauthenticated like
  `/v1/health` (localhost-only bind is the existing posture); the
  payload carries no policy internals and no secrets (agent ids, intent
  kinds, reason codes, webhook endpoint URLs, counts only).
- New `src/ops/metrics.ts`: pure `computeMetrics()` aggregates the
  retained audit chain at request time, so the counts survive a restart
  and describe exactly what the durable record says. DECISION entries
  count only when their detail kind is a real decision kind (ALLOW /
  REQUIRE_APPROVAL / DENY) — the POLICY_REPLACED entries written by
  policy PUTs and preset applies are excluded. Approval-time
  re-evaluation DENYs are counted (they are DECISION entries); an
  approval itself writes no DECISION entry, so approving a hold changes
  nothing. Rate-limit 429s come from the RATE_LIMIT_EXCEEDED reason
  code, grouped by agent and intent kind. Webhook entries group by
  endpoint URL; entries written before v0.26.0 carry no endpoint and
  count under `unknown`. Counts cover the retained chain only — archived
  slices live in the archive files — and the response reports the
  retained length as `audit.entries`, plus `chainValid`, `uptimeSeconds`,
  and `generatedAtMs`. Malformed detail (non-string kind, non-array
  reasonCodes, missing op/endpoint) degrades to skip/unknown, never a
  crash. The route reads `store.audit.all()` + `store.intents.pending()`
  and writes nothing, so polling it cannot change what the next submit
  sees.
- New `AuditStore.all()` seam (both backends; `AuditLog.all()` in the
  memory store): every retained entry ascending by seq, for the metrics
  aggregation.
- Per-endpoint webhook audit (the metrics need it): `WebhookDispatcher`
  gained `deliverDetailed()` returning the delivered/failed URL lists
  per event; the shared per-endpoint retry loop is now `attemptEndpoint`
  (used by the unchanged `deliver()`, which keeps its throw-after-
  retries and attempted-count behavior). A sender that throws marks
  that endpoint failed in `deliverDetailed()` instead of aborting the
  fan-out. The server now audits one WEBHOOK_DELIVERY /
  WEBHOOK_DELIVERY_FAILED entry per endpoint with `{ event, endpoint }`
  — a partial failure records both the delivered and the failed
  endpoints, where the old code audited a single FAILED entry for the
  whole event and lost the successes.
- Adapters keep the "cover every route" invariant: new `get_metrics`
  MCP tool and LangChain client method + tool (`langchain_rvn` now
  builds 21 tools). `initialize` now reports server version 0.26.0
  (`src/mcp.ts`, `package.json`, `langchain_rvn/pyproject.toml`);
  README route table gained the metrics row.
- New `pnpm test:metrics` (`demo/metrics-test.ts`, 30 checks):
  `computeMetrics` units (empty chain, decision/reason counts,
  POLICY_REPLACED and non-string-kind exclusion, 429s by agent and
  kind, webhook counts by endpoint incl. the `unknown` bucket, oldest-
  hold age math, malformed detail, store/chain/uptime pass-through);
  a booted-API integration (fresh zeros; ALLOW/DENY/hold counted with
  the right reason codes; policy PUTs do not inflate the counts;
  approving the hold writes no DECISION entry; a 1-op bucket produces
  exactly one 429 counted by agent and kind; two consecutive reads
  report the same audit entry count); and a stub-receiver integration
  (decided + executed delivered per endpoint URL, then 2 failed after
  the receiver goes down, delivered count unchanged). `pnpm test:store`
  gained `all()` checks in the shared suite (both backends);
  `demo/mcp-smoke.ts` gained a metrics section (2 checks);
  `pnpm test:langchain` updated (21 tools, client + tool metrics
  shape). `pnpm demo`, `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:archive`, `pnpm test:migrations`, `pnpm test:partition`,
  `pnpm test:webhooks`, `pnpm test:ratelimit`,
  `pnpm test:langchain` still green.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:metrics` script.
- The ops metrics roadmap item is complete; the next top item is
  multi-approver quorum.

## 2026-11-09 — v0.25.0 (Audit retention & partitioning, slice 2 — item complete)

- Monthly partitioning of `audit_entries` in Postgres, the remainder of
  the audit retention item. New migration
  `0003_audit_entries_partitioning`: a table-rebuild migration that
  creates `audit_entries_new` as `PARTITION BY RANGE (at_ms)` (one
  partition per UTC calendar month, `audit_entries_YYYY_MM`), creates
  one partition per month holding data plus the current month and the
  next two, copies every row, drops the old table, and renames — all
  inside the migration transaction, so a failure rolls the whole
  rebuild back. The primary key becomes `(seq, at_ms)`: a partitioned
  table's PK must include the partition key, so the database no longer
  enforces seq uniqueness on its own — seq stays unique in practice
  because the API assigns it serially under the advisory lock in
  `PostgresAuditStore.append`, and the chain hash remains the real
  integrity check (`verifyChain` recomputes every hash). The
  non-unique `audit_entries_intent_id` index is recreated unchanged.
- New `src/store/partitions.ts`: `auditPartitionFor(atMs)` computes a
  month's UTC bounds (`Date.UTC`, so it is timezone-independent) and
  `auditPartitionDdl()` renders the `CREATE TABLE IF NOT EXISTS ...
  PARTITION OF audit_entries` statement (the name is built from
  integers only, so interpolating it is safe). `PostgresAuditStore.append`
  runs that DDL inside its advisory-locked transaction before inserting,
  so a month boundary can never fail an append — appends are serialized,
  so two appends can never race the CREATE, and `IF NOT EXISTS` makes
  it a no-op in the common case. `/v1/health` now reports
  `audit.partitioned` (true once migration 0003 has applied; false on
  the memory store).
- New `pnpm test:partition` (`demo/partition-test.ts`, 32 checks):
  month-bound unit checks (exact month start, last millisecond of a
  month, Dec→Jan rollover, leap February, epoch, exact DDL text), the
  shipped-migration checks, a fake-pool runner apply, and a live leg
  against a real Postgres — a scratch database built on the old schema
  (0001+0002) with audit rows from past months, then connected via
  `PostgresStore.connect` so 0003 rebuilds it: every row survives in
  its own month's partition, the table reports as partitioned, the
  chain verifies, a store append lands in the current month's
  partition, a far-future month refuses a raw insert until the
  partition DDL runs, and prune still works on the partitioned table.
  `demo/migration-test.ts` updated for three migrations (including the
  gap test, which now uses a 0004 stand-in). `pnpm demo`,
  `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:webhooks`, `pnpm test:ratelimit`,
  `pnpm test:langchain` still green — and `pnpm test:store`'s
  Postgres leg ran live for the first time on this VM (a local
  PostgreSQL 16 was installed from cached packages for the session).
  `initialize` now reports server version 0.25.0 (`src/mcp.ts`,
  `package.json`, `langchain_rvn/pyproject.toml`); README persistence
  section gained the partitioning note.
- One bug caught by a live dry run and fixed before landing: month
  arithmetic on `timestamptz` preserves local wall time, so in a
  non-UTC session timezone a DST transition drifts the month starts
  and skips months entirely — the first dry run created partitions
  whose bounds jumped from Oct 31 to Dec 1 01:00 UTC, never created
  2025_11, and the copy failed with "no partition of relation found
  for row". The migration now iterates on `timestamp` (a UTC wall
  clock; `extract(epoch FROM timestamp)` reads it as UTC, verified
  live under `TimeZone = 'America/Los_Angeles'`), and the dry run was
  re-run clean.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:partition` script.
- The audit retention & partitioning roadmap item is complete; the
  next top item is the ops metrics endpoint.

## 2026-11-08 — v0.24.0 (Audit archive + retention pruning, slice 1)

- Audit retention, slice 1 of the audit retention & partitioning item:
  the archive/prune machinery is in place; monthly Postgres
  partitioning (a table-rebuild migration) is the remainder. New
  `src/audit/archive.ts`: `buildArchive()` exports a contiguous slice
  of the hash chain as a self-contained document — the entries, the
  seq range, the first entry's `prevHash`, and the last entry's hash
  (the head hash) — refusing empty, non-contiguous, or internally
  broken slices; `verifyArchive()` re-verifies a document (header vs
  entries + internal chain, returning the first broken seq or -1);
  `verifyContinuity()` proves the retained chain starts exactly where
  the archive ended (its oldest entry links to the head hash at
  `lastSeq + 1`), so the full history — archive + retained chain —
  verifies end to end across the boundary.
- Retention config from the environment, lenient like the webhook and
  rate-limit config: `RVN_AUDIT_RETENTION_DAYS` (integer 1–3650,
  default 90; malformed values fall back to 90) and
  `RVN_AUDIT_ARCHIVE_DIR` (default `audit-archives/`; empty falls back
  to the default). `/v1/health` reports both.
- `verifyChain` takes an optional anchor prevHash, so a pruned chain
  still verifies: the anchor is the oldest retained entry's prevHash
  (the archived head hash), and for an unpruned chain that is
  `GENESIS`, so behavior is unchanged. Hash recomputation still covers
  every retained entry, so anchoring never hides tampering inside the
  retained slice.
- New `AuditStore` seam — `oldest()`, `beforeMs(cutoffMs, limit?)`
  (ascending, capped at 10,000 by default), and `prune(beforeSeq)` —
  implemented on both backends. Prune always keeps the newest entry as
  the chain anchor for future appends (Postgres: `seq < (SELECT
  MAX(seq) ...)`), and an append after a prune chains onto that anchor
  with the next seq.
- New `POST /v1/audit/archive` (body: optional `beforeMs` epoch ms;
  omitted means "older than the retention policy"). At most 10,000
  entries per call (`moreMayRemain` says to call again). The archive
  file (`audit-archive-<firstSeq>-<lastSeq>.json`) is written before
  anything is pruned, so a failed write prunes nothing; a broken chain
  refuses with 500 instead of archiving history away. The proof is
  recorded in-chain as a new `AUDIT_ARCHIVED` audit entry
  (firstSeq/lastSeq/headHash/archiveFile). Entries appended
  concurrently get a seq above the archived range, so they survive the
  prune and are picked up by the next run — nothing is pruned that the
  archive does not contain.
- Adapters keep the "cover every route" invariant: new `archive_audit`
  MCP tool and LangChain client method + tool (`langchain_rvn` now
  builds 20 tools). One bug caught by the adapter test: the Python
  client first sent `before_ms` on the wire while the server reads
  `beforeMs` — it now sends the camelCase key.
- New `pnpm test:archive` (`demo/archive-test.ts`, 57 checks):
  archive/continuity/config unit checks, the memory-store prune seam
  (prune keeps the anchor, append chains on, verify stays green), and
  a booted-API integration (400 on a bad cutoff, no-op on an ancient
  cutoff, a real archive — file written and verifying, 4 of 5 entries
  pruned, chain valid, continuity holds against the live tail, the
  `AUDIT_ARCHIVED` proof entry). `pnpm test:store` gained prune
  checks in the shared suite (both backends); `demo/mcp-smoke.ts`
  gained an archive section (ancient cutoff: archives nothing, writes
  nothing); `pnpm test:langchain` updated (20 tools, client + tool
  archive shape). `pnpm demo`, `pnpm mcp-smoke`,
  `pnpm test:approvals`, `pnpm test:telegram-callback`,
  `pnpm test:simulate`, `pnpm test:reissue`, `pnpm test:subasset`,
  `pnpm test:unique`, `pnpm test:presets`, `pnpm test:anomaly`,
  `pnpm test:store`, `pnpm test:webhooks`, `pnpm test:ratelimit`,
  `pnpm test:migrations` still green. `initialize` now reports server
  version 0.24.0 (`src/mcp.ts`, `package.json`,
  `langchain_rvn/pyproject.toml`); README route table gained the
  archive row; `audit-archives/` added to `.gitignore`.
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:archive` script.
- Remainder of the audit retention & partitioning item: monthly
  declarative partitioning of `audit_entries` in Postgres.

## 2026-11-07 — v0.23.0 (Postgres schema migrations, item complete)

- Versioned migrations replace the startup CREATE-IF-NOT-EXISTS
  `schema.sql` (deleted; its GitHub copy stays until a
  deletion-capable push — `push-files` only creates/updates). New
  `src/store/migrations.ts`: `loadMigrations()` reads
  `<version>_<name>.sql` files from `src/store/migrations/`,
  rejecting misnamed files, duplicate versions, gaps, and a first
  version other than 0001; `applyMigrations()` bootstraps a
  `schema_migrations` table, verifies the database's applied set is a
  prefix of the files (an unknown applied version — a code downgrade
  — or a gap in the applied set fails fast with a clear error), and
  applies each pending migration in its own transaction together with
  its `schema_migrations` row, so a failed migration rolls back
  entirely — there is no half-applied state — and the error names the
  migration that failed. The runner needs only a pool with
  `query`/`connect`, so it is testable without a live database.
- `0001_initial.sql` is the old schema verbatim (all IF NOT EXISTS
  guards kept, so a database created by `schema.sql` applies it as a
  no-op and just records it); `0002_decisions_kind_index.sql` is the
  first real schema evolution — an expression index on
  `decision->>'kind'` so the pending-intents lookup stops scanning
  the decisions table as held intents accumulate. Adding a migration
  is now: add `NNNN_name.sql` to `src/store/migrations/` and restart.
- `PostgresStore.connect` runs the migrations instead of the old
  schema blob and exposes `appliedMigrations` (new `Store` field;
  the memory store reports `[]`); `/v1/health` reports it too, so an
  operator can see which schema version is live. A `MigrationError`
  is never swallowed into the in-memory fallback in `storeFromEnv`:
  a broken schema fails startup loudly instead of silently splitting
  the audit chain and losing persistence; an unreachable database
  still falls back to memory as before. `docker-compose.yml` no
  longer mounts a schema file — the API migrates at startup.
- New `pnpm test:migrations` (`demo/migration-test.ts`, 31 checks):
  filename parsing and set-validation unit checks, temp-directory
  loads (misnamed file and gap rejected), a fake-pool runner proving
  fresh apply in order with one transaction per migration, idempotent
  re-run, a failing 0002 rolling back (no row, no committed
  statements) and succeeding on retry, downgrade and gap fail-fast,
  plus a live leg against a scratch database when `TEST_DATABASE_URL`
  is set (skipped here — no local Postgres) and a health check
  proving `/v1/health` reports `migrations: []` on the memory store.
  `pnpm demo`, `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:webhooks`, `pnpm test:ratelimit`,
  `pnpm test:langchain` still green. `initialize` now reports server
  version 0.23.0 (`src/mcp.ts`, `package.json`,
  `langchain_rvn/pyproject.toml`).
- Environment note: no `pnpm` binary on this VM — verification ran
  the direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:migrations` script.
  One test-found bug fixed in the same session: the migration
  filename regex rejected underscores, so the shipped
  `0002_decisions_kind_index.sql` itself would not have loaded.
- The Postgres schema migrations roadmap item is complete; the next
  top item is audit retention & partitioning.

## 2026-11-06 — v0.22.0 (Anomaly thresholds as policy fields + anomaly stats, item complete)

- The anomaly detector's v0.12.0 constants are now per-agent policy
  fields, so an operator can tune sensitivity without redeploying:
  `anomalyQtyMultiple` (qty must exceed this multiple of the
  same-kind median qty, default 10), `anomalyMinHistory` (minimum
  same-kind samples before a qty outlier can fire, default 3),
  `anomalyBurstWindowSeconds` (burst window, default 3600), and
  `anomalyBurstMinCount` (minimum intents in the window before a
  first-seen destination flags, default 3). Every field is optional;
  an unset or malformed field falls back to its default, so older
  policies keep the exact behavior they had.
- New `AnomalyConfig` in `src/policy/anomaly.ts` with the established
  lenient/strict split: `anomalyConfigFromPolicy()` resolves a policy
  to a config (malformed fields degrade to defaults per field, never
  a crash), `validateAnomalyFields()` rejects non-positive or
  non-integer values strictly for PUT `/v1/policies/:agentId` and
  preset overrides (400, nothing stored). `detectAnomalies()` takes
  an optional config (defaulting to the v0.12.0 constants);
  `evaluateIntent` passes the agent's resolved config, so the tuned
  gate rides the existing submit, approval-time re-evaluation, and
  simulate paths unchanged. `applyPreset` accepts all four fields as
  overrides with the same positive-integer check.
- New read-only `GET /v1/anomaly/:agentId` (`windowHours` query,
  default 24, clamped to 1..168): the anomaly holds the gate raised
  over the window, split by signal (`QTY_OUTLIER` /
  `FIRST_SEEN_DESTINATION_BURST`), the holds still pending, and the
  thresholds currently in force — so the hold-not-deny gate is
  observable without scraping the audit log. A hold counts when its
  stored decision carries `ANOMALY_SUSPECTED` (still waiting,
  owner-denied, or approved while the signal still fired at
  re-evaluation); the per-signal split re-runs the detector over each
  counted intent against the history that preceded it, under the
  agent's current thresholds. A stats read writes nothing (no intents,
  no audit entries, no baseline pollution).
- Adapters keep the "cover every route" invariant: new
  `get_anomaly_stats` MCP tool (proxying the route, with an optional
  `windowHours`) and a LangChain client method + tool (`langchain_rvn`
  now builds 19 tools). The MCP `set_policy` / `apply_preset`
  descriptions now name the anomaly fields.
- `pnpm test:anomaly` extended (unit checks for the parse/validate
  split; integration — tighter multiple 2 holds qty 250 while exactly
  2x ALLOWs, minHistory 5 delays flagging until 5 samples exist,
  burstMinCount 5 defuses a 3-intent burst, a 1s burst window ages out,
  six PUT 400 cases that leave the default policy untouched, preset
  override gating + a 400 case, and stats — 2 holds over 5 intents
  split 1/1 by signal, 2 pending, approved hold still counts as
  raised with pending dropping to 1, read purity, unknown agent zeros
  with defaults) — all green. `demo/mcp-smoke.ts` gained an anomaly
  section (7 checks: set_policy with a threshold, fresh-agent stats,
  baseline ALLOWs, multiple-2 hold, stats split). `pnpm test:langchain`
  updated (19 tools, client + tool stats shape) — all green.
  `pnpm demo`, `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:store`, `pnpm test:webhooks`,
  `pnpm test:ratelimit` still green. `initialize` now reports server
  version 0.22.0 (`src/mcp.ts`, `package.json`,
  `langchain_rvn/pyproject.toml`); README route table gained the
  anomaly (and previously missing rate-limit) rows.
- Environment note: no `pnpm` binary on this VM — verification ran
  the direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content.
- The anomaly-thresholds roadmap item is complete; the next top item
  is Postgres schema migrations.

## 2026-11-05 — v0.21.0 (Rate limiting, slice 4 — item complete)

- Per-kind rate-limit buckets, layered on top of the agent-wide bucket.
  New optional policy field `rateLimitKindLimits`: a map from intent
  kind (`issue_asset`, `transfer_asset`, `reissue_asset`,
  `issue_subasset`, `issue_unique`) to `{ maxOps, windowSeconds }`.
  A submit must pass both its agent-wide bucket (when the policy sets
  the pair) and its kind bucket (when the policy sets one for that
  kind), spending a token from each — so an operator can cap the fast,
  cheap op (transfers) or the supply-creating ops (issues) separately
  from the agent's total velocity. A 429 from either gate spends from
  neither bucket: the server peeks every configured gate first and
  only then consumes, so a kind-limit 429 never burns an agent-wide
  token (and vice versa); an exhausted bucket's refilled level is
  still recorded, exactly as the single-bucket gate already did, so a
  restart cannot double-count refill.
- Kind buckets are keyed `${agentId}:${kind}` in the same `TokenBucket`,
  so they persist through the existing `ratelimits` store seam with no
  schema change — restored at boot, written back after every gate
  evaluation, chained in call order like the agent-wide buckets.
  `GET /v1/ratelimit/:agentId` reports per-kind snapshots under
  `kinds` for every kind the policy limits (alongside the agent-wide
  snapshot when one exists; kind-only agents report `limited: true`
  with no top-level token fields, and unlimited agents still report
  `{ limited: false, kinds: {} }`). `POST /v1/intents/simulate`
  peeks both gates and reports the DENY either would produce, spending
  nothing. No new REST route or MCP/LangChain tool: the kind buckets
  ride the existing submit, simulate, and stats routes, and the MCP
  `get_ratelimit` / `set_policy` descriptions now name the field.
- Parsing follows the established lenient/strict split:
  `rateLimitsPerKindFromPolicy()` drops malformed entries per kind
  (unknown kind, half pair, non-positive or non-integer values) so a
  bad stored policy degrades to unlimited for that kind, never a
  crash; `validateRateLimitKindFields()` rejects the same cases
  strictly for PUT `/v1/policies/:agentId` and for preset overrides
  (unknown kind, half pair, zero/fractional values all 400), and
  `applyPreset` accepts `rateLimitKindLimits` as an override field
  with the same per-kind error messages.
- `pnpm test:ratelimit` extended to 118 checks: kind-key format,
  lenient parse (valid map, unknown kind, half pair, zero/fractional,
  non-object entry dropped), strict validation (all rejection paths),
  kind-key dump/restore round-trip with isolation from the bare agent
  key, plus integration — kind-only limits (2 issues then 429 while
  transfers still ALLOW, simulate issue DENY / transfer ALLOW, stats
  under `kinds`), layered limits (4 ops agent-wide + 2 issues: third
  issue 429s while the agent bucket still has 2, transfers then drain
  it to a 429, stats show both buckets at 0), per-agent kind
  isolation, PUT and preset validation for kind maps, stats-read
  purity for kind buckets — all green. `demo/mcp-smoke.ts` gained a
  per-kind section (4 checks: set_policy with a kind limit, `kinds`
  full, issue ALLOWs once, kind bucket exhausted). `pnpm demo`,
  `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:webhooks`, `pnpm test:langchain` still green.
  `initialize` now reports server version 0.21.0 (`src/mcp.ts`,
  `package.json`, `langchain_rvn/pyproject.toml`).
- Environment note: no `pnpm` binary on this VM — verification ran
  the direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content.
- The rate-limiting roadmap item is complete; the next top items are
  the five newly appended backlog items (anomaly thresholds as policy
  fields + stats, Postgres schema migrations, audit retention &
  partitioning, ops metrics endpoint, multi-approver quorum).

## 2026-11-04 — v0.20.0 (Rate limiting, slice 3 — item partial)

- Rate-limit buckets persisted in the store, so a restart no longer
  refills an exhausted bucket. `TokenBucket` gains `dump()` (every
  bucket's fractional balance plus the instant it was last computed),
  `restore(key, state)` (replays a saved bucket; malformed states —
  non-finite or negative numbers — are ignored, never stored), and
  `stored(key)` (a copy of one bucket's live state, for writing
  back). Refill after a restore runs from the saved timestamp: a
  bucket saved with 1 token at t=1000 on a 3-op/60s limit still has
  exactly 2 tokens at t=21000, not a fresh 3. A restored balance
  above a since-changed capacity is harmless — refill math clamps
  it on the next evaluation.
- New `ratelimits` seam on the `Store` interface (`get` / `set` /
  `all`): a memory-map backend, and a Postgres backend over a new
  `ratelimit_buckets` table (`key` primary key, fractional `tokens`,
  `updated_ms` epoch milliseconds) added to `src/store/schema.sql`
  and applied idempotently at startup like the rest of the schema.
  Corrupt rows (a NaN can sit in a DOUBLE PRECISION column) read
  as absent and are overwritten by the next write, so bad data can
  never take the gate down.
- Server wiring: every saved bucket is restored at boot (a failed
  restore logs a warning and starts from full buckets — never a
  startup crash), and every gate evaluation writes its bucket back,
  including a failed consume, whose refilled level must not be
  double-counted after a restart. Persist writes are chained in call
  order so a slow write can never overwrite a newer state with a
  stale one, and a failed write is logged and never fails the
  submit that produced it. Simulate peeks and stats reads still
  never write. No new REST route or MCP/LangChain tool: the
  persisted bucket is the same bucket the existing stats endpoint
  already reports. `initialize` now reports server version 0.20.0
  (`src/mcp.ts`, `package.json`, `langchain_rvn/pyproject.toml`).
- `pnpm test:ratelimit` gained persistence checks (dump shape,
  stored-copy isolation, restore resuming a partially spent bucket,
  refill from the saved timestamp, malformed-restore rejection,
  memory-seam set/get/all round-trip) and `pnpm test:store` gained
  a ratelimit section run against both backends (the Postgres leg
  runs when a test database is configured; here it ran against the
  memory backend only, as no local Postgres is available) — all
  green. `pnpm demo`, `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:webhooks`, `pnpm test:langchain` still green.
- Environment note: no `pnpm` binary on this VM — verification ran
  the direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content.
- Remainder of the rate-limiting item: per-kind buckets. The next
  top item remains rate limiting.

## 2026-11-03 — v0.19.0 (Rate limiting, slice 2 — item partial)

- Rate-limit stats, read-only by construction. New
  `TokenBucket.snapshot()` in `src/policy/ratelimit.ts`: the current
  whole-token balance (fractional refill rounded down), refill rate in
  tokens per second, seconds until the next whole token and until the
  bucket is full, and `wouldAllow` — computed with the same refill
  math as `wouldAllow()`, but pure: it neither spends a token nor
  stores the refilled level, so polling stats can neither throttle
  nor un-throttle an agent. A bucket at exactly N tokens needs one
  full token's refill for the next whole token, not zero; a
  never-touched bucket reports full.
- New `GET /v1/ratelimit/:agentId`: the agent's policy is resolved
  through the same agent-or-`*`-or-default lookup as the submit gate,
  so the stats always describe the limit actually enforced. Limited
  agents get `{ agentId, limited: true, maxOps, windowSeconds,
  tokensAvailable, refillRatePerSecond, secondsUntilNextToken,
  secondsUntilFull, wouldAllow }`; unlimited agents (including
  never-seen ones on the default policy) get
  `{ agentId, limited: false }`. No new policy fields, no audit
  entries, no webhook events — a stats read is not an operation.
- Adapters keep the "cover every route" invariant: new
  `get_ratelimit` MCP tool (proxying the route) and a LangChain
  client method + tool (`langchain_rvn` now builds 18 tools).
  `initialize` now reports server version 0.19.0 (`src/mcp.ts`,
  `package.json`, `langchain_rvn/pyproject.toml`).
- `pnpm test:ratelimit` extended (unit snapshot checks — fresh
  bucket full, exhausted bucket 0 tokens with 20s to next / 60s to
  full on a 3-op/60s bucket, partial refill 1.5 tokens -> 1 whole
  with 10s to next / 30s to full, snapshot purity across two reads
  and three subsequent consumes; integration — exhausted agent
  stats with ~1200s to the next token, stats reads leaving a 429 in
  place, unlimited/unknown agents reporting `limited: false`, a
  fresh 2-op bucket reporting full and 1 token after one spend) —
  all green. `demo/mcp-smoke.ts` gained a rate-limit section (4
  checks: full bucket, 1 token after one spend, unlimited agent).
  `pnpm test:langchain` updated (18 tools, client + tool stats
  shape) — all green. `pnpm demo`, `pnpm mcp-smoke`,
  `pnpm test:approvals`, `pnpm test:telegram-callback`,
  `pnpm test:simulate`, `pnpm test:reissue`, `pnpm test:subasset`,
  `pnpm test:unique`, `pnpm test:presets`, `pnpm test:anomaly`,
  `pnpm test:store`, `pnpm test:webhooks` still green.
- Environment note: no `pnpm` binary on this VM — verification ran
  the direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content.
- Remainder of the rate-limiting item: per-kind buckets and buckets
  persisted in the store (a restart currently refills them). The
  next top item remains rate limiting.

## 2026-11-02 — v0.18.0 (Rate limiting, slice 1 — item partial)

- Per-agent token-bucket rate limiting as a policy dimension. New
  optional policy fields `rateLimitMaxOps` (bucket capacity, in
  operations) and `rateLimitWindowSeconds` (the window over which a
  full bucket refills) — both must be set together; either missing
  means unlimited, so every pre-existing policy keeps working
  unchanged. The bucket refills continuously at
  maxOps/windowSeconds tokens per second, so a 10-op / 60s bucket
  allows a burst of 10, then roughly one op every 6s sustained.
- New `src/policy/ratelimit.ts`: a `TokenBucket` keyed by agent (one
  bucket per agent, shared across all operation kinds in this slice),
  `rateLimitFromPolicy()` (lenient parse for stored policies —
  malformed values degrade to unlimited, never a startup crash), and
  `validateRateLimitFields()` (strict pair-or-neither, positive
  integers, for PUT and preset-override writes). Fractional refill
  uses a 1e-9 epsilon so a bucket refilled to exactly one token is
  not denied by floating-point error.
- Server gate in `submit()`: one token is spent on every real submit
  — even one the policy engine would deny, so a flood of denied
  attempts still throttles — and an exhausted bucket answers 429
  with a DENY decision (`RATE_LIMIT_EXCEEDED`), audited as DECISION
  and webhook-notified as `intent.decided` like any decision, but
  with nothing executed and no approval hold created.
  `POST /v1/intents/simulate` peeks instead of spending: it reports
  the DENY an exhausted bucket would produce, with zero side effects
  (no intent stored, no audit entry, no token spent). Approving or
  denying a hold never touches the bucket — resolving a hold is not a
  new operation. PUT `/v1/policies/:agentId` and preset overrides
  reject half pairs and non-positive/fractional values with 400;
  `applyPreset` gains `rateLimitMaxOps`/`rateLimitWindowSeconds` as
  overridable fields. MCP submit tools surface a 429 as an error, so
  agents see the limit instead of a success-shaped payload; no new
  REST route or MCP tool (the limit rides the existing submit
  routes). `initialize` now reports server version 0.18.0
  (`src/mcp.ts`, `package.json`, `langchain_rvn/pyproject.toml`).
- New `pnpm test:ratelimit` (`demo/ratelimit-test.ts`, 55 checks):
  bucket unit checks (burst, exact-boundary refill, peek-without-
  consuming, per-key isolation, backwards clock), parsing/validation
  checks, and a booted-API integration — 3-op burst then 429 with no
  asset created and nothing pending, per-agent isolation (an
  unlimited agent issues freely while the limited one is exhausted),
  simulate peek proofs (ALLOW twice, then DENY once spent, with no
  audit entries), refill over a 2s window, transfers sharing the
  agent's bucket, PUT and preset-override validation — all green.
  `pnpm demo`, `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:webhooks`, `pnpm test:langchain` still green.
- Environment note: no `pnpm` binary on this VM — verification ran
  the direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:ratelimit` script.
- Remainder of the rate-limiting item: per-kind buckets, buckets
  persisted in the store (a restart currently refills them), and
  rate-limit stats. The next top item remains rate limiting.

## 2026-11-01 — v0.17.0 (Webhooks, slice 3 — item complete)

- Configurable webhook retry/backoff. Global defaults from the
  environment: `RVN_WEBHOOK_MAX_ATTEMPTS` (1–10, default 2 total
  attempts, so the historical one-retry behavior is unchanged),
  `RVN_WEBHOOK_RETRY_DELAY_MS` (0–60000, default 500),
  `RVN_WEBHOOK_RETRY_BACKOFF_FACTOR` (positive, default 2), and
  `RVN_WEBHOOK_RETRY_MAX_DELAY_MS` (default 30000). A
  `RVN_WEBHOOKS_JSON` entry may override any of them per endpoint
  (`maxAttempts`, `retryDelayMs`, `backoffFactor`, `maxDelayMs`) —
  e.g. a flaky dashboard endpoint gets more attempts while a
  latency-sensitive one gets fewer. The delay before retry N is
  `min(baseDelayMs * backoffFactor^(N-1), maxDelayMs)`. Invalid
  values (non-numeric, out of range, non-positive factor) fall back
  to the default for that field, never a startup crash, and
  per-endpoint overrides win over the globals.
- `WebhookDispatcher` takes an optional `{ retry, sleep }` options
  argument (the two-argument constructor form still works); the
  server builds it from the environment via
  `webhookDispatcherFromEnv()`, so no route changes were needed.
  `/v1/health` now reports `webhooks.retry` alongside `configured`
  and `endpoints`. No new REST route or MCP tool: webhooks are
  outbound server configuration.
- `pnpm test:webhooks` extended to 73 checks: retry env parsing
  (valid overrides, invalid/out-of-range fallbacks), delay math
  (exponential growth, the max-delay cap, factor 1 flat),
  per-endpoint retry parsing (valid overrides kept, invalid fields
  dropped with the endpoint kept), dispatcher behavior with an
  injected sleep (global config drives attempt count and the
  100/200/400ms delay sequence, per-endpoint override beats global,
  maxAttempts 1 sleeps never), plus a server integration proving
  the env config reaches `/v1/health` — all green. `pnpm demo`,
  `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:langchain` still green. `initialize` now reports
  server version 0.17.0 (`src/mcp.ts`, `package.json`,
  `langchain_rvn/pyproject.toml`).
- Environment note: no `pnpm` binary on this VM — verification ran
  the direct equivalents (`node_modules/.bin/tsc`,
  `node_modules/.bin/tsx`, plus a fresh venv Python with
  langchain-core for the adapter test); `package.json` scripts are
  unchanged in content.
- The webhooks roadmap item is complete; the next top item is rate
  limiting.

## 2026-10-31 — v0.16.0 (Webhooks, slice 2 — item partial)

- Multiple webhook endpoints with per-event subscriptions. New
  `RVN_WEBHOOKS_JSON` env var: a JSON array of `{ url, secret?,
  events? }` endpoints, where `events` is a subset of the four event
  types (`intent.decided`, `intent.executed`, `intent.denied`,
  `intent.execution_failed`) and an omitted `events` means all events.
  The legacy `RVN_WEBHOOK_URL` / `RVN_WEBHOOK_SECRET` endpoint still
  works and is appended to the list. Malformed JSON, malformed
  entries, non-http(s) URLs, unknown event names, and entries whose
  events filter to nothing are skipped — degraded gracefully, never a
  startup crash.
- `WebhookDispatcher` now takes a list of endpoint configs
  (`webhookConfigsFromEnv()`; the single-config constructor form still
  works). `deliver()` fans an event out to every subscribed endpoint,
  each signed with its own secret when set, retries each once, never
  lets one failing endpoint block the others, and throws listing the
  failed endpoint URLs (never secrets) when any fail — the server
  audits that as `WEBHOOK_DELIVERY_FAILED` as before. `deliver()`
  returns the attempted-endpoint count, and the server audits
  `WEBHOOK_DELIVERY` only when at least one endpoint was attempted, so
  an event no endpoint subscribes to is not recorded as delivered.
  `/v1/health` reports `webhooks.endpoints` alongside `configured`.
- `pnpm test:webhooks` extended to 60 checks: multi-endpoint config
  parsing (bad JSON, bad entries, unknown event names, empty events,
  legacy merge), per-endpoint routing and signing with injected
  senders, partial failure (one endpoint down, the other still
  delivered, error names only the failed URL), zero-subscriber
  no-op, plus a second-API integration proving an all-events endpoint
  receives decided+executed while an executed-only endpoint receives
  just the executed event — all green. `pnpm demo`, `pnpm mcp-smoke`,
  `pnpm test:approvals`, `pnpm test:telegram-callback`,
  `pnpm test:simulate`, `pnpm test:reissue`, `pnpm test:subasset`,
  `pnpm test:unique`, `pnpm test:presets`, `pnpm test:anomaly`,
  `pnpm test:store`, `pnpm test:langchain` still green. No new REST
  route or MCP tool: webhooks are outbound server configuration.
  `initialize` now reports server version 0.16.0 (`src/mcp.ts`,
  `package.json`, `langchain_rvn/pyproject.toml`).
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`, `node_modules/.bin/tsx`,
  plus a fresh venv Python with langchain-core for the adapter test);
  `package.json` scripts are unchanged in content.
- Remainder of the webhooks item: configurable retry/backoff.

## 2026-10-30 — v0.15.0 (Webhooks, slice 1 — item partial)

- New `src/webhooks/dispatcher.ts`: a `WebhookDispatcher` that POSTs
  decision/execution events to a single configured URL. Four event
  types: `intent.decided` (fired on every submit decision — ALLOW,
  REQUIRE_APPROVAL, or DENY), `intent.executed` (immediate executions
  and approval-path executions, carrying the txid), `intent.denied`
  (HTTP/Telegram denies and approval-time re-evaluation DENYs, with the
  final decision including `DENIED_BY_OWNER`), and
  `intent.execution_failed` (node failures, carrying the error message).
  Payloads (`version: 1`, `atMs`, intent id/agent, kind/asset/qty/
  destination, decision kind + reason codes, txid/error) contain only
  public intent facts — no secrets and no policy internals.
- Config via `RVN_WEBHOOK_URL` and optional `RVN_WEBHOOK_SECRET`: an
  unset URL disables webhooks entirely (the API behaves exactly as
  before), and a malformed or non-http(s) URL degrades to disabled
  rather than crashing startup. With a secret set, every delivery
  carries `X-Rvn-Signature: sha256=<hex>` (HMAC-SHA256 over the raw
  JSON body) and `X-Rvn-Event`; the secret never appears in logs,
  audit entries, or payloads. Delivery retries once after a brief
  backoff, then the failure is audited as `WEBHOOK_DELIVERY_FAILED`
  (successes as `WEBHOOK_DELIVERY`, both new `AuditKind`s) and never
  fails the request that produced the event — the same stance as
  approval-notification failures. `/v1/health` reports
  `webhooks.configured`.
- New `pnpm test:webhooks` (`demo/webhook-test.ts`, 42 checks):
  config parsing (missing/malformed/non-http URLs disable cleanly),
  payload shape and secret hygiene, signature determinism and
  verification against node crypto, dispatcher retry-then-success,
  give-up-after-two-attempts, and disabled no-op behavior (all with
  injected senders), plus an integration run of the real API behind a
  stub receiver covering ALLOW (decided → executed, txid, valid
  signature), DENY (decided only), hold → approve (executed on
  approval, nothing before), hold → deny (`intent.denied` with
  `DENIED_BY_OWNER`), duplicate-asset execution failure (decided →
  execution_failed, 502), and a down receiver (request still 200,
  retries observed, `WEBHOOK_DELIVERY_FAILED` audited, chain valid) —
  all green. `pnpm demo`, `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:anomaly`, `pnpm test:store`,
  `pnpm test:langchain` still green. No new REST route or MCP tool:
  webhooks are outbound server configuration, not a callable route, so
  the MCP/LangChain surfaces are unchanged. `initialize` now reports
  server version 0.15.0 (`src/mcp.ts`, `package.json`,
  `langchain_rvn/pyproject.toml`).
- Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`, `node_modules/.bin/tsx`,
  plus a fresh venv Python with langchain-core for the adapter test);
  `package.json` scripts are unchanged in content apart from the new
  `test:webhooks` script.
- Remainder of the webhooks item: multiple endpoints, per-event
  subscriptions/filtering, and configurable retry/backoff.

## 2026-10-29 — v0.14.0 (LangChain tool adapter, slice 2 — item complete)

- New `langchain_rvn/examples/agent_executor.py`: a worked agent-executor
  example that runs a complete tool-calling loop against a local API on
  the mock node — allowlist the destination in the example agent's
  policy, then simulate → issue → audit — using langchain-core's
  deterministic `GenericFakeChatModel` in place of a real chat model, so
  it needs no LLM key and touches nothing beyond localhost. The loop
  invokes tools by name from the model's tool calls and feeds results
  back as `ToolMessage`s; a REQUIRE_APPROVAL result reports the held
  intent id and stops instead of auto-approving. Swapping the fake model
  for a real chat model bound to the tools (`model.bind_tools(tools)`)
  turns the same loop into a live agent. Verified end to end against a
  booted mock-node API: simulate ALLOW, issue ALLOW with txid, audit
  chain valid, exit 0 (the default policy holds issues to unlisted
  destinations, which is why the example allowlists first — the same
  step the TS demo takes).
- PyPI packaging, fixed for real: the v0.13.0 `pyproject.toml` could not
  build at all — `python -m build` failed with `package directory
  'langchain_rvn' does not exist`, because that pyproject sits alongside
  the package files rather than in a parent directory. It now sets
  `package-dir = { "langchain_rvn" = "." }`, and carries a package
  README (`langchain_rvn/README.md`: install, usage, example, license),
  AGPL-3.0-only license metadata, author, classifiers, keywords, and
  project URLs. Verified: `python -m build` produces a wheel whose only
  package modules are `__init__`/`client`/`tools`, and installing that
  wheel in a fresh venv imports cleanly and builds all 17 tools. The
  adapter test moved from inside the shipped package to
  `tests/test_adapter.py` (the `test:langchain` script updated; the
  test's path math is unchanged since `tests/` sits directly under the
  repo root), so the test no longer rides in the wheel. The package is
  not on PyPI yet — the actual `twine upload` needs Paul's PyPI
  account/token and was not performed.
- `initialize` now reports server version 0.14.0 (`src/mcp.ts`
  serverInfo, `package.json`, `langchain_rvn/pyproject.toml`).
  Environment note: no `pnpm` binary on this VM — verification ran the
  direct equivalents (`node_modules/.bin/tsc`, `node_modules/.bin/tsx`,
  plus venv Pythons with langchain-core for the adapter test, example,
  and wheel install); `package.json` scripts are unchanged in content
  apart from the new `test:langchain` path.
- The LangChain tool adapter roadmap item is complete; the next top item
  is Webhooks.

## 2026-10-28 — v0.13.0 (LangChain tool adapter, slice 1 — item partial)

- New `langchain_rvn/` Python package wrapping the REST API for Python
  agents. `client.py` is stdlib-only (no third-party deps): `RvnApiClient`
  covers every route — issue, reissue, sub-asset, unique, transfer, list,
  get, simulate, approve, deny, pending, policy get/set, preset list/apply,
  audit, wallet — with quantities as base-unit decimal strings and a DENY
  decision returned as its payload on 403 (other 4xx/5xx raise
  `RvnApiError`). `tools.py` builds 17 LangChain `StructuredTool`s on the
  client, one per route; tool results are JSON strings, held intents come
  back as intent ids (never errors), and API rejections surface as
  `{"error", "status"}` objects. The tools proxy to REST exactly like the
  MCP server does, so the policy engine stays the single enforcement
  point. Importing `langchain_rvn` never requires langchain-core — only
  `get_tools()` does, with a clear install hint otherwise.
- New `langchain_rvn/test_adapter.py` (27 checks, self-booting API on the
  mock node): client ALLOW/DENY/hold flows, tool ALLOW, tool simulate
  DENY, hold → approve → executed with txid, hold → deny, 409 on
  re-approve, 404 on unknown intent, preset list/apply and policy
  round-trip through tools, wallet provisioning, reissue/sub-asset/unique
  through the client, simulate zero-side-effect proof (audit entry count
  unchanged), audit chain valid — all green. The test kills the API's
  whole process group on exit (tsx spawns a node child that otherwise
  survives and leaks mock state into the next run).
- `initialize` now reports server version 0.13.0 (`src/mcp.ts`
  serverInfo, `package.json`, `langchain_rvn/pyproject.toml`).
  Environment note: no `pnpm`
  binary on this VM — verification ran the direct equivalents
  (`node_modules/.bin/tsc`, `node_modules/.bin/tsx`, plus a venv Python
  with langchain-core for the adapter test); `package.json` scripts are
  unchanged in content apart from the new `test:langchain` script.
- Remainder of the LangChain item: a worked agent-executor example against
  a real LLM, and PyPI packaging.

## 2026-10-27 — v0.12.0 (Anomaly detection, item complete)

- New `src/policy/anomaly.ts`: pure `detectAnomalies(intent, history,
  nowMs)` returning `QTY_OUTLIER` / `FIRST_SEEN_DESTINATION_BURST`
  signals. Qty outlier: the intent's qty exceeds 10x the median qty of
  the agent's prior intents of the same kind, requiring at least 3
  samples (median, not mean, so one past whale can't drag the baseline;
  even counts use the lower median, the conservative side for a
  hold-not-deny signal). First-seen burst: the destination never appears
  in the agent's history and the agent submitted 3+ intents in the last
  hour — a new destination alone is not suspicious (the allowlist gate
  already handles it); a new destination mid-burst is what looks like a
  compromised agent spraying funds somewhere new. History entries with
  unparseable or non-positive qtys are ignored; the intent under
  evaluation is excluded by id, so approval-time re-evaluation can't
  flag itself.
- `evaluateIntent` takes an optional `history` argument (default `[]`,
  so existing callers are unaffected) and gains a Stage-2b anomaly gate:
  after the hard denies and the existing approval routing, a
  would-be-ALLOW intent with any anomaly signal becomes
  REQUIRE_APPROVAL with reason code `ANOMALY_SUSPECTED`. Hard denies
  still win, and intents already held for an unknown destination or an
  above-threshold qty keep their original reason — the gate exists to
  catch the case the other gates miss, an intent that looks policy-clean
  but statistically strange. An anomalous hold approves through the
  normal path like any other hold.
- New `IntentStore.history(agentId, limit?)` (newest first, default 200):
  in-memory filter + sort, Postgres via
  `intent->>'agentId'` with a `(intent->>'requestedAtMs')::bigint`
  ordering. The server fetches history before storing the intent under
  evaluation in `submit`, at approval-time re-evaluation in
  `resolveApproval`, and in `simulate` — where the read is strictly
  read-only, so a simulation runs the same anomaly gate as a real submit
  but never enters the baseline.
- New `pnpm test:anomaly` (`demo/anomaly-test.ts`): 43 checks — qty
  outlier holds with `ANOMALY_SUSPECTED` and approves normally; exactly
  10x the median ALLOWs (strictly-greater rule); a fresh agent's first
  issue ALLOWs (no baseline, no false positive); first-seen destination
  inside a burst holds and approves, while the same issue with only 2
  recent intents ALLOWs; an over-cap outlier DENYs with
  `ISSUE_CAP_EXCEEDED` and no `ANOMALY_SUSPECTED`; simulate runs the
  gate with zero side effects (audit seq unchanged, pending empty, later
  real issue unaffected); audit chain valid — all green.
  `demo/store-test.ts` gained history checks (newest-first order,
  per-agent filtering, limit) run against both backends.
  `pnpm demo`, `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:unique`,
  `pnpm test:presets`, `pnpm test:store` still green. No new REST route
  or MCP tool (the gate rides the existing evaluation path), so the MCP
  surface is unchanged. `initialize` now reports server version 0.12.0.
- Environment note: no `pnpm`
  binary on this VM — verification ran the direct equivalents
  (`node_modules/.bin/tsc`, `node_modules/.bin/tsx`); `package.json` scripts
  are unchanged in content apart from the new `test:anomaly` script.
- The anomaly detection roadmap item is complete; the next top item is
  the LangChain tool adapter.

## 2026-10-26 — v0.11.0 (Policy presets gallery, item complete)

- New `POLICY_PRESETS` in `src/policy/presets.ts`: three named starting
  policies — `conservative` (per-issue cap 10,000, approval above 1,000,
  24h budget 50,000, empty allowlist, 60s TTL), `balanced` (the Phase-0
  default: cap 100,000, approval above 10,000, budget 500,000, 60s TTL),
  and `permissive` (cap 10,000,000, approval above 1,000,000, budget
  100,000,000, wildcard `['*']` allowlist, 3600s TTL) — each with a
  description and a full version:1 policy document.
- New `applyPreset(presetId, agentId, overrides)` helper: merges per-agent
  overrides (caps, budgets, thresholds, destination lists, asset-name
  pattern, TTL) onto the preset and validates before anything is stored —
  unknown preset, unknown override field, non-integer/negative qty,
  non-positive TTL, invalid regex, or non-array destination list all throw
  (surfaced as 400), so a typo can never silently half-apply. `version` and
  `agentId` are not overridable; the applied policy always carries the
  route's agentId.
- New `GET /v1/policies/presets` (registered ahead of the parametric policy
  route so `presets` never resolves as an agent id) and
  `POST /v1/policies/:agentId/preset` (body: `{ preset, overrides? }`) —
  same replace semantics as `PUT /v1/policies/:agentId`, audited as
  `POLICY_REPLACED` with the preset id and the overridden field names.
- New `list_presets` / `apply_preset` MCP tools — the MCP surface stays a
  complete superset of the REST routes. `initialize` now reports server
  version 0.11.0.
- New `pnpm test:presets` (`demo/preset-test.ts`): 32 checks — gallery
  listing (3 presets, order, descriptions, version:1/`*` documents, cap
  ordering, permissive wildcard); conservative apply reads back and denies
  an over-cap issue; balanced apply with overrides merges (overridden
  threshold gates, untouched cap/budget stay) and allowlisted/below-threshold
  issues ALLOW; permissive ALLOWs a mid-size issue to an unknown
  destination; all nine rejection paths (unknown preset/field, non-numeric
  and negative qty, non-positive TTL, bad regex, non-array destinations,
  array overrides, missing preset) return 400 and leave the agent on the
  default policy; an assetNamePattern override is enforced via simulate;
  audit chain valid — all green. `demo/mcp-smoke.ts` gained a presets
  section (4 checks: list + apply + gating + unknown-preset error).
  `pnpm demo`, `pnpm test:approvals`, `pnpm test:telegram-callback`,
  `pnpm test:simulate`, `pnpm test:reissue`, `pnpm test:subasset`,
  `pnpm test:unique`, `pnpm test:store` still green.
- Environment note: no `pnpm`
  binary on this VM — verification ran the direct equivalents
  (`node_modules/.bin/tsc`, `node_modules/.bin/tsx`); `package.json` scripts
  are unchanged in content.
- The policy presets gallery roadmap item is complete; the next top item is
  anomaly detection.

## 2026-10-25 — v0.10.0 (Unique assets, slice 3 — reissuance item complete)

- New `issueUniqueAsset` on the `RvnNode` seam: `MockRvnNode` validates
  the `ROOT#TAG` shape (exactly one `#`, root exists, tag 1–30 chars of
  letters/digits/`.`/`_`/`-`), and creates a singleton — amount `1`,
  units 0, reissuable `false`, with the destination credited 1;
  `RvnRpcClient` calls ravend's `issueunique` RPC
  (`issueunique "root_name" ["tag"] "ipfs_hash" "to_address"
  "change_address"` — one tag per API call, per the RPC's tag-list
  parameter). The API uppercases asset names before they reach the node,
  as with every other kind, so tags are case-insensitive here even though
  ravend itself allows lowercase tags.
- New `POST /v1/assets/issue-unique` (body: `name` e.g. `MYCOIN#SERIAL001`,
  `toAddress`, `agentId?`, optional `ipfsHash?`, optional `qty` which must
  be `'1'` when given and defaults to `1`; 400 when the name has no `#` or
  the qty is not 1) and the `issue_unique` MCP tool — the MCP surface stays
  a complete superset of the REST routes.
- New `issue_unique` intent kind: the policy engine treats a unique asset
  exactly like an issue — same per-op cap, same shared 24h issue budget
  (each unique counts 1), same approval threshold, destination allowlist —
  with the `ISSUE_*` reason codes, except the asset-name pattern is
  applied to every slash-separated segment of the root (so uniques under
  a sub-asset root, e.g. `ART/DAVINCI#MONALISA`, work) and the tag is
  checked separately against its wider charset. `createsSupply` now covers
  all four supply-creating kinds.
- Extra param `ipfsHash` rides `RvnIntent.execParams` and is replayed at
  approval-time execution; approval notifications label the op `UNIQUE`.
  Reissuing a unique asset is denied at the policy layer (the reissue
  name pattern contains no `#`) — and would fail at the node too, since
  uniques are created non-reissuable.
- `POST /v1/intents/simulate` accepts `op: 'unique'` (qty normalized to
  `'1'`; any other qty is a 400); the node-level root-exists check is not
  run on simulation, same as reissue/sub-asset.
- New `pnpm test:unique` (`demo/unique-test.ts`): 58 checks — plain,
  ipfs, and sub-asset-root issuance; singleton properties (amount 1,
  units 0, never reissuable, root unchanged); unknown root and duplicate
  name -> 502; no-hash name and qty 2 -> 400; two-hash, short-root, and
  empty-tag names -> 403 `ASSET_NAME_REJECTED`; reissue attempt -> 403;
  hold -> approve -> created (ipfsHash replayed); deny flow; shared-budget
  accounting (each unique counts 1); simulate zero-side-effect proofs;
  audit chain valid — all green. `demo/mcp-smoke.ts` gained a unique
  section (5 checks: ALLOW + singleton properties + unknown-root error +
  simulate op:unique). `pnpm demo`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:subasset`, `pnpm test:store` still green.
- `initialize` now reports server version 0.10.0. Environment note: no `pnpm`
  binary on this VM — verification ran the direct equivalents
  (`node_modules/.bin/tsc`, `node_modules/.bin/tsx`); `package.json` scripts
  are unchanged in content.
- The reissuance + unique assets roadmap item is complete; the next top
  item is the policy presets gallery.

## 2026-10-24 — v0.9.0 (Sub-asset issuance, slice 2 of the reissuance item)

- New `issueSubAsset` on the `RvnNode` seam: `MockRvnNode` validates the
  slash name (every segment 1–30 chars of the asset alphabet), requires the
  immediate parent asset to exist, and creates the sub-asset with its own
  supply/units/reissuable/ipfsHash; `RvnRpcClient` delegates to ravend's
  `issue` RPC, which natively issues sub-assets from a slash name (ravend
  itself enforces parent existence and ownership).
- New `POST /v1/assets/issue-subasset` (body: `name` e.g. `PARENT/SUB`, `qty`,
  `toAddress`, `agentId?`, `units?`, `reissuable?`, `ipfsHash?`; 400 when the
  name has no `/`) and the `issue_subasset` MCP tool — the MCP surface stays
  a complete superset of the REST routes.
- New `issue_subasset` intent kind: the policy engine treats a sub-asset
  exactly like an issue — same per-op cap, same shared 24h issue budget
  (sub-asset spend records against it), same approval threshold, destination
  allowlist — with the `ISSUE_*` reason codes, except the asset-name pattern
  is applied to every slash-separated segment (`nameMatchesPattern` in
  `src/policy/evaluate.ts`; a bare parent or a too-short segment DENYs with
  `ASSET_NAME_REJECTED`). Nested sub-assets (`PARENT/CHILD/GRAND`) work when
  the immediate parent exists. `createsSupply` now covers all three
  supply-creating kinds.
- Extra params ride `RvnIntent.execParams` (as with issue/reissue) and are
  replayed at approval-time execution; approval notifications label the op
  `SUBASSET`.
- `POST /v1/intents/simulate` accepts `op: 'subasset'`; the node-level
  parent-exists check is not run on simulation, same as reissue.
- New `pnpm test:subasset` (`demo/subasset-test.ts`): 55 checks — plain,
  extras, and nested issuance; unknown parent and duplicate name -> 502;
  no-slash name -> 400; short segment -> 403 `ASSET_NAME_REJECTED`; over-cap
  and over-budget denies; hold -> approve -> created (execParams replayed);
  deny flow; simulate zero-side-effect proofs; audit chain valid — all
  green. `demo/mcp-smoke.ts` gained a sub-asset section (5 checks: ALLOW +
  creation + units + unknown-parent error + simulate op:subasset). `pnpm demo`,
  `pnpm test:approvals`, `pnpm test:telegram-callback`, `pnpm test:simulate`,
  `pnpm test:reissue`, `pnpm test:store` still green.
- `initialize` now reports server version 0.9.0. Environment note: no `pnpm`
  binary on this VM — verification ran the direct equivalents
  (`node_modules/.bin/tsc`, `node_modules/.bin/tsx`); `package.json` scripts
  are unchanged in content.
- Remainder of the roadmap item: `issueunique` only.

## 2026-10-23 — v0.8.0 (Reissue, slice 1 of the reissuance item)

- New `reissueAsset` on the `RvnNode` seam: `MockRvnNode` validates the asset
  exists and is reissuable, grows the supply, credits the destination, and
  applies `newUnits` (0–8) / `newIpfsHash` / `reissuable` flag flips;
  `RvnRpcClient` calls the real `reissue` RPC
  (`reissue "asset_name" qty "to_address" change_address reissuable new_units
  new_ipfs_hash` — params are positional, so `newIpfsHash` is only sent when
  `newUnits` is set).
- New `POST /v1/assets/reissue` (body: `name`, `qty`, `toAddress`, `agentId?`,
  `reissuable?`, `newUnits?`, `newIpfsHash?`; 400 on missing fields, bad
  `newUnits`, or `newIpfsHash` without `newUnits`) and the `reissue_asset` MCP
  tool — the MCP surface stays a complete superset of the REST routes.
- New `reissue_asset` intent kind: the policy engine treats a reissue exactly
  like an issue — same per-op cap, same shared 24h issue budget (reissues
  record against it), same approval threshold, destination allowlist, and
  asset-name pattern — with the `ISSUE_*` reason codes. `createsSupply` is
  exported from `src/policy/evaluate.ts` and reused by the server for ledger
  accounting.
- New optional `RvnIntent.execParams`: extra node params captured at submit
  time and replayed at approval-time execution, so held intents no longer lose
  them. This fixed a real wart in the same edit: the issue route silently
  dropped `units`/`reissuable`/`ipfsHash` for intents that went through
  REQUIRE_APPROVAL (they only applied to immediate ALLOWs). Both the issue
  and reissue routes now funnel through a shared `executeIntent` dispatcher.
  Also fixed `reissuable` parsing: a JSON boolean `false` was read as
  truthy (only the string `'false'` worked).
- `POST /v1/intents/simulate` accepts `op: 'reissue'`; approval-notification
  and Telegram-resolved messages label the op `REISSUE`.
- New `pnpm test:reissue` (`demo/reissue-test.ts`): 51 checks — supply growth,
  extras (units/ipfs) applied, over-cap and over-budget denies, unknown and
  non-reissuable assets → 502 with execution-failure audit, hold → approve
  → txid (execParams replayed), deny flow, 400 cases, simulate zero-side-effect
  proofs, audit chain valid — all green. `demo/mcp-smoke.ts` gained a reissue
  section (5 checks: ALLOW + supply growth + over-cap isError + simulate
  op:reissue). `pnpm demo`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate`, `pnpm test:store`
  still green.
- `initialize` now reports server version 0.8.0. Environment note: no `pnpm`
  binary on this VM — verification ran the direct equivalents
  (`node_modules/.bin/tsc`, `node_modules/.bin/tsx`); `package.json` scripts
  are unchanged in content.
- Remainder of the roadmap item: `issueunique` + sub-asset issuance.

## 2026-10-22 — v0.7.0 (Postgres persistence)

- New persistence seam (`src/store/`): a `Store` interface covering policies,
  intents + decisions, the issue ledger, and the hash-chained audit, with two
  backends. `PostgresStore` (new `pg` dependency) persists everything to
  Postgres: JSONB tables for policies/intents/decisions, a `ledger_spend`
  table with rolling-window sums computed in SQL (quantities stay decimal
  strings, never floats), and `audit_entries` whose appends are serialized
  with `pg_advisory_xact_lock` so the hash chain can never fork. Audit details
  are canonicalized (recursively key-sorted) and stored as TEXT so the hashed
  bytes round-trip byte-exact — JSONB reorders keys, which broke verification
  in testing. Both
  backends build entries through shared `makeChainedEntry`/`verifyChain`
  helpers in `src/audit.ts`, so chains are byte-identical.
- `storeFromEnv()` selects the backend: `RVN_DATABASE_URL` (or
  `DATABASE_URL`) set and reachable -> Postgres (applies
  `src/store/schema.sql` idempotently at connect); anything else -> the
  in-memory store with a loud log line, so the API always boots. Default
  policy is seeded when absent. `/v1/health` now reports
  `store: 'postgres'|'memory'`.
- `IssueLedger` and `evaluateIntent` are async (the Postgres ledger round-trips
  the DB); server routes updated accordingly. Package is now
  `"type": "module"` (imports already used ESM `.js` specifiers).
- New `docker-compose.yml`: `postgres:16-alpine` with the schema mounted into
  `/docker-entrypoint-initdb.d`, so `docker compose up -d` plus
  `RVN_DATABASE_URL=postgres://rvn:rvn@localhost:5432/rvn_agent_api` gives a
  persisted API.
- New `pnpm test:store` (`demo/store-test.ts`, 18 checks): the full suite
  (policy/intent/decision round-trips, pending listing + expiry, ledger
  window accounting, audit chain + tamper detection) against the memory
  store, the same suite against a live Postgres when `TEST_DATABASE_URL` is
  set, and fallback-on-unreachable-DB behavior — all green.
- `pnpm demo`, `pnpm mcp-smoke`, `pnpm test:approvals`,
  `pnpm test:telegram-callback`, `pnpm test:simulate` still green.
- Environment note: this VM's filesystem rejects pnpm's file-ownership step,
  so `pnpm-lock.yaml` could not be regenerated here — `pg`/`@types/pg` are
  declared in `package.json` and installed in `node_modules`; run
  `pnpm install` on a normal filesystem to refresh the lockfile.
- The Postgres persistence item in ROADMAP.md is complete; known follow-ups:
  schema migrations (currently CREATE-IF-NOT-EXISTS only) and audit-table
  partitioning as the chain grows.

## 2026-10-21 — v0.6.0 (Simulation endpoint)

- New `POST /v1/intents/simulate`: dry-runs an issue or transfer through the
  policy engine and returns the decision it WOULD get (ALLOW /
  REQUIRE_APPROVAL / DENY with reason codes) — without persisting the intent,
  recording issue spend, appending to the audit chain, notifying approvers,
  or executing anything. Body: `{ op: 'issue'|'transfer', agentId?, assetName
  (or name), qty, destination (or toAddress) }`; invalid bodies return 400.
  Simulated decision ids are `sim-<uuid>` namespaced and are not
  approvable/deniable (404 on both), so a dry run can never be acted on.
- New `simulate_intent` MCP tool proxying the endpoint — the MCP surface
  stays a complete superset of the REST routes (transport only, same as
  everything else). `initialize` now reports server version 0.6.0.
- New `pnpm test:simulate` (`demo/simulate-test.ts`, self-booting API): 33
  checks — decision per policy path, zero-side-effect proofs (audit seq
  unchanged across sims, pending list empty, budget accounting reads the
  real ledger but a sim never consumes it, simulated hold triggers no
  notification entries), 404 on approve/deny of simulated ids, 400 on bad op,
  missing fields, and non-integer qty — all green.
- `demo/mcp-smoke.ts` gained a simulate section (3 checks: ALLOW via MCP,
  DENY surfaces as `isError`, no audit entries written); 38 checks total,
  all green. `pnpm demo`, `pnpm test:approvals`, and
  `pnpm test:telegram-callback` still green.
- The Simulation endpoint item in ROADMAP.md is complete; Postgres
  persistence is the next top item.

## 2026-10-20 — v0.5.0 (Telegram approval buttons + per-agent routing, item complete)

- Every hold notification now carries Approve / Deny inline buttons
  (`src/approvals/callbacks.ts`). Button taps arrive as callback queries on
  the new `POST /v1/telegram/webhook` endpoint and resolve through the same
  `resolveApproval` path as the HTTP routes: the owner gets an
  answerCallbackQuery toast and the hold message is edited in place with the
  outcome (approver label + txid, or the denial).
- New `POST /v1/intents/:id/deny` route and `deny_intent` MCP tool. Denied
  intents get reason code `DENIED_BY_OWNER`, a `DENIAL` audit entry, and a
  subsequent approve returns 409. The Telegram item in ROADMAP.md is complete.
- Per-agent chat routing: `TELEGRAM_APPROVAL_CHAT_IDS_JSON` maps agentId ->
  chat id; unset agents fall back to `TELEGRAM_APPROVAL_CHAT_ID`. Malformed
  JSON degrades to no overrides rather than crashing startup.
- Webhook authenticity: `TELEGRAM_WEBHOOK_SECRET` enables the
  `X-Telegram-Bot-Api-Secret-Token` header check (403 on mismatch); without
  it the route still works for local dev. The webhook always answers 200 so
  Telegram never retries; conflicts (409/404/410) surface in the toast text.
- `TELEGRAM_API_BASE_URL` overrides the Bot API base (tests point it at a
  local stub); `/v1/health` reports `telegramWebhookSecretConfigured` and
  `perAgentChatRoutes`.
- New `pnpm test:telegram-callback` (`demo/telegram-callback-test.ts`): 45
  checks — callback-data round-trip and rejection of malformed data, keyboard
  shape, routing unit tests, and an integration run of the real API behind a
  stub Bot API covering deny and approve button flows, secret enforcement,
  re-approval conflict, unknown intent, and the HTTP deny endpoint.
- `pnpm demo` and `pnpm mcp-smoke` still green; smoke gained a deny-flow
  section (33 checks total).

## 2026-10-19 — v0.4.0 (Telegram approval notifications, slice 1)

- New approval-notification layer (`src/approvals/notifier.ts`): every
  REQUIRE_APPROVAL intent now fans out to a pluggable `ApprovalNotifier`.
  `TelegramApprovalNotifier` posts a hold message to the owner's bot via
  Telegram `sendMessage` — intent id, op, asset, qty, destination, reason
  codes, expiry, and a copy-paste approve `curl` — with one retry on failure.
- Notification failures never fail the hold: they are audited as
  `APPROVAL_NOTIFICATION_FAILED` and the intent still waits for
  `POST /v1/intents/:id/approve` (202). Successful/dismissed sends are audited
  as `APPROVAL_NOTIFICATION`; both are new `AuditKind`s.
- Config via `TELEGRAM_APPROVAL_BOT_TOKEN` + `TELEGRAM_APPROVAL_CHAT_ID`;
  unset -> disabled NoopNotifier (demo default). The token is kept out of logs,
  audit entries, and message text. `/v1/health` reports
  `approvals.telegramConfigured`.
- New `pnpm test:approvals` (`demo/approval-notify-test.ts`): 17 checks covering
  env parsing, message format/token hygiene, happy path, retry-then-success,
  and give-up-after-two-failures — all green. `pnpm demo` and `pnpm mcp-smoke`
  still green.
- Remainder of the Telegram item: per-agent routing, inline Approve/Deny
  buttons via inbound Telegram callback queries hitting
  `/v1/intents/:id/approve`.

## 2026-10-19 — v0.3.0 (MCP server complete)

- MCP server now exposes the full API: new `approve_intent` (approves a held
  intent; 404/409/410 surface as MCP errors), `pending_intents`, `get_policy`,
  and `set_policy` (client should `get_policy` first and edit the returned
  document; `agentId` is forced to match the route). The MCP transport is no
  longer a subset — every REST route is callable as a tool, still with the REST
  API as the single enforcement point.
- Bug fix found by the new smoke checks: approving an already-approved intent
  re-executed it on the node. `POST /v1/intents/:id/approve` now marks the
  decision resolved after execution (reason code `APPROVED`), so a second
  approve returns 409; a re-evaluation DENY also persists on the decision.
- `demo/mcp-smoke.ts`: 16 new checks (30 total) — full approval flow through
  MCP (issue → held transfer → pending → approve → gone from pending),
  re-approve and unknown-intent error paths, and policy get/set round-trip
  including rejection of `version: 2`. `pnpm mcp-smoke` all green; `pnpm demo`
  still green.

## 2026-10-19 — v0.2.0 (MCP server, slice 1)

- New `pnpm mcp` stdio MCP server (`src/mcp.ts`) exposing `issue_asset`,
  `transfer_asset`, `list_assets`, `get_audit` as MCP tools. It proxies to the
  REST API, so every tool call runs through the policy engine and hash-chained
  audit exactly like a REST call. Zero new dependencies (JSON-RPC 2.0 over
  line-delimited stdio); wire into a client config with `command: pnpm`,
  `args: [--dir, <repo>, mcp]` and optional `RVN_API_URL`.
- DENY decisions from issue/transfer tools surface as MCP errors (`isError`);
  REQUIRE_APPROVAL decisions return the held intent id for a later approve.
- New `pnpm mcp-smoke` (`demo/mcp-smoke.ts`): handshake, tools/list, list_assets,
  get_audit chain validity, unknown-tool and unknown-method handling — 14 checks.
- Remainder of the MCP roadmap item: `approve_intent`, `pending_intents`, and
  policy-management tools (later slice).

- Agent-facing REST API for Ravencoin assets: issue / transfer / list / wallet provisioning.
- Policy engine: ALLOW / REQUIRE_APPROVAL / DENY with reason codes, per-op caps,
  24h issue budgets, destination allowlists, asset-name validation, decision TTL
  with re-evaluation at approval time.
- Node backends behind one interface: in-memory mock (default) + real `ravend`
  JSON-RPC client (testnet-ready).
- Hash-chained audit log with `/v1/audit` verification.
- Policy management: `GET` / `PUT /v1/policies/:agentId`.
- Node execution failures return 502 (not 500) and are audited as EXECUTION_FAILED.
- Demo walks the full loop; `pnpm build` clean.
