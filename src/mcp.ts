/**
 * MCP server (stdio) for rvn-agent-api — complete.
 *
 * Exposes the policy-gated operations as MCP tools so AI agents (Claude,
 * Cursor, etc.) can call them natively instead of raw REST:
 *
 *   - issue_asset      -> POST /v1/assets/issue
 *   - issue_subasset   -> POST /v1/assets/issue-subasset
 *   - issue_unique     -> POST /v1/assets/issue-unique
 *   - issue_restricted_asset -> POST /v1/assets/issue-restricted
 *   - issue_qualifier_asset -> POST /v1/assets/issue-qualifier
 *   - freeze_asset_address -> POST /v1/assets/freeze
 *   - unfreeze_asset_address -> POST /v1/assets/unfreeze
 *   - add_tag              -> POST /v1/assets/add-tag
 *   - remove_tag           -> POST /v1/assets/remove-tag
 *   - reissue_asset    -> POST /v1/assets/reissue
 *   - transfer_asset   -> POST /v1/assets/transfer
 *   - simulate_intent  -> POST /v1/intents/simulate (dry run, no side effects)
 *   - approve_intent   -> POST /v1/intents/:id/approve
 *   - deny_intent      -> POST /v1/intents/:id/deny
 *   - pending_intents  -> GET  /v1/intents/pending
 *   - list_intents     -> GET  /v1/intents (intent history query)
 *   - list_assets      -> GET  /v1/assets
 *   - get_audit        -> GET  /v1/audit (chain validity + entries)
 *   - get_policy       -> GET  /v1/policies/:agentId
 *   - set_policy       -> PUT  /v1/policies/:agentId
 *   - list_presets     -> GET  /v1/policies/presets
 *   - apply_preset     -> POST /v1/policies/:agentId/preset
 *   - preview_policy_change -> POST /v1/policies/:agentId/preview
 *   - get_ratelimit    -> GET  /v1/ratelimit/:agentId
 *   - get_anomaly_stats -> GET /v1/anomaly/:agentId
 *   - get_metrics      -> GET  /v1/metrics
 *   - get_metrics_prometheus -> GET /v1/metrics/prometheus (Prometheus exposition text)
 *   - get_approver_stats -> GET /v1/approvers/stats (per-approver activity over a window)
 *   - get_wallet_balances -> GET /v1/wallet/balances
 *   - get_wallet_address -> GET /v1/wallet/address/:agentId
 *   - list_tags_for_address -> GET /v1/assets/tags/:address
 *   - check_tag -> GET /v1/assets/check-tag
 *   - list_addresses_for_tag -> GET /v1/assets/addresses-for-tag
 *   - archive_audit    -> POST /v1/audit/archive
 *   - list_dead_letters -> GET /v1/webhooks/dead-letters
 *   - replay_dead_letter -> POST /v1/webhooks/dead-letters/:id/replay
 *   - replay_dead_letters -> POST /v1/webhooks/dead-letters/replay
 *   - get_openapi      -> GET  /v1/openapi.json (the machine-readable contract)
 *   - get_docs         -> GET  /v1/docs (the human-readable docs page, HTML)
 *
 * The MCP server is only a transport: the REST API stays the single
 * enforcement point — every tool call runs through the policy engine and the
 * hash-chained audit exactly as a REST call would.
 *
 * Wire it into a client config:
 *
 *   "rvn-agent-api": {
 *     "command": "pnpm",
 *     "args": ["--dir", "/path/to/rvn-agent-api", "mcp"],
 *     "env": {
 *       "RVN_API_URL": "http://127.0.0.1:3001",
 *       "RVN_API_KEY": "rvn_<key issued for the agent>"
 *     }
 *   }
 *
 * Auth (v0.30.0): when the API runs with auth on, the MCP server must
 * present a key or every tool call 401s. Set `RVN_API_KEY` to an issued
 * per-agent key (or the operator key) and it is sent as
 * `Authorization: Bearer <key>` on every request. Without it, the server
 * still starts — auth-off APIs work as before — but an auth-on API
 * answers 401 and the tools surface that as an error. The key is never
 * logged. A 401 from the API surfaces as isError on every tool, so a
 * missing or revoked key is loud instead of a silent success-shaped
 * payload.
 *
 * Protocol: JSON-RPC 2.0 over newline-delimited stdio (the stdio framing the
 * MCP TypeScript SDK uses). Speaks initialize / tools/list / tools/call /
 * ping; everything else answers -32601 (method not found).
 */

const API = process.env.RVN_API_URL ?? 'http://127.0.0.1:3001';
/** Per-agent (or operator) API key, sent as a Bearer token when set. */
const API_KEY = process.env.RVN_API_KEY ?? '';
const PROTOCOL_VERSION = '2024-11-05';

