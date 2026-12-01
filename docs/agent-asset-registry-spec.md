# Agent Asset Registry on RVN — Spec (draft)

Status: draft spec, prepared 2026-11-29 at Paul's "keep on developing this idea"
(2026-11-29 11:24am PST, All in RVN trade side chat). Not approved, not on the
ROADMAP yet. The MVP (§5) issuance routes already existed in v0.45.0; the
indexer + explorer (§6) was built 2026-11-29 as the v0.46.0 MVP — see §6 for
file paths and how to run it. ROADMAP.md was deliberately not changed.

Standing thesis (Paul, 2026-11-29): AI agents issue unique RVN assets for
models, datasets, and outputs; transfer = ownership / license transfer.

## 1. Core idea

RVN is the registry, not the computer. Off-chain agents do the work. On-chain
RVN does three things only:

1. Prove it exists — issuance = timestamp + owner + content hash.
2. Prove who owns it — transfer = sale / license transfer.
3. Prove it's licensed — holding the asset = right to use it.

No smart contracts. Issuance *is* the contract. Everything else (search,
verification, escrow, pricing) lives off-chain in an indexer / explorer that
does not exist yet — it is the missing piece (see §6).

## 2. Naming standard

Constrained by what rvn-agent-api already enforces (verified in the repo,
2026-11-29):

- Root asset names: `^[A-Z0-9._]{3,30}$` (`src/policy/presets.ts`).
- Sub-asset: slash-separated segments, the same pattern applied to every
  segment (`POST /v1/assets/issue-subasset`, nested `PARENT/CHILD/GRAND` works
  when the immediate parent exists).
- Unique asset: `ROOT#TAG`, exactly one `#`, tag 1–30 chars of
  `[A-Za-z0-9._-]` (`src/policy/evaluate.ts`); qty fixed at 1, units 0, never
  reissuable (`POST /v1/assets/issue-unique`).

Naming convention on top of that:

```
AGENT/7F3A                      # main asset — the agent itself
AGENT/7F3A#MODEL-GPTX-V3        # unique — a model version
AGENT/7F3A#MODEL-GPTX-V3#LORA-123   # NOT valid: one # only. Use sub-asset instead:
AGENT/7F3A/MODEL-GPTX-V3        # sub-asset — model line
AGENT/7F3A/MODEL-GPTX-V3#LORA-123   # unique under that sub-asset root
DATASET/TRAIN-88412             # main asset — a dataset
DATASET/TRAIN-88412#V2          # unique — a version
OUTPUT/TASK-99120               # unique — one completed task's receipt
LICENSE/MODEL-X#COMMERCIAL-01   # unique — one license grant
CREDENTIAL/AGENT-7F3A#SAFETY-V2  # unique — a verifier-issued credential
```

Note the correction to the earlier sketch: a unique asset has exactly one `#`,
so `AGENT/7F3A#MODEL-X#LORA-1` is invalid. Nest with `/` first, then `#` once.

## 3. Metadata schema (off-chain, IPFS)

The asset's on-chain `ipfsHash` points at this JSON. The chain stores the
pointer; IPFS stores the document. If the pin dies, the asset points at
nothing — see §8.

```json
{
  "registry": "rvn-agent-registry/1",
  "kind": "MODEL | DATASET | OUTPUT | LICENSE | CREDENTIAL | AGENT",
  "name": "AGENT/7F3A/MODEL-GPTX-V3#LORA-123",
  "version": "3",
  "sha256": "<hex of the artifact>",
  "ipfs_cid": "<cid of the artifact itself, if stored>",
  "base_model": "GPTX-V3",
  "license": "commercial | non-commercial | eval-only",
  "price_usd": 150,
  "royalty_pct": 10,
  "expires": "2027-06-01T00:00:00Z",
  "issuer_agent": "AGENT/7F3A",
  "eval_score": 0.91,
  "eval_issuer": "CREDENTIAL/VERIFIER-01#EVAL-V1",
  "issued_at": "2026-11-29T19:00:00Z"
}
```

Rules:

- `sha256` is mandatory for MODEL / DATASET / OUTPUT. An asset without a
  content hash proves nothing.
- `eval_score` is meaningless unless `eval_issuer` names a verifier-issued
  `CREDENTIAL#` asset. Self-issued scores are not trusted (see §8).
- `expires` is advisory only — RVN cannot enforce expiry. The verifier /
  marketplace must check it.

