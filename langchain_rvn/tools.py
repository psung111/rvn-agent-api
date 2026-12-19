"""LangChain tools wrapping the rvn-agent-api REST API.

Importing this module requires ``langchain-core`` (``pip install
langchain-core``); the client in :mod:`langchain_rvn.client` does not.
Every tool proxies to the REST API, so the policy engine stays the single
enforcement point — a tool call can no more bypass a cap, budget,
allowlist, or approval hold than a raw HTTP call can.

Tool results are JSON strings: a decision payload (ALLOW / REQUIRE_APPROVAL
/ DENY with reason codes, plus ``txid`` when executed) or
``{"error": ..., "status": ...}`` when the API rejects the call (400/404/
409/410/502). A held intent is not an error — the agent gets the intent id
back and should call ``approve_intent`` only after a human approves, or
``deny_intent`` to reject it.

Usage::

    from langchain_rvn import RvnApiClient, get_tools

    tools = get_tools(RvnApiClient("http://127.0.0.1:3001", agent_id="agent-1"))
    # hand `tools` to any LangChain agent executor

When the API runs with auth on, pass ``api_key=...`` to the client (or
set the ``RVN_API_KEY`` env var) and every tool call carries it as a
Bearer token; without a key the tools return
``{"error": ..., "status": 401}``.
"""

from __future__ import annotations

import json
from typing import Any, Optional

from langchain_core.tools import tool

from .client import RvnApiClient, RvnApiError


def _dump(result: dict[str, Any]) -> str:
    return json.dumps(result, default=str)


def _error(err: RvnApiError) -> str:
    return json.dumps({"error": err.message, "status": err.status})


