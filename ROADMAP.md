# rvn-agent-api — Build Roadmap

Prioritized backlog. The daily build session takes the top unchecked item (or the
smallest shippable slice of it), implements it, keeps `pnpm build` + `pnpm demo` green,
and logs the result in CHANGELOG.md.

## Backlog

- [x] 2026-10-22 — v0.7.0 Postgres persistence (item complete): new
  `src/store/` seam — `Store` interface (policies / intents+decisions /
  async issue ledger / hash-chained audit) with two backends. `PostgresStore`
  (`pg` pool) persists everything to Postgres: JSONB tables for policies,
  intents and decisions, a `ledger_spend` table with in-SQL rolling-window
  sums (bigint quantities as decimal strings, never floats), and
  `audit_entries` where appends are serialized with a
  `pg_advisory_xact_lock` so the hash chain can never fork; audit details are
  canonicalized (recursively key-sorted) and stored as TEXT for a byte-exact
  round-trip (JSONB reorders keys, which broke verification in testing). Both backends
  build entries through the shared `makeChainedEntry`/`verifyChain` helpers
  so chains are byte-identical. `storeFromEnv()` picks Postgres when
  `RVN_DATABASE_URL` (or `DATABASE_URL`) is set and reachable — applying
  `src/store/schema.sql` idempotently at startup — and falls back to the
  in-memory store with a loud log line on any failure, so the API always
  boots; default policy is seeded when absent. `IssueLedger` and
  `evaluateIntent` are now async. `/v1/health` reports `store:
  'postgres'|'memory'`. New `docker-compose.yml` (postgres:16-alpine, schema
  mounted into initdb.d). New `pnpm test:store` (`demo/store-test.ts`, 18
  checks: the full suite against the memory store, the same suite against a
  live Postgres when `TEST_DATABASE_URL` is set, plus fallback-on-unreachable
  behavior) — all green. `pnpm demo`, `pnpm mcp-smoke`,
  `pnpm test:approvals`, `pnpm test:telegram-callback`, `pnpm test:simulate`
  still green. Package is now `"type": "module"` (imports already used ESM
  `.js` specifiers). Follow-ups: schema migrations (today it's
  CREATE-IF-NOT-EXISTS only — no alter path), audit-table partitioning as the
  chain grows.
- [x] 2026-10-21 — v0.6.0 Simulation endpoint (item complete): new
  `POST /v1/intents/simulate` returns the policy decision an issue/transfer
  WOULD get — ALLOW / REQUIRE_APPROVAL / DENY with reason codes — without
  persisting the intent, recording issue spend, touching the audit chain,
  notifying approvers, or executing anything. Simulated decision ids are
  `sim-<uuid>` namespaced and approving/denying one 404s. Field aliases
  (`name`/`toAddress`) accepted; invalid bodies (bad op, missing fields,
  non-integer qty) return 400. New `simulate_intent` MCP tool (keeps the
  "MCP covers every REST route" invariant). Verified with
  `demo/simulate-test.ts` (33 checks: decisions per path, zero-side-effect
  proofs — audit seq unchanged, pending list empty, budget accounting reads
  but never writes — 404 on approve/deny of simulated ids, 400 cases) and a
  new MCP smoke section (3 checks). `pnpm demo`, `pnpm mcp-smoke`,
  `pnpm test:approvals`, `pnpm test:telegram-callback` all still green.
- [x] **Reissuance + unique assets** — expose `reissue`, `issueunique` and sub-asset
  issuance through the same policy-gated flow (item complete).
  - [x] 2026-10-23 — v0.8.0 reissue (slice 1, item partial): `reissueAsset` on the
    node seam (mock + real `reissue` RPC client), `POST /v1/assets/reissue` and the
    `reissue_asset` MCP tool, new `reissue_asset` intent kind evaluated exactly like
    an issue (per-op cap, shared 24h issue budget, approval threshold, allowlist,
    name pattern — ledger records reissues against the budget). Extra params
    (`reissuable`, `newUnits` 0–8, `newIpfsHash`, positional so `newIpfsHash`
    requires `newUnits`) are captured on `RvnIntent.execParams` and replayed at
    approval time — this also fixed the issue route silently dropping
    `units`/`reissuable`/`ipfsHash` for held intents (plus JSON-boolean
    `reissuable` parsing). `simulate` accepts `op: 'reissue'`. Verified with new
    `pnpm test:reissue` (51 checks), 5 new MCP smoke checks; demo, approvals,
    telegram-callback, simulate, store suites still green.
  - [x] 2026-10-24 — v0.9.0 sub-asset issuance (slice 2, item partial):
    `issueSubAsset` on the node seam (mock enforces parent-exists + per-segment
    shape; real client delegates to ravend's `issue` RPC, which treats a slash
    name as a sub-asset), `POST /v1/assets/issue-subasset` and the
    `issue_subasset` MCP tool, new `issue_subasset` intent kind evaluated
    exactly like an issue (per-op cap, shared 24h issue budget, approval
    threshold, allowlist) except the asset-name pattern is applied to every
    slash-separated segment, and nested sub-assets (`PARENT/CHILD/GRAND`)
    work when the immediate parent exists. Extra params (`units`/`reissuable`/
    `ipfsHash`) captured on `execParams` and replayed at approval time.
    `simulate` accepts `op: 'subasset'`. Verified with new
    `pnpm test:subasset` (55 checks), 5 new MCP smoke checks; demo, approvals,
    telegram-callback, simulate, reissue, store suites still green.
  - [x] 2026-10-25 — v0.10.0 unique assets (slice 3, item complete):
    `issueUniqueAsset` on the node seam (mock enforces root-exists,
    exactly-one-`#`, and tag shape; real client calls ravend's
    `issueunique` with `[root, [tag], ipfsHash, toAddress, '']`),
    `POST /v1/assets/issue-unique` and the `issue_unique` MCP tool, new
    `issue_unique` intent kind evaluated exactly like an issue (per-op cap,
    shared 24h issue budget with each unique counting 1, approval threshold,
    allowlist) except the asset-name pattern is applied to every
    slash-separated segment of the root and the tag is checked separately
    (1–30 chars, wider charset). Unique assets are singletons: qty fixed
    at 1 (route 400s anything else, omitted qty defaults to 1), amount 1,
    units 0, never reissuable — and reissuing one is denied at the policy
    layer since `#` is not in the reissue name pattern. `simulate`
    accepts `op: 'unique'` (qty normalized to 1). Verified with new
    `pnpm test:unique` (58 checks), 5 new MCP smoke checks; demo, approvals,
    telegram-callback, simulate, reissue, subasset, store suites still green.
- [x] 2026-10-26 — v0.11.0 Policy presets gallery (item complete):
  `POLICY_PRESETS` in `src/policy/presets.ts` — conservative (tight caps,
  low thresholds, empty allowlist), balanced (the Phase-0 default), and
  permissive (high caps/thresholds, wildcard allowlist, 1h TTL) — plus
  `applyPreset()` which merges per-agent overrides onto a preset and
  rejects unknown presets/fields and malformed values (non-integer qty,
  negative qty, non-positive TTL, bad regex, non-array destinations) before
  anything is stored. `GET /v1/policies/presets` lists the gallery;
  `POST /v1/policies/:agentId/preset` applies a preset wholesale (same
  replace semantics as PUT, audited as POLICY_REPLACED naming the preset).
  New `list_presets` / `apply_preset` MCP tools keep the "MCP covers every
  REST route" invariant. Verified with new `pnpm test:presets`
  (`demo/preset-test.ts`, 32 checks) and 4 new MCP smoke checks; demo,
  approvals, telegram-callback, simulate, reissue, subasset, unique, store
  suites still green.
- [x] 2026-10-27 — v0.12.0 Anomaly detection (item complete): new
  `src/policy/anomaly.ts` — pure `detectAnomalies()` with two signals.
  `QTY_OUTLIER`: qty more than 10x the median of the agent's prior
  same-kind intents (at least 3 samples; fewer means no baseline, never a
  flag). `FIRST_SEEN_DESTINATION_BURST`: a destination never seen in the
  agent's history, arriving while the agent submitted 3+ intents in the
  last hour. Either signal routes a would-be-ALLOW intent to
  REQUIRE_APPROVAL with reason code `ANOMALY_SUSPECTED` — a hold, never a
  deny; hard denies still win, and already-held intents keep their original
  reason. `IntentStore.history(agentId)` (memory + Postgres, newest first)
  supplies the baseline; the server fetches it before storing the intent
  under evaluation, and simulate reads it without writing, so simulations
  never pollute the baseline. Verified with new `pnpm test:anomaly`
  (`demo/anomaly-test.ts`, 43 checks) and history checks in
  `pnpm test:store`; demo, approvals, telegram-callback, simulate,
  reissue, subasset, unique, presets, mcp-smoke still green. Follow-ups:
  anomaly thresholds (multiplier, burst window/count) as policy fields
  instead of constants; an anomaly-stats endpoint.
- [x] **LangChain tool adapter** — wrap the REST API as LangChain tools for Python agents.
  - [x] 2026-10-28 — v0.13.0 LangChain adapter (slice 1, item partial):
    new `langchain_rvn/` Python package. `client.py` is a stdlib-only
    REST client covering every route (issue / reissue / sub-asset /
    unique / transfer / list / get / simulate / approve / deny / pending
    / policy / presets / audit / wallet); quantities stay base-unit
    decimal strings, and a DENY decision returns its payload on 403
    instead of raising (other 4xx/5xx raise `RvnApiError`).
    `tools.py` builds 17 LangChain `StructuredTool`s on that client —
    one per route, results as JSON strings, holds returned as intent ids
    (never errors), API rejections as `{"error", "status"}` objects —
    so the policy engine stays the single enforcement point exactly as
    with the MCP server. Importing the package never requires
    langchain-core; only `get_tools()` does. Verified with new
    `langchain_rvn/test_adapter.py` (27 checks, self-booting API on the
    mock node: client ALLOW/DENY/hold flows, tool ALLOW/DENY/hold →
    approve → executed, hold → deny, 409 re-approve, 404 unknown intent,
    simulate zero-side-effect proof, audit chain valid) plus
    `pnpm build`, `pnpm demo`, `pnpm mcp-smoke` and every `test:*`
    suite still green.
  - [x] 2026-10-29 — v0.14.0 agent-executor example + PyPI packaging
    (slice 2, item complete): `langchain_rvn/examples/agent_executor.py`
    runs a complete tool-calling loop (allowlist the destination, then
    simulate → issue → audit) against a local mock-node API, using
    langchain-core's deterministic `GenericFakeChatModel` in place of a
    real chat model — no LLM key, no network beyond localhost, no real
    funds — with a hold path that reports the intent id and stops
    instead of auto-approving; swapping in a real model bound to the
    tools turns the same loop into a live agent. Packaging fixed for
    real: the v0.13.0 pyproject could not build at all (`package
    directory 'langchain_rvn' does not exist`, because the pyproject
    sits alongside the package files, not above them) — it now maps
    the package onto the current directory, carries a package README,
    license, classifiers and project URLs, and builds a clean wheel
    (only `__init__`/`client`/`tools`) verified by installing it in a
    fresh venv (17 tools build). The adapter test moved out of the
    shipped package to `tests/test_adapter.py` (`pnpm test:langchain`
    updated) so it no longer rides in the wheel. Follow-up: the actual
    `twine upload` to PyPI, which needs Paul's PyPI account/token —
    not performed here.
- [x] **Webhooks** — POST decision/execution events to a configured URL (item complete).
  - [x] 2026-10-30 — v0.15.0 webhooks (slice 1, item partial): new
    `src/webhooks/dispatcher.ts` — `WebhookDispatcher` POSTs four event
    types to a single configured URL: `intent.decided` (every submit
    decision: ALLOW / REQUIRE_APPROVAL / DENY), `intent.executed`
    (immediate and approval-path executions, with txid), `intent.denied`
    (HTTP/Telegram denies and approval-time re-evaluation DENYs), and
    `intent.execution_failed` (node failures, with the error). Payloads
    carry only public intent facts (kind, asset, qty, destination,
    decision kind/reason codes, txid/error) — no secrets, no policy
    internals. Config via `RVN_WEBHOOK_URL` (unset or non-http(s) =
    disabled, never a startup crash) and optional `RVN_WEBHOOK_SECRET`
    for HMAC-SHA256 signing (`X-Rvn-Signature: sha256=<hex>` over the
    raw body, plus an `X-Rvn-Event` header). Delivery mirrors the
    approval notifier: one retry, then the failure is audited as
    `WEBHOOK_DELIVERY_FAILED` (successes as `WEBHOOK_DELIVERY`) and
    never fails the request that produced the event. `/v1/health`
    reports `webhooks.configured`. Verified with new
    `pnpm test:webhooks` (`demo/webhook-test.ts`, 42 checks: config
    parsing, payload shape, signature determinism/verification,
    dispatcher retry/give-up/disabled behavior with injected senders,
    plus integration against a stub receiver — event order and txids
    for ALLOW/DENY/hold→approve/deny/execution-failure flows, valid
    signatures, and a down receiver still returning 200 with audited
    failures); demo, mcp-smoke, approvals, telegram-callback, simulate,
    reissue, subasset, unique, presets, anomaly, store, langchain
    suites still green. Remainder: multiple endpoints, per-event
    subscriptions/filtering, and configurable retry/backoff.
  - [x] 2026-10-31 — v0.16.0 webhooks (slice 2, item partial): multiple
    endpoints with per-event subscriptions. New `RVN_WEBHOOKS_JSON`
    env var: a JSON array of `{ url, secret?, events? }` endpoints,
    where `events` is a subset of the four event types (omitted = all
    events); the legacy `RVN_WEBHOOK_URL`/`RVN_WEBHOOK_SECRET`
    endpoint still works and is appended to the list. Malformed JSON,
    malformed entries, non-http(s) URLs, unknown event names, and
    entries whose events filter to nothing are skipped — degraded
    gracefully, never a startup crash. `WebhookDispatcher` now takes a
    list of configs; `deliver()` fans an event out to every subscribed
    endpoint (each with its own secret/signature), retries each once,
    never lets one failing endpoint block the others, and throws
    listing the failed endpoint URLs (never secrets) when any fail so
    the server audits `WEBHOOK_DELIVERY_FAILED`; it returns the
    attempted-endpoint count, and the server audits `WEBHOOK_DELIVERY`
    only when at least one endpoint was attempted. `/v1/health`
    reports `webhooks.endpoints` alongside `configured`. Verified by
    extending `pnpm test:webhooks` (now 60 checks: multi-endpoint
    config parsing incl. bad-JSON/bad-entry/unknown-event/legacy-merge
    cases, per-endpoint routing and signing, partial failure, and a
    second-API integration proving an all-events endpoint gets
    decided+executed while an executed-only endpoint gets just the
    executed event); demo, mcp-smoke, approvals, telegram-callback,
    simulate, reissue, subasset, unique, presets, anomaly, store,
    langchain suites still green. Remainder: configurable
    retry/backoff.
  - [x] 2026-11-01 — v0.17.0 webhooks (slice 3, item complete):
    configurable retry/backoff. Global defaults from
    `RVN_WEBHOOK_MAX_ATTEMPTS` (1–10, default 2 total attempts),
    `RVN_WEBHOOK_RETRY_DELAY_MS` (0–60000, default 500),
    `RVN_WEBHOOK_RETRY_BACKOFF_FACTOR` (positive, default 2), and
    `RVN_WEBHOOK_RETRY_MAX_DELAY_MS` (default 30000); a
    `RVN_WEBHOOKS_JSON` entry may override any of them per endpoint
    (`maxAttempts`, `retryDelayMs`, `backoffFactor`, `maxDelayMs`).
    Invalid values fall back to the default for that field, never a
    startup crash. Delay before retry N is
    `min(base * factor^(N-1), maxDelay)`; the dispatcher takes an
    injectable sleep so tests record delays without waiting.
    `/v1/health` reports `webhooks.retry`. Verified by extending
    `pnpm test:webhooks` (now 73 checks: env parsing incl. invalid
    fallbacks, delay math incl. the cap, per-endpoint parse and
    override-beats-global, maxAttempts 1 means no sleep, plus a
    server integration proving the env config reaches `/v1/health`);
    demo, mcp-smoke, approvals, telegram-callback, simulate, reissue,
    subasset, unique, presets, anomaly, store, langchain suites still
    green. The webhooks item is complete; the next top item is rate
    limiting.