const log = (...args: unknown[]) => console.error('[mcp]', ...args);

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
}

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const TOOLS: ToolDef[] = [
  {
    name: 'issue_asset',
    description:
      'Issue a new Ravencoin asset through the policy engine. Returns the policy decision (ALLOW/DENY/REQUIRE_APPROVAL) and, when executed, the txid. Nothing touches chain: the node is a mock unless RVN is wired live. Funding gate: a policy ALLOW the wallet cannot fund (too little RVN for the 500 RVN issuance fee) is refused with a 403 DENY (INSUFFICIENT_RVN_BALANCE) instead of executing. IPFS metadata gate: when a gateway is configured, a policy ALLOW whose ipfsHash does not resolve through it (or whose fetched content misses expectedSha256) is refused with a 403 DENY (IPFS_METADATA_UNRESOLVABLE / IPFS_METADATA_MISMATCH) instead of minting against a dead hash.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Asset name, e.g. DEMOCOIN' },
        qty: { type: 'string', description: 'Quantity in base units (decimal string)' },
        toAddress: { type: 'string', description: 'Destination address' },
        agentId: { type: 'string', description: 'Agent identity (default: agent-1)' },
        units: { type: 'number', description: 'Decimal places (default 0)' },
        reissuable: { type: 'boolean', description: 'Whether the asset can be reissued (default true)' },
        ipfsHash: { type: 'string', description: 'Optional IPFS/Txid hash attached to the asset' },
        expectedSha256: { type: 'string', description: 'Optional expected SHA-256 hex (64 chars) of the content ipfsHash should resolve to' },
      },
      required: ['name', 'qty', 'toAddress'],
    },
  },
  {
    name: 'issue_subasset',
    description:
      'Issue a sub-asset under an existing parent Ravencoin asset through the policy engine ' +
      '(POST /v1/assets/issue-subasset). The name is PARENT/SUB (nested PARENT/CHILD/GRAND works ' +
      'when the immediate parent exists); policy treats it like an issue — same per-op cap, 24h ' +
      'issue budget, approval threshold, and destination allowlist — with the asset-name pattern ' +
      'applied to every slash-separated segment. Fails on an unknown parent asset. Funding gate: ' +
      'a policy ALLOW the wallet cannot fund (too little RVN for the 100 RVN fee) is refused ' +
      'with a 403 DENY (INSUFFICIENT_RVN_BALANCE) instead of executing. IPFS metadata gate: ' +
      'when a gateway is configured, a policy ALLOW whose ipfsHash does not resolve through it ' +
      '(or whose fetched content misses expectedSha256) is refused with a 403 DENY ' +
      '(IPFS_METADATA_UNRESOLVABLE / IPFS_METADATA_MISMATCH) instead of minting against a dead hash.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Sub-asset name, e.g. MYCOIN/REWARDS (parent must exist)' },
        qty: { type: 'string', description: 'Quantity in base units (decimal string)' },
        toAddress: { type: 'string', description: 'Destination address' },
        agentId: { type: 'string', description: 'Agent identity (default: agent-1)' },
        units: { type: 'number', description: 'Decimal places (default 0)' },
        reissuable: { type: 'boolean', description: 'Whether the sub-asset can be reissued (default true)' },
        ipfsHash: { type: 'string', description: 'Optional IPFS/Txid hash attached to the sub-asset' },
        expectedSha256: { type: 'string', description: 'Optional expected SHA-256 hex (64 chars) of the content ipfsHash should resolve to' },
      },
      required: ['name', 'qty', 'toAddress'],
    },
  },
  {
    name: 'issue_unique',
    description:
      'Issue a unique Ravencoin asset (NFT) under an existing root asset through the policy engine ' +
      '(POST /v1/assets/issue-unique). The name is ROOT#TAG (the root may itself be a sub-asset, ' +
      'e.g. ART/DAVINCI#MONALISA); policy treats it like an issue — same per-op cap, 24h ' +
      'issue budget, approval threshold, and destination allowlist — with the asset-name pattern ' +
      'applied to the root and the tag checked separately. A unique asset is a singleton ' +
      '(amount 1, units 0, never reissuable), so qty is fixed at 1. Fails on an unknown root asset. ' +
      'Funding gate: a policy ALLOW the wallet cannot fund (too little RVN for the 5 RVN fee) ' +
      'is refused with a 403 DENY (INSUFFICIENT_RVN_BALANCE) instead of executing. IPFS metadata gate: ' +
      'when a gateway is configured, a policy ALLOW whose ipfsHash does not resolve through it ' +
      '(or whose fetched content misses expectedSha256) is refused with a 403 DENY ' +
      '(IPFS_METADATA_UNRESOLVABLE / IPFS_METADATA_MISMATCH) instead of minting against a dead hash.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Unique asset name, e.g. MYCOIN#SERIAL001 (root must exist)' },
        toAddress: { type: 'string', description: 'Destination address' },
        agentId: { type: 'string', description: 'Agent identity (default: agent-1)' },
        qty: { type: 'string', description: 'Must be "1" when given (default 1 — unique assets are singletons)' },
        ipfsHash: { type: 'string', description: 'Optional IPFS/Txid hash attached to the unique asset' },
        expectedSha256: { type: 'string', description: 'Optional expected SHA-256 hex (64 chars) of the content ipfsHash should resolve to' },
      },
      required: ['name', 'toAddress'],
    },
  },
  {
    name: 'issue_restricted_asset',
    description:
      'Issue a restricted Ravencoin asset ($NAME) with a verifier string through the policy engine ' +
      '(POST /v1/assets/issue-restricted). The name is $-prefixed (e.g. $MYCOIN, or $PARENT/CHILD ' +
      'for a restricted sub-asset); policy treats it like an issue — same per-op cap, 24h issue ' +
      'budget, approval threshold, and destination allowlist — with the asset-name pattern applied ' +
      'to the name after the $. The verifierString is a boolean expression over #QUALIFIER tags ' +
      '(e.g. "#KYC & #ACCREDITED") that a transfer of this asset must satisfy; it is recorded on ' +
      'the asset at issuance and replayed at approval time for held intents. Funding gate: a policy ' +
      'ALLOW the wallet cannot fund (too little RVN for the 100 RVN fee) is refused with a 403 DENY ' +
      '(INSUFFICIENT_RVN_BALANCE) instead of executing. IPFS metadata gate: when a gateway is ' +
      'configured, a policy ALLOW whose ipfsHash does not resolve through it (or whose fetched ' +
      'content misses expectedSha256) is refused with a 403 DENY (IPFS_METADATA_UNRESOLVABLE / ' +
      'IPFS_METADATA_MISMATCH) instead of minting against a dead hash.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Restricted asset name, e.g. $MYCOIN (must start with $)' },
        qty: { type: 'string', description: 'Quantity in base units (decimal string)' },
        toAddress: { type: 'string', description: 'Destination address' },
        agentId: { type: 'string', description: 'Agent identity (default: agent-1)' },
        units: { type: 'number', description: 'Decimal places (default 0)' },
        reissuable: { type: 'boolean', description: 'Whether the asset can be reissued (default true)' },
        ipfsHash: { type: 'string', description: 'Optional IPFS/Txid hash attached to the asset' },
        verifierString: { type: 'string', description: 'Optional verifier string, e.g. "#KYC & #ACCREDITED" (empty means no tag restriction)' },
        expectedSha256: { type: 'string', description: 'Optional expected SHA-256 hex (64 chars) of the content ipfsHash should resolve to' },
      },
      required: ['name', 'qty', 'toAddress'],
    },
  },
  {
    name: 'issue_qualifier_asset',
    description:
      'Issue a qualifier Ravencoin asset (#NAME) through the policy engine ' +
      '(POST /v1/assets/issue-qualifier). The name is #-prefixed (e.g. #KYC, or #PARENT/CHILD ' +
      'for a sub-qualifier); policy treats it like an issue — same per-op cap, 24h issue ' +
      'budget, approval threshold, and destination allowlist — with the asset-name pattern applied ' +
      'to the name after the #. Once issued, the qualifier can be assigned to addresses with ' +
      'add_tag, so restricted assets can require it. Funding gate: a policy ' +
      'ALLOW the wallet cannot fund (too little RVN for the 1000 RVN fee) is refused with a 403 DENY ' +
      '(INSUFFICIENT_RVN_BALANCE) instead of executing. IPFS metadata gate: when a gateway is ' +
      'configured, a policy ALLOW whose ipfsHash does not resolve through it (or whose fetched ' +
      'content misses expectedSha256) is refused with a 403 DENY (IPFS_METADATA_UNRESOLVABLE / ' +
      'IPFS_METADATA_MISMATCH) instead of minting against a dead hash.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Qualifier asset name, e.g. #KYC (must start with #)' },
        qty: { type: 'string', description: 'Quantity in base units (decimal string)' },
        toAddress: { type: 'string', description: 'Destination address' },
        agentId: { type: 'string', description: 'Agent identity (default: agent-1)' },
        units: { type: 'number', description: 'Decimal places (default 0)' },
        reissuable: { type: 'boolean', description: 'Whether the asset can be reissued (default true)' },
        ipfsHash: { type: 'string', description: 'Optional IPFS/Txid hash attached to the asset' },
        expectedSha256: { type: 'string', description: 'Optional expected SHA-256 hex (64 chars) of the content ipfsHash should resolve to' },
      },
      required: ['name', 'qty', 'toAddress'],
    },
  },
  {
    name: 'freeze_asset_address',
    description:
      'Freeze an address for a restricted Ravencoin asset through the policy engine ' +
      '(POST /v1/assets/freeze). The name is a $-prefixed restricted asset (e.g. $MYCOIN); ' +
      'afterwards the address can no longer send or receive that asset until it is unfrozen. ' +
      'Policy treats a freeze like a transfer — same per-op transfer cap, approval threshold, ' +
      'and destination allowlist — with the asset-name pattern applied to the name after the $. ' +
      'Fails on a non-restricted or unknown asset, or an already-frozen address. Funding gate: ' +
      'a policy ALLOW the wallet cannot fund (too little RVN for the estimated miner fee) is ' +
      'refused with a 403 DENY (INSUFFICIENT_RVN_BALANCE) instead of executing.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Restricted asset name, e.g. $MYCOIN (must exist and be restricted)' },
        address: { type: 'string', description: 'Address to freeze for this asset' },
        agentId: { type: 'string', description: 'Agent identity (default: agent-1)' },
        qty: { type: 'string', description: 'Must be "1" when given (default 1 — a freeze has no quantity)' },
      },
      required: ['name', 'address'],
    },
  },
  {
    name: 'unfreeze_asset_address',
    description:
      'Unfreeze an address for a restricted Ravencoin asset through the policy engine ' +
      '(POST /v1/assets/unfreeze) — the mirror of freeze_asset_address. After this the ' +
      'address can send or receive that asset again. The name is a $-prefixed restricted asset (e.g. $MYCOIN). ' +
      'Policy treats an unfreeze like a transfer — same per-op transfer cap, approval threshold, ' +
      'and destination allowlist — with the asset-name pattern applied to the name after the $. ' +
      'Fails on a non-restricted or unknown asset, or an address that is not currently frozen. Funding gate: ' +
      'a policy ALLOW the wallet cannot fund (too little RVN for the estimated miner fee) is ' +
      'refused with a 403 DENY (INSUFFICIENT_RVN_BALANCE) instead of executing.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Restricted asset name, e.g. $MYCOIN (must exist and be restricted)' },
        address: { type: 'string', description: 'Address to unfreeze for this asset' },
        agentId: { type: 'string', description: 'Agent identity (default: agent-1)' },
        qty: { type: 'string', description: 'Must be "1" when given (default 1 — an unfreeze has no quantity)' },
      },
      required: ['name', 'address'],
    },
  },
  {
    name: 'add_tag',
    description:
      'Assign a qualifier tag to an address through the policy engine ' +
      '(POST /v1/assets/add-tag). After this the address holds the #QUALIFIER tag, so it can ' +
      'receive restricted assets that require it. The qualifier is a #-prefixed name (e.g. #KYC). ' +
      'Policy treats a tag assignment like a transfer — same per-op transfer cap, approval threshold, ' +
      'and destination allowlist — with the asset-name pattern applied to the name after the #. ' +
      'Fails on a malformed qualifier, or an address that already holds the tag. Funding gate: ' +
      'a policy ALLOW the wallet cannot fund (too little RVN for the estimated miner fee) is ' +
      'refused with a 403 DENY (INSUFFICIENT_RVN_BALANCE) instead of executing.',
    inputSchema: {
      type: 'object',
      properties: {
        qualifier: { type: 'string', description: 'Qualifier name, e.g. #KYC' },
        name: { type: 'string', description: 'Alias for qualifier' },
        address: { type: 'string', description: 'Address to assign the tag to' },
        toAddress: { type: 'string', description: 'Alias for address' },
        agentId: { type: 'string', description: 'Agent identity (default: agent-1)' },
        qty: { type: 'string', description: 'Must be "1" when given (default 1 — a tag assignment has no quantity)' },
      },
      required: ['qualifier', 'address'],
    },
  },
  {
    name: 'remove_tag',
    description:
      'Remove a qualifier tag from an address through the policy engine ' +
      '(POST /v1/assets/remove-tag) — the mirror of add_tag. After this the address no longer ' +
      'holds the #QUALIFIER tag. The qualifier is a #-prefixed name (e.g. #KYC). ' +
      'Policy treats a tag removal like a transfer — same per-op transfer cap, approval threshold, ' +
      'and destination allowlist — with the asset-name pattern applied to the name after the #. ' +
      'Fails on a malformed qualifier, or an address that does not currently hold the tag. Funding gate: ' +
      'a policy ALLOW the wallet cannot fund (too little RVN for the estimated miner fee) is ' +
      'refused with a 403 DENY (INSUFFICIENT_RVN_BALANCE) instead of executing.',
    inputSchema: {
      type: 'object',
      properties: {
        qualifier: { type: 'string', description: 'Qualifier name, e.g. #KYC' },
        name: { type: 'string', description: 'Alias for qualifier' },
        address: { type: 'string', description: 'Address to remove the tag from' },
        toAddress: { type: 'string', description: 'Alias for address' },
        agentId: { type: 'string', description: 'Agent identity (default: agent-1)' },
        qty: { type: 'string', description: 'Must be "1" when given (default 1 — a tag removal has no quantity)' },
      },
      required: ['qualifier', 'address'],
    },
  },
  {
    name: 'reissue_asset',
    description:
      'Reissue additional supply of an existing reissuable Ravencoin asset through the policy engine ' +
      '(POST /v1/assets/reissue). Policy treats a reissue like an issue: same per-op cap, 24h issue ' +
      'budget, approval threshold, destination allowlist, and asset-name pattern. Returns the policy ' +
      'decision and, when executed, the txid. Fails on a non-reissuable or unknown asset. Funding gate: ' +
      'a policy ALLOW the wallet cannot fund (too little RVN for the 100 RVN fee) is refused with a ' +
      '403 DENY (INSUFFICIENT_RVN_BALANCE) instead of executing. IPFS metadata gate: when a gateway ' +
      'is configured, a policy ALLOW whose newIpfsHash does not resolve through it (or whose fetched ' +
      'content misses expectedSha256) is refused with a 403 DENY (IPFS_METADATA_UNRESOLVABLE / ' +
      'IPFS_METADATA_MISMATCH) instead of minting against a dead hash.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Asset name, e.g. DEMOCOIN' },
        qty: { type: 'string', description: 'Additional quantity in base units (decimal string)' },
        toAddress: { type: 'string', description: 'Destination address for the new supply' },
        agentId: { type: 'string', description: 'Agent identity (default: agent-1)' },
        reissuable: { type: 'boolean', description: 'Flip the reissuable flag on this reissue (optional)' },
        newUnits: { type: 'number', description: 'Replace the decimal places, 0..8 (optional)' },
        newIpfsHash: { type: 'string', description: 'Replace the IPFS/Txid hash; requires newUnits (optional)' },
        expectedSha256: { type: 'string', description: 'Optional expected SHA-256 hex (64 chars) of the content newIpfsHash should resolve to' },
      },
      required: ['name', 'qty', 'toAddress'],
    },
  },
  {
    name: 'transfer_asset',
    description:
      'Transfer an existing Ravencoin asset through the policy engine. Returns the policy decision and, when executed, the txid. ' +
      'Funding gate: a policy ALLOW for more of the asset than the wallet holds is refused with a 403 DENY ' +
      '(INSUFFICIENT_ASSET_BALANCE) instead of executing. Restricted-tag gate: a transfer of a $-prefixed ' +
      'restricted asset to an address whose qualifier tags do not satisfy the asset\'s verifier string is ' +
      'refused with a 403 DENY (DESTINATION_MISSING_QUALIFIER_TAG) and a tagCheck object instead of executing.',
    inputSchema: {
      type: 'object',
      properties: {
        assetName: { type: 'string', description: 'Asset name, e.g. DEMOCOIN' },
        qty: { type: 'string', description: 'Quantity in base units (decimal string)' },
        destination: { type: 'string', description: 'Destination address' },
        agentId: { type: 'string', description: 'Agent identity (default: agent-1)' },
      },
      required: ['assetName', 'qty', 'destination'],
    },
  },
  {
    name: 'simulate_intent',
    description:
      'Dry-run an issue, reissue, or transfer through the policy engine (POST /v1/intents/simulate). ' +
      'Returns the decision the policy WOULD make — ALLOW, REQUIRE_APPROVAL, or DENY — without ' +
      'storing the intent, recording issue spend, appending to the audit chain, notifying ' +
      'approvers, or executing anything. Balance-aware: a policy ALLOW the wallet cannot fund ' +
      '(asset balance too low for a transfer, or too little RVN for the issuance fee plus the ' +
      'estimated miner fee) comes ' +
      'back as DENY with INSUFFICIENT_ASSET_BALANCE / INSUFFICIENT_RVN_BALANCE, with a `funding` ' +
      'object carrying the requirement and the balance seen. IPFS metadata: when a gateway is ' +
      'configured and the intent carries an ipfs hash (ipfsHash for issue / subasset / unique, ' +
      'newIpfsHash for reissue), the hash is verified to resolve through the gateway — and, when ' +
      'expectedSha256 is given, the fetched content is hashed and compared. A dead hash or a ' +
      'digest mismatch comes back as DENY with IPFS_METADATA_UNRESOLVABLE / IPFS_METADATA_MISMATCH, ' +
      'with a `metadata` object carrying the verdict. Restricted tags: a simulated transfer of a $-prefixed ' +
      'restricted asset whose destination tags miss the verifier comes back as DENY with ' +
      'DESTINATION_MISSING_QUALIFIER_TAG and a `tagCheck` object. Use it to check an action before committing to it.',
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', description: "Operation to simulate: 'issue', 'reissue', 'subasset', 'unique', 'restricted', 'freeze', 'unfreeze', 'addtag', 'removetag', or 'transfer'" },
        agentId: { type: 'string', description: 'Agent identity (default: agent-1)' },
        assetName: { type: 'string', description: 'Asset name, e.g. MYCOIN (issue also accepts name)' },
        name: { type: 'string', description: 'Alias for assetName on issue' },
        qty: { type: 'string', description: 'Quantity in base units (decimal string)' },
        destination: { type: 'string', description: 'Destination address (issue also accepts toAddress)' },
        toAddress: { type: 'string', description: 'Alias for destination on issue' },
        ipfsHash: { type: 'string', description: 'IPFS/Txid hash to verify (issue / subasset / unique / restricted)' },
        newIpfsHash: { type: 'string', description: 'Replacement IPFS/Txid hash to verify (reissue)' },
        verifierString: { type: 'string', description: 'Verifier string to record (restricted)' },
        expectedSha256: { type: 'string', description: 'Optional expected SHA-256 hex (64 chars) of the content the hash should resolve to' },
      },
      required: ['op', 'qty'],
    },
  },
  {
    name: 'approve_intent',
    description:
      'Approve a held REQUIRE_APPROVAL intent (POST /v1/intents/:id/approve). ' +
      'The API re-evaluates policy at approval time; a DENY on re-evaluation ' +
      'or an expired decision returns an error. A hold that became unfundable ' +
      'while it waited is refused at approval time (403 DENY with ' +
      'INSUFFICIENT_ASSET_BALANCE / INSUFFICIENT_RVN_BALANCE) instead of ' +
      'failing at the node. A held issue whose ipfs hash no longer resolves ' +
      'through the configured gateway — or whose fetched content no longer ' +
      'matches `expectedSha256` — is refused the same way (403 DENY with ' +
      'IPFS_METADATA_UNRESOLVABLE / IPFS_METADATA_MISMATCH and a `metadata` ' +
      'object); a gateway that still cannot answer leaves the approval ' +
      'untouched. A held restricted transfer whose destination tags do not (or no longer) satisfy ' +
      'the verifier is refused the same way (403 DENY with DESTINATION_MISSING_QUALIFIER_TAG and a ' +
      '`tagCheck` object). Returns the execution txid on success. ' +
      'For a quorum hold (decision quorumRequired N), one approval returns 202 with ' +
      'approvalsReceived/approvalsRequired until N distinct approvers have approved — ' +
      'the same approver twice counts once — and only the Nth executes. ' +
      'When the hold carries a roster (decision quorumApprovers, M identities), ' +
      'only roster members count: anyone else gets a 403 and the count does not move.',
    inputSchema: {
      type: 'object',
      properties: {
        intentId: { type: 'string', description: 'Held intent id' },
        approver: { type: 'string', description: 'Approver label, recorded in the audit log (default: mcp-agent)' },
      },
      required: ['intentId'],
    },
  },
  {
    name: 'deny_intent',
    description:
      'Deny a held REQUIRE_APPROVAL intent (POST /v1/intents/:id/deny). ' +
      'The decision is marked DENY with reason code DENIED_BY_OWNER and the ' +
      'denial is recorded in the audit log; nothing executes.',
    inputSchema: {
      type: 'object',
      properties: {
        intentId: { type: 'string', description: 'Held intent id' },
        approver: { type: 'string', description: 'Denier label, recorded in the audit log (default: mcp-agent)' },
      },
      required: ['intentId'],
    },
  },
  {
    name: 'pending_intents',
    description:
      'List intents currently held for approval (non-expired REQUIRE_APPROVAL decisions). ' +
      'A quorum hold reports its progress on the decision: quorumRequired (N), approvals ' +
      'recorded so far, and quorumApprovers (the M-strong roster, when one is set).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_intents',
    description:
      'List past intents with their stored decisions, newest first (GET /v1/intents, v0.59.0): ' +
      'the intent history query, so "what did this agent do yesterday" needs no audit-log scrape. ' +
      'Filters combine (AND): agentId, kind (intent kind), decision (ALLOW / REQUIRE_APPROVAL / ' +
      'DENY — the stored decision kind), since/until (inclusive bounds on requestedAtMs, epoch ' +
      'ms or ISO 8601), limit (default 50, max 500). An unknown kind/decision or a bad ' +
      'since/until/limit is an error, never a silently wider result. Under auth a per-agent key ' +
      'sees only its own agent (omitted agentId defaults to it). Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Only this agent (default: the key agent under auth, all agents otherwise)' },
        kind: { type: 'string', description: 'Intent kind, e.g. issue_asset, transfer_asset, reissue_asset, issue_subasset, issue_unique, issue_restricted, issue_qualifier, freeze_asset_address, unfreeze_asset_address, add_tag, remove_tag' },
        decision: { type: 'string', description: 'Stored decision kind: ALLOW, REQUIRE_APPROVAL, or DENY' },
        since: { type: 'string', description: 'Inclusive lower bound on requestedAtMs: epoch ms or ISO 8601 date/time' },
        until: { type: 'string', description: 'Inclusive upper bound on requestedAtMs: epoch ms or ISO 8601 date/time' },
        limit: { type: 'number', description: 'Max intents to return (default 50, max 500)' },
      },
    },
  },
  {
    name: 'get_policy',
    description: 'Read the active policy for an agent (the agent-specific policy, or the "*" default).',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Agent identity (default: agent-1)' },
      },
    },
  },
  {
    name: 'set_policy',
    description:
      'Replace the policy for an agent (PUT /v1/policies/:agentId). The policy object ' +
      'must include version: 1 and every policy field; agentId is forced to match. ' +
      'Call get_policy first and edit the returned document to avoid clobbering fields.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Agent identity (default: agent-1)' },
        policy: {
          type: 'object',
          description: 'Full policy document: version (1), maxIssueQtyBaseUnits, approvalAboveIssueQtyBaseUnits, dailyIssueBudgetBaseUnits, maxTransferQtyBaseUnits, approvalAboveTransferQtyBaseUnits, allowedDestinations, blockedDestinations, assetNamePattern, decisionTtlSeconds, plus optional rateLimitMaxOps/rateLimitWindowSeconds (set together, or neither for unlimited), rateLimitKindLimits (per-kind { maxOps, windowSeconds } buckets, e.g. { issue_asset: { maxOps: 2, windowSeconds: 3600 } }), anomalyQtyMultiple / anomalyMinHistory / anomalyBurstWindowSeconds / anomalyBurstMinCount (positive integers tuning the anomaly gate; unset keeps the defaults 10 / 3 / 3600 / 3), and quorumApprovals (integer >= 2) with quorumAboveIssueQtyBaseUnits / quorumAboveTransferQtyBaseUnits (non-negative integer decimal strings; a count with no threshold, or vice versa, is rejected) plus optional quorumApprovers (the M-strong roster of approver identities; only roster members count toward quorum, and the count must not exceed the roster size).',
        },
      },
      required: ['policy'],
    },
  },
  {
    name: 'list_presets',
    description:
      'List the policy presets (GET /v1/policies/presets): conservative, balanced, and permissive, ' +
      'each with its full policy document. Apply one with apply_preset instead of hand-writing a policy.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'apply_preset',
    description:
      'Apply a policy preset to an agent (POST /v1/policies/:agentId/preset), optionally with ' +
      'per-agent overrides for any overridable field (caps, budgets, thresholds, destination ' +
      'lists, assetNamePattern, decisionTtlSeconds, rate limits, anomaly thresholds). Replaces the agent policy wholesale, like ' +
      'set_policy, and is audited as a policy replacement naming the preset.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Agent identity (default: agent-1)' },
        preset: { type: 'string', description: "Preset id: 'conservative', 'balanced', or 'permissive'" },
        overrides: {
          type: 'object',
          description: 'Optional per-agent overrides, e.g. { allowedDestinations: ["<address>"] }',
        },
      },
      required: ['preset'],
    },
  },
  {
    name: 'preview_policy_change',
    description:
      'Preview a policy change before committing it (POST /v1/policies/:agentId/preview, v0.66.0): ' +
      're-evaluates the agent\'s recent intents under a proposed policy — exactly one of `policy` ' +
      '(the full document set_policy would store) or `preset` with optional `overrides` — and ' +
      'reports how many stored decisions would have changed (transitions keyed STORED->PROPOSED, ' +
      'e.g. ALLOW->DENY) with the changed intents listed newest first. Read-only: nothing is ' +
      'stored, no audit entry is written, the live policy is untouched. Policy engine only — ' +
      'rate-limit, funding, IPFS, and restricted-tag gates are not replayed. `limit` caps the ' +
      'recent window (default 100, max 500). Use it before set_policy / apply_preset so ' +
      'tightening a cap is an informed change instead of a surprise.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Agent identity (default: agent-1)' },
        policy: {
          type: 'object',
          description: 'Full proposed policy document (same shape as set_policy); agentId is forced to match. Mutually exclusive with preset.',
        },
        preset: { type: 'string', description: "Preset id to preview instead of a full policy: 'conservative', 'balanced', or 'permissive'" },
        overrides: {
          type: 'object',
          description: 'Optional per-agent overrides for the preset, e.g. { allowedDestinations: ["<address>"] }',
        },
        limit: { type: 'number', description: 'Recent intents to replay (default 100, max 500)' },
      },
    },
  },
  {
    name: 'get_policy_history',
    description:
      'List an agent\'s superseded policy versions (GET /v1/policies/:agentId/history), newest ' +
      'first — the policy that was live, snapshotted when it was replaced. Pass a versionId ' +
      'from here to rollback_policy to undo a bad change.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Agent identity (default: agent-1)' },
        limit: { type: 'number', description: 'Max versions to return (default: the configured history limit, 1..100)' },
      },
    },
  },
  {
    name: 'rollback_policy',
    description:
      'Roll an agent\'s policy back to a history version (POST /v1/policies/:agentId/rollback). ' +
      'The version\'s policy becomes live; the policy it replaces is archived as a new version, ' +
      'so a rollback is itself undoable. Unknown versionId is an error and nothing changes.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Agent identity (default: agent-1)' },
        versionId: { type: 'string', description: 'Version id from get_policy_history' },
      },
      required: ['versionId'],
    },
  },
  {
    name: 'get_ratelimit',
    description:
      'Read an agent\'s rate-limit stats (GET /v1/ratelimit/:agentId): whether the agent ' +
      'is rate-limited, the whole-token balance, refill rate, and seconds until the next ' +
      'token and until full, plus per-kind bucket stats under `kinds` when the policy sets ' +
      'any. Read-only — checking stats never spends a token, so polling ' +
      'it can neither throttle nor un-throttle the agent. Unlimited agents report limited: false.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Agent identity (default: agent-1)' },
      },
    },
  },
  {
    name: 'get_anomaly_stats',
    description:
      'Read an agent\'s anomaly stats (GET /v1/anomaly/:agentId): how many anomaly holds the gate raised ' +
      'over a recent window, broken down by signal (QTY_OUTLIER, FIRST_SEEN_DESTINATION_BURST), how many ' +
      'of those holds are still pending, and the anomaly thresholds currently in force. Read-only — ' +
      'checking stats never changes what the next submit sees.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Agent identity (default: agent-1)' },
        windowHours: { type: 'number', description: 'Window in hours (default 24, 1..168)' },
      },
    },
  },
  {
    name: 'get_metrics',
    description:
      'Read ops metrics (GET /v1/metrics): decision counts by kind and reason code, rate-limit 429s ' +
      'by agent and kind, webhook delivery successes/failures by endpoint, approval hold age (oldest ' +
      'pending), and the store backend. Read-only — the read writes nothing to the audit chain, so ' +
      'polling it cannot change what the next submit sees.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'get_metrics_prometheus',
    description:
      'Read ops metrics in Prometheus exposition format (GET /v1/metrics/prometheus): the same ' +
      'counts as get_metrics — decisions by kind and reason code, rate-limit 429s by agent and ' +
      'kind, webhook deliveries by endpoint, approval hold age, and the store backend — rendered ' +
      'as text/plain for a Prometheus / Grafana scrape job. Returns the raw exposition text. ' +
      'Read-only — the read writes nothing to the audit chain, so polling it cannot change what ' +
      'the next submit sees.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'get_approver_stats',
    description:
      'Read approver activity stats (GET /v1/approvers/stats): per-approver approvals, denies, ' +
      'quorum contributions, and median time-to-resolve over a recent window, busiest first — ' +
      'so an operator can see whether approval duty is balanced or one person is the bottleneck. ' +
      'Derived from the retained audit chain; read-only — polling it writes nothing.',
    inputSchema: {
      type: 'object',
      properties: {
        windowHours: { type: 'number', description: 'Window in hours (default 24, 1..168)' },
      },
    },
  },
  {
    name: 'get_wallet_balances',
    description:
      'Read the wallet\'s balances (GET /v1/wallet/balances): the RVN balance plus every asset ' +
      'balance the wallet holds, so an operator or monitoring agent can see what the wallet can ' +
      'fund without simulating an intent for each asset. Only assets with a nonzero wallet balance ' +
      'are listed. All quantities are decimal strings in base units. With agentId, both figures ' +
      'are that agent\'s own ravend wallet (v0.43.0 — the agent\'s wallet, provisioned when it ' +
      'has none — and its wallet address inside it, v0.41.0 for RVN, v0.42.0 for assets). ' +
      'Without it the read is the default (operator) wallet, which no longer includes any ' +
      'agent\'s activity. Read-only — polling it writes ' +
      'nothing, so it cannot change what the next submit sees.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Agent whose wallet RVN balance to read (omit for the wallet-wide balance)' },
      },
    },
  },
  {
    name: 'get_wallet_address',
    description:
      'Read an agent\'s stable wallet address (GET /v1/wallet/address/:agentId, v0.41.0): minted ' +
      'from the node on first call and tracked in the store afterwards — the same address on ' +
      'every call. Funding checks and fee debiting use this address, so one agent cannot spend ' +
      'another\'s RVN, and since v0.42.0 the funding check\'s asset leg and the mock\'s transfer ' +
      'debit read this address too, so one agent cannot transfer another\'s assets. Since ' +
      'v0.43.0 the address is minted inside the agent\'s own ravend wallet, so submits, ' +
      'funding checks and execution all run inside that wallet. Read-only in the funds sense: provisioning the address moves no funds.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Agent identity (default agent-1)' },
      },
    },
  },
  {
    name: 'list_tags_for_address',
    description:
      'List the qualifier tags an address holds (GET /v1/assets/tags/:address, v0.49.0): the ' +
      '`#QUALIFIER` tags assigned to the address, sorted, empty when none. An address holding ' +
      'a tag is allowed to receive restricted assets that require it, so this is the check a ' +
      'monitoring agent runs before (or after) a restricted transfer. Read-only — polling it ' +
      'writes nothing.',
    inputSchema: {
      type: 'object',
      properties: {
        address: { type: 'string', description: 'Address whose qualifier tags to list' },
      },
      required: ['address'],
    },
  },
  {
    name: 'check_tag',
    description:
      'Check whether an address holds one qualifier tag (GET /v1/assets/check-tag, v0.49.0): ' +
      'the gate check for a restricted transfer — true when the address holds the `#QUALIFIER` ' +
      'tag, false otherwise (including an unknown address or qualifier). Qualifier names are ' +
      'uppercased like asset names. Read-only — polling it writes nothing.',
    inputSchema: {
      type: 'object',
      properties: {
        address: { type: 'string', description: 'Address to check' },
        qualifier: { type: 'string', description: 'Qualifier tag, e.g. #KYC' },
      },
      required: ['address', 'qualifier'],
    },
  },
  {
    name: 'list_addresses_for_tag',
    description:
      'List the addresses holding one qualifier tag (GET /v1/assets/addresses-for-tag, v0.49.0): ' +
      'sorted, empty when no address holds the tag. The qualifier-side view of the tag ' +
      'assignments — who is allowed to receive a restricted asset requiring this tag. ' +
      'Qualifier names are uppercased like asset names. Read-only — polling it writes nothing.',
    inputSchema: {
      type: 'object',
      properties: {
        qualifier: { type: 'string', description: 'Qualifier tag, e.g. #KYC' },
      },
      required: ['qualifier'],
    },
  },
  {
    name: 'list_assets',
    description: 'List assets known to the node, optionally filtered by a glob pattern.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern, e.g. DEMO* (default *)' },
      },
    },
  },
  {
    name: 'get_audit',
    description: 'Read the tail of the hash-chained audit log and verify the chain.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max entries to return (default 50)' },
      },
    },
  },
  {
    name: 'get_openapi',
    description:
      'Read the API\'s OpenAPI 3.0.3 contract (GET /v1/openapi.json): every route, decision ' +
      'shape, reason code, and error status the API can return. Use it to code against the API ' +
      'instead of guessing request shapes — the contract is asserted never to drift from the ' +
      'server. Public: no API key needed, even with auth on. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'get_docs',
    description:
      'Read the API docs as a human-readable HTML page (GET /v1/docs): every route grouped by tag ' +
      'with its parameters, request body and responses, plus the decision model and the full ' +
      'reason-code list — the same contract as get_openapi, rendered for reading instead of parsing. ' +
      'Generated from the spec on every request, so it never drifts. Public: no API key needed, even ' +
      'with auth on. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'archive_audit',
    description:
      'Archive the audit entries older than a cutoff (POST /v1/audit/archive): export them to a JSON ' +
      'archive file with a chain-verification proof, then prune them from the live chain. The newest ' +
      'entry is always kept as the chain anchor, so the retained chain stays verifiable — its oldest ' +
      'entry links to the archive head hash — and the proof is recorded in-chain as an AUDIT_ARCHIVED ' +
      'entry. At most 10,000 entries per call; moreMayRemain says to call again. Destructive by ' +
      'design (that is the point of retention), but only the archived slice is pruned.',
    inputSchema: {
      type: 'object',
      properties: {
        beforeMs: { type: 'number', description: 'Epoch-ms cutoff; entries older than this are archived. Omit to use the server retention policy (RVN_AUDIT_RETENTION_DAYS, default 90 days).' },
      },
    },
  },
  {
    name: 'list_dead_letters',
    description:
      'List webhook dead letters (GET /v1/webhooks/dead-letters, v0.58.0): deliveries that ' +
      'exhausted their retries, persisted with their exact payload so a missed decision or ' +
      'execution event can be replayed once the endpoint recovers. Pending letters newest ' +
      'first, with attempts, last error, and replay count; includeResolved also shows letters ' +
      'a replay already landed. Read-only — listing writes nothing.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max letters to return (default 50, max 500)' },
        includeResolved: { type: 'boolean', description: 'Also list letters a replay already landed (default false)' },
      },
    },
  },
  {
    name: 'replay_dead_letter',
    description:
      'Replay one webhook dead letter (POST /v1/webhooks/dead-letters/:id/replay, v0.58.0): ' +
      're-send its stored payload to its endpoint, signed with the endpoint\'s current secret ' +
      'when still configured. A landed replay resolves the letter; an endpoint that still ' +
      'refuses answers an error with the updated letter, still pending. Already-resolved ' +
      'letters refuse (replaying would duplicate the event).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Dead-letter id from list_dead_letters' },
      },
      required: ['id'],
    },
  },
  {
    name: 'replay_dead_letters',
    description:
      'Replay all pending webhook dead letters, oldest first (POST ' +
      '/v1/webhooks/dead-letters/replay, v0.58.0), so a recovered endpoint catches up in event ' +
      'order. At most `limit` letters per call (default 50, max 200); moreMayRemain says to ' +
      'call again. Successes resolve, failures stay pending — per-letter results either way.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max letters to replay in this call (default 50, max 200)' },
      },
    },
  },
];

interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

function textResult(value: unknown, isError = false): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

async function api(path: string, init?: RequestInit): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(API_KEY ? { authorization: `Bearer ${API_KEY}` } : {}),
      ...(init?.headers ?? {}),
    },
  });
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = { error: `non-JSON response (${res.status})` };
  }
  return { status: res.status, body };
}

/** Like `api()`, but for the routes that return text (GET /v1/docs, GET /v1/metrics/prometheus). */
async function apiText(path: string): Promise<{ status: number; text: string }> {
  const res = await fetch(`${API}${path}`, {
    headers: {
      ...(API_KEY ? { authorization: `Bearer ${API_KEY}` } : {}),
    },
  });
  return { status: res.status, text: await res.text() };
}

async function callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  switch (name) {
    case 'issue_asset': {
      const { status, body } = await api('/v1/assets/issue', {
        method: 'POST',
        body: JSON.stringify({
          agentId: args.agentId ?? 'agent-1',
          name: args.name,
          qty: args.qty,
          toAddress: args.toAddress,
          units: args.units,
          reissuable: args.reissuable,
          ipfsHash: args.ipfsHash,
          expectedSha256: args.expectedSha256,
        }),
      });
      const b = body as { decision?: { kind?: string } };
      const denied = status === 401 || status === 403 || status === 429 || b.decision?.kind === 'DENY';
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, denied);
    }
    case 'issue_unique': {
      const { status, body } = await api('/v1/assets/issue-unique', {
        method: 'POST',
        body: JSON.stringify({
          agentId: args.agentId ?? 'agent-1',
          name: args.name,
          qty: args.qty,
          toAddress: args.toAddress,
          ipfsHash: args.ipfsHash,
          expectedSha256: args.expectedSha256,
        }),
      });
      const b = body as { decision?: { kind?: string } };
      const denied = status === 403 || b.decision?.kind === 'DENY' || status >= 400;
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, denied);
    }
    case 'issue_restricted_asset': {
      const { status, body } = await api('/v1/assets/issue-restricted', {
        method: 'POST',
        body: JSON.stringify({
          agentId: args.agentId ?? 'agent-1',
          name: args.name,
          qty: args.qty,
          toAddress: args.toAddress,
          units: args.units,
          reissuable: args.reissuable,
          ipfsHash: args.ipfsHash,
          verifierString: args.verifierString,
          expectedSha256: args.expectedSha256,
        }),
      });
      const b = body as { decision?: { kind?: string } };
      const denied = status === 403 || b.decision?.kind === 'DENY' || status >= 400;
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, denied);
    }
    case 'issue_qualifier_asset': {
      const { status, body } = await api('/v1/assets/issue-qualifier', {
        method: 'POST',
        body: JSON.stringify({
          agentId: args.agentId ?? 'agent-1',
          name: args.name,
          qty: args.qty,
          toAddress: args.toAddress,
          units: args.units,
          reissuable: args.reissuable,
          ipfsHash: args.ipfsHash,
          expectedSha256: args.expectedSha256,
        }),
      });
      const b = body as { decision?: { kind?: string } };
      const denied = status === 403 || b.decision?.kind === 'DENY' || status >= 400;
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, denied);
    }
    case 'freeze_asset_address': {
      const { status, body } = await api('/v1/assets/freeze', {
        method: 'POST',
        body: JSON.stringify({
          agentId: args.agentId ?? 'agent-1',
          name: args.name,
          address: args.address,
          qty: args.qty,
        }),
      });
      const b = body as { decision?: { kind?: string } };
      const denied = status === 403 || b.decision?.kind === 'DENY' || status >= 400;
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, denied);
    }
    case 'unfreeze_asset_address': {
      const { status, body } = await api('/v1/assets/unfreeze', {
        method: 'POST',
        body: JSON.stringify({
          agentId: args.agentId ?? 'agent-1',
          name: args.name,
          address: args.address,
          qty: args.qty,
        }),
      });
      const b = body as { decision?: { kind?: string } };
      const denied = status === 403 || b.decision?.kind === 'DENY' || status >= 400;
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, denied);
    }
    case 'add_tag': {
      const { status, body } = await api('/v1/assets/add-tag', {
        method: 'POST',
        body: JSON.stringify({
          agentId: args.agentId ?? 'agent-1',
          qualifier: args.qualifier ?? args.name,
          address: args.address ?? args.toAddress,
          qty: args.qty,
        }),
      });
      const b = body as { decision?: { kind?: string } };
      const denied = status === 403 || b.decision?.kind === 'DENY' || status >= 400;
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, denied);
    }
    case 'remove_tag': {
      const { status, body } = await api('/v1/assets/remove-tag', {
        method: 'POST',
        body: JSON.stringify({
          agentId: args.agentId ?? 'agent-1',
          qualifier: args.qualifier ?? args.name,
          address: args.address ?? args.toAddress,
          qty: args.qty,
        }),
      });
      const b = body as { decision?: { kind?: string } };
      const denied = status === 403 || b.decision?.kind === 'DENY' || status >= 400;
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, denied);
    }
    case 'reissue_asset': {
      const { status, body } = await api('/v1/assets/reissue', {
        method: 'POST',
        body: JSON.stringify({
          agentId: args.agentId ?? 'agent-1',
          name: args.name,
          qty: args.qty,
          toAddress: args.toAddress,
          reissuable: args.reissuable,
          newUnits: args.newUnits,
          newIpfsHash: args.newIpfsHash,
          expectedSha256: args.expectedSha256,
        }),
      });
      const b = body as { decision?: { kind?: string } };
      const denied = status === 401 || status === 403 || status === 429 || b.decision?.kind === 'DENY';
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, denied);
    }
    case 'transfer_asset': {
      const { status, body } = await api('/v1/assets/transfer', {
        method: 'POST',
        body: JSON.stringify({
          agentId: args.agentId ?? 'agent-1',
          assetName: args.assetName,
          qty: args.qty,
          destination: args.destination,
        }),
      });
      const b = body as { decision?: { kind?: string } };
      const denied = status === 401 || status === 403 || status === 429 || b.decision?.kind === 'DENY';
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, denied);
    }
    case 'issue_subasset': {
      const { status, body } = await api('/v1/assets/issue-subasset', {
        method: 'POST',
        body: JSON.stringify({
          agentId: args.agentId ?? 'agent-1',
          name: args.name,
          qty: args.qty,
          toAddress: args.toAddress,
          units: args.units,
          reissuable: args.reissuable,
          ipfsHash: args.ipfsHash,
          expectedSha256: args.expectedSha256,
        }),
      });
      const b = body as { decision?: { kind?: string } };
      // A policy DENY (403) and a node failure (502, e.g. unknown parent)
      // are both errors for the caller.
      const denied = status === 403 || b.decision?.kind === 'DENY' || status >= 400;
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, denied);
    }
    case 'simulate_intent': {
      const { status, body } = await api('/v1/intents/simulate', {
        method: 'POST',
        body: JSON.stringify({
          op: args.op,
          agentId: args.agentId ?? 'agent-1',
          assetName: args.assetName,
          name: args.name,
          qty: args.qty,
          destination: args.destination,
          toAddress: args.toAddress,
          ipfsHash: args.ipfsHash,
          newIpfsHash: args.newIpfsHash,
          verifierString: args.verifierString,
          expectedSha256: args.expectedSha256,
        }),
      });
      const b = body as { decision?: { kind?: string } };
      const denied = status === 403 || b.decision?.kind === 'DENY';
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, denied || status >= 400);
    }
    case 'approve_intent': {
      const { status, body } = await api(
        `/v1/intents/${encodeURIComponent(String(args.intentId))}/approve`,
        {
          method: 'POST',
          body: JSON.stringify({ approver: args.approver ?? 'mcp-agent' }),
        },
      );
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, status >= 400);
    }
    case 'deny_intent': {
      const { status, body } = await api(
        `/v1/intents/${encodeURIComponent(String(args.intentId))}/deny`,
        {
          method: 'POST',
          body: JSON.stringify({ approver: args.approver ?? 'mcp-agent' }),
        },
      );
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, status >= 400);
    }
    case 'pending_intents': {
      const { status, body } = await api('/v1/intents/pending');
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, status >= 400);
    }
    case 'list_intents': {
      const params = new URLSearchParams();
      for (const name of ['agentId', 'kind', 'decision', 'since', 'until'] as const) {
        const value = args[name];
        if (typeof value === 'string' && value) params.set(name, value);
        else if (typeof value === 'number') params.set(name, String(value));
      }
      if (typeof args.limit === 'number') params.set('limit', String(args.limit));
      const qs = params.toString();
      const { status, body } = await api(`/v1/intents${qs ? `?${qs}` : ''}`);
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, status >= 400);
    }
    case 'get_policy': {
      const agentId = typeof args.agentId === 'string' && args.agentId ? args.agentId : 'agent-1';
      const { status, body } = await api(`/v1/policies/${encodeURIComponent(agentId)}`);
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, status >= 400);
    }
    case 'set_policy': {
      const agentId = typeof args.agentId === 'string' && args.agentId ? args.agentId : 'agent-1';
      const policy = (args.policy ?? {}) as Record<string, unknown>;
      const { status, body } = await api(`/v1/policies/${encodeURIComponent(agentId)}`, {
        method: 'PUT',
        body: JSON.stringify({ ...policy, agentId }), // force the agentId to match the route
      });
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, status >= 400);
    }
    case 'list_presets': {
      const { status, body } = await api('/v1/policies/presets');
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, status >= 400);
    }
    case 'apply_preset': {
      const agentId = typeof args.agentId === 'string' && args.agentId ? args.agentId : 'agent-1';
      const { status, body } = await api(`/v1/policies/${encodeURIComponent(agentId)}/preset`, {
        method: 'POST',
        body: JSON.stringify({ preset: args.preset, overrides: args.overrides }),
      });
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, status >= 400);
    }
    case 'preview_policy_change': {
      const agentId = typeof args.agentId === 'string' && args.agentId ? args.agentId : 'agent-1';
      const body: Record<string, unknown> = {};
      if (args.policy !== undefined) {
        body.policy = { ...((args.policy ?? {}) as Record<string, unknown>), agentId };
      }
      if (args.preset !== undefined) body.preset = args.preset;
      if (args.overrides !== undefined) body.overrides = args.overrides;
      if (typeof args.limit === 'number') body.limit = args.limit;
      const { status, body: result } = await api(`/v1/policies/${encodeURIComponent(agentId)}/preview`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      return textResult({ httpStatus: status, ...((result ?? {}) as object) }, status >= 400);
    }
    case 'get_policy_history': {
      const agentId = typeof args.agentId === 'string' && args.agentId ? args.agentId : 'agent-1';
      const limit = typeof args.limit === 'number' ? `?limit=${encodeURIComponent(String(args.limit))}` : '';
      const { status, body } = await api(`/v1/policies/${encodeURIComponent(agentId)}/history${limit}`);
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, status >= 400);
    }
    case 'rollback_policy': {
      const agentId = typeof args.agentId === 'string' && args.agentId ? args.agentId : 'agent-1';
      const { status, body } = await api(`/v1/policies/${encodeURIComponent(agentId)}/rollback`, {
        method: 'POST',
        body: JSON.stringify({ versionId: args.versionId }),
      });
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, status >= 400);
    }
    case 'get_ratelimit': {
      const agentId = typeof args.agentId === 'string' && args.agentId ? args.agentId : 'agent-1';
      const { status, body } = await api(`/v1/ratelimit/${encodeURIComponent(agentId)}`);
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, status >= 400);
    }
    case 'get_anomaly_stats': {
      const agentId = typeof args.agentId === 'string' && args.agentId ? args.agentId : 'agent-1';
      const windowHours = typeof args.windowHours === 'number' ? args.windowHours : 24;
      const { status, body } = await api(
        `/v1/anomaly/${encodeURIComponent(agentId)}?windowHours=${encodeURIComponent(String(windowHours))}`,
      );
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, status >= 400);
    }
    case 'get_metrics': {
      const { status, body } = await api('/v1/metrics');
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, status >= 400);
    }
    case 'get_metrics_prometheus': {
      const { status, text } = await apiText('/v1/metrics/prometheus');
      return textResult({ httpStatus: status, text }, status >= 400);
    }
    case 'get_approver_stats': {
      const windowHours = typeof args.windowHours === 'number' ? args.windowHours : 24;
      const { status, body } = await api(
        `/v1/approvers/stats?windowHours=${encodeURIComponent(String(windowHours))}`,
      );
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, status >= 400);
    }
    case 'get_wallet_balances': {
      const agentId = typeof args.agentId === 'string' && args.agentId ? args.agentId : undefined;
      const path = agentId === undefined
        ? '/v1/wallet/balances'
        : `/v1/wallet/balances?agentId=${encodeURIComponent(agentId)}`;
      const { status, body } = await api(path);
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, status >= 400);
    }
    case 'get_wallet_address': {
      const agentId = typeof args.agentId === 'string' && args.agentId ? args.agentId : 'agent-1';
      const { status, body } = await api(`/v1/wallet/address/${encodeURIComponent(agentId)}`);
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, status >= 400);
    }
    case 'list_tags_for_address': {
      if (typeof args.address !== 'string' || !args.address) {
        return textResult({ error: 'list_tags_for_address needs an address' }, true);
      }
      const { status, body } = await api(`/v1/assets/tags/${encodeURIComponent(args.address)}`);
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, status >= 400);
    }
    case 'check_tag': {
      if (typeof args.address !== 'string' || !args.address || typeof args.qualifier !== 'string' || !args.qualifier) {
        return textResult({ error: 'check_tag needs an address and a qualifier' }, true);
      }
      const { status, body } = await api(
        `/v1/assets/check-tag?address=${encodeURIComponent(args.address)}&qualifier=${encodeURIComponent(args.qualifier)}`,
      );
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, status >= 400);
    }
    case 'list_addresses_for_tag': {
      if (typeof args.qualifier !== 'string' || !args.qualifier) {
        return textResult({ error: 'list_addresses_for_tag needs a qualifier' }, true);
      }
      const { status, body } = await api(
        `/v1/assets/addresses-for-tag?qualifier=${encodeURIComponent(args.qualifier)}`,
      );
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, status >= 400);
    }
    case 'list_assets': {
      const pattern = typeof args.pattern === 'string' && args.pattern ? args.pattern : '*';
      const { status, body } = await api(`/v1/assets?pattern=${encodeURIComponent(pattern)}`);
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, status >= 400);
    }
    case 'get_audit': {
      const limit = typeof args.limit === 'number' ? args.limit : 50;
      const { status, body } = await api(`/v1/audit?limit=${encodeURIComponent(String(limit))}`);
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, status >= 400);
    }
    case 'get_openapi': {
      const { status, body } = await api('/v1/openapi.json');
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, status >= 400);
    }
    case 'get_docs': {
      const { status, text } = await apiText('/v1/docs');
      return textResult({ httpStatus: status, html: text }, status >= 400);
    }
    case 'archive_audit': {
      const { status, body } = await api('/v1/audit/archive', {
        method: 'POST',
        body: JSON.stringify({ ...(typeof args.beforeMs === 'number' ? { beforeMs: args.beforeMs } : {}) }),
      });
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, status >= 400);
    }
    case 'list_dead_letters': {
      const params = new URLSearchParams();
      if (typeof args.limit === 'number') params.set('limit', String(args.limit));
      if (args.includeResolved === true) params.set('includeResolved', 'true');
      const qs = params.toString();
      const { status, body } = await api(`/v1/webhooks/dead-letters${qs ? `?${qs}` : ''}`);
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, status >= 400);
    }
    case 'replay_dead_letter': {
      if (typeof args.id !== 'string' || !args.id) {
        return textResult({ error: 'replay_dead_letter needs a dead-letter id' }, true);
      }
      const { status, body } = await api(`/v1/webhooks/dead-letters/${encodeURIComponent(args.id)}/replay`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, status >= 400);
    }
    case 'replay_dead_letters': {
      const { status, body } = await api('/v1/webhooks/dead-letters/replay', {
        method: 'POST',
        body: JSON.stringify({ ...(typeof args.limit === 'number' ? { limit: args.limit } : {}) }),
      });
      return textResult({ httpStatus: status, ...((body ?? {}) as object) }, status >= 400);
    }
    default:
      return textResult({ error: `unknown tool: ${name}` }, true);
  }
}

