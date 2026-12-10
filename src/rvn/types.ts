export interface AssetInfo {
  name: string;
  /** Decimal string in the asset's base units. */
  amount: string;
  units: number;
  reissuable: boolean;
  ipfsHash?: string;
  /** Restricted assets only (v0.55.0): the verifier string recorded at
      issuance — a boolean expression over #QUALIFIER tags a transfer of
      this asset must satisfy; empty/absent means no tag restriction. */
  verifierString?: string;
}

export interface ChainInfo {
  chain: string;
  blocks: number;
  connections: number;
}

/**
 * The only surface the API needs from a Ravencoin node. Implemented by the
 * real JSON-RPC client and by the in-memory mock — the API can't tell them apart.
 */
export interface RvnNode {
  getInfo(): Promise<ChainInfo>;
  getNewAddress(label?: string): Promise<string>;
  /**
   * Per-agent ravend wallets (v0.43.0): ravend supports several wallets
   * in one node — `createwallet` / `loadwallet` / `listwallets` — and
   * wallet-scoped RPC at the `/wallet/<name>` endpoint, so each agent's
   * submits can execute inside its own wallet instead of the one shared
   * wallet. The mock simulates this with one isolated ledger per wallet
   * (see mock.ts); the real client routes wallet RPCs to the endpoint.
   *
   * `createWallet` creates the wallet and loads it (throwing when a
   * wallet of that name already exists); `loadWallet` loads a wallet
   * file that exists but is not loaded — e.g. after a node restart —
   * throwing when there is no such wallet. `listWallets` names the
   * loaded wallets (the default wallet is `''`). `withWallet` returns
   * a view of this node scoped to the wallet: every wallet RPC on the
   * view runs against that wallet, while node-level RPCs (chain info,
   * fee estimate) and the asset registry stay shared. The view's
   * `walletName` is the wallet it is scoped to, or undefined for the
   * default wallet.
   */
  readonly walletName?: string;
  createWallet(name: string): Promise<void>;
  loadWallet(name: string): Promise<void>;
  listWallets(): Promise<string[]>;
  withWallet(name: string): RvnNode;
  /**
   * `fromAddress` (v0.41.0) is the agent wallet the issuance fee and the
   * estimated miner fee are debited from. The mock debits that address
   * (seeded on provisioning); the real client ignores it — ravend pays
   * fees from the wallet UTXO pool regardless of address, so per-agent
   * isolation on a real node is enforced at the funding-check layer,
   * not at execution. Omit it and the mock debits its operator address.
   *
   * For `transferAsset`, `fromAddress` (v0.42.0) is also the address the
   * asset qty is debited from in the mock: an agent can only transfer
   * assets its own wallet address holds, so one agent cannot spend
   * another's assets. The real client ignores it the same way as the
   * fee — ravend moves wallet-owned assets regardless of address — so
   * on a real node the funding check is the enforcement point there
   * too. Omit it and the mock debits from wherever the balance lives,
   * as before (direct node calls keep their previous behavior).
   */
  issueAsset(opts: {
    name: string;
    qty: string;
    toAddress: string;
    units?: number;
    reissuable?: boolean;
    ipfsHash?: string;
    fromAddress?: string;
  }): Promise<string>; // txid
  transferAsset(assetName: string, qty: string, toAddress: string, fromAddress?: string): Promise<string>; // txid
  reissueAsset(opts: {
    name: string;
    qty: string;
    toAddress: string;
    reissuable?: boolean;
    newUnits?: number;
    newIpfsHash?: string;
    fromAddress?: string;
  }): Promise<string>; // txid
  /**
   * Issue a sub-asset: name is PARENT[/CHILD...] and the immediate parent
   * must already exist. ravend issues sub-assets through the same `issue`
   * RPC, so the real client delegates there; the mock enforces the
   * parent-exists rule explicitly.
   */
  issueSubAsset(opts: {
    name: string;
    qty: string;
    toAddress: string;
    units?: number;
    reissuable?: boolean;
    ipfsHash?: string;
    fromAddress?: string;
  }): Promise<string>; // txid
  /**
   * Issue a unique asset: name is ROOT#TAG and the root asset must already
   * exist. A unique asset is a singleton — amount 1, units 0, not
   * reissuable — so there is no qty: ravend's `issueunique` takes the root
   * name and a tag list, not a quantity. The real client issues one tag
   * per call; the mock enforces root-exists and tag-shape rules explicitly.
   */
  issueUniqueAsset(opts: {
    name: string;
    toAddress: string;
    ipfsHash?: string;
    fromAddress?: string;
  }): Promise<string>; // txid
  /**
   * Issue a restricted asset: name is `$`-prefixed and carries a
   * verifier string — a boolean expression over `#QUALIFIER` tags
   * (e.g. `#KYC & #ACCREDITED`) that a transfer of this asset must
   * satisfy. The real client calls ravend's `issuerestrictedasset`
   * (a wallet RPC, like issue); the mock enforces the `$` shape, the
   * verifier syntax, and records the asset in the restricted set so
   * `freezeAddress` can enforce it — the plain `issueAsset` stand-in
   * that accepted `$` names before this verb existed stays for the
   * freeze/unfreeze suites, but it records no verifier string.
   * Throws on an existing name, a malformed name or verifier, or
   * insufficient RVN for the 100 RVN issuance fee plus the miner fee.
   * Returns the txid.
   */
  issueRestrictedAsset(opts: {
    name: string;
    qty: string;
    toAddress: string;
    units?: number;
    reissuable?: boolean;
    ipfsHash?: string;
    verifierString?: string;
    fromAddress?: string;
  }): Promise<string>; // txid
  /**
   * Issue a qualifier asset: name is `#`-prefixed (sub-qualifiers,
   * e.g. `#PARENT/CHILD`, are slash-separated the same way). The real
   * client calls ravend's `issuequalifierasset` (a wallet RPC, like
   * issue); the mock enforces the `#` shape, records the asset in the
   * qualifier set so `addTag` / `removeTag` can enforce that the
   * qualifier was actually issued, and debits the 1000 RVN qualifier
   * issuance fee plus the estimated miner fee. The qty is the
   * policy/budget quantity the route carries (like issueRestrictedAsset);
   * ravend's RPC takes no qty — on a real node the qualifier is issued
   * with its fixed on-chain amount, so the qty is ignored there, like
   * fromAddress. Throws on an existing name, a malformed name, or
   * insufficient RVN for the fee. Returns the txid.
   */
  issueQualifierAsset(opts: {
    name: string;
    qty: string;
    toAddress: string;
    units?: number;
    reissuable?: boolean;
    ipfsHash?: string;
    fromAddress?: string;
  }): Promise<string>; // txid
  /**
   * Freeze an address for a restricted asset (v0.47.0): after this, the
   * address can no longer send or receive that asset until it is
   * unfrozen. `name` is the $-prefixed restricted asset, `address` the
   * address to freeze. ravend's `freezeaddress` is a wallet RPC — only
   * the wallet that owns the restricted asset can freeze an address for
   * it — so on a real node this runs wallet-scoped like issue/transfer,
   * and the miner fee comes from the wallet pool (`fromAddress` is
   * ignored there, like on issue; the mock debits it, so check and
   * execution agree per agent). Throws on an unknown or non-restricted
   * asset, an already-frozen address, or insufficient RVN for the miner
   * fee. Returns the txid.
   */
  freezeAddress(opts: {
    name: string;
    address: string;
    fromAddress?: string;
  }): Promise<string>; // txid
  /**
   * Unfreeze an address for a restricted asset (v0.48.0): the mirror of
   * `freezeAddress` — after this the address can send and receive that
   * asset again. Same wallet-RPC shape (`unfreezeaddress`), same miner
   * fee, same throws (unknown or non-restricted asset, an address that
   * is not currently frozen, insufficient RVN for the miner fee).
   * Returns the txid.
   */
  unfreezeAddress(opts: {
    name: string;
    address: string;
    fromAddress?: string;
  }): Promise<string>; // txid
  /**
   * Qualifier tag checks (v0.49.0): read-only views over the chain-global
   * tag assignments. Ravencoin qualifier assets (`#NAME`, issued with
   * `issuequalifierasset`) are assigned to addresses with `addtag` and
   * removed with `removetag` — an address holding a tag is allowed to
   * receive restricted assets that require it. These three reads are
   * the check half of that flow; the assignment verbs are the v0.50.0
   * slice (`addTag` / `removeTag` on this seam), and the mock seeds tag
   * state through its own `seedTag` / `unseedTag` helpers in tests.
   *
   * `listTagsForAddress` is the tags an address holds (sorted, empty
   * when none — ravend's `listtagsforaddress`); `checkTag` is whether
   * the address holds one qualifier (`checktag`); `listAddressesForTag`
   * is the addresses holding a qualifier (sorted, empty when none —
   * `listaddressesfortag`). Tag state is chain-global, like the asset
   * registry, so on a real node these always read the base URL, never
   * a wallet-scoped endpoint. Qualifier names are uppercased like
   * asset names everywhere they enter the API.
   */
  listTagsForAddress(address: string): Promise<string[]>;
  checkTag(qualifier: string, address: string): Promise<boolean>;
  listAddressesForTag(qualifier: string): Promise<string[]>;
  /**
   * Qualifier tag assignment (v0.50.0): the assignment half of the
   * v0.49.0 tag flow — `addtag` assigns a `#QUALIFIER` tag to an
   * address, `removetag` takes it away. Both are wallet RPCs on a real
   * node (only the wallet that owns the qualifier asset can assign its
   * tags), so they run wallet-scoped like freeze/unfreeze, and the
   * miner fee comes from the wallet pool (`fromAddress` is ignored
   * there, like on freeze; the mock debits it, so check and execution
   * agree per agent). The mock enforces the on-chain shape (exactly
   * one leading `#`, non-empty segments), that an addtag target does
   * not already hold the tag, and that a removetag target currently
   * holds it — throwing like ravend otherwise — and debits the
   * estimated miner fee only once the assignment has succeeded, so a
   * failed call charges nothing. The mock also enforces that the
   * qualifier asset itself was issued (v0.56.0, via
   * `issueQualifierAsset` — before that route existed, any well-formed
   * `#NAME` counted as an existing qualifier there); on a real node
   * ravend enforces ownership of the qualifier itself. Returns the
   * txid. NOTE: implemented against the documented RPC shapes and not
   * verified against a live ravend on this VM (no live node here) —
   * the mock leg and the stubbed-fetch units in `pnpm test:tag-assign`
   * are what the suite exercises.
   */
  addTag(opts: {
    qualifier: string;
    address: string;
    fromAddress?: string;
  }): Promise<string>; // txid
  removeTag(opts: {
    qualifier: string;
    address: string;
    fromAddress?: string;
  }): Promise<string>; // txid
  listAssets(pattern?: string): Promise<AssetInfo[]>;
  getAssetData(name: string): Promise<AssetInfo | null>;
  /**
   * Wallet balances for the funding check behind simulate (v0.36.0).
   * `getAssetBalance` is the wallet's holding of one asset in base
   * units — null when the wallet holds none of it (unknown asset
   * included). `getRvnBalance` is the wallet's RVN balance in base
   * units (1 RVN = 10^8). Both are read-only: simulate calls them and
   * never moves funds.
   *
   * `getRvnBalance(address)` (v0.41.0) scopes the RVN read to one
   * agent's wallet address — the mock reads that address's balance
   * ('0' when the mock knows nothing about it), the real client sums
   * the address's UTXOs via `listunspent`. Omit the address for the
   * wallet-wide balance, as before.
   *
   * `getAssetBalance(assetName, address)` (v0.42.0) scopes the asset
   * read the same way — the mock reads that address's holding of the
   * asset, the real client reads it via `listassetbalancesbyaddress`
   * — so the funding check's asset leg is per-agent too: an agent
   * whose wallet address holds none of the asset is refused even when
   * the wallet as a whole holds plenty. Null when that address holds
   * none of it. Omit the address for the wallet-wide balance.
   */
  getAssetBalance(assetName: string, address?: string): Promise<string | null>;
  getRvnBalance(address?: string): Promise<string>;

