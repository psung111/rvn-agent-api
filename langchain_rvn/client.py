"""Stdlib-only HTTP client for the rvn-agent-api REST API.

No third-party dependencies: the client works wherever Python 3 runs, so a
LangChain agent (or any other caller) can talk to the API without dragging
in langchain-core. Tool construction lives in :mod:`langchain_rvn.tools`
and is the only part that needs langchain-core installed.

Conventions mirror the API itself:

* Quantities are base-unit decimal strings (``"100"`` means 100 whole units
  at units=0), never floats — the API compares them as big integers.
* ``agent_id`` defaults to the client's default agent; every method accepts
  an override.
* A DENY decision is a normal API outcome, not an error: submit routes
  return their ``{intent, decision}`` payload on HTTP 403 instead of
  raising. Anything else >= 400 raises :class:`RvnApiError`.
* Auth (v0.30.0): when the API runs with auth on, pass ``api_key`` (or set
  the ``RVN_API_KEY`` env var) and the client sends it as
  ``Authorization: Bearer <key>`` on every request. Without a key an
  auth-on API answers 401, which raises :class:`RvnApiError` with status
  401; auth-off APIs work exactly as before.
"""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Optional


class RvnApiError(Exception):
    """An HTTP error from the API (4xx/5xx other than a DENY decision)."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(f"rvn-agent-api HTTP {status}: {message}")
        self.status = status
        self.message = message


def _as_qty(value: Any) -> str:
    """Normalize an int/str quantity to the decimal string the API expects."""
    if isinstance(value, bool) or not isinstance(value, (int, str)):
        raise ValueError(f"qty must be an int or decimal string, got {value!r}")
    text = str(value)
    if not text.isdigit():
        raise ValueError(f"qty must be a non-negative integer string, got {value!r}")
    return text


class RvnApiClient:
    """Thin wrapper over the rvn-agent-api REST routes."""

    def __init__(
        self,
        base_url: str = "http://127.0.0.1:3001",
        agent_id: str = "agent-1",
        timeout: float = 30.0,
        api_key: Optional[str] = None,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.agent_id = agent_id
        self.timeout = timeout
        # An explicit key wins; otherwise fall back to the environment, so
        # `RVN_API_KEY=rvn_... python agent.py` needs no code change.
        # An empty string means "no key", like omitting it entirely.
        self.api_key = api_key or os.environ.get("RVN_API_KEY") or None

    # -- transport -----------------------------------------------------

    def _call(
        self,
        method: str,
        path: str,
        body: Optional[dict[str, Any]] = None,
        query: Optional[dict[str, str]] = None,
        pass_through: tuple[int, ...] = (403,),
    ) -> dict[str, Any]:
        url = self.base_url + path
        if query:
            url += "?" + urllib.parse.urlencode(query)
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers: dict[str, str] = {"content-type": "application/json"}
        if self.api_key:
            headers["authorization"] = f"Bearer {self.api_key}"
        req = urllib.request.Request(
            url,
            data=data,
            method=method,
            headers=headers,
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                payload = resp.read().decode("utf-8")
        except urllib.error.HTTPError as err:
            payload = err.read().decode("utf-8")
            if err.code in pass_through:
                return _parse(payload)
            try:
                detail = _parse(payload).get("error", payload)
            except ValueError:
                detail = payload or err.reason
            raise RvnApiError(err.code, str(detail)) from err
        return _parse(payload)

    def _call_text(
        self,
        method: str,
        path: str,
    ) -> str:
        """Like :meth:`_call`, but for the routes that return text
        (GET /v1/docs, GET /v1/metrics/prometheus): returns the raw
        response body as text. A non-2xx status still raises
        :class:`RvnApiError`."""
        url = self.base_url + path
        headers: dict[str, str] = {}
        if self.api_key:
            headers["authorization"] = f"Bearer {self.api_key}"
        req = urllib.request.Request(url, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                return resp.read().decode("utf-8")
        except urllib.error.HTTPError as err:
            payload = err.read().decode("utf-8")
            try:
                detail = _parse(payload).get("error", payload)
            except ValueError:
                detail = payload or err.reason
            raise RvnApiError(err.code, str(detail)) from err

    # -- health / wallets ----------------------------------------------

    def health(self) -> dict[str, Any]:
        return self._call("GET", "/v1/health")

    def create_wallet(self) -> dict[str, Any]:
        """Provision a fresh Ravencoin address for an agent."""
        return self._call("POST", "/v1/wallets", {})

    # -- asset operations (policy-gated; 403 payload = DENY decision) ---

    def issue_asset(
        self,
        name: str,
        qty: Any,
        to_address: str,
        units: int = 0,
        reissuable: bool = True,
        ipfs_hash: Optional[str] = None,
        expected_sha256: Optional[str] = None,
        agent_id: Optional[str] = None,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {
            "name": name,
            "qty": _as_qty(qty),
            "toAddress": to_address,
            "agentId": agent_id or self.agent_id,
            "units": units,
            "reissuable": reissuable,
        }
        if ipfs_hash is not None:
            body["ipfsHash"] = ipfs_hash
        if expected_sha256 is not None:
            body["expectedSha256"] = expected_sha256
        return self._call("POST", "/v1/assets/issue", body)

    def reissue_asset(
        self,
        name: str,
        qty: Any,
        to_address: str,
        reissuable: Optional[bool] = None,
        new_units: Optional[int] = None,
        new_ipfs_hash: Optional[str] = None,
        expected_sha256: Optional[str] = None,
        agent_id: Optional[str] = None,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {
            "name": name,
            "qty": _as_qty(qty),
            "toAddress": to_address,
            "agentId": agent_id or self.agent_id,
        }
        if reissuable is not None:
            body["reissuable"] = reissuable
        if new_units is not None:
            body["newUnits"] = new_units
        if new_ipfs_hash is not None:
            body["newIpfsHash"] = new_ipfs_hash
        if expected_sha256 is not None:
            body["expectedSha256"] = expected_sha256
        return self._call("POST", "/v1/assets/reissue", body)

    def issue_subasset(
        self,
        name: str,
        qty: Any,
        to_address: str,
        units: int = 0,
        reissuable: bool = True,
        ipfs_hash: Optional[str] = None,
        expected_sha256: Optional[str] = None,
        agent_id: Optional[str] = None,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {
            "name": name,
            "qty": _as_qty(qty),
            "toAddress": to_address,
            "agentId": agent_id or self.agent_id,
            "units": units,
            "reissuable": reissuable,
        }
        if ipfs_hash is not None:
            body["ipfsHash"] = ipfs_hash
        if expected_sha256 is not None:
            body["expectedSha256"] = expected_sha256
        return self._call("POST", "/v1/assets/issue-subasset", body)

    def issue_unique(
        self,
        name: str,
        to_address: str,
        ipfs_hash: Optional[str] = None,
        expected_sha256: Optional[str] = None,
        agent_id: Optional[str] = None,
    ) -> dict[str, Any]:
        """Issue a unique asset (``ROOT#TAG``); singletons, qty is always 1."""
        body: dict[str, Any] = {
            "name": name,
            "toAddress": to_address,
            "agentId": agent_id or self.agent_id,
        }
        if ipfs_hash is not None:
            body["ipfsHash"] = ipfs_hash
        if expected_sha256 is not None:
            body["expectedSha256"] = expected_sha256
        return self._call("POST", "/v1/assets/issue-unique", body)

    def issue_restricted_asset(
        self,
        name: str,
        qty: str,
        to_address: str,
        units: Optional[int] = None,
        reissuable: Optional[bool] = None,
        ipfs_hash: Optional[str] = None,
        verifier_string: Optional[str] = None,
        expected_sha256: Optional[str] = None,
        agent_id: Optional[str] = None,
    ) -> dict[str, Any]:
        """Issue a restricted asset (``$NAME``) with a verifier string —
        a boolean expression over ``#QUALIFIER`` tags (e.g.
        ``"#KYC & #ACCREDITED"``) a transfer of this asset must satisfy.
        Policy-gated like an issue. A policy ALLOW the wallet cannot
        fund (too little RVN for the 100 RVN fee) comes back as DENY
        with INSUFFICIENT_RVN_BALANCE instead of executing."""
        body: dict[str, Any] = {
            "name": name,
            "qty": qty,
            "toAddress": to_address,
            "agentId": agent_id or self.agent_id,
        }
        if units is not None:
            body["units"] = units
        if reissuable is not None:
            body["reissuable"] = reissuable
        if ipfs_hash is not None:
            body["ipfsHash"] = ipfs_hash
        if verifier_string is not None:
            body["verifierString"] = verifier_string
        if expected_sha256 is not None:
            body["expectedSha256"] = expected_sha256
        return self._call("POST", "/v1/assets/issue-restricted", body)

    def issue_qualifier_asset(
        self,
        name: str,
        qty: str,
        to_address: str,
        units: Optional[int] = None,
        reissuable: Optional[bool] = None,
        ipfs_hash: Optional[str] = None,
        expected_sha256: Optional[str] = None,
        agent_id: Optional[str] = None,
    ) -> dict[str, Any]:
        """Issue a qualifier asset (``#NAME``), so it can then be assigned
        to addresses with ``add_tag`` — an address holding the tag is
        allowed to receive restricted assets that require it.
        Policy-gated like an issue. A policy ALLOW the wallet cannot
        fund (too little RVN for the 1000 RVN fee) comes back as DENY
        with INSUFFICIENT_RVN_BALANCE instead of executing."""
        body: dict[str, Any] = {
            "name": name,
            "qty": qty,
            "toAddress": to_address,
            "agentId": agent_id or self.agent_id,
        }
        if units is not None:
            body["units"] = units
        if reissuable is not None:
            body["reissuable"] = reissuable
        if ipfs_hash is not None:
            body["ipfsHash"] = ipfs_hash
        if expected_sha256 is not None:
            body["expectedSha256"] = expected_sha256
        return self._call("POST", "/v1/assets/issue-qualifier", body)

    def freeze_asset_address(
        self,
        name: str,
        address: str,
        agent_id: Optional[str] = None,
    ) -> dict[str, Any]:
        """Freeze an address for a restricted asset (``$NAME``), so it can
        no longer send or receive that asset until unfrozen. Policy-gated
        like a transfer. A policy ALLOW the wallet cannot fund (too little
        RVN for the estimated miner fee) comes back as DENY with
        INSUFFICIENT_RVN_BALANCE instead of executing."""
        return self._call(
            "POST",
            "/v1/assets/freeze",
            {
                "name": name,
                "address": address,
                "agentId": agent_id or self.agent_id,
            },
        )

    def unfreeze_asset_address(
        self,
        name: str,
        address: str,
        agent_id: Optional[str] = None,
    ) -> dict[str, Any]:
        """Unfreeze an address for a restricted asset (``$NAME``), so it
        can send or receive that asset again. The mirror of
        ``freeze_asset_address``; policy-gated like a transfer. A policy
        ALLOW the wallet cannot fund (too little RVN for the estimated
        miner fee) comes back as DENY with INSUFFICIENT_RVN_BALANCE
        instead of executing."""
        return self._call(
            "POST",
            "/v1/assets/unfreeze",
            {
                "name": name,
                "address": address,
                "agentId": agent_id or self.agent_id,
            },
        )

    def add_tag(
        self,
        qualifier: str,
        address: str,
        agent_id: Optional[str] = None,
    ) -> dict[str, Any]:
        """Assign a qualifier tag (``#NAME``) to an address, so it can
        receive restricted assets that require it. Policy-gated like a
        transfer. A policy ALLOW the wallet cannot fund (too little RVN
        for the estimated miner fee) comes back as DENY with
        INSUFFICIENT_RVN_BALANCE instead of executing."""
        return self._call(
            "POST",
            "/v1/assets/add-tag",
            {
                "qualifier": qualifier,
                "address": address,
                "agentId": agent_id or self.agent_id,
            },
        )

    def remove_tag(
        self,
        qualifier: str,
        address: str,
        agent_id: Optional[str] = None,
    ) -> dict[str, Any]:
        """Remove a qualifier tag (``#NAME``) from an address, so it no
        longer holds the tag. The mirror of ``add_tag``; policy-gated
        like a transfer. A policy ALLOW the wallet cannot fund (too
        little RVN for the estimated miner fee) comes back as DENY with
        INSUFFICIENT_RVN_BALANCE instead of executing."""
        return self._call(
            "POST",
            "/v1/assets/remove-tag",
            {
                "qualifier": qualifier,
                "address": address,
                "agentId": agent_id or self.agent_id,
            },
        )

    def transfer_asset(
        self,
        asset_name: str,
        qty: Any,
        destination: str,
        agent_id: Optional[str] = None,
    ) -> dict[str, Any]:
        return self._call(
            "POST",
            "/v1/assets/transfer",
            {
                "assetName": asset_name,
                "qty": _as_qty(qty),
                "destination": destination,
                "agentId": agent_id or self.agent_id,
            },
        )

    def list_assets(self, pattern: str = "*") -> dict[str, Any]:
        return self._call("GET", "/v1/assets", query={"pattern": pattern})

    def get_asset(self, name: str) -> dict[str, Any]:
        return self._call(
            "GET", f"/v1/assets/{urllib.parse.quote(name, safe='')}",
            pass_through=(),
        )

    # -- intents / approvals --------------------------------------------

    def approve_intent(
        self, intent_id: str, approver: str = "human"
    ) -> dict[str, Any]:
        return self._call(
            "POST", f"/v1/intents/{intent_id}/approve", {"approver": approver}
        )

    def deny_intent(
        self, intent_id: str, approver: str = "human"
    ) -> dict[str, Any]:
        return self._call(
            "POST", f"/v1/intents/{intent_id}/deny", {"approver": approver}
        )

    def pending_intents(self) -> dict[str, Any]:
        return self._call("GET", "/v1/intents/pending")

    def list_intents(
        self,
        agent_id: Optional[str] = None,
        kind: Optional[str] = None,
        decision: Optional[str] = None,
        since: Any = None,
        until: Any = None,
        limit: int = 50,
    ) -> dict[str, Any]:
        """List past intents with their stored decisions, newest first
        (v0.59.0): the intent history query. Filters combine (AND):
        ``agent_id``, ``kind`` (intent kind), ``decision`` (``ALLOW`` /
        ``REQUIRE_APPROVAL`` / ``DENY`` — the stored decision kind),
        ``since`` / ``until`` (inclusive bounds on ``requestedAtMs``,
        epoch ms or ISO 8601), and ``limit`` (default 50, max 500).
        An unknown kind/decision or a bad since/until/limit raises
        ``RvnApiError`` with status 400. Under auth a per-agent key
        sees only its own agent (omitted ``agent_id`` defaults to it);
        the operator (and auth-off) may query any agent, or all by
        omitting it. Read-only."""
        query: dict[str, str] = {"limit": str(limit)}
        if agent_id is not None:
            query["agentId"] = agent_id
        if kind is not None:
            query["kind"] = kind
        if decision is not None:
            query["decision"] = decision
        if since is not None:
            query["since"] = str(since)
        if until is not None:
            query["until"] = str(until)
        return self._call("GET", "/v1/intents", query=query)

    def simulate_intent(
        self,
        op: str,
        asset_name: str,
        qty: Any,
        destination: str,
        agent_id: Optional[str] = None,
        ipfs_hash: Optional[str] = None,
        new_ipfs_hash: Optional[str] = None,
        verifier_string: Optional[str] = None,
        expected_sha256: Optional[str] = None,
    ) -> dict[str, Any]:
        """Dry-run an intent: returns the decision with zero side effects.

        ``op`` is one of ``issue`` | ``transfer`` | ``reissue`` |
        ``subasset`` | ``unique`` | ``restricted`` | ``qualifier`` | ``freeze`` | ``unfreeze`` | ``addtag`` |
        ``removetag``. The returned decision id is namespaced
        ``sim-`` and can never be approved or denied. Balance-aware: a
        policy ALLOW the wallet cannot fund (asset balance too low for a
        transfer, or too little RVN for the issuance fee plus the
        estimated miner fee — a freeze, unfreeze, addtag, or removetag needs only the miner fee) comes back as DENY with
        INSUFFICIENT_ASSET_BALANCE / INSUFFICIENT_RVN_BALANCE,
        with a ``funding`` object carrying the requirement and the balance
        seen. IPFS metadata: when a gateway is configured and the intent
        carries an ipfs hash (``ipfs_hash`` for issue / subasset / unique / restricted / qualifier,
        ``new_ipfs_hash`` for reissue), the hash is verified to resolve
        through the gateway — and, when ``expected_sha256`` is given, the
        fetched content is hashed and compared. A dead hash or a digest
        mismatch comes back as DENY with IPFS_METADATA_UNRESOLVABLE /
        IPFS_METADATA_MISMATCH, with a ``metadata`` object carrying the
        verdict. Restricted tags: a simulated restricted transfer whose
        destination tags miss the verifier comes back as DENY with
        DESTINATION_MISSING_QUALIFIER_TAG and a ``tagCheck`` object.
        """
        body: dict[str, Any] = {
            "op": op,
            "assetName": asset_name,
            "qty": _as_qty(qty),
            "destination": destination,
            "agentId": agent_id or self.agent_id,
        }
        if ipfs_hash is not None:
            body["ipfsHash"] = ipfs_hash
        if new_ipfs_hash is not None:
            body["newIpfsHash"] = new_ipfs_hash
        if verifier_string is not None:
            body["verifierString"] = verifier_string
        if expected_sha256 is not None:
            body["expectedSha256"] = expected_sha256
        return self._call(
            "POST",
            "/v1/intents/simulate",
            body,
        )

    # -- policies / presets ----------------------------------------------

    def get_policy(self, agent_id: Optional[str] = None) -> dict[str, Any]:
        return self._call(
            "GET", f"/v1/policies/{agent_id or self.agent_id}"
        )

    def set_policy(self, policy: dict[str, Any]) -> dict[str, Any]:
        """Replace an agent's policy wholesale (needs version:1 + agentId)."""
        agent = policy.get("agentId") or self.agent_id
        return self._call("PUT", f"/v1/policies/{agent}", policy)

    def list_presets(self) -> dict[str, Any]:
        return self._call("GET", "/v1/policies/presets")

    def apply_preset(
        self,
        preset: str,
        overrides: Optional[dict[str, Any]] = None,
        agent_id: Optional[str] = None,
    ) -> dict[str, Any]:
        return self._call(
            "POST",
            f"/v1/policies/{agent_id or self.agent_id}/preset",
            {"preset": preset, "overrides": overrides or {}},
        )

    def preview_policy_change(
        self,
        policy: Optional[dict[str, Any]] = None,
        preset: Optional[str] = None,
        overrides: Optional[dict[str, Any]] = None,
        limit: Optional[int] = None,
        agent_id: Optional[str] = None,
    ) -> dict[str, Any]:
        """Preview a policy change (v0.65.0): re-evaluate the agent's
        recent intents under a proposed policy (exactly one of policy /
        preset) and report how many stored decisions would have changed.
        Read-only — nothing is stored and the live policy is untouched."""
        body: dict[str, Any] = {}
        if policy is not None:
            body["policy"] = policy
        if preset is not None:
            body["preset"] = preset
        if overrides is not None:
            body["overrides"] = overrides
        if limit is not None:
            body["limit"] = limit
        return self._call(
            "POST",
            f"/v1/policies/{agent_id or self.agent_id}/preview",
            body,
        )

    def get_policy_history(
        self, agent_id: Optional[str] = None, limit: Optional[int] = None
    ) -> dict[str, Any]:
        """Superseded policy versions for an agent, newest first. The live
        policy is never in the list."""
        query = {"limit": str(limit)} if limit is not None else None
        return self._call(
            "GET",
            f"/v1/policies/{agent_id or self.agent_id}/history",
            query=query,
        )

    def rollback_policy(
        self, version_id: str, agent_id: Optional[str] = None
    ) -> dict[str, Any]:
        """Restore a history version as the live policy. The policy it
        replaces is archived as a new version, so a rollback is itself
        undoable."""
        return self._call(
            "POST",
            f"/v1/policies/{agent_id or self.agent_id}/rollback",
            {"versionId": version_id},
        )

    # -- rate limiting ----------------------------------------------------

    def get_ratelimit(self, agent_id: Optional[str] = None) -> dict[str, Any]:
        """Read-only rate-limit stats for an agent (never spends a token)."""
        return self._call(
            "GET", f"/v1/ratelimit/{agent_id or self.agent_id}"
        )

    # -- anomaly detection ------------------------------------------------

    def get_anomaly_stats(
        self, agent_id: Optional[str] = None, window_hours: int = 24
    ) -> dict[str, Any]:
        """Read-only anomaly stats for an agent: holds raised by signal
        over a recent window, holds still pending, and the thresholds
        currently in force."""
        return self._call(
            "GET",
            f"/v1/anomaly/{agent_id or self.agent_id}",
            query={"windowHours": str(window_hours)},
        )

    # -- ops metrics ----------------------------------------------------

    def get_metrics(self) -> dict[str, Any]:
        """Read-only ops metrics: decision counts by kind and reason code,
        rate-limit 429s by agent and kind, webhook delivery successes and
        failures by endpoint, approval hold age (oldest pending), and the
        store backend."""
        return self._call("GET", "/v1/metrics")

    def get_metrics_prometheus(self) -> str:
        """Read-only ops metrics in Prometheus exposition format: the same
        counts as :meth:`get_metrics` — decisions by kind and reason code,
        rate-limit 429s by agent and kind, webhook deliveries by endpoint,
        approval hold age, and the store backend — rendered as text/plain
        for a Prometheus / Grafana scrape job. Returns the raw exposition
        text."""
        return self._call_text("GET", "/v1/metrics/prometheus")

    def get_approver_stats(self, window_hours: int = 24) -> dict[str, Any]:
        """Read-only approver activity stats: per-approver approvals,
        denies, quorum contributions, and median time-to-resolve over a
        recent window, busiest first."""
        return self._call(
            "GET",
            "/v1/approvers/stats",
            query={"windowHours": str(window_hours)},
        )

    def get_wallet_balances(self, agent_id: Optional[str] = None) -> dict[str, Any]:
        """Read-only wallet balances: the wallet's RVN balance plus every
        asset balance it holds (nonzero only), so an agent can see what
        the wallet can fund without simulating an intent for each asset.
        All quantities are decimal strings in base units. With agent_id
        both figures are that agent's own ravend wallet (v0.43.0 — the
        agent's wallet, provisioned when it has none — and its wallet
        address inside it, v0.41.0 for RVN, v0.42.0 for assets). Without
        it the read is the default (operator) wallet, which no longer
        includes any agent's activity."""
        query = {"agentId": agent_id} if agent_id else None
        return self._call("GET", "/v1/wallet/balances", query=query)

    def get_wallet_address(self, agent_id: Optional[str] = None) -> dict[str, Any]:
        """Read an agent's stable wallet address (v0.41.0): minted from
        the node on first call and tracked afterwards — the same address
        on every call. Funding checks and fee debiting use this address,
        so one agent cannot spend another's RVN, and since v0.42.0 the
        funding check's asset leg and the mock's transfer debit read
        this address too, so one agent cannot transfer another's assets.
        Since v0.43.0 the address is minted inside the agent's own
        ravend wallet, so submits, funding checks and execution all run
        inside that wallet."""
        agent = agent_id or self.agent_id
        return self._call("GET", f"/v1/wallet/address/{urllib.parse.quote(agent)}")

    def list_tags_for_address(self, address: str) -> dict[str, Any]:
        """List the qualifier tags an address holds (v0.49.0): the
        ``#QUALIFIER`` tags assigned to the address, sorted, empty when
        none. An address holding a tag is allowed to receive restricted
        assets that require it, so this is the check a monitoring agent
        runs before (or after) a restricted transfer. Read-only."""
        return self._call("GET", f"/v1/assets/tags/{urllib.parse.quote(address)}")

    def check_tag(self, address: str, qualifier: str) -> dict[str, Any]:
        """Check whether an address holds one qualifier tag (v0.49.0):
        the gate check for a restricted transfer — ``tagged`` is true
        when the address holds the ``#QUALIFIER`` tag, false otherwise
        (including an unknown address or qualifier). Qualifier names
        are uppercased like asset names. Read-only."""
        query = {"address": address, "qualifier": qualifier}
        return self._call("GET", "/v1/assets/check-tag", query=query)

    def list_addresses_for_tag(self, qualifier: str) -> dict[str, Any]:
        """List the addresses holding one qualifier tag (v0.49.0):
        sorted, empty when no address holds the tag. The qualifier-side
        view of the tag assignments — who is allowed to receive a
        restricted asset requiring this tag. Qualifier names are
        uppercased like asset names. Read-only."""
        return self._call("GET", "/v1/assets/addresses-for-tag", query={"qualifier": qualifier})

    def get_openapi(self) -> dict[str, Any]:
        """Read the API's OpenAPI 3.0.3 contract: every route, decision
        shape, reason code, and error status. Public — no key needed,
        even with auth on. Use it to code against the API instead of
        guessing request shapes."""
        return self._call("GET", "/v1/openapi.json")

    def get_docs(self) -> str:
        """Read the API docs as a human-readable HTML page: every route
        grouped by tag with its parameters, request body and responses,
        plus the decision model and the full reason-code list — the same
        contract as :meth:`get_openapi`, rendered for reading instead of
        parsing. Public — no key needed, even with auth on."""
        return self._call_text("GET", "/v1/docs")

    # -- audit ------------------------------------------------------------

    def get_audit(self, limit: int = 50) -> dict[str, Any]:
        return self._call("GET", "/v1/audit", query={"limit": str(limit)})

    def archive_audit(self, before_ms: Optional[int] = None) -> dict[str, Any]:
        """Archive audit entries older than before_ms (epoch ms) to a JSON
        file with a chain-verification proof, then prune them from the
        live chain (the newest entry is always kept as the chain anchor).
        Omit before_ms to use the server's retention policy
        (RVN_AUDIT_RETENTION_DAYS, default 90 days)."""
        body: Optional[dict[str, Any]] = {"beforeMs": before_ms} if before_ms is not None else None
        return self._call("POST", "/v1/audit/archive", body)

    # -- webhook dead letters -------------------------------------------

    def list_dead_letters(
        self, limit: int = 50, include_resolved: bool = False
    ) -> dict[str, Any]:
        """List webhook dead letters (v0.58.0): deliveries that exhausted
        their retries, persisted with their exact payload for replay.
        Pending newest first; include_resolved also shows letters a
        replay already landed. Read-only."""
        query = {"limit": str(limit)}
        if include_resolved:
            query["includeResolved"] = "true"
        return self._call("GET", "/v1/webhooks/dead-letters", query=query)

    def replay_dead_letter(self, dead_letter_id: str) -> dict[str, Any]:
        """Replay one dead letter (v0.58.0): re-send its stored payload to
        its endpoint. Raises RvnApiError with status 502 when the endpoint
        still refuses (the letter stays pending), 409 when already
        resolved, 404 for an unknown id."""
        return self._call(
            "POST",
            f"/v1/webhooks/dead-letters/{urllib.parse.quote(dead_letter_id)}/replay",
            {},
        )

    def replay_dead_letters(self, limit: int = 50) -> dict[str, Any]:
        """Replay all pending dead letters, oldest first (v0.58.0), at
        most ``limit`` per call. Per-letter results either way — a
        still-down endpoint is reported, not raised."""
        return self._call("POST", "/v1/webhooks/dead-letters/replay", {"limit": limit})


def _parse(payload: str) -> dict[str, Any]:
    parsed = json.loads(payload) if payload else {}
    if not isinstance(parsed, dict):
        raise ValueError(f"unexpected non-object response: {payload!r}")
    return parsed
