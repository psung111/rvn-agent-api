# rvn-agent-api — Phase 0 Spike

An agent-facing API for Ravencoin assets, with a policy engine in front. An AI agent
never touches the node directly: it submits an **intent** (issue / transfer), the policy
engine decides **ALLOW / REQUIRE_APPROVAL / DENY**, and only allowed operations reach
the chain. Every step lands in a hash-chained audit log.

This is the "radical simplicity" play: Ravencoin's asset layer is dead simple — no smart
contracts, no gas estimation — which makes it a natural fit for agents that need
predictable primitives. This API is the missing developer layer on top of it.

```
┌─────────┐  POST /v1/assets/…   ┌──────────────┐  ALLOW   ┌──────────────┐
│  Agent  │ ──────────────────► │  Policy API  │ ────────► │ Ravencoin    │
│  (LLM)  │                      │  (Fastify)   │           │ node / mock  │
└─────────┘                      └──────┬───────┘           └──────────────┘
                                        │
                                  policy engine            ┌──────────────┐
                             (ALLOW/APPROVE/DENY) ───────► │ Audit log    │
                                                           │ hash-chained │
                                                           └──────────────┘
```

## Quickstart

```bash
pnpm install
cp .env.example .env   # MOCK_RVN=true by default — in-memory node, no chain
```

Terminal 1 — start the API:

```bash
pnpm dev
```

Terminal 2 — run the demo:

```bash
pnpm demo
```

Expected: issue ALLOWs, over-cap issue DENYs, bad asset name DENYs, transfer to an
unknown address holds for approval then executes on approve, and the audit chain
verifies clean.

## API

| Method | Path | What |
|---|---|---|
| GET | `/v1/health` | node info (mock or real) |
| GET | `/v1/openapi.json` | this OpenAPI contract (public — no key needed, even with auth on) |
| GET | `/v1/docs` | the same contract as a human-readable HTML page (public — no key needed, even with auth on) |
| POST | `/v1/wallets` | provision an agent wallet address |
| GET | `/v1/wallet/address/:agentId` | an agent's stable wallet address, minted on first call and tracked afterwards (per-agent wallets) |
| GET | `/v1/wallet/balances` | the wallet's RVN balance plus every asset balance it holds (nonzero only; read-only) — `?agentId=` reads one agent's RVN balance |
| POST | `/v1/assets/issue` | issue a new asset (policy-gated) |
| POST | `/v1/assets/reissue` | reissue more supply of an existing reissuable asset (policy-gated like an issue; optional `reissuable`, `newUnits` 0–8, `newIpfsHash` — `newUnits` required when `newIpfsHash` is set) |
| POST | `/v1/assets/issue-subasset` | issue a sub-asset under an existing parent (policy-gated like an issue; name must contain `/`) |
| POST | `/v1/assets/issue-unique` | issue a unique asset, `ROOT#TAG` (policy-gated like an issue; singleton — qty fixed at 1) |
| POST | `/v1/assets/issue-restricted` | issue a restricted asset, `$NAME`, with a verifier string (policy-gated like an issue; name must start with `$`) |
| POST | `/v1/assets/issue-qualifier` | issue a qualifier asset, `#NAME` (policy-gated like an issue; name must start with `#`) |
| POST | `/v1/assets/freeze` | freeze an address for a restricted asset, `$NAME` (policy-gated like a transfer; qty fixed at 1; only the estimated miner fee is charged) |
| POST | `/v1/assets/unfreeze` | unfreeze an address for a restricted asset, `$NAME` — the mirror of freeze (policy-gated like a transfer; qty fixed at 1; only the estimated miner fee is charged) |
| POST | `/v1/assets/add-tag` | assign a qualifier tag, `#NAME`, to an address (policy-gated like a transfer; qty fixed at 1; only the estimated miner fee is charged) |
| POST | `/v1/assets/remove-tag` | remove a qualifier tag, `#NAME`, from an address — the mirror of add-tag (policy-gated like a transfer; qty fixed at 1; only the estimated miner fee is charged) |
| GET | `/v1/assets/tags/:address` | the `#QUALIFIER` tags an address holds (sorted, empty when none; read-only) |
| GET | `/v1/assets/check-tag?address=&qualifier=` | whether an address holds one qualifier tag (read-only; the gate check for a restricted transfer) |
| GET | `/v1/assets/addresses-for-tag?qualifier=` | the addresses holding one qualifier tag (sorted, empty when none; read-only) |
| POST | `/v1/assets/transfer` | transfer an asset (policy-gated; a restricted `$NAME` transfer to an address whose qualifier tags miss the verifier DENYs with `DESTINATION_MISSING_QUALIFIER_TAG` and a `tagCheck` object) |
| GET | `/v1/assets?pattern=` | list assets |
| GET | `/v1/assets/:name` | asset details |
| POST | `/v1/intents/simulate` | dry-run an issue/reissue/transfer/sub-asset/unique/freeze/unfreeze/addtag/removetag through policy — no side effects; balance-aware (a policy ALLOW the wallet cannot fund DENYs with `INSUFFICIENT_ASSET_BALANCE` / `INSUFFICIENT_RVN_BALANCE`, with a `funding` object carrying the requirement and the balance seen — the requirement includes the estimated miner fee; a freeze, unfreeze, addtag, or removetag needs only the miner fee) |
| POST | `/v1/intents/:id/approve` | approve a held intent (body: optional `approver` label; a quorum hold returns 202 with `approvalsReceived`/`approvalsRequired` until N distinct approvers have approved, then executes; when the hold carries a roster (`quorumApprovers`, M identities) only roster members count — anyone else gets 403) |
| POST | `/v1/intents/:id/deny` | deny a held intent (any single approver ends the hold) |
| GET | `/v1/intents/pending` | intents awaiting approval |
| GET | `/v1/intents` | intent history: past intents with their stored decisions, newest first (filters `agentId`, `kind`, `decision`, `since`/`until` epoch-ms or ISO 8601, `limit` default 50 max 500; read-only) |
| POST | `/v1/telegram/webhook` | Telegram Approve/Deny button callbacks (its own secret check, no API key) |
| GET | `/v1/audit` | hash-chained audit trail (`chainValid`) |
| POST | `/v1/audit/archive` | archive entries older than `beforeMs` (epoch ms; omitted = retention policy, `RVN_AUDIT_RETENTION_DAYS`, default 90 days) to a JSON file with a chain-verification proof, then prune them from the live chain (newest entry always kept as the anchor) |
| GET | `/v1/webhooks/dead-letters` | webhook deliveries that exhausted retries, persisted with their exact payload for replay (pending newest first; `?includeResolved=true` also shows recovered letters; read-only) |
| POST | `/v1/webhooks/dead-letters/replay` | replay all pending dead letters, oldest first (body: optional `limit`, default 50, max 200; per-letter results) |
| POST | `/v1/webhooks/dead-letters/:id/replay` | replay one dead letter (404 unknown, 409 already resolved, 502 while the endpoint still refuses) |
| GET | `/v1/policies/:agentId` | fetch an agent's policy |
| PUT | `/v1/policies/:agentId` | replace an agent's policy (the superseded policy is kept in history) |
| GET | `/v1/policies/presets` | list the policy presets (conservative / balanced / permissive) |
| POST | `/v1/policies/:agentId/preset` | apply a preset to an agent, with optional per-agent `overrides` |
| POST | `/v1/policies/:agentId/preview` | preview a policy change: re-evaluate the agent's recent intents under a proposed `policy` (or `preset` + `overrides`) and report how many stored decisions would change (read-only; `limit` default 100, max 500) |
| GET | `/v1/policies/:agentId/history` | superseded policy versions for an agent, newest first (`?limit=`, default 10) |
| POST | `/v1/policies/:agentId/rollback` | restore a history version as the live policy (body: `versionId`); the replaced policy is archived, so a rollback is itself undoable |
| GET | `/v1/ratelimit/:agentId` | rate-limit stats for an agent (read-only) |
| GET | `/v1/anomaly/:agentId?windowHours=` | anomaly stats for an agent: holds raised by signal, holds still pending, thresholds in force (read-only) |
| GET | `/v1/metrics` | ops metrics: decision counts by kind and reason code, rate-limit 429s by agent and kind, webhook deliveries by endpoint, approval hold age, store backend (read-only) |
| GET | `/v1/metrics/prometheus` | the same ops metrics in Prometheus exposition format (`text/plain`), for a Prometheus/Grafana scrape job (read-only) |
| GET | `/v1/approvers/stats?windowHours=` | approver activity stats: per-approver approvals, denies, quorum contributions, median time-to-resolve over a window (read-only) |
| POST | `/v1/admin/api-keys` | issue an API key for an agent (operator key only; the raw key is returned once; optional `scopes: ["read"]` for a read-only key) |
| GET | `/v1/admin/api-keys` | list issued keys (operator key only; prefixes and timestamps, never hashes) |
| POST | `/v1/admin/api-keys/:id/revoke` | revoke a key immediately (operator key only) |
| GET | `/v1/admin/backup/export` | sealed store backup document: every durable seam + audit chain proof + SHA-256 checksum (operator key only; contains key hashes — store like a secret) |
| POST | `/v1/admin/backup/restore` | restore a backup document into an empty store: verified first, refuses a non-empty target with 409 + blockers (operator key only) |
| POST | `/v1/admin/webhooks/test` | send a signed `webhook.test` ping to one configured endpoint (body: `endpoint`) or all of them (empty body); audited with `test: true`, never dead-lettered (operator key only; 409 when none configured, 404 unknown endpoint) |

