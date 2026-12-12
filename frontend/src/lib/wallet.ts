// Wallet layer — Adena connect + the THREE writes (DESIGN.md §6).
//
// Connect: @adena-wallet/sdk (AdenaSDK). Writes: the extension-injected
// window.adena.DoContract — the call real Gno web apps use (Memba,
// tavernwagers, arobi-whisper), with the MsgCall built by the SDK's
// makeMsgCallMessage from @gnolang/gno-js-client's MsgCall shape.
//
// Writes (all one MsgCall each, commit-mode broadcast):
//   CreateEscrow(seller, arbiter, price, title) — no send; caller becomes buyer.
//   Deposit(id) — send exactly DealPrice(id) ugnot, re-read from the
//     chain immediately before signing (never typed, never hardcoded).
//   Release(id) / Refund(id) — no send.
//
// Two Adena gotchas, handled here, not worked around:
//   (1) dApps can't submit bank/MsgSend — every write is MsgCall.
//   (2) a fresh-chain wallet can't sign from a dApp until it has
//       transacted once — the UI tells the user to transact once first
//       (see the faucet line in main.ts), it does not fake the flow.
//
// Panic text does NOT surface via gno-js-client writes, and a broadcast
// "success" is not a VM success: after every write we wait for commit
// and then RE-READ the deal state, and only report "confirmed" when
// the re-read shows the expected state. Panic strings are extracted
// from deliver_tx.ResponseBase.Log when present (v2 prefix `tavern: `
// — the v1 `escrow: ` prefix is retired, DESIGN §1.6).
//
// Tx lifecycle states (the UI renders each one distinctly):
//   idle -> signing (wallet prompt open) -> confirming (broadcast,
//   awaiting commit) -> confirmed (state re-read shows the new state)
//   |-> rejected (user said no in Adena — "You rejected the transaction
//   |   — nothing was sent") |-> failed (chain/VM panic, message shown)
//   |-> unknown (commit timed out — check the explorer, do not spin)

import {
  AdenaSDK,
  makeMsgCallMessage,
} from '@adena-wallet/sdk';
import type { MsgCall } from '@gnolang/gno-js-client';
import {
  CONFIG,
  CREATE_GAS_FEE_UGNOT,
  CREATE_GAS_WANTED,
  DEPOSIT_GAS_FEE_UGNOT,
  DEPOSIT_GAS_WANTED,
  REFUND_GAS_FEE_UGNOT,
  REFUND_GAS_WANTED,
  RELEASE_GAS_FEE_UGNOT,
  RELEASE_GAS_WANTED,
} from './config';
import { readBoardCounts, readDeal, waitForTxCommit, type Deal } from './gno';

export interface WalletInfo {
  address: string;
  chainId: string;
  /** True when the wallet is on the network this app targets. */
  onCorrectNetwork: boolean;
}

export class WalletNotInstalledError extends Error {
  constructor() {
    super('Adena wallet is not installed. Install it from https://www.adena.app/ and reload.');
    this.name = 'WalletNotInstalledError';
  }
}

export class UserRejectedError extends Error {
  constructor() {
    super('You rejected the transaction — nothing was sent.');
    this.name = 'UserRejectedError';
  }
}

/** A chain-side failure: the tx was broadcast but the VM panicked.
 * `panicMessage` is the realm's panic string when we could extract it
 * (e.g. "tavern: only the buyer can deposit"). */
export class ChainRejectedError extends Error {
  readonly panicMessage: string | null;
  readonly txHash: string | null;
  constructor(message: string, panicMessage: string | null, txHash: string | null) {
    super(message);
    this.name = 'ChainRejectedError';
    this.panicMessage = panicMessage;
    this.txHash = txHash;
  }
}

// window.adena is declared by @adena-wallet/sdk itself
// (AdenaWallet | undefined, with DoContract: AdenaDoContract) —
// no redeclaration here. isAdenaInstalled() below is the runtime check.

let sdk: AdenaSDK | null = null;

function getSdk(): AdenaSDK {
  if (!sdk) sdk = AdenaSDK.createAdenaWallet();
  return sdk;
}

export function isAdenaInstalled(): boolean {
  return typeof window !== 'undefined' && typeof window.adena !== 'undefined';
}

export async function connectWallet(): Promise<WalletInfo> {
  if (!isAdenaInstalled()) throw new WalletNotInstalledError();
  const s = getSdk();
  await s.connectWallet();
  return refreshWalletInfo();
}

export function disconnectWallet(): void {
  getSdk().disconnectWallet();
}