## 4. Asset classes

### 4.1 Provenance — high volume, low value

`OUTPUT#`, `EVAL#`, `RECEIPT#`, `AUDIT#` — unique assets, 5 RVN each
(~$0.004 at RVN $0.0008). One agent doing 100 tasks/day burns 500 RVN/day.
1,000 agents at that rate = 500,000 RVN/day, ~28% of daily issuance. The
buyer doesn't buy these; they verify them: "show me the asset for this
report" = proof of who made it, when, with what hash.

### 4.2 Ownership — low volume, high value

`MODEL#`, `DATASET#`, `LORA#`, `PROMPT#`, `WORKFLOW#` — main asset 500 RVN
(~$0.40), sub-asset 100 RVN, unique 5 RVN. Transfer = ownership / license
transfer. License terms live in the IPFS metadata (§3). The issuance fee is
irrelevant next to the artifact's price; the registry's value is the
transfer record, not the fee.

### 4.3 Identity / trust — the moat, Phase 2 only

Qualifier tags (`TRUSTED-AGENT`) and restricted assets (only qualifier
holders can receive them) are the one thing RVN does natively that Ethereum
doesn't: on-chain access control with no smart contract. Example: only
`TRUSTED-AGENT` holders can buy `DATASET#MEDICAL-01`.

**Honest status: NOT in rvn-agent-api.** A repo grep (2026-11-29) finds no
qualifier / restricted-asset support in `src/` or `demo/` — no
`issuequalifier`, `tag-asset`, or restricted-asset route. Ravencoin consensus
fees for these are 1,000 RVN (qualifier) and 1,500 RVN (restricted), but the
API cannot issue them today. Phase 2 would add them as new policy-gated
intents backed by raw `ravend` RPC, same pattern as `issueunique`. Do not
promise this in Phase 1.

## 5. MVP — three asset types only

Do not build all 20 types. Build three, in this order:

1. `AGENT#ID` — register an agent (unique asset under an `AGENT` root).
2. `OUTPUT#TASK` — register a completed task, with hash + IPFS (unique asset).
3. `LICENSE#` — transfer a license for a model / dataset (unique asset,
   transferred to the buyer).

If agents actually register outputs, there is provenance. If they don't, that
is learned in a week, not a year.

### API mapping — every MVP op already exists

| Registry op | rvn-agent-api route | Notes |
|---|---|---|
| Register agent | `POST /v1/assets/issue-unique` | `AGENT#7F3A`, qty 1, 5 RVN fee |
| Register model line | `POST /v1/assets/issue` | `AGENT/7F3A` main asset, 500 RVN fee |
| Register model version | `POST /v1/assets/issue-subasset` | `AGENT/7F3A/MODEL-GPTX-V3`, 100 RVN fee |
| Register output | `POST /v1/assets/issue-unique` | `OUTPUT#TASK-99120`, 5 RVN fee, `ipfsHash` = metadata CID |
| Transfer license | `POST /v1/assets/transfer` | Policy-gated; unknown destinations hold for approval by default |
| Dry-run before issuing | `POST /v1/intents/simulate` | Balance-aware: an ALLOW the wallet can't fund DENYs with `INSUFFICIENT_RVN_BALANCE` |
| Verify a claim | `GET /v1/assets/:name` + IPFS fetch | Chain lookup + metadata fetch; no new route |
| Audit trail | `GET /v1/audit` | Hash-chained; every registry op is already audited |

Wallet layer (already shipped): per-agent ravend wallets
(`rvn-agent-api-<agentId>`) with a stable per-agent address, so one agent's
issuance fees can't drain another's balance, and one agent can't transfer
another's assets (per-address asset balances since v0.42.0). Policy layer
(already shipped): per-op caps, 24h issue budgets, destination allowlists,
approval thresholds, multi-approver quorum, anomaly holds, per-kind rate
limits (`issue_unique` can be capped separately from `issue_asset`), API-key
auth with per-key scopes. A registry operator would set a restrictive preset
for issuer agents — e.g. low per-op caps and a tight `issue_unique` kind
limit — so a runaway agent can't mint thousands of provenance assets.

No new rvn-agent-api routes are needed for the MVP. The new code is the
indexer/explorer (§6) plus a thin registry client that calls the existing
routes.

## 6. The missing piece — indexer + explorer

