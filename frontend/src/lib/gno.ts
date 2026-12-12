// Read layer — the board read (DESIGN.md §6).
//
// Board + per-deal reads via vm/qeval through @gnolang/gno-js-client.
// Read-only: no wallet, no transaction, no Adena prompt. The board read
// is: OpenCount(), then ListOpenIDs(offset, 10) per page, then the
// per-deal getters for each listed id. Plus DealCount() for the header
// ("N tabs pinned, M open") and the realm ugnot balance from the bank
// module by realm address (the canonical chain-level read;
// DESIGN.md §2.5), NOT from a realm function.
//
// qeval returns Gno-printed values, e.g.:
//   DealStateName(1) -> ("Created" string)
//   DealPrice(1)     -> (1000000 int64)
//   DealBuyer(1)     -> ("g1..." .uverse.address)
//   DealExists(1)    -> (true bool)
//   ListOpenIDs(0,10)-> ("4,3" string) — "" when empty
// The parsers below decode exactly those shapes. If the chain ever
// prints a different shape, parse fails loudly instead of silently
// returning a wrong value.
//
// v1 note: the v1 getters (State/Price/Buyer/...) do not exist in the
// v2 realm — do not call them. The v1 `readEscrowStatus` is gone with them.

import { GnoJSONRPCProvider } from '@gnolang/gno-js-client';
import { CONFIG, TX_CONFIRM_POLL_MS, TX_CONFIRM_TIMEOUT_MS } from './config';

/** One tab on the board (DESIGN.md §2.4 Deal struct, via getters). */
export interface Deal {
  id: number;
  buyer: string;
  seller: string;
  arbiter: string;
  priceUgnot: bigint;
  state: number; // 1 Created, 2 Funded, 3 Released, 4 Refunded
  stateName: string;
  totalPaidUgnot: bigint;
  title: string;
}

export interface BoardCounts {
  dealCount: bigint;
  nextId: bigint;
  openCount: bigint;
  deployer: string;
  /** Realm bank balance in ugnot (includes any stray dust, DESIGN §2.7.6). */
  realmBalanceUgnot: bigint;
}

/** Page size for the board (DESIGN.md §6: page size 10). */
export const BOARD_PAGE_SIZE = 10;

let providerPromise: Promise<GnoJSONRPCProvider> | null = null;

export function getProvider(): Promise<GnoJSONRPCProvider> {
  if (!providerPromise) {
    providerPromise = GnoJSONRPCProvider.create(CONFIG.rpcUrl);
  }
  return providerPromise;
}

/** For tests: point the read layer at a different RPC. */
export function resetProvider(): void {
  providerPromise = null;
}

function parseGnoString(raw: string, fn: string): string {
  // ("Created" string)
  const m = raw.match(/^\s*\("((?:[^"\\]|\\.)*)"\s+string\)\s*$/);
  if (!m) throw new Error(`qeval ${fn}: cannot parse string from ${JSON.stringify(raw)}`);
  return JSON.parse(`"${m[1]}"`);
}

function parseGnoInt(raw: string, fn: string): bigint {
  // (1000000 int64) — also accepts plain "(123 int)" defensively.
  const m = raw.match(/^\s*\((-?\d+)\s+int(?:64)?\)\s*$/);
  if (!m) throw new Error(`qeval ${fn}: cannot parse int from ${JSON.stringify(raw)}`);
  return BigInt(m[1]);
}

function parseGnoBool(raw: string, fn: string): boolean {
  // (true bool)
  const m = raw.match(/^\s*\((true|false)\s+bool\)\s*$/);
  if (!m) throw new Error(`qeval ${fn}: cannot parse bool from ${JSON.stringify(raw)}`);
  return m[1] === 'true';
}

function parseGnoAddress(raw: string, fn: string): string {
  // ("g1..." .uverse.address). The zero address prints WITHOUT quotes:
  // "( .uverse.address)". That is a valid empty address, not a parse
  // failure (v1 gotcha, kept — Deployer() on a fresh board is still an
  // address, but the defensive branch costs nothing).
  if (/^\s*\(\s*\.uverse\.address\)\s*$/.test(raw)) return '';
  const m = raw.match(/^\s*\("(g1[0-9a-z]*)"\s+\.uverse\.address\)\s*$/);
  if (!m) throw new Error(`qeval ${fn}: cannot parse address from ${JSON.stringify(raw)}`);
  return m[1];
}

async function qeval(expr: string): Promise<string> {
  const provider = await getProvider();
  return provider.evaluateExpression(CONFIG.realmPath, expr);
}