export async function refreshWalletInfo(): Promise<WalletInfo> {
  const s = getSdk();
  const [account, network] = await Promise.all([s.getAccount(), s.getNetwork()]);
  const address = account.data?.address ?? '';
  if (!address) throw new Error('Adena connected but returned no address.');
  const chainId = network.data?.chainId ?? '';
  return { address, chainId, onCorrectNetwork: chainId === CONFIG.chainId };
}

/** Offer the active network to Adena (add if missing, then switch).
 * Adena ships without a `dev` chain, so the local devnet must be added;
 * Onyx (`onyx-1`) may already exist in Adena — in that case addNetwork
 * returns NETWORK_ALREADY_EXISTS and we just switch. */
export async function ensureActiveNetwork(): Promise<void> {
  const s = getSdk();
  const network = await s.getNetwork();
  if (network.data?.chainId === CONFIG.chainId) return;
  const add = await s.addNetwork({
    chainId: CONFIG.chainId,
    chainName: CONFIG.label,
    rpcUrl: CONFIG.rpcUrl,
  });
  // NETWORK_ALREADY_EXISTS is fine — it just means a previous run added it
  // (or Adena already ships the chain, as it may for Onyx).
  if (add.status !== 'success' && add.type !== 'NETWORK_ALREADY_EXISTS') {
    throw new Error(`Could not add the ${CONFIG.label} network to Adena: ${add.message}`);
  }
  const sw = await s.switchNetwork({ chainId: CONFIG.chainId });
  if (sw.status !== 'success') {
    throw new Error(`Could not switch Adena to ${CONFIG.chainId}: ${sw.message}`);
  }
}

export interface WriteResult {
  txHash: string;
  height: string;
}

export interface CreateResult extends WriteResult {
  /** New deal id, derived as NextID() - 1 re-read from the chain
   * (DESIGN.md §2.5 — the frontend never trusts a MsgCall return value). */
  id: number;
}

export interface WriteProgress {
  /** Called the moment Adena has broadcast the tx (hash known, commit pending). */
  onBroadcast?: (txHash: string) => void;
}

/** Build the CreateEscrow MsgCall. Exported for tests: the Node e2e
 * test asserts this builds exactly the message gnokey sends.
 * Args are the Gno call args as strings: seller, arbiter, price (ugnot
 * decimal), title. No send value. */
export function buildCreateMsgCall(
  caller: string,
  seller: string,
  arbiter: string,
  priceUgnot: bigint,
  title: string,
): MsgCall {
  return {
    caller,
    send: '',
    max_deposit: '',
    pkg_path: CONFIG.realmPath,
    func: 'CreateEscrow',
    args: [seller, arbiter, priceUgnot.toString(), title],
  };
}

/** Build the Deposit MsgCall. Exported for tests. The id travels as
 * the single arg; the amount travels as the send envelope. */
export function buildDepositMsgCall(caller: string, id: number, priceUgnot: bigint): MsgCall {
  return {
    caller,
    send: `${priceUgnot.toString()}ugnot`,
    max_deposit: '',
    pkg_path: CONFIG.realmPath,
    func: 'Deposit',
    args: [String(id)],
  };
}

/** Build the Release MsgCall. Exported for tests. No send value. */
export function buildReleaseMsgCall(caller: string, id: number): MsgCall {
  return {
    caller,
    send: '',
    max_deposit: '',
    pkg_path: CONFIG.realmPath,
    func: 'Release',
    args: [String(id)],
  };
}

/** Build the Refund MsgCall. Exported for tests. No send value. */
export function buildRefundMsgCall(caller: string, id: number): MsgCall {
  return {
    caller,
    send: '',
    max_deposit: '',
    pkg_path: CONFIG.realmPath,
    func: 'Refund',
    args: [String(id)],
  };
}

/** Extract the realm panic string from a tx result, when present.
 * v2 panic prefix is `tavern: ` (DESIGN §2.6) — the v1 `escrow: `
 * prefix no longer matches anything the realm emits. */