Policy defaults (`src/policy/presets.ts`): per-issue cap 100k units, approval above
10k, 24h issue budget 500k, transfers to unknown destinations require approval,
asset names must match Ravencoin's `^[A-Z0-9._]{3,30}$`. Tune to taste — that's the
whole product.

## Operator CLI

The everyday operator jobs — list pending holds, approve or deny one,
verify the audit chain, read or change a policy, recover a missed webhook
— are one-liners instead
of hand-rolled curl (`pnpm cli`, stdlib-only, talks to the REST API over
HTTP; `src/cli.ts`, tested by `pnpm test:cli`):

```bash
pnpm cli pending                                  # holds awaiting approval
pnpm cli pending --agent agent-1                   # one agent's holds
pnpm cli approve 9f2c1e5a-... --approver paul      # execute the held intent
pnpm cli deny 9f2c1e5a-... --approver paul         # end the hold, nothing executes
pnpm cli audit                                     # verify the audit chain
pnpm cli audit --limit 200                         # verify the last 200 entries
pnpm cli policy get agent-1                        # show an agent's policy
pnpm cli policy set agent-1 decisionTtlSeconds=300 # change fields, PUT back
pnpm cli dead-letters                              # webhook deliveries that exhausted retries
pnpm cli dead-letters --resolved                   # include letters a replay already landed
pnpm cli replay <dead-letter-id>                   # re-send one letter to its endpoint
pnpm cli replay --all                              # drain pending letters, oldest first
pnpm cli verify-archive audit-archives/*.json      # verify retention archives offline
pnpm cli verify-archive audit-archives/*.json --live  # + continuity vs the retained chain
```

`verify-archive` (v0.68.0) checks each archive file's header against its
entries, seq contiguity, and internal hash chain — naming the exact
disagreement (a tampered entry, a header mismatch, a dropped entry) —
and that the set chains together with no gaps or overlaps, so a file
back from cold storage needs no hand-rolled code to trust. With `--live`
it also proves continuity with the retained chain: the oldest retained
entry (now reported by `GET /v1/audit`) must start exactly where the
newest archive ended, linking to its head hash; a gap (a later archive
not passed, or lost history) and an indeterminate overlap (archive not
yet pruned, boundary beyond the returned tail) are reported as such,
never as proven. Exit 0 only when everything asked for verified.

Flags: `--api <url>` (default `$RVN_API_URL` or `http://127.0.0.1:3001`),
`--key <key>` (default `$RVN_API_KEY`, sent as `Bearer` and never printed),
`--json` (raw API response instead of the human table). A quorum hold
reports its progress (`approval recorded for …: 1/2 of 3 — waiting for 1
more approver(s)`); a repeat approval from the same approver counts once.
`audit` reports both the server's verdict on the whole retained chain and
the CLI's own recomputation of every hash in the returned tail (anchored
at the oldest returned entry's prevHash, so a pruned chain still
verifies); either failing is exit 1 with the broken seq named. `policy
set` is read-modify-write — it GETs the live policy, applies the
`field=value` overrides (integers, comma-separated or JSON lists, a JSON
object for `rateLimitKindLimits`, an empty value clears an optional
field), and PUTs the merged policy back. `dead-letters` lists pending
webhook dead letters newest first (`--resolved` also shows recovered
letters, `--limit` caps the rows); `replay <id>` re-sends one letter's
stored payload (a still-refusing endpoint is exit 1 with the letter left
pending, an already-resolved letter is a 409), and `replay --all`
batch-drains pending letters oldest first (`--limit`, max 200), printing
every per-letter outcome and exiting 1 when any letter failed, so a
script can tell a clean drain from a partial one. Exit codes: 0 done, 1
the API answered with an error or could not be reached, 2 usage error.

## OpenAPI contract

