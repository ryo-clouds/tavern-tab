// UI wiring — vanilla TS, no framework (the app is one board + three
// writes; a framework would be bloat). Two views, hash-routed:
//
//   #/            Board (FigCraft frame 02): open tabs, page size 10,
//                + "Open a new tab" create form.
//   #/tab/<id>   Detail (FigCraft frame 01): state + price, parties,
//                role-contextual actions (Deposit / Release / Refund).
//
// Tx state machine (FigCraft frame 04 — one chip per state, never an
// infinite spinner):
//   idle -> signing -> confirming -> confirmed
//   |-> rejected (user said no) |-> failed (chain panic / error)
//   |-> unknown (commit timed out)
//
// Reads never trigger a wallet prompt. State is re-read after every
// confirmed write — never optimistically updated. No role is assumed
// from the URL: the connected wallet's address is compared against
// the deal's on-chain roles on every render (DESIGN.md §6.2).

import { CONFIG, REALM_CONFIGURED } from './lib/config';
import { formatUgnot, formatUgnotRaw, gnotToUgnot } from './lib/format';
import {
  BOARD_PAGE_SIZE,
  readBoardCounts,
  readBoardPage,
  readDeal,
  type BoardCounts,
  type Deal,
} from './lib/gno';
import {
  ChainRejectedError,
  UserRejectedError,
  WalletNotInstalledError,
  connectWallet,
  createTab,
  depositExactPrice,
  disconnectWallet,
  ensureActiveNetwork,
  isAdenaInstalled,
  isValidG1Address,
  refreshWalletInfo,
  refundTab,
  releaseTab,
  titleByteLength,
  type WalletInfo,
  type WriteResult,
} from './lib/wallet';

type TxState =
  | { kind: 'idle' }
  | { kind: 'signing' }
  | { kind: 'confirming'; txHash: string }
  | { kind: 'confirmed'; txHash: string; height: string; note: string }
  | { kind: 'rejected' }
  | { kind: 'failed'; message: string; txHash: string | null }
  | { kind: 'unknown'; txHash: string };

type View = { name: 'board' } | { name: 'detail'; id: number };

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing element #${id}`);
  return el as T;
};

let wallet: WalletInfo | null = null;
let counts: BoardCounts | null = null;
let boardDeals: Deal[] = [];
let boardPage = 0;
let boardError: string | null = null;
let detailDeal: Deal | null = null;
let detailError: string | null = null;
let txState: TxState = { kind: 'idle' };