/** Board header counts. Throws on any RPC/parse failure. */
export async function readBoardCounts(): Promise<BoardCounts> {
  const [countRaw, nextRaw, openRaw, deployerRaw] = await Promise.all([
    qeval('DealCount()'),
    qeval('NextID()'),
    qeval('OpenCount()'),
    qeval('Deployer()'),
  ]);

  const provider = await getProvider();
  // getBalance returns a JS number; devnet balances (1e13 ugnot) are
  // far below 2^53 so the conversion is exact. Mainnet-scale balances
  // would need the raw bank query instead — see README gotchas.
  const balanceNum = await provider.getBalance(CONFIG.realmAddress, 'ugnot');

  return {
    dealCount: parseGnoInt(countRaw, 'DealCount()'),
    nextId: parseGnoInt(nextRaw, 'NextID()'),
    openCount: parseGnoInt(openRaw, 'OpenCount()'),
    deployer: parseGnoAddress(deployerRaw, 'Deployer()'),
    realmBalanceUgnot: BigInt(Math.trunc(balanceNum)),
  };
}

/** Open deal IDs, newest first (DESIGN.md §2.5 ListOpenIDs).
 * `offset` skips that many open deals, `limit` caps the page (1..50).
 * Returns [] when there is nothing to return. */
export async function listOpenIDs(offset: number, limit: number): Promise<number[]> {
  const raw = await qeval(`ListOpenIDs(${offset}, ${limit})`);
  const csv = parseGnoString(raw, `ListOpenIDs(${offset}, ${limit})`);
  if (csv.trim() === '') return [];
  return csv.split(',').map((s) => {
    const n = Number(s.trim());
    if (!Number.isInteger(n) || n < 1) {
      throw new Error(`qeval ListOpenIDs: bad id ${JSON.stringify(s)} in ${JSON.stringify(csv)}`);
    }
    return n;
  });
}

/** One deal's full fields. Throws (loudly) when the deal does not
 * exist — a zero deal would be indistinguishable from a real one in
 * the UI, so the getters panic on-chain and we surface that here. */
export async function readDeal(id: number): Promise<Deal> {
  const existsRaw = await qeval(`DealExists(${id})`);
  if (!parseGnoBool(existsRaw, `DealExists(${id})`)) {
    throw new Error(`That tab doesn't exist (anymore). (DealExists(${id}) is false)`);
  }
  const [buyerRaw, sellerRaw, arbiterRaw, priceRaw, stateRaw, nameRaw, totalPaidRaw, titleRaw] =
    await Promise.all([
      qeval(`DealBuyer(${id})`),
      qeval(`DealSeller(${id})`),
      qeval(`DealArbiter(${id})`),
      qeval(`DealPrice(${id})`),
      qeval(`DealState(${id})`),
      qeval(`DealStateName(${id})`),
      qeval(`DealTotalPaid(${id})`),
      qeval(`DealTitle(${id})`),
    ]);
  return {
    id,
    buyer: parseGnoAddress(buyerRaw, `DealBuyer(${id})`),
    seller: parseGnoAddress(sellerRaw, `DealSeller(${id})`),
    arbiter: parseGnoAddress(arbiterRaw, `DealArbiter(${id})`),
    priceUgnot: parseGnoInt(priceRaw, `DealPrice(${id})`),
    state: Number(parseGnoInt(stateRaw, `DealState(${id})`)),
    stateName: parseGnoString(nameRaw, `DealStateName(${id})`),
    totalPaidUgnot: parseGnoInt(totalPaidRaw, `DealTotalPaid(${id})`),
    title: parseGnoString(titleRaw, `DealTitle(${id})`),
  };
}

/** One board page: the open IDs for the page plus each deal's fields.
 * Returns the deals newest-first, as the chain lists them. */
export async function readBoardPage(offset: number, limit: number): Promise<Deal[]> {
  const ids = await listOpenIDs(offset, limit);
  return Promise.all(ids.map((id) => readDeal(id)));
}

/** Poll the RPC until the tx is committed, or time out.
 * Returns the tx hash on success. A timeout does NOT mean the tx
 * failed — it means "unknown, check the explorer" (DESIGN.md §6:
 * dropped/unknown is its own UI state, never an infinite spinner). */
export async function waitForTxCommit(txHash: string, timeoutMs = TX_CONFIRM_TIMEOUT_MS): Promise<void> {
  const provider = await getProvider();
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      const tx = await provider.getTransaction(txHash);
      // getTransaction resolves once the node knows the tx. A tx that
      // the VM rejected still "exists" — the caller must check the
      // deal state afterwards (we never trust the receipt alone).
      if (tx) return;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, TX_CONFIRM_POLL_MS));
  }
  throw new Error(
    `Timed out waiting for tx ${txHash} to commit (${timeoutMs}ms). ` +
      `The transaction may still land — check the explorer. Last error: ${String(lastError)}`,
  );
}