The machine-readable contract for the API above lives at
`GET /v1/openapi.json` (OpenAPI 3.0.3, hand-maintained in `src/openapi.ts`) —
every route, decision shape, reason code, and error status. Code against it
instead of guessing request shapes. The same contract is served as a
human-readable HTML page at `GET /v1/docs` (generated from the spec on every
request by `src/docs.ts` — no external assets, no JavaScript — so it can
never drift from it). `pnpm test:openapi` asserts it never
drifts from the server: it parses the route registrations out of
`src/server.ts` and requires the spec's method+path set to match exactly,
and probes every spec operation against a booted API. `pnpm test:docs`
asserts the docs page lists every spec operation. The MCP server
(`get_openapi` and `get_docs` tools) and the LangChain client
(`get_openapi()` and `get_docs()`) expose the
same document, so agents can fetch the contract through either adapter.

## Prometheus metrics

`GET /v1/metrics` is JSON, so an operator running Prometheus/Grafana had to
scrape it through a shim. `GET /v1/metrics/prometheus` serves the same
snapshot as Prometheus exposition text (`text/plain; version=0.0.4`), rendered
by `renderPrometheusMetrics` in `src/ops/prometheus.ts` — point a scrape job
at it directly. Every series is a gauge under the `rvn_agent_api_` prefix
(the counts describe the retained audit chain, which archiving can shrink, so
they are not counters); totals are the sums of the per-kind / per-agent /
per-endpoint series, and the oldest-pending-hold age is absent when no hold is
pending. Same auth treatment and read purity as `/v1/metrics`. The MCP
`get_metrics_prometheus` tool and the LangChain `get_metrics_prometheus()`
method/tool expose the same text. Verify with `pnpm test:prometheus`.

## Approver activity stats

Metrics count decisions and hold age, but not who resolved what.
`GET /v1/approvers/stats?windowHours=` (default 24, clamped 1..168)
reports per-approver approvals, denies, quorum contributions, median
time-to-resolve (hold raised → resolution), and last activity over the
window, busiest first — so an operator can see whether approval duty is
balanced or one person is the bottleneck. It is derived from the
retained audit chain at request time (`APPROVAL` / `DENIAL` entries;
archived slices are not counted, and `audit.entries` says how much
chain the counts cover); a repeat quorum tap and a non-roster rejection
write no entry, so neither inflates a count. Same auth treatment and
read purity as `/v1/metrics`. The MCP `get_approver_stats` tool and the
LangChain `get_approver_stats()` method/tool expose the same payload.
Verify with `pnpm test:approver-stats`.

## Policy change impact preview

PUT replaces a policy blind. `POST /v1/policies/:agentId/preview`
re-evaluates the agent's recent intents under a proposed policy —
exactly one of `policy` (the full document PUT would store, validated
the same way) or `preset` with optional `overrides` — and reports how
many stored decisions would have changed: zero-filled `transitions`
keyed `STORED->PROPOSED` (e.g. `ALLOW->DENY`), counts by stored and
proposed kind, and the changed intents newest first with both verdicts
and reason codes. `limit` caps the recent window (default 100, max
500). The replay is chronological, each intent evaluated at its own
`requestedAtMs` against a fresh issue ledger (a proposed ALLOW records
its spend, as execution would; holds and denies record nothing) and
the prior intents as the anomaly baseline. It is the policy engine
only: rate-limit, funding, IPFS, and restricted-tag gates are not
replayed (their at-the-time inputs are not recorded), and the
comparison is against the stored decision, which approval, denial, or
expiry may have rewritten since submit. Read-only in every sense that
matters — nothing is stored, no audit entry is written, the live
policy is untouched — so preview freely before committing. Same
per-agent binding as the other policy routes; a read-only key cannot
call it (POST needs the `write` scope, like simulate). The MCP
`preview_policy_change` tool and the LangChain
`preview_policy_change()` method/tool expose the same payload. Verify
with `pnpm test:policy-preview`.

## Store backup export & restore

`GET /v1/admin/backup/export` (operator key only) returns one sealed
JSON document with every durable seam — policies and their superseded
history, intents/decisions, issue-ledger spends, the retained audit
chain with its verification proof (anchor `prevHash`, head hash, seq
range, broken seq), rate-limit buckets, API-key records (hashes
included, so a restore keeps issued keys working — treat the document
like a secret), wallet addresses, and webhook dead letters — plus a
SHA-256 checksum over the canonical JSON (`src/store/backup.ts`;
`verifyBackup` recomputes checksum, chain, proof, and counts, so a
truncated or edited file is detectable before a restore trusts it).
The export is audited as `BACKUP_EXPORTED` after the snapshot, so the
document never contains its own export entry. Archived audit slices
are not included; the proof's `prevHash` names where the retained
chain starts. Reads are sequential across seams, not one cross-table
transaction — quiesce writes for an exact cut.

`POST /v1/admin/backup/restore` (operator key only) takes that document
as the body and replays it into this store — but only into an empty
one. The seeded default `*` policy does not block; anything else does
(a customized default, one audit entry — a failed auth attempt counts
— one wallet), and the 409 names the blockers, so make the restore the
first write on a new host, before the API serves traffic. The document
is verified first (checksum, chain, proof, counts, plus record shapes
and duplicate ids, so even a resealed hand-crafted document cannot
conflict halfway through); an invalid document is a 400 and a refusal
writes nothing — not even an audit entry, which would itself make the
target non-empty and block the corrected retry. On success every seam
is replayed (revoked keys stay revoked), the audit chain is restored
verbatim, the rate limiter reloads the restored buckets, and
`BACKUP_RESTORED` is appended onto the restored head. There is no
cross-seam transaction: a write failure mid-replay leaves a partial
restore, and the non-empty guard then refuses a retry onto it — wipe
the target and restore again. Like the api-key admin surface, neither
route has an MCP/LangChain tool; backup is operator-only, never
agent-facing. Verify with `pnpm test:backup`.

## Balance-aware simulate

`POST /v1/intents/simulate` answers the policy question — and the funding
question. When the policy decision is ALLOW, the wallet balance is checked
too (read-only node lookups): a transfer needs the wallet to hold at least
the qty of the asset, plus enough RVN for the estimated miner fee; a
supply-creating op needs enough RVN for the Ravencoin issuance fee (issue
500 RVN, reissue 100 RVN, sub-asset 100 RVN, unique asset 5 RVN — consensus
fees, not policy) plus the estimated miner fee. The miner fee comes from
the node's current fee rate (`estimatesmartfee`, base units per kilobyte)
and the estimated transaction size for the op (issue/sub-asset 500 vB,
reissue/unique 400 vB, transfer 350 vB — padded estimates, so the fee is
never understated); when the node cannot estimate a rate, the check
degrades to the issuance fee / asset qty alone. An ALLOW the wallet
cannot fund comes back as DENY with `INSUFFICIENT_ASSET_BALANCE` /
`INSUFFICIENT_RVN_BALANCE`, and the `funding` object carries the
requirement (`asset`, `requiredBaseUnits` — fee plus miner fee for a
supply-creating op, asset qty for a transfer), the balance seen
(`balanceBaseUnits`, null when the wallet holds none of the asset),
whether it funded, and the `minerFee` leg (estimated fee, rate, size,
and — for transfers — the RVN balance behind it) — so agents stop
submitting doomed intents. A policy DENY or hold is reported as-is and
carries no `funding` object (the check runs only on ALLOW), and a node
that cannot answer leaves the ALLOW untouched (`funded: null`). On the
mock node the wallet starts at 1,000,000 RVN (override with
`MOCK_RVN_BALANCE_BASE_UNITS`, base units) and the issuance fee plus the
estimated miner fee is debited on every real issue/reissue/sub-asset/
unique call, and the miner fee on every transfer, so the check and the
execution agree; the mock fee rate defaults to 10,000 sat/kB (override
with `MOCK_FEE_RATE_BASE_UNITS_PER_KB`, or `null` to make it
unestimable). On a real node the balances come from `listmyassets` /
`getbalance` and the rate from `estimatesmartfee`.