function respond(id: string | number | null, result: unknown): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

function respondError(id: string | number | null, code: number, message: string, data?: unknown): void {
  process.stdout.write(
    `${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } })}\n`,
  );
}

function handle(req: JsonRpcRequest): void {
  const { id = null, method, params } = req;

  // Notifications (no id) get no response.
  const isNotification = req.id === undefined || req.id === null;
  const ok = (result: unknown) => { if (!isNotification) respond(id, result); };
  const err = (code: number, message: string, data?: unknown) => {
    if (!isNotification) respondError(id, code, message, data);
  };

  if (req.jsonrpc !== '2.0' || typeof method !== 'string') {
    return err(-32600, 'invalid request: expected JSON-RPC 2.0 with a method');
  }

  switch (method) {
    case 'initialize': {
      const p = (params ?? {}) as { protocolVersion?: string };
      log(`client handshake (client protocol ${p.protocolVersion ?? 'unknown'})`);
      return ok({
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'rvn-agent-api', version: '0.68.0' },
      });
    }
    case 'notifications/initialized':
      return; // no-op acknowledgement
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: TOOLS });
    case 'tools/call': {
      const p = (params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
      if (typeof p.name !== 'string') {
        return err(-32602, 'invalid params: tools/call needs { name, arguments }');
      }
      callTool(p.name, p.arguments ?? {})
        .then((result) => ok(result))
        .catch((e: unknown) => {
          const message = e instanceof Error ? e.message : String(e);
          log(`tool ${p.name} failed: ${message}`);
          ok(textResult({ error: `tool failed: ${message}` }, true));
        });
      return;
    }
    default:
      return err(-32601, `method not found: ${method}`);
  }
}

async function main(): Promise<void> {
  log(`starting; proxying to ${API}`);
  log(API_KEY ? 'RVN_API_KEY set — sending Bearer auth on every request' : 'no RVN_API_KEY — auth-on APIs will answer 401');
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buffer += chunk;
    let idx: number;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      try {
        handle(JSON.parse(line) as JsonRpcRequest);
      } catch (e: unknown) {
        const message = e instanceof Error ? e.message : String(e);
        log(`parse error: ${message}`);
        process.stdout.write(
          `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })}\n`,
        );
      }
    }
  });
  process.stdin.on('end', () => {
    log('stdin closed, exiting');
    process.exit(0);
  });
  // Keep the process alive for stdio even with no timers pending.
  process.stdin.resume();
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
