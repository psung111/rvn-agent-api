/**
 * OpenAPI 3.0.3 contract for rvn-agent-api (v0.33.0).
 *
 * Hand-maintained, served verbatim at GET /v1/openapi.json, and kept in
 * lockstep with the server by `pnpm test:openapi`: the test parses the
 * route registrations out of `src/server.ts` and asserts the spec's
 * method+path set is exactly the server's, and probes every spec
 * operation against a booted API, so a route added without a spec entry
 * (or a spec entry for a route that no longer exists) fails the build.
 *
 * The document is the contract agents should code against: every route,
 * decision shape, reason code, and error status the API can return.
 * Quantities are decimal strings in base units throughout — never floats.
 */

export const OPENAPI_VERSION = '3.0.3';

/** Every reason code a Decision can carry, in one place. */
export const REASON_CODES = [
  // ALLOW
  'WITHIN_POLICY',
  // REQUIRE_APPROVAL (hold reasons)
  'DESTINATION_NOT_ALLOWLISTED',
  'ABOVE_APPROVAL_THRESHOLD',
  'ANOMALY_SUSPECTED',
  'QUORUM_REQUIRED',
  // DENY (hard policy denies)
  'DESTINATION_BLOCKED',
  'ASSET_NAME_REJECTED',
  'NON_POSITIVE_QTY',
  'ISSUE_CAP_EXCEEDED',
  'DAILY_ISSUE_BUDGET_EXCEEDED',
  'TRANSFER_CAP_EXCEEDED',
  // DENY (funding — simulate, real submits, and approval time, when a policy ALLOW cannot be paid for)
  'INSUFFICIENT_ASSET_BALANCE',
  'INSUFFICIENT_RVN_BALANCE',
  // DENY (IPFS metadata — simulate and real submits, when a policy ALLOW's
  // ipfs hash does not resolve through the configured gateway, or the
  // fetched content misses the expected sha256)
  'IPFS_METADATA_UNRESOLVABLE',
  'IPFS_METADATA_MISMATCH',
  // DENY (restricted tags — simulate, real submits, and approval time, when a
  // policy-ALLOW restricted transfer's destination tags miss the verifier)
  'DESTINATION_MISSING_QUALIFIER_TAG',
  // DENY from the server gates (not the evaluator)
  'RATE_LIMIT_EXCEEDED',
  // Approval-path outcomes, recorded on the resolved decision
  'DENIED_BY_OWNER',
  'APPROVED',
  // Hold expiry (v0.44.0): a hold whose decision TTL passed, resolved by
  // the sweep as DENY
  'DECISION_EXPIRED',
] as const;