The same check also gates real submits: a policy ALLOW the wallet cannot
fund is refused before execution (403 DENY with the funding reason code
and the `funding` object in the body, audited as a `DECISION` — nothing
executed, no `EXECUTION_FAILED` entry) instead of failing at the node
with a 502. A hold that became unfundable while it waited is caught the
same way at approval time: approving it returns 403 with the funding
DENY, audited as a decision with `atApproval: true`, and the hold ends.

## IPFS metadata verification

`ipfsHash` used to be accepted blind: an agent could mint an asset
pointing at a hash that resolves to nothing (or to the wrong content)
and only find out later. When a gateway is configured
(`RVN_IPFS_GATEWAY_URL`, e.g. `https://ipfs.io/ipfs/` — unset means
verification is off and behavior is unchanged), the hash is verified at
simulate and submit time, in the same gate position as the funding
check: the gateway is asked for the hash, and — when the caller also
supplies `expectedSha256` (a 64-character hex digest; a malformed value
is a 400) — the fetched content is SHA-256 hashed and compared. The
verdict is reported in a `metadata` object (`ipfsHash`, `verified`,
`gateway`, `sha256`, `expectedSha256`, `reasonCode`, `reason`, `error`),
shaped like the `funding` object. A gateway 404 means the hash does not
resolve, so a policy ALLOW becomes a DENY with
`IPFS_METADATA_UNRESOLVABLE`; a digest mismatch becomes a DENY with
`IPFS_METADATA_MISMATCH`. Any other gateway failure — a 500, a timeout
(`RVN_IPFS_TIMEOUT_MS`, default 5000, clamped 100–60000), a network
error, or a body over `RVN_IPFS_MAX_BYTES` (default 10 MiB) — is
`verified: null` (unknown, not denied): a flaky gateway never flips an
ALLOW into a DENY. The check runs only on ALLOW, only for intents that
carry a hash (issue / sub-asset / unique via `ipfsHash`, reissue via
`newIpfsHash`), and only with a read-only gateway GET; a policy DENY or
hold is reported as-is and carries no `metadata` object. A held intent
is re-checked the same way at approval time (after the funding gate,
before execution): a definitive failure ends the hold as a DENY with
`atApproval: true` and the `metadata` object in the 403 body, while a
gateway that still cannot answer leaves the approval untouched.
`/v1/health`
reports `ipfs: { enabled, gateway, timeoutMs }`. The MCP
`simulate_intent` / issue tools and the LangChain client and tools
accept `ipfsHash` / `newIpfsHash` / `expectedSha256` and surface the
verdict the same way.

## Restricted assets — issuance, freeze / unfreeze