function shortAddr(addr: string): string {
  return addr.length > 14 ? `${addr.slice(0, 6)}…${addr.slice(-4)}` : addr;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

/** gnoweb URL for the realm (board) or one deal. The realm path is
 * `gno.land/r/...`; gnoweb serves it at `/r/...`. Deal detail uses
 * the COLON form — gnoweb passes Render args after `:`
 * (`/r/dev/taverntab:deal/3`); a `/deal/3` path 404s (realm README). */
function gnowebUrl(dealId?: number): string {
  const path = CONFIG.realmPath.replace(/^gno\.land\//, '');
  const base = `${CONFIG.gnowebUrl}/r/${path}`;
  return dealId === undefined ? base : `${base}:deal/${dealId}`;
}

function parseHash(): View {
  const m = window.location.hash.match(/^#\/tab\/(\d+)$/);
  if (m) return { name: 'detail', id: Number(m[1]) };
  return { name: 'board' };
}

function stateChipClass(stateName: string): string {
  switch (stateName) {
    case 'Created':
      return 'chip chip-created';
    case 'Funded':
      return 'chip chip-funded';
    case 'Released':
    case 'Refunded':
      return 'chip chip-settled';
    default:
      return 'chip';
  }
}

function renderWallet(): void {
  const chip = $('network-chip');
  chip.textContent = CONFIG.label.toUpperCase();
  const faucetLine = $('faucet-line');
  faucetLine.innerHTML = CONFIG.faucetUrl
    ? `Need testnet GNOT? <a href="${escapeHtml(CONFIG.faucetUrl)}" target="_blank" rel="noreferrer">Get some from the faucet ↗</a> — then transact once from that wallet before signing in this dApp (Adena refuses dApp signing for never-transacted accounts).`
    : '';
  $('footer-faucet').innerHTML = CONFIG.faucetUrl
    ? `Faucet: <a href="${escapeHtml(CONFIG.faucetUrl)}" target="_blank" rel="noreferrer">faucet.gno.land</a>`
    : '';
  const connectBtn = $<HTMLButtonElement>('connect-btn');
  const walletLine = $('wallet-line');
  if (!wallet) {
    connectBtn.textContent = isAdenaInstalled() ? 'Connect Adena' : 'Adena not installed';
    connectBtn.disabled = !isAdenaInstalled();
    walletLine.textContent = isAdenaInstalled()
      ? 'Not connected. Reads below work without a wallet.'
      : 'Install Adena (adena.app) to connect. Reads below work without a wallet.';
  } else {
    connectBtn.textContent = 'Disconnect';
    connectBtn.disabled = false;
    walletLine.textContent = wallet.onCorrectNetwork
      ? `Connected: ${shortAddr(wallet.address)} · ${wallet.chainId}`
      : `Connected: ${shortAddr(wallet.address)} · WRONG NETWORK (${wallet.chainId || 'unknown'} — need ${CONFIG.chainId})`;
  }

  const networkBtn = $<HTMLButtonElement>('network-btn');
  networkBtn.hidden = !(wallet && !wallet.onCorrectNetwork);
  networkBtn.disabled = txState.kind === 'signing' || txState.kind === 'confirming';
  networkBtn.textContent = `Switch to ${CONFIG.label}`;
}

function renderBoard(): void {
  const countsEl = $('board-counts');
  if (boardError) {
    countsEl.textContent = '';
  } else if (!counts) {
    countsEl.textContent = 'Reading the board…';
  } else {
    countsEl.innerHTML =
      `${counts.dealCount.toString()} tab${counts.dealCount === 1n ? '' : 's'} pinned, ` +
      `${counts.openCount.toString()} open · ` +
      `Board keeper ${escapeHtml(shortAddr(counts.deployer))} · ` +
      `Realm balance ${formatUgnotRaw(counts.realmBalanceUgnot)} · ` +
      `<a href="${escapeHtml(gnowebUrl())}" target="_blank" rel="noreferrer">open in gnoweb ↗</a>`;
  }

  const errBox = $('board-error');
  errBox.innerHTML = boardError
    ? `<p class="error">Could not read the board: ${escapeHtml(boardError)}</p>`
    : '';

  const list = $('board-list');
  if (!boardError && boardDeals.length === 0 && counts) {
    list.innerHTML = '<p class="muted">No open tabs yet — pin the first one below.</p>';
  } else {
    list.innerHTML = boardDeals
      .map(
        (d) => `
      <a class="tab-row" href="#/tab/${d.id}">
        <span class="tab-row-title">Tab #${d.id} · ${escapeHtml(d.title)}</span>
        <span class="${stateChipClass(d.stateName)}">${escapeHtml(d.stateName.toUpperCase())}</span>
        <span class="tab-row-price">${formatUgnot(d.priceUgnot)}</span>
        <span class="tab-row-arrow">›</span>
      </a>`,
      )
      .join('');
  }

  const open = counts ? Number(counts.openCount) : 0;
  const pages = Math.max(1, Math.ceil(open / BOARD_PAGE_SIZE));
  $('page-label').textContent = counts
    ? `Page ${boardPage + 1} of ${pages} · ${open} open`
    : '';
  ($('prev-btn') as HTMLButtonElement).disabled = boardPage === 0;
  ($('next-btn') as HTMLButtonElement).disabled = boardPage + 1 >= pages;

  // --- create form ---
  const busy = txState.kind === 'signing' || txState.kind === 'confirming';
  const createBtn = $<HTMLButtonElement>('create-btn');
  const createHint = $('create-hint');
  if (!wallet) {
    createBtn.disabled = true;
    createHint.textContent = 'Connect Adena to open a tab.';
  } else if (!wallet.onCorrectNetwork) {
    createBtn.disabled = true;
    createHint.textContent = `Switch Adena to the ${CONFIG.chainId} network first.`;
  } else {
    createBtn.disabled = busy;
    createHint.textContent = 'You sign as the buyer — the tab is yours until it settles.';
  }
}

/** Role-contextual actions for one deal (DESIGN.md §6): only the
 * action the connected wallet's role can take is enabled; the others
 * show a one-line reason. Buttons that don't apply to the state at
 * all are not rendered. */
function renderDetail(): void {
  const errBox = $('detail-error');
  errBox.innerHTML = detailError
    ? `<p class="error">Could not read this tab: ${escapeHtml(detailError)}</p>`
    : '';
  const body = $('detail-body');
  const d = detailDeal;
  if (!d) {
    if (!detailError) body.innerHTML = '<p class="muted">Reading this tab…</p>';
    else body.innerHTML = '';
    return;
  }

  const isBuyer = wallet?.address === d.buyer;
  const isSeller = wallet?.address === d.seller;
  const isArbiter = wallet?.address === d.arbiter;
  const busy = txState.kind === 'signing' || txState.kind === 'confirming';
  const youTag = (is: boolean): string => (is ? ' <span class="tag">you</span>' : '');

  let actionsHtml = '';
  if (d.stateName === 'Created') {
    const canDeposit = !!wallet && wallet.onCorrectNetwork && isBuyer;
    const reason = !wallet
      ? 'Connect Adena to fund this tab.'
      : !wallet.onCorrectNetwork
        ? `Switch Adena to the ${CONFIG.chainId} network first.`
        : !isBuyer
          ? 'Only the buyer of this tab can fund it.'
          : `Deposit exactly ${formatUgnot(d.priceUgnot)} — the amount is read from the chain, not typed.`;
    actionsHtml = `
      <section class="card">
        <h2>Deposit</h2>
        <div class="row">
          <button id="deposit-btn" type="button" ${canDeposit && !busy ? '' : 'disabled'}>Deposit exact price</button>
        </div>
        <p class="muted small">${escapeHtml(reason)}</p>
      </section>`;
  } else if (d.stateName === 'Funded') {
    const canRelease = !!wallet && wallet.onCorrectNetwork && (isBuyer || isArbiter);
    const canRefund = !!wallet && wallet.onCorrectNetwork && isArbiter;
    const releaseReason = !wallet
      ? 'Connect Adena to settle this tab.'
      : !wallet.onCorrectNetwork
        ? `Switch Adena to the ${CONFIG.chainId} network first.`
        : !canRelease
          ? 'Only the buyer or the innkeeper can settle this tab.'
          : 'Pays the seller the full tab price.';
    const refundReason = !wallet
      ? 'Connect Adena to refund this tab.'
      : !wallet.onCorrectNetwork
        ? `Switch Adena to the ${CONFIG.chainId} network first.`
        : !canRefund
          ? 'Only the innkeeper can refund this tab.'
          : 'Returns the full tab price to the buyer.';
    actionsHtml = `
      <section class="card">
        <h2>Settle this tab</h2>
        <div class="row">
          <button id="release-btn" type="button" ${canRelease && !busy ? '' : 'disabled'}>Release to seller</button>
          <button id="refund-btn" type="button" class="secondary" ${canRefund && !busy ? '' : 'disabled'}>Refund to buyer</button>
        </div>
        <p class="muted small">Release: ${escapeHtml(releaseReason)}</p>
        <p class="muted small">Refund: ${escapeHtml(refundReason)}</p>
      </section>`;
  } else {
    actionsHtml = `
      <section class="card">
        <h2>Settled</h2>
        <p class="muted">This tab is ${escapeHtml(d.stateName.toLowerCase())} — total paid ${formatUgnot(d.totalPaidUgnot)}. Terminal states have no further actions.</p>
      </section>`;
  }

  body.innerHTML = `
    <section class="card">
      <div class="detail-head">
        <div>
          <div class="muted small">STATE</div>
          <span class="${stateChipClass(d.stateName)}">${escapeHtml(d.stateName.toUpperCase())}</span>
          <h2 class="detail-title">Tab #${d.id} · ${escapeHtml(d.title)}</h2>
        </div>
        <div class="detail-price">
          <div class="price-big">${formatUgnot(d.priceUgnot)}</div>
          <div class="muted small">${formatUgnotRaw(d.priceUgnot)}</div>
        </div>
      </div>
      <p class="muted small">Realm: ${escapeHtml(CONFIG.realmPath)} · ${escapeHtml(CONFIG.label)} · <a href="${escapeHtml(gnowebUrl(d.id))}" target="_blank" rel="noreferrer">open in gnoweb ↗</a></p>
    </section>
    <section class="card">
      <h2>Parties</h2>
      <dl>
        <div><dt>Buyer</dt><dd>${escapeHtml(d.buyer)}${youTag(isBuyer)}</dd></div>
        <div><dt>Seller</dt><dd>${escapeHtml(d.seller)}${youTag(isSeller)}</dd></div>
        <div><dt>Arbiter</dt><dd>${escapeHtml(d.arbiter)}${youTag(isArbiter)}</dd></div>
        <div><dt>Deployer</dt><dd>${escapeHtml(counts?.deployer ?? '')}</dd></div>
        <div><dt>Total paid</dt><dd>${formatUgnotRaw(d.totalPaidUgnot)}</dd></div>
      </dl>
    </section>
    ${actionsHtml}`;

  const depositBtn = document.getElementById('deposit-btn') as HTMLButtonElement | null;
  depositBtn?.addEventListener('click', () => void onDepositClick(d.id));
  const releaseBtn = document.getElementById('release-btn') as HTMLButtonElement | null;
  releaseBtn?.addEventListener('click', () => void onReleaseClick(d.id));
  const refundBtn = document.getElementById('refund-btn') as HTMLButtonElement | null;
  refundBtn?.addEventListener('click', () => void onRefundClick(d.id));
}

function renderTx(): void {
  const txBox = $('tx-box');
  switch (txState.kind) {
    case 'idle':
      txBox.innerHTML = '<p class="muted">No transaction yet.</p>';
      break;
    case 'signing':
      txBox.innerHTML = '<p><span class="chip">Signing</span> Adena popup open…</p>';
      break;
    case 'confirming':
      txBox.innerHTML = `<p><span class="chip">Confirming</span> Broadcast — waiting for commit…<br><span class="muted small">tx ${escapeHtml(txState.txHash)}</span></p>`;
      break;
    case 'confirmed':
      txBox.innerHTML = `<p class="ok"><span class="chip chip-funded">Confirmed</span> at height ${escapeHtml(txState.height)} — ${escapeHtml(txState.note)}<br><span class="muted small">tx ${escapeHtml(txState.txHash)}</span> · <a href="${escapeHtml(gnowebUrl())}" target="_blank" rel="noreferrer">view in gnoweb ↗</a></p>`;
      break;
    case 'rejected':
      txBox.innerHTML = '<p class="warn"><span class="chip chip-created">Rejected</span> You rejected the transaction — nothing was sent.</p>';
      break;
    case 'failed':
      txBox.innerHTML = `<p class="error"><span class="chip chip-failed">Failed</span> ${escapeHtml(txState.message)}${txState.txHash ? `<br><span class="muted small">tx ${escapeHtml(txState.txHash)}</span>` : ''}</p>`;
      break;
    case 'unknown':
      txBox.innerHTML = `<p class="warn"><span class="chip chip-created">Unknown</span> Commit timed out — the tx may still land. Check the explorer before retrying.<br><span class="muted small">tx ${escapeHtml(txState.txHash)}</span></p>`;
      break;
  }
}

function render(): void {
  renderWallet();
  const view = parseHash();
  $('board-view').hidden = view.name !== 'board';
  $('detail-view').hidden = view.name !== 'detail';
  $('app-main').classList.toggle('narrow', view.name === 'detail');
  if (view.name === 'board') renderBoard();
  else renderDetail();
  renderTx();
}

function notConfiguredError(): string {
  return (
    `The Tavern Tab realm is not deployed on ${CONFIG.label} yet — ` +
    `the realm path in src/lib/config.ts still has placeholders. ` +
    `Switch ACTIVE_NETWORK to 'dev' for the local devnet, or wait for the Onyx deploy.`
  );
}

async function refreshBoard(): Promise<void> {
  if (!REALM_CONFIGURED) {
    boardError = notConfiguredError();
    render();
    return;
  }
  try {
    counts = await readBoardCounts();
    // Clamp the page if tabs settled since the last read.
    const pages = Math.max(1, Math.ceil(Number(counts.openCount) / BOARD_PAGE_SIZE));
    if (boardPage >= pages) boardPage = pages - 1;
    boardDeals = await readBoardPage(boardPage * BOARD_PAGE_SIZE, BOARD_PAGE_SIZE);
    boardError = null;
  } catch (err) {
    boardError = err instanceof Error ? err.message : String(err);
  }
  render();
}

async function refreshDetail(id: number): Promise<void> {
  if (!REALM_CONFIGURED) {
    detailError = notConfiguredError();
    render();
    return;
  }
  try {
    const [deal, c] = await Promise.all([readDeal(id), readBoardCounts()]);
    detailDeal = deal;
    counts = c;
    detailError = null;
  } catch (err) {
    detailError = err instanceof Error ? err.message : String(err);
    detailDeal = null;
  }
  render();
}

async function refreshCurrentView(): Promise<void> {
  const view = parseHash();
  if (view.name === 'board') await refreshBoard();
  else await refreshDetail(view.id);
}

async function onConnectClick(): Promise<void> {
  if (wallet) {
    disconnectWallet();
    wallet = null;
    txState = { kind: 'idle' };
    render();
    return;
  }
  try {
    wallet = await connectWallet();
    if (!wallet.onCorrectNetwork) {
      // Best effort: offer the active network right away.
      await ensureActiveNetwork();
      wallet = await refreshWalletInfo();
    }
  } catch (err) {
    alert(err instanceof Error ? err.message : String(err));
  }
  render();
}

async function onNetworkClick(): Promise<void> {
  try {
    await ensureActiveNetwork();
    wallet = await refreshWalletInfo();
  } catch (err) {
    alert(err instanceof Error ? err.message : String(err));
  }
  render();
}

function setFieldError(id: string, message: string): void {
  $(id).textContent = message;
}

function clearCreateErrors(): void {
  for (const id of ['create-seller-error', 'create-arbiter-error', 'create-price-error', 'create-title-error']) {
    setFieldError(id, '');
  }
}

/** Shared write runner: signing -> confirming -> confirmed/failed,
 * with the state re-read after every outcome (never optimistic). */
async function runWrite(
  work: (progress: { onBroadcast: (txHash: string) => void }) => Promise<WriteResult>,
  confirmedNote: (result: WriteResult) => string,
): Promise<WriteResult | null> {
  txState = { kind: 'signing' };
  render();
  try {
    const result = await work({
      onBroadcast: (txHash) => {
        txState = { kind: 'confirming', txHash };
        render();
      },
    });
    txState = { kind: 'confirmed', txHash: result.txHash, height: result.height, note: confirmedNote(result) };
    await refreshCurrentView();
    render();
    return result;
  } catch (err) {
    if (err instanceof UserRejectedError) {
      txState = { kind: 'rejected' };
    } else if (err instanceof ChainRejectedError) {
      txState = { kind: 'failed', message: err.message, txHash: err.txHash };
    } else if (err instanceof WalletNotInstalledError) {
      txState = { kind: 'failed', message: err.message, txHash: null };
    } else if (err instanceof Error && /Timed out waiting for tx/.test(err.message)) {
      const m = err.message.match(/tx (\S+) to commit/);
      txState = { kind: 'unknown', txHash: m ? m[1] : 'unknown' };
    } else {
      txState = { kind: 'failed', message: err instanceof Error ? err.message : String(err), txHash: null };
    }
    await refreshCurrentView();
    render();
    return null;
  }
}

async function onCreateSubmit(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  if (!wallet) return;
  clearCreateErrors();

  const seller = $<HTMLInputElement>('create-seller').value.trim();
  const arbiter = $<HTMLInputElement>('create-arbiter').value.trim();
  const priceRaw = $<HTMLInputElement>('create-price').value.trim();
  const title = $<HTMLInputElement>('create-title').value;

  let valid = true;
  if (!isValidG1Address(seller)) {
    setFieldError('create-seller-error', 'That is not a valid g1 address.');
    valid = false;
  }
  if (!isValidG1Address(arbiter)) {
    setFieldError('create-arbiter-error', 'That is not a valid g1 address.');
    valid = false;
  }
  if (seller && arbiter && seller === arbiter) {
    setFieldError('create-arbiter-error', 'Seller and arbiter must be different addresses.');
    valid = false;
  }
  if (seller === wallet.address) {
    setFieldError('create-seller-error', 'The seller cannot be you — you are the buyer.');
    valid = false;
  }
  if (arbiter === wallet.address) {
    setFieldError('create-arbiter-error', 'The arbiter cannot be you — you are the buyer.');
    valid = false;
  }
  let priceGnot: bigint | null = null;
  if (!/^\d+$/.test(priceRaw)) {
    setFieldError('create-price-error', 'Price must be a whole number of GNOT.');
    valid = false;
  } else {
    priceGnot = BigInt(priceRaw);
    if (priceGnot <= 0n) {
      setFieldError('create-price-error', 'Price must be positive.');
      valid = false;
    }
  }
  const titleBytes = titleByteLength(title);
  if (titleBytes < 1 || titleBytes > 80) {
    setFieldError('create-title-error', `Title must be 1–80 bytes (yours is ${titleBytes}).`);
    valid = false;
  }
  if (!valid || priceGnot === null) return;

  const priceUgnot = gnotToUgnot(priceGnot);
  const result = await runWrite(
    (progress) => createTab(wallet!.address, seller, arbiter, priceUgnot, title, progress),
    (r) => {
      const id = (r as { id?: number }).id;
      return id !== undefined ? `tab #${id} is now on the board as Created.` : 'your tab is now on the board as Created.';
    },
  );
  if (result && 'id' in result && typeof result.id === 'number') {
    window.location.hash = `#/tab/${result.id}`;
    await refreshDetail(result.id);
  }
}

async function onDepositClick(id: number): Promise<void> {
  if (!wallet) return;
  await runWrite(
    (progress) => depositExactPrice(wallet!.address, id, progress),
    () => `tab #${id} is now Funded.`,
  );
}

async function onReleaseClick(id: number): Promise<void> {
  if (!wallet) return;
  await runWrite(
    (progress) => releaseTab(wallet!.address, id, progress),
    () => `tab #${id} is now Released — the seller was paid.`,
  );
}

async function onRefundClick(id: number): Promise<void> {
  if (!wallet) return;
  await runWrite(
    (progress) => refundTab(wallet!.address, id, progress),
    () => `tab #${id} is now Refunded — the buyer was repaid.`,
  );
}

$('connect-btn').addEventListener('click', () => void onConnectClick());
$('network-btn').addEventListener('click', () => void onNetworkClick());
$('refresh-btn').addEventListener('click', () => void refreshBoard());
$('prev-btn').addEventListener('click', () => {
  if (boardPage > 0) {
    boardPage -= 1;
    void refreshBoard();
  }
});
$('next-btn').addEventListener('click', () => {
  boardPage += 1;
  void refreshBoard();
});
$('create-form').addEventListener('submit', (e) => void onCreateSubmit(e as SubmitEvent));
window.addEventListener('hashchange', () => {
  detailDeal = null;
  detailError = null;
  void refreshCurrentView();
});

// Initial load + slow poll (reads are free; 10s keeps the demo fresh
// without hammering the local RPC).
void refreshCurrentView();
setInterval(() => void refreshCurrentView(), 10_000);
