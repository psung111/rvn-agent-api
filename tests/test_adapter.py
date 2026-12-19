"""langchain adapter checks: client + LangChain tools against the real API.

    python3 tests/test_adapter.py

Boots the real API as a child process (MOCK_RVN=true, port 3124) and asserts:
  - the stdlib client covers every route (issue / reissue / sub-asset /
    unique / transfer / list / get / simulate / approve / deny / pending /
    policy / presets / audit / wallet)
  - the LangChain tools built on it invoke cleanly: ALLOW, DENY with reason
    codes, hold -> approve -> executed, hold -> deny, 404/409 error shapes
  - simulate has zero side effects (audit entry count unchanged)
  - the audit chain stays valid throughout

Requires langchain-core importable (pip install langchain-core). Nothing
touches the network: the API is localhost-only.
"""

import json
import os
import subprocess
import sys
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
sys.path.insert(0, REPO)

try:
    import langchain_core  # noqa: F401
except ImportError:
    print("FAIL  langchain-core is required: pip install langchain-core")
    sys.exit(1)

from langchain_rvn import RvnApiClient, RvnApiError, get_tools  # noqa: E402

API_PORT = 3124
API = f"http://127.0.0.1:{API_PORT}"
AUTH_PORT = 3125
AUTH_API = f"http://127.0.0.1:{AUTH_PORT}"
OPERATOR_KEY = "rvn_operator-testkey-0123456789abcdef"
AGENT = "lc-agent"
DEST = "RTestDestinationAddress11111111111111"

failures = 0


def check(name, cond, detail=None):
    global failures
    print(f"{'PASS' if cond else 'FAIL'}  {name}")
    if not cond:
        failures += 1
        if detail is not None:
            print("      ", detail)


def boot_api(port=API_PORT, extra_env=None):
    """Boot the API on `port`; extra_env adds env vars (e.g. auth on)."""
    api = f"http://127.0.0.1:{port}"
    child = subprocess.Popen(
        [os.path.join(REPO, "node_modules", ".bin", "tsx"),
         os.path.join(REPO, "src", "server.ts")],
        env={**os.environ, "PORT": str(port), "MOCK_RVN": "true",
             **(extra_env or {})},
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        # tsx spawns a node child: kill the whole group, or the API survives
        # the test and its mock state leaks into the next run.
        start_new_session=True,
    )
    for _ in range(120):
        try:
            with urllib.request.urlopen(f"{api}/v1/health", timeout=2) as resp:
                if resp.status == 200:
                    return child
        except Exception:
            pass
        time.sleep(0.25)
    kill_api(child)
    raise RuntimeError("API did not come up in time")


def kill_api(child):
    import signal
    try:
        os.killpg(os.getpgid(child.pid), signal.SIGTERM)
    except Exception:
        child.kill()


def _raw(method, url, body=None, key=None):
    """Minimal raw request (no client): used for the admin surface, which
    the client deliberately does not wrap."""
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=data, method=method,
                                 headers={"content-type": "application/json"})
    if key is not None:
        req.add_header("authorization", f"Bearer {key}")
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read().decode("utf-8"))


def issue_agent_key(api, agent):
    """Issue a per-agent key through the admin surface (operator key)."""
    status, payload = _raw("POST", f"{api}/v1/admin/api-keys",
                           {"agentId": agent}, key=OPERATOR_KEY)
    assert status == 200, (status, payload)
    return payload["key"]