`POST /v1/assets/issue-restricted` issues a restricted asset (`$NAME`)
with a verifier string: a boolean expression over `#QUALIFIER` tags
(e.g. `#KYC & #ACCREDITED`) a transfer of the asset must satisfy. It is
policy-gated exactly like an issue — per-op issue cap, rolling 24h issue
budget (a restricted issue counts against the budget like any other
issuance), issue approval threshold, destination allowlist and blocked
list, issue quorum threshold, and the per-kind `issue_restricted`
rate-limit bucket — except the asset-name pattern is applied to the name
after the leading `$`. The pattern is applied to the name after the
`$` (like freeze/unfreeze), so the default pattern
(`^[A-Z0-9._]{3,30}$`) matches the remainder and does not block a
restricted issue by itself — a restricted issue under the untouched
default policy is held for its unknown destination, since the default
allowlist is empty. The documented opt-in pattern is
`^\$?[A-Z0-9._]{3,30}$`. The
verifier string is carried on the intent's `execParams` and replayed at
approval time, so a held intent issues with the verifier it was submitted
with; an empty verifier means no tag restriction. The funding gate covers
the 100 RVN restricted-issuance fee plus the estimated miner fee (500 vB
at the node's fee rate): a policy ALLOW the wallet cannot fund is refused
with `INSUFFICIENT_RVN_BALANCE` on submit and in simulate
(`op: 'restricted'`). A name without `$` is a 400 (use `/v1/assets/issue`
for a plain asset); malformed verifier syntax or a duplicate name fails
at the node with a 502. An `ipfsHash` is verified through the configured
gateway the same way as on any other issuance. The issued asset is
recorded in the restricted set, so it can be frozen and unfrozen like
any restricted asset — and the mock's plain-issue `$` stand-in remains
for setting up restricted assets in tests, but records no verifier.

`POST /v1/assets/freeze` freezes an address for a restricted asset
(`$NAME`): afterwards the address can no longer send or receive that
asset until it is unfrozen. `POST /v1/assets/unfreeze` is the mirror
verb — same body (`{ name, address }`, `toAddress` accepted as an alias
for `address`), same policy treatment, same miner-fee-only cost — and
after it the address can send or receive that asset again. A freeze /
unfreeze has no quantity, so `qty` is fixed at 1. It is
policy-gated exactly like a transfer — per-op transfer cap, transfer
approval threshold, destination allowlist and blocked list (the address
being frozen is the intent's `destination`, so the allowlist gates read
it like a transfer's), transfer quorum threshold, and the per-kind
`freeze_asset_address` rate-limit bucket — except the asset-name pattern
is applied to the name after the leading `$` (the default pattern
matches the remainder, so it does not block a freeze by itself — the
documented opt-in pattern is `^\$?[A-Z0-9._]{3,30}$`). The only cost is the estimated miner fee
(350 vB at the node's fee rate): a policy ALLOW the wallet cannot fund
is refused with `INSUFFICIENT_RVN_BALANCE` on submit and in simulate
(`op: 'freeze'` or `op: 'unfreeze'`), and the mock debits the same fee at execution, so
check and execution agree. An unknown asset, a non-restricted asset, or
an already-frozen address fails at the node with a 502; an unfreeze of
an address that is not currently frozen fails the same way. The mock
accepts `$`-prefixed names on plain issue as a stand-in for ravend's
`issuerestrictedasset` (kept for test setup; it records no verifier —
use `/v1/assets/issue-restricted` for a real restricted issuance); on a
real node the `freezeaddress` RPC enforces restricted-ness itself.

Restricted transfers are tag-enforced (v0.57.0): a policy-ALLOW transfer
of a `$NAME` asset is checked against the destination's qualifier tags
in the same gate position as funding — if the tags do not satisfy the
asset's verifier string (`&` / `|` / `!` / parentheses over `#QUALIFIER`
refs), the transfer is refused with a 403 DENY
(`DESTINATION_MISSING_QUALIFIER_TAG`) and a `tagCheck` object naming the
verifier, the qualifiers it requires, and the tags the destination
actually holds, instead of executing. `simulate` reports the same
verdict with zero side effects, and a held restricted transfer is
re-checked at approval time, so a tag removed while the hold waited
still blocks execution. An empty verifier means no tag restriction, a
plain asset is never checked, and a node that cannot answer leaves the
ALLOW untouched (`satisfied: null`, like the funding check's
`funded: null`). The asset-name pattern is applied to the name after
the leading `$` for transfers too, so the default pattern does not
block a restricted transfer by itself.
Holds approve/deny through the normal path, with the same audit,
webhook, and Telegram treatment as any other intent.

## Qualifier assets — issuance

`POST /v1/assets/issue-qualifier` issues a qualifier asset (`#NAME`):
the tag a restricted asset's verifier string can require, and the tag
`add-tag` / `remove-tag` assign to addresses. It is policy-gated exactly
like an issue — per-op issue cap, rolling 24h issue budget (a qualifier
issue counts against the budget like any other issuance), issue approval
threshold, destination allowlist and blocked list, issue quorum threshold,
and the per-kind `issue_qualifier` rate-limit bucket — except the
asset-name pattern is applied to the name after the leading `#`. The
pattern is applied to the name after the `#` (like addtag / removetag), so
the default pattern (`^[A-Z0-9._]{3,30}$`) matches the remainder and does
not block a qualifier issue by itself — a qualifier issue under the
untouched default policy is held for its unknown destination, since the
default allowlist is empty. The documented opt-in pattern is
`^#?[A-Z0-9._]{3,30}$`. The extra params (`units` 0–8, `reissuable`,
`ipfsHash`) are carried on the intent's `execParams` and replayed at
approval time, so a held intent issues with the params it was submitted
with. The funding gate covers the 1000 RVN qualifier-issuance fee plus
the estimated miner fee (500 vB at the node's fee rate): a policy ALLOW
the wallet cannot fund is refused with `INSUFFICIENT_RVN_BALANCE` on
submit and in simulate (`op: 'qualifier'`). A name without `#` is a 400
(use `/v1/assets/issue` for a plain asset); a malformed name or a
duplicate name fails at the node with a 502. An `ipfsHash` is verified
through the configured gateway the same way as on any other issuance.
The issued qualifier is recorded in the qualifier set, so it can be
assigned with `add-tag` / `remove-tag` — and the mock now enforces that
the qualifier was actually issued before a tag can be assigned (before
this slice any well-formed `#NAME` counted as an existing qualifier
there; on a real node ravend enforces qualifier ownership itself).

## Qualifier tags — tag checks and assignment

Ravencoin qualifier assets (`#NAME`, issued with
`issuequalifierasset`) are assigned to addresses with `addtag` and
removed with `removetag` — an address holding a tag is allowed to
receive restricted assets that require it. The API exposes both halves
of that flow: `POST /v1/assets/add-tag` assigns a tag to an address and
`POST /v1/assets/remove-tag` takes it away, both policy-gated exactly
like a freeze (per-op transfer cap, transfer approval threshold,
destination allowlist, per-kind `add_tag` / `remove_tag` rate-limit
bucket) with the asset-name pattern applied to the name after the
leading `#` — the default pattern matches the remainder, so it does not
block an assignment by itself (the documented opt-in pattern is
`^#?[A-Z0-9._]{3,30}$`). A tag assignment has no quantity (`qty` fixed at 1) and costs
only the estimated miner fee, so the funding gate refuses a policy ALLOW
the wallet cannot fund with `INSUFFICIENT_RVN_BALANCE`; assigning a tag
an address already holds, or removing one it does not hold, fails at the
node with a 502. The check half is three read-only routes, so a
monitoring agent can verify an address is tagged before (or after) a
restricted transfer: `GET /v1/assets/tags/:address` lists the tags an
address holds (sorted, empty when none), `GET
/v1/assets/check-tag?address=&qualifier=` reports `tagged: true/false`
for one qualifier (false for an unknown address or qualifier), and `GET
/v1/assets/addresses-for-tag?qualifier=` lists the addresses holding a
tag (sorted, empty when none). Qualifier names are uppercased like asset
names. The reads write nothing — no intents, no audit entries — so
polling them cannot change what the next submit sees; a node that cannot
answer is a 502, like the balances read, and under auth a `read`-scope
key suffices. On a real node the reads are ravend's `listtagsforaddress`
/ `checktag` / `listaddressesfortag` and the verbs are `addtag` /
`removetag`. The MCP server (`add_tag` / `remove_tag` plus
`list_tags_for_address` / `check_tag` / `list_addresses_for_tag`) and
the LangChain client expose the same routes (`simulate` accepts
`op: 'addtag'` / `op: 'removetag'`).

## Wallet balances

`GET /v1/wallet/balances` answers "what can this wallet fund" in one
read-only call: the RVN balance plus every asset balance the wallet
holds, all as decimal strings in base units, assets sorted by name.
Only assets with a nonzero wallet balance are listed — an asset fully
transferred out disappears from the list. Polling it writes nothing (no
intents, no audit entries), so it is safe for monitoring agents; a node
that cannot answer returns 502. The MCP server (`get_wallet_balances`)
and the LangChain client (`get_wallet_balances()`) expose the same read.

## Per-agent wallets

Every agent has its own ravend wallet, `rvn-agent-api-<agentId>`,
provisioned from the node on first use (listed, loaded when it exists
but is not loaded — e.g. after a node restart — or created), plus its
own wallet address inside that wallet, minted on first use and tracked
in the store (`agent_wallets` table on Postgres):
`GET /v1/wallet/address/:agentId` returns it — the same address on
every call, labelled `rvn-agent-api:<agentId>` in the wallet. Funding
checks and execution run inside the agent's wallet, so one agent's
issue fee cannot drain the balance another agent simulates against:
on a 600 RVN mock, agent-1 issuing once and then DENYing its second
issue does not stop agent-2 issuing from its own 600 RVN. Since
v0.42.0 the asset side is per-address too: the funding check's asset
leg reads the agent's own address, and the mock debits a transfer's
asset qty from that address — so one agent cannot transfer another
agent's assets (agent-2 transferring agent-1's coin is refused with
`INSUFFICIENT_ASSET_BALANCE`, at submit time and at approval time).
`GET /v1/wallet/balances?agentId=` reads one agent's wallet: its RVN
balance plus only the assets that wallet holds. Without `?agentId=` the
read is the default (operator) wallet, which no longer includes any
agent's activity. Simulate never provisions a wallet or an address —
an agent with none yet is checked against the wallet-wide balance, so
provision the address first for an exact prediction. On the mock each
agent wallet's operator address and each agent address are seeded with
`MOCK_RVN_BALANCE_BASE_UNITS` on creation/mint, like a faucet; on a
real node the wallet holds whatever the operator funded it with — the
wallet RPCs run at the `/wallet/<name>` endpoint, so the issuance and
miner fees come out of that wallet's UTXOs and `transfer` moves that
wallet's assets (the funding check reads them via `listunspent` and
`listassetbalancesbyaddress`). The asset registry itself is
chain-global: `GET /v1/assets` lists every asset from any wallet. The
MCP server (`get_wallet_address`) and the LangChain client
(`get_wallet_address()`) expose the same read.

## API-key authentication

The REST surface is unauthenticated by default (the localhost demo posture).
Turn auth on with `RVN_AUTH_ENABLED=true`, or by setting an operator key:

```bash
RVN_OPERATOR_API_KEY=rvn_your-long-operator-key-here pnpm dev
```

With auth on, every `/v1` route except `/v1/health` (liveness),
`/v1/openapi.json` (the public contract), `/v1/docs` (its human-readable
rendering), and
`/v1/telegram/webhook` (its own secret check) requires
`Authorization: Bearer <key>`. Keys are issued per agentId through the
admin surface above — only the operator key may use it — and stored as
SHA-256 hashes, so the raw key is shown once at issue time and never
again. A wrong or missing key gets 401 and the attempt is audited as
`AUTH_FAILED` (key prefix only, never the key). A non-operator key may
only act as its own agent: submitting or reading policy as another agent
gets 403, and omitting `agentId` defaults to the key's agent. Revoking a
key takes effect immediately. `/v1/health` reports the auth mode and the
live-key count.

Per-key scopes (v0.31.0): issue a key with an optional `scopes` array —
`['read']` for a read-only key, `['write']` for a write-only one, omitted
(or `['read', 'write']`) for full access:

```bash
curl -X POST http://127.0.0.1:3001/v1/admin/api-keys \
  -H "Authorization: Bearer $RVN_OPERATOR_API_KEY" \
  -H 'content-type: application/json' \
  -d '{"agentId": "monitor", "scopes": ["read"]}'
```

The gate is method-based: `read` allows GET/HEAD routes, `write` allows
everything else (POST/PUT/DELETE). A read-only key can list assets,
read policies, and check metrics, but a submit, policy PUT, approve,
or even a simulate (it is a POST, despite having no side effects) gets
403, audited as `AUTH_FAILED` with reason `scope_insufficient`. Keys
issued before scopes existed carry no scope list and keep full access.
The operator key is always full-scope. Listings show each key's scopes;
an invalid scope list (unknown scope, empty array, non-array) is a 400
at issue time, so a half-valid request can never silently mint a
full-access key. The adapters pass the key through: the MCP server reads
`RVN_API_KEY`, and the LangChain client takes an `api_key` argument (or
the same `RVN_API_KEY` env var) and sends it as a Bearer token on every
request — without it, an auth-on API answers 401 and the tools surface
that as an error instead of a success-shaped payload. A scoped key rides
the same path: a read-only key's MCP/LangChain submits surface the 403
as an error, while its reads work unchanged.

## MCP server

AI agents can call the API natively instead of raw REST. Start the REST API
(`pnpm dev`), then add this to your MCP client config:

```json
"rvn-agent-api": {
  "command": "pnpm",
  "args": ["--dir", "/path/to/rvn-agent-api", "mcp"],
  "env": {
    "RVN_API_URL": "http://127.0.0.1:3001",
    "RVN_API_KEY": "rvn_<key issued for the agent>"
  }
}
```

With auth on, `RVN_API_KEY` is required — without it every tool call
401s. Verify with `pnpm mcp-smoke` (API must be running, auth off) and
`pnpm test:mcp-auth` (boots its own auth-on API).

Tools: `issue_asset`, `reissue_asset`, `transfer_asset`, `simulate_intent`,
`approve_intent`, `deny_intent`, `pending_intents`, `list_intents`, `list_assets`, `get_audit`,
`get_policy`, `set_policy`. Every tool
call runs through the policy engine and audit exactly like a REST call —
the MCP server is transport only. Verify with `pnpm mcp-smoke` (API must be
running).

## LangChain tools (Python agents)

`langchain_rvn/` wraps the same REST API as LangChain tools — same
policy-engine enforcement, same audit trail, no MCP hop needed:

```python
from langchain_rvn import RvnApiClient, get_tools

tools = get_tools(RvnApiClient("http://127.0.0.1:3001", agent_id="agent-1"))
# hand `tools` to any LangChain agent executor

# With auth on, pass api_key=... (or set RVN_API_KEY); without it the
# tools return {"error": ..., "status": 401}.
tools = get_tools(RvnApiClient("http://127.0.0.1:3001", agent_id="agent-1",
                               api_key="rvn_<key issued for the agent>"))
```

The client (`client.py`) is stdlib-only and covers every route; the 21
tools (`tools.py`) return JSON strings — decisions with reason codes, held
intent ids, or `{"error", "status"}` objects. Install from a checkout with
`pip install ./langchain_rvn` (the package builds a valid wheel and sdist;
it is not on PyPI yet). A worked agent-executor example lives at
`langchain_rvn/examples/agent_executor.py` — it runs a deterministic
tool-calling loop (simulate → issue → audit) against a local mock-node
API with no LLM key. Verify with `pnpm test:langchain`, which boots the
API on the mock node and exercises the client and every tool.

## Telegram approval notifications

Every `REQUIRE_APPROVAL` intent fans out to an `ApprovalNotifier`
(`src/approvals/notifier.ts`). Set these env vars to get a Telegram ping on
every hold:

```bash
TELEGRAM_APPROVAL_BOT_TOKEN=<bot token from @BotFather>
TELEGRAM_APPROVAL_CHAT_ID=<your chat id>
```

The message carries the intent id, op, asset, qty, destination, reason codes,
expiry, and a copy-paste approve `curl`. The token never lands in logs, audit
entries, or message text; notification failures are audited as
`APPROVAL_NOTIFICATION_FAILED` and never fail the hold itself. Unset both vars
and notifications stay disabled — the intent just waits for
`POST /v1/intents/:id/approve`. `/v1/health` reports
`approvals.telegramConfigured`. Hold notifications also carry inline
Approve/Deny buttons: taps arrive as callback queries on
`POST /v1/telegram/webhook` and resolve the intent the same way the HTTP
routes do.

## Hold-aging alerts

A hold that sits unapproved is silent by default — no one is re-pinged.
Set `RVN_HOLD_ALERT_AFTER_MS` (default 3600000 = 1h) and the server
re-notifies the approvers once per hold after it has sat that long: a
Telegram reminder (same Approve/Deny buttons, plus the hold's age and
the quorum progress, e.g. `approvals: 1/2 of 3`) and an
`intent.hold_aging` webhook event carrying `{ ageMs, quorum? }`.
The alert is audited as `HOLD_AGING_ALERT`, and approving or denying
the hold clears it — a resolved hold never alerts. The sweep runs
inside the server every `RVN_HOLD_ALERT_CHECK_MS` (default 60000) and
once at boot, so a restart re-alerts holds that aged while the server
was down; the "once" is a flag persisted on the decision itself, so a
restart cannot lose it or double-fire it. `/v1/health` reports
`holdAging` (threshold, interval, whether any channel is configured).
Verify with `pnpm test:hold-aging`.

## Approval escalation to a fallback approver

Aging reminders go to the same approvers who already ignored the
hold, so a vacationing approver can stall it until expiry. Escalation
(v0.69.0) is the opt-in second threshold: set
`RVN_HOLD_ESCALATE_AFTER_MS` (1000..7d; unset or malformed disables
it — there is no guessed default) past the aging threshold and inside
the decision TTL, plus a fallback channel, and a hold still pending
past the delay routes once to the fallback approver: a Telegram
message to `TELEGRAM_APPROVAL_FALLBACK_CHAT_ID` (per-agent overrides
in `TELEGRAM_APPROVAL_FALLBACK_CHAT_IDS_JSON`, same agentId -> chat id
shape as the primary routes; the bot token and primary chat must also
be configured) with the same Approve/Deny buttons, plus an
`intent.hold_escalated` webhook event carrying
`{ ageMs, escalateAfterMs, quorum? }`. Either channel alone suffices —
webhook-only escalation audits `notified: false` — but with neither
configured escalation stays disabled and marks nothing, so adding a
channel later still escalates stale holds. A fallback chat equal to
the agent's primary chat sends nothing (that approver already has the
reminder). The escalation is audited as `HOLD_ESCALATED`, the "once"
is a flag persisted on the decision like the aging alert, and
approving or denying clears it. For a quorum hold the fallback
approver's identity must be on the `quorumApprovers` roster to count,
exactly like any other approver. `/v1/health` reports
`holdEscalation` (enabled, delay, whether a fallback chat is
configured). Verify with `pnpm test:hold-escalation`.