export function extractPanic(tx: {
  ResponseBase?: { Log?: string; Info?: string; Error?: Record<string, string> | null };
} | null | undefined): string | null {
  if (!tx) return null;
  const haystack = [
    tx.ResponseBase?.Log ?? '',
    tx.ResponseBase?.Info ?? '',
    tx.ResponseBase?.Error ? JSON.stringify(tx.ResponseBase.Error) : '',
  ].join('\n');
  const m = haystack.match(/tavern: [^"\\,]*/);
  return m ? m[0] : null;
}

/** Map a realm panic string to the one-line user copy (DESIGN.md §6.1).
 * Returns null for panics the UI should show verbatim as a bug report
 * (client-side validation should have prevented them). */
export function panicToUserCopy(panic: string | null): string | null {
  if (!panic) return null;
  if (panic.startsWith('tavern: unknown deal')) return "That tab doesn't exist (anymore).";
  if (panic.startsWith('tavern: invalid state')) {
    return "That tab isn't in the right state for this — it may have just been settled.";
  }
  if (panic.includes('only the buyer can deposit')) return 'Only the buyer of this tab can fund it.';
  if (panic.includes('only the buyer or arbiter can release')) {
    return 'Only the buyer or the innkeeper can settle this tab.';
  }
  if (panic.includes('only the arbiter can refund')) return 'Only the innkeeper can refund this tab.';
  if (panic.startsWith('tavern: deposit requires exactly')) {
    return 'The deposit must be exactly the tab price — the app always sends the exact price, so if you see this, refetch the tab.';
  }
  return null;
}

/** Send one MsgCall via Adena DoContract and wait for commit.
 * Returns the tx hash + height. A broadcast "success" is NOT a VM
 * success — callers must re-read the deal state afterwards. */
async function sendWrite(
  message: MsgCall,
  gasFee: number,
  gasWanted: number,
  progress: WriteProgress,
): Promise<{ txHash: string; height: string; deliverTx: unknown; checkTx: unknown }> {
  if (!isAdenaInstalled()) throw new WalletNotInstalledError();
  const msg = makeMsgCallMessage(message);

  // --- signing: the Adena prompt is open from here until the user
  // approves or rejects. A rejection surfaces as status "failure"
  // with type TRANSACTION_REJECTED. ---
  const resp = await window.adena!.DoContract(
    {
      messages: [msg],
      gasFee,
      gasWanted,
      networkInfo: { chainId: CONFIG.chainId, rpcUrl: CONFIG.rpcUrl },
    },
    { withNotification: true },
  );

  if (resp.status !== 'success') {
    // NOTE: the typed response narrows `type` to the success enum, so
    // the rejection check goes through a string cast — at runtime a
    // user rejection arrives as type TRANSACTION_REJECTED.
    if ((resp.type as string) === 'TRANSACTION_REJECTED' || /reject|cancel|denied/i.test(resp.message)) {
      throw new UserRejectedError();
    }
    throw new Error(`Adena could not send the transaction: ${resp.message || resp.type}`);
  }

  const txHash = resp.data?.hash ?? '';
  const height = resp.data?.height ?? '';
  if (!txHash) throw new Error('Adena reported success but returned no transaction hash.');
  progress.onBroadcast?.(txHash);

  // DoContract broadcasts commit-mode, but a broadcast "success" is
  // not a VM success: a realm panic still returns a hash. Confirm by
  // waiting for commit, then re-reading the state (never optimistic).
  await waitForTxCommit(txHash);

  return { txHash, height, deliverTx: resp.data?.deliver_tx, checkTx: resp.data?.check_tx };
}

function panicFromResult(deliverTx: unknown, checkTx: unknown): string | null {
  const asTx = (v: unknown): { ResponseBase?: { Log?: string; Info?: string; Error?: Record<string, string> | null } } | null => {
    if (v && typeof v === 'object' && 'ResponseBase' in (v as Record<string, unknown>)) {
      return v as { ResponseBase?: { Log?: string; Info?: string; Error?: Record<string, string> | null } };
    }
    return null;
  };
  return extractPanic(asTx(deliverTx)) ?? extractPanic(asTx(checkTx));
}

function chainError(verb: string, deal: Deal, panic: string | null, txHash: string): ChainRejectedError {
  const copy = panicToUserCopy(panic);
  return new ChainRejectedError(
    copy ?? (panic ? `${verb} failed on-chain: ${panic}` : `${verb} did not land: tab #${deal.id} is still ${deal.stateName} after tx ${txHash}.`),
    panic,
    txHash,
  );
}

/** Validate a g1 address the user typed (client-side, DESIGN §6.1 —
 * the chain is the backstop). Empty string fails. */
export function isValidG1Address(addr: string): boolean {
  return /^g1[0-9a-z]{38}$/.test(addr.trim());
}

/** Title byte length (DESIGN amendment A14: 1–80 BYTES, not chars). */
export function titleByteLength(title: string): number {
  return new TextEncoder().encode(title).length;
}

/** Create a new tab on the board. Caller becomes the buyer. After the
 * receipt, the new id is derived as NextID() - 1 re-read from the
 * chain (DESIGN.md §2.5) and the created deal is re-read to confirm. */
export async function createTab(
  caller: string,
  seller: string,
  arbiter: string,
  priceUgnot: bigint,
  title: string,
  progress: WriteProgress = {},
): Promise<CreateResult> {
  const message = buildCreateMsgCall(caller, seller, arbiter, priceUgnot, title);
  const { txHash, height, deliverTx, checkTx } = await sendWrite(
    message,
    CREATE_GAS_FEE_UGNOT,
    CREATE_GAS_WANTED,
    progress,
  );
  const counts = await readBoardCounts();
  const id = Number(counts.nextId - 1n);
  if (id < 1) {
    throw new ChainRejectedError(
      'Create did not land: the board still shows no new tab.',
      panicFromResult(deliverTx, checkTx),
      txHash,
    );
  }
  const deal = await readDeal(id);
  if (deal.buyer !== caller || deal.title !== title || deal.priceUgnot !== priceUgnot) {
    throw new ChainRejectedError(
      'Create landed but the new tab does not match what was signed — refetch the board.',
      panicFromResult(deliverTx, checkTx),
      txHash,
    );
  }
  return { txHash, height, id };
}

/** Deposit the exact price on tab `id`. Caller must be the buyer and
 * the tab must be in state Created — the chain enforces both, the UI
 * only pre-checks them for a friendlier error. Amount is re-read from
 * the chain right before signing (never typed, never hardcoded). */
export async function depositExactPrice(
  caller: string,
  id: number,
  progress: WriteProgress = {},
): Promise<WriteResult> {
  const deal = await readDeal(id);
  if (deal.stateName !== 'Created') {
    throw new Error(`Tab #${id} is ${deal.stateName} — Deposit only works from Created.`);
  }
  if (deal.buyer !== caller) {
    throw new Error('Only the buyer can deposit. This wallet is not the tab buyer.');
  }
  const price = deal.priceUgnot;

  const { txHash, height, deliverTx, checkTx } = await sendWrite(
    buildDepositMsgCall(caller, id, price),
    DEPOSIT_GAS_FEE_UGNOT,
    DEPOSIT_GAS_WANTED,
    progress,
  );

  const panic = panicFromResult(deliverTx, checkTx);
  const after = await readDeal(id);
  if (after.stateName !== 'Funded') {
    throw chainError('Deposit', after, panic, txHash);
  }
  return { txHash, height };
}

/** Release tab `id` to the seller. Caller must be the buyer or the
 * arbiter of the deal, and the tab must be Funded. */
export async function releaseTab(
  caller: string,
  id: number,
  progress: WriteProgress = {},
): Promise<WriteResult> {
  const deal = await readDeal(id);
  if (deal.stateName !== 'Funded') {
    throw new Error(`Tab #${id} is ${deal.stateName} — Release only works from Funded.`);
  }
  if (caller !== deal.buyer && caller !== deal.arbiter) {
    throw new Error('Only the buyer or the innkeeper can settle this tab.');
  }

  const { txHash, height, deliverTx, checkTx } = await sendWrite(
    buildReleaseMsgCall(caller, id),
    RELEASE_GAS_FEE_UGNOT,
    RELEASE_GAS_WANTED,
    progress,
  );

  const panic = panicFromResult(deliverTx, checkTx);
  const after = await readDeal(id);
  if (after.stateName !== 'Released') {
    throw chainError('Release', after, panic, txHash);
  }
  return { txHash, height };
}

/** Refund tab `id` to the buyer. Caller must be the arbiter of the
 * deal, and the tab must be Funded. */
export async function refundTab(
  caller: string,
  id: number,
  progress: WriteProgress = {},
): Promise<WriteResult> {
  const deal = await readDeal(id);
  if (deal.stateName !== 'Funded') {
    throw new Error(`Tab #${id} is ${deal.stateName} — Refund only works from Funded.`);
  }
  if (caller !== deal.arbiter) {
    throw new Error('Only the innkeeper can refund this tab.');
  }

  const { txHash, height, deliverTx, checkTx } = await sendWrite(
    buildRefundMsgCall(caller, id),
    REFUND_GAS_FEE_UGNOT,
    REFUND_GAS_WANTED,
    progress,
  );

  const panic = panicFromResult(deliverTx, checkTx);
  const after = await readDeal(id);
  if (after.stateName !== 'Refunded') {
    throw chainError('Refund', after, panic, txHash);
  }
  return { txHash, height };
}