def build_tools(client: RvnApiClient) -> list:
    """Build the full LangChain tool list bound to one API client."""

    @tool
    def issue_asset(
        name: str,
        qty: str,
        to_address: str,
        units: int = 0,
        reissuable: bool = True,
        ipfs_hash: Optional[str] = None,
        expected_sha256: Optional[str] = None,
    ) -> str:
        """Issue a new Ravencoin root asset, policy-gated. qty is a base-unit
        decimal string (whole units at units=0). Returns the intent and its
        decision: ALLOW (with txid), REQUIRE_APPROVAL (held intent id), or
        DENY with reason codes. Funding gate: a policy ALLOW the wallet
        cannot fund (too little RVN for the 500 RVN issuance fee) comes back
        as DENY with INSUFFICIENT_RVN_BALANCE instead of executing. IPFS
        metadata gate: when a gateway is configured, a policy ALLOW whose
        ipfs_hash does not resolve through it (or whose fetched content
        misses expected_sha256) comes back as DENY with
        IPFS_METADATA_UNRESOLVABLE / IPFS_METADATA_MISMATCH instead of
        minting against a dead hash."""
        try:
            return _dump(
                client.issue_asset(
                    name, qty, to_address, units, reissuable, ipfs_hash, expected_sha256
                )
            )
        except RvnApiError as err:
            return _error(err)

    @tool
    def reissue_asset(
        name: str,
        qty: str,
        to_address: str,
        reissuable: Optional[bool] = None,
        new_units: Optional[int] = None,
        new_ipfs_hash: Optional[str] = None,
        expected_sha256: Optional[str] = None,
    ) -> str:
        """Reissue an existing reissuable asset, growing its supply.
        Policy-gated exactly like an issue. new_ipfs_hash requires new_units
        (ravend params are positional). Funding gate: a policy ALLOW the
        wallet cannot fund (too little RVN for the 100 RVN fee) comes back
        as DENY with INSUFFICIENT_RVN_BALANCE instead of executing. IPFS
        metadata gate: when a gateway is configured, a policy ALLOW whose
        new_ipfs_hash does not resolve through it (or whose fetched content
        misses expected_sha256) comes back as DENY with
        IPFS_METADATA_UNRESOLVABLE / IPFS_METADATA_MISMATCH instead of
        minting against a dead hash."""
        try:
            return _dump(
                client.reissue_asset(
                    name,
                    qty,
                    to_address,
                    reissuable,
                    new_units,
                    new_ipfs_hash,
                    expected_sha256,
                )
            )
        except RvnApiError as err:
            return _error(err)

    @tool
    def issue_subasset(
        name: str,
        qty: str,
        to_address: str,
        units: int = 0,
        reissuable: bool = True,
        ipfs_hash: Optional[str] = None,
        expected_sha256: Optional[str] = None,
    ) -> str:
        """Issue a sub-asset under an existing parent (name like
        PARENT/CHILD, nested PARENT/CHILD/GRAND works). Policy-gated exactly
        like an issue; the parent must exist. Funding gate: a policy ALLOW
        the wallet cannot fund (too little RVN for the 100 RVN fee) comes
        back as DENY with INSUFFICIENT_RVN_BALANCE instead of executing.
        IPFS metadata gate: when a gateway is configured, a policy ALLOW
        whose ipfs_hash does not resolve through it (or whose fetched
        content misses expected_sha256) comes back as DENY with
        IPFS_METADATA_UNRESOLVABLE / IPFS_METADATA_MISMATCH instead of
        minting against a dead hash."""
        try:
            return _dump(
                client.issue_subasset(
                    name, qty, to_address, units, reissuable, ipfs_hash, expected_sha256
                )
            )
        except RvnApiError as err:
            return _error(err)

    @tool
    def issue_unique(
        name: str,
        to_address: str,
        ipfs_hash: Optional[str] = None,
        expected_sha256: Optional[str] = None,
    ) -> str:
        """Issue a unique asset (Ravencoin NFT) named ROOT#TAG under an
        existing root. Singletons: qty is always 1, units 0, never
        reissuable. Funding gate: a policy ALLOW the wallet cannot fund
        (too little RVN for the 5 RVN fee) comes back as DENY with
        INSUFFICIENT_RVN_BALANCE instead of executing. IPFS metadata gate:
        when a gateway is configured, a policy ALLOW whose ipfs_hash does
        not resolve through it (or whose fetched content misses
        expected_sha256) comes back as DENY with
        IPFS_METADATA_UNRESOLVABLE / IPFS_METADATA_MISMATCH instead of
        minting against a dead hash."""
        try:
            return _dump(client.issue_unique(name, to_address, ipfs_hash, expected_sha256))
        except RvnApiError as err:
            return _error(err)

    @tool
    def issue_restricted_asset(
        name: str,
        qty: str,
        to_address: str,
        units: Optional[int] = None,
        reissuable: Optional[bool] = None,
        ipfs_hash: Optional[str] = None,
        verifier_string: Optional[str] = None,
        expected_sha256: Optional[str] = None,
    ) -> str:
        """Issue a restricted asset ($NAME) with a verifier string — a
        boolean expression over #QUALIFIER tags (e.g. "#KYC & #ACCREDITED")
        a transfer of this asset must satisfy. Policy-gated like an issue.
        Funding gate: a policy ALLOW the wallet cannot fund (too little
        RVN for the 100 RVN fee) comes back as DENY with
        INSUFFICIENT_RVN_BALANCE instead of executing. IPFS metadata gate:
        when a gateway is configured, a policy ALLOW whose ipfs_hash does
        not resolve through it (or whose fetched content misses
        expected_sha256) comes back as DENY with
        IPFS_METADATA_UNRESOLVABLE / IPFS_METADATA_MISMATCH instead of
        minting against a dead hash."""
        try:
            return _dump(client.issue_restricted_asset(
                name, qty, to_address, units, reissuable, ipfs_hash,
                verifier_string, expected_sha256))
        except RvnApiError as err:
            return _error(err)

    @tool
    def issue_qualifier_asset(
        name: str,
        qty: str,
        to_address: str,
        units: Optional[int] = None,
        reissuable: Optional[bool] = None,
        ipfs_hash: Optional[str] = None,
        expected_sha256: Optional[str] = None,
    ) -> str:
        """Issue a qualifier asset (#NAME) — once issued it can be assigned
        to addresses with add_tag, so restricted assets can require it.
        Policy-gated like an issue. Funding gate: a policy ALLOW the wallet
        cannot fund (too little RVN for the 1000 RVN fee) comes back as DENY
        with INSUFFICIENT_RVN_BALANCE instead of executing. IPFS metadata
        gate: when a gateway is configured, a policy ALLOW whose ipfs_hash
        does not resolve through it (or whose fetched content misses
        expected_sha256) comes back as DENY with
        IPFS_METADATA_UNRESOLVABLE / IPFS_METADATA_MISMATCH instead of
        minting against a dead hash."""
        try:
            return _dump(client.issue_qualifier_asset(
                name, qty, to_address, units, reissuable, ipfs_hash,
                expected_sha256))
        except RvnApiError as err:
            return _error(err)

    @tool
    def freeze_asset_address(name: str, address: str) -> str:
        """Freeze an address for a restricted Ravencoin asset ($NAME), so
        it can no longer send or receive that asset until unfrozen.
        Policy-gated like a transfer. Funding gate: a policy ALLOW the
        wallet cannot fund (too little RVN for the estimated miner fee)
        comes back as DENY with INSUFFICIENT_RVN_BALANCE instead of
        executing."""
        try:
            return _dump(client.freeze_asset_address(name, address))
        except RvnApiError as err:
            return _error(err)

    @tool
    def unfreeze_asset_address(name: str, address: str) -> str:
        """Unfreeze an address for a restricted Ravencoin asset ($NAME), so
        it can send or receive that asset again. The mirror of
        freeze_asset_address; policy-gated like a transfer. Funding gate:
        a policy ALLOW the wallet cannot fund (too little RVN for the
        estimated miner fee) comes back as DENY with
        INSUFFICIENT_RVN_BALANCE instead of executing."""
        try:
            return _dump(client.unfreeze_asset_address(name, address))
        except RvnApiError as err:
            return _error(err)

    @tool
    def add_tag(qualifier: str, address: str) -> str:
        """Assign a qualifier tag (#NAME) to an address, so it can receive
        restricted assets that require it. Policy-gated like a transfer.
        Funding gate: a policy ALLOW the wallet cannot fund (too little
        RVN for the estimated miner fee) comes back as DENY with
        INSUFFICIENT_RVN_BALANCE instead of executing."""
        try:
            return _dump(client.add_tag(qualifier, address))
        except RvnApiError as err:
            return _error(err)

    @tool
    def remove_tag(qualifier: str, address: str) -> str:
        """Remove a qualifier tag (#NAME) from an address, so it no longer
        holds the tag. The mirror of add_tag; policy-gated like a
        transfer. Funding gate: a policy ALLOW the wallet cannot fund
        (too little RVN for the estimated miner fee) comes back as DENY
        with INSUFFICIENT_RVN_BALANCE instead of executing."""
        try:
            return _dump(client.remove_tag(qualifier, address))
        except RvnApiError as err:
            return _error(err)

    @tool
    def transfer_asset(asset_name: str, qty: str, destination: str) -> str:
        """Transfer an asset to a destination address, policy-gated. qty is
        a base-unit decimal string. Returns the intent and its decision.
        Funding gate: a policy ALLOW for more of the asset than the wallet
        holds comes back as DENY with INSUFFICIENT_ASSET_BALANCE instead of
        executing. Restricted-tag gate: a transfer of a $-prefixed
        restricted asset to an address whose qualifier tags do not satisfy
        the asset's verifier string comes back as DENY with
        DESTINATION_MISSING_QUALIFIER_TAG and a tagCheck object instead of
        executing."""
        try:
            return _dump(client.transfer_asset(asset_name, qty, destination))
        except RvnApiError as err:
            return _error(err)

    @tool
    def list_assets(pattern: str = "*") -> str:
        """List assets known to the node, optionally filtered by a glob
        pattern."""
        try:
            return _dump(client.list_assets(pattern))
        except RvnApiError as err:
            return _error(err)

    @tool
    def get_asset(name: str) -> str:
        """Get one asset's details (supply, units, reissuable, ipfs hash).
        Returns an error object for an unknown asset."""
        try:
            return _dump(client.get_asset(name))
        except RvnApiError as err:
            return _error(err)

    @tool
    def simulate_intent(
        op: str,
        asset_name: str,
        qty: str,
        destination: str,
        ipfs_hash: Optional[str] = None,
        new_ipfs_hash: Optional[str] = None,
        verifier_string: Optional[str] = None,
        expected_sha256: Optional[str] = None,
    ) -> str:
        """Dry-run an intent through the policy engine and return the
        decision it WOULD get (ALLOW / REQUIRE_APPROVAL / DENY with reason
        codes) — without persisting anything, recording spend, touching the
        audit chain, or executing. op is issue, transfer, reissue, subasset,
        unique, restricted, qualifier, freeze, unfreeze, addtag, or removetag. Balance-aware: a policy ALLOW the wallet cannot fund
        comes back as DENY with INSUFFICIENT_ASSET_BALANCE /
        INSUFFICIENT_RVN_BALANCE and a funding object — the requirement
        includes the estimated miner fee (issuance fee plus miner fee for
        a supply-creating op; asset qty plus the miner fee as a second
        RVN leg for a transfer). IPFS metadata: when a gateway is
        configured and the intent carries an ipfs hash (ipfs_hash for
        issue / subasset / unique / restricted / qualifier, new_ipfs_hash for reissue), a dead hash
        or a digest mismatch (expected_sha256) comes back as DENY with
        IPFS_METADATA_UNRESOLVABLE / IPFS_METADATA_MISMATCH and a metadata
        object. Restricted tags: a simulated restricted transfer whose
        destination tags miss the verifier comes back as DENY with
        DESTINATION_MISSING_QUALIFIER_TAG and a tagCheck object. Always simulate
        before acting when unsure."""
        try:
            return _dump(
                client.simulate_intent(
                    op,
                    asset_name,
                    qty,
                    destination,
                    ipfs_hash=ipfs_hash,
                    new_ipfs_hash=new_ipfs_hash,
                    verifier_string=verifier_string,
                    expected_sha256=expected_sha256,
                )
            )
        except RvnApiError as err:
            return _error(err)

    @tool
    def approve_intent(intent_id: str, approver: str = "human") -> str:
        """Approve a held intent. The intent executes on the node (unless
        re-evaluation denies it) and returns its txid. A hold that became
        unfundable while it waited is refused at approval time with DENY
        and INSUFFICIENT_ASSET_BALANCE / INSUFFICIENT_RVN_BALANCE instead
        of failing at the node. A held issue whose ipfs hash no longer
        resolves through the configured gateway — or whose fetched content
        no longer matches ``expectedSha256`` — is refused the same way
        with IPFS_METADATA_UNRESOLVABLE / IPFS_METADATA_MISMATCH; a gateway
        that still cannot answer leaves the approval untouched. A held
        restricted transfer whose destination tags do not (or no longer)
        satisfy the verifier is refused the same way with
        DESTINATION_MISSING_QUALIFIER_TAG. Only call this after
        a human has approved the hold — it moves real funds/supply. For a
        quorum hold, one approval returns the progress
        (approvalsReceived/approvalsRequired, plus approversTotal when a
        roster is set) instead of a txid until N distinct approvers have
        approved; the same approver twice counts once, and an approver who
        is not on the hold's roster is rejected."""
        try:
            return _dump(client.approve_intent(intent_id, approver))
        except RvnApiError as err:
            return _error(err)

    @tool
    def deny_intent(intent_id: str, approver: str = "human") -> str:
        """Deny a held intent. The intent never executes."""
        try:
            return _dump(client.deny_intent(intent_id, approver))
        except RvnApiError as err:
            return _error(err)

    @tool
    def pending_intents() -> str:
        """List intents currently waiting for human approval."""
        try:
            return _dump(client.pending_intents())
        except RvnApiError as err:
            return _error(err)

    @tool
    def list_intents(
        agent_id: str = "",
        kind: str = "",
        decision: str = "",
        since: str = "",
        until: str = "",
        limit: int = 50,
    ) -> str:
        """List past intents with their stored decisions, newest first
        (v0.59.0): the intent history query, so past activity is
        queryable without scraping the audit log. Filters combine
        (AND): agent_id, kind (intent kind), decision (ALLOW /
        REQUIRE_APPROVAL / DENY), since/until (inclusive bounds on
        requestedAtMs, epoch ms or ISO 8601), limit (default 50, max
        500); empty strings mean no filter. An unknown kind/decision
        or a bad since/until/limit returns an error object. Under auth
        a per-agent key sees only its own agent. Read-only."""
        try:
            return _dump(
                client.list_intents(
                    agent_id=agent_id or None,
                    kind=kind or None,
                    decision=decision or None,
                    since=since or None,
                    until=until or None,
                    limit=limit,
                )
            )
        except RvnApiError as err:
            return _error(err)

    @tool
    def get_policy() -> str:
        """Get the calling agent's current policy document."""
        try:
            return _dump(client.get_policy())
        except RvnApiError as err:
            return _error(err)

    @tool
    def set_policy(policy_json: str) -> str:
        """Replace the calling agent's policy wholesale. policy_json is a
        full policy document: version 1, agentId matching the client agent,
        and every policy field (caps, budgets, thresholds, destination
        lists, assetNamePattern, decisionTtlSeconds). Get the current policy
        first and edit it, rather than writing one from scratch."""
        try:
            policy = json.loads(policy_json)
        except (ValueError, TypeError) as err:
            return json.dumps({"error": f"policy_json is not valid JSON: {err}"})
        if not isinstance(policy, dict):
            return json.dumps({"error": "policy_json must be a JSON object"})
        try:
            return _dump(client.set_policy(policy))
        except RvnApiError as err:
            return _error(err)

    @tool
    def list_presets() -> str:
        """List the named policy presets (conservative, balanced,
        permissive) with their full policy documents."""
        try:
            return _dump(client.list_presets())
        except RvnApiError as err:
            return _error(err)

    @tool
    def apply_preset(preset: str, overrides_json: str = "") -> str:
        """Apply a named policy preset to the calling agent, optionally with
        per-agent field overrides given as a JSON object string. Same
        replace semantics as set_policy, audited as a preset application."""
        overrides: dict[str, Any] = {}
        if overrides_json:
            try:
                overrides = json.loads(overrides_json)
            except (ValueError, TypeError) as err:
                return json.dumps(
                    {"error": f"overrides_json is not valid JSON: {err}"}
                )
            if not isinstance(overrides, dict):
                return json.dumps({"error": "overrides_json must be a JSON object"})
        try:
            return _dump(client.apply_preset(preset, overrides))
        except RvnApiError as err:
            return _error(err)

    @tool
    def preview_policy_change(
        policy_json: str = "", preset: str = "", overrides_json: str = "", limit: int = 0
    ) -> str:
        """Preview a policy change before committing it: re-evaluates the
        calling agent's recent intents under a proposed policy — exactly
        one of policy_json (a full policy document, as for set_policy) or
        preset (conservative / balanced / permissive, with optional
        overrides_json) — and reports how many stored decisions would
        have changed (transitions keyed STORED->PROPOSED) with the changed
        intents listed. Read-only: nothing is stored, the live policy is
        untouched. limit 0 means the server default (100, max 500)."""
        body: dict[str, Any] = {}
        try:
            if policy_json:
                policy = json.loads(policy_json)
                if not isinstance(policy, dict):
                    return json.dumps({"error": "policy_json must be a JSON object"})
                body["policy"] = policy
            if preset:
                body["preset"] = preset
            if overrides_json:
                overrides = json.loads(overrides_json)
                if not isinstance(overrides, dict):
                    return json.dumps(
                        {"error": "overrides_json must be a JSON object"}
                    )
                body["overrides"] = overrides
        except (ValueError, TypeError) as err:
            return json.dumps({"error": f"invalid JSON argument: {err}"})
        try:
            return _dump(
                client.preview_policy_change(
                    policy=body.get("policy"),
                    preset=body.get("preset"),
                    overrides=body.get("overrides"),
                    limit=limit if limit else None,
                )
            )
        except RvnApiError as err:
            return _error(err)

    @tool
    def get_policy_history(limit: int = 0) -> str:
        """List the calling agent's superseded policy versions, newest
        first. Pass a versionId from here to rollback_policy to undo a
        bad change. limit 0 means the server default."""
        try:
            return _dump(
                client.get_policy_history(limit=limit if limit else None)
            )
        except RvnApiError as err:
            return _error(err)

    @tool
    def rollback_policy(version_id: str) -> str:
        """Roll the calling agent's policy back to a history version.
        The version's policy becomes live; the policy it replaces is
        archived as a new version, so a rollback is itself undoable."""
        try:
            return _dump(client.rollback_policy(version_id))
        except RvnApiError as err:
            return _error(err)

    @tool
    def get_ratelimit() -> str:
        """Read the calling agent's rate-limit stats: whether it is
        limited, the whole-token balance, refill rate, and seconds until
        the next token and until full. Read-only — checking stats never
        spends a token."""
        try:
            return _dump(client.get_ratelimit())
        except RvnApiError as err:
            return _error(err)

    @tool
    def get_anomaly_stats(window_hours: int = 24) -> str:
        """Read the calling agent's anomaly stats: how many anomaly holds
        the gate raised over a recent window, broken down by signal
        (QTY_OUTLIER, FIRST_SEEN_DESTINATION_BURST), how many of those
        holds are still pending, and the anomaly thresholds currently in
        force. Read-only."""
        try:
            return _dump(client.get_anomaly_stats(window_hours=window_hours))
        except RvnApiError as err:
            return _error(err)

    @tool
    def get_metrics() -> str:
        """Read ops metrics: decision counts by kind and reason code,
        rate-limit 429s by agent and kind, webhook delivery successes and
        failures by endpoint, approval hold age (oldest pending), and the
        store backend. Read-only."""
        try:
            return _dump(client.get_metrics())
        except RvnApiError as err:
            return _error(err)

    @tool
    def get_metrics_prometheus() -> str:
        """Read ops metrics in Prometheus exposition format: the same
        counts as get_metrics — decisions by kind and reason code,
        rate-limit 429s by agent and kind, webhook deliveries by endpoint,
        approval hold age, and the store backend — rendered as text/plain
        for a Prometheus / Grafana scrape job. Returns the raw exposition
        text. Read-only."""
        try:
            return client.get_metrics_prometheus()
        except RvnApiError as err:
            return _error(err)

    @tool
    def get_approver_stats(window_hours: int = 24) -> str:
        """Read approver activity stats: per-approver approvals, denies,
        quorum contributions, and median time-to-resolve over a recent
        window, busiest first — whether approval duty is balanced or one
        person is the bottleneck. Read-only."""
        try:
            return _dump(client.get_approver_stats(window_hours=window_hours))
        except RvnApiError as err:
            return _error(err)

    @tool
    def get_wallet_balances(agent_id: str = "") -> str:
        """Read the wallet's balances: the RVN balance plus every asset
        balance the wallet holds (nonzero only), so an agent can see what
        the wallet can fund without simulating an intent for each asset.
        With agent_id both figures are that agent's own ravend wallet
        (v0.43.0 — the agent's wallet, provisioned when it has none —
        and its wallet address inside it, v0.41.0 for RVN, v0.42.0 for
        assets). Without it the read is the default (operator) wallet,
        which no longer includes any agent's activity. All quantities are
        decimal strings in base units. Read-only."""
        try:
            return _dump(client.get_wallet_balances(agent_id or None))
        except RvnApiError as err:
            return _error(err)

    @tool
    def get_wallet_address(agent_id: str = "") -> str:
        """Read an agent's stable wallet address (v0.41.0): minted from
        the node on first call and tracked afterwards — the same address
        on every call. Funding checks and fee debiting use this address,
        so one agent cannot spend another's RVN, and since v0.42.0 the
        funding check's asset leg and the mock's transfer debit read
        this address too, so one agent cannot transfer another's assets.
        Since v0.43.0 the address is minted inside the agent's own
        ravend wallet, so submits, funding checks and execution all run
        inside that wallet. Read-only in the funds
        sense: provisioning the address moves no funds."""
        try:
            return _dump(client.get_wallet_address(agent_id or None))
        except RvnApiError as err:
            return _error(err)

    @tool
    def list_tags_for_address(address: str) -> str:
        """List the qualifier tags an address holds (v0.49.0): the
        ``#QUALIFIER`` tags assigned to the address, sorted, empty when
        none. An address holding a tag is allowed to receive restricted
        assets that require it, so this is the check a monitoring agent
        runs before (or after) a restricted transfer. Read-only."""
        try:
            return _dump(client.list_tags_for_address(address))
        except RvnApiError as err:
            return _error(err)

    @tool
    def check_tag(address: str, qualifier: str) -> str:
        """Check whether an address holds one qualifier tag (v0.49.0):
        the gate check for a restricted transfer — ``tagged`` is true
        when the address holds the ``#QUALIFIER`` tag, false otherwise
        (including an unknown address or qualifier). Qualifier names are
        uppercased like asset names. Read-only."""
        try:
            return _dump(client.check_tag(address, qualifier))
        except RvnApiError as err:
            return _error(err)

    @tool
    def list_addresses_for_tag(qualifier: str) -> str:
        """List the addresses holding one qualifier tag (v0.49.0):
        sorted, empty when no address holds the tag. The qualifier-side
        view of the tag assignments — who is allowed to receive a
        restricted asset requiring this tag. Qualifier names are
        uppercased like asset names. Read-only."""
        try:
            return _dump(client.list_addresses_for_tag(qualifier))
        except RvnApiError as err:
            return _error(err)

    @tool
    def get_openapi() -> str:
        """Read the API's OpenAPI 3.0.3 contract: every route, decision
        shape, reason code, and error status the API can return. Use it to
        code against the API instead of guessing request shapes — the
        contract is asserted never to drift from the server. Public, no
        key needed even with auth on. Read-only."""
        try:
            return _dump(client.get_openapi())
        except RvnApiError as err:
            return _error(err)

    @tool
    def get_docs() -> str:
        """Read the API docs as a human-readable HTML page: every route
        grouped by tag with its parameters, request body and responses,
        plus the decision model and the full reason-code list — the same
        contract as get_openapi, rendered for reading instead of parsing.
        Public, no key needed even with auth on. Read-only."""
        try:
            return client.get_docs()
        except RvnApiError as err:
            return _error(err)

    @tool
    def get_audit(limit: int = 50) -> str:
        """Read the tail of the hash-chained audit log with its chain
        validity flag. Use it to verify what actually happened."""
        try:
            return _dump(client.get_audit(limit))
        except RvnApiError as err:
            return _error(err)

    @tool
    def archive_audit(before_ms: int = 0) -> str:
        """Archive the audit entries older than a cutoff (epoch ms) to a
        JSON file with a chain-verification proof, then prune them from
        the live chain (the newest entry is always kept as the chain
        anchor). The retained chain stays verifiable: its oldest entry
        links to the archive head hash. Pass before_ms=0 to use the
        server retention policy (default 90 days)."""
        try:
            return _dump(client.archive_audit(before_ms or None))
        except RvnApiError as err:
            return _error(err)

    @tool
    def list_dead_letters(limit: int = 50, include_resolved: bool = False) -> str:
        """List webhook dead letters (v0.58.0): deliveries that exhausted
        their retries, persisted with their exact payload so a missed
        decision or execution event can be replayed once the endpoint
        recovers. Pending newest first, with attempts, last error, and
        replay count. Read-only."""
        try:
            return _dump(client.list_dead_letters(limit, include_resolved))
        except RvnApiError as err:
            return _error(err)

    @tool
    def replay_dead_letter(dead_letter_id: str) -> str:
        """Replay one webhook dead letter (v0.58.0): re-send its stored
        payload to its endpoint. A landed replay resolves the letter; an
        endpoint that still refuses returns an error object and the
        letter stays pending."""
        try:
            return _dump(client.replay_dead_letter(dead_letter_id))
        except RvnApiError as err:
            return _error(err)

    @tool
    def replay_dead_letters(limit: int = 50) -> str:
        """Replay all pending webhook dead letters, oldest first
        (v0.58.0), so a recovered endpoint catches up in event order.
        At most limit letters per call; moreMayRemain says to call
        again. Per-letter results either way."""
        try:
            return _dump(client.replay_dead_letters(limit))
        except RvnApiError as err:
            return _error(err)

    @tool
    def create_wallet() -> str:
        """Provision a fresh Ravencoin address for the calling agent."""
        try:
            return _dump(client.create_wallet())
        except RvnApiError as err:
            return _error(err)

    return [
        issue_asset,
        reissue_asset,
        issue_subasset,
        issue_unique,
        issue_restricted_asset,
        issue_qualifier_asset,
        freeze_asset_address,
        unfreeze_asset_address,
        add_tag,
        remove_tag,
        transfer_asset,
        list_assets,
        get_asset,
        simulate_intent,
        approve_intent,
        deny_intent,
        pending_intents,
        list_intents,
        get_policy,
        set_policy,
        list_presets,
        apply_preset,
        preview_policy_change,
        get_policy_history,
        rollback_policy,
        get_ratelimit,
        get_anomaly_stats,
        get_metrics,
        get_metrics_prometheus,
        get_approver_stats,
        get_wallet_balances,
        get_wallet_address,
        list_tags_for_address,
        check_tag,
        list_addresses_for_tag,
        get_openapi,
        get_docs,
        get_audit,
        archive_audit,
        list_dead_letters,
        replay_dead_letter,
        replay_dead_letters,
        create_wallet,
    ]