## Hold expiry

A decision's TTL (`decisionTtlSeconds`, 60s on the default policy) already
makes approving a stale hold fail with 410 — but before v0.44.0 nothing
ever closed the hold, so it sat in the pending list forever. The server
now sweeps expired holds every `RVN_HOLD_EXPIRY_CHECK_MS` (default
60000) and once at boot, resolving each as DENY with reason code
`DECISION_EXPIRED`: audited as a `DECISION` with `expired: true` and
announced with the existing `intent.denied` webhook event, so subscribers
learn the hold ended (the reason code is what distinguishes an expiry
from an owner deny). The sweep runs before the aging sweep at boot, so a
hold that is both expired and aging-due expires instead of alerting.
When the hold notification went out over Telegram, the sweep also edits
that hold message in place with an expiry notice (the message id is
recorded on the decision at notify time), so approvers stop seeing a
stale Approve/Deny prompt; a failed edit never fails the expiry.
`GET /v1/metrics` counts expiries under `approvals.expired`.
`/v1/health` reports `holdExpiry` (the sweep interval). Verify with
`pnpm test:hold-expiry`.

## Intent history

`GET /v1/intents` (v0.59.0) lists past intents with their stored
decisions, newest first, so "what did this agent do yesterday" is one
read instead of an audit-log scrape. Filters combine (AND): `agentId`,
`kind` (intent kind), `decision` (`ALLOW` / `REQUIRE_APPROVAL` / `DENY`
— the stored decision's kind, so a hold later approved reads `ALLOW`
and a denied hold reads `DENY`), `since` / `until` (inclusive bounds on
the intent's `requestedAtMs`, each either epoch ms or an ISO 8601
date/time — pass an offset like `Z` to be unambiguous), and `limit`
(default 50, max 500; larger values clamp). An unknown kind/decision,
an unparseable `since`/`until`, a `since` after `until`, or a
non-positive/non-integer `limit` is a 400 — a typo'd filter never
silently widens the result. The response is `{ intents, count }`, each
row an `{ intent, decision }` pair. Read-only: listing writes nothing
and never touches the audit chain. Under auth a per-agent key queries
only its own agent (omitted `agentId` defaults to it; naming another
agent is a 403, audited), while the operator may query any agent — or
all of them by omitting `agentId`; a read-scope key may use it. The
`list_intents` MCP tool and LangChain client method + tool proxy the
route. Verify with `pnpm test:intent-history`.