export const openApiDocument = {
  openapi: OPENAPI_VERSION,
  info: {
    title: 'rvn-agent-api',
    version: '0.69.0',
    description:
      'Agent-facing API for Ravencoin assets, with a policy engine in front. ' +
      'Every submit (issue, reissue, sub-asset, unique asset, transfer) is evaluated ' +
      'against the agent\'s policy and returns ALLOW (executed), REQUIRE_APPROVAL ' +
      '(held for a human approver), or DENY. All decisions are recorded on a ' +
      'hash-chained audit log. The node is a mock by default (MOCK_RVN=true); ' +
      'point it at ravend for live. Quantities are decimal strings in base units — never floats.',
    license: { name: 'AGPL-3.0', url: 'https://www.gnu.org/licenses/agpl-3.0.html' },
  },
  servers: [{ url: 'http://127.0.0.1:3001', description: 'Local API (localhost-only bind)' }],
  tags: [
    { name: 'Health', description: 'Liveness, ops metrics, and this contract.' },
    { name: 'Assets', description: 'Policy-gated asset operations and reads.' },
    { name: 'Registry', description: 'Agent Asset Registry indexer + explorer (read-only, indexed DB — spec docs/agent-asset-registry-spec.md §6).' },
    { name: 'Intents', description: 'Approval flow and dry-run simulation.' },
    { name: 'Policies', description: 'Per-agent policy documents and presets.' },
    { name: 'Observability', description: 'Rate-limit and anomaly stats, audit trail and retention.' },
    { name: 'Admin', description: 'API-key issuance and revocation (operator key only).' },
    { name: 'Telegram', description: 'Approval callbacks from Telegram inline buttons.' },
  ],
  security: [{ BearerAuth: [] }],
  paths: {
    '/v1/health': {
      get: {
        tags: ['Health'],
        summary: 'Liveness check',
        description:
          'Unauthenticated. Reports node info (mock or real), the store backend, applied ' +
          'migrations, auth mode and live-key count, audit retention config and partitioning, ' +
          'approval-transport and webhook configuration.',
        security: [],
        responses: {
          '200': {
            description: 'API is up.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Health' } } },
          },
        },
      },
    },
    '/v1/openapi.json': {
      get: {
        tags: ['Health'],
        summary: 'This OpenAPI contract',
        description:
          'Unauthenticated. Returns this document verbatim — the machine-readable contract ' +
          'agents should code against. `pnpm test:openapi` asserts it never drifts from the server.',
        security: [],
        responses: {
          '200': {
            description: 'The OpenAPI 3.0.3 document.',
            content: { 'application/json': { schema: { type: 'object' } } },
          },
        },
      },
    },
    '/v1/docs': {
      get: {
        tags: ['Health'],
        summary: 'Human-readable API docs',
        description:
          'Unauthenticated. A single self-contained HTML page generated from this contract on every ' +
          'request — every route grouped by tag with its parameters, request body and responses, plus ' +
          'the decision model and the full reason-code list. No external assets, no JavaScript.',
        security: [],
        responses: {
          '200': {
            description: 'The docs page as HTML.',
            content: { 'text/html': { schema: { type: 'string' } } },
          },
        },
      },
    },
    '/v1/metrics': {
      get: {
        tags: ['Health'],
        summary: 'Ops metrics',
        description:
          'Read-only. Decision counts by kind and reason code, rate-limit 429s by agent and kind, ' +
          'webhook delivery successes/failures by endpoint, approval hold age (oldest pending), and ' +
          'the store backend. Aggregated from the retained audit chain at request time; counts cover ' +
          'the retained chain only (archived slices live in the archive files). Polling writes nothing.',
        responses: {
          '200': {
            description: 'Current metrics.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Metrics' } } },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/v1/metrics/prometheus': {
      get: {
        tags: ['Health'],
        summary: 'Ops metrics (Prometheus format)',
        description:
          'Read-only. The same snapshot as GET /v1/metrics — decision counts by kind and reason ' +
          'code, rate-limit 429s by agent and kind, webhook deliveries by endpoint, approval hold ' +
          'age, and the store backend — rendered as Prometheus exposition text, so a Prometheus / ' +
          'Grafana scrape job can read the API directly instead of shimming the JSON endpoint. ' +
          'Every series is a gauge (the counts describe the retained chain, which archiving can ' +
          'shrink); totals are the sums of the per-kind / per-agent / per-endpoint series. ' +
          'Polling writes nothing.',
        responses: {
          '200': {
            description: 'Current metrics in Prometheus exposition format.',
            content: { 'text/plain': { schema: { type: 'string' } } },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/v1/approvers/stats': {
      get: {
        tags: ['Observability'],
        summary: 'Approver activity stats',
        description:
          'Read-only. Per-approver approvals, denies, quorum contributions, and median ' +
          'time-to-resolve over a recent window, so an operator can see whether approval duty ' +
          'is balanced or one person is the bottleneck. Derived from the retained audit chain ' +
          'at request time (APPROVAL / DENIAL entries; archived slices are not counted, and ' +
          'audit.entries says how much chain the counts cover). A repeat quorum tap and a ' +
          'non-roster rejection write no entry, so neither inflates a count. Time-to-resolve ' +
          'runs from the hold-raised DECISION entry (looked up over the whole retained chain, ' +
          'so a hold raised before the window still contributes) to the resolution; a ' +
          'resolution whose hold entry was pruned counts but contributes no duration sample. ' +
          'Polling writes nothing.',
        parameters: [
          {
            name: 'windowHours',
            in: 'query',
            description: 'Window in hours (default 24, clamped 1..168).',
            schema: { type: 'integer', default: 24, minimum: 1, maximum: 168 },
          },
        ],
        responses: {
          '200': {
            description: 'Approver activity over the window, busiest first.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ApproverStats' } } },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/v1/wallet/balances': {
      get: {
        tags: ['Assets'],
        summary: 'Wallet balances',
        description:
          'Read-only. The wallet\'s RVN balance plus every asset balance it holds, so an operator ' +
          'or monitoring agent can see what the wallet can fund without simulating an intent for ' +
          'each asset. Only assets with a nonzero wallet balance are listed — an asset fully ' +
          'transferred out disappears from the list. All quantities are decimal strings in base ' +
          'units; polling writes nothing (no intents, no audit entries). A node that cannot answer ' +
          'returns 502. With ?agentId= both figures are that agent\'s own ravend wallet ' +
          '(v0.43.0 — the agent\'s wallet, provisioned when it has none — and its wallet ' +
          'address inside it, v0.41.0 for RVN, v0.42.0 for assets, so an agent sees only ' +
          'what its own wallet can fund). Without it the read is the default (operator) ' +
          'wallet, which no longer includes any agent\'s activity.',
        parameters: [
          {
            name: 'agentId',
            in: 'query',
            required: false,
            schema: { type: 'string' },
            description: 'Agent whose wallet RVN balance to read. Omit for the wallet-wide balance.',
          },
        ],
        responses: {
          '200': {
            description: 'Current wallet balances.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/WalletBalances' } } },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '502': { $ref: '#/components/responses/NodeFailed' },
        },
      },
    },
    '/v1/wallet/address/{agentId}': {
      get: {
        tags: ['Assets'],
        summary: 'Per-agent wallet address',
        description:
          'Read the agent\'s stable wallet address (v0.41.0), minted from the node on first call ' +
          'and tracked in the store afterwards — the same address on every call. Funding checks ' +
          'and fee debiting use this address, so one agent cannot spend another\'s RVN, and ' +
          'since v0.42.0 the funding check\'s asset leg and the mock\'s transfer debit read ' +
          'this address too, so one agent cannot transfer another\'s assets. Since v0.43.0 ' +
          'the address is minted inside the agent\'s own ravend wallet (provisioned when it ' +
          'has none), so submits, funding checks and execution all run inside that wallet. Under ' +
          'auth, a per-agent key may only read its own agent\'s address. A node or store failure ' +
          'returns 502.',
        parameters: [
          {
            name: 'agentId',
            in: 'path',
            required: true,
            schema: { type: 'string' },
            description: 'Agent identity.',
          },
        ],
        responses: {
          '200': {
            description: 'The agent\'s wallet address.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['agentId', 'address'],
                  properties: {
                    agentId: { type: 'string', description: 'Agent identity.' },
                    address: { type: 'string', description: 'The agent\'s stable wallet address.' },
                  },
                },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '502': { $ref: '#/components/responses/NodeFailed' },
        },
      },
    },
    '/v1/wallets': {
      post: {
        tags: ['Assets'],
        summary: 'Provision an agent wallet address',
        responses: {
          '200': {
            description: 'A fresh address from the node.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['address'],
                  properties: { address: { type: 'string', description: 'New Ravencoin address.' } },
                },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/v1/assets/issue': {
      post: {
        tags: ['Assets'],
        summary: 'Issue a new asset',
        description:
          'Policy-gated like every submit. ALLOW executes immediately (200 + txid); ' +
          'REQUIRE_APPROVAL holds for a human (202); DENY returns 403; an exhausted ' +
          'rate-limit bucket returns 429 with a DENY decision; a node failure returns 502. ' +
          'Funding gate (v0.37.0): a policy ALLOW the wallet cannot fund is refused ' +
          'before execution (403 DENY with INSUFFICIENT_ASSET_BALANCE / ' +
          'INSUFFICIENT_RVN_BALANCE and a `funding` object) instead of failing at the node. ' +
          'IPFS metadata gate (v0.53.0): when a gateway is configured, a policy ALLOW ' +
          'whose `ipfsHash` does not resolve through it (or whose fetched content misses ' +
          '`expectedSha256`) is refused the same way (403 DENY with ' +
          'IPFS_METADATA_UNRESOLVABLE / IPFS_METADATA_MISMATCH and a `metadata` object). ' +
          'A held issue is re-checked the same way at approval time (v0.54.0).',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'qty', 'toAddress'],
                properties: {
                  name: { type: 'string', description: 'Asset name, uppercased by the server.', example: 'DEMOCOIN' },
                  qty: { type: 'string', description: 'Quantity in base units (decimal string).' },
                  toAddress: { type: 'string', description: 'Destination address.' },
                  agentId: { type: 'string', description: 'Agent identity. Defaults to the key\'s agent (auth on) or agent-1 (auth off).' },
                  units: { type: 'integer', description: 'Decimal places (default 0).' },
                  reissuable: { type: 'boolean', description: 'Whether the asset stays reissuable (default true).' },
                  ipfsHash: { type: 'string', description: 'Optional IPFS/Txid hash attached to the asset.' },
                  expectedSha256: { type: 'string', description: 'Optional expected SHA-256 hex (64 chars) of the content ipfsHash should resolve to; verified at submit time when a gateway is configured. A malformed value is a 400.' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'ALLOW — executed.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '202': { description: 'REQUIRE_APPROVAL — held for a human approver.', content: { 'application/json': { schema: { $ref: '#/components/schemas/HeldResult' } } } },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { description: 'DENY, agent mismatch, or scope insufficient.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '429': { description: 'Rate limit exceeded (DENY decision with reason RATE_LIMIT_EXCEEDED).', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '502': { $ref: '#/components/responses/NodeFailed' },
        },
      },
    },
    '/v1/assets/reissue': {
      post: {
        tags: ['Assets'],
        summary: 'Reissue more supply of an existing reissuable asset',
        description:
          'Policy-gated exactly like an issue (per-op cap, 24h issue budget, approval threshold, ' +
          'destination allowlist, asset-name pattern). Optional extras: `reissuable` flips the ' +
          'reissuable flag, `newUnits` (0–8) replaces the decimal places, `newIpfsHash` replaces the ' +
          'IPFS/Txid hash — ravend\'s params are positional, so `newUnits` is required when ' +
          '`newIpfsHash` is set. Unknown asset: 502. When a gateway is configured, the new hash ' +
          'is verified to resolve at submit time (IPFS_METADATA_UNRESOLVABLE on a dead hash), ' +
          'and `expectedSha256` (64 hex chars) checks the fetched content against a digest.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'qty', 'toAddress'],
                properties: {
                  name: { type: 'string', description: 'Existing reissuable asset name.' },
                  qty: { type: 'string', description: 'Additional quantity in base units (decimal string).' },
                  toAddress: { type: 'string', description: 'Destination address.' },
                  agentId: { type: 'string', description: 'Agent identity (default: the key\'s agent, or agent-1).' },
                  reissuable: { type: 'boolean', description: 'Flip the reissuable flag.' },
                  newUnits: { type: 'integer', minimum: 0, maximum: 8, description: 'Replace the decimal places (0–8). Required when newIpfsHash is set.' },
                  newIpfsHash: { type: 'string', description: 'Replace the IPFS/Txid hash.' },
                  expectedSha256: { type: 'string', description: 'Optional expected SHA-256 hex (64 chars) of the content newIpfsHash should resolve to; verified at submit time when a gateway is configured. A malformed value is a 400.' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'ALLOW — executed.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '202': { description: 'REQUIRE_APPROVAL — held for a human approver.', content: { 'application/json': { schema: { $ref: '#/components/schemas/HeldResult' } } } },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { description: 'DENY, agent mismatch, or scope insufficient.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '429': { description: 'Rate limit exceeded.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '502': { $ref: '#/components/responses/NodeFailed' },
        },
      },
    },
    '/v1/assets/issue-subasset': {
      post: {
        tags: ['Assets'],
        summary: 'Issue a sub-asset under an existing parent asset',
        description:
          'Policy-gated like an issue, except the asset-name pattern is applied to every ' +
          'slash-separated segment. The name must contain `/` (PARENT/SUB; nested PARENT/CHILD/GRAND ' +
          'works when the immediate parent exists). Unknown parent: 502. When a gateway is configured, ' +
          'an `ipfsHash` is verified to resolve at submit time, and `expectedSha256` (64 hex chars) ' +
          'checks the fetched content against a digest.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'qty', 'toAddress'],
                properties: {
                  name: { type: 'string', description: 'Sub-asset name, e.g. MYCOIN/REWARDS (parent must exist).' },
                  qty: { type: 'string', description: 'Quantity in base units (decimal string).' },
                  toAddress: { type: 'string', description: 'Destination address.' },
                  agentId: { type: 'string', description: 'Agent identity (default: the key\'s agent, or agent-1).' },
                  units: { type: 'integer', description: 'Decimal places (default 0).' },
                  reissuable: { type: 'boolean', description: 'Whether the sub-asset stays reissuable (default true).' },
                  ipfsHash: { type: 'string', description: 'Optional IPFS/Txid hash attached to the sub-asset.' },
                  expectedSha256: { type: 'string', description: 'Optional expected SHA-256 hex (64 chars) of the content ipfsHash should resolve to; verified at submit time when a gateway is configured. A malformed value is a 400.' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'ALLOW — executed.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '202': { description: 'REQUIRE_APPROVAL — held for a human approver.', content: { 'application/json': { schema: { $ref: '#/components/schemas/HeldResult' } } } },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { description: 'DENY, agent mismatch, or scope insufficient.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '429': { description: 'Rate limit exceeded.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '502': { $ref: '#/components/responses/NodeFailed' },
        },
      },
    },
    '/v1/assets/issue-unique': {
      post: {
        tags: ['Assets'],
        summary: 'Issue a unique asset (Ravencoin NFT)',
        description:
          'Policy-gated like an issue, except the name is ROOT#TAG, the root must exist, and the ' +
          'asset is a singleton: qty is fixed at 1 (omit it, or pass "1" — anything else is a 400), ' +
          'units are 0, and the asset is never reissuable. The root may itself be a sub-asset ' +
          '(ART/DAVINCI#MONALISA). Unknown root: 502. When a gateway is configured, an `ipfsHash` ' +
          'is verified to resolve at submit time, and `expectedSha256` (64 hex chars) checks the ' +
          'fetched content against a digest.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'toAddress'],
                properties: {
                  name: { type: 'string', description: 'Unique asset name, ROOT#TAG (root must exist).' },
                  qty: { type: 'string', description: 'Must be "1" when given; defaults to "1".', enum: ['1'] },
                  toAddress: { type: 'string', description: 'Destination address.' },
                  agentId: { type: 'string', description: 'Agent identity (default: the key\'s agent, or agent-1).' },
                  ipfsHash: { type: 'string', description: 'Optional IPFS/Txid hash attached to the asset.' },
                  expectedSha256: { type: 'string', description: 'Optional expected SHA-256 hex (64 chars) of the content ipfsHash should resolve to; verified at submit time when a gateway is configured. A malformed value is a 400.' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'ALLOW — executed.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '202': { description: 'REQUIRE_APPROVAL — held for a human approver.', content: { 'application/json': { schema: { $ref: '#/components/schemas/HeldResult' } } } },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { description: 'DENY, agent mismatch, or scope insufficient.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '429': { description: 'Rate limit exceeded.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '502': { $ref: '#/components/responses/NodeFailed' },
        },
      },
    },
    '/v1/assets/issue-restricted': {
      post: {
        tags: ['Assets'],
        summary: 'Issue a restricted asset ($NAME) with a verifier string',
        description:
          'Policy-gated like an issue, except the name is $-prefixed (the root may itself be a ' +
          'restricted sub-asset, e.g. $PARENT/CHILD) and the asset-name pattern is applied to the ' +
          'name after the leading `$` (like freeze/unfreeze — the default pattern matches the ' +
          'remainder, so it does not block a restricted issue by itself; the documented opt-in ' +
          'pattern is `^\\$?[A-Z0-9._]{3,30}$`). The verifierString ' +
          'is a boolean expression over #QUALIFIER tags (e.g. "#KYC & #ACCREDITED") a transfer of ' +
          'this asset must satisfy; it is recorded on the asset at issuance and replayed at ' +
          'approval time for held intents. The funding gate covers the 100 RVN restricted issuance ' +
          'fee plus the estimated miner fee. Malformed verifier syntax or a duplicate name: 502. ' +
          'When a gateway is configured, an `ipfsHash` is verified to resolve at submit time, and ' +
          '`expectedSha256` (64 hex chars) checks the fetched content against a digest.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'qty', 'toAddress'],
                properties: {
                  name: { type: 'string', description: 'Restricted asset name, e.g. $MYCOIN (must start with $).' },
                  qty: { type: 'string', description: 'Quantity in base units (decimal string).' },
                  toAddress: { type: 'string', description: 'Destination address.' },
                  agentId: { type: 'string', description: 'Agent identity (default: the key\'s agent, or agent-1).' },
                  units: { type: 'integer', description: 'Decimal places (default 0).' },
                  reissuable: { type: 'boolean', description: 'Whether the asset stays reissuable (default true).' },
                  ipfsHash: { type: 'string', description: 'Optional IPFS/Txid hash attached to the asset.' },
                  verifierString: { type: 'string', description: 'Optional verifier string, e.g. "#KYC & #ACCREDITED" (empty means no tag restriction).' },
                  expectedSha256: { type: 'string', description: 'Optional expected SHA-256 hex (64 chars) of the content ipfsHash should resolve to; verified at submit time when a gateway is configured. A malformed value is a 400.' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'ALLOW — executed.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '202': { description: 'REQUIRE_APPROVAL — held for a human approver.', content: { 'application/json': { schema: { $ref: '#/components/schemas/HeldResult' } } } },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { description: 'DENY, agent mismatch, or scope insufficient.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '429': { description: 'Rate limit exceeded.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '502': { $ref: '#/components/responses/NodeFailed' },
        },
      },
    },
    '/v1/assets/issue-qualifier': {
      post: {
        tags: ['Assets'],
        summary: 'Issue a qualifier asset (#NAME)',
        description:
          'Policy-gated like an issue, except the name is #-prefixed (the root may itself be a ' +
          'sub-qualifier, e.g. #PARENT/CHILD) and the asset-name pattern is applied to the ' +
          'name after the leading `#` (like addtag / removetag — the default pattern matches the ' +
          'remainder, so it does not block a qualifier issue by itself; the documented opt-in ' +
          'pattern is `^\\\\#?[A-Z0-9._]{3,30}$`). The issued qualifier is recorded in the ' +
          'qualifier set, so addTag / removeTag can enforce that the qualifier was actually ' +
          'issued. The funding gate covers the 1000 RVN qualifier issuance fee plus the ' +
          'estimated miner fee. Malformed name or a duplicate name: 502. ' +
          'When a gateway is configured, an `ipfsHash` is verified to resolve at submit time, and ' +
          '`expectedSha256` (64 hex chars) checks the fetched content against a digest.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'qty', 'toAddress'],
                properties: {
                  name: { type: 'string', description: 'Qualifier asset name, e.g. #KYC (must start with #).' },
                  qty: { type: 'string', description: 'Quantity in base units (decimal string).' },
                  toAddress: { type: 'string', description: 'Destination address.' },
                  agentId: { type: 'string', description: 'Agent identity (default: the key\'s agent, or agent-1).' },
                  units: { type: 'integer', description: 'Decimal places (default 0).' },
                  reissuable: { type: 'boolean', description: 'Whether the asset stays reissuable (default true).' },
                  ipfsHash: { type: 'string', description: 'Optional IPFS/Txid hash attached to the asset.' },
                  expectedSha256: { type: 'string', description: 'Optional expected SHA-256 hex (64 chars) of the content ipfsHash should resolve to; verified at submit time when a gateway is configured. A malformed value is a 400.' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'ALLOW — executed.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '202': { description: 'REQUIRE_APPROVAL — held for a human approver.', content: { 'application/json': { schema: { $ref: '#/components/schemas/HeldResult' } } } },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { description: 'DENY, agent mismatch, or scope insufficient.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '429': { description: 'Rate limit exceeded.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '502': { $ref: '#/components/responses/NodeFailed' },
        },
      },
    },
    '/v1/assets/freeze': {
      post: {
        tags: ['Assets'],
        summary: 'Freeze an address for a restricted asset',
        description:
          'Policy-gated like a transfer (per-op transfer cap, transfer approval threshold, ' +
          'destination allowlist) — the asset-name pattern is applied to the name after the ' +
          'leading `$`, so the default pattern denies every freeze until the operator opts in ' +
          'with a pattern like `^\\$?[A-Z0-9._]{3,30}$`. The address is the freeze target, ' +
          'not a funds destination, but it is the intent\'s destination, so the allowlist and ' +
          'blocked gates read it like a transfer\'s. A freeze has no quantity: qty is fixed at 1 ' +
          '(omit it, or pass "1" — anything else is a 400). The only cost is the estimated miner ' +
          'fee, so the funding gate refuses a policy ALLOW the wallet cannot fund with ' +
          'INSUFFICIENT_RVN_BALANCE. Unknown or non-restricted asset, or an already-frozen ' +
          'address: 502.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'address'],
                properties: {
                  name: { type: 'string', description: 'Restricted asset name, e.g. $MYCOIN (must exist and be restricted).' },
                  address: { type: 'string', description: 'Address to freeze for this asset.' },
                  toAddress: { type: 'string', description: 'Alias for address.' },
                  qty: { type: 'string', description: 'Must be "1" when given; defaults to "1".', enum: ['1'] },
                  agentId: { type: 'string', description: 'Agent identity (default: the key\'s agent, or agent-1).' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'ALLOW — executed.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '202': { description: 'REQUIRE_APPROVAL — held for a human approver.', content: { 'application/json': { schema: { $ref: '#/components/schemas/HeldResult' } } } },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { description: 'DENY, agent mismatch, or scope insufficient.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '429': { description: 'Rate limit exceeded.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '502': { $ref: '#/components/responses/NodeFailed' },
        },
      },
    },
    '/v1/assets/unfreeze': {
      post: {
        tags: ['Assets'],
        summary: 'Unfreeze an address for a restricted asset',
        description:
          'The mirror of the freeze route: after this the address can send or receive that ' +
          'asset again. Policy-gated like a freeze (and therefore like a transfer) — the ' +
          'asset-name pattern is applied to the name after the leading `$`, so the default ' +
          'pattern denies every unfreeze until the operator opts in with a pattern like ' +
          '`^\\$?[A-Z0-9._]{3,30}$`. The address is the unfreeze target, not a funds ' +
          'destination, but it is the intent\'s destination, so the allowlist and blocked ' +
          'gates read it like a transfer\'s. An unfreeze has no quantity: qty is fixed at 1 ' +
          '(omit it, or pass "1" — anything else is a 400). The only cost is the estimated miner ' +
          'fee, so the funding gate refuses a policy ALLOW the wallet cannot fund with ' +
          'INSUFFICIENT_RVN_BALANCE. Unknown or non-restricted asset, or an address that is not ' +
          'currently frozen: 502.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'address'],
                properties: {
                  name: { type: 'string', description: 'Restricted asset name, e.g. $MYCOIN (must exist and be restricted).' },
                  address: { type: 'string', description: 'Address to unfreeze for this asset.' },
                  toAddress: { type: 'string', description: 'Alias for address.' },
                  qty: { type: 'string', description: 'Must be "1" when given; defaults to "1".', enum: ['1'] },
                  agentId: { type: 'string', description: 'Agent identity (default: the key\'s agent, or agent-1).' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'ALLOW — executed.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '202': { description: 'REQUIRE_APPROVAL — held for a human approver.', content: { 'application/json': { schema: { $ref: '#/components/schemas/HeldResult' } } } },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { description: 'DENY, agent mismatch, or scope insufficient.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '429': { description: 'Rate limit exceeded.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '502': { $ref: '#/components/responses/NodeFailed' },
        },
      },
    },
    '/v1/assets/add-tag': {
      post: {
        tags: ['Assets'],
        summary: 'Assign a qualifier tag to an address',
        description:
          'Policy-gated like a transfer (per-op transfer cap, transfer approval threshold, ' +
          'destination allowlist) — the asset-name pattern is applied to the name after the ' +
          'leading `#`, so the default pattern denies every addtag until the operator opts in ' +
          'with a pattern like `^#?[A-Z0-9._]{3,30}$`. The address is the tag target, ' +
          'not a funds destination, but it is the intent\'s destination, so the allowlist and ' +
          'blocked gates read it like a transfer\'s. A tag assignment has no quantity: qty is fixed at 1 ' +
          '(omit it, or pass "1" — anything else is a 400). The only cost is the estimated miner ' +
          'fee, so the funding gate refuses a policy ALLOW the wallet cannot fund with ' +
          'INSUFFICIENT_RVN_BALANCE. Unknown or malformed qualifier, or an address that already ' +
          'holds the tag: 502.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['qualifier', 'address'],
                properties: {
                  qualifier: { type: 'string', description: 'Qualifier name, e.g. #KYC (must be well-formed).' },
                  name: { type: 'string', description: 'Alias for qualifier.' },
                  address: { type: 'string', description: 'Address to assign the tag to.' },
                  toAddress: { type: 'string', description: 'Alias for address.' },
                  qty: { type: 'string', description: 'Must be "1" when given; defaults to "1".', enum: ['1'] },
                  agentId: { type: 'string', description: 'Agent identity (default: the key\'s agent, or agent-1).' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'ALLOW — executed.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '202': { description: 'REQUIRE_APPROVAL — held for a human approver.', content: { 'application/json': { schema: { $ref: '#/components/schemas/HeldResult' } } } },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { description: 'DENY, agent mismatch, or scope insufficient.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '429': { description: 'Rate limit exceeded.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '502': { $ref: '#/components/responses/NodeFailed' },
        },
      },
    },
    '/v1/assets/remove-tag': {
      post: {
        tags: ['Assets'],
        summary: 'Remove a qualifier tag from an address',
        description:
          'The mirror of the add-tag route: after this the address no longer holds the ' +
          '`#QUALIFIER` tag. Policy-gated like an addtag (and therefore like a transfer) — the ' +
          'asset-name pattern is applied to the name after the leading `#`, so the default ' +
          'pattern denies every removetag until the operator opts in with a pattern like ' +
          '`^#?[A-Z0-9._]{3,30}$`. The address is the tag target, not a funds ' +
          'destination, but it is the intent\'s destination, so the allowlist and blocked ' +
          'gates read it like a transfer\'s. A tag removal has no quantity: qty is fixed at 1 ' +
          '(omit it, or pass "1" — anything else is a 400). The only cost is the estimated miner ' +
          'fee, so the funding gate refuses a policy ALLOW the wallet cannot fund with ' +
          'INSUFFICIENT_RVN_BALANCE. Unknown or malformed qualifier, or an address that does not ' +
          'currently hold the tag: 502.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['qualifier', 'address'],
                properties: {
                  qualifier: { type: 'string', description: 'Qualifier name, e.g. #KYC (must be well-formed).' },
                  name: { type: 'string', description: 'Alias for qualifier.' },
                  address: { type: 'string', description: 'Address to remove the tag from.' },
                  toAddress: { type: 'string', description: 'Alias for address.' },
                  qty: { type: 'string', description: 'Must be "1" when given; defaults to "1".', enum: ['1'] },
                  agentId: { type: 'string', description: 'Agent identity (default: the key\'s agent, or agent-1).' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'ALLOW — executed.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '202': { description: 'REQUIRE_APPROVAL — held for a human approver.', content: { 'application/json': { schema: { $ref: '#/components/schemas/HeldResult' } } } },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { description: 'DENY, agent mismatch, or scope insufficient.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '429': { description: 'Rate limit exceeded.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '502': { $ref: '#/components/responses/NodeFailed' },
        },
      },
    },
    '/v1/assets/transfer': {
      post: {
        tags: ['Assets'],
        summary: 'Transfer an asset',
        description:
          'Policy-gated: per-op transfer cap, approval threshold, destination allowlist, and the ' +
          'transfer rate-limit bucket. Same status codes as issue. Restricted-tag gate (v0.57.0): ' +
          'a transfer of a $-prefixed restricted asset whose destination qualifier tags do not ' +
          'satisfy the asset\'s verifier string is refused with a 403 DENY ' +
          '(DESTINATION_MISSING_QUALIFIER_TAG) and a `tagCheck` object instead of executing; the ' +
          'asset-name pattern is applied to the name after the $.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['assetName', 'qty', 'destination'],
                properties: {
                  assetName: { type: 'string', description: 'Asset to transfer.' },
                  qty: { type: 'string', description: 'Quantity in base units (decimal string).' },
                  destination: { type: 'string', description: 'Destination address.' },
                  agentId: { type: 'string', description: 'Agent identity (default: the key\'s agent, or agent-1).' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'ALLOW — executed.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '202': { description: 'REQUIRE_APPROVAL — held for a human approver.', content: { 'application/json': { schema: { $ref: '#/components/schemas/HeldResult' } } } },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { description: 'DENY, agent mismatch, or scope insufficient.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '429': { description: 'Rate limit exceeded.', content: { 'application/json': { schema: { $ref: '#/components/schemas/SubmitResult' } } } },
          '502': { $ref: '#/components/responses/NodeFailed' },
        },
      },
    },
    '/v1/assets': {
      get: {
        tags: ['Assets'],
        summary: 'List assets known to the node',
        parameters: [
          {
            name: 'pattern',
            in: 'query',
            description: 'Glob pattern, e.g. DEMO* (default *).',
            schema: { type: 'string', default: '*' },
          },
        ],
        responses: {
          '200': {
            description: 'Asset names.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['assets'],
                  properties: { assets: { type: 'array', items: { type: 'string' } } },
                },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/v1/assets/{name}': {
      get: {
        tags: ['Assets'],
        summary: 'Asset details',
        parameters: [
          {
            name: 'name',
            in: 'path',
            required: true,
            schema: { type: 'string' },
          },
        ],
        responses: {
          '200': {
            description: 'Asset data from the node.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/AssetData' } } },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '404': { description: 'Unknown asset.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
        },
      },
    },
    '/v1/assets/tags/{address}': {
      get: {
        tags: ['Assets'],
        summary: 'List the qualifier tags an address holds',
        description:
          'Read-only (v0.49.0): the `#QUALIFIER` tags assigned to the address, sorted, empty when ' +
          'none. An address holding a tag is allowed to receive restricted assets that require it, ' +
          'so this is the check a monitoring agent runs before (or after) a restricted transfer. ' +
          'Polling it writes nothing. A node that cannot answer is a 502.',
        parameters: [
          {
            name: 'address',
            in: 'path',
            required: true,
            schema: { type: 'string' },
          },
        ],
        responses: {
          '200': {
            description: 'The address and its qualifier tags.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['address', 'tags'],
                  properties: {
                    address: { type: 'string' },
                    tags: { type: 'array', items: { type: 'string' } },
                  },
                },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '502': { $ref: '#/components/responses/NodeFailed' },
        },
      },
    },
    '/v1/assets/check-tag': {
      get: {
        tags: ['Assets'],
        summary: 'Check whether an address holds a qualifier tag',
        description:
          'Read-only (v0.49.0): the gate check for a restricted transfer — `tagged` is true when ' +
          'the address holds the `#QUALIFIER` tag, false otherwise (including an unknown address ' +
          'or qualifier). Qualifier names are uppercased like asset names. Polling it writes ' +
          'nothing. A node that cannot answer is a 502.',
        parameters: [
          {
            name: 'address',
            in: 'query',
            required: true,
            schema: { type: 'string' },
          },
          {
            name: 'qualifier',
            in: 'query',
            required: true,
            schema: { type: 'string', description: 'Qualifier tag, e.g. #KYC.' },
          },
        ],
        responses: {
          '200': {
            description: 'The address, the qualifier, and whether it holds the tag.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['address', 'qualifier', 'tagged'],
                  properties: {
                    address: { type: 'string' },
                    qualifier: { type: 'string' },
                    tagged: { type: 'boolean' },
                  },
                },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '502': { $ref: '#/components/responses/NodeFailed' },
        },
      },
    },
    '/v1/assets/addresses-for-tag': {
      get: {
        tags: ['Assets'],
        summary: 'List the addresses holding a qualifier tag',
        description:
          'Read-only (v0.49.0): the addresses holding the `#QUALIFIER` tag, sorted, empty when no ' +
          'address holds it — the qualifier-side view of the tag assignments, i.e. who is allowed ' +
          'to receive a restricted asset requiring this tag. Qualifier names are uppercased like ' +
          'asset names. Polling it writes nothing. A node that cannot answer is a 502.',
        parameters: [
          {
            name: 'qualifier',
            in: 'query',
            required: true,
            schema: { type: 'string', description: 'Qualifier tag, e.g. #KYC.' },
          },
        ],
        responses: {
          '200': {
            description: 'The qualifier and the addresses holding it.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['qualifier', 'addresses'],
                  properties: {
                    qualifier: { type: 'string' },
                    addresses: { type: 'array', items: { type: 'string' } },
                  },
                },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '502': { $ref: '#/components/responses/NodeFailed' },
        },
      },
    },
    '/v1/registry': {
      get: {
        tags: ['Registry'],
        summary: 'Registry explorer UI',
        description:
          'A single self-contained HTML page (no framework, no external assets) for searching the ' +
          'indexed registry, viewing an asset\'s metadata and verification status, and verifying a ' +
          'sha256. It talks only to the registry API on the same origin, so it works offline on a ' +
          'seeded DB. Unauthenticated like /v1/docs when auth is off; a per-agent key needs the ' +
          '\'read\' scope when auth is on.',
        responses: {
          '200': {
            description: 'The explorer page as HTML.',
            content: { 'text/html': { schema: { type: 'string' } } },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/v1/registry/assets': {
      get: {
        tags: ['Registry'],
        summary: 'Search indexed registry assets',
        description:
          'Read-only search over the indexed DB (SQLite) — never the live node. Filters combine ' +
          '(AND): kind (MODEL | DATASET | OUTPUT | LICENSE | CREDENTIAL | AGENT), agent (\'7F3A\' or ' +
          '\'AGENT/7F3A\', matching the metadata issuer_agent or the AGENT/<id> name prefix), ' +
          'base_model, eval_min (verifier-trusted scores only count toward the threshold in the ' +
          'sense that the score itself is stored; trust is reported per asset as evalTrusted), ' +
          'name (case-insensitive substring). Returns indexed assets with their validated metadata.',
        parameters: [
          { name: 'kind', in: 'query', required: false, schema: { type: 'string', enum: ['MODEL', 'DATASET', 'OUTPUT', 'LICENSE', 'CREDENTIAL', 'AGENT'] } },
          { name: 'agent', in: 'query', required: false, schema: { type: 'string' }, description: 'Agent short id (7F3A) or full id (AGENT/7F3A).' },
          { name: 'base_model', in: 'query', required: false, schema: { type: 'string' } },
          { name: 'eval_min', in: 'query', required: false, schema: { type: 'number', minimum: 0, maximum: 1 } },
          { name: 'name', in: 'query', required: false, schema: { type: 'string' }, description: 'Case-insensitive substring of the asset name.' },
          { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 500, default: 100 } },
        ],
        responses: {
          '200': {
            description: 'Matching indexed assets.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['assets', 'count'],
                  properties: {
                    assets: { type: 'array', items: { $ref: '#/components/schemas/RegistryAsset' } },
                    count: { type: 'integer' },
                  },
                },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/v1/registry/assets/{name}': {
      get: {
        tags: ['Registry'],
        summary: 'One indexed registry asset',
        description:
          'The indexed record for one asset name (URL-encode `/` and `#`, as with GET /v1/assets/{name}). ' +
          'Includes the on-chain ipfsHash, the validated IPFS metadata, the metadata status ' +
          '(verified / unverifiable / invalid) and whether its eval score is verifier-trusted.',
        parameters: [
          { name: 'name', in: 'path', required: true, schema: { type: 'string' }, description: 'Asset name, e.g. OUTPUT%23TASK-99120.' },
        ],
        responses: {
          '200': {
            description: 'The indexed asset.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/RegistryAsset' } } },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '404': { description: 'Asset is not in the registry index.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
        },
      },
    },
    '/v1/registry/verify': {
      get: {
        tags: ['Registry'],
        summary: 'Verify a sha256 against the indexed metadata',
        description:
          'Compares the supplied sha256 (case-insensitive) with the sha256 in the asset\'s indexed ' +
          'metadata: match, mismatch, or unverifiable (asset not indexed, or its metadata carries ' +
          'no sha256). An unknown asset is a 404 with result unverifiable.',
        parameters: [
          { name: 'asset', in: 'query', required: true, schema: { type: 'string' }, description: 'Asset name, e.g. OUTPUT#TASK-99120.' },
          { name: 'sha256', in: 'query', required: true, schema: { type: 'string' }, description: 'The sha256 to compare, 64 hex chars.' },
        ],
        responses: {
          '200': {
            description: 'The verification outcome.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/RegistryVerifyResult' } } },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '404': { description: 'Asset is not in the registry index (result unverifiable).', content: { 'application/json': { schema: { $ref: '#/components/schemas/RegistryVerifyResult' } } } },
        },
      },
    },
    '/v1/registry/agents/{agentId}/assets': {
      get: {
        tags: ['Registry'],
        summary: 'Indexed assets for one agent',
        description:
          'Every indexed asset whose metadata issuer_agent is the agent, or whose name sits under ' +
          'the agent\'s AGENT/<id> prefix. agentId is the short id (7F3A) or the full id (AGENT/7F3A).',
        parameters: [
          { name: 'agentId', in: 'path', required: true, schema: { type: 'string' }, description: 'Agent short id or full id.' },
        ],
        responses: {
          '200': {
            description: 'The agent\'s indexed assets.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['agentId', 'assets', 'count'],
                  properties: {
                    agentId: { type: 'string' },
                    assets: { type: 'array', items: { $ref: '#/components/schemas/RegistryAsset' } },
                    count: { type: 'integer' },
                  },
                },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/v1/intents/simulate': {
      post: {
        tags: ['Intents'],
        summary: 'Dry-run an intent through the policy engine',
        description:
          'Returns the decision the policy WOULD make — ALLOW / REQUIRE_APPROVAL / DENY with reason ' +
          'codes — without persisting the intent, recording issue spend, touching the audit chain, ' +
          'notifying approvers, executing anything, or spending a rate-limit token. The returned ' +
          'decision id is `sim-<uuid>` and refers to nothing stored: approving it 404s. Field ' +
          'aliases `name` / `toAddress` are accepted; for op `unique` the qty is normalized to "1". ' +
          'Balance-aware: when the policy decision is ALLOW, the wallet balance is checked too ' +
          '(read-only) — a transfer needs the wallet to hold the qty, a supply-creating op needs ' +
          'enough RVN for the issuance fee plus the estimated miner fee (from the node fee rate ' +
          'and the estimated transaction size; a transfer needs enough RVN for the miner fee on ' +
          'top of the asset qty, a freeze, unfreeze, addtag, or removetag needs enough RVN for the miner fee alone) — and an ALLOW the wallet cannot fund is reported as ' +
          'DENY with INSUFFICIENT_ASSET_BALANCE / INSUFFICIENT_RVN_BALANCE, with the `funding` ' +
          'object carrying the requirement and the balance seen. When the node cannot estimate a ' +
          'fee rate the check degrades to the issuance fee / asset qty alone. A policy DENY or hold carries no ' +
          '`funding` object. IPFS metadata (v0.53.0): when a gateway is configured and the intent ' +
          'carries an ipfs hash (`ipfsHash` for issue / subasset / unique / restricted, `newIpfsHash` for reissue), ' +
          'the hash is verified to resolve through the gateway — and, when `expectedSha256` is given, ' +
          'the fetched content is hashed and compared. A dead hash (gateway 404) or a digest mismatch ' +
          'turns the ALLOW into a DENY with IPFS_METADATA_UNRESOLVABLE / IPFS_METADATA_MISMATCH, with ' +
          'the `metadata` object carrying the verdict; a gateway that cannot answer leaves the ALLOW ' +
          'untouched (`verified: null`). With no gateway configured the check never runs and no ' +
          '`metadata` object appears. Restricted tags (v0.57.0): a simulated transfer of a ' +
          '$-prefixed restricted asset is checked against the destination\'s qualifier tags — a ' +
          'miss turns the ALLOW into a DENY with DESTINATION_MISSING_QUALIFIER_TAG and a ' +
          '`tagCheck` object; a node that cannot answer leaves the ALLOW untouched ' +
          '(`satisfied: null`).',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['op', 'qty', 'destination'],
                properties: {
                  op: { type: 'string', enum: ['issue', 'transfer', 'reissue', 'subasset', 'unique', 'restricted', 'qualifier', 'freeze', 'unfreeze', 'addtag', 'removetag'], description: 'Operation to simulate.' },
                  assetName: { type: 'string', description: 'Asset name (alias: name).' },
                  name: { type: 'string', description: 'Alias for assetName.' },
                  qty: { type: 'string', description: 'Quantity in base units (decimal string). Defaults to "1" for op unique, freeze, unfreeze, addtag, or removetag.' },
                  destination: { type: 'string', description: 'Destination address (alias: toAddress).' },
                  toAddress: { type: 'string', description: 'Alias for destination.' },
                  agentId: { type: 'string', description: 'Agent identity (default: the key\'s agent, or agent-1).' },
                  ipfsHash: { type: 'string', description: 'IPFS/Txid hash to verify (issue / subasset / unique / restricted).' },
                  newIpfsHash: { type: 'string', description: 'Replacement IPFS/Txid hash to verify (reissue).' },
                  verifierString: { type: 'string', description: 'Verifier string to record (restricted).' },
                  expectedSha256: { type: 'string', description: 'Optional expected SHA-256 hex (64 chars) of the content the hash should resolve to. A malformed value is a 400.' },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'The simulated decision.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['simulated', 'decision', 'note'],
                  properties: {
                    simulated: { type: 'boolean', const: true },
                    decision: { $ref: '#/components/schemas/Decision' },
                    funding: {
                      type: 'object',
                      description:
                        'Present only when the policy decision was ALLOW: the funding check that ran ' +
                        'against the wallet (read-only). `funded: false` flips the decision to DENY; ' +
                        '`funded: null` means the node could not answer and the ALLOW stands. For a ' +
                        'supply-creating op `requiredBaseUnits` is the issuance fee plus the estimated ' +
                        'miner fee; for a transfer it is the asset qty and the miner fee is checked as ' +
                        'a second RVN leg inside `minerFee`.',
                      properties: {
                        asset: { type: 'string', description: "Asset name, or 'RVN' when the requirement is the issuance fee." },
                        requiredBaseUnits: { type: 'string', description: 'Required amount in base units (decimal string) — issuance fee plus estimated miner fee for a supply-creating op, asset qty for a transfer.' },
                        balanceBaseUnits: { type: 'string', nullable: true, description: 'Wallet balance in base units, or null when unknown (asset not held, or node error).' },
                        funded: { type: 'boolean', nullable: true, description: 'True when the wallet can fund the intent, false when it cannot, null when unknown.' },
                        reasonCode: { type: 'string', enum: ['INSUFFICIENT_ASSET_BALANCE', 'INSUFFICIENT_RVN_BALANCE'] },
                        error: { type: 'string', description: 'Node error message when the balance could not be read.' },
                        minerFee: {
                          type: 'object',
                          description:
                            'The miner-fee leg of the check, from the node fee rate (`estimatesmartfee`) ' +
                            'and the estimated transaction size for this op kind. `requiredBaseUnits` is ' +
                            'null when the node could not estimate a rate — the check then degrades to the ' +
                            'issuance fee / asset qty alone.',
                          properties: {
                            requiredBaseUnits: { type: 'string', nullable: true, description: 'Estimated miner fee in RVN base units, or null when unestimable.' },
                            rateBaseUnitsPerKb: { type: 'string', nullable: true, description: 'Fee rate behind the estimate, RVN base units per kilobyte; null when unestimable.' },
                            estimatedTxSizeVbytes: { type: 'integer', description: 'Estimated transaction size in virtual bytes for this op kind.' },
                            balanceBaseUnits: { type: 'string', nullable: true, description: 'Wallet RVN balance — only for transfers, whose miner fee is a separate RVN requirement from the asset qty.' },
                            error: { type: 'string', description: 'Node error message when the fee rate could not be read.' },
                          },
                        },
                      },
                    },
                    metadata: {
                      type: 'object',
                      description:
                        'Present only when the policy decision was ALLOW, the intent carries an ipfs hash, ' +
                        'and a gateway is configured: the IPFS metadata check that ran (read-only gateway ' +
                        'GET). `verified: false` flips the decision to DENY; `verified: null` means the ' +
                        'gateway could not answer and the ALLOW stands.',
                      properties: {
                        ipfsHash: { type: 'string', nullable: true, description: 'The hash that was verified, or null when the intent carries none.' },
                        verified: { type: 'boolean', nullable: true, description: 'True when the hash resolved (and matched the expected digest, when one was given), false on a definitive failure, null when unknown.' },
                        gateway: { type: 'string', nullable: true, description: 'Gateway base URL the check used, or null when verification is disabled.' },
                        sha256: { type: 'string', description: 'SHA-256 hex of the fetched content, when content was fetched.' },
                        expectedSha256: { type: 'string', description: 'Expected digest the content was compared against, when one was given.' },
                        reasonCode: { type: 'string', enum: ['IPFS_METADATA_UNRESOLVABLE', 'IPFS_METADATA_MISMATCH'], description: 'Reason code reported when verified is false.' },
                        reason: { type: 'string', description: 'Human-readable reason for the verdict.' },
                        error: { type: 'string', description: 'Gateway / fetch error message when the check could not answer.' },
                      },
                    },
                    tagCheck: { $ref: '#/components/schemas/RestrictedTagCheck' },
                    note: { type: 'string' },
                  },
                },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/v1/intents/{id}/approve': {
      post: {
        tags: ['Intents'],
        summary: 'Approve a held intent',
        description:
          'Executes the held intent (re-evaluated against the current policy first — a re-evaluation ' +
          'DENY returns 403 and ends the hold). A hold that became unfundable while it waited is ' +
          'refused at approval time (403 DENY with INSUFFICIENT_ASSET_BALANCE / ' +
          'INSUFFICIENT_RVN_BALANCE and a `funding` object) instead of failing at the node. ' +
          'A held issue whose ipfs hash no longer resolves through the configured gateway — or ' +
          'whose fetched content no longer matches `expectedSha256` — is refused the same way ' +
          '(403 DENY with IPFS_METADATA_UNRESOLVABLE / IPFS_METADATA_MISMATCH and a `metadata` ' +
          'object); a gateway that still cannot answer leaves the approval untouched. ' +
          'A held restricted transfer whose destination tags do not (or no longer) satisfy the ' +
          'asset\'s verifier string is refused the same way (403 DENY with ' +
          'DESTINATION_MISSING_QUALIFIER_TAG and a `tagCheck` object). ' +
          'A quorum hold returns 202 with `approvalsReceived` / ' +
          '`approvalsRequired` until N distinct approvers have approved, then executes on the Nth; ' +
          'the same approver approving twice counts once (202, `alreadyCounted: true`); a non-roster ' +
          'approver gets 403. A deny by any single approver ends the hold outright.',
        parameters: [
          { name: 'id', in: 'path', required: true, description: 'Intent id (not a sim- id).', schema: { type: 'string' } },
        ],
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  approver: { type: 'string', description: 'Approver identity label (default "human"). Telegram taps use "telegram:<name>".' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Executed (or quorum met and executed).', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApprovalResult' } } } },
          '202': { description: 'Quorum approval recorded; more approvers needed.', content: { 'application/json': { schema: { $ref: '#/components/schemas/QuorumProgress' } } } },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { description: 'Denied on re-evaluation, funding, IPFS metadata or restricted-tag check at approval time, non-roster approver, agent mismatch, or scope insufficient.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          '404': { description: 'Unknown intent.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          '409': { description: 'Intent is not pending approval (already ALLOW/DENY).', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          '410': { description: 'Decision expired — submit a new intent.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          '502': { $ref: '#/components/responses/NodeFailed' },
        },
      },
    },
    '/v1/intents/{id}/deny': {
      post: {
        tags: ['Intents'],
        summary: 'Deny a held intent',
        description:
          'Any single approver ends the hold outright — roster or not, quorum or not. The decision ' +
          'becomes DENY with DENIED_BY_OWNER prepended to its reason codes.',
        parameters: [
          { name: 'id', in: 'path', required: true, description: 'Intent id (not a sim- id).', schema: { type: 'string' } },
        ],
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  approver: { type: 'string', description: 'Approver identity label (default "human").' },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Denied.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['intent', 'denied', 'approver'],
                  properties: {
                    intent: { $ref: '#/components/schemas/RvnIntent' },
                    denied: { type: 'boolean', const: true },
                    approver: { type: 'string' },
                  },
                },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { description: 'Unknown intent.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          '409': { description: 'Intent is not pending approval.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          '410': { description: 'Decision expired — submit a new intent.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
        },
      },
    },
    '/v1/intents': {
      get: {
        tags: ['Intents'],
        summary: 'Intent history query',
        description:
          'Past intents with their stored decisions, newest first (v0.59.0), so past activity ' +
          'is queryable without scraping the audit chain. Filters combine (AND): agentId, kind, ' +
          'decision (the stored decision kind — a hold later approved reads ALLOW, a denied hold ' +
          'reads DENY), since/until (inclusive bounds on requestedAtMs, epoch ms or ISO 8601), ' +
          'and limit (default 50, max 500). An unknown kind/decision, an unparseable since/until, ' +
          'a since after until, or a non-positive/non-integer limit is a 400. Under auth a ' +
          'per-agent key queries only its own agent (omitted agentId defaults to it; another ' +
          'agent is a 403); the operator may query any agent or all. Read-only — listing writes ' +
          'nothing and never touches the audit chain.',
        parameters: [
          { name: 'agentId', in: 'query', required: false, description: 'Only this agent. Under auth a per-agent key defaults to its own agent and cannot name another.', schema: { type: 'string' } },
          { name: 'kind', in: 'query', required: false, description: 'Intent kind filter.', schema: { type: 'string', enum: ['issue_asset', 'transfer_asset', 'reissue_asset', 'issue_subasset', 'issue_unique', 'issue_restricted', 'issue_qualifier', 'freeze_asset_address', 'unfreeze_asset_address', 'add_tag', 'remove_tag'] } },
          { name: 'decision', in: 'query', required: false, description: 'Stored decision kind filter.', schema: { type: 'string', enum: ['ALLOW', 'REQUIRE_APPROVAL', 'DENY'] } },
          { name: 'since', in: 'query', required: false, description: 'Inclusive lower bound on requestedAtMs: epoch ms or ISO 8601 date/time.', schema: { type: 'string' } },
          { name: 'until', in: 'query', required: false, description: 'Inclusive upper bound on requestedAtMs: epoch ms or ISO 8601 date/time.', schema: { type: 'string' } },
          { name: 'limit', in: 'query', required: false, description: 'Max intents to return (default 50, max 500; larger values clamp).', schema: { type: 'integer', minimum: 1, maximum: 500, default: 50 } },
        ],
        responses: {
          '200': {
            description: 'Matching intents with their stored decisions, newest first.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['intents', 'count'],
                  properties: {
                    intents: { type: 'array', items: { $ref: '#/components/schemas/IntentHistoryEntry' } },
                    count: { type: 'integer', description: 'Rows returned (the intents array length).' },
                  },
                },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/v1/intents/pending': {
      get: {
        tags: ['Intents'],
        summary: 'Intents awaiting approval',
        responses: {
          '200': {
            description: 'Pending intents with their decisions.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['pending'],
                  properties: {
                    pending: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['intent', 'decision'],
                        properties: {
                          intent: { $ref: '#/components/schemas/RvnIntent' },
                          decision: { $ref: '#/components/schemas/Decision' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/v1/telegram/webhook': {
      post: {
        tags: ['Telegram'],
        summary: 'Telegram callback webhook',
        description:
          'Receives callback queries when the owner taps Approve/Deny on a hold notification. ' +
          'Unauthenticated by API key — when TELEGRAM_WEBHOOK_SECRET is set, the ' +
          '`X-Telegram-Bot-Api-Secret-Token` header must match (403 otherwise). Always answers 200 ' +
          'so Telegram never retries; the outcome is surfaced through answerCallbackQuery and by ' +
          'editing the hold message in place.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                description: 'Telegram Bot API update carrying a callback_query.',
                properties: {
                  callback_query: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      data: { type: 'string', description: 'Encoded approve/deny action + intent id.' },
                      from: { type: 'object', properties: { first_name: { type: 'string' }, username: { type: 'string' } } },
                      message: { type: 'object', properties: { message_id: { type: 'integer' }, chat: { type: 'object', properties: { id: { type: ['integer', 'string'] } } } } },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Update accepted (or ignored when it is not a callback query).',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['ok'],
                  properties: {
                    ok: { type: 'boolean', const: true },
                    ignored: { type: 'string', description: 'Present when the update carried no callback query.' },
                  },
                },
              },
            },
          },
          '403': { description: 'Bad webhook secret.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
        },
      },
    },
    '/v1/ratelimit/{agentId}': {
      get: {
        tags: ['Observability'],
        summary: 'Rate-limit stats for an agent',
        description:
          'Read-only: the snapshot never spends a token and never advances the bucket\'s clock, so ' +
          'polling it can neither throttle nor un-throttle the agent. Agents without a rate-limit ' +
          'pair report `{ limited: false }`; per-kind buckets appear under `kinds`.',
        parameters: [
          { name: 'agentId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: {
          '200': {
            description: 'Bucket snapshot (or unlimited).',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/RateLimitStats' } } },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/v1/anomaly/{agentId}': {
      get: {
        tags: ['Observability'],
        summary: 'Anomaly stats for an agent',
        description:
          'Read-only: how many anomaly holds the gate raised over a recent window, split by signal ' +
          '(QTY_OUTLIER / FIRST_SEEN_DESTINATION_BURST), holds still pending, and the thresholds ' +
          'currently in force. A hold counts when its stored decision carries ANOMALY_SUSPECTED. ' +
          'The read writes nothing.',
        parameters: [
          { name: 'agentId', in: 'path', required: true, schema: { type: 'string' } },
          {
            name: 'windowHours',
            in: 'query',
            description: 'Window in hours (default 24, clamped 1..168).',
            schema: { type: 'integer', default: 24, minimum: 1, maximum: 168 },
          },
        ],
        responses: {
          '200': {
            description: 'Anomaly hold stats.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/AnomalyStats' } } },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/v1/audit': {
      get: {
        tags: ['Observability'],
        summary: 'Hash-chained audit trail',
        description:
          'The tail of the retained audit chain (newest first) plus whether it verifies and the ' +
          'oldest retained entry, the anchor an archive continuity proof checks. Archived slices ' +
          'are not included — they live in the archive files (see POST /v1/audit/archive).',
        parameters: [
          {
            name: 'limit',
            in: 'query',
            description: 'Max entries to return (default 50).',
            schema: { type: 'integer', default: 50 },
          },
        ],
        responses: {
          '200': {
            description: 'Chain validity, tail entries (newest first), and the oldest retained entry.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['chainValid', 'entries', 'oldest'],
                  properties: {
                    chainValid: { type: 'boolean' },
                    entries: { type: 'array', items: { $ref: '#/components/schemas/AuditEntry' } },
                    oldest: {
                      allOf: [{ $ref: '#/components/schemas/AuditEntry' }],
                      nullable: true,
                      description: 'Oldest retained entry (null when the chain is empty); after a retention prune its prevHash is the archive head hash.',
                    },
                  },
                },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/v1/audit/archive': {
      post: {
        tags: ['Observability'],
        summary: 'Archive and prune the audit chain',
        description:
          'Exports every entry older than the cutoff to a JSON archive file with a ' +
          'chain-verification proof, then prunes the archived entries from the live chain. The ' +
          'newest entry is always kept as the chain anchor, so the retained chain stays verifiable — ' +
          'its oldest entry links to the archive head hash (verifyContinuity). At most 10,000 entries ' +
          'per call; `moreMayRemain` says to call again. A broken chain refuses with 500 instead of ' +
          'archiving history away. The proof is recorded in-chain as an AUDIT_ARCHIVED entry.',
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  beforeMs: { type: 'integer', description: 'Epoch-ms cutoff; omitted means "older than the retention policy" (RVN_AUDIT_RETENTION_DAYS, default 90 days).' },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Archive written and entries pruned (or nothing to archive).',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ArchiveResult' } } },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '500': { description: 'Broken chain (refused) or archive file write failed.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
        },
      },
    },
    '/v1/webhooks/dead-letters': {
      get: {
        tags: ['Observability'],
        summary: 'List webhook dead letters',
        description:
          'Webhook deliveries that exhausted their retries (v0.58.0), persisted with their exact ' +
          'payload so a missed decision or execution event can be replayed once the endpoint ' +
          'recovers. Pending letters newest first; `includeResolved=true` also shows letters a ' +
          'replay already landed. Under auth a per-agent key sees only its own agent\'s letters; ' +
          'the operator sees all. Read-only — listing writes nothing.',
        parameters: [
          { name: 'limit', in: 'query', required: false, description: 'Max letters to return (default 50, max 500).', schema: { type: 'integer', minimum: 1, maximum: 500, default: 50 } },
          { name: 'includeResolved', in: 'query', required: false, description: 'Also list letters a replay already landed.', schema: { type: 'boolean', default: false } },
        ],
        responses: {
          '200': {
            description: 'Dead letters plus the pending count.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['deadLetters', 'pending'],
                  properties: {
                    deadLetters: { type: 'array', items: { $ref: '#/components/schemas/WebhookDeadLetter' } },
                    pending: { type: 'integer', description: 'Letters still awaiting a successful replay.' },
                  },
                },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/v1/webhooks/dead-letters/replay': {
      post: {
        tags: ['Observability'],
        summary: 'Replay all pending webhook dead letters',
        description:
          'Re-sends every pending dead letter, oldest first, so a recovered endpoint catches up ' +
          'in event order (v0.58.0). At most `limit` letters per call (default 50, max 200); ' +
          '`moreMayRemain` says to call again. Successes resolve; failures stay pending with ' +
          'updated attempts/lastError. A letter whose agent the endpoint\'s per-agent filter ' +
          '(v0.67.0) now excludes is refused without sending and reported with `filtered: true` ' +
          '(counted in `failed` and in the top-level `filtered`). Always 200 with per-letter ' +
          'results — a still-down ' +
          'endpoint is reported, not an API error. Under auth a per-agent key replays only its ' +
          'own agent\'s letters.',
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  limit: { type: 'integer', minimum: 1, maximum: 200, default: 50, description: 'Max letters to replay in this call.' },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Per-letter replay results.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['attempted', 'delivered', 'failed', 'moreMayRemain', 'pending', 'results'],
                  properties: {
                    attempted: { type: 'integer' },
                    delivered: { type: 'integer' },
                    failed: { type: 'integer' },
                    filtered: { type: 'integer', description: 'Letters refused by the endpoint per-agent filter (v0.67.0); included in failed.' },
                    moreMayRemain: { type: 'boolean' },
                    pending: { type: 'integer' },
                    results: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['id', 'event', 'endpoint', 'ok', 'attempts'],
                        properties: {
                          id: { type: 'string' },
                          event: { type: 'string' },
                          endpoint: { type: 'string' },
                          ok: { type: 'boolean' },
                          attempts: { type: 'integer', description: 'Send attempts this replay made.' },
                          error: { type: 'string', description: 'Present when the replay failed.' },
                          filtered: { type: 'boolean', description: 'Present (true) when the endpoint per-agent filter refused the replay (v0.67.0); nothing was sent.' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/v1/webhooks/dead-letters/{id}/replay': {
      post: {
        tags: ['Observability'],
        summary: 'Replay one webhook dead letter',
        description:
          'Re-sends one dead letter\'s stored payload to its endpoint (v0.58.0), signed with the ' +
          'endpoint\'s current secret when it is still configured and carrying an ' +
          '`x-rvn-replay: 1` header. Unknown id -> 404; already resolved -> 409 (replaying would ' +
          'duplicate the event); another agent\'s letter under a per-agent key -> 403. When every ' +
          'configured entry for the endpoint URL excludes the letter\'s agent under its per-agent ' +
          'filter (v0.67.0) the replay is refused with 409 and `filtered: true` — nothing is sent ' +
          'and the letter is untouched. An endpoint that still refuses answers 502 with the ' +
          'updated letter, still pending.',
        parameters: [
          { name: 'id', in: 'path', required: true, description: 'Dead-letter id from GET /v1/webhooks/dead-letters.', schema: { type: 'string' } },
        ],
        responses: {
          '200': {
            description: 'The replay landed; the letter is resolved.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['delivered', 'attempts', 'deadLetter'],
                  properties: {
                    delivered: { type: 'boolean', const: true },
                    attempts: { type: 'integer' },
                    deadLetter: { $ref: '#/components/schemas/WebhookDeadLetter' },
                  },
                },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { description: 'Unknown dead letter.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          '409': { description: 'Already resolved — the event landed; or refused by the endpoint per-agent filter (v0.67.0, filtered: true).', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          '502': { description: 'Endpoint still did not accept the event; the letter stays pending.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
        },
      },
    },
    '/v1/policies/presets': {
      get: {
        tags: ['Policies'],
        summary: 'List the policy presets',
        description: 'The gallery: conservative (tight caps, low thresholds, empty allowlist), balanced (the Phase-0 default), and permissive (high caps/thresholds, wildcard allowlist, 1h TTL).',
        responses: {
          '200': {
            description: 'Presets keyed by id.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['presets'],
                  properties: {
                    presets: { type: 'object', additionalProperties: { $ref: '#/components/schemas/RvnPolicy' } },
                  },
                },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/v1/policies/{agentId}': {
      get: {
        tags: ['Policies'],
        summary: 'Fetch an agent\'s policy',
        description:
          'Resolves the agent\'s stored policy, falling back to the `*` policy, then the built-in ' +
          'default. A non-operator key may only read its own agent.',
        parameters: [
          { name: 'agentId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: {
          '200': { description: 'The effective policy.', content: { 'application/json': { schema: { $ref: '#/components/schemas/RvnPolicy' } } } },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
      put: {
        tags: ['Policies'],
        summary: 'Replace an agent\'s policy',
        description:
          'Wholesale replace (all required fields must be present; `version` must be 1 and `agentId` ' +
          'must match the path). Rate-limit fields must be set as a pair or neither; quorum fields ' +
          'follow the all-or-nothing rule; anomaly fields must be positive integers. A bad field is ' +
          'a 400 and nothing is stored. The superseded policy is kept in history ' +
          '(GET /v1/policies/:agentId/history) and can be restored with a rollback. ' +
          'Audited as POLICY_REPLACED.',
        parameters: [
          { name: 'agentId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/RvnPolicy' } } },
        },
        responses: {
          '200': {
            description: 'Stored policy.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['policy'],
                  properties: { policy: { $ref: '#/components/schemas/RvnPolicy' } },
                },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/v1/policies/{agentId}/preset': {
      post: {
        tags: ['Policies'],
        summary: 'Apply a preset to an agent',
        description:
          'Same replace semantics as PUT, with optional per-agent `overrides` (any overridable policy ' +
          'field — caps, budgets, thresholds, destination lists, name pattern, TTL, rate limits, ' +
          'anomaly thresholds, quorum fields, roster). Unknown preset / field / malformed value is a ' +
          '400 and nothing is stored. Audited as POLICY_REPLACED naming the preset.',
        parameters: [
          { name: 'agentId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['preset'],
                properties: {
                  preset: { type: 'string', enum: ['conservative', 'balanced', 'permissive'] },
                  overrides: { type: 'object', description: 'Per-agent policy field overrides.', additionalProperties: true },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Applied preset + resulting policy.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['preset', 'policy'],
                  properties: {
                    preset: { type: 'string' },
                    policy: { $ref: '#/components/schemas/RvnPolicy' },
                  },
                },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/v1/policies/{agentId}/preview': {
      post: {
        tags: ['Policies'],
        summary: 'Preview a policy change against recent intents',
        description:
          'Re-evaluates the agent\'s recent intents under a proposed policy — exactly one of ' +
          '`policy` (the full document PUT would store, validated the same way) or `preset` ' +
          'with optional `overrides` — and reports how many stored decisions would have ' +
          'changed (zero-filled `transitions` keyed `STORED->PROPOSED`, plus the changed ' +
          'intents newest first). The replay is chronological at each intent\'s own ' +
          'requestedAtMs against a fresh issue ledger (a proposed ALLOW records its spend; ' +
          'holds and denies record nothing) and the prior intents as the anomaly baseline. ' +
          'Policy engine only: rate-limit, funding, IPFS, and restricted-tag gates are not ' +
          'replayed, and the comparison is against the stored decision (which approval, ' +
          'denial, or expiry may have rewritten). Read-only: nothing is stored, no audit ' +
          'entry is written, the live policy is untouched. `limit` caps the recent window ' +
          '(default 100, max 500). A non-operator key may only preview its own agent.',
        parameters: [
          { name: 'agentId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  policy: { $ref: '#/components/schemas/RvnPolicy' },
                  preset: { type: 'string', enum: ['conservative', 'balanced', 'permissive'] },
                  overrides: { type: 'object', description: 'Per-agent policy field overrides (with preset).', additionalProperties: true },
                  limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Recent intents to replay (default 100).' },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Impact preview: counts, transitions, and the changed intents.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/PolicyPreview' } } },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/v1/policies/{agentId}/history': {
      get: {
        tags: ['Policies'],
        summary: 'List an agent\'s superseded policy versions',
        description:
          'Superseded policy versions for an agent, newest first — the policy that was live, ' +
          'snapshotted when it was replaced. The live policy is never in the list. `limit` caps ' +
          'the rows returned (default = the configured history limit, clamped 1..100). A ' +
          'non-operator key may only read its own agent.',
        parameters: [
          { name: 'agentId', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 100 } },
        ],
        responses: {
          '200': {
            description: 'History versions, newest first.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['agentId', 'limit', 'versions'],
                  properties: {
                    agentId: { type: 'string' },
                    limit: { type: 'integer' },
                    versions: { type: 'array', items: { $ref: '#/components/schemas/PolicyVersion' } },
                  },
                },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/v1/policies/{agentId}/rollback': {
      post: {
        tags: ['Policies'],
        summary: 'Roll back an agent\'s policy to a history version',
        description:
          'Restores the named history version as the live policy. The policy it replaces is ' +
          'archived as a new version, so a rollback is itself undoable. Audited as ' +
          'POLICY_REPLACED naming the source version. Unknown versionId is a 404 and nothing ' +
          'changes.',
        parameters: [
          { name: 'agentId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['versionId'],
                properties: {
                  versionId: { type: 'string', description: 'Version id from GET /v1/policies/:agentId/history.' },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Restored policy.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['policy', 'restoredFrom'],
                  properties: {
                    policy: { $ref: '#/components/schemas/RvnPolicy' },
                    restoredFrom: { type: 'string', description: 'The version id that was restored.' },
                  },
                },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
    },
    '/v1/admin/api-keys': {
      post: {
        tags: ['Admin'],
        summary: 'Issue an API key for an agent',
        description:
          'Operator key only. Returns the raw key exactly once — it is never stored and can never be ' +
          'listed again; only its SHA-256 hash is kept. Optional `scopes` (`read` / `write`; omitted ' +
          'means full access). An invalid scope list is a 400, so a half-valid request can never ' +
          'silently mint a full-access key. Audited as API_KEY_ISSUED.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['agentId'],
                properties: {
                  agentId: { type: 'string', description: 'Agent the key is issued for.' },
                  scopes: { type: 'array', description: 'Optional scope list; omitted means full access.', items: { type: 'string', enum: ['read', 'write'] } },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Issued key (raw, shown once) + public record.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['key', 'record'],
                  properties: {
                    key: { type: 'string', description: 'Raw key (rvn_ + 32 hex chars) — shown once, never stored.' },
                    record: { $ref: '#/components/schemas/ApiKeyRecord' },
                  },
                },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
      get: {
        tags: ['Admin'],
        summary: 'List issued API keys',
        description:
          'Operator key only. Public view only — id, agent, prefix, scopes, timestamps, revocation — ' +
          'never a hash, never a raw key. Optional `?agentId=` filter.',
        parameters: [
          {
            name: 'agentId',
            in: 'query',
            description: 'Filter to one agent\'s keys.',
            schema: { type: 'string' },
          },
        ],
        responses: {
          '200': {
            description: 'Issued keys (public view).',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['keys'],
                  properties: { keys: { type: 'array', items: { $ref: '#/components/schemas/ApiKeyRecord' } } },
                },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/v1/admin/api-keys/{id}/revoke': {
      post: {
        tags: ['Admin'],
        summary: 'Revoke an API key immediately',
        description:
          'Operator key only. Revocation sets the timestamp instead of deleting the row, so a revoked ' +
          'key stays auditable and its hash can never be re-issued as a live key by accident. The next ' +
          'request with that key gets 401. Audited as API_KEY_REVOKED. A second revoke keeps the ' +
          'original time.',
        parameters: [
          { name: 'id', in: 'path', required: true, description: 'Key record id.', schema: { type: 'string' } },
        ],
        responses: {
          '200': {
            description: 'Revoked record (public view).',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['record'],
                  properties: { record: { $ref: '#/components/schemas/ApiKeyRecord' } },
                },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { description: 'Unknown API key.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
        },
      },
    },
    '/v1/admin/backup/export': {
      get: {
        tags: ['Admin'],
        summary: 'Export a sealed store backup document',
        description:
          'Operator key only. One JSON document with every durable seam — policies + history, ' +
          'intents/decisions, ledger spends, the retained audit chain with its verification proof, ' +
          'rate-limit buckets, API-key records (hashes included, so a restore keeps issued keys ' +
          'working), wallet addresses, dead letters — sealed with a SHA-256 checksum over the ' +
          'canonical JSON. Treat it like a secret. Audited as BACKUP_EXPORTED after the snapshot, ' +
          'so the document never contains its own export entry. Archived audit slices are not ' +
          'included; the proof prevHash names where the retained chain starts.',
        responses: {
          '200': {
            description: 'The backup document.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/StoreBackup' } } },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/v1/admin/backup/restore': {
      post: {
        tags: ['Admin'],
        summary: 'Restore a backup document into an empty store',
        description:
          'Operator key only. POST a document from GET /v1/admin/backup/export as the body. It is ' +
          'verified first (checksum, audit chain, proof, counts, record shapes) and replayed into ' +
          'this store only when the target is empty — the seeded default policy aside — so a ' +
          'restore never merges into live state; make it the first write on a new host. A refusal ' +
          'writes nothing (not even an audit entry, which would itself block the retry). On success ' +
          'BACKUP_RESTORED is appended onto the restored chain head and the rate limiter reloads ' +
          'the restored buckets.',
        requestBody: {
          required: true,
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/StoreBackup' } },
          },
        },
        responses: {
          '200': {
            description: 'Restored; counts per seam and the restored chain verdict.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['restored', 'checksum', 'counts', 'chainValid'],
                  properties: {
                    restored: { type: 'boolean' },
                    checksum: { type: 'string' },
                    counts: { type: 'object' },
                    chainValid: { type: 'boolean' },
                  },
                },
              },
            },
          },
          '400': { description: 'The document failed verification (verification + problems in the body).', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '409': { description: 'Target store is not empty (blockers in the body), or a restore is already in progress.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
        },
      },
    },
    '/v1/admin/webhooks/test': {
      post: {
        tags: ['Admin'],
        summary: 'Send a webhook test ping',
        description:
          'Operator key only (v0.66.0). POSTs a signed `webhook.test` payload to one configured ' +
          'endpoint (body `{ endpoint }`) or to all of them (empty body), so a receiver can verify ' +
          'reachability, its secret, and its signature handling before a real decision happens. ' +
          'Per-event subscriptions are ignored; each endpoint\'s own secret and retry options apply, ' +
          'and every payload carries `version` plus an `x-rvn-version` header. Outcomes are audited ' +
          'with `test: true` (excluded from metrics) and failures are never dead-lettered. Always ' +
          '200 with per-endpoint results when a ping was attempted; 409 when no endpoint is ' +
          'configured, 404 when `endpoint` names none of them.',
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  endpoint: { type: 'string', description: 'A configured webhook URL to ping alone; omitted pings every configured endpoint.' },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Per-endpoint ping results; a refused endpoint is reported, not an API error.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['event', 'version', 'testId', 'atMs', 'delivered', 'failed', 'results'],
                  properties: {
                    event: { type: 'string', const: 'webhook.test' },
                    version: { type: 'integer', const: 1 },
                    testId: { type: 'string', description: 'Matches the payload and the audit entries.' },
                    atMs: { type: 'integer' },
                    delivered: { type: 'integer' },
                    failed: { type: 'integer' },
                    results: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['endpoint', 'ok', 'attempts'],
                        properties: {
                          endpoint: { type: 'string' },
                          ok: { type: 'boolean' },
                          attempts: { type: 'integer' },
                          error: { type: 'string', description: 'Present when the ping failed.' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { description: 'Unknown webhook endpoint — not one of the configured URLs.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          '409': { description: 'No webhook endpoints are configured.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
        },
      },
    },
  },
  components: {
    securitySchemes: {
      BearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'API key (rvn_ + 32 hex chars) or the operator key',
        description:
          'Per-agent API key, issued through POST /v1/admin/api-keys and stored hashed. ' +
          'With auth off (the default) no key is needed. /v1/health and /v1/openapi.json never ' +
          'require a key; /v1/telegram/webhook uses its own secret instead.',
      },
    },
    schemas: {
      StoreBackup: {
        type: 'object',
        required: ['version', 'exportedAtMs', 'store', 'counts', 'policies', 'policyHistory', 'intents', 'ledger', 'audit', 'ratelimits', 'apiKeys', 'wallets', 'deadLetters', 'checksum'],
        properties: {
          version: { type: 'integer', enum: [1] },
          exportedAtMs: { type: 'integer' },
          store: {
            type: 'object',
            required: ['kind', 'appliedMigrations'],
            properties: {
              kind: { type: 'string', enum: ['memory', 'postgres'] },
              appliedMigrations: { type: 'array', items: { type: 'string' } },
            },
          },
          counts: {
            type: 'object',
            description: 'Row count per section, cross-checked by verifyBackup.',
            properties: {
              policies: { type: 'integer' }, policyHistory: { type: 'integer' },
              intents: { type: 'integer' }, ledgerSpends: { type: 'integer' },
              auditEntries: { type: 'integer' }, rateLimitBuckets: { type: 'integer' },
              apiKeys: { type: 'integer' }, wallets: { type: 'integer' },
              deadLetters: { type: 'integer' },
            },
          },
          policies: { type: 'array', items: { $ref: '#/components/schemas/RvnPolicy' } },
          policyHistory: { type: 'array', items: { type: 'object' } },
          intents: { type: 'array', items: { $ref: '#/components/schemas/IntentHistoryEntry' } },
          ledger: {
            type: 'array',
            items: {
              type: 'object',
              required: ['agentId', 'qtyBaseUnits', 'atMs'],
              properties: {
                agentId: { type: 'string' },
                qtyBaseUnits: { type: 'string', description: 'Decimal string, never a float.' },
                atMs: { type: 'integer' },
              },
            },
          },
          audit: {
            type: 'object',
            required: ['entries', 'proof'],
            properties: {
              entries: { type: 'array', items: { $ref: '#/components/schemas/AuditEntry' } },
              proof: {
                type: 'object',
                required: ['prevHash', 'headHash', 'firstSeq', 'lastSeq', 'brokenSeq'],
                properties: {
                  prevHash: { type: 'string', description: "prevHash of the oldest retained entry ('GENESIS' unless pruned)." },
                  headHash: { type: 'string', nullable: true },
                  firstSeq: { type: 'integer', nullable: true },
                  lastSeq: { type: 'integer', nullable: true },
                  brokenSeq: { type: 'integer', description: 'First broken seq, or -1 when the chain verifies.' },
                },
              },
            },
          },
          ratelimits: { type: 'array', items: { type: 'object' } },
          apiKeys: { type: 'array', items: { type: 'object', description: 'Full key records incl. keyHash (unlike the public listing).' } },
          wallets: { type: 'array', items: { type: 'object' } },
          deadLetters: { type: 'array', items: { $ref: '#/components/schemas/WebhookDeadLetter' } },
          checksum: { type: 'string', description: 'SHA-256 hex of the canonical JSON without this field.' },
        },
      },
      Error: {
        type: 'object',
        required: ['error'],
        properties: { error: { type: 'string', description: 'Human-readable error message.' } },
      },
      Decision: {
        type: 'object',
        required: ['intentId', 'agentId', 'kind', 'reasonCodes', 'decidedAtMs', 'expiresAtMs'],
        properties: {
          intentId: { type: 'string', description: 'Intent id, or sim-<uuid> for a simulation (refers to nothing stored).' },
          agentId: { type: 'string' },
          kind: { type: 'string', enum: ['ALLOW', 'REQUIRE_APPROVAL', 'DENY'] },
          reasonCodes: {
            type: 'array',
            items: { type: 'string', enum: [...REASON_CODES] },
            description:
              'WITHIN_POLICY (ALLOW); DESTINATION_NOT_ALLOWLISTED / ABOVE_APPROVAL_THRESHOLD / ' +
              'ANOMALY_SUSPECTED / QUORUM_REQUIRED (holds); DESTINATION_BLOCKED / ASSET_NAME_REJECTED / ' +
              'NON_POSITIVE_QTY / ISSUE_CAP_EXCEEDED / DAILY_ISSUE_BUDGET_EXCEEDED / TRANSFER_CAP_EXCEEDED / ' +
              'RATE_LIMIT_EXCEEDED / INSUFFICIENT_ASSET_BALANCE / INSUFFICIENT_RVN_BALANCE / ' +
              'IPFS_METADATA_UNRESOLVABLE / IPFS_METADATA_MISMATCH / ' +
              'DESTINATION_MISSING_QUALIFIER_TAG (denies — ' +
              'the funding, IPFS and restricted-tag codes flip a policy ALLOW at simulate / submit time); ' +
              'DENIED_BY_OWNER / APPROVED (approval-path outcomes).',
          },
          decidedAtMs: { type: 'integer', description: 'Epoch ms when the decision was made.' },
          expiresAtMs: { type: 'integer', description: 'Epoch ms when the decision expires (decisionTtlSeconds after it was made).' },
          quorumRequired: { type: 'integer', description: 'Distinct approvers required before this held intent may execute (absent = one approver suffices).' },
          approvals: { type: 'array', items: { type: 'string' }, description: 'Approver identities recorded so far for a quorum hold (distinct — the same approver twice counts once).' },
          quorumApprovers: { type: 'array', items: { type: 'string' }, description: 'Roster (M) snapshotted at hold time: only these identities count toward this hold\'s quorum.' },
        },
      },
      RvnIntent: {
        type: 'object',
        required: ['id', 'agentId', 'kind', 'assetName', 'qtyBaseUnits', 'destination', 'requestedAtMs'],
        properties: {
          id: { type: 'string' },
          agentId: { type: 'string' },
          kind: { type: 'string', enum: ['issue_asset', 'transfer_asset', 'reissue_asset', 'issue_subasset', 'issue_unique', 'issue_restricted', 'issue_qualifier', 'freeze_asset_address', 'unfreeze_asset_address', 'add_tag', 'remove_tag'] },
          assetName: { type: 'string', description: 'Asset name, uppercased (e.g. MYCOIN, MYCOIN/REWARDS, ROOT#TAG, $MYCOIN, #KYC).' },
          qtyBaseUnits: { type: 'string', description: 'Quantity in base units (decimal string). Unique assets, freezes, unfreezes, and tag assignments are always "1".' },
          destination: { type: 'string', description: 'Destination address — for a freeze or unfreeze, the address being frozen / unfrozen; for a tag assignment, the address being tagged / untagged.' },
          requestedAtMs: { type: 'integer', description: 'Epoch ms when the intent was submitted.' },
          execParams: {
            type: 'object',
            description: 'Extra node params captured at submit time and replayed at approval-time execution.',
            properties: {
              units: { type: 'integer', description: 'issue/sub-asset/restricted/qualifier: decimal places (default 0).' },
              reissuable: { type: 'boolean', description: 'issue/sub-asset/restricted/qualifier: stays reissuable (default true); reissue: flip the flag.' },
              ipfsHash: { type: 'string', description: 'issue/sub-asset/unique/restricted/qualifier: IPFS/Txid hash.' },
              newUnits: { type: 'integer', minimum: 0, maximum: 8, description: 'reissue: replace the decimal places.' },
              newIpfsHash: { type: 'string', description: 'reissue: replace the IPFS/Txid hash.' },
              verifierString: { type: 'string', description: 'issue_restricted: the verifier string recorded at issuance.' },
            },
          },
        },
      },
      IntentHistoryEntry: {
        type: 'object',
        description:
          'One intent-history row (v0.59.0): the intent plus its stored decision. The decision ' +
          'is absent only for an intent stored without one (the submit path always stores one).',
        required: ['intent'],
        properties: {
          intent: { $ref: '#/components/schemas/RvnIntent' },
          decision: { $ref: '#/components/schemas/Decision' },
        },
      },
      RvnPolicy: {
        type: 'object',
        required: [
          'version', 'agentId', 'maxIssueQtyBaseUnits', 'approvalAboveIssueQtyBaseUnits',
          'dailyIssueBudgetBaseUnits', 'maxTransferQtyBaseUnits', 'approvalAboveTransferQtyBaseUnits',
          'allowedDestinations', 'blockedDestinations', 'assetNamePattern', 'decisionTtlSeconds',
        ],
        properties: {
          version: { type: 'integer', const: 1 },
          agentId: { type: 'string', description: 'Specific agent, or "*" for the default policy.' },
          maxIssueQtyBaseUnits: { type: 'string', description: 'Per-operation issue ceiling. Above -> DENY.' },
          approvalAboveIssueQtyBaseUnits: { type: 'string', description: 'Issue qty above this -> REQUIRE_APPROVAL.' },
          dailyIssueBudgetBaseUnits: { type: 'string', description: 'Rolling 24h issue budget per agent. Above -> DENY.' },
          maxTransferQtyBaseUnits: { type: 'string', description: 'Per-operation transfer ceiling. Above -> DENY.' },
          approvalAboveTransferQtyBaseUnits: { type: 'string', description: 'Transfer qty above this -> REQUIRE_APPROVAL.' },
          allowedDestinations: { type: 'array', items: { type: 'string' }, description: 'RVN addresses, or ["*"]. Unknown destination -> REQUIRE_APPROVAL.' },
          blockedDestinations: { type: 'array', items: { type: 'string' }, description: 'Always DENY, no exceptions.' },
          assetNamePattern: { type: 'string', description: 'Regex source asset names must match, e.g. ^[A-Z0-9._]{3,30}$.' },
          decisionTtlSeconds: { type: 'integer', description: 'How long an ALLOW / REQUIRE_APPROVAL decision stays valid.' },
          rateLimitMaxOps: { type: 'integer', description: 'Optional token-bucket capacity (operations); set together with rateLimitWindowSeconds or neither for unlimited.' },
          rateLimitWindowSeconds: { type: 'integer', description: 'Optional window in seconds over which a full rate-limit bucket refills.' },
          rateLimitKindLimits: {
            type: 'object',
            description: 'Optional per-kind token buckets, layered on top of the agent-wide bucket.',
            additionalProperties: {
              type: 'object',
              required: ['maxOps', 'windowSeconds'],
              properties: {
                maxOps: { type: 'integer' },
                windowSeconds: { type: 'integer' },
              },
            },
          },
          anomalyQtyMultiple: { type: 'integer', description: 'Optional qty-outlier multiple (default 10).' },
          anomalyMinHistory: { type: 'integer', description: 'Optional minimum same-kind samples before a qty outlier can fire (default 3).' },
          anomalyBurstWindowSeconds: { type: 'integer', description: 'Optional burst window in seconds (default 3600).' },
          anomalyBurstMinCount: { type: 'integer', description: 'Optional minimum intents in the burst window before a first-seen destination flags (default 3).' },
          quorumApprovals: { type: 'integer', description: 'Optional distinct approvers required for a quorum hold (must be >= 2).' },
          quorumAboveIssueQtyBaseUnits: { type: 'string', description: 'Optional supply-creating qty above this needs quorum.' },
          quorumAboveTransferQtyBaseUnits: { type: 'string', description: 'Optional transfer qty above this needs quorum.' },
          quorumApprovers: { type: 'array', items: { type: 'string' }, description: 'Optional approver roster (M): only these identities count toward quorum; the count must not exceed the roster size.' },
        },
      },
      PolicyVersion: {
        type: 'object',
        description: 'A superseded policy version: the policy that was live for an agent, snapshotted when it was replaced. The live policy is never a version.',
        required: ['versionId', 'agentId', 'policy', 'replacedAtMs', 'replacedBy'],
        properties: {
          versionId: { type: 'string', description: 'Opaque id to pass to POST /v1/policies/:agentId/rollback.' },
          agentId: { type: 'string' },
          policy: { $ref: '#/components/schemas/RvnPolicy' },
          replacedAtMs: { type: 'integer', description: 'Epoch ms when this policy stopped being live.' },
          replacedBy: { type: 'string', enum: ['put', 'preset', 'rollback'], description: 'How it was replaced.' },
          preset: { type: 'string', description: 'Present when the version came from a preset apply: the preset that produced it.' },
          sourceVersionId: { type: 'string', description: 'Present when the version was replaced by a rollback: the version that was restored.' },
        },
      },
      PolicyPreview: {
        type: 'object',
        description:
          'Policy change impact preview (v0.66.0): the proposed policy replayed over the ' +
          'agent\'s recent intents, compared against their stored decisions.',
        required: ['agentId', 'evaluated', 'compared', 'withoutStoredDecision', 'changed', 'unchanged', 'transitions', 'byStoredKind', 'byProposedKind', 'changes', 'limit', 'proposedPolicy'],
        properties: {
          agentId: { type: 'string' },
          evaluated: { type: 'integer', description: 'Intents replayed (the recent window).' },
          compared: { type: 'integer', description: 'Replayed intents with a stored decision to compare against.' },
          withoutStoredDecision: { type: 'integer', description: 'Replayed intents with no stored decision (in the replay, not compared).' },
          changed: { type: 'integer', description: 'Compared intents whose verdict would change.' },
          unchanged: { type: 'integer' },
          transitions: {
            type: 'object',
            description: 'Zero-filled counts keyed STORED->PROPOSED, e.g. ALLOW->DENY.',
            additionalProperties: { type: 'integer' },
          },
          byStoredKind: {
            type: 'object',
            required: ['ALLOW', 'REQUIRE_APPROVAL', 'DENY'],
            properties: {
              ALLOW: { type: 'integer' },
              REQUIRE_APPROVAL: { type: 'integer' },
              DENY: { type: 'integer' },
            },
          },
          byProposedKind: {
            type: 'object',
            required: ['ALLOW', 'REQUIRE_APPROVAL', 'DENY'],
            properties: {
              ALLOW: { type: 'integer' },
              REQUIRE_APPROVAL: { type: 'integer' },
              DENY: { type: 'integer' },
            },
          },
          changes: {
            type: 'array',
            description: 'Only the intents whose verdict would change, newest first.',
            items: {
              type: 'object',
              required: ['intentId', 'kind', 'assetName', 'qtyBaseUnits', 'destination', 'requestedAtMs', 'stored', 'proposed'],
              properties: {
                intentId: { type: 'string' },
                kind: { type: 'string', description: 'Intent kind, e.g. issue_asset.' },
                assetName: { type: 'string' },
                qtyBaseUnits: { type: 'string' },
                destination: { type: 'string' },
                requestedAtMs: { type: 'integer' },
                stored: {
                  type: 'object',
                  required: ['kind', 'reasonCodes'],
                  properties: {
                    kind: { type: 'string', enum: ['ALLOW', 'REQUIRE_APPROVAL', 'DENY'] },
                    reasonCodes: { type: 'array', items: { type: 'string' } },
                  },
                },
                proposed: {
                  type: 'object',
                  required: ['kind', 'reasonCodes'],
                  properties: {
                    kind: { type: 'string', enum: ['ALLOW', 'REQUIRE_APPROVAL', 'DENY'] },
                    reasonCodes: { type: 'array', items: { type: 'string' } },
                    quorumRequired: { type: 'integer', description: 'Present when the proposed hold needs quorum.' },
                  },
                },
              },
            },
          },
          limit: { type: 'integer', description: 'The recent-window cap applied.' },
          proposedPolicy: { $ref: '#/components/schemas/RvnPolicy' },
        },
      },
      SubmitResult: {
        type: 'object',
        required: ['intent', 'decision'],
        properties: {
          intent: { $ref: '#/components/schemas/RvnIntent' },
          decision: { $ref: '#/components/schemas/Decision' },
          txid: { type: 'string', description: 'Present when ALLOW executed (mock node: a mock txid).' },
          mock: { type: 'boolean', description: 'True when the mock node executed (MOCK_RVN=true).' },
          error: { type: 'string', description: 'Present on a 502 node failure.' },
          funding: { type: 'object', description: 'Present on a funding-gate DENY: the requirement and balance seen.' },
          metadata: { type: 'object', description: 'Present on an IPFS-metadata-gate DENY: the hash and gateway verdict.' },
          tagCheck: { $ref: '#/components/schemas/RestrictedTagCheck' },
        },
      },
      RestrictedTagCheck: {
        type: 'object',
        description:
          'Restricted-transfer tag check (v0.57.0): present on a simulate of a $-prefixed ' +
          'restricted transfer (policy ALLOW) and on the 403 when the gate flips an ALLOW. ' +
          '`satisfied: false` flips the decision to DENY; `satisfied: null` means the node ' +
          'could not answer and the ALLOW stands.',
        properties: {
          asset: { type: 'string', description: 'The restricted asset being transferred.' },
          destination: { type: 'string', description: 'Destination address whose tags were checked.' },
          verifierString: { type: 'string', nullable: true, description: 'The asset\'s verifier string, or null when it carries none / is unknown.' },
          requiredQualifiers: { type: 'array', items: { type: 'string' }, description: 'Qualifier refs the verifier names, sorted.' },
          destinationTags: { type: 'array', items: { type: 'string' }, description: 'Tags the destination actually holds, sorted.' },
          satisfied: { type: 'boolean', nullable: true, description: 'True when satisfied, false on a definitive miss, null when unknown.' },
          reasonCode: { type: 'string', enum: ['DESTINATION_MISSING_QUALIFIER_TAG'], description: 'Reason code reported when satisfied is false.' },
          reason: { type: 'string', description: 'Human-readable reason for the verdict.' },
          error: { type: 'string', description: 'Node error message when the check could not answer.' },
        },
      },
      WebhookPayload: {
        type: 'object',
        description: 'The event body POSTed to webhook endpoints (and stored on a dead letter). Public intent facts only — no secrets. `version` is the payload schema version, also sent as the `x-rvn-version` header.',
        required: ['event', 'version', 'atMs', 'intentId', 'agentId', 'intent'],
        properties: {
          event: { type: 'string', enum: ['intent.decided', 'intent.executed', 'intent.denied', 'intent.execution_failed', 'intent.hold_aging', 'intent.hold_escalated'] },
          version: { type: 'integer', const: 1 },
          atMs: { type: 'integer', description: 'Epoch ms when the event was produced (unchanged on replay).' },
          intentId: { type: 'string' },
          agentId: { type: 'string' },
          intent: {
            type: 'object',
            required: ['kind', 'assetName', 'qtyBaseUnits', 'destination'],
            properties: {
              kind: { type: 'string' },
              assetName: { type: 'string' },
              qtyBaseUnits: { type: 'string' },
              destination: { type: 'string' },
            },
          },
          decision: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['ALLOW', 'REQUIRE_APPROVAL', 'DENY'] },
              reasonCodes: { type: 'array', items: { type: 'string' } },
            },
          },
          txid: { type: 'string', description: 'Present on intent.executed.' },
          error: { type: 'string', description: 'Present on intent.execution_failed.' },
          holdAging: { type: 'object', description: 'Present on intent.hold_aging: ageMs plus quorum progress.' },
          escalation: { type: 'object', description: 'Present on intent.hold_escalated (v0.69.0): ageMs, escalateAfterMs, plus quorum progress.' },
        },
      },
      WebhookTestPayload: {
        type: 'object',
        description:
          'The operator test-ping body POSTed by POST /v1/admin/webhooks/test (v0.66.0). No intent ' +
          'facts — there is no intent — just reachability/signature verification. Signed like a real ' +
          'event when the endpoint has a secret; never dead-lettered.',
        required: ['event', 'version', 'atMs', 'testId', 'message'],
        properties: {
          event: { type: 'string', const: 'webhook.test' },
          version: { type: 'integer', const: 1 },
          atMs: { type: 'integer' },
          testId: { type: 'string' },
          message: { type: 'string' },
        },
      },
      WebhookDeadLetter: {
        type: 'object',
        description:
          'A webhook delivery that exhausted its retries (v0.58.0), persisted for replay. ' +
          'Pending until a replay lands and sets resolvedAtMs.',
        required: ['id', 'event', 'endpoint', 'payload', 'attempts', 'lastError', 'createdAtMs', 'updatedAtMs', 'replayCount'],
        properties: {
          id: { type: 'string' },
          event: { type: 'string', enum: ['intent.decided', 'intent.executed', 'intent.denied', 'intent.execution_failed', 'intent.hold_aging', 'intent.hold_escalated'] },
          endpoint: { type: 'string', description: 'The endpoint URL that did not accept the event.' },
          payload: { $ref: '#/components/schemas/WebhookPayload' },
          attempts: { type: 'integer', description: 'Total send attempts: original delivery plus replays.' },
          lastError: { type: 'string', description: 'Last failure seen (HTTP status or network error).' },
          createdAtMs: { type: 'integer' },
          updatedAtMs: { type: 'integer' },
          replayCount: { type: 'integer', description: 'Replay calls made against this letter.' },
          lastReplayAtMs: { type: 'integer' },
          resolvedAtMs: { type: 'integer', description: 'Set when a replay landed; absent while pending.' },
        },
      },
      HeldResult: {
        type: 'object',
        required: ['intent', 'decision', 'message'],
        properties: {
          intent: { $ref: '#/components/schemas/RvnIntent' },
          decision: { $ref: '#/components/schemas/Decision' },
          message: { type: 'string', description: 'Held for human approval — POST /v1/intents/:id/approve.' },
        },
      },
      ApprovalResult: {
        type: 'object',
        required: ['intent', 'txid'],
        properties: {
          intent: { $ref: '#/components/schemas/RvnIntent' },
          txid: { type: 'string' },
          mock: { type: 'boolean' },
          approver: { type: 'string' },
          approvalsReceived: { type: 'integer', description: 'Present on a quorum hold: the count that met quorum.' },
          approvalsRequired: { type: 'integer' },
          approversTotal: { type: 'integer', description: 'Present when the hold carried a roster: the roster size (M).' },
        },
      },
      QuorumProgress: {
        type: 'object',
        required: ['intent', 'decision', 'approver', 'approvalsReceived', 'approvalsRequired'],
        properties: {
          intent: { $ref: '#/components/schemas/RvnIntent' },
          decision: { $ref: '#/components/schemas/Decision' },
          approver: { type: 'string' },
          alreadyCounted: { type: 'boolean', description: 'True when this approver already counted toward the quorum.' },
          approvalsReceived: { type: 'integer' },
          approvalsRequired: { type: 'integer' },
          approversTotal: { type: 'integer', description: 'Roster size (M), when the hold carries one.' },
          message: { type: 'string' },
        },
      },
      AssetData: {
        type: 'object',
        description: 'Asset data as returned by the node (getassetdata). Shape depends on the node; the mock returns name, amount, units, reissuable, has_ipfs, ipfs_hash, and the issuing addresses.',
        additionalProperties: true,
        properties: {
          name: { type: 'string' },
          amount: { type: 'number' },
          units: { type: 'integer' },
          reissuable: { type: 'boolean' },
          has_ipfs: { type: 'boolean' },
          ipfs_hash: { type: 'string' },
        },
      },
      RegistryAsset: {
        type: 'object',
        description:
          'One indexed registry asset (spec §3, §6). ownerAddress / txid / blockHeight are null: ' +
          'ravend listassets / getassetdata do not report them, so they are never invented; ' +
          'indexedAtHeight is the chain height at index time.',
        required: ['name', 'kind', 'amount', 'units', 'reissuable', 'metadataStatus', 'evalTrusted', 'indexedAtMs'],
        properties: {
          name: { type: 'string', description: 'Asset name, e.g. AGENT/7F3A/MODEL-GPTX-V3#LORA-123.' },
          kind: { type: 'string', enum: ['MODEL', 'DATASET', 'OUTPUT', 'LICENSE', 'CREDENTIAL', 'AGENT', 'UNKNOWN'] },
          amount: { type: 'string', description: 'On-chain amount, decimal string in base units.' },
          units: { type: 'integer' },
          reissuable: { type: 'boolean' },
          ipfsHash: { type: 'string', description: 'On-chain IPFS CID pointer, when the asset carries one.' },
          ownerAddress: { type: 'string', nullable: true, description: 'Null — not reported by the node RPCs the indexer uses.' },
          txid: { type: 'string', nullable: true, description: 'Null — not reported by the node RPCs the indexer uses.' },
          blockHeight: { type: 'integer', nullable: true, description: 'Null — issuance height is not reported by the node RPCs the indexer uses.' },
          indexedAtHeight: { type: 'integer', nullable: true, description: 'Chain height at index time.' },
          metadata: { type: 'object', nullable: true, additionalProperties: true, description: 'The §3 metadata document from IPFS, when fetched and parsed.' },
          metadataStatus: { type: 'string', enum: ['verified', 'unverifiable', 'invalid'] },
          metadataError: { type: 'string', nullable: true, description: 'Why the metadata is unverifiable or invalid.' },
          evalTrusted: { type: 'boolean', description: 'True only when eval_score is backed by an indexed verifier-issued CREDENTIAL# asset.' },
          indexedAtMs: { type: 'integer' },
        },
      },
      RegistryVerifyResult: {
        type: 'object',
        required: ['asset', 'storedSha256', 'suppliedSha256', 'result', 'reason'],
        properties: {
          asset: { type: 'string' },
          storedSha256: { type: 'string', nullable: true, description: 'sha256 from the indexed metadata, or null when the asset carries none.' },
          suppliedSha256: { type: 'string' },
          result: { type: 'string', enum: ['match', 'mismatch', 'unverifiable'] },
          reason: { type: 'string' },
          evalTrusted: { type: 'boolean' },
        },
      },
      AuditEntry: {
        type: 'object',
        required: ['seq', 'prevHash', 'hash', 'atMs', 'kind', 'intentId', 'agentId', 'detail'],
        properties: {
          seq: { type: 'integer', description: 'Monotonic sequence number in the hash chain.' },
          prevHash: { type: 'string', description: 'Hash of the previous entry (GENESIS for the first).' },
          hash: { type: 'string', description: 'Hash of this entry, chaining prevHash + content.' },
          atMs: { type: 'integer', description: 'Epoch ms when the entry was appended.' },
          kind: { type: 'string', description: 'Entry kind, e.g. DECISION, APPROVAL, DENIAL, EXECUTION, AUTH_FAILED, API_KEY_ISSUED, AUDIT_ARCHIVED, WEBHOOK_DELIVERY.' },
          intentId: { type: 'string' },
          agentId: { type: 'string' },
          detail: { type: 'object', additionalProperties: true },
        },
      },
      ApiKeyRecord: {
        type: 'object',
        description: 'Public view of an issued API key — never a hash, never a raw key.',
        required: ['id', 'agentId', 'keyPrefix', 'createdAtMs'],
        properties: {
          id: { type: 'string' },
          agentId: { type: 'string' },
          keyPrefix: { type: 'string', description: 'First 8 chars after the rvn_ prefix, for identification in logs.' },
          scopes: { type: 'array', items: { type: 'string', enum: ['read', 'write'] }, description: 'Scope list; absent means full access (keys issued before v0.31.0).' },
          createdAtMs: { type: 'integer' },
          revokedAtMs: { type: 'integer', description: 'Present once revoked; revocation is immediate.' },
        },
      },
      Health: {
        type: 'object',
        required: ['ok', 'mock', 'store'],
        properties: {
          ok: { type: 'boolean', const: true },
          mock: { type: 'boolean', description: 'True when the mock node is in use (MOCK_RVN=true).' },
          store: { type: 'string', enum: ['memory', 'postgres'] },
          chain: {
            type: 'string',
            description:
              'Chain the node reports from getblockchaininfo (mock / test / regtest / main). ' +
              'The mainnet guardrail (v0.40.0) refuses to boot against main unless RVN_ALLOW_MAINNET=true.',
          },
          blocks: { type: 'integer', description: 'Block height the node reports.' },
          connections: { type: 'integer', description: 'Peer connections the node reports.' },
          migrations: { type: 'array', items: { type: 'string' }, description: 'Applied migration versions ([] on the memory store).' },
          auth: {
            type: 'object',
            properties: {
              enabled: { type: 'boolean' },
              operatorKeyConfigured: { type: 'boolean' },
              keys: { type: 'integer', description: 'Live (unrevoked) issued keys; omitted when the store read fails.' },
            },
          },
          audit: {
            type: 'object',
            properties: {
              retentionDays: { type: 'integer' },
              archiveDir: { type: 'string' },
              partitioned: { type: 'boolean', description: 'True once migration 0003 (monthly partitioning) has applied.' },
            },
          },
          approvals: {
            type: 'object',
            properties: {
              telegramConfigured: { type: 'boolean' },
              telegramWebhookSecretConfigured: { type: 'boolean' },
              perAgentChatRoutes: { type: 'integer' },
            },
          },
          webhooks: {
            type: 'object',
            properties: {
              configured: { type: 'boolean' },
              endpoints: { type: 'integer' },
              retry: { type: 'object', additionalProperties: true },
            },
          },
          ipfs: {
            type: 'object',
            description: 'IPFS metadata verification (v0.53.0, approval-time re-check in v0.54.0): whether issue intents\' ipfs hashes are verified against a gateway at submit/simulate time, and re-checked at approval time for held intents.',
            properties: {
              enabled: { type: 'boolean' },
              gateway: { type: 'string', nullable: true, description: 'Gateway base URL, or null when verification is disabled.' },
              timeoutMs: { type: 'integer', description: 'Gateway request timeout in ms.' },
            },
          },
          wallets: {
            type: 'object',
            description:
              'Per-agent ravend wallets (v0.43.0): every agent\'s submits, funding checks and ' +
              'balances run inside its own wallet (`rvn-agent-api-<agentId>`) on the node.',
            properties: {
              perAgent: { type: 'boolean', const: true },
            },
          },
        },
        additionalProperties: true,
      },
      WalletBalances: {
        type: 'object',
        description:
          'The wallet\'s RVN balance plus every asset balance it holds (nonzero only). ' +
          'All quantities are decimal strings in base units.',
        required: ['rvnBaseUnits', 'assets'],
        properties: {
          rvnBaseUnits: { type: 'string', description: 'Wallet RVN balance in base units (1 RVN = 10^8).' },
          assets: {
            type: 'array',
            description: 'Every asset the wallet holds, sorted by name.',
            items: {
              type: 'object',
              required: ['name', 'balanceBaseUnits', 'units'],
              properties: {
                name: { type: 'string' },
                balanceBaseUnits: { type: 'string', description: 'Wallet balance in base units (decimal string).' },
                units: { type: 'integer', description: 'Decimal places of the asset.' },
              },
            },
          },
        },
      },
      Metrics: {
        type: 'object',
        description:
          'Decision counts by kind and reason code, rate-limit 429s by agent and kind, webhook ' +
          'deliveries by endpoint, approval hold age and expiry count (holds resolved as ' +
          'DECISION_EXPIRED in the retained chain), and the store backend. Counts cover the retained ' +
          'audit chain only.',
        properties: {
          decisions: { type: 'object', additionalProperties: true },
          rateLimit429s: { type: 'object', additionalProperties: true },
          webhooks: { type: 'object', additionalProperties: true },
          approvals: { type: 'object', additionalProperties: true },
          audit: { type: 'object', additionalProperties: true },
          store: { type: 'string' },
          uptimeSeconds: { type: 'number' },
          generatedAtMs: { type: 'integer' },
        },
        additionalProperties: true,
      },
      RateLimitStats: {
        type: 'object',
        required: ['agentId', 'limited', 'kinds'],
        properties: {
          agentId: { type: 'string' },
          limited: { type: 'boolean', description: 'False when the agent has no rate-limit pair and no per-kind limits.' },
          tokens: { type: 'integer', description: 'Whole tokens currently in the agent-wide bucket.' },
          maxTokens: { type: 'integer' },
          refillRatePerSecond: { type: 'number' },
          secondsUntilNextToken: { type: 'number' },
          secondsUntilFull: { type: 'number' },
          wouldAllow: { type: 'boolean' },
          kinds: {
            type: 'object',
            description: 'Per-kind bucket snapshots, keyed by intent kind, for every kind the policy limits.',
            additionalProperties: { $ref: '#/components/schemas/RateLimitBucket' },
          },
        },
      },
      RateLimitBucket: {
        type: 'object',
        properties: {
          tokens: { type: 'integer' },
          maxTokens: { type: 'integer' },
          refillRatePerSecond: { type: 'number' },
          secondsUntilNextToken: { type: 'number' },
          secondsUntilFull: { type: 'number' },
          wouldAllow: { type: 'boolean' },
        },
      },
      AnomalyStats: {
        type: 'object',
        required: ['agentId', 'windowHours', 'intentsInWindow', 'anomalyHolds', 'anomalyHoldsPending', 'bySignal', 'thresholds'],
        properties: {
          agentId: { type: 'string' },
          windowHours: { type: 'integer' },
          intentsInWindow: { type: 'integer' },
          anomalyHolds: { type: 'integer', description: 'Holds raised in the window (stored decisions carrying ANOMALY_SUSPECTED).' },
          anomalyHoldsPending: { type: 'integer', description: 'Of those, still awaiting approval.' },
          bySignal: {
            type: 'object',
            properties: {
              QTY_OUTLIER: { type: 'integer' },
              FIRST_SEEN_DESTINATION_BURST: { type: 'integer' },
            },
          },
          thresholds: {
            type: 'object',
            properties: {
              qtyMultiple: { type: 'integer' },
              minHistory: { type: 'integer' },
              burstWindowSeconds: { type: 'integer' },
              burstMinCount: { type: 'integer' },
            },
          },
        },
      },
      ApproverActivity: {
        type: 'object',
        required: ['approver', 'approvals', 'denies', 'total', 'quorumContributions', 'medianTimeToResolveMs', 'lastActivityAtMs'],
        properties: {
          approver: { type: 'string', description: 'Approver identity as recorded on the audit entries (unknown when an entry carries none).' },
          approvals: { type: 'integer', description: 'Recorded approvals in the window (quorum contributions included).' },
          denies: { type: 'integer', description: 'Owner denies in the window.' },
          total: { type: 'integer', description: 'approvals + denies.' },
          quorumContributions: { type: 'integer', description: 'Of the approvals, how many counted toward a multi-approver quorum.' },
          medianTimeToResolveMs: { type: 'integer', nullable: true, description: 'Median ms from hold raised to resolution; null when no resolution has a retained hold entry.' },
          lastActivityAtMs: { type: 'integer', description: 'Most recent approval/deny in the window (epoch ms).' },
        },
      },
      ApproverStats: {
        type: 'object',
        required: ['generatedAtMs', 'windowHours', 'windowStartMs', 'audit', 'totals', 'approvers'],
        properties: {
          generatedAtMs: { type: 'integer' },
          windowHours: { type: 'integer' },
          windowStartMs: { type: 'integer', description: 'Resolutions at or after this instant (epoch ms) are counted.' },
          audit: {
            type: 'object',
            required: ['entries'],
            properties: {
              entries: { type: 'integer', description: 'Entries in the retained chain (the slice these counts cover).' },
            },
          },
          totals: {
            type: 'object',
            required: ['approvals', 'denies', 'total', 'quorumContributions', 'approvers'],
            properties: {
              approvals: { type: 'integer' },
              denies: { type: 'integer' },
              total: { type: 'integer' },
              quorumContributions: { type: 'integer' },
              approvers: { type: 'integer', description: 'Distinct approver identities active in the window.' },
            },
          },
          approvers: {
            type: 'array',
            description: 'Busiest first (total desc, then approver name).',
            items: { $ref: '#/components/schemas/ApproverActivity' },
          },
        },
      },
      ArchiveResult: {
        type: 'object',
        required: ['archived', 'entries', 'cutoffMs'],
        properties: {
          archived: { type: 'boolean' },
          entries: { type: 'integer', description: 'Entries archived (and pruned) in this call.' },
          firstSeq: { type: 'integer' },
          lastSeq: { type: 'integer' },
          headHash: { type: 'string', description: 'Hash of the last archived entry — the anchor the retained chain links to.' },
          archiveFile: { type: 'string' },
          archiveDir: { type: 'string' },
          pruned: { type: 'integer' },
          continuityOk: { type: 'boolean', description: 'Retained chain starts exactly where the archive ended.' },
          moreMayRemain: { type: 'boolean', description: 'True when more entries are older than the cutoff (call again).' },
          cutoffMs: { type: 'integer' },
          reason: { type: 'string', description: 'Present when nothing was archived.' },
        },
      },
    },
    responses: {
      BadRequest: {
        description: 'Invalid request body (missing fields, bad values). Nothing was stored.',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      Unauthorized: {
        description: 'Missing or invalid API key (auth on). The attempt is audited as AUTH_FAILED.',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      Forbidden: {
        description: 'Valid key, but not allowed: acting as another agent, admin surface without the operator key, or a scope the key lacks.',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      NotFound: {
        description: 'Unknown id (intent, policy version, or API key). Nothing was changed.',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      NodeFailed: {
        description: 'The node call failed (unknown asset/root, or a node error). Nothing was executed.',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
    },
  },
};

/**
 * The spec's route set as `METHOD /path` keys (OpenAPI `{param}` form),
 * for the drift test: every key must match a route registered in
 * `src/server.ts`, and vice versa.
 */
export function openApiRouteKeys(): Set<string> {
  const keys = new Set<string>();
  for (const [path, item] of Object.entries(openApiDocument.paths)) {
    for (const method of Object.keys(item)) {
      keys.add(`${method.toUpperCase()} ${path}`);
    }
  }
  return keys;
}