- [x] **Rate limiting** — per-agent operation limits (token bucket) as a policy dimension (item complete).
  - [x] 2026-11-02 — v0.18.0 rate limiting (slice 1, item partial):
    new `src/policy/ratelimit.ts` — `TokenBucket` (continuous refill at
    maxOps/windowSeconds tokens per second, fractional tokens, fresh
    buckets start full, backwards clocks never drain) plus
    `rateLimitFromPolicy()` (lenient: anything malformed degrades to
    unlimited, never a crash) and `validateRateLimitFields()` (strict:
    both-or-neither, positive integers). New optional policy fields
    `rateLimitMaxOps` / `rateLimitWindowSeconds` — unset on every
    existing policy, so all prior behavior is unchanged. The server
    spends one token per agent per real submit (even one the policy
    engine would deny, so denied floods still throttle) and answers
    429 with a DENY decision (`RATE_LIMIT_EXCEEDED`, audited and
    webhook-notified like any decision, nothing executed, no hold
    created); `simulate` peeks via `wouldAllow()` and reports the DENY
    it would get without spending a token; approve/deny never touch
    the bucket. PUT validation and preset overrides enforce the
    pair-or-neither rule (half pairs 400). MCP submit tools surface
    429 as errors. Verified with new `pnpm test:ratelimit`
    (`demo/ratelimit-test.ts`, 55 checks: bucket burst/refill/peek/
    per-key isolation, parsing/validation, burst→429 with no asset
    created, per-agent isolation, simulate peek proofs, 2s-window
    refill, transfers sharing the bucket, PUT + preset validation);
    demo, mcp-smoke, approvals, telegram-callback, simulate, reissue,
    subasset, unique, presets, anomaly, store, webhooks, langchain
    suites still green. Remainder: per-kind buckets, buckets persisted
    in the store (a restart currently refills them), rate-limit stats.
  - [x] 2026-11-03 — v0.19.0 rate limiting (slice 2, item partial):
    rate-limit stats. New `TokenBucket.snapshot()` — a pure read of the
    bucket (same refill math as `wouldAllow`, but it neither spends a
    token nor stores the refilled level, so polling stats can neither
    throttle nor un-throttle an agent): whole-token balance, refill
    rate, seconds until the next token and until full, and wouldAllow;
    a never-touched bucket reports full. New `GET /v1/ratelimit/:agentId`
    — limited agents get the snapshot (resolved through the same
    agent-or-`*`-or-default policy lookup as the submit gate),
    unlimited agents get `{ limited: false }`. New `get_ratelimit` MCP
    tool and LangChain client method + tool (18 tools now), keeping
    the "adapters cover every route" invariant. Verified by extending
    `pnpm test:ratelimit` (unit snapshot checks: fresh/empty/partial
    refill math, snapshot purity; integration: exhausted/fresh/
    after-one-spend/unlimited/unknown-agent stats, plus the proof
    that reading stats leaves a 429 in place), a new MCP smoke
    section (4 checks), and `pnpm test:langchain` (18 tools, client +
    tool stats shape); demo, mcp-smoke, approvals,
    telegram-callback, simulate, reissue, subasset, unique, presets,
    anomaly, store, webhooks, langchain suites still green.
    Remainder: per-kind buckets, buckets persisted in the store.
  - [x] 2026-11-04 — v0.20.0 rate limiting (slice 3, item partial):
    buckets persisted in the store. New `TokenBucket.dump()` /
    `restore()` / `stored()` — dump returns every bucket's fractional
    balance plus the instant it was last computed, restore replays it
    (malformed states ignored, never a crash), and refill after a
    restore runs from the saved timestamp, so a restart neither
    refills an exhausted bucket nor double-counts refill. New
    `ratelimits` seam on the `Store` interface (`get` / `set` /
    `all`): a memory-map backend and a Postgres backend over a new
    `ratelimit_buckets` table in `schema.sql` (applied idempotently
    at startup like the rest of the schema; corrupt rows read as
    absent and are overwritten by the next write). The server
    restores every saved bucket at boot (a failed restore logs and
    starts from full buckets, never a startup crash) and writes a
    bucket back after every gate evaluation — including a failed
    consume, whose refilled level must not be double-counted — with
    writes chained in call order so a slow write can never overwrite
    a newer state with a stale one; a failed write is logged and
    never fails the submit. Simulate peeks and stats reads still
    never write. Verified with new persistence checks in
    `pnpm test:ratelimit` (dump/restore round-trip, refill from the
    saved timestamp, malformed-restore rejection, memory-seam
    round-trip) and a ratelimit section in `pnpm test:store`
    (both backends); demo, mcp-smoke, approvals,
    telegram-callback, simulate, reissue, subasset, unique, presets,
    anomaly, store, webhooks, langchain suites still green.
    Remainder: per-kind buckets.
  - [x] 2026-11-05 — v0.21.0 rate limiting (slice 4, item complete):
    per-kind buckets. New optional policy field
    `rateLimitKindLimits` — a map from intent kind
    (`issue_asset` / `transfer_asset` / `reissue_asset` /
    `issue_subasset` / `issue_unique`) to `{ maxOps, windowSeconds }`.
    A kind bucket layers on top of the agent-wide bucket: a submit
    must pass both, spending a token from each, so an operator can
    cap the fast, cheap op (transfers) or the supply-creating ops
    (issues) separately from the agent's total velocity. A 429 from
    either gate spends from neither bucket (peek-all-then-spend),
    while an exhausted bucket's refilled level is still recorded so
    a restart cannot double-count refill. Kind buckets are keyed
    `${agentId}:${kind}` in the same `TokenBucket`, so they persist
    through the existing `ratelimits` store seam with no schema
    change, and `GET /v1/ratelimit/:agentId` reports them under
    `kinds` (alongside the agent-wide snapshot when one exists;
    kind-only agents report `limited: true` with no top-level token
    fields). `simulate` peeks both gates and reports the DENY
    either would produce, spending nothing. Lenient parsing drops
    malformed entries per kind (unknown kind, half pair, bad values)
    so stored policies never crash the gate; PUT and preset
    overrides validate strictly (unknown kind, half pair, zero /
    fractional values all 400). MCP `get_ratelimit` / `set_policy`
    and the LangChain client proxy the route, so no new tools were
    needed — only description updates. Verified by extending
    `pnpm test:ratelimit` (now 118 checks: parsing/validation unit
    checks, kind-key dump/restore, kind-only limits, layered
    agent-wide + kind limits with the neither-spends proof, per-agent
    kind isolation, PUT + preset validation, stats-read purity) and
    a new MCP smoke section (4 checks); demo, mcp-smoke, approvals,
    telegram-callback, simulate, reissue, subasset, unique, presets,
    anomaly, store, webhooks, langchain suites still green. The
    rate-limiting item is complete.
- [x] 2026-11-06 — v0.22.0 Anomaly thresholds as policy fields + anomaly
  stats (item complete): the v0.12.0 constants are now per-agent policy
  fields — `anomalyQtyMultiple` (default 10), `anomalyMinHistory`
  (default 3), `anomalyBurstWindowSeconds` (default 3600),
  `anomalyBurstMinCount` (default 3) — resolved by
  `anomalyConfigFromPolicy()` (lenient: malformed fields fall back to
  the defaults, never a crash) and enforced strictly by
  `validateAnomalyFields()` on PUT and preset overrides (non-positive
  or non-integer values 400). `detectAnomalies` takes an optional
  config; `evaluateIntent` passes the agent's resolved config, so
  simulate runs the tuned gate with zero side effects like before. New
  read-only `GET /v1/anomaly/:agentId` (`windowHours` query, default
  24, clamped 1..168): holds raised in the window, split by signal
  (`QTY_OUTLIER` / `FIRST_SEEN_DESTINATION_BURST`, re-run under the
  current thresholds), holds still pending, and the thresholds in
  force. A hold counts when its stored decision carries
  `ANOMALY_SUSPECTED` (still-waiting, owner-denied, or approved while
  the signal still fired at re-evaluation); a hold whose re-evaluation
  no longer flags is not counted — stats describe decisions as
  recorded. New `get_anomaly_stats` MCP tool and LangChain client
  method + tool (19 tools now), keeping the "adapters cover every
  route" invariant. Verified with new checks in `pnpm test:anomaly`
  (unit parse/validate split, tighter multiple / higher min-history /
  higher burst count / 1s burst window gating, PUT + preset 400s,
  stats counts/split/pending/approved-still-counts/purity/unknown
  agent), a new MCP smoke section (7 checks), and
  `pnpm test:langchain` (19 tools, client + tool stats shape); demo,
  mcp-smoke, approvals, telegram-callback, simulate, reissue, subasset,
  unique, presets, store, webhooks, ratelimit, langchain suites still
  green.
- [x] 2026-11-07 — v0.23.0 Postgres schema migrations (item complete):
  versioned migrations replace the startup CREATE-IF-NOT-EXISTS
  `schema.sql`. New `src/store/migrations.ts` — `loadMigrations()` reads
  `<version>_<name>.sql` files from `src/store/migrations/`, rejecting
  misnamed files, duplicate versions, gaps, and a first version other
  than 0001; `applyMigrations()` bootstraps a `schema_migrations` table,
  checks the database's applied set is a prefix of the files (an unknown
  applied version — a code downgrade — or a gap in the applied set fails
  fast with a clear error), and applies each pending migration in its own
  transaction together with its `schema_migrations` row, so a failure
  rolls the migration back entirely and the error names the migration.
  `0001_initial.sql` is the old schema verbatim (IF NOT EXISTS guards
  kept, so databases created by `schema.sql` apply it as a no-op);
  `0002_decisions_kind_index.sql` adds an expression index on
  `decision->>'kind'` for the pending-intents lookup. `PostgresStore`
  runs migrations at connect and exposes `appliedMigrations` (also on
  `/v1/health`; the memory store reports `[]`). A `MigrationError` is
  never swallowed into the in-memory fallback in `storeFromEnv` — a
  broken schema fails startup loudly instead of silently splitting the
  audit chain — while an unreachable database still falls back as
  before. `docker-compose.yml` no longer mounts a schema file (the API
  migrates at startup). Verified with new `pnpm test:migrations`
  (`demo/migration-test.ts`, 31 checks: filename/validation unit
  checks, temp-dir loads, a fake-pool runner — fresh apply in order,
  one transaction per migration, idempotent re-run, failing 0002
  rolls back with no row and succeeds on retry, downgrade/gap
  fail-fast — plus a live leg against a scratch database when
  `TEST_DATABASE_URL` is set, and a health check; live leg skipped
  here, no local Postgres). `pnpm demo`, `pnpm mcp-smoke`,
  `pnpm test:approvals`, `pnpm test:telegram-callback`,
  `pnpm test:simulate`, `pnpm test:reissue`, `pnpm test:subasset`,
  `pnpm test:unique`, `pnpm test:presets`, `pnpm test:anomaly`,
  `pnpm test:store`, `pnpm test:webhooks`, `pnpm test:ratelimit`,
  `pnpm test:langchain` still green. Follow-ups: the audit
  partitioning below is the first consumer of a real schema change.