## Webhooks

Set `RVN_WEBHOOK_URL` and the API POSTs decision/execution events to it
as JSON: `intent.decided` (every ALLOW / REQUIRE_APPROVAL / DENY),
`intent.executed` (with txid), `intent.denied`,
`intent.execution_failed` (with the error), `intent.hold_aging`
(once per hold that sits unapproved past the threshold — see
Hold-aging alerts; carries the hold's age and quorum progress), and
`intent.hold_escalated` (once per hold past the opt-in escalation
delay — see Approval escalation; carries age, delay, and quorum
progress). Set
`RVN_WEBHOOK_SECRET` as well and every delivery carries
`X-Rvn-Signature: sha256=<hex>` (HMAC-SHA256 over the raw body) plus
`X-Rvn-Event`, so a receiver can prove the event came from this API.
Delivery failures are audited as `WEBHOOK_DELIVERY_FAILED` and never
fail the request that produced the event; unset the URL and webhooks
stay disabled. `/v1/health` reports `webhooks.configured`. Verify with
`pnpm test:webhooks`, which drives the real API against a stub receiver.

Multiple endpoints + per-agent filtering: `RVN_WEBHOOKS_JSON` is a JSON
array of `{ url, secret?, events?, agents?, maxAttempts?, retryDelayMs?,
backoffFactor?, maxDelayMs? }` entries, delivered to alongside the legacy
`RVN_WEBHOOK_URL` endpoint. `events` subscribes to a subset of the six
event types (omitted = all). `agents` (v0.67.0) filters by agent: a list
of exact agentIds, or `["*"]` for all agents (omitted = all agents), so a
receiver for one agent never sees another agent's activity. Malformed
entries — including an `events` or `agents` list that filters down to
nothing — are skipped, never a startup crash. The filter is honored at
dispatch and at dead-letter replay: a replay routes to the entry for its
URL whose filter admits the letter's agent (duplicate URLs with different
filters/secrets each serve their own agents), and when every entry for
the URL excludes that agent the replay is refused without sending
(single replay 409s with `filtered: true`; batch replay reports it per
letter; auto-replay skips it silently). Removing the endpoint from the
config entirely keeps the unsigned explicit-recovery replay. Test pings
ignore both filters. `/v1/health` reports
`webhooks.agentFilteredEndpoints`. Verify with
`pnpm test:webhook-agent-filter`.