  /**
   * Current fee rate in RVN base units per kilobyte, via
   * `estimatesmartfee` (v0.39.0) — the rate the funding check uses to
   * estimate the per-transaction miner fee. Null when the node cannot
   * estimate (too little fee data, or the RPC fails): the funding check
   * degrades to the issuance fee / asset qty alone instead of failing.
   * Read-only.
   */
  estimateFeeRateBaseUnitsPerKb(): Promise<string | null>;

  /**
   * Wallet balances for GET /v1/wallet/balances (v0.38.0): the wallet's
   * RVN balance plus every asset balance it holds, so an operator or
   * monitoring agent can see what the wallet can fund without
   * simulating an intent for each asset. Read-only. Only assets with a
   * nonzero wallet balance are listed — an asset fully transferred out
   * disappears from the list (same as ravend's `listmyassets`).
   *
   * `listWalletBalances(address)` (v0.41.0 for RVN, v0.42.0 for assets)
   * scopes both figures to one agent's wallet address — the mock reads
   * that address's RVN and asset holdings, the real client reads RVN
   * via `listunspent` and assets via `listassetbalancesbyaddress` —
   * so an agent sees only what its own address can fund. Omit the
   * address for the wallet-wide balances, as before.
   */
  listWalletBalances(address?: string): Promise<WalletBalances>;
}

/** One asset balance in the wallet, in base units (decimal string). */
export interface WalletAssetBalance {
  name: string;
  /** Wallet balance in base units (decimal string). */
  balanceBaseUnits: string;
  /** Decimal places of the asset. */
  units: number;
}

/** The wallet's balances: RVN plus every held asset, assets sorted by name. */
export interface WalletBalances {
  /** Wallet RVN balance in base units (decimal string). */
  rvnBaseUnits: string;
  /** Every asset the wallet holds (nonzero balance only), sorted by name. */
  assets: WalletAssetBalance[];
}