- [x] **Audit retention & partitioning** — the v0.7.0 follow-up: as the
  hash chain grows, partition `audit_entries` by time (monthly
  partitions) and add a retention policy (archive partitions older
  than N days to cold storage with a chain-verification proof, then
  drop them), so verification stays fast and the database stays
  bounded without breaking the chain's verifiability.
  - [x] 2026-11-08 — v0.24.0 archive export + chain-proof + retention
    pruning (slice 1, item partial): new `src/audit/archive.ts` —
    `buildArchive()` exports a contiguous slice as a self-contained
    document (seq range, first entry's prevHash, head hash),
    `verifyArchive()` re-verifies the document (header + internal
    chain), and `verifyContinuity()` proves the retained chain starts
    exactly where the archive ended (oldest retained entry links to
    the head hash at lastSeq + 1). Retention config from
    `RVN_AUDIT_RETENTION_DAYS` (1–3650, default 90) and
    `RVN_AUDIT_ARCHIVE_DIR` (default `audit-archives/`), lenient
    parsing like the webhook/rate-limit config. `verifyChain` takes
    an anchor prevHash, so a pruned chain still verifies — the anchor
    is the archived head hash instead of `GENESIS`. New `AuditStore`
    seam (`oldest` / `beforeMs` / `prune`, always keeping the newest
    entry as the chain anchor) on both backends. New
    `POST /v1/audit/archive` (optional `beforeMs`, default = the
    retention cutoff; at most 10,000 entries per call): writes the
    archive file before pruning anything, refuses with 500 on a
    broken chain or a failed write, records the proof in-chain as an
    `AUDIT_ARCHIVED` entry, and reports continuity — entries appended
    concurrently survive the prune (they get a seq above the archived
    range) and are picked up by the next run. New `archive_audit` MCP
    tool and LangChain client method + tool (20 tools now), keeping
    the "adapters cover every route" invariant. `/v1/health` reports
    the retention config. Verified with new `pnpm test:archive`
    (`demo/archive-test.ts`, 57 checks: archive/continuity/config
    units, the memory-store prune seam, and a booted-API integration
    — file written, entries pruned, chain valid, continuity holds),
    new prune checks in `pnpm test:store` (both backends), an MCP
    smoke section, and `pnpm test:langchain` (20 tools, client + tool
    archive shape); demo, mcp-smoke, approvals,
    telegram-callback, simulate, reissue, subasset, unique, presets,
    anomaly, store, webhooks, ratelimit, migrations suites still
    green. Remainder: monthly declarative partitioning of
    `audit_entries` in Postgres (a table-rebuild migration; the
    archive/prune flow already works on the unpartitioned table).
  - [x] 2026-11-09 — v0.25.0 monthly partitioning (slice 2, item
    complete): migration `0003_audit_entries_partitioning` rebuilds
    `audit_entries` as a monthly range-partitioned table on `at_ms`
    (UTC months, `audit_entries_YYYY_MM`), creating one partition per
    month holding data plus the current month and the next two, then
    copying every row, dropping the old table, and renaming — all
    inside the migration transaction. The primary key becomes
    `(seq, at_ms)` (a partitioned PK must include the partition key);
    seq stays unique in practice via the advisory-locked append, and
    the chain hash remains the integrity check. New
    `src/store/partitions.ts` — `auditPartitionFor()` (UTC month
    bounds) and `auditPartitionDdl()` — and `PostgresAuditStore.append`
    creates the entry's month on demand inside its locked transaction,
    so a month boundary can never fail an append. `/v1/health`
    reports `audit.partitioned`. Verified with new
    `pnpm test:partition` (32 checks, live leg against a real
    Postgres: rebuild of a pre-existing unpartitioned table preserves
    every row in its own month's partition, chain verifies, appends
    land in the current month's partition, a far-future month refuses
    a raw insert until the DDL runs, prune still works) plus the
    migration-test updates; demo, mcp-smoke, approvals,
    telegram-callback, simulate, reissue, subasset, unique, presets,
    anomaly, store (Postgres leg live for the first time on this VM),
    webhooks, ratelimit, langchain suites still green. One bug caught
    by the live dry run and fixed before landing: month arithmetic on
    `timestamptz` drifts across DST in a non-UTC session timezone and
    skipped 2025_11 entirely — the migration now iterates on
    `timestamp` (UTC wall clock) instead. The audit retention &
    partitioning item is complete; the next top item is the ops
    metrics endpoint.
- [x] 2026-11-10 — v0.26.0 Ops metrics endpoint (item complete): new
  `GET /v1/metrics` (JSON, no new deps) — decision counts by kind and
  reason code, rate-limit 429s by agent and kind, webhook delivery
  successes/failures by endpoint, approval hold age (oldest pending),
  and the store backend — so an operator can monitor the API without
  scraping the audit log. Read-only and unauthenticated like
  `/v1/health`; the payload carries no policy internals and no secrets.
  New `src/ops/metrics.ts` — pure `computeMetrics()` aggregates the
  retained audit chain at request time (DECISION entries with a real
  decision kind; POLICY_REPLACED policy-update entries excluded;
  approval-time re-evaluation DENYs counted, approvals themselves write
  no DECISION entry so they change nothing; 429s from the
  RATE_LIMIT_EXCEEDED reason code grouped by agent and intent kind;
  webhook entries grouped by endpoint URL, with pre-v0.26.0 entries
  that carry no endpoint counted under `unknown`). Counts cover the
  retained chain only — archived slices live in the archive files —
  and the response says so via `audit.entries`. New `AuditStore.all()`
  seam (both backends; `AuditLog.all()` in-memory) supplies the entries.
  Per-endpoint webhook counts needed the audit to record the endpoint:
  `WebhookDispatcher` gained `deliverDetailed()` (per-endpoint outcomes;
  a throwing sender marks that endpoint failed instead of aborting the
  fan-out) alongside the unchanged `deliver()` (same throw/count
  behavior, now sharing the extracted `attemptEndpoint` retry loop), and
  the server audits one WEBHOOK_DELIVERY / WEBHOOK_DELIVERY_FAILED entry
  per endpoint with `{ event, endpoint }` — a partial failure now
  records both the delivered and the failed endpoints instead of one
  FAILED entry for the whole event. New `get_metrics` MCP tool and
  LangChain client method + tool (21 tools now), keeping the "adapters
  cover every route" invariant. Verified with new `pnpm test:metrics`
  (`demo/metrics-test.ts`, 30 checks: computeMetrics units incl.
  malformed detail, a booted-API integration — fresh zeros, ALLOW/DENY/
  hold counts with the right reason codes, POLICY_REPLACED exclusion,
  approve writes no DECISION entry, exactly one 429 by agent and kind,
  read purity — plus a stub-receiver integration proving delivered then
  failed counts per endpoint URL), new `all()` checks in
  `pnpm test:store`, an MCP smoke section, and `pnpm test:langchain`
  (21 tools, client + tool metrics shape); demo, mcp-smoke, approvals,
  telegram-callback, simulate, reissue, subasset, unique, presets,
  anomaly, store, archive, migrations, partition, webhooks, ratelimit
  suites still green. The ops metrics item is complete; the next top
  item is multi-approver quorum.
- [x] **Multi-approver quorum for high-value holds** — a second,
  higher approval threshold in policy: intents above it need N of M
  distinct approvers instead of one. Telegram buttons count distinct
  approvers (same approver tapping twice counts once); the HTTP
  approve route takes an approver identity and reports
  `approvals: n/N` until quorum is met, then executes. A single
  approver still suffices below the quorum threshold, so existing
  flows are unchanged.
  - [x] 2026-11-11 — v0.27.0 quorum policy + approval counting (slice 1,
    item partial): new `src/policy/quorum.ts` — `quorumConfigFromPolicy()`
    (lenient: quorum is active only when `quorumApprovals` is an integer
    >= 2 AND at least one threshold parses; anything else degrades to no
    quorum, never a crash) and `validateQuorumFields()` (strict:
    all-or-nothing — a count with no threshold, or a threshold with no
    count, is rejected, as is a count below 2). New optional policy
    fields `quorumApprovals`, `quorumAboveIssueQtyBaseUnits` and
    `quorumAboveTransferQtyBaseUnits`, validated on PUT and preset
    overrides. `evaluateIntent` attaches `quorumRequired: N` to every
    REQUIRE_APPROVAL decision whose qty sits above the applicable quorum
    threshold (the reason stays the earlier hold reason — e.g.
    ABOVE_APPROVAL_THRESHOLD — when the intent was already held) and
    holds a would-be-ALLOW intent with reason `QUORUM_REQUIRED`.
    `resolveApproval` counts distinct approver identities on the stored
    decision (`Decision.approvals`, persisted with the decision in both
    stores, so a restart cannot lose the count): a first approval
    returns 202 with `approvalsReceived`/`approvalsRequired` and
    executes nothing, a repeat from the same approver returns 202 with
    `alreadyCounted: true` and the count unchanged, and the Nth distinct
    approver executes (200 + txid, 2/2 in the response). A deny by any
    single approver still ends the hold outright, and the stored quorum
    requirement governs even if the policy changed after the hold. The
    Telegram webhook shares the same path, so a tap from the same
    `telegram:<name>` identity counts once and a partial approval
    answers with the n/N toast instead of editing the hold message.
    `simulate` reports the quorum decision with zero side effects.
    Verified with new `pnpm test:quorum` (`demo/quorum-test.ts`, 57
    checks), a new MCP smoke section (5 checks), and
    `pnpm test:langchain` (21 tools — no new tool: `approve_intent`
    already proxies the route, and its description now names the quorum
    progress); demo, mcp-smoke, approvals, telegram-callback,
    simulate, reissue, subasset, unique, presets, anomaly, store,
    archive, migrations, partition, webhooks, ratelimit, metrics
    suites still green. Remainder: an approver roster (M) — a
    policy-defined set of approver identities, so only roster members
    count toward quorum and a pending hold can report n/N of M.
  - [x] 2026-11-12 — v0.28.0 approver roster (slice 2, item complete):
    new optional policy field `quorumApprovers` — the M-strong roster
    of approver identities for quorum holds. `normalizeRoster()` in
    `src/policy/quorum.ts` parses it leniently (trim, drop empty /
    non-string entries, dedup; a non-array or all-empty value means
    no roster, never a crash); `validateQuorumFields()` enforces it
    strictly on PUT and preset overrides (roster with no count or no
    threshold is half-configured, empty / non-string entries are
    rejected, and a count above the roster size is rejected — a quorum
    that can never be met is a config error). `evaluateIntent`
    snapshots the roster onto the decision with the count
    (`Decision.quorumApprovers`), so the stored decision is the
    authority at approval time: a policy change after the hold can
    neither add nor remove approvers from that hold. `resolveApproval`
    rejects a non-roster approver with 403 (count unchanged, nothing
    recorded) and reports `approversTotal: M` on every quorum response
    (202 partial, 202 already-counted, 403, and the final 200), so a
    pending hold reports n/N of M through its decision (pending list
    included — no route change needed). A deny by any single approver
    still ends a hold outright, roster or not — the roster gates
    approvals toward quorum, not the deny. `simulate` reports the
    roster with zero side effects. No new route or tool: the MCP
    `approve_intent` / `set_policy` / `pending_intents` and LangChain
    `approve_intent` descriptions now name the roster, and
    `applyPreset` accepts `quorumApprovers` as an override. Verified
    by extending `pnpm test:quorum` (now 93 checks: roster
    normalization and strict-validation units, PUT 400s that leave
    the stored policy untouched, preset override gating, a full
    roster integration — hold snapshots M=3, pending reports 0/2 of
    3, outsider 403 with no count, roster member 1/2 of 3, repeat
    still 1, a swapped policy roster cannot approve the old hold,
    second member executes 2/2 of 3, non-roster deny still ends a
    hold, simulate reports the roster) and a new MCP smoke section
    (5 checks); demo, mcp-smoke, approvals, telegram-callback,
    simulate, reissue, subasset, unique, presets, anomaly, store,
    archive, migrations, partition, webhooks, ratelimit, metrics,
    langchain suites still green. The multi-approver quorum item is
    complete; the next top item is the first of the five newly
    appended backlog items below.

- [x] **API-key authentication** — the REST surface is currently
  unauthenticated and relies on the localhost-only bind. Add per-agent
  API keys: keys issued per agentId, stored hashed, presented as
  `Authorization: Bearer <key>`; a wrong or missing key gets 401 and
  the attempt is audited; the MCP server and LangChain client pass the
  key through. Localhost demo/tests keep working via an env-seeded
  operator key or an explicit unauthenticated-dev flag, so the demo
  loop never breaks. Keys rotate (issue/revoke/list) through a small
  admin surface, and revocation takes effect immediately. Per-key
  scopes (read-only keys) added in slice 3; the item is complete.
  - [x] 2026-11-13 — v0.29.0 API-key auth (slice 1, item partial): core
    auth — key issuance/verification, the REST gate, per-agent binding,
    and the admin surface. New `src/auth/keys.ts` — `generateApiKey()`
    (`rvn_` + 32 random hex chars, 128 bits of entropy; only the
    SHA-256 hash is stored, the raw key is shown once at issue),
    `verifyApiKey()` (constant-time hash comparison; revoked records
    never verify, malformed hashes never throw), `authConfigFromEnv()`
    (auth on when `RVN_AUTH_ENABLED=true` or an operator key is set;
    a <16-char operator key is ignored entirely), `verifyOperatorKey()`,
    `parseBearerHeader()`, and `publicApiKey()` (listings never carry a
    hash). New `apikeys` seam on the `Store` interface
    (issue/getByHash/getById/list/revoke) with memory and Postgres
    backends; migration `0004_api_keys` (`key_hash` unique,
    `revoked_at_ms` instead of delete, so revocation stays auditable).
    The server's `onRequest` hook gates every `/v1` route except
    `/v1/health` (liveness) and `/v1/telegram/webhook` (its own secret
    check) when auth is on: a missing/wrong key gets 401, audited as
    `AUTH_FAILED` with the key prefix only; `/v1/admin/*` additionally
    requires the operator key (403 otherwise). A non-operator key may
    only act as its own agent — submits and agent-scoped reads/writes
    (policies, ratelimit, anomaly) 403 on a mismatch, and an omitted
    `agentId` defaults to the key's agent; the operator key may act as
    any agent. Admin routes: `POST /v1/admin/api-keys` (issue, audited
    `API_KEY_ISSUED`), `GET /v1/admin/api-keys` (list, public view
    only), `POST /v1/admin/api-keys/:id/revoke` (audited
    `API_KEY_REVOKED`, effective immediately; unknown id 404s).
    `/v1/health` reports `auth: { enabled, operatorKeyConfigured,
    keys }`. With auth off the identity is the operator, so the demo
    loop and every existing suite are untouched. Verified with new
    `pnpm test:auth` (`demo/auth-test.ts`, 55 checks: key/hash/verify/
    Bearer/env units, auth-off passthrough, and an auth-on integration
    — 401s, gating incl. metrics, webhook exemption, issue/list/revoke,
    per-agent binding incl. the omitted-agentId default, immediate
    revocation, AUTH_FAILED/API_KEY_ISSUED/API_KEY_REVOKED audit
    entries, chain valid), new api-key checks in `pnpm test:store`
    (both backends), and migration/partition test updates for 0004;
    demo, mcp-smoke, approvals, telegram-callback, simulate, reissue,
    subasset, unique, presets, anomaly, store, archive, migrations,
    partition, webhooks, ratelimit, metrics, quorum, langchain suites
    still green. Remainder: MCP server + LangChain client key
    passthrough, and per-key scopes (e.g. read-only keys).
  - [x] 2026-11-14 — v0.30.0 MCP + LangChain key passthrough (slice 2,
    item partial): the MCP server reads `RVN_API_KEY` and sends it as
    `Authorization: Bearer <key>` on every proxied request (empty =
    unset, so auth-off APIs work exactly as before; the key is never
    logged — the startup line says only whether one is set). A 401
    from the API now surfaces as `isError` on every tool, including
    the three submit tools (`issue_asset` / `reissue_asset` /
    `transfer_asset`) that previously treated only 403/429 as errors —
    a missing or revoked key is loud instead of a success-shaped
    payload. The LangChain client takes an `api_key` argument
    (explicit key wins, else the `RVN_API_KEY` env var, else none)
    and sends the same Bearer header on every request; a 401 raises
    `RvnApiError` with status 401, which the tools turn into
    `{"error", "status": 401}`. No new tools: the key rides the
    existing proxies. Verified with new `pnpm test:mcp-auth`
    (`demo/mcp-auth-test.ts`, 14 checks: keyed MCP issues as its own
    agent and 403s as another, keyless and wrong-key MCP 401 on every
    tool incl. submits, stderr asserted key-free, chain valid) and
    new auth-on checks in `pnpm test:langchain` (keyless/wrong-key
    401s, keyed issue ALLOWs, env-var pickup with explicit-arg
    override, agent-mismatch 403 payload, keyed tool issue, keyless
    tool 401); demo, mcp-smoke, approvals, telegram-callback,
    simulate, reissue, subasset, unique, presets, anomaly, store,
    archive, migrations, partition, webhooks, ratelimit, metrics,
    quorum, auth suites still green. Remainder: per-key scopes (e.g.
    read-only keys).
  - [x] 2026-11-15 — v0.31.0 per-key scopes (slice 3, item complete):
    new optional scope list on every issued key — `'read'` (GET/HEAD
    routes) and `'write'` (POST/PUT/DELETE) — so an operator can hand
    out read-only keys for monitoring agents. New `ApiScope` type and
    `parseScopes()` (strict: non-empty array of known scopes,
    deduplicated, canonical order; anything else is invalid),
    `scopesOf()` (lenient: a missing or malformed stored list degrades
    to full access, never a crash — keys issued before v0.31.0 keep
    working), and `keyAllowsScope()` in `src/auth/keys.ts`;
    `generateApiKey()` takes optional scopes (default full access).
    Migration `0005_api_key_scopes` adds a nullable `scopes TEXT[]`
    column to `api_keys` (NULL = full access, with a CHECK keeping
    garbage out); the Postgres store round-trips the array, the memory
    store carries it on the record. The server's auth gate enforces
    scopes after the admin check: a non-operator key without the
    needed scope gets 403, audited as `AUTH_FAILED` with reason
    `scope_insufficient`. The rule is method-based on purpose —
    `POST /v1/intents/simulate` needs `write` even though it has no
    side effects, so there are no per-route carve-outs to forget. The
    operator key is always full-scope. `POST /v1/admin/api-keys`
    accepts optional `scopes` (invalid lists 400, so a half-valid
    request can never silently mint a full-access key); listings show
    each key's scopes. No new route or tool: a scoped key's MCP /
    LangChain submits surface the 403 as an error through the existing
    error paths, while its reads work unchanged. Verified with new
    checks in `pnpm test:auth` (now 85 checks: scope parse/resolve
    units plus an auth-on integration — read-only key GETs, 403 on
    submit/PUT/simulate/approve, write-only key 403 on GETs and
    submits, 400s on bad scope lists, omitted scopes = full access,
    admin list shows scopes, scope denials audited), new scoped
    round-trip checks in `pnpm test:store`, a read-only MCP section
    in `pnpm test:mcp-auth`, and migration/partition test updates for
    0005; demo, mcp-smoke, approvals, telegram-callback, simulate,
    reissue, subasset, unique, presets, anomaly, store, archive,
    migrations, partition, webhooks, ratelimit, metrics, quorum,
    auth, langchain suites still green. The API-key authentication
    item is complete; the next top item is the OpenAPI spec.
- [x] **OpenAPI spec + generated docs** — the API has grown to ~20
  routes with no machine-readable contract. Add a hand-maintained
  `openapi.yaml` (or generate it from the route table) covering every
  route, decision shape, reason code, and error status, served at
  `/v1/openapi.json`; a test asserts every registered route appears in
  the spec and every spec path exists on the server, so the two can
  never drift. README links it as the contract agents should code
  against.
  - [x] 2026-11-16 — v0.32.0 OpenAPI spec + drift test (slice 1, item
    partial): new `src/openapi.ts` — the hand-maintained OpenAPI 3.0.3
    document covering all 27 routes (every decision shape, the full
    reason-code enum, per-route request/response shapes and error
    statuses), served verbatim at `GET /v1/openapi.json`, which is
    unauthenticated like `/v1/health` (the contract is public; the
    auth-on test proves the exemption is specific — `/v1/metrics`
    still 401s without a key). New `pnpm test:openapi`
    (`demo/openapi-test.ts`): document-shape checks (version matches
    package.json, every operation has a summary and responses, every
    tag exists, every `$ref` resolves, every `{param}` is declared,
    the reason-code enum covers every code the evaluator and the
    server gates emit), the drift check (route registrations parsed
    out of `src/server.ts` must equal the spec's method+path set in
    both directions), and a booted-API integration (served document
    is byte-identical to the module, every spec operation probed and
    never answering Fastify's route-not-found 404). Adapters keep the
    "cover every route" invariant: new `get_openapi` MCP tool and
    LangChain client method + tool (22 tools now). `initialize` now
    reports server version 0.32.0 (`src/mcp.ts`, `package.json`,
    `langchain_rvn/pyproject.toml`); README route table gained the
    openapi row (plus the previously missing sub-asset, unique-asset,
    and Telegram webhook rows) and a new "OpenAPI contract" section.
    Remainder: generated docs (an HTML docs page served from the spec).
  - [x] 2026-11-17 — v0.33.0 generated docs (slice 2, item complete):
    new `src/docs.ts` — pure `renderDocsHtml(openApiDocument)` with no
    dependencies: a single self-contained HTML page (inline CSS, no
    external assets, no JavaScript) with the title/version, a link to
    `/v1/openapi.json`, a decision-model section (ALLOW /
    REQUIRE_APPROVAL / DENY plus the full reason-code list from the
    Decision schema), and every operation grouped by tag with its
    method badge, path, summary, description, parameters table,
    request-body schema, and responses. Schemas render readably: `$ref`s
    inline one level deep (deeper or cyclic refs render by name),
    objects as property lists with required flags, arrays as "array of
    …", enums as their values; everything from the document is
    HTML-escaped. New `GET /v1/docs` (in the spec, so the drift check
    covers it): regenerates the page from the spec on every request, so
    it can never drift from the contract; unauthenticated like
    `/v1/openapi.json` and the auth exemption is specific (`/v1/metrics`
    still 401s without a key on an auth-on API). Adapters keep the
    "cover every route" invariant: new `get_docs` MCP tool (a new
    `apiText()` fetch path, since the route returns HTML) and a
    LangChain client method + tool (23 tools now; the client gained a
    `_call_text()` transport). Verified with new `pnpm test:docs`
    (`demo/docs-test.ts`, 15 checks: render units on the real spec —
    every one of the 28 operations, all 14 reason codes, Decision
    schema properties — hostile-document escaping, an unknown `$ref`
    rendering its name, a minimal doc, and a booted-API integration
    proving the served page is byte-identical to the rendered spec and
    the auth-on exemption is specific), a new `get_docs` section in
    `pnpm mcp-smoke`, and `pnpm test:langchain` (23 tools, client +
    tool docs shape); demo, mcp-smoke, approvals,
    telegram-callback, simulate, reissue, subasset, unique, presets,
    anomaly, store, archive, migrations, partition, webhooks,
    ratelimit, metrics, quorum, auth, mcp-auth, openapi, langchain
    suites still green. The OpenAPI spec + generated docs item is
    complete; the next top item is hold-aging alerts.
- [x] 2026-11-18 — v0.34.0 Hold-aging alerts (item complete): a hold
  that sits unapproved is silent no more. New
  `src/approvals/hold-aging.ts` — `holdAgingConfigFromEnv()` (lenient:
  `RVN_HOLD_ALERT_AFTER_MS`, default 3600000 = 1h, 1000..7d;
  `RVN_HOLD_ALERT_CHECK_MS`, default 60000, 1000..1h; invalid values
  fall back, never a startup crash), `formatAgeMs()` ("45s" / "5m" /
  "1h 5m" / "2d 3h"), `quorumProgressOf()` / `holdAgingInfoOf()` (the
  n/N of M progress for the payload), `isHoldAgingDue()`, and the
  `checkHoldAging()` sweep worker. Once a pending hold is older than
  the threshold the sweep re-notifies the approvers exactly once per
  hold: a Telegram reminder (`notifyAging` on the notifier interface —
  `formatHoldAgingMessage` with the hold's age and quorum progress,
  same Approve/Deny buttons so the approver can act from the
  reminder) plus a new `intent.hold_aging` webhook event (fifth event
  type; `holdAging: { ageMs, quorum? }` on the payload, subscribable
  per endpoint like the others). The alert is audited as
  `HOLD_AGING_ALERT` (new audit kind, with ageMs, notified, and the
  quorum counts). The "once" is a persisted `Decision.holdAlertedAtMs`
  flag — both stores JSON-serialize decisions, so no migration was
  needed — and the sweep runs on an `unref`'d interval inside the
  server plus once at boot, so a restart re-alerts holds that aged
  while down but never double-fires one that already alerted. A
  channel failure never blocks the other channel, the audit, or the
  flag; a hold whose flag could not be persisted is not counted, so
  the next sweep retries it. Approving or denying clears the alert
  inherently: the decision leaves REQUIRE_APPROVAL, so it is no longer
  pending. `/v1/health` reports `holdAging` (threshold, interval,
  whether any channel is configured). No new route or tool: the
  adapters keep the "cover every route" invariant unchanged.
  Verified with new `pnpm test:hold-aging` (`demo/hold-aging-test.ts`,
  71 checks: config/age/due/quorum/message units, sweep-worker units
  incl. channel-failure and mark-failure behavior, and a booted-API
  integration — Telegram reminder + webhook event fire exactly once
  with age >= threshold, audit entry lands, hold stays pending, no
  re-alert on later sweeps, approve clears it, and a quorum hold's
  payload and reminder report 0/2); demo, mcp-smoke, approvals,
  telegram-callback, simulate, reissue, subasset, unique, presets,
  anomaly, store, archive, migrations, partition, webhooks,
  ratelimit, metrics, quorum, auth, mcp-auth, openapi, docs,
  langchain suites still green. Two version stragglers caught by the
  drift checks and fixed in the same session: `src/openapi.ts`
  `info.version` still said 0.33.0 (now 0.34.0), and the mcp-auth /
  mcp-smoke version expectations updated to match. The hold-aging
  alerts item is complete; the next top item is policy history +
  rollback.
- [x] 2026-11-19 — v0.35.0 Policy history + rollback (item complete):
  a PUT or preset apply no longer loses the old policy. New
  `src/policy/history.ts` — `PolicyVersion` (versionId, agentId, the
  snapshotted policy, replacedAtMs, replacedBy `put` / `preset` /
  `rollback`, plus `preset` when the version came from a preset apply
  and `sourceVersionId` when it was replaced by a rollback),
  `policyHistoryLimitFromEnv()` (lenient: `RVN_POLICY_HISTORY_LIMIT`,
  default 10, range 1..100, malformed falls back, never a startup
  crash), `newPolicyVersion()`, and `pruneVersions()` (newest N).
  New `history` / `getVersion` / `recordVersion` seam on
  `PolicyStore` (memory + Postgres): the server archives the agent's
  own stored policy before every replacement — the `*` default is
  never archived, and an agent with no stored policy has nothing to
  archive — keeping the last N versions per agent. Migration
  `0006_policy_history` (`policy_history` table, JSONB policy,
  `replaced_by` CHECK, agent index). New
  `GET /v1/policies/:agentId/history` (newest first, `?limit=`
  clamped 1..100, same per-agent binding as the other policy routes)
  and `POST /v1/policies/:agentId/rollback` (body `versionId`;
  unknown id 404s, missing id 400s, nothing changes; the restored
  policy becomes live and the policy it replaces is archived as a new
  version with `sourceVersionId`, so a rollback is itself undoable;
  audited as POLICY_REPLACED naming the source version).
  `/v1/health` reports `policyHistory.limit`. New
  `get_policy_history` / `rollback_policy` MCP tools and LangChain
  client methods + tools (25 tools now), keeping the "adapters cover
  every route" invariant. Verified with new
  `pnpm test:policy-history` (`demo/policy-history-test.ts`, 47
  checks: limit parsing, version/prune units, and a booted-API
  integration — first PUT archives nothing, second PUT and preset
  apply archive newest-first with source + preset, rollback restores
  and is undoable, 404/400 paths leave the live policy alone,
  rollback audited with `rollbackFrom`, the limit env caps history at
  2 with the oldest dropped, and an auth-on leg proving a per-agent
  key reads only its own history), new history-seam checks in
  `pnpm test:store` (both backends), and migration/partition test
  updates for 0006; demo, mcp-smoke, approvals,
  telegram-callback, simulate, reissue, subasset, unique, presets,
  anomaly, store, archive, migrations, partition, webhooks,
  ratelimit, metrics, quorum, auth, mcp-auth, openapi, docs,
  langchain suites still green. Two version stragglers caught by the
  drift checks and fixed in the same session: the partition test's
  hardcoded five-migration expectations and the mcp-auth version
  expectation, both now 0.35.0 / six migrations. The policy history
  + rollback item is complete; the next top item is balance-aware
  simulate.
- [x] 2026-11-20 — v0.36.0 Balance-aware simulate (item complete):
  `simulate` now answers the funding question as well as the policy
  question. New `src/policy/funding.ts` — the Ravencoin consensus
  issuance fees in base units (issue 500 RVN, reissue 100 RVN,
  sub-asset 100 RVN, unique 5 RVN), `fundingRequirementFor()` (a
  transfer needs the wallet to hold qty of the asset; a supply-creating
  op needs the RVN fee), read-only `checkFunding()` against the node,
  and `applyFunding()` which flips a policy-ALLOW the wallet cannot
  fund into a DENY carrying only `INSUFFICIENT_ASSET_BALANCE` /
  `INSUFFICIENT_RVN_BALANCE`. The check runs only on ALLOW: a policy
  DENY or hold is reported as-is with no `funding` object, and a node
  that cannot answer leaves the ALLOW untouched (`funded: null`,
  error carried) instead of failing the simulation. The response
  carries the `funding` object (asset, requiredBaseUnits,
  balanceBaseUnits — null when the wallet holds none of the asset —
  funded, reasonCode) whenever the check ran. New `getAssetBalance` /
  `getRvnBalance` seam on `RvnNode`: the mock sums its ledger balances
  (its transfer can debit exactly that, so check and execution agree)
  and holds a wallet RVN balance seeded from
  `MOCK_RVN_BALANCE_BASE_UNITS` (default 1,000,000 RVN), debited by
  the issuance fee on every real issue / reissue / sub-asset / unique
  call — a failed call charges no fee, and a low-RVN mock refuses an
  issue the same way the simulation predicts. The real client reads
  `listmyassets` (verbose, with a plain-number fallback via
  `getassetdata`) and `getbalance`, converting decimals to base units
  with the new float-free `decimalToBaseUnits()` (which also expands
  scientific notation — `String(1e-8)` — a bug the test caught before
  landing). The variable miner fee is deliberately not checked. No new
  route or tool: the MCP `simulate_intent` and LangChain
  `simulate_intent` descriptions now name the funding verdict, and
  the OpenAPI spec gained both reason codes plus the `funding` object
  on the simulate response. Verified with new `pnpm test:funding`
  (`demo/funding-test.ts`, 53 checks: fee constants, requirement
  mapping, decimal conversion incl. the 1e-8 case, applyFunding flip
  and TTL preservation, checkFunding against the mock incl. a throwing
  node, mock fee debiting, and booted-API integrations — issue /
  transfer / sub-asset / unique funding reports, over-balance and
  never-issued transfers DENY, policy DENY / hold carry no funding
  object, zero side effects, and a second low-RVN API proving an
  issue DENYs at 500 vs 100 RVN while a unique ALLOWs at 5 RVN and a
  reissue ALLOWs at exactly the balance, with a real issue failing
  502 the same way); `demo/simulate-test.ts` updated (the transfer
  ALLOW case now uses a really-issued asset; a never-issued transfer
  DENYs on funding); demo, mcp-smoke, approvals,
  telegram-callback, simulate, reissue, subasset, unique, presets,
  anomaly, store, archive, migrations, partition, webhooks,
  ratelimit, metrics, quorum, auth, mcp-auth, openapi, docs,
  hold-aging, policy-history, langchain suites still green. The
  balance-aware simulate item is complete.
- [x] 2026-11-21 — v0.37.0 Funding gate on real submits (item complete):
  the v0.36.0 funding check ran in simulate only, so a real submit that
  policy-ALLOWed but the wallet could not fund went to the node, failed
  there, and landed as a 502 with an `EXECUTION_FAILED` audit entry. The
  gate now runs the same `checkFunding`/`applyFunding` check on the real
  path, in both places execution can happen. In `submit()`, a policy
  ALLOW is checked before the decision is stored and audited, so a
  doomed submit becomes a DENY carrying only `INSUFFICIENT_ASSET_BALANCE`
  / `INSUFFICIENT_RVN_BALANCE` (403, with the `funding` object in the
  body) — one `DECISION` audit entry with the final verdict, nothing
  executed, no `EXECUTION_FAILED`. A policy DENY or hold is reported
  exactly as evaluated, and a node that cannot answer (`funded: null`)
  leaves the ALLOW untouched, so execution itself stays the fallback
  verdict. In `resolveApproval()`, a hold that became unfundable while
  it waited is caught after re-evaluation and before execution — 403
  with the funding DENY, audited as a `DECISION` with `atApproval:
  true`, webhook `intent.denied`, and the hold ends instead of failing
  at the node. Adapters keep the "cover every route" invariant with no
  new tool: the MCP / LangChain submit and approve descriptions now
  name the gate, and the OpenAPI spec's issue and approve descriptions
  do too (the transfer route already defers to issue's status codes).
  Verified with new `pnpm test:funding-gate` (`demo/funding-gate-test.ts`,
  27 checks: funded issue/transfer/sub-asset/unique still execute, an
  over-balance and a never-issued transfer 403 with the funding object,
  debit nothing, and are audited as decisions with no
  `EXECUTION_FAILED`, a funded hold still approves and executes, and on
  a 100 RVN wallet a held issue is refused at approval time with the
  funding DENY audited `atApproval: true`), plus the updated
  `pnpm test:funding` (the low-RVN real issue now expects the 403 gate
  refusal instead of the old 502); demo, mcp-smoke, approvals,
  telegram-callback, simulate, reissue, subasset, unique, presets,
  anomaly, store, archive, migrations, partition, webhooks, ratelimit,
  metrics, quorum, auth, mcp-auth, openapi, docs, hold-aging,
  policy-history, langchain suites still green. The funding-gate item is
  complete; the next top item is the wallet balances endpoint.
- [x] 2026-11-22 — v0.38.0 Wallet balances endpoint (item complete):
  new `GET /v1/wallet/balances` (read-only): the wallet's RVN balance
  plus every asset balance it holds, so an operator or monitoring agent
  can see what the wallet can fund without simulating an intent for each
  asset. New `listWalletBalances()` seam on `RvnNode` returning
  `{ rvnBaseUnits, assets: [{ name, balanceBaseUnits, units }] }`,
  assets sorted by name, only nonzero balances listed — an asset fully
  transferred out disappears, matching ravend's `listmyassets`. The
  mock sums its ledger balances (the same wallet semantics as
  `getAssetBalance`, so check and execution agree); the real client
  reads `listmyassets` (verbose, with the plain-number fallback through
  `getassetdata` for the units) plus `getbalance`. A node that cannot
  answer is a 502 — there is no decision to keep, only the balances,
  so the funding check's `funded: null` degradation does not apply.
  The read writes nothing (no intents, no audit entries), so polling
  it cannot change what the next submit sees; a GET, so a `read`-scope
  key suffices under auth. New `get_wallet_balances` MCP tool and
  LangChain client method + tool (26 tools now), keeping the "adapters
  cover every route" invariant, and a `WalletBalances` schema in the
  OpenAPI spec (the drift test covers the new route). Verified with new
  `pnpm test:wallet` (`demo/wallet-test.ts`, 19 checks: mock units,
  real-client units against a stubbed fetch incl. the plain-number
  fallback, zero-balance skip, null list, and a throwing node, plus a
  booted-API integration — fresh wallet, fee debiting, sorting, read
  purity, and an auth-on leg proving keyless 401 / read-only 200 /
  write-only 403 / operator 200), a new MCP smoke section (27), and
  `pnpm test:langchain` (26 tools, client + tool balances shape); demo,
  mcp-smoke, approvals, telegram-callback, simulate, reissue, subasset,
  unique, presets, anomaly, store, archive, migrations, partition,
  webhooks, ratelimit, metrics, quorum, auth, mcp-auth, openapi, docs,
  hold-aging, policy-history, funding, funding-gate, langchain suites
  still green. Two harness notes: the mcp-smoke section needed a fresh
  agent (the shared smoke agent's per-kind issue bucket from section 18
  is exhausted for the hour) and the default policy's empty
  allowlist (the wallet test allowlists a provisioned address first,
  the funding test's pattern); four suites crashed in the first
  back-to-back sweep run (approvals, presets, migrations, webhooks) on
  port collisions between runs and all passed on re-run — no product
  code at fault. The wallet balances item is complete; the next top
  item is miner-fee estimation in the funding check.
- [x] 2026-11-23 — v0.39.0 Miner-fee estimation in the funding check
  (item complete): the v0.36.0 check covered the issuance fee but not the
  variable per-transaction miner fee, so a wallet holding exactly the
  issuance fee simulated as funded and then failed at execution. New
  `estimateFeeRateBaseUnitsPerKb()` seam on `RvnNode` — the current fee
  rate in base units per kilobyte, via ravend's `estimatesmartfee`
  (6-block target) on the real client (null on errors, a feerate of -1,
  or a missing feerate) and a fixed 10,000 sat/kB default on the mock
  (override with `MOCK_FEE_RATE_BASE_UNITS_PER_KB`, `null` to make it
  unestimable). New `src/policy/funding.ts` — `ESTIMATED_TX_SIZE_VBYTES`
  (issue/sub-asset 500 vB, reissue/unique 400 vB, transfer 350 vB —
  padded estimates for a 1-input P2PKH asset tx, so the fee is never
  understated) and `estimateMinerFeeBaseUnits()` (ceiling division, so a
  partial kilobyte still pays the per-byte rate). `checkFunding` asks the
  node for the rate and folds the miner fee into the requirement: a
  supply-creating op needs issuance fee + miner fee in RVN, a transfer
  needs the asset qty plus enough RVN for the miner fee as a second leg
  (checked only once the asset leg passes). The response carries a
  `minerFee` leg (estimated fee, rate, size, and — for transfers — the
  RVN balance behind it). When the node cannot estimate a rate the check
  degrades to fee-only (a throwing, malformed, or missing estimate
  method degrades the same way, never a throw or a flipped ALLOW). The
  mock debits the miner fee at execution too (issuance + miner fee on
  supply-creating ops, miner fee on transfers; a failed call charges
  nothing), so check and execution still agree. Adapters keep the
  "cover every route" invariant with no new tool: the MCP / LangChain
  simulate descriptions now name the miner fee, and the OpenAPI spec's
  simulate `funding` schema gained the `minerFee` object. Verified with
  new `pnpm test:miner-fee` (`demo/miner-fee-test.ts`, 61 checks: size
  table and fee math incl. the ceiling, checkFunding units incl. the
  RVN-shortfall transfer DENY and every degradation path, stubbed-fetch
  estimatesmartfee parsing, mock debiting incl. the exact-boundary
  wallet, and three booted-API integrations — the default wallet, a
  100 RVN wallet where a reissue at exactly the issuance fee now DENYs,
  and a 100 RVN + 4,000 sat wallet where it ALLOWs at the boundary);
  the funding, funding-gate, and wallet suites' exact-balance
  expectations were updated for the miner-fee debit. `pnpm demo`,
  `pnpm mcp-smoke`, and every `test:*` suite still green. The
  miner-fee estimation item is complete; the next top item is the
  mainnet guardrail.
- [x] 2026-11-24 — v0.40.0 Mainnet guardrail (item complete): "never
  touch mainnet" no longer rests on the operator pointing the API at
  the right node. New `src/rvn/guardrail.ts` —
  `mainnetAllowedFromEnv()` (only the literal `RVN_ALLOW_MAINNET=true`
  opts in, like `RVN_AUTH_ENABLED`), `isMainnetChain()`, and
  `checkChainGuardrail()` (throws a named `MainnetGuardrailError` on
  chain `main` without the opt-in). The server asks the node for its
  chain (`getblockchaininfo` via the existing `getInfo()` seam) before
  it listens, and a mainnet chain without the opt-in stops the process
  with exit 1 before any route is served; a node that cannot answer
  leaves the chain unverified — logged loudly — and the API still
  boots, since an unreachable node cannot move funds and submits
  against it fail with 502. The mock reports chain `mock` by default
  (overridable with `MOCK_CHAIN`, so the refusal is exercisable without
  a live node), and `/v1/health` reports the chain (`chain` / `blocks` /
  `connections`, already spread from `getInfo()` — now also documented
  in the OpenAPI `Health` schema). `initialize` now reports server
  version 0.40.0 (`src/mcp.ts`, `package.json`,
  `langchain_rvn/pyproject.toml`); README "Going live" section gained
  the guardrail. Verified with new `pnpm test:guardrail`
  (`demo/guardrail-test.ts`, 36 checks: env parsing incl. the
  exact-'true' rule, the check function and its error message, the
  mock's `MOCK_CHAIN` handling, and booted-API integrations — a mainnet
  mock without the opt-in exits 1 with health never answering, the
  same mock with the opt-in boots and reports chain `main`, a testnet
  mock reports `test`, and the default mock reports `mock`); `pnpm
  demo`, `pnpm mcp-smoke`, and every `test:*` suite still green. The
  mainnet guardrail item is complete; the next top item is per-agent
  wallets.
- [x] **Per-agent wallets** — the API has one node wallet shared by
  every agent, so one agent's issue fee or transfer drains the same
  balance every other agent simulates against. Give each agent its own
  wallet address (derived from the node, tracked per agentId), so
  funding checks and execution are per-agent and one agent cannot
  spend another's funds.
  - [x] 2026-11-25 — v0.41.0 per-agent wallet addresses + per-agent RVN
    funding (slice 1, item partial): new `src/rvn/wallets.ts` —
    `getOrCreateWalletAddress()` (stable per agent, labelled
    `rvn-agent-api:<agentId>`, minted from the node on first call and
    recorded in the store; a mint/store failure throws, so nothing is
    ever half-provisioned) and read-only `getWalletAddress()` (never
    provisions — simulate stays side-effect-free). New `wallets` seam
    on the `Store` interface (memory + Postgres, migration
    `0007_agent_wallets`). The node seam gained an optional `address`
    on `getRvnBalance` / `listWalletBalances` and an optional
    `fromAddress` on all five execution methods: the mock tracks RVN
    per address (an operator seed at construction, each agent-labelled
    address seeded with `MOCK_RVN_BALANCE_BASE_UNITS` on mint like a
    faucet, throwaway addresses unseeded; the wallet-wide total is the
    sum) and debits issuance/miner fees from the issuing agent's
    address, so check and execution agree per agent; the real client
    reads per-address RVN via `listunspent` sums and per-address
    assets via `listassetbalancesbyaddress` (implemented against the
    documented RPC shapes, not verified against a live ravend), and
    ignores `fromAddress` at execution — ravend pays fees from the
    wallet pool, so on a real node the funding check is the
    enforcement point. The server resolves the agent's address once
    per submit/approval (degrading to the wallet-wide check on a
    wallet-layer failure, never failing the decision) and passes it to
    `checkFunding` and execution; simulate reads it read-only and
    falls back wallet-wide when the agent has none. New
    `GET /v1/wallet/address/:agentId` (stable, per-agent binding under
    auth) and `?agentId=` on `GET /v1/wallet/balances` (agent RVN
    scoped, assets wallet-wide). New `get_wallet_address` MCP tool
    and LangChain client method + tool (27 tools now); `get_wallet_balances`
    takes an optional agent id on both adapters. Verified with new
    `pnpm test:wallets` (`demo/per-agent-wallet-test.ts`, 38 checks:
    mock per-address units incl. the 100 RVN refusal, wallets-module
    units incl. the failed-provision retry, real-client stubbed-fetch
    units, and booted-API integrations — stable/distinct addresses,
    simulate provisions nothing, per-agent balances with the wallet-wide
    sum, the 600 RVN funding-isolation proof (agent-1 drains, DENYs,
    agent-2 still ALLOWs), and the auth-on binding leg), new wallets
    seam checks in `pnpm test:store` (both backends), migration/
    partition test updates for 0007, an MCP smoke section (28), and
    `pnpm test:langchain` (27 tools, client + tool address shape);
    demo, mcp-smoke, approvals, telegram-callback, simulate, reissue,
    subasset, unique, presets, anomaly, store, archive, migrations,
    partition, webhooks, ratelimit, metrics, quorum, auth, mcp-auth,
    openapi, docs, hold-aging, policy-history, funding, funding-gate,
    miner-fee, wallet, guardrail suites still green. Remainder:
    per-address asset balances (the funding check's asset leg and the
    transfer debit, so an agent cannot transfer another agent's
    assets) and per-agent ravend wallets on a real node.
  - [x] 2026-11-26 — v0.42.0 per-address asset balances (slice 2, item
    partial): the funding check's asset leg and the transfer debit are
    now per-address. `getAssetBalance(assetName, address?)` on the node
    seam scopes the read to one address — the mock reads that address's
    holding of the asset (null when it holds none), the real client
    reads it via `listassetbalancesbyaddress` + `getassetdata` for the
    units — and `checkFunding` passes the submitting agent's wallet
    address, so a transfer is funded only when that address holds the
    qty. The mock's `transferAsset` debits only the `fromAddress`
    holding when one is given (an agent cannot transfer another
    agent's assets; a short holding throws and charges no miner fee),
    while a transfer without one keeps the old debit-from-wherever
    behavior for direct node calls. `listWalletBalances(address)` is
    per-address on the mock too (only the assets that address holds),
    matching the real client, which already read per-address assets
    that way. On a real node the funding check is the enforcement
    point, as with RVN in v0.41.0: ravend's `transfer` still moves
    wallet-owned assets regardless of address. `GET
    /v1/wallet/balances?agentId=` now scopes both figures to the
    agent's address. No new route or tool: the MCP / LangChain
    `get_wallet_balances` / `get_wallet_address` descriptions now name
    the per-address asset list, and the OpenAPI spec's balances and
    address descriptions do too. Verified with new
    `pnpm test:per-address-assets` (`demo/per-address-asset-test.ts`,
    35 checks: mock per-address reads and debiting incl. the
    insufficient-holding throw and the no-fromAddress fallback,
    real-client stubbed-fetch units incl. the null list, and booted-API
    integrations — agent-1 issues to its own address and transfers
    onward while the agent-scoped list shows only what it still holds,
    agent-2's submit and simulate are refused with
    INSUFFICIENT_ASSET_BALANCE and a null balance, and a held transfer
    by agent-2 is refused at approval time with the hold ending and
    nothing moved). The suites whose flows issued to a throwaway
    address and then transferred had to move the issue onto the
    transferring agent's own wallet address (funding, funding-gate,
    miner-fee, simulate, telegram-callback, metrics, hold-aging,
    webhook, quorum §6, mcp-smoke §8/§27, per-agent-wallet mock units,
    wallet-test, the LangChain adapter test); ratelimit-test's helpers
    now issue to each agent's own address and transfer to it, so the
    rate-limit buckets are exercised without tripping the anomaly
    burst flag. `pnpm demo`, `pnpm mcp-smoke`, and every `test:*`
    suite still green. Remainder: per-agent ravend wallets on a real
    node.
  - [x] 2026-11-27 — v0.43.0 per-agent ravend wallets on a real node
    (slice 3, item complete): the funding check is no longer the only
    enforcement point on a real node — each agent's submits now execute
    inside its own ravend wallet. New multi-wallet seam on `RvnNode`:
    `createWallet` / `loadWallet` / `listWallets` / `withWallet` (plus
    a `walletName` on scoped views). The real client routes wallet RPCs
    to the `/wallet/<name>` endpoint (name percent-encoded) and keeps
    node-level RPCs (chain info, fee estimate) and the chain-global
    asset registry (`listassets`, `getassetdata`) on the base URL, as
    well as the management RPCs themselves. The mock simulates it with
    one isolated ledger per wallet — per-wallet RVN and asset holdings,
    each wallet's operator address seeded on creation like the default
    wallet's — while the asset registry stays chain-global, so
    `listAssets` sees an asset from any wallet and the same name cannot
    be issued twice anywhere, exactly as on a real node. New
    `src/rvn/wallets.ts` helpers: `agentWalletName` (sanitized
    `rvn-agent-api-<agentId>`; the name IS the mapping, so no store seam
    was needed) and `getOrCreateAgentWallet` (list -> load an
    existing-but-unloaded wallet, e.g. after a node restart -> create,
    with a create-race re-check) plus read-only `getAgentWallet`
    (simulate never provisions). The server resolves the agent's wallet
    once per submit/approval and runs the funding check and execution
    through it, minting the agent's address inside that wallet; the
    balances and address routes do the same, and simulate uses the
    read-only resolution. The default wallet is now the operator wallet
    only: a wallet-wide read shows its 1,000,000 RVN seed and none of
    any agent's assets. A wallet-layer failure degrades to the base
    node (the old shared-wallet behavior) instead of failing a
    decision. `/v1/health` reports `wallets.perAgent`. No new route or
    tool: the MCP / LangChain wallet descriptions now name the ravend
    wallet. Verified with new `pnpm test:agent-wallets`
    (`demo/per-agent-ravend-wallet-test.ts`, 71 checks: name
    sanitization and provisioning units incl. the load path, the create
    race, and the no-seam throw; mock multi-wallet units incl.
    cross-wallet invisibility, the global registry, and a 600 RVN drain
    that cannot touch the other wallet; stubbed-fetch routing units
    incl. the URL-encoded wallet path and the base-URL exceptions; and
    booted-API integrations — wallet isolation at the API level, the
    funding-gate refusal for a second agent at submit and approval
    time, simulate agreement with zero side effects, and the 600 RVN
    funding-isolation proof). The wallet, per-agent-wallet, and
    per-address-asset suites' wallet-wide expectations were updated for
    the operator-wallet semantics; `pnpm demo`, `pnpm mcp-smoke`, and
    every `test:*` suite still green. The per-agent wallets item is
    complete; the next top item is the first of the five newly appended
    backlog items below.

- [x] **Hold expiry — auto-deny stale holds** — a decision's TTL
  (`decisionTtlSeconds`, 60s on the default policy) already makes
  approving a stale hold fail with 410, but nothing ever closes the
  hold: it sits in the pending list forever, approvers keep seeing an
  intent they can no longer act on, and no audit entry or webhook
  records that it died. Add a sweep that resolves expired holds as
  DENY with reason code `DECISION_EXPIRED` (audited as a DECISION with
  `expired: true`, `intent.denied` webhook), so the pending list only
  ever holds actionable intents. No new route or tool: expiry is a
  server sweep, and the adapters keep the "cover every route"
  invariant unchanged.
  - [x] 2026-11-28 — v0.44.0 hold expiry (slice 1, item partial):
    new `src/approvals/hold-expiry.ts` — `holdExpiryConfigFromEnv()`
    (lenient: `RVN_HOLD_EXPIRY_CHECK_MS`, default 60000, 1000..1h),
    `isHoldExpired()` (REQUIRE_APPROVAL past its own `expiresAtMs`),
    and the `checkHoldExpiry()` sweep worker. The server resolves each
    expired hold as DENY with reason code `DECISION_EXPIRED` (audited
    as a DECISION with `expired: true`, announced with the existing
    `intent.denied` webhook event — the reason code is what
    distinguishes an expiry from an owner deny, so no new event type
    to subscribe to). The sweep runs on an `unref`'d interval plus once
    at boot, before the aging sweep, so a hold that is both expired and
    aging-due expires instead of alerting. `/v1/health` reports
    `holdExpiry`. No new route or tool; the new reason code is in the
    OpenAPI enum (the drift test covers it) so `GET /v1/metrics`
    counts expiries as DENYs with that reason automatically. The sweep
    needed a new store seam — `pending()` on both backends deliberately
    excludes expired holds, so the sweep could never see one — new
    `expiredPending` on the `IntentStore` interface (memory + Postgres,
    the exact complement of `pending()` over held intents), with new
    checks in `pnpm test:store` (both backends). Verified with new
    `pnpm test:hold-expiry` (`demo/hold-expiry-test.ts`, 35 checks:
    config parsing, expiry detection incl. the strictly-past boundary,
    sweep-worker units, and a booted-API integration — a hold on a 2s
    TTL leaves pending as a DENY with DECISION_EXPIRED, audited with
    `expired: true`, one `intent.denied` webhook, approving afterwards
    is a 409, and a second hold on a restored 60s TTL stays pending);
    `pnpm demo`, `pnpm mcp-smoke`, and every `test:*` suite still
    green. Two findings from the test before landing: the first run
    proved the sweep could never see an expired hold through
    `pending()` (that is what the new seam fixes), and the integration
    initially asserted the audit/webhook immediately after the hold
    dropped out of `pending()` — which excludes expired holds up to a
    sweep tick before the sweep resolves them — so the test now polls
    for the resolution itself. The backlog was empty at the start of
    this session (every item complete; the v0.43.0 note pointed at five
    newly appended items that were never actually written), so the five
    items below were appended from real product needs. Remainder: a
    Telegram expiry notice on the hold message, and an expiry count in
    `GET /v1/metrics`.
  - Remainder: a Telegram expiry notice on the hold message (edited
    in place, like the resolve path), and an expiry count in
    `GET /v1/metrics`.
  - [x] 2026-11-29 — v0.45.0 Telegram expiry notice + metrics count
    (slice 2, item complete): the sweep now edits the hold's Telegram
    message in place when it expires, so approvers stop seeing a stale
    Approve/Deny prompt. The sweep has no callback query to learn the
    message from, so the server records where the hold notification
    landed: `TelegramApprovalNotifier.notify` now returns the sent
    message's `{ chatId, messageId }` (parsed leniently from the
    sendMessage response — `result.message_id`; a stub answering
    `result: true` or no body yields null, never a throw), and the
    server persists it on the decision as `Decision.telegramMessage`
    (both stores JSON-serialize decisions, so no migration was needed;
    the write re-reads the decision first, so an approver resolving
    the hold between the notify and the write can never be clobbered
    back to pending). The expiry sweep edits that message with
    `formatHoldExpiredMessage` (same shape as the resolve message,
    "⌛ Hold expired", expired time, "nothing executed", no inline
    keyboard) — a failed edit is logged and never fails the expiry,
    since the hold is already resolved. `GET /v1/metrics` counts
    expiries under `approvals.expired` (one per DECISION entry with
    `expired: true`; they also appear as DENYs with reason code
    DECISION_EXPIRED). No new route or tool: the adapters keep the
    "cover every route" invariant unchanged. Verified by extending
    `pnpm test:hold-expiry` (now 48 checks: the expiry-message format,
    a stub Telegram Bot API — the hold notification sent once, the
    stored decision records the message ref, the sweep edits that
    message in place with the keyboard dropped, metrics counts the
    expiry, an owner deny does not inflate it), new
    `parseTelegramMessageId` / notify-return checks in
    `pnpm test:approvals`, a `telegramMessage` round-trip check in
    `pnpm test:store` (both backends), and expiry-count units plus
    fresh-zero checks in `pnpm test:metrics`; `pnpm demo`,
    `pnpm mcp-smoke`, and every `test:*` suite still green. The
    hold-expiry item is complete; the next top item is the
    Prometheus-format metrics export.
- [x] **Prometheus-format metrics export** — `GET /v1/metrics` is JSON,
  so an operator running Prometheus/Grafana has to scrape it through
  a shim. Add `GET /v1/metrics/prometheus` serving the same counts in
  the Prometheus exposition format (`text/plain`), read-only and
  unauthenticated like `/v1/metrics`, plus a `get_metrics_prometheus`
  MCP tool and LangChain client method + tool.
  - [x] 2026-11-30 — v0.46.0 Prometheus-format metrics export (item
    complete): new `src/ops/prometheus.ts` — pure
    `renderPrometheusMetrics()` turning the same `OpsMetrics` snapshot
    behind `GET /v1/metrics` into exposition text (`text/plain;
    version=0.0.4`). Every series is a gauge under the
    `rvn_agent_api_` prefix (the counts describe the retained audit
    chain, which archiving can shrink, so they are not counters);
    totals are the sums of the per-kind / per-agent / per-endpoint
    series, so nothing is lost. Label values are escaped per the format
    (`\`, `"`, newline); output is deterministic (sorted label values,
    all three decision kinds always emitted even at zero, HELP/TYPE
    lines even for empty families); the oldest-pending-hold age is
    omitted when no hold is pending, and non-finite numbers degrade to
    0 so a strange snapshot can never break a scrape. No timestamps —
    the scrape time is the sample time. New
    `GET /v1/metrics/prometheus` (same auth treatment and read purity
    as `/v1/metrics` — a key with read scope when auth is on; the two
    routes share a `loadOpsMetrics()` helper). New
    `get_metrics_prometheus` MCP tool (via the existing `apiText`
    path) and LangChain client method + tool (28 tools now), keeping
    the "adapters cover every route" invariant; the OpenAPI spec
    gained the route (the drift test covers it). `initialize` now
    reports server version 0.46.0 (`src/mcp.ts`, `package.json`,
    `langchain_rvn/pyproject.toml`); README route table gained the row
    and a new "Prometheus metrics" section. Verified with new
    `pnpm test:prometheus` (`demo/prometheus-test.ts`, 29 checks:
    label-escaping and render units incl. sorted/escaped output and
    the non-finite fallback, a booted-API integration — fresh zeros,
    ALLOW/DENY/hold series, pending cleared on approve, read purity,
    JSON/Prometheus agreement on the decision total, chain valid —
    and an auth-on leg proving keyless 401 / read-only 200 /
    write-only 403 / operator 200), a new MCP smoke section (29), and
    `pnpm test:langchain` (28 tools, client + tool prometheus shape);
    demo, mcp-smoke, approvals, telegram-callback, simulate, reissue,
    subasset, unique, presets, anomaly, store, archive, migrations,
    partition, webhooks, ratelimit, metrics, quorum, auth, mcp-auth,
    openapi, docs, hold-aging, policy-history, funding, funding-gate,
    miner-fee, wallet, guardrail, wallets, per-address-assets,
    agent-wallets, hold-expiry, registry, langchain suites still green.
    The Prometheus-format metrics export item is complete; the next top
    item is restricted-asset freeze/unfreeze.
- [x] **Restricted assets: freeze/unfreeze** — ravend's restricted-asset
  verbs (`freeze` / `unfreeze` an address, qualifier and tag checks)
  are not exposed anywhere in the API, so an agent managing a
  restricted asset cannot freeze a compromised address through the
  policy-gated flow. Expose freeze/unfreeze as policy-gated intents
  (new intent kind, evaluated like a transfer for caps and
  allowlisting), with the same hold/approve/audit/webhook treatment.
  - [x] 2026-12-01 — v0.47.0 freeze (slice 1, item partial): new
    `freeze_asset_address` intent kind, evaluated exactly like a
    transfer (per-op transfer cap, transfer approval threshold,
    transfer quorum threshold, destination allowlist/blocked, per-kind
    `freeze_asset_address` rate-limit bucket) except the asset-name
    pattern is applied to the name after the leading `$` — the default
    pattern rejects `$`, so an operator must opt in with a pattern like
    `^\$?[A-Z0-9._]{3,30}$` before any freeze can ALLOW. A freeze has
    no quantity (qty fixed at 1, like a unique asset) and no issuance
    fee: the funding check requires only the estimated miner fee (350
    vB at the node's fee rate), so a 0-RVN wallet is refused with
    `INSUFFICIENT_RVN_BALANCE` on submit and in simulate. New
    `freezeAddress` on the node seam (mock enforces asset-exists +
    restricted + not-already-frozen and debits the miner fee before any
    state moves, so a failed freeze charges nothing; real client calls
    ravend's `freezeaddress` wallet-scoped, like issue/transfer), new
    `POST /v1/assets/freeze` (`{ name, address }`, `toAddress` accepted
    as an alias, qty must be '1' when given), and the
    `freeze_asset_address` MCP tool plus LangChain client method + tool
    (29 tools now), keeping the "adapters cover every route" invariant.
    `simulate` accepts `op: 'freeze'` (qty normalized to '1'). The mock
    accepts `$`-prefixed names on issue as a stand-in for ravend's
    `issuerestrictedasset` (no restricted-issuance route exists yet)
    and tracks restricted-ness + frozen state chain-globally; the
    real-client `freezeaddress` path is implemented against the
    documented RPC shape and is NOT verified against a live ravend (no
    live node here). Verified with new `pnpm test:freeze`
    (`demo/freeze-test.ts`, 76 checks: mock units incl. the exact 3,500
    sat miner-fee debit and the 0-RVN throw, a stubbed-fetch real-client
    unit, and booted-API integrations — ALLOW + already-frozen 502,
    allowlist/threshold/blocked holds and deny, no-`$` and unknown-asset
    paths, bad bodies, simulate zero-side-effect proofs, the
    per-kind-bucket 429, and a 0-RVN API proving the funding DENY on
    submit and in simulate), a new MCP smoke section (30), and
    `pnpm test:langchain` (29 tools, client + tool freeze shape); demo,
    mcp-smoke, approvals, telegram-callback, simulate, reissue,
    subasset, unique, presets, anomaly, store, archive, migrations,
    partition, webhooks, ratelimit, metrics, prometheus, quorum, auth,
    mcp-auth, openapi, docs, hold-aging, policy-history, funding,
    funding-gate, miner-fee, wallet, guardrail, wallets,
    per-address-assets, agent-wallets, hold-expiry, registry, langchain
    suites still green. Remainder: unfreeze (slice 2) — the mirror verb
    (`unfreezeaddress`), same policy treatment, plus the qualifier/tag
    checks named in the item.
  - [x] 2026-12-02 — v0.48.0 unfreeze (slice 2, item partial): new
    `unfreeze_asset_address` intent kind, evaluated exactly like a
    freeze (and therefore like a transfer — per-op transfer cap,
    transfer approval threshold, transfer quorum threshold,
    destination allowlist/blocked, per-kind `unfreeze_asset_address`
    rate-limit bucket) with the asset-name pattern applied to the name
    after the leading `$`, so the default pattern still denies every
    unfreeze until the operator opts in. An unfreeze has no quantity
    (qty fixed at 1, like a freeze) and pays no issuance fee: the
    funding check requires only the estimated miner fee (350 vB at the
    node's fee rate), so a 0-RVN wallet is refused with
    `INSUFFICIENT_RVN_BALANCE` on submit and in simulate. New
    `unfreezeAddress` on the node seam — the mock enforces asset-exists
    + restricted + currently-frozen and debits the miner fee before any
    state moves (a failed unfreeze charges nothing and leaves the freeze
    in place; frozen state is chain-global), the real client calls
    ravend's `unfreezeaddress` wallet-scoped like freeze — and
    `simulate` accepts `op: 'unfreeze'` (qty normalized to '1'). Hold
    notifications name the op UNFREEZE. Verified with new
    `pnpm test:unfreeze` (`demo/unfreeze-test.ts`, 85 checks), a new MCP
    smoke section (31), and `pnpm test:langchain` (30 tools, client +
    tool unfreeze shape); demo, mcp-smoke, approvals,
    telegram-callback, simulate, reissue, subasset, unique, presets,
    anomaly, store, archive, migrations, partition, webhooks,
    ratelimit, metrics, prometheus, quorum, auth, mcp-auth, openapi,
    docs, hold-aging, policy-history, funding, funding-gate,
    miner-fee, wallet, guardrail, wallets, per-address-assets,
    agent-wallets, hold-expiry, registry, freeze, langchain suites
    still green. Two version stragglers caught by the smoke test and
    fixed in the same session: the mcp-smoke openapi/docs and mcp-auth
    initialize expectations, all now 0.48.0. Remainder: the
    qualifier/tag checks named in the item.
  - [x] 2026-12-03 — v0.49.0 qualifier tag checks (slice 3, item partial):
    new `listTagsForAddress` / `checkTag` / `listAddressesForTag` on the
    node seam — read-only views over the chain-global tag assignments
    (ravend's `listtagsforaddress` / `checktag` / `listaddressesfortag`,
    always on the base URL like the asset registry; a null list reads as
    empty, never an error). The mock tracks tags per address
    chain-globally and seeds them through mock-only `addTag` /
    `removeTag` helpers (the assignment verbs are the next slice, so
    the mock is the only way tags exist in tests); qualifier names are
    uppercased like asset names. New `GET /v1/assets/tags/:address`
    (the tags an address holds, sorted, empty when none), `GET
    /v1/assets/check-tag?address=&qualifier=` (`tagged: true/false`,
    false for unknown addresses/qualifiers), and `GET
    /v1/assets/addresses-for-tag?qualifier=` (the addresses holding a
    tag, sorted, empty when none) — read-only, no intents, no audit
    entries, 400 on missing parameters, 502 when the node cannot
    answer, `read`-scope under auth. New `list_tags_for_address` /
    `check_tag` / `list_addresses_for_tag` MCP tools and LangChain
    client methods + tools (33 tools now), keeping the "adapters cover
    every route" invariant, and the OpenAPI spec gained the three
    routes (the drift test covers them). `initialize` now reports
    server version 0.49.0 (`src/mcp.ts`, `package.json`,
    `langchain_rvn/pyproject.toml`); README route table gained the
    rows and a new "Qualifier tags" section. Verified with new
    `pnpm test:tag-check` (`demo/tag-check-test.ts`, 51 checks: mock
    units incl. case-insensitive matching and per-address isolation,
    stubbed-fetch real-client units proving the three RPC names and
    parameters, and booted-API integrations — empty-state reads,
    qualifier uppercasing, 400s incl. the static-route-wins-over-
    `/v1/assets/:name` proof, read purity, and the auth-on leg), a new
    MCP smoke section (32), and `pnpm test:langchain` (33 tools,
    client + tool tag-check shape); demo, mcp-smoke, approvals,
    telegram-callback, simulate, reissue, subasset, unique, presets,
    anomaly, store, archive, migrations, partition, webhooks,
    ratelimit, metrics, prometheus, quorum, auth, mcp-auth, openapi,
    docs, hold-aging, policy-history, funding, funding-gate,
    miner-fee, wallet, guardrail, wallets, per-address-assets,
    agent-wallets, hold-expiry, registry, freeze, unfreeze, langchain
    suites still green. Remainder: the addtag / removetag assignment
    verbs as policy-gated intents.
  - [x] 2026-12-04 — v0.50.0 qualifier tag assignment (slice 4, item complete):
    new `add_tag` / `remove_tag` intent kinds, evaluated exactly like a
    freeze (and therefore like a transfer — per-op transfer cap,
    transfer approval threshold, transfer quorum threshold, destination
    allowlist/blocked, per-kind rate-limit bucket) except the
    asset-name pattern is applied to the name after the leading `#`:
    the default pattern rejects `#`, so an operator must opt in with a
    pattern like `^#?[A-Z0-9._]{3,30}$` before any assignment can
    ALLOW. A tag assignment has no quantity (qty fixed at 1, like a
    freeze) and pays no issuance fee: the funding check requires only
    the estimated miner fee (350 vB at the node's fee rate), so a 0-RVN
    wallet is refused with `INSUFFICIENT_RVN_BALANCE` on submit and in
    simulate. New `addTag` / `removeTag` on the node seam — the mock
    enforces qualifier shape (exactly one leading `#`, non-empty
    segments), that an addtag target does not already hold the tag, and
    that a removetag target currently holds it, and debits the miner
    fee only once the assignment has succeeded (a failed call charges
    nothing and leaves the tag state untouched; tags are chain-global);
    the real client calls ravend's `addtag` / `removetag`
    wallet-scoped like freeze, since only the wallet that owns the
    qualifier can assign its tags. The mock does not enforce that the
    qualifier asset itself was issued (no `issuequalifierasset` route
    exists yet to create one), so any well-formed `#NAME` counts as an
    existing qualifier there; on a real node ravend enforces qualifier
    ownership itself. New `POST /v1/assets/add-tag` and
    `POST /v1/assets/remove-tag` (`{ qualifier, address }`, `name` /
    `toAddress` accepted as aliases, qty must be '1' when given) and
    the `add_tag` / `remove_tag` MCP tools plus LangChain client
    methods + tools (35 tools now), keeping the "adapters cover every
    route" invariant, and the OpenAPI spec gained the routes plus
    `op: 'addtag'` / `op: 'removetag'` and the new intent kinds (the
    drift test covers them). `simulate` accepts `op: 'addtag'` /
    `op: 'removetag'` (qty normalized to '1'). Hold notifications name
    the op ADDTAG / REMOVETAG. The mock-only tag-seeding helpers are
    renamed `seedTag` / `unseedTag` (the old `addTag` / `removeTag`
    names are now the seam methods). One latent bug fixed in passing:
    the Telegram resolve/expired messages labelled an unfreeze hold
    "TRANSFER" (the notifier already said UNFREEZE); both now name
    UNFREEZE, ADDTAG, and REMOVETAG. Verified with new
    `pnpm test:tag-assign` (`demo/tag-assign-test.ts`, 117 checks —
    mock units incl. the exact 3,500 sat miner-fee debit on both verbs
    and the 0-RVN throw leaving tag state untouched, stubbed-fetch
    real-client units proving `addtag` / `removetag` are called with
    `[QUALIFIER, address]` uppercased, and booted-API integrations —
    ALLOW + already-has-tag / does-not-have-tag 502s, allowlist /
    threshold / blocked holds and deny, no-`#` and `##` paths, bad
    bodies, `name` / `toAddress` aliases, simulate zero-side-effect
    proofs with the tag-check reads proving nothing moved, the
    per-kind-bucket 429, and a 0-RVN API proving the funding DENY on
    submit and in simulate for both verbs), a new MCP smoke section
    (33), and `pnpm test:langchain` (35 tools, client + tool tag
    shapes); demo, mcp-smoke, approvals, telegram-callback, simulate,
    reissue, subasset, unique, presets, anomaly, store, archive,
    migrations, partition, webhooks, ratelimit, metrics, prometheus,
    quorum, auth, mcp-auth, openapi, docs, hold-aging,
    policy-history, funding, funding-gate, miner-fee, wallet,
    guardrail, wallets, per-address-assets, agent-wallets,
    hold-expiry, registry, freeze, unfreeze, tag-check, langchain
    suites still green. The restricted-assets item is complete; the
    next top item is the operator CLI.
- [x] **Operator CLI** — operators still hand-roll curl against the
  API for the everyday jobs: list pending holds, approve/deny one,
  verify the audit chain, read/set a policy. Add a small `pnpm cli`
  (stdlib-only, talks to the REST API over localhost, reuses the
  LangChain client's transport) covering those four jobs, so the
  README's curl examples become one-liners.
  - [x] 2026-12-05 — v0.51.0 CLI hold workflow (slice 1, item partial):
    new `src/cli/client.ts` — stdlib-only transport (global fetch, no
    deps; the key rides a Bearer header and is never logged or echoed)
    — plus `src/cli/commands.ts` (arg parsing, the three commands, and
    the human/JSON formatting, all pure over a `CliTransport` so the
    units run against a fake) and the thin `src/cli.ts` entrypoint
    (`pnpm cli`). `pending [--agent <id>]` lists held intents with
    kind, asset, qty, destination, reason codes, expiry countdown
    (reusing `formatAgeMs`), and quorum progress (`quorum 1/2 of 3`);
    the route has no agent filter, so `--agent` filters locally.
    `approve` / `deny <intent-id> [--approver <name>]` (default
    approver `operator`) resolve the hold through the normal path:
    executed approvals print the txid, quorum partials print
    `1/2 of 3 — waiting for 1 more approver(s)`, repeats print
    already-counted, roster outsiders print the 403 with progress,
    and 404/409/410 surface the server's error text; 401 prints an
    auth hint without ever echoing the key. `--api` / `--key` /
    `--json` are global flags (env defaults `RVN_API_URL` /
    `RVN_API_KEY`, API default `http://127.0.0.1:3001`); exit codes
    0 done / 1 API or transport error / 2 usage error. No new route
    or tool: the CLI is a client of the existing REST surface, and
    the OpenAPI spec is unchanged (the drift test covers it).
    `initialize` now reports server version 0.51.0 (`src/mcp.ts`,
    `package.json`, `langchain_rvn/pyproject.toml`); README gained
    an "Operator CLI" section. Verified with new `pnpm test:cli`
    (`demo/cli-test.ts`, 58 checks: arg-parsing and formatting
    units, every approve/deny status path against a fake transport,
    and a booted-API integration spawning the real binary — pending,
    approve with txid, deny, re-approve 409, unknown 404, a 2-of-3
    quorum hold through 202 partial / already-counted / roster 403 /
    executed, --json, and an auth-on leg proving keyless and wrong-key
    401s with the key never echoed); demo, mcp-smoke, approvals,
    telegram-callback, simulate, reissue, subasset, unique, presets,
    anomaly, store, archive, migrations, partition, webhooks,
    ratelimit, metrics, prometheus, quorum, auth, mcp-auth, openapi,
    docs, hold-aging, policy-history, funding, funding-gate,
    miner-fee, wallet, guardrail, wallets, per-address-assets,
    agent-wallets, hold-expiry, registry, freeze, unfreeze, tag-check,
    tag-assign, langchain suites still green. One harness note: the
    first sweep run failed mcp-smoke only because no API was running
    on :3001 (the smoke test expects one, it does not boot it) — it
    passed 133 checks on re-run against a booted API, no product code
    at fault. Remainder: audit-chain verification and policy read/set
    as CLI commands.
  - [x] 2026-12-06 — v0.52.0 audit verification + policy read/set
    (slice 2, item complete): `audit [--limit <n>]` (default 50,
    1..500) reports the server's verdict on the whole retained chain
    AND the CLI's own recomputation of every hash in the returned
    tail — `verifyChain` over the entries reversed to ascending seq
    and anchored at the oldest returned entry's `prevHash` (GENESIS
    for a full chain, the archive head hash after a retention prune —
    the same anchor the server uses), so a pruned chain still
    verifies; either check failing is exit 1 with the broken seq
    named (`INVALID (server verdict)` vs `INVALID (local recompute)`),
    and `--json` carries both verdicts plus `localBrokenSeq`. `policy
    get <agentId>` prints the live policy (identity first, then
    fields in a stable order, lists comma-joined, objects compact
    JSON); `policy set <agentId> field=value ...` is read-modify-write
    — GET the live policy, apply the overrides, PUT the merged policy
    back with `version: 1` and the target `agentId` forced (a GET of
    an agent with no stored policy returns the `*` default, so the
    force is what makes the PUT land on the right agent). Value
    shapes: integers for the numeric fields, decimal strings passed
    through for the qty fields, JSON arrays or comma-separated lists
    for the destination/roster fields, a JSON object for
    `rateLimitKindLimits`, and an empty value clears an optional
    field (a required field cannot be cleared — usage error). Unknown
    fields, missing `=`, and non-integer numbers are usage errors
    (exit 2) before any request is sent; server-side validation
    (half rate-limit pairs, bad regexes) still surfaces as the
    server's 400. The transport gained `put()` on `CliTransport` /
    `CliClient`; no new route or tool, so the OpenAPI spec is
    unchanged (the drift test covers it). `initialize` now reports
    server version 0.52.0 (`src/mcp.ts`, `package.json`,
    `langchain_rvn/pyproject.toml`); README "Operator CLI" section
    rewritten around the four jobs. Verified by extending
    `pnpm test:cli` (now 102 checks: audit units — a real
    `makeChainedEntry` chain, server-invalid vs locally-broken, the
    empty chain, malformed entries, `--limit` parsing and the
    limit=50 default; policy units — get formatting, the full
    read-modify-write with the PUT body asserted, every value shape,
    unknown fields, bad integers, clearing, and the PUT 400; plus
    booted-API integrations — audit on a live chain and `--limit 2`,
    policy get/set round-tripping a real TTL change with the allowlist
    untouched, a bad field exiting 2, and the auth-on leg extended
    with keyless audit/policy 401s and an operator-key audit); demo,
    mcp-smoke, approvals, telegram-callback, simulate, reissue,
    subasset, unique, presets, anomaly, store, archive, migrations,
    partition, webhooks, ratelimit, metrics, prometheus, quorum, auth,
    mcp-auth, openapi, docs, hold-aging, policy-history, funding,
    funding-gate, miner-fee, wallet, guardrail, wallets,
    per-address-assets, agent-wallets, hold-expiry, registry, freeze,
    unfreeze, tag-check, tag-assign, langchain suites still green.
    One test finding, not product code: the auth-on leg's "fresh" API
    already held 4 audit entries at operator-audit time — the four
    AUTH_FAILED entries from the keyless/wrong-key 401s earlier in
    the leg — so the check now asserts the valid pattern instead of
    0 entries. The operator CLI item is complete; the next top item
    is IPFS metadata verification for issue intents.
- [x] **IPFS metadata verification for issue intents** — `ipfsHash` is
  accepted blind today: an agent can mint an asset pointing at a hash
  that resolves to nothing (or to the wrong content) and only find
  out later. Verify the hash resolves through a configured IPFS
  gateway at simulate/submit time (and optionally fetch-and-hash the
  content against an expected digest), reporting the verdict in the
  `funding`-style object, so a dead hash holds or denies instead of
  minting.
  - [x] 2026-12-07 — v0.53.0 IPFS metadata verification (slice 1, item
    partial): new `src/policy/ipfs.ts` — `ipfsConfigFromEnv()` (lenient:
    `RVN_IPFS_GATEWAY_URL` enables verification, http(s) only, trailing
    slash normalized; `RVN_IPFS_TIMEOUT_MS`, default 5000, clamped
    100..60000; `RVN_IPFS_MAX_BYTES`, default 10 MiB, clamped 1 KiB..100
    MiB; anything malformed falls back, never a startup crash),
    `ipfsHashFor()` (issue / sub-asset / unique read `execParams.ipfsHash`,
    reissue reads `execParams.newIpfsHash`, every other kind carries no
    hash), `checkIpfsMetadata()` (one gateway GET with an injectable
    fetcher; 2xx verifies and SHA-256s the fetched bytes, a 404 fails as
    `IPFS_METADATA_UNRESOLVABLE`, a digest mismatch against the caller's
    `expectedSha256` fails as `IPFS_METADATA_MISMATCH`, and any other
    gateway status, timeout, network error, or over-large body degrades
    to `verified: null` — unknown, never a denial — exactly like the
    funding check's `funded: null`), and `applyIpfsMetadataCheck()`
    (a definitive failure flips an ALLOW into a DENY carrying only the
    metadata reason code). New optional `expectedSha256` on the intent's
    `execParams` (64 hex chars; a malformed value is a 400 on the issue /
    reissue / sub-asset / unique routes and on simulate). The gate sits
    in the same position as the funding gate: it runs in `submit()` after
    funding, only while the decision is still ALLOW and only when a
    gateway is configured and the intent carries a hash, before the
    decision is stored and audited, so the audit trail carries one
    DECISION entry with the final verdict (403 with the `metadata`
    object in the body); `simulate` runs it the same way after funding
    and reports the `metadata` object. `/v1/health` reports
    `ipfs: { enabled, gateway, timeoutMs }`. No new route or tool: the
    MCP `simulate_intent` / issue tools and the LangChain client methods
    + tools (35 tools — count unchanged) accept `ipfsHash` /
    `newIpfsHash` / `expectedSha256` and forward them, and the OpenAPI
    spec gained the two reason codes plus the `metadata` object on the
    simulate response (the drift test covers them). With no gateway
    configured verification never runs and behavior is unchanged — the
    demo loop and every existing suite pass untouched. Verified with new
    `pnpm test:ipfs` (`demo/ipfs-test.ts`, 61 checks: config parsing,
    hash extraction, sha256 validation, stub-fetcher check units incl.
    every degradation path, and booted-API integrations against a local
    stub gateway — simulate verdicts per path, zero side effects, the
    submit gate refusing a dead hash and executing a good one, the
    reissue mirror, and a gateway-less API executing a dead-hash issue
    unchanged). Remainder: re-check at approval time (a hold whose hash
    was unverifiable at submit — gateway down — gets a definitive answer
    before it can execute), mirroring the funding gate's approval-time
    re-check (v0.37.0).
  - [x] 2026-12-08 — v0.54.0 IPFS metadata re-check at approval time
    (slice 2, item complete): the submit-time gate never runs on a hold,
    so a held issue's hash was never verified before this slice — a hold
    raised while the gateway was down, or whose hash died / content
    changed while it waited, could have executed against a dead hash.
    `resolveApproval` now re-checks after the funding gate and before
    execution, in the same position and shape: only when a gateway is
    configured and the intent carries a hash (issue / sub-asset / unique
    via `execParams.ipfsHash`, reissue via `execParams.newIpfsHash`), a
    definitive failure (`verified: false`) ends the hold as a DENY
    carrying only the metadata reason code (`IPFS_METADATA_UNRESOLVABLE`
    / `IPFS_METADATA_MISMATCH`), audited as a DECISION with
    `atApproval: true`, announced with the `intent.denied` webhook, and
    answered 403 with the `metadata` object in the body — no asset
    created, no `EXECUTION_FAILED`. A gateway that still cannot answer
    (`verified: null`) leaves the approval untouched and execution is
    attempted, exactly like the funding gate's `funded: null`. The
    Telegram callback path shares `resolveApproval`, so a tap gets the
    same re-check; quorum holds are re-checked once, when the Nth
    approver triggers execution. No new route or tool: the MCP
    `approve_intent` and LangChain `approve_intent` descriptions now
    name the re-check, and the OpenAPI approve route does too (the drift
    test covers it). Verified by extending `pnpm test:ipfs` (now 79
    checks — 18 new: a held dead-hash issue is refused at approve time
    with the metadata object, the `atApproval: true` audit entry, no
    asset and no `EXECUTION_FAILED`, re-approve 409; a held
    resolving-hash issue approves and executes with the hash stored; a
    held issue whose gateway still 500s at approve time executes; a
    held issue whose content changed while it waited is refused with
    `IPFS_METADATA_MISMATCH` carrying the fetched sha256; a held
    reissue with a dead new hash is refused the same way and leaves the
    asset's hash unchanged); demo, mcp-smoke, approvals,
    telegram-callback, simulate, reissue, subasset, unique, presets,
    anomaly, store, archive, migrations, partition, webhooks,
    ratelimit, metrics, prometheus, quorum, auth, mcp-auth, openapi,
    docs, hold-aging, policy-history, funding, funding-gate,
    miner-fee, wallet, guardrail, wallets, per-address-assets,
    agent-wallets, hold-expiry, registry, freeze, unfreeze,
    tag-check, tag-assign, cli, langchain suites still green. The IPFS
    metadata verification item is complete; the backlog was empty after
    it, so five new items were appended below from real product needs.
    One drive-by fix: the multi-approver quorum parent checkbox was
    still unchecked although both slices are complete — now [x].

- [x] **Restricted-asset issuance** — the mock accepts `$`-prefixed
  names on issue as a stand-in for ravend's `issuerestrictedasset`
  (v0.47.0), but no route exists to actually issue a restricted asset
  with a verifier string, so a restricted asset can only come into
  being outside the policy-gated flow. Add `POST
  /v1/assets/issue-restricted` as a policy-gated intent, evaluated like
  an issue (per-op cap, shared 24h issue budget, approval threshold,
  allowlist, name pattern applied after the leading `$`), with the
  verifier string carried on `execParams` and replayed at approval
  time, and the funding check covering the restricted-issuance fee.
  - [x] 2026-12-09 — v0.55.0 restricted-asset issuance (item complete):
    new `issueRestrictedAsset` on the node seam (mock enforces the `$`
    shape, the verifier-string grammar — a boolean expression over
    `#QUALIFIER` tags, empty means no restriction — and the 100 RVN
    issuance fee plus the estimated miner fee; the real client calls
    ravend's `issuerestrictedasset` with the positional params), `POST
    /v1/assets/issue-restricted` and the `issue_restricted_asset` MCP
    tool, new `issue_restricted` intent kind evaluated exactly like an
    issue (per-op cap, shared 24h issue budget, approval threshold,
    allowlist, name pattern applied after the leading `$`) except the
    verifier string is carried on `execParams` (uppercased, like
    qualifier names) and replayed at approval time — a held issue
    approves with the verifier it was submitted with. `simulate`
    accepts `op: 'restricted'` (verifier carried, never validated
    there — the node validates it at execution, like an unknown
    sub-asset parent). The issued asset is recorded in the restricted
    set with its verifier string on `AssetInfo`, so it can be frozen
    and unfrozen like any restricted asset; the mock's plain-issue `$`
    stand-in stays for the freeze/unfreeze suites and records no
    verifier. Verified with new `pnpm test:restricted-issue` (106
    checks — verifier-grammar units, mock units incl. the exact
    10,000,005,000 sat fee debit and the 0-RVN throw leaving no asset,
    stubbed-fetch real-client units proving the `issuerestrictedasset`
    params, and booted-API integrations — ALLOW + verifier recorded +
    freeze/unfreeze of the issued asset, duplicate/bad-verifier 502s,
    bad bodies, hold → approve replays the verifier, deny, threshold
    hold, blocked dest, issue cap, budget consumption, per-kind 429,
    simulate zero-side-effect proofs with the 10000005000 sat funding
    requirement, and a 0-RVN API proving the funding DENY on submit
    and in simulate), a new MCP smoke section (34), and
    `pnpm test:langchain` (36 tools, client + tool restricted shape);
    demo, mcp-smoke, approvals, telegram-callback, simulate, reissue,
    subasset, unique, presets, anomaly, store, archive, migrations,
    partition, webhooks, ratelimit, metrics, prometheus, quorum, auth,
    mcp-auth, openapi, docs, hold-aging, policy-history, funding,
    funding-gate, miner-fee, wallet, guardrail, wallets,
    per-address-assets, agent-wallets, hold-expiry, registry, freeze,
    unfreeze, tag-check, tag-assign, cli, langchain suites still green.
    One doc correction found while testing: the freeze/unfreeze README
    claimed the default pattern rejects `$`, but `nameMatchesPattern`
    strips the leading `$` before testing (like `#` for tags), so the
    default pattern matches the remainder and never blocked a freeze —
    the claim was never tested. The README now states the accurate
    semantics for restricted issuance and freeze (the same strip-first
    rule); the tag section carries the same loose wording and is left
    for a later slice. The restricted-assets item is complete; the
    next top item is qualifier asset issuance.
- [x] 2026-12-10 — v0.56.0 qualifier asset issuance (item complete):
  `POST /v1/assets/issue-qualifier` mints a `#`-prefixed qualifier asset
  through the policy-gated flow, so a qualifier asset no longer has to
  come into being outside it (the mock's addtag accepted any well-formed
  `#NAME` as an existing qualifier from v0.50.0 only because no route
  existed to create one). New `issueQualifierAsset` on the node seam —
  the mock enforces the `#` shape (exactly one leading `#`,
  slash-separated segments of 3..30 asset-alphabet chars) and the 1000
  RVN qualifier issuance fee plus the estimated miner fee; the real
  client calls ravend's `issuequalifierasset` with the positional params
  (wallet RPC, like issue). New `issue_qualifier` intent kind, evaluated
  exactly like an issue (per-op cap, shared 24h issue budget, approval
  threshold, allowlist, name pattern applied after the leading `#`,
  issue quorum threshold, per-kind rate-limit bucket). Extra params
  (`units`/`reissuable`/`ipfsHash`) are captured on `execParams` and
  replayed at approval time, exactly like issue/reissue. The issued
  qualifier is recorded in the mock's qualifier set (chain-global, like
  restricted-ness on `AssetInfo`), so `GET /v1/assets/:name` and the
  tag-check reads can see it. The v0.50.0 deferral is closed in the same
  slice: the mock's `addTag` / `removeTag` now enforce that the
  qualifier asset was actually issued (an unissued qualifier fails with
  `unknown qualifier`), so tag assignment has something real to assign —
  the tag-assign, MCP smoke, and LangChain suites issue their
  qualifiers first now. `simulate` accepts `op: 'qualifier'`, and the
  funding gate covers the 1000 RVN fee + 5000 sat miner fee
  (100,000,005,000 sat total at the default fee rate). Verified with new
  `pnpm test:qualifier-issue` (108 checks — qualifier-name shape units,
  mock units incl. the exact 100,000,005,000 sat fee debit and the 0-RVN
  throw leaving no qualifier, stubbed-fetch real-client units proving
  the `issuequalifierasset` params, and booted-API integrations — ALLOW +
  qualifier recorded + add-tag of the issued qualifier, add-tag of an
  unissued qualifier 502s, duplicate 502, bad bodies, hold → approve
  replays the params, deny, threshold hold, blocked dest, issue cap,
  budget consumption, per-kind 429, simulate zero-side-effect proofs
  with the 100000005000 sat funding requirement, and a 0-RVN API proving
  the funding DENY on submit and in simulate), a new MCP smoke section
  (8 checks, plus 1 new check in the tag-assign section), `pnpm
  test:tag-assign` extended (now 125 checks), and `pnpm test:langchain`
  (37 tools, client + tool qualifier shape); demo, mcp-smoke,
  approvals, telegram-callback, simulate, reissue, subasset, unique,
  presets, anomaly, store, archive, migrations, partition, webhooks,
  ratelimit, metrics, prometheus, quorum, auth, mcp-auth, openapi, docs,
  hold-aging, policy-history, funding, funding-gate, miner-fee, wallet,
  guardrail, wallets, per-address-assets, agent-wallets, hold-expiry,
  registry, freeze, unfreeze, tag-check, tag-assign, cli, langchain
  suites still green. One doc correction found while testing: the
  qualifier-tags README and the tag-assign test claimed the default
  pattern rejects `#`, but `nameMatchesPattern` strips the leading `#`
  before testing (like `$` for restricted assets), so the default
  pattern matches the remainder and never blocked an assignment — the
  claim was never tested. The README and the test comments now state the
  accurate semantics. The qualifier-assets item is complete; the next
  top item is restricted-transfer tag enforcement.
- [x] 2026-12-11 — v0.57.0 restricted-transfer tag enforcement (item
  complete): the verifier string recorded at restricted issuance
  (v0.55.0) is now enforced on transfer. New
  `src/policy/restricted-tags.ts` — `evaluateVerifierString()` (the
  `&` / `|` / `!` / parens grammar over `#QUALIFIER` refs, `&` binding
  tighter than `|`; empty verifier satisfied, malformed -> null),
  `checkRestrictedTags()` (read-only `getAssetData` +
  `listTagsForAddress`; unknown asset, node error, or malformed
  verifier -> `satisfied: null`, never a denial, like funding's
  `funded: null`), and `applyRestrictedTagCheck()`. The gate sits in
  the same position as funding — after it, only on a policy ALLOW, only
  for `transfer_asset` intents with a `$` name: a destination whose
  tags miss the verifier becomes a 403 DENY
  (`DESTINATION_MISSING_QUALIFIER_TAG`) with a `tagCheck` object
  (verifier, required qualifiers, destination tags) instead of
  executing; `simulate` reports the same verdict with zero side
  effects, and held restricted transfers are re-checked at approval
  time (an untagged hold, or a tag removed while it waited, ends 403
  DENY audited `atApproval: true`). The asset-name pattern is now
  applied after the leading `$` for transfers too, so the default
  pattern does not block a restricted transfer by itself. The real
  client now maps ravend's `verifier_string` onto
  `AssetInfo.verifierString` in `getAssetData` / `listAssets` (it was
  dropped, so the gate would have read no verifier on a live node).
  No new route or tool: MCP `transfer_asset` / `simulate_intent` /
  `approve_intent` and LangChain descriptions name the gate, OpenAPI
  gained the reason code + `RestrictedTagCheck` schema (drift test
  updated). Verified with new `pnpm test:restricted-transfer`
  (`demo/restricted-transfer-test.ts`, 80 checks — evaluator units
  incl. precedence/NOT/parens/malformed, stub-node degradation, the
  real-client mapping, and a booted-API integration: simulate
  DENY/ALLOW with tagCheck and zero side effects, untagged/partial
  403s with audit proof, tagged execution, OR/NOT/empty verifiers,
  plain asset untouched, funding-first on an unknown asset, and both
  approval-time re-checks), a new MCP smoke section (36), and
  `pnpm test:langchain` (37 tools, client + tool restricted-transfer
  shape); demo, mcp-smoke, and every `test:*` suite still green. The
  restricted-transfer item is complete; the next top item is webhook
  dead-letter replay.
- [x] 2026-12-12 — v0.58.0 Webhook dead-letter replay (item complete):
  a delivery that exhausts its retries is persisted as a dead letter
  instead of vanishing. `deliverDetailed` now returns each failure's
  payload, attempt count and last error (a throwing sender is retried
  like an HTTP failure and its message recorded); the server stores it
  via the new `deadLetters` store seam (memory + Postgres, migration
  `0008_webhook_dead_letters`) before auditing
  `WEBHOOK_DELIVERY_FAILED` with the `deadLetterId`. New
  `GET /v1/webhooks/dead-letters` (pending newest first,
  `includeResolved` shows recovered letters),
  `POST /v1/webhooks/dead-letters/:id/replay` (re-sends the stored
  payload unchanged — same atMs, `x-rvn-replay: 1` header, signed with
  the endpoint's current secret when still configured, unsigned when
  it is not; 404 unknown, 409 already resolved, 502 while the
  endpoint still refuses, attempts/lastError accumulate) and
  `POST /v1/webhooks/dead-letters/replay` (batch, oldest first, limit
  50/200, per-letter results). Replays audit as
  WEBHOOK_DELIVERY(_FAILED) with `replay: true`; `/v1/health` reports
  `webhooks.deadLetters`; under auth a per-agent key sees/replays only
  its own agent's letters. New `list_dead_letters` /
  `replay_dead_letter` / `replay_dead_letters` MCP tools and LangChain
  client methods + tools (40 tools now). Verified with new
  `pnpm test:dead-letters` (47 checks — dispatcher/store units plus a
  down-receiver integration: persist, failed replay, recovery, batch
  drain, auth binding), dead-letter checks in `pnpm test:store` (both
  backends), migration/partition updates for 0008, an MCP smoke
  section (37), and `pnpm test:langchain` (40 tools); demo, mcp-smoke,
  and every `test:*` suite still green. The next top item is the
  intent history query.
- [x] 2026-12-13 — v0.59.0 Intent history query (item complete):
  `GET /v1/intents` lists past intents with their stored decisions,
  newest first, so "what did this agent do yesterday" is one read
  instead of an audit-log scrape. Filters combine (AND): `agentId`,
  `kind` (intent kind), `decision` (`ALLOW` / `REQUIRE_APPROVAL` /
  `DENY` — the stored decision's kind, so a hold later approved reads
  ALLOW and a denied hold reads DENY), `since` / `until` (inclusive
  bounds on `requestedAtMs`, each epoch ms or ISO 8601), and `limit`
  (default 50, max 500, larger values clamp). An unknown kind/decision,
  an unparseable since/until, a since after until, or a
  non-positive/non-integer limit is a 400 — a typo'd filter never
  silently widens the result. New `IntentStore.query()` seam
  (`IntentQuery` / `IntentHistoryEntry`) on both backends — memory
  filter/sort and a Postgres LEFT JOIN with bound parameters, identical
  ordering (requestedAtMs desc, intent id desc on ties); an intent
  stored without a decision lists without one and never matches a
  decision filter. Read-only: listing writes nothing and never touches
  the audit chain. Under auth a per-agent key queries only its own
  agent (omitted `agentId` defaults to it; another agent is a 403
  audited as `AUTH_FAILED` agent_mismatch), the operator may query any
  agent or all, and the method scope gate makes it a read-scope route.
  New `list_intents` MCP tool (39 MCP tools) and LangChain client
  method + tool (41 tools), keeping the "adapters cover every route"
  invariant, and the OpenAPI spec gained the route plus an
  `IntentHistoryEntry` schema (the drift test covers it). Verified
  with new `pnpm test:intent-history`
  (`demo/intent-history-test.ts`, 86 checks — store-seam units incl.
  filters/combinations/inclusive bounds/limit default+clamp/
  decision-less rows/empty, a booted-API integration seeding ALLOW /
  DENY / REQUIRE_APPROVAL intents for two agents and querying every
  filter plus epoch-ms and ISO bounds, 17 bad-query 400s, and read
  purity, plus an auth-on leg — default-to-own-agent, foreign-agent
  403 + audit, operator sees all, read-scope allowed, write-only 403,
  keyless 401), intent-query checks in `pnpm test:store` (both
  backends), a new MCP smoke section (38), and `pnpm test:langchain`
  (41 tools, client + tool history shape); demo, mcp-smoke, and every
  `test:*` suite still green. The next top item is operator CLI dead
  letters.
- [x] 2026-12-14 — v0.60.0 Operator CLI dead letters (item complete):
  `dead-letters [--resolved] [--limit n]` lists webhook dead letters
  (pending newest first; `--resolved` also shows recovered letters) with
  event, endpoint, agent/intent, attempts, replay count, pending/resolved
  age and last error, plus the pending total; `replay <id>` re-sends one
  letter (200 delivered, 502 still-refused with attempts and still-pending
  named, 404 unknown, 409 already-resolved, 403 foreign agent under auth)
  and `replay --all [--limit n]` batch-drains pending letters oldest
  first (limit max 200), printing every per-letter outcome and exiting 1
  when any letter failed so scripts can tell a clean drain from a partial
  one; `--json` prints the raw response (batch partial failures still
  exit 1). Usage errors (id plus `--all`, `--limit` on a single replay,
  limit over 200, stray positionals) are exit 2 before any request. No
  new route or tool — the CLI is a client of the v0.58.0 dead-letter
  routes, so the OpenAPI spec is unchanged. Verified by extending
  `pnpm test:cli` (now 139 checks: fake-transport units for every status
  path plus a booted-API leg whose webhook endpoint starts down —
  decided+executed letters listed, single replay fails while down, a stub
  receiver then lets `replay --all` drain both, resolved letters list and
  409 on re-replay — and auth-on keyless 401s / operator-key listing);
  demo, mcp-smoke, and every `test:*` suite still green. The next top
  item is scheduled dead-letter auto-replay.
- [x] 2026-12-15 — v0.61.0 Scheduled dead-letter auto-replay (item
  complete): opt-in sweep in `src/webhooks/auto-replay.ts` — enabled
  only when `RVN_WEBHOOK_AUTO_REPLAY_INTERVAL_MS` is a valid interval
  (1000..3600000; unset/zero/malformed disables, so a typo never
  silently enables background resends). Each sweep replays pending
  letters oldest-first through the same `replayDeadLetter` path as the
  manual routes, audited identically plus `autoReplay: true`. Guards:
  per-letter cooldown (`RVN_WEBHOOK_AUTO_REPLAY_COOLDOWN_MS`, default
  300000, from creation or last replay), max age
  (`RVN_WEBHOOK_AUTO_REPLAY_MAX_AGE_MS`, default 7 days — older letters
  stay pending for manual replay, never dropped), batch limit
  (`RVN_WEBHOOK_AUTO_REPLAY_BATCH_LIMIT`, default 50, max 200;
  ineligible letters never consume it, so a cooling-down queue head
  cannot starve eligible letters), and one probe per down endpoint
  per sweep (after a failure the endpoint's remaining letters wait for
  the next sweep, cooldowns untouched). Sweeps never overlap and run
  once at boot; `/v1/health` reports `webhooks.autoReplay`. No new
  route or tool — the sweep is server-side over the v0.58.0 routes, so
  the OpenAPI spec is unchanged. Verified with new
  `pnpm test:auto-replay` (`demo/auto-replay-test.ts`, 31 checks:
  config opt-in/fallbacks, eligibility boundaries, sweep ordering /
  batch / endpoint-probe / throwing-replay units, plus a booted-API
  leg whose receiver starts down — only the oldest letter is probed
  while down, both resolve by auto-replay alone after recovery,
  stored payloads unchanged, audit marked `autoReplay` — and a
  disabled-by-default health leg); demo, mcp-smoke, and every
  `test:*` suite still green. The next top item is approver activity
  stats.
- [x] 2026-12-16 — v0.62.0 Approver activity stats (item complete):
  new `GET /v1/approvers/stats?windowHours=` (default 24, clamped
  1..168 like the anomaly stats) — per-approver approvals, denies,
  quorum contributions, median time-to-resolve, and last activity over
  the window, busiest first, so an operator can see whether approval
  duty is balanced or one person is the bottleneck. New pure
  `computeApproverStats()` in `src/ops/approver-stats.ts` aggregates
  the retained audit chain at request time (APPROVAL / DENIAL entries;
  a repeat quorum tap and a non-roster rejection write no entry, so
  neither inflates a count; archived slices are not counted and
  `audit.entries` says how much chain the counts cover).
  Time-to-resolve runs from the hold's DECISION (REQUIRE_APPROVAL)
  entry — looked up over the whole retained chain, so a hold raised
  before the window but resolved inside it still contributes its full
  duration — to the resolution; a resolution whose hold entry was
  pruned counts toward totals but contributes no duration sample
  (median null when an approver has none), and malformed approver
  detail counts under `unknown`. Same auth treatment and read purity
  as `/v1/metrics` (operator-wide, not agent-scoped; read-scope key
  when auth is on). New `get_approver_stats` MCP tool (40 MCP tools)
  and LangChain client method + tool (42 tools), keeping the
  "adapters cover every route" invariant, and the OpenAPI spec gained
  the route plus `ApproverStats` / `ApproverActivity` schemas (the
  drift test covers them). Verified with new
  `pnpm test:approver-stats` (`demo/approver-stats-test.ts`, 29
  checks: aggregation/median/window/pruned-hold/malformed/ordering
  units, a booted-API integration — alice/bob approve/deny/quorum
  with a repeat tap counted once, window clamp, read purity — and an
  auth-on leg), a new MCP smoke section (39; 164 checks), and
  `pnpm test:langchain` (42 tools, client + tool stats shape; 112
  PASS); demo and every `test:*` suite still green. The approver
  activity stats item is complete; the next top item is store backup
  export.
- [x] **Store backup export** — Postgres is the durable backend, but
  there is no portable snapshot: add an operator export (policies,
  intents/decisions, audit chain with its verification proof, dead
  letters, key hashes) to a single JSON document and a matching
  restore-into-empty-store path, so moving hosts does not mean
  hand-copying tables.
  - [x] 2026-12-17 — v0.63.0 backup export (slice 1, item partial):
    new `GET /v1/admin/backup/export` (operator key only via the admin
    gate — the document carries API-key hashes, so a restore keeps
    issued keys working; treat it like a secret) returns one sealed
    JSON document from new `src/store/backup.ts`: policies + superseded
    history, intents/decisions, issue-ledger spends (decimal strings),
    the retained audit chain with its verification proof (anchor
    prevHash, head hash, seq range, broken seq), rate-limit buckets,
    key records, wallet addresses, and dead letters (pending and
    resolved), with per-section counts and a SHA-256 checksum over the
    canonical JSON. `verifyBackup()` recomputes checksum, chain, proof,
    and counts without trusting the document (malformed input is
    invalid, never a throw), ready for the restore slice to gate on.
    New uncapped `all()` enumeration seams on policies/history,
    intents, ledger, wallets, and dead letters (both backends; no
    migration). The export is audited as `BACKUP_EXPORTED` after the
    snapshot, so the document never contains its own export entry.
    Archived audit slices are not included (the proof prevHash names
    where the retained chain starts); reads are sequential across
    seams, not one cross-table transaction. No new MCP/LangChain tool:
    like the api-key admin surface, this is operator-only and never
    agent-facing; the OpenAPI spec gained the route + `StoreBackup`
    schema (drift test covers it). Verified with new `pnpm test:backup`
    (`demo/backup-test.ts`, 22 checks: seeded-store units incl. tamper
    detection per field, booted-API export/verify/audit flow, auth-on
    401/403/operator leg), new `all()` checks in `pnpm test:store`,
    `pnpm build` clean, `pnpm demo` green, `pnpm mcp-smoke` all green.
    Remainder: restore-into-empty-store (verify, refuse a non-empty
    target, replay every seam, audit the restore).
  - [x] 2026-12-18 — v0.64.0 backup restore (slice 2, item complete):
    new `POST /v1/admin/backup/restore` (operator key only via the admin
    gate, 64 MiB body limit) replays an export document into this store
    — but only into an empty one. `restoreBackup()` in
    `src/store/backup.ts` verifies the seal first (`verifyBackup`:
    checksum, chain, proof, counts), then shape-validates every record
    (field types, decimal-string ledger quantities, strictly increasing
    audit seqs, duplicate ids/hashes — so even a resealed hand-crafted
    document cannot conflict halfway), then refuses a non-empty target
    with 409 naming the blockers per seam. "Empty" allows the seeded
    default `*` policy and nothing else — a customized default, one
    audit entry (a failed auth attempt counts), or one wallet blocks —
    so restore is the first write on a new host. A refusal writes
    nothing, deliberately not even an audit entry, which would itself
    block the corrected retry. Replay order: policies, history (oldest
    first, per-agent limit keeping every restored version),
    intents/decisions, ledger spends, rate-limit buckets, API keys
    (revoked stay revoked), wallets, dead letters, and finally the
    audit chain verbatim via a new `AuditStore.restore()` seam (memory
    + Postgres: one advisory-locked transaction, partitions created per
    restored month, throws over a non-empty log); the server then
    reloads the in-memory rate limiter from the restored buckets and
    appends `BACKUP_RESTORED` (new audit kind) onto the restored head.
    One restore at a time (in-process guard, concurrent attempt 409s);
    no cross-seam transaction — a mid-replay write failure leaves a
    partial restore the non-empty guard refuses to merge into (wipe and
    retry). No new MCP/LangChain tool: operator-only, like export; the
    OpenAPI spec gained the route (drift test covers it). Verified by
    extending `pnpm test:backup` (now 43 checks: fresh-store blockers,
    restored store re-exports byte-identically, append chains from the
    restored head, second restore 409s, tampered document writes
    nothing and the corrected restore lands, resealed duplicate ids
    caught, customized default blocks; booted-API restore with
    BACKUP_RESTORED chaining and live policy/intent state; auth-on
    401/403/used-store 409, and a restore-first leg where the restored
    per-agent key authenticates), an audit-restore refusal check in
    `pnpm test:store` (both backends), `pnpm build` clean, `pnpm demo`
    green, `pnpm mcp-smoke` all green (164 checks), all 47
    `demo/*-test.ts` suites swept exit 0, `pnpm test:langchain` ALL
    GREEN (112 PASS). The store backup item is complete; the next top
    item is policy change impact preview.
- [x] 2026-12-19 — v0.65.0 Policy change impact preview (item
  complete): PUT no longer replaces a policy blind. New
  `POST /v1/policies/:agentId/preview` takes exactly one of `policy`
  (the full document PUT would store) or `preset` + optional
  `overrides`, plus an optional `limit` (default 100, clamped 1..500),
  and re-evaluates the agent's recent intents under the proposed
  policy, reporting evaluated/compared counts, zero-filled
  `transitions` keyed `STORED->PROPOSED` (ALLOW->DENY,
  REQUIRE_APPROVAL->ALLOW, …), counts by stored/proposed kind, and the
  changed intents newest first with both verdicts and reason codes
  (a proposed quorum hold carries `quorumRequired`). New
  `src/policy/preview.ts` — `previewPolicyImpact()` replays
  chronologically, each intent at its own `requestedAtMs` against a
  fresh in-memory issue ledger (a proposed ALLOW records its spend, as
  execution would; holds/denies record nothing, mirroring the live
  ledger) and the prior intents as the anomaly baseline; a
  decision-less intent is replayed but not compared. Policy engine
  only, stated in the route/README/OpenAPI: rate-limit, funding, IPFS,
  and restricted-tag gates are not replayed (their at-the-time inputs
  are not recorded), and the comparison is against the stored
  decision, which approval/denial/expiry may have rewritten.
  Read-only: nothing stored, no audit entry, live policy untouched.
  Whole-document validation was extracted to
  `src/policy/validate.ts` (`validatePolicyDocument`) and PUT now
  shares it, so preview and PUT can never disagree — and the core qty
  fields must now be non-negative integer decimal strings on PUT too
  (previously a malformed string stored fine and would have crashed
  the evaluator's BigInt on the next submit), destinations must be
  string arrays, and `decisionTtlSeconds` a positive integer. New
  `preview_policy_change` MCP tool (41 MCP tools) and LangChain client
  method + tool (43 tools), keeping the "adapters cover every route"
  invariant, and the OpenAPI spec gained the route plus a
  `PolicyPreview` schema (the drift test covers them). Verified with
  new `pnpm test:policy-preview` (`demo/policy-preview-test.ts`, 42
  checks: budget-replay/hold-spends-nothing/decision-less/quorum
  units, shared-validation units, a booted-API integration —
  tightened cap flips ALLOW and hold to DENY, live policy previews
  zero changes, permissive preset flips hold and DENY to ALLOW,
  limit window/clamp, nine bad bodies 400, the same bad policy 400s
  on PUT, read purity — plus an auth-on leg: keyless 401, read-scope
  403, write-scope own-agent 200 / foreign 403, operator any agent),
  a new MCP smoke section (40; 170 checks, all green against a fresh
  API), and `pnpm test:langchain` (43 tools, client + tool preview
  shape; 116 PASS); `pnpm build` clean, `pnpm demo` green, all 48
  `demo/*-test.ts` suites swept individually, exit 0 each. The
  backlog still holds five items, so none were appended. The next top
  item is webhook test ping + payload versioning.
- [x] 2026-12-20 — v0.66.0 Webhook test ping + payload versioning
  (item complete): `POST /v1/admin/webhooks/test` (operator key only
  via the admin gate, so an agent key cannot make the API POST to
  operator-configured URLs) sends a signed `webhook.test` payload to
  one configured endpoint (body `{ endpoint }`) or all of them (empty
  body), ignoring per-event subscriptions — an executed-only endpoint
  still gets verified — with each endpoint's own secret and retry
  options. The payload carries no intent facts, just `version`,
  `atMs`, and a `testId` matching the audit entries and the response;
  outcomes audit as `WEBHOOK_DELIVERY` / `WEBHOOK_DELIVERY_FAILED`
  with `test: true` (excluded from `/v1/metrics` delivery counts) and
  failures are never dead-lettered. Always 200 with per-endpoint
  results when a ping was attempted; 409 when no endpoint is
  configured, 404 when `endpoint` names none of them, 400 on a
  malformed body. Payload versioning is now explicit:
  `WEBHOOK_PAYLOAD_VERSION` (1) stamps every payload body and rides
  every delivery as an `x-rvn-version` header (replays carry their
  stored payload's version), `/v1/health` reports
  `webhooks.payloadVersion`, and the OpenAPI spec gained the route
  plus a `WebhookTestPayload` schema. No new MCP/LangChain tool:
  like backup and the api-key admin surface, the ping is
  operator-only and never agent-facing. Verified with new
  `pnpm test:webhook-ping` (`demo/webhook-ping-test.ts`, 34 checks:
  version stamps, dispatcher ping units incl. subscription bypass /
  per-endpoint signing / retry-then-failure / unknown-and-none
  endpoints, metrics exclusion, a booted-API integration against a
  stub receiver — ping all/one, signature verification, down
  receiver reported with no dead letter and metrics unmoved, audit
  `test: true` entries, chain valid — plus no-webhook 409 and
  auth-on keyless 401 / per-agent 403 / operator 200); `pnpm build`
  clean, `pnpm demo` green, all 49 `demo/*-test.ts` suites swept
  individually, exit 0 each, `pnpm mcp-smoke` and
  `pnpm test:langchain` still green. The backlog still holds four
  items, so none were appended. The next top item is per-agent
  webhook filtering.
- [x] 2026-12-22 — v0.67.0 Per-agent webhook filtering (item
  complete): `RVN_WEBHOOKS_JSON` entries take an optional `agents`
  filter — exact agentIds, or `*` for all agents; omitted means all
  agents, and the legacy `RVN_WEBHOOK_URL` endpoint stays unfiltered —
  so a receiver for one agent never sees another agent's activity.
  Parsing trims/dedups and skips an entry whose filter names nobody
  (empty/blank/non-array) rather than silently widening it, the same
  stance as `events`. The filter composes with per-event
  subscriptions at dispatch (`deliver`/`deliverDetailed` route on
  `intent.agentId`) and is honored by dead-letter replay: a replay
  routes to the configured entry for its URL whose filter admits the
  payload's agent (duplicate URLs with different filters/secrets each
  serve their own agents, signed with the matching secret), and when
  every entry for the URL excludes that agent the replay is refused
  as `filtered` without sending — single replay 409s with
  `filtered: true` (letter untouched, refusal audited), batch replay
  reports it per letter plus a top-level `filtered` count, and
  auto-replay skips it silently without consuming the batch limit or
  marking the endpoint down. Removing the endpoint from the config
  entirely keeps the unsigned explicit-recovery replay; test pings
  ignore the filter like event subscriptions. `/v1/health` reports
  `webhooks.agentFilteredEndpoints`; the OpenAPI dead-letter replay
  descriptions/schemas document the refusal. No new route or tool.
  README gained the previously undocumented multi-endpoint
  `RVN_WEBHOOKS_JSON` paragraph and `.env.example` a Webhooks section.
  Verified with new `pnpm test:webhook-agent-filter`
  (`demo/webhook-agent-filter-test.ts`, 24 checks: parse/match units,
  dispatch routing incl. event+agent composition, duplicate-URL
  replay signing per agent, filtered refusal sending nothing,
  unconfigured-endpoint replay intact, ping bypass, sweep skip
  accounting; a booted-API integration — alice/bob events reach only
  their endpoints plus `*`/legacy, health counts — and a
  duplicate-URL API proving replay signs with the matching entry's
  secret; the filtered 409 needs a config change across a restart
  with a persistent store, so it is covered at dispatcher/sweep unit
  level); `pnpm build` clean, `pnpm demo` green, `pnpm mcp-smoke`
  green, all 50 `demo/*-test.ts` suites swept individually, exit 0
  each, `pnpm test:langchain` ALL GREEN. The backlog still holds
  three items, so none were appended. The next top item is the
  archive verification CLI.
- [x] 2026-12-24 — v0.68.0 Archive verification CLI (item complete):
  `pnpm cli verify-archive <file>... [--live]` verifies retention
  archives without hand-rolled code. New `src/audit/archive-verify.ts`
  — `verifyArchiveDocument()` parses an untrusted document (shape
  first, never a throw) and names the exact disagreement: header
  firstSeq/lastSeq/prevHash/headHash vs the entries, seq-range vs
  entry-count, non-contiguity, malformed entries, or the internal
  chain's first broken seq; `chainArchives()` requires the set to form
  one unbroken run (sorted by firstSeq, so a lexicographic shell glob
  works; overlaps, gaps, and hash-link mismatches named);
  `assessContinuity()` is three-valued — proven (retained chain starts
  at lastSeq + 1 linking to the head hash, boundary entry in the tail
  links, or nothing retained), broken (gap past the boundary, wrong
  link), indeterminate (archive overlaps the retained chain and the
  boundary is beyond the returned tail — reported UNKNOWN, never as
  proven). `--live` fetches `GET /v1/audit?limit=500`, requires the
  server's chainValid verdict, recomputes the tail locally like the
  `audit` command, and assesses continuity from the oldest retained
  entry — which `GET /v1/audit` now reports as `oldest` (null when
  empty; OpenAPI updated, including the tail order corrected to
  newest-first). Offline mode never touches the API; unreadable /
  non-JSON files fail per-file; `--json` prints the structured verdict;
  exit 0 only when everything asked for verified, 1 on any failure,
  2 on usage errors. No new MCP/LangChain tool: archive files are
  operator cold storage, never agent-facing (the adapters proxy the
  audit route, so `oldest` rides through). Verified with new
  `pnpm test:archive-verify` (`demo/archive-verify-test.ts`, 43
  checks: verifier verdicts per failure mode, set chaining, continuity
  proven/broken/indeterminate, CLI offline/multi-file/--json/usage and
  --live proven/gap/unknown/server-invalid/locally-broken-tail/
  pre-v0.68.0-API/unreachable over a fake transport + injected reader,
  plus a booted-API leg — real archive file verified offline and
  --live, spawned CLI binary, tampered copy fails, `oldest` reported);
  `pnpm build` clean, `pnpm demo` green, `pnpm mcp-smoke` all green
  (fresh API), all 51 `demo/*-test.ts` suites swept individually,
  exit 0 each, `pnpm test:langchain` ALL GREEN (116 PASS). The backlog
  was down to two items, so five new items were appended below from
  real product needs. The next top item is approval escalation.
- [x] 2026-12-26 — v0.69.0 Approval escalation to a fallback approver
  (item complete): hold-aging reminders went to the same approvers who
  already ignored the hold; escalation is the opt-in second threshold.
  New `src/approvals/escalation.ts` — `escalationConfigFromEnv()`
  (`RVN_HOLD_ESCALATE_AFTER_MS`, 1000..7d; unset or malformed disables
  escalation, never a guessed default delay), `isHoldEscalationDue()`,
  and `checkHoldEscalation()` mirroring the aging sweep's failure
  stance (channel failures never block the other channel, the mark,
  or the audit; a failed mark is not counted, so the next sweep
  retries). The server enables it only when a valid delay is set AND
  a channel can carry it — a fallback Telegram chat
  (`TELEGRAM_APPROVAL_FALLBACK_CHAT_ID`, per-agent overrides in
  `TELEGRAM_APPROVAL_FALLBACK_CHAT_IDS_JSON`) and/or a webhook — so
  with no channel nothing is marked and adding one later still
  escalates stale holds. A due hold routes once to the fallback chat
  with the same Approve/Deny buttons (a fallback equal to the agent's
  primary chat sends nothing — that approver already has the
  reminder) plus the new subscribable `intent.hold_escalated` webhook
  event (`{ ageMs, escalateAfterMs, quorum? }`), audited as
  `HOLD_ESCALATED` with `notified` naming whether the fallback chat
  actually got it (webhook-only escalation audits `notified: false`).
  The once is `Decision.holdEscalatedAtMs`, persisted like the aging
  flag; the combined aging+escalation sweep fetches fresh pending
  lists and merges each flag into the currently stored decision, so
  the two flags (and interim quorum approvals) never clobber each
  other, and sweeps no longer overlap. For a quorum hold the fallback
  identity must be on the roster to count, like any approver.
  `/v1/health` reports `holdEscalation`; OpenAPI webhook enums gained
  the event. No new route or tool: escalation is operator routing,
  and the adapters already proxy health/audit/pending. Verified with
  new `pnpm test:hold-escalation` (`demo/hold-escalation-test.ts`, 70
  checks: opt-in config parsing, due/once logic, fallback routing
  incl. same-as-primary, sweep failure stances, plus three booted-API
  legs — fallback+webhook escalates exactly once with both flags
  persisted and the fallback approver approving, webhook-only fires
  with `notified: false`, delay-with-no-channel stays disabled and
  unmarked); `pnpm build` clean, `pnpm demo` green, `pnpm mcp-smoke`
  all green (fresh API), all 52 `demo/*-test.ts` suites swept
  individually, exit 0 each, `pnpm test:langchain` ALL GREEN (116
  PASS). The backlog still holds six items, so none were appended.
  The next top item is the TypeScript client SDK.
- [ ] **TypeScript client SDK** — the LangChain adapter serves Python
  agents, but TypeScript agents hand-roll fetch against the OpenAPI
  contract: add a small typed client (same route coverage, DENY as a
  value not an exception, API-key passthrough) with its own test
  against the mock API.
- [ ] **Idempotency keys for submits** — an agent that retries a submit
  after a network timeout can issue twice: accept an
  `Idempotency-Key` header (or body field) on the submit routes, store
  the first decision/execution result under (agentId, key), and replay
  it verbatim on a retry instead of re-evaluating — with a TTL and a
  conflict error when the same key carries a different payload.
- [ ] **Scheduled audit auto-archive** — retention archiving is manual
  (POST /v1/audit/archive): add an opt-in sweep (env interval, like
  dead-letter auto-replay) that archives + prunes past the retention
  cutoff on its own, audited the same way, so a forgotten cron cannot
  let the chain grow unbounded.
- [ ] **Backup verification CLI** — the store backup document carries a
  checksum and chain proof, but verifying a file from cold storage
  means booting an API and attempting a restore: add
  `pnpm cli verify-backup <file>` that checks the seal offline
  (checksum, counts, audit chain + proof) and names the exact
  disagreement, mirroring verify-archive.
- [ ] **Issue-budget remaining endpoint** — an agent cannot see how
  much of its 24h issue budget is left before it submits and gets
  denied: add `GET /v1/budget/:agentId` (spent, remaining, window
  reset time, per the live policy) with MCP + LangChain coverage.
- [ ] **Rate-limit response headers** — a 429 tells the agent nothing
  about when to retry: add `Retry-After` (and remaining/reset headers
  on submit responses) computed from the token bucket snapshot, so
  well-behaved agents back off instead of hammering.

## Done

- [x] 2026-10-20 — v0.5.0 Telegram approvals (slice 2, item complete): hold
  notifications now carry Approve / Deny inline buttons; taps come back
  through `POST /v1/telegram/webhook` as callback queries and resolve the
  intent through the same path as the HTTP approve/deny routes (answerCallbackQuery
  toast + the hold message edited in place with the outcome). New
  `POST /v1/intents/:id/deny` endpoint (also exposed as the `deny_intent` MCP
  tool) — denied intents are marked `DENIED_BY_OWNER` and audited as `DENIAL`.
  Per-agent chat routing via `TELEGRAM_APPROVAL_CHAT_IDS_JSON` (agentId -> chat
  id), with `TELEGRAM_APPROVAL_CHAT_ID` as the default. Webhook secret check
  via `TELEGRAM_WEBHOOK_SECRET` (`X-Telegram-Bot-Api-Secret-Token` header);
  `TELEGRAM_API_BASE_URL` overridable for tests. `/v1/health` reports
  `telegramWebhookSecretConfigured` and `perAgentChatRoutes`. Verified with
  `demo/telegram-callback-test.ts` (45 checks: parsing, keyboard shape,
  routing, deny/approve button flows, secret enforcement, conflict handling —
  all against a stub Bot API, nothing touches the network). `pnpm demo` and
  `pnpm mcp-smoke` still green (smoke grew a deny-flow section, 33 checks).

- [x] 2026-10-19 — v0.3.0 MCP server (slice 2, item complete): added
  `approve_intent`, `pending_intents`, `get_policy`, `set_policy` tools; MCP
  surface now covers every REST route. Fixed an API bug found while writing the
  smoke test: re-approving an already-approved intent re-executed it — the
  decision is now marked resolved after approval, so a second approve returns
  409. `demo/mcp-smoke.ts` grew 16 checks (30 total, all green).
- [x] 2026-10-19 — v0.2.0 MCP server (slice 1): stdio MCP transport (`pnpm mcp`)
  exposing `issue_asset` / `transfer_asset` / `list_assets` / `get_audit` as
  tools, proxying to the REST API so the policy engine stays the single
  enforcement point. No SDK dependency (hand-rolled JSON-RPC 2.0 stdio).
  Verified with `demo/mcp-smoke.ts` (14 checks green); `pnpm demo` still green.
- [x] 2026-10-18 — Phase 0 spike: policy-gated issue/transfer, mock + real node,
  hash-chained audit, demo loop green.
