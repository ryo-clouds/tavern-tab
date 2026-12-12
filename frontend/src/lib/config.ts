// Network + realm config. THE realm path lives here and nowhere else
// (DESIGN.md §6): components import from this file, never hardcode a path.
//
// Entry name: "Tavern Tab" (coordinator decision D1, 9 Dec 2026 — the
// old "Tavern Escrow" name collides with a live Onyx realm named
// TavernEscrow). Onyx is the default network for the entry; local
// devnet stays as a config option.
//
// Onyx realm path/address are filled in by the Backend once the realm
// is deployed on Onyx (Phase 2, gated — DESIGN §4.4). Until then
// REALM_CONFIGURED is false and the UI says so instead of showing a
// cryptic RPC error. The dev realm path is `gno.land/r/dev/taverntab`
// (renamed from `escrow` in Phase 2); its devnet address
// `g1tap3n0j9trlmc0ty67ws5azjtf72dr5eg36cvm` was re-derived from the
// new path by the Backend's gnodev E2E (9 Dec 2026, Chain A/B).

export interface NetworkConfig {
  /** Human label shown in the UI. */
  label: string;
  /** Gno chain id (Adena network + tx chain id). */
  chainId: string;
  /** Tendermint JSON-RPC base URL (no trailing slash). */
  rpcUrl: string;
  /** gnoweb base URL, for explorer links. */
  gnowebUrl: string;
  /** Faucet URL for testnet funds (undefined on local devnet). */
  faucetUrl?: string;
  /** Realm package path. */
  realmPath: string;
  /** Realm (package) address, for the bank-balance read. */
  realmAddress: string;
}

export const NETWORKS = {
  dev: {
    label: 'Local devnet',
    chainId: 'dev',
    rpcUrl: 'http://localhost:26657',
    gnowebUrl: 'http://localhost:8888',
    realmPath: 'gno.land/r/dev/taverntab',
    realmAddress: 'g1tap3n0j9trlmc0ty67ws5azjtf72dr5eg36cvm',
  },
  onyx: {
    label: 'Onyx testnet',
    chainId: 'onyx-1',
    rpcUrl: 'https://rpc.onyx.testnets.gno.land:443',
    gnowebUrl: 'https://onyx.testnets.gno.land',
    faucetUrl: 'https://faucet.gno.land',
    realmPath: 'gno.land/r/g1u74rp8sq0rzt7cdvvwu2fqurj3v9yfprk24k0k/taverntab',
    realmAddress: 'g1xxvk2e8py27gmx08m3xldrycywfnjq00eps4p5',
  },
} as const satisfies Record<string, NetworkConfig>;

export type NetworkId = keyof typeof NETWORKS;

/** Active network. Onyx is the default for the hackathon entry.
 * Node-only override for tooling: TAVERN_TAB_NETWORK=dev lets the
 * local e2e driver run against the devnet (see package.json test:e2e).
 * In the browser this is always 'onyx' — there is no process.env. */
const envNetwork = (
  globalThis as { process?: { env?: Record<string, string | undefined> } }
).process?.env?.TAVERN_TAB_NETWORK;
export const ACTIVE_NETWORK: NetworkId =
  envNetwork === 'dev' || envNetwork === 'onyx' ? envNetwork : 'onyx';

// Node-only override for tooling: TAVERN_TAB_RPC_URL lets the local e2e
// driver run against a second gnodev on non-default ports (the default
// devnet ports may already be held by another agent's chain). Dev
// network only; in the browser this is always unset.
const envRpcUrl = (
  globalThis as { process?: { env?: Record<string, string | undefined> } }
).process?.env?.TAVERN_TAB_RPC_URL;

export const CONFIG: NetworkConfig =
  ACTIVE_NETWORK === 'dev' && envRpcUrl
    ? { ...NETWORKS.dev, rpcUrl: envRpcUrl }
    : NETWORKS[ACTIVE_NETWORK];

/** False while the realm path/address are still placeholders (i.e. the
 * realm has not been deployed on the active network yet). */
export const REALM_CONFIGURED: boolean =
  !CONFIG.realmPath.includes('<') && !CONFIG.realmAddress.includes('<');

/** Gas for the Deposit MsgCall. Measured on Onyx testnet (v2 realm, 9 Dec 2026,
 * addpkg height 1725325): Deposit uses 2,840,435 gas; gnokey used
 * -gas-wanted 5000000 successfully. Adena needs gasFee in ugnot (flat fee)
 * + gasWanted (cap). Onyx gas table (same deploy): CreateEscrow #1 3,125,072;
 * CreateEscrow #2 3,282,931; CreateEscrow #3 3,305,672; Release 3,338,594;
 * Refund 3,042,368; ListOpenIDs is a read-only qeval (no gas) — see realm
 * README.md. All four writes fit under a 5,000,000 cap with a 5000ugnot fee.
 * (Local gnodev numbers were close but do NOT transfer: CreateEscrow #1
 * 3,110,916; Deposit 2,826,656; Release 2,995,224; Refund 2,994,990.) */
export const DEPOSIT_GAS_FEE_UGNOT = 5000;
export const DEPOSIT_GAS_WANTED = 5_000_000;
export const CREATE_GAS_FEE_UGNOT = 5000;
export const CREATE_GAS_WANTED = 5_000_000;
export const RELEASE_GAS_FEE_UGNOT = 5000;
export const RELEASE_GAS_WANTED = 5_000_000;
export const REFUND_GAS_FEE_UGNOT = 5000;
export const REFUND_GAS_WANTED = 5_000_000;

/** How long to wait for the Deposit tx to be committed before the UI
 * reports "unknown — check the explorer" instead of spinning forever. */
export const TX_CONFIRM_TIMEOUT_MS = 60_000;
export const TX_CONFIRM_POLL_MS = 1_500;