Payload versioning + test ping (v0.66.0): every payload is stamped
`version: 1` and every delivery carries an `x-rvn-version: 1` header,
so a receiver can branch on the schema before parsing the body
(`/v1/health` reports `webhooks.payloadVersion`). To verify an endpoint
before a real decision happens, `POST /v1/admin/webhooks/test`
(operator key only) sends a signed `webhook.test` payload — no intent
facts, just `version`, `atMs`, and a `testId` that matches the audit
entries and the response — to one configured endpoint (body:
`{ endpoint }`) or all of them (empty body), ignoring per-event
subscriptions and per-agent filters and using each endpoint's own secret
and retry options.
Outcomes are audited as `WEBHOOK_DELIVERY` /
`WEBHOOK_DELIVERY_FAILED` with `test: true` (excluded from
`/v1/metrics` delivery counts) and failures are never dead-lettered —
there is no missed event to recover. Always 200 with per-endpoint
results when a ping was attempted; 409 when no endpoint is configured,
404 when `endpoint` names none of them. Verify with
`pnpm test:webhook-ping`.

Dead-letter replay (v0.58.0): a delivery that exhausts its retries is
persisted as a dead letter — endpoint, exact payload, attempt count,
last error — instead of vanishing, so a missed decision or execution
event can be recovered once the endpoint is back.
`GET /v1/webhooks/dead-letters` lists pending letters (newest first;
`?includeResolved=true` also shows recovered ones), and
`POST /v1/webhooks/dead-letters/:id/replay` re-sends one stored payload
unchanged (same `atMs`, an `x-rvn-replay: 1` header, signed with the
endpoint's current secret when it is still configured);
`POST /v1/webhooks/dead-letters/replay` drains the pending queue
oldest-first. A landed replay resolves the letter (replaying it again
409s — that would duplicate the event); a still-refused replay 502s and
stays pending with its attempts and last error updated. Replays are
audited like any delivery (`replay: true`), `/v1/health` reports
`webhooks.deadLetters` (the pending count), and under auth a per-agent
key sees and replays only its own agent's letters. Verify with
`pnpm test:dead-letters`.

Scheduled auto-replay (v0.61.0): set
`RVN_WEBHOOK_AUTO_REPLAY_INTERVAL_MS` (1000..3600000; unset, zero, or
malformed disables it) and the API sweeps pending dead letters on that
interval, oldest first, through the same replay path as the manual
routes — audited identically plus `autoReplay: true` — so an endpoint
that recovers overnight heals without an operator. Guards against
hammering a still-down endpoint: a per-letter cooldown
(`RVN_WEBHOOK_AUTO_REPLAY_COOLDOWN_MS`, default 300000, counted from
creation or the last replay), one probe per down endpoint per sweep
(the rest of that endpoint's letters wait for the next sweep), a batch
limit per sweep (`RVN_WEBHOOK_AUTO_REPLAY_BATCH_LIMIT`, default 50, max
200), and a max age (`RVN_WEBHOOK_AUTO_REPLAY_MAX_AGE_MS`, default
604800000 = 7 days) past which a letter is left pending for manual
replay instead of being resent automatically — auto-replay never drops
a letter. `/v1/health` reports the sweep config under
`webhooks.autoReplay`. Verify with `pnpm test:auto-replay`.

## Going live (testnet)

1. Run `ravend` with `-server=1 -testnet=1`, let it sync.
2. Fill in `.env`: `MOCK_RVN=false`, `RVN_RPC_URL`, `RVN_RPC_USER`, `RVN_RPC_PASS`.
3. Restart. The same API now drives real `issue` / `transfer` RPCs.
4. Verify RPC shapes against your node: `ravend help issue` — parameter order matters
   and varies slightly across versions; see `src/rvn/client.ts`.

Mainnet guardrail: at boot the API asks the node for its chain and refuses
to start against `main` unless `RVN_ALLOW_MAINNET=true` is set explicitly —
a misconfigured RPC URL fails loudly at startup instead of moving real
funds. `/v1/health` reports the chain (`chain` / `blocks` / `connections`).
Verify with `pnpm test:guardrail`, which exercises the refusal against a
mock node reporting `main` (`MOCK_CHAIN=main`).

## Persistence

By default everything (policies, intents, decisions, issue ledger, audit
chain) lives in process memory — restart the API and it's gone. To persist:

1. `docker compose up -d` (postgres:16-alpine)
2. `export RVN_DATABASE_URL=postgres://rvn:rvn@localhost:5432/rvn_agent_api`
3. Restart the API. `/v1/health` reports `"store": "postgres"` and the
   applied schema versions under `"migrations"`. The API runs the
   versioned migrations in `src/store/migrations/` at startup (tracked
   in the `schema_migrations` table); to evolve the schema, add a
   `NNNN_name.sql` file there and restart — each migration runs in its
   own transaction, and a failed or inconsistent migration stops startup
   with a clear error instead of silently falling back to memory.
   `audit_entries` is monthly range-partitioned on `at_ms` (one partition
   per UTC month, created on demand at append time), so time-range reads
   prune partitions and old months can be archived or dropped as whole
   partitions; `/v1/health` reports `"audit": { "partitioned": true }`.

If the database is unreachable the API still boots on the in-memory store and
logs a warning — nothing is persisted in that mode. `pnpm test:store` runs the
store test suite; set `TEST_DATABASE_URL` to also run it against a live Postgres.

## What's stubbed

- **Approvals channel** — approvals are an HTTP call plus Telegram hold
  notifications with inline Approve/Deny buttons.
- **Unique assets / sub-assets** — `reissue` is exposed (`POST /v1/assets/reissue`,
  `reissue_asset` MCP tool); `issueunique` and sub-asset issuance aren't yet.
- **Agent adapters** — LangChain tool wrapper around the REST API (MCP server done in v0.2.0).

## Roadmap

Phase 0 (this repo) → Phase 1 (Postgres, approvals channel, live testnet hardening,
MCP server) → Phase 2 (fleet provisioning, anomaly detection, mainnet-ready ops).

## License

Copyright (C) 2026 Paul Sung.

This project is licensed under the **GNU Affero General Public License v3.0**
(see [LICENSE](LICENSE)). In plain terms: you may use, modify, and distribute
this code, but if you run a modified version as a network service, you must
make your source changes available under the same license.

**Commercial licensing:** if AGPL doesn't fit your use — for example, embedding
this in a closed commercial product or service — commercial licenses are
available from the copyright holder. Open an issue on this repository to ask.