def main():
    child = boot_api()
    try:
        client = RvnApiClient(API, agent_id=AGENT)

        health = client.health()
        check("health ok, mock node", health.get("ok") is True and health.get("mock") is True, health)

        applied = client.apply_preset("permissive")
        check("apply permissive preset",
              applied.get("preset") == "permissive"
              and applied["policy"]["allowedDestinations"] == ["*"], applied)
        check("policy reads back wildcard",
              client.get_policy()["allowedDestinations"] == ["*"])

        # Per-address asset balances (v0.42.0): the agent can only
        # transfer assets its own wallet address holds, so the coin is
        # issued to the agent's wallet address, then 10 move onward to
        # DEST — the agent-scoped balances below read 90, not 100.
        own_address = client.get_wallet_address()["address"]
        issued = client.issue_asset("LCADAPTER", "100", own_address)
        check("client issue ALLOW with txid",
              issued["decision"]["kind"] == "ALLOW" and bool(issued.get("txid")), issued)

        assets = client.list_assets("LC*")["assets"]
        names = [a["name"] for a in assets]
        check("list_assets finds LCADAPTER", "LCADAPTER" in names, names)
        info = client.get_asset("LCADAPTER")
        check("get_asset returns the issued asset", info.get("name") == "LCADAPTER", info)

        moved = client.transfer_asset("LCADAPTER", "10", DEST)
        check("client transfer ALLOW", moved["decision"]["kind"] == "ALLOW", moved)

        before = client.get_audit()["entries"]
        sim = client.simulate_intent("issue", "LCADAPTER", "20000000", DEST)
        after = client.get_audit()["entries"]
        check("client simulate over-cap DENY",
              sim["decision"]["kind"] == "DENY"
              and "ISSUE_CAP_EXCEEDED" in sim["decision"]["reasonCodes"], sim)
        check("simulate has zero audit side effects", len(before) == len(after),
              (len(before), len(after)))

        # --- LangChain tools ---
        tools = get_tools(client)
        by_name = {t.name: t for t in tools}
        check("43 tools built", len(tools) == 43, sorted(by_name))
        check("tool names cover every route",
              {"issue_asset", "reissue_asset", "issue_subasset", "issue_unique",
               "issue_restricted_asset", "issue_qualifier_asset",
               "freeze_asset_address", "unfreeze_asset_address",
               "add_tag", "remove_tag",
               "transfer_asset", "list_assets", "get_asset", "simulate_intent",
               "approve_intent", "deny_intent", "pending_intents", "list_intents", "get_policy",
               "set_policy", "list_presets", "apply_preset", "preview_policy_change",
               "get_policy_history",
               "rollback_policy", "get_ratelimit",
               "get_anomaly_stats", "get_metrics", "get_metrics_prometheus", "get_approver_stats",
               "get_wallet_balances",
               "get_wallet_address",
               "list_tags_for_address", "check_tag", "list_addresses_for_tag",
               "get_openapi", "get_docs", "get_audit",
               "archive_audit", "list_dead_letters", "replay_dead_letter",
               "replay_dead_letters", "create_wallet"} == set(by_name))
        stats = client.get_ratelimit()
        check("client get_ratelimit: unlimited agent reports limited:false",
              stats.get("limited") is False and stats.get("agentId") == AGENT, stats)
        tool_stats = json.loads(by_name["get_ratelimit"].invoke({}))
        check("tool get_ratelimit reports limited:false",
              tool_stats.get("limited") is False, tool_stats)
        anom = client.get_anomaly_stats()
        check("client get_anomaly_stats: fresh agent reports zero holds, default thresholds",
              anom.get("anomalyHolds") == 0
              and anom.get("thresholds", {}).get("qtyMultiple") == 10
              and anom.get("agentId") == AGENT, anom)
        tool_anom = json.loads(by_name["get_anomaly_stats"].invoke({}))
        check("tool get_anomaly_stats reports zero holds",
              tool_anom.get("anomalyHolds") == 0
              and tool_anom.get("bySignal") == {"QTY_OUTLIER": 0,
                                                 "FIRST_SEEN_DESTINATION_BURST": 0},
              tool_anom)
        # Policy history + rollback (v0.35.0): the permissive preset apply
        # above is the agent's first own policy, so the next set archives it.
        base = client.get_policy()
        hist0 = client.get_policy_history()
        check("client get_policy_history: empty before any replacement",
              hist0.get("versions") == [] and hist0.get("agentId") == AGENT, hist0)
        client.set_policy({**base, "maxIssueQtyBaseUnits": "777"})
        hist = client.get_policy_history()
        check("client get_policy_history: one superseded version, source put",
              len(hist.get("versions", [])) == 1
              and hist["versions"][0]["policy"]["maxIssueQtyBaseUnits"] == "10000000"
              and hist["versions"][0]["replacedBy"] == "put", hist)
        vid = hist["versions"][0]["versionId"]
        tool_hist = json.loads(by_name["get_policy_history"].invoke({}))
        check("tool get_policy_history matches the client shape",
              len(tool_hist.get("versions", [])) == 1
              and tool_hist["versions"][0]["versionId"] == vid, tool_hist)
        rolled = client.rollback_policy(vid)
        check("client rollback_policy restores the version",
              rolled.get("policy", {}).get("maxIssueQtyBaseUnits") == "10000000"
              and rolled.get("restoredFrom") == vid, rolled)
        check("policy reads back the restored one",
              client.get_policy()["maxIssueQtyBaseUnits"] == "10000000")
        tool_rb = json.loads(by_name["rollback_policy"].invoke({"version_id": vid}))
        check("tool rollback_policy restores the same version again",
              tool_rb.get("policy", {}).get("maxIssueQtyBaseUnits") == "10000000", tool_rb)
        metrics = client.get_metrics()
        check("client get_metrics: decisions counted, memory store, chain valid",
              metrics.get("store") == "memory"
              and metrics.get("audit", {}).get("chainValid") is True
              and metrics.get("decisions", {}).get("total", 0) >= 1
              and metrics.get("decisions", {}).get("byKind", {}).get("ALLOW", 0) >= 1,
              metrics)
        tool_metrics = json.loads(by_name["get_metrics"].invoke({}))
        check("tool get_metrics matches the client shape",
              tool_metrics.get("decisions", {}).get("total") ==
              metrics.get("decisions", {}).get("total")
              and tool_metrics.get("store") == "memory", tool_metrics)
        prom = client.get_metrics_prometheus()
        check("client get_metrics_prometheus: exposition text with the same counts",
              isinstance(prom, str)
              and "# TYPE rvn_agent_api_decisions gauge" in prom
              and 'rvn_agent_api_decisions{kind="ALLOW"}' in prom
              and f'rvn_agent_api_audit_entries {metrics["audit"]["entries"]}' in prom
              and 'rvn_agent_api_info{store="memory"} 1' in prom,
              prom[:300])
        tool_prom = by_name["get_metrics_prometheus"].invoke({})
        check("tool get_metrics_prometheus returns the same exposition text",
              tool_prom == prom, tool_prom[:200])
        appr = client.get_approver_stats()
        check("client get_approver_stats: window, totals, approver rows",
              appr.get("windowHours") == 24
              and appr.get("totals", {}).get("approvers") == len(appr.get("approvers", []))
              and appr.get("totals", {}).get("total") ==
              sum(a["total"] for a in appr.get("approvers", []))
              and all(a["total"] == a["approvals"] + a["denies"]
                      for a in appr.get("approvers", [])),
              appr)
        tool_appr = json.loads(by_name["get_approver_stats"].invoke({"window_hours": 168}))
        check("tool get_approver_stats: 168h window shape",
              tool_appr.get("windowHours") == 168
              and tool_appr.get("totals", {}).get("total", 0) >=
              appr.get("totals", {}).get("total", 0),
              tool_appr)
        # Policy change impact preview (v0.65.0): the agent has ALLOW
        # intents on record; a cap below them previews ALLOW->DENY, and
        # the live policy is untouched.
        live_policy = client.get_policy()
        preview = client.preview_policy_change(
            policy={**live_policy, "maxIssueQtyBaseUnits": "1"})
        check("client preview_policy_change: tightened cap flips ALLOWs to DENY",
              preview.get("agentId") == AGENT
              and preview.get("evaluated", 0) >= 1
              and preview.get("transitions", {}).get("ALLOW->DENY", 0) >= 1
              and preview.get("changed", 0) >= 1
              and preview.get("proposedPolicy", {}).get("maxIssueQtyBaseUnits") == "1",
              preview)
        check("preview left the live policy untouched",
              client.get_policy()["maxIssueQtyBaseUnits"]
              == live_policy["maxIssueQtyBaseUnits"])
        tool_preview = json.loads(by_name["preview_policy_change"].invoke(
            {"preset": "permissive"}))
        check("tool preview_policy_change: preset shape",
              tool_preview.get("agentId") == AGENT
              and "transitions" in tool_preview
              and isinstance(tool_preview.get("changes"), list),
              tool_preview)
        tool_preview_bad = json.loads(by_name["preview_policy_change"].invoke({}))
        check("tool preview_policy_change: neither policy nor preset errors",
              tool_preview_bad.get("status") == 400, tool_preview_bad)
        balances = client.get_wallet_balances(AGENT)
        check("client get_wallet_balances: agent RVN below the 1,000,000 start, issued coins listed",
              balances.get("rvnBaseUnits", "").isdigit()
              and int(balances["rvnBaseUnits"]) < 1_000_000 * 10**8
              and any(a.get("name") == "LCADAPTER"
                      and a.get("balanceBaseUnits") == "90"
                      for a in balances.get("assets", [])),
              balances)
        tool_balances = json.loads(by_name["get_wallet_balances"].invoke({"agent_id": AGENT}))
        check("tool get_wallet_balances matches the client shape",
              tool_balances.get("rvnBaseUnits") == balances.get("rvnBaseUnits")
              and tool_balances.get("assets") == balances.get("assets"),
              tool_balances)
        address = client.get_wallet_address()
        check("client get_wallet_address: stable address for the calling agent",
              address.get("agentId") == AGENT
              and isinstance(address.get("address"), str)
              and len(address["address"]) > 0,
              address)
        tool_address = json.loads(by_name["get_wallet_address"].invoke({}))
        check("tool get_wallet_address matches the client shape",
              tool_address.get("address") == address.get("address")
              and tool_address.get("agentId") == AGENT,
              tool_address)
        spec = client.get_openapi()
        check("client get_openapi: OpenAPI 3.0.3 contract with every route",
              spec.get("openapi") == "3.0.3"
              and "/v1/assets/issue" in spec.get("paths", {})
              and "/v1/openapi.json" in spec.get("paths", {})
              and "Decision" in spec.get("components", {}).get("schemas", {}),
              sorted(spec.get("paths", {}).keys()))
        tool_spec = json.loads(by_name["get_openapi"].invoke({}))
        check("tool get_openapi matches the client shape",
              tool_spec.get("openapi") == "3.0.3"
              and tool_spec.get("info", {}).get("version") == spec.get("info", {}).get("version"),
              tool_spec.get("info"))
        docs = client.get_docs()
        check("client get_docs: HTML docs page at the package version",
              docs.startswith("<!DOCTYPE html>")
              and f"rvn-agent-api {spec.get('info', {}).get('version')} — API docs" in docs
              and "/v1/assets/issue" in docs
              and "/v1/docs" in docs
              and "<h2>Decision model</h2>" in docs,
              docs[:200])
        tool_docs = by_name["get_docs"].invoke({})
        check("tool get_docs returns the same docs page",
              tool_docs.startswith("<!DOCTYPE html>")
              and "/v1/openapi.json" in tool_docs,
              tool_docs[:200])

        tool_issue = json.loads(by_name["issue_asset"].invoke(
            {"name": "TOOLCOIN", "qty": "50", "to_address": DEST}))
        check("tool issue ALLOW", tool_issue["decision"]["kind"] == "ALLOW", tool_issue)

        tool_sim = json.loads(by_name["simulate_intent"].invoke(
            {"op": "issue", "asset_name": "TOOLCOIN", "qty": "20000000",
             "destination": DEST}))
        check("tool simulate DENY", tool_sim["decision"]["kind"] == "DENY", tool_sim)

        hold = json.loads(by_name["issue_asset"].invoke(
            {"name": "HOLDCOIN", "qty": "2000000", "to_address": DEST}))
        check("tool issue above threshold held",
              hold["decision"]["kind"] == "REQUIRE_APPROVAL", hold)
        hold_id = hold["intent"]["id"]
        pending = json.loads(by_name["pending_intents"].invoke({}))["pending"]
        check("pending lists the held intent",
              any(p["intent"]["id"] == hold_id for p in pending),
              [p["intent"]["id"] for p in pending])

        approved = json.loads(by_name["approve_intent"].invoke(
            {"intent_id": hold_id}))
        check("tool approve executes held intent", bool(approved.get("txid")), approved)
        pending = json.loads(by_name["pending_intents"].invoke({}))["pending"]
        check("approved intent leaves pending",
              all(p["intent"]["id"] != hold_id for p in pending))
        again = json.loads(by_name["approve_intent"].invoke({"intent_id": hold_id}))
        check("re-approve is a 409 error", again.get("status") == 409, again)

        hold2 = json.loads(by_name["issue_asset"].invoke(
            {"name": "DENYCOIN", "qty": "2000000", "to_address": DEST}))
        denied = json.loads(by_name["deny_intent"].invoke(
            {"intent_id": hold2["intent"]["id"]}))
        check("tool deny marks intent denied", denied.get("denied") is True, denied)

        unknown = json.loads(by_name["approve_intent"].invoke(
            {"intent_id": "no-such-intent"}))
        check("approve unknown intent is a 404 error", unknown.get("status") == 404, unknown)

        presets = json.loads(by_name["list_presets"].invoke({}))["presets"]
        check("tool list_presets returns 3 presets", len(presets) == 3,
              [p.get("id") for p in presets])

        policy = json.loads(by_name["get_policy"].invoke({}))
        policy["decisionTtlSeconds"] = 120
        updated = json.loads(by_name["set_policy"].invoke(
            {"policy_json": json.dumps(policy)}))
        check("tool set_policy round-trips",
              updated["policy"]["decisionTtlSeconds"] == 120, updated)

        wallet = json.loads(by_name["create_wallet"].invoke({}))
        check("tool create_wallet returns an address", bool(wallet.get("address")), wallet)

        # --- remaining kinds through the client ---
        reissued = client.reissue_asset("LCADAPTER", "50", DEST)
        check("client reissue ALLOW", reissued["decision"]["kind"] == "ALLOW", reissued)
        sub = client.issue_subasset("LCADAPTER/SUB", "25", DEST)
        check("client sub-asset ALLOW", sub["decision"]["kind"] == "ALLOW", sub)
        unique = client.issue_unique("LCADAPTER#TAG001", DEST)
        check("client unique ALLOW", unique["decision"]["kind"] == "ALLOW", unique)

        # Freeze (v0.47.0): the permissive preset's pattern rejects `$`,
        # so the agent opts in with a pattern that permits one leading
        # `$` (and `#`, for the v0.50.0 tag verbs below) before any
        # freeze can ALLOW.
        frz_policy = client.get_policy()
        frz_policy["assetNamePattern"] = "^[#\\$]?[A-Z0-9._]{3,30}$"
        client.set_policy(frz_policy)
        frz_issued = client.issue_asset("$LCFRZ", "100", own_address)
        check("client issue restricted asset ALLOW",
              frz_issued["decision"]["kind"] == "ALLOW", frz_issued)
        frozen = client.freeze_asset_address("$LCFRZ", DEST)
        check("client freeze ALLOW with txid",
              frozen["decision"]["kind"] == "ALLOW" and bool(frozen.get("txid")), frozen)
        try:
            client.freeze_asset_address("$LCFRZ", DEST)
            check("client second freeze raises 502", False, "no error raised")
        except RvnApiError as err:
            check("client second freeze raises 502 (already frozen)",
                  err.status == 502 and "already frozen" in err.message, err)
        tool_frozen = json.loads(by_name["freeze_asset_address"].invoke(
            {"name": "$LCFRZ", "address": own_address}))
        check("tool freeze ALLOW with txid",
              tool_frozen["decision"]["kind"] == "ALLOW"
              and bool(tool_frozen.get("txid")), tool_frozen)
        frz_sim = client.simulate_intent("freeze", "$LCFRZ", "1", DEST)
        check("client simulate op:freeze ALLOW with RVN funding",
              frz_sim["decision"]["kind"] == "ALLOW"
              and frz_sim.get("funding", {}).get("asset") == "RVN", frz_sim)

        # Unfreeze (v0.48.0): the mirror of freeze — DEST and own_address
        # were both frozen above, so both unfreeze cleanly; a second
        # unfreeze of the same address is a 502 ("not frozen").
        unfrozen = client.unfreeze_asset_address("$LCFRZ", DEST)
        check("client unfreeze ALLOW with txid",
              unfrozen["decision"]["kind"] == "ALLOW" and bool(unfrozen.get("txid")), unfrozen)
        try:
            client.unfreeze_asset_address("$LCFRZ", DEST)
            check("client second unfreeze raises 502", False, "no error raised")
        except RvnApiError as err:
            check("client second unfreeze raises 502 (not frozen)",
                  err.status == 502 and "not frozen" in err.message, err)
        tool_unfrozen = json.loads(by_name["unfreeze_asset_address"].invoke(
            {"name": "$LCFRZ", "address": own_address}))
        check("tool unfreeze ALLOW with txid",
              tool_unfrozen["decision"]["kind"] == "ALLOW"
              and bool(tool_unfrozen.get("txid")), tool_unfrozen)
        unfrz_sim = client.simulate_intent("unfreeze", "$LCFRZ", "1", DEST)
        check("client simulate op:unfreeze ALLOW with RVN funding",
              unfrz_sim["decision"]["kind"] == "ALLOW"
              and unfrz_sim.get("funding", {}).get("asset") == "RVN", unfrz_sim)

        # Tag assignment (v0.50.0): addtag / removetag through the
        # policy engine — DEST gains #KYC, then loses it; a second
        # add (or remove) of the same tag is a 502. The qualifier must
        # be issued first (v0.56.0): the mock enforces qualifier
        # existence on addtag / removetag now.
        qual = client.issue_qualifier_asset("#KYC", "100", own_address)
        check("client issue_qualifier_asset ALLOW with txid (for tag assignment)",
              qual["decision"]["kind"] == "ALLOW" and bool(qual.get("txid")), qual)
        tagged = client.add_tag("#KYC", DEST)
        check("client add_tag ALLOW with txid",
              tagged["decision"]["kind"] == "ALLOW" and bool(tagged.get("txid")), tagged)
        try:
            client.add_tag("#KYC", DEST)
            check("client second add_tag raises 502", False, "no error raised")
        except RvnApiError as err:
            check("client second add_tag raises 502 (already has tag)",
                  err.status == 502 and "already has tag" in err.message, err)
        tool_tagged = json.loads(by_name["add_tag"].invoke(
            {"qualifier": "#KYC", "address": own_address}))
        check("tool add_tag ALLOW with txid",
              tool_tagged["decision"]["kind"] == "ALLOW"
              and bool(tool_tagged.get("txid")), tool_tagged)
        add_sim = client.simulate_intent("addtag", "#KYC", "1", DEST)
        check("client simulate op:addtag ALLOW with RVN funding",
              add_sim["decision"]["kind"] == "ALLOW"
              and add_sim.get("funding", {}).get("asset") == "RVN", add_sim)
        untagged = client.remove_tag("#KYC", DEST)
        check("client remove_tag ALLOW with txid",
              untagged["decision"]["kind"] == "ALLOW" and bool(untagged.get("txid")), untagged)
        try:
            client.remove_tag("#KYC", DEST)
            check("client second remove_tag raises 502", False, "no error raised")
        except RvnApiError as err:
            check("client second remove_tag raises 502 (does not have tag)",
                  err.status == 502 and "does not have tag" in err.message, err)
        tool_untagged = json.loads(by_name["remove_tag"].invoke(
            {"qualifier": "#KYC", "address": own_address}))
        check("tool remove_tag ALLOW with txid",
              tool_untagged["decision"]["kind"] == "ALLOW"
              and bool(tool_untagged.get("txid")), tool_untagged)
        rm_sim = client.simulate_intent("removetag", "#KYC", "1", DEST)
        check("client simulate op:removetag ALLOW with RVN funding",
              rm_sim["decision"]["kind"] == "ALLOW"
              and rm_sim.get("funding", {}).get("asset") == "RVN", rm_sim)

        # Restricted issuance (v0.55.0): the $-prefixed asset comes into
        # being through the policy-gated flow with its verifier string,
        # so it can then be frozen; a second issue of the same name is
        # a 502. The $ pattern from the freeze section above is still
        # in force. The tool takes the verifier as a plain argument.
        rstr = client.issue_restricted_asset(
            "$LCRST", "100", own_address, verifier_string="#KYC")
        check("client issue_restricted_asset ALLOW with txid",
              rstr["decision"]["kind"] == "ALLOW" and bool(rstr.get("txid")), rstr)
        rstr_info = client.get_asset("$LCRST")
        check("client get_asset shows the verifier string",
              rstr_info.get("verifierString") == "#KYC", rstr_info)
        try:
            client.issue_restricted_asset("$LCRST", "100", own_address)
            check("client second restricted issue raises 502", False, "no error raised")
        except RvnApiError as err:
            check("client second restricted issue raises 502 (already exists)",
                  err.status == 502 and "already exists" in err.message, err)
        tool_rstr = json.loads(by_name["issue_restricted_asset"].invoke(
            {"name": "$LCRST2", "qty": "100", "to_address": own_address,
             "verifier_string": "#KYC & #ACCREDITED"}))
        check("tool issue_restricted_asset ALLOW with txid",
              tool_rstr["decision"]["kind"] == "ALLOW"
              and bool(tool_rstr.get("txid")), tool_rstr)
        rstr_sim = client.simulate_intent("restricted", "$LCRST3", "100", DEST,
                                          verifier_string="#KYC")
        check("client simulate op:restricted ALLOW with the 100 RVN fee",
              rstr_sim["decision"]["kind"] == "ALLOW"
              and rstr_sim.get("funding", {}).get("requiredBaseUnits") == "10000005000",
              rstr_sim)

        # Qualifier issuance (v0.56.0): the #-prefixed asset comes into
        # being through the policy-gated flow, so it can then be assigned
        # with add_tag; a second issue of the same name is a 502. The #
        # pattern from the freeze section above is still in force. The
        # tool takes the extra params as plain arguments.
        qual2 = client.issue_qualifier_asset(
            "#LCQUAL", "100", own_address, units=2, ipfs_hash="QmLC")
        check("client issue_qualifier_asset ALLOW with txid",
              qual2["decision"]["kind"] == "ALLOW" and bool(qual2.get("txid")), qual2)
        qual_info = client.get_asset("#LCQUAL")
        check("client get_asset shows the qualifier (units, ipfs)",
              qual_info.get("units") == 2 and qual_info.get("ipfsHash") == "QmLC",
              qual_info)
        try:
            client.issue_qualifier_asset("#LCQUAL", "100", own_address)
            check("client second qualifier issue raises 502", False, "no error raised")
        except RvnApiError as err:
            check("client second qualifier issue raises 502 (already exists)",
                  err.status == 502 and "already exists" in err.message, err)
        tool_qual = json.loads(by_name["issue_qualifier_asset"].invoke(
            {"name": "#LCQUAL2", "qty": "100", "to_address": own_address}))
        check("tool issue_qualifier_asset ALLOW with txid",
              tool_qual["decision"]["kind"] == "ALLOW"
              and bool(tool_qual.get("txid")), tool_qual)
        qual_sim = client.simulate_intent("qualifier", "#LCQUAL3", "100", DEST)
        check("client simulate op:qualifier ALLOW with the 1000 RVN fee",
              qual_sim["decision"]["kind"] == "ALLOW"
              and qual_sim.get("funding", {}).get("requiredBaseUnits") == "100000005000",
              qual_sim)

        # Restricted-transfer tag enforcement (v0.57.0): $LCRST requires
        # #KYC; DEST does not hold it (removed above), own_address gets
        # it back — the untagged transfer DENYs with a tagCheck object
        # through client, tool, and simulate; the tagged one executes.
        retagged = client.add_tag("#KYC", own_address)
        check("client add_tag #KYC back to own address ALLOWs",
              retagged["decision"]["kind"] == "ALLOW", retagged)
        rt_miss = client.transfer_asset("$LCRST", "10", DEST)
        check("client restricted transfer to untagged DENYs with tagCheck",
              rt_miss["decision"]["kind"] == "DENY"
              and "DESTINATION_MISSING_QUALIFIER_TAG" in rt_miss["decision"]["reasonCodes"]
              and rt_miss.get("tagCheck", {}).get("satisfied") is False, rt_miss)
        tool_rt = json.loads(by_name["transfer_asset"].invoke(
            {"asset_name": "$LCRST", "qty": "10", "destination": own_address}))
        check("tool restricted transfer to tagged ALLOW with txid",
              tool_rt["decision"]["kind"] == "ALLOW" and bool(tool_rt.get("txid")), tool_rt)
        rt_sim = client.simulate_intent("transfer", "$LCRST", "10", DEST)
        check("client simulate restricted transfer to untagged DENYs with tagCheck",
              rt_sim["decision"]["kind"] == "DENY"
              and rt_sim.get("tagCheck", {}).get("satisfied") is False, rt_sim)

        # Tag checks (v0.49.0): #KYC was assigned to DEST and removed
        # above, so DEST reads empty / false again; own_address holds
        # #KYC again (restricted-transfer section) — client + tool
        # shapes on the live API, read-only.
        tags = client.list_tags_for_address(DEST)
        check("client list_tags_for_address: empty list for a fresh address",
              tags.get("address") == DEST and tags.get("tags") == [], tags)
        tag_check = client.check_tag(DEST, "#kyc")
        check("client check_tag: tagged:false, qualifier uppercased",
              tag_check.get("address") == DEST
              and tag_check.get("qualifier") == "#KYC"
              and tag_check.get("tagged") is False, tag_check)
        holders = client.list_addresses_for_tag("#KYC")
        check("client list_addresses_for_tag: own address holds #KYC",
              holders.get("qualifier") == "#KYC"
              and holders.get("addresses") == [own_address], holders)
        tool_tags = json.loads(by_name["list_tags_for_address"].invoke({"address": DEST}))
        check("tool list_tags_for_address: empty list",
              tool_tags.get("address") == DEST and tool_tags.get("tags") == [], tool_tags)
        tool_check = json.loads(by_name["check_tag"].invoke(
            {"address": DEST, "qualifier": "#KYC"}))
        check("tool check_tag: tagged:false",
              tool_check.get("tagged") is False
              and tool_check.get("qualifier") == "#KYC", tool_check)
        tool_holders = json.loads(by_name["list_addresses_for_tag"].invoke(
            {"qualifier": "#KYC"}))
        check("tool list_addresses_for_tag: own address holds #KYC",
              tool_holders.get("addresses") == [own_address], tool_holders)

        audit = json.loads(by_name["get_audit"].invoke({}))
        check("audit chain valid at end", audit.get("chainValid") is True, audit)

        # archive_audit: an ancient cutoff archives nothing and writes no
        # file; the client + tool shapes are exercised without pruning.
        arch_none = client.archive_audit(before_ms=1)
        check("client archive_audit with an ancient cutoff archives nothing",
              arch_none.get("archived") is False and arch_none.get("entries") == 0,
              arch_none)
        tool_arch_none = json.loads(by_name["archive_audit"].invoke({"before_ms": 1}))
        check("tool archive_audit with an ancient cutoff archives nothing",
              tool_arch_none.get("archived") is False
              and tool_arch_none.get("entries") == 0, tool_arch_none)
        # Webhook dead letters (v0.58.0): no webhook is configured on this
        # API, so the list is empty and batch replay is a no-op; the
        # down-receiver recovery flow is in demo/dead-letter-test.ts.
        dead = client.list_dead_letters()
        check("client list_dead_letters: empty pending shape",
              dead.get("deadLetters") == [] and dead.get("pending") == 0, dead)
        tool_dead = json.loads(by_name["list_dead_letters"].invoke({}))
        check("tool list_dead_letters matches the client shape",
              tool_dead.get("deadLetters") == [] and tool_dead.get("pending") == 0,
              tool_dead)
        batch = client.replay_dead_letters()
        check("client replay_dead_letters: no-op batch",
              batch.get("attempted") == 0 and batch.get("delivered") == 0
              and batch.get("failed") == 0, batch)
        tool_batch = json.loads(by_name["replay_dead_letters"].invoke({}))
        check("tool replay_dead_letters: no-op batch",
              tool_batch.get("attempted") == 0, tool_batch)
        try:
            client.replay_dead_letter("no-such-letter")
            check("client replay_dead_letter unknown id raises 404", False)
        except RvnApiError as err:
            check("client replay_dead_letter unknown id raises 404",
                  err.status == 404, err)
        tool_unknown = json.loads(
            by_name["replay_dead_letter"].invoke({"dead_letter_id": "no-such-letter"}))
        check("tool replay_dead_letter unknown id is an error object",
              tool_unknown.get("status") == 404, tool_unknown)
        # Intent history (v0.59.0): this session submitted intents for
        # AGENT, so the history is non-empty and decision-filterable.
        hist = client.list_intents(agent_id=AGENT)
        check("client list_intents: agent history with stored decisions",
              hist.get("count", 0) > 0
              and hist["count"] == len(hist["intents"])
              and all(r["intent"]["agentId"] == AGENT
                      and r["decision"]["intentId"] == r["intent"]["id"]
                      for r in hist["intents"]), hist.get("count"))
        hist_allow = client.list_intents(agent_id=AGENT, decision="ALLOW", limit=5)
        check("client list_intents: decision filter + limit",
              hist_allow.get("count", 99) <= 5
              and all(r["decision"]["kind"] == "ALLOW"
                      for r in hist_allow["intents"]), hist_allow.get("count"))
        tool_hist = json.loads(by_name["list_intents"].invoke(
            {"agent_id": AGENT, "kind": "issue_asset"}))
        check("tool list_intents: kind filter shape",
              tool_hist.get("count", 0) > 0
              and all(r["intent"]["kind"] == "issue_asset"
                      for r in tool_hist["intents"]), tool_hist.get("count"))
        try:
            client.list_intents(kind="bogus")
            check("client list_intents unknown kind raises 400", False)
        except RvnApiError as err:
            check("client list_intents unknown kind raises 400",
                  err.status == 400, err)
        tool_hist_bad = json.loads(
            by_name["list_intents"].invoke({"decision": "MAYBE"}))
        check("tool list_intents unknown decision is an error object",
              tool_hist_bad.get("status") == 400, tool_hist_bad)
        # --- API-key auth passthrough (v0.30.0) ---
        # A second, auth-on API: the client must send its key as a Bearer
        # token, or every gated route raises RvnApiError(401).
        auth_child = boot_api(AUTH_PORT, {"RVN_AUTH_ENABLED": "true",
                                          "RVN_OPERATOR_API_KEY": OPERATOR_KEY})
        try:
            no_key = RvnApiClient(AUTH_API, agent_id=AGENT)
            check("auth-on health stays open without a key",
                  no_key.health().get("ok") is True)
            try:
                no_key.list_assets()
                check("keyless client list_assets raises 401", False)
            except RvnApiError as err:
                check("keyless client list_assets raises 401", err.status == 401, err)
            try:
                RvnApiClient(AUTH_API, agent_id=AGENT,
                             api_key="rvn_00000000000000000000000000000000").list_assets()
                check("wrong-key client raises 401", False)
            except RvnApiError as err:
                check("wrong-key client raises 401", err.status == 401, err)

            agent_key = issue_agent_key(AUTH_API, AGENT)
            keyed = RvnApiClient(AUTH_API, agent_id=AGENT, api_key=agent_key)
            keyed.apply_preset("permissive")
            issued_auth = keyed.issue_asset("AUTHCOIN", "100", DEST)
            check("keyed client issue ALLOWs on the auth-on API",
                  issued_auth["decision"]["kind"] == "ALLOW", issued_auth)
            mismatch = keyed.issue_asset("AUTHCOIN", "100", DEST,
                                         agent_id="other-agent")
            check("keyed client acting as another agent gets a 403 payload",
                  "error" in mismatch and "decision" not in mismatch, mismatch)

            # The RVN_API_KEY env var is the fallback when no api_key arg
            # is passed; an explicit argument wins over the env var.
            os.environ["RVN_API_KEY"] = agent_key
            try:
                env_client = RvnApiClient(AUTH_API, agent_id=AGENT)
                env_issue = env_client.issue_asset("AUTHENV", "10", DEST)
                check("client picks up RVN_API_KEY from the environment",
                      env_issue["decision"]["kind"] == "ALLOW", env_issue)
                override = RvnApiClient(
                    AUTH_API, agent_id=AGENT,
                    api_key="rvn_00000000000000000000000000000000")
                try:
                    override.list_assets()
                    check("explicit api_key beats a wrong env key (401)", False)
                except RvnApiError as err:
                    check("explicit api_key beats a wrong env key (401)",
                          err.status == 401, err)
            finally:
                del os.environ["RVN_API_KEY"]

            auth_tools = get_tools(keyed)
            auth_by_name = {t.name: t for t in auth_tools}
            tool_auth_issue = json.loads(auth_by_name["issue_asset"].invoke(
                {"name": "AUTHTOOL", "qty": "50", "to_address": DEST}))
            check("tool issue ALLOWs through the keyed client",
                  tool_auth_issue["decision"]["kind"] == "ALLOW", tool_auth_issue)
            tool_no_key = json.loads(
                get_tools(no_key)[0].invoke(
                    {"name": "AUTHNOKEY", "qty": "50", "to_address": DEST}))
            check("tool without a key returns a 401 error object",
                  tool_no_key.get("status") == 401, tool_no_key)
            auth_audit = keyed.get_audit()
            check("auth-on audit chain valid", auth_audit.get("chainValid") is True,
                  auth_audit)
        finally:
            kill_api(auth_child)
    finally:
        kill_api(child)

    print(f"\n{'ALL GREEN' if failures == 0 else f'{failures} FAILURES'}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