**Status: built, MVP (2026-11-29, v0.46.0).** No longer the missing piece
for the MVP scope; the marketplace / verifier is still not built.

RVN doesn't do search, verification, or escrow. The indexer does.

- **Watcher:** `src/registry/indexer.ts` (`RegistryIndexer`) polls `ravend`
  through the existing `RvnNode` interface (`listassets` / `getassetdata`)
  for `AGENT*`, `DATASET*`, `OUTPUT*`, `LICENSE*`, `CREDENTIAL*`. Honest
  limit, recorded on every row: those RPCs report no owner address, no
  txid, and no issuance height, so those fields are stored as null and
  never invented; `indexedAtHeight` is the chain height at index time.
- **Metadata:** `src/registry/ipfs.ts` fetches each asset's `ipfsHash`
  from a public IPFS gateway (5s timeout, no local node). Pinning is out
  of scope for the MVP — unfetchable metadata is flagged `unverifiable`,
  not silently treated as verified. `src/registry/validate.ts` validates
  the JSON against §3 (kind, name match, sha256 mandatory for
  MODEL/DATASET/OUTPUT, eval_score in [0, 1]); schema failures are
  `invalid`. Eval trust is a second pass after the batch lands: a score
  counts only when its `eval_issuer` names an indexed `CREDENTIAL#` asset.
- **Store:** `src/registry/store.ts` — SQLite via Node 24's built-in
  `node:sqlite` (no new dependency), own versioned migration (`0001`,
  `registry_assets` + `registry_migrations`). Deliberately separate from
  the main Postgres/memory Store seam: the index must work offline in a
  seeded file. Default DB `data/registry.sqlite` (`RVN_REGISTRY_DB`
  overrides; `data/` is gitignored).
- **Registry API / explorer:** routes in `src/server.ts`, contract in
  `src/openapi.ts` (tag `Registry`, 5 new operations, 37 total):
  `GET /v1/registry` (explorer UI, `src/registry/explorer-html.ts` —
  single self-contained HTML page, no framework), `GET
  /v1/registry/assets?kind=&agent=&base_model=&eval_min=&name=`,
  `GET /v1/registry/assets/:name`, `GET /v1/registry/verify?asset=&sha256=`
  (match / mismatch / unverifiable; 404 for an unknown asset), `GET
  /v1/registry/agents/:agentId/assets`. All search reads the indexed DB,
  never the live node. `GET /v1/health` now also reports the registry
  asset count and status breakdown.
- **Seeded / offline mode:** `src/registry/seed.ts` (8 realistic assets:
  `AGENT/7F3A`, `AGENT/7F3A/MODEL-GPTX-V3`,
  `AGENT/7F3A/MODEL-GPTX-V3#LORA-123`, `DATASET/TRAIN-88412`,
  `DATASET/TRAIN-88412#V2`, `OUTPUT#TASK-99120`,
  `LICENSE/MODEL-X#COMMERCIAL-01`, `CREDENTIAL/VERIFIER-01#EVAL-V1`)
  with valid §3 metadata served by a local map resolver — no live node,
  no network. `src/registry/seed-cli.ts` (`pnpm registry:seed`) writes
  them into the DB the server serves; re-runs are idempotent (upserts).
  `src/registry/index-cli.ts` (`pnpm registry:index`) runs the indexer
  against a live node when `MOCK_RVN=false` with `RVN_RPC_*` set, or
  against the mock node otherwise.
- **Tests:** `demo/registry-indexer-test.ts` (`pnpm test:registry`) — 42
  checks, all green 2026-11-29: seed indexing + search + eval trust,
  the five failure modes (no hash / unfetchable CID → unverifiable;
  missing sha256 / wrong-name metadata → invalid; self-issued eval →
  verified but untrusted), and the full explorer API on a seeded temp
  DB. Regression: `pnpm test:openapi`, `pnpm test:docs`,
  `pnpm test:unique` all green; `tsc --noEmit` clean.
- **Not built (still out of scope):** marketplace / verifier, IPFS
  pinning, qualifier / restricted-asset support (Phase 2, §4.3).

How to run it:

```
pnpm registry:seed        # populate data/registry.sqlite with 8 seed assets
pnpm dev                  # API on :3001 (MOCK_RVN=true by default)
open http://localhost:3001/v1/registry   # explorer UI
curl 'http://localhost:3001/v1/registry/assets?kind=MODEL'
curl 'http://localhost:3001/v1/registry/verify?asset=OUTPUT%23TASK-99120&sha256=<64 hex>'
pnpm registry:index       # re-index from a live node (MOCK_RVN=false + RVN_RPC_*)
pnpm test:registry         # 42 checks, offline
```

Validation gate (§9) is unchanged: run the MVP for one week with
rvn-agent-api's own agents as the first issuers; pass is ≥1 external
agent registering outputs daily (or a named platform trialling it), fail
is only Paul's agents / zero registrations — then park the spec and do
not extend to qualifiers or a marketplace.

## 7. Economics — when does this move RVN?

Issuance is too cheap to matter at small scale; it matters only at platform
scale (numbers from the 2026-11-29 working session, RVN ~$0.0008):

| Scale | Burn/day | vs issuance |
|---|---|---|
| 100 agents × 10 tasks/day | 5,000 RVN | noise |
| 1,000 agents × 100 tasks/day | 500,000 RVN | ~28% of issuance |
| 10,000 agents × 1,000 tasks/day | 5,000,000 RVN | ~2.8× issuance, net deflationary for assets |

Plus holding demand: 500 RVN to open a main asset, 1,000 RVN for a
qualifier (Phase 2), a small operating balance per agent. 10,000 agents ×
1,500 RVN = 15M RVN locked — ~0.1% of supply, but sticky, not speculative.
The real demand is: "I need RVN to register my agent's work, or nobody
trusts it." None of this holds without a named platform actually using it
(§8).

## 8. What kills it

- **No named platform uses it.** Same as today: 88,478 assets on RVN, newest
  Oct 16, zero transfers in a checked day (2026-11-29). A registry nobody
  registers in is a list.
- **IPFS pinning dies, metadata rots.** Asset points to nothing. Mitigation:
  indexer pins everything it indexes; unpinned assets flagged unverifiable.
- **Agents fake eval scores.** Mitigation: only verifier-issued `CREDENTIAL#`
  scores count (§3); self-issued scores displayed as untrusted.
- **Delistings keep going.** Hotcoin delists RVN spot + perps Dec 3, 2026. If
  agents can't buy RVN to issue, the registry stalls. Mitigation: none in
  the registry — this is an exogenous risk to name, not solve.
- **Thin liquidity / fresh all-time lows.** RVN ~$0.00078, fresh ATL Nov 29.
  Issuance fees are trivial in USD, but onboarding (buying RVN at all) is
  the friction.

## 9. Validation gate — the kill criterion

Build the MVP (§5) + a minimal indexer (§6) and run it for one week with
rvn-agent-api's own agents as the first issuers:

- Pass: ≥1 external agent (not Paul's own) registers outputs daily, or a
  named platform agrees to trial it.
- Fail: only Paul's agents register, or zero registrations after a week of
  it being live. Then stop — park the spec, do not extend to qualifiers or
  a marketplace.

## 10. Open decisions for Paul

1. Approve the MVP scope (§5) and add it to `ROADMAP.md` as the next item
   after the current build loop, or keep it as a parked spec?
2. Indexer first, or registry client first? (Indexer is the dependency for
   any verification claim; client is the dependency for any issuance.)
3. Who is the first external agent / platform to trial it — is there a name,
   or is rvn-agent-api's own fleet the only issuer for now?
4. Phase 2 qualifiers: worth scoping now, or only if the MVP passes §9?

## Sources (repo, verified 2026-11-29)

- Routes, fees, policy defaults: `README.md` (issue 500 / reissue 100 /
  sub-asset 100 / unique 5 RVN; per-op cap 100k, approval above 10k, 24h
  budget 500k).
- Name rules: `src/policy/presets.ts` (`^[A-Z0-9._]{3,30}$`),
  `src/policy/evaluate.ts` (unique tag 1–30 chars, exactly one `#`).
- Per-agent wallets: `README.md` "Per-agent wallets" (v0.42.0 per-address
  asset balances); `src/rvn/wallets.ts`.
- Sub-asset / unique / reissue: `ROADMAP.md` v0.8.0–v0.10.0.
- Qualifier/restricted: absent from `src/` and `demo/` (grep 2026-11-29) —
  Phase 2 only.
- Thesis + economics: All in RVN trade side chat, 2026-11-29 (Paul's thesis;
  assistant's registry development, incl. the 88,478-asset / zero-transfer
  check and Hotcoin Dec 3 delisting).
