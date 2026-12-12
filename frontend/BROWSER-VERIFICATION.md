# Tavern Tab — Browser Verification + Demo Video Script

Status: **FINAL (Phase 2)** — covers the full board flow on Onyx with
the built UI (board + create + deposit + release/refund, DESIGN.md §6,
FigCraft frames 01–04). A subagent cannot run a live browser — the
coordinator/parent runs this flow with a real browser + Adena. The
Node e2e driver (`npm run test:e2e`, 42/42 PASS on a fresh local
gnodev chain) proves everything under the browser path — qeval reads,
MsgCall shapes, gas, the realm's accept/reject behaviour, panic
mapping — but no human has clicked through Adena yet.

## Preconditions (do these first — the flow fails without them)

1. **Realm deployed on Onyx.** `src/lib/config.ts` `NETWORKS.onyx`
   `realmPath` / `realmAddress` filled in by the Backend (currently
   placeholders — the app shows "realm not deployed yet" until then).
   The realm is live immediately after `addpkg` — there is no
   `Initialize` step in v2. Optional: the 3 Onyx seed tabs (§4.4)
   already pinned so the board is not empty on first load.
2. **Frontend served.** `npm run build && npm run preview`
   (`http://127.0.0.1:3000`), or the coordinator-chosen hosted URL.
3. **Adena installed** (Chrome, adena.app) with **three keys**
   imported: **buyer**, **seller**, **arbiter** (the demo uses one
   wallet at a time — switch accounts in Adena between steps; the
   seller never signs in the main flow). Each key must hold ≥ price +
   gas in GNOT; the buyer needs the most (create + deposit + gas).
4. **Every key has transacted once on Onyx.** Adena refuses dApp-side
   signing for never-transacted accounts. Fix: fund via
   https://faucet.gno.land, then send any tx from each key first
   (e.g. `gnokey maketx send … -chainid onyx-1 -remote
   https://rpc.onyx.testnets.gno.land:443`), then retry in the browser.
5. **Adena on Onyx.** If Adena isn't on `onyx-1`, the app's
   "Switch to Onyx testnet" button adds + switches it.
6. **Demo values (confirmed by the PM):** price **1 GNOT**
   (1,000,000 ugnot), title **"Fix my landing page"**. Paste the demo
   seller + arbiter addresses into the create form (they are not
   prefilled — the form validates them client-side: valid `g1`
   address, distinct from each other and from the buyer).

## The browser flow (the whole happy path)

### Step 1 — Load: the board reads work with NO wallet
- Open the app URL.
- Expect: board visible immediately — "N tabs pinned, M open",
  board keeper, realm balance, open tab rows (newest first, state
  chip + price each), pager, and the "+ Open a new tab" card. No
  wallet prompt, no connect wall.
- Expect: "Connect Adena" button + faucet link visible; "Pin this
  tab" disabled with hint "Connect Adena to open a tab."
- Fail = board shows an error → check the Onyx RPC is reachable and
  the realm path in `config.ts` is the deployed one (not the
  `<deployer-g1>` placeholder).

### Step 2 — Connect: Adena, right network
- Click **Connect Adena** → approve in the Adena popup.
- Expect: wallet line shows `Connected: g1… · onyx-1`. If Adena was on
  another chain, the app offers "Switch to Onyx testnet" — click it,
  approve in Adena, line flips to `onyx-1`.
- Expect: "Pin this tab" enables (buyer wallet + right network).
- Fail modes to check: Adena not installed → button reads "Adena not
  installed" and is disabled; wrong network → create stays disabled
  with "Switch Adena to the onyx-1 network first."

### Step 3 — Create: pin a tab
- Fill the form: seller = demo seller address, arbiter = demo
  arbiter address, price `1`, title `Fix my landing page`.
- Click **Pin this tab** → Adena popup shows the MsgCall
  (`taverntab.CreateEscrow`, no send value, fee `5000ugnot`).
- Approve in Adena.
- Expect, in order: "Signing — check the Adena popup" →
  "Confirming — waiting for commit…" with the tx hash →
  **"Confirmed — tab #N is now on the board as Created"**, and the
  app navigates to the new tab's detail page (`#/tab/N`): state chip
  `CREATED`, price `1 GNOT`, parties listed, buyer tagged `you`.
- Validation checks (optional, same screen): submit with a bad seller
  address → "That is not a valid g1 address." next to the field;
  seller == arbiter → "Seller and arbiter must be different
  addresses."; price `0` or `1.5` → "Price must be positive." /
  "Price must be a whole number of GNOT."; empty title → "Title must
  be 1–80 bytes." No wallet prompt fires for any of these — the chain
  is never touched until the form is valid.
- Rejection check (optional): click "Pin this tab", reject in Adena
  → "You rejected the transaction — nothing was sent." No hash, no
  gas spent, no new tab.

### Step 4 — Deposit: one click, visible on-chain state change
- On the new tab (buyer wallet connected, state `Created`), click
  **Deposit exact price** → Adena popup shows the MsgCall
  (`taverntab.Deposit`, send `1000000ugnot`, fee `5000ugnot`).
- Approve in Adena.
- Expect, in order: "Signing…" → "Confirming…" with the tx hash →
  **"Confirmed at height N — tab #N is now Funded"** with the tx hash
  + "view in gnoweb" link, and the detail flips `Created` →
  **`Funded`**, realm balance `+1,000,000 ugnot`. The Deposit card is
  replaced by the "Settle this tab" card (Release + Refund).
- This state flip IS the demo's proof: re-read from the chain, never
  optimistic. If the tx had panicked, the app would say so instead of
  claiming success.
- Role check (optional): switch Adena to the seller account, reload
  the tab → Deposit is gone (state is `Funded` now); Release shows
  disabled with "Only the buyer or the innkeeper can settle this
  tab." and Refund disabled with "Only the innkeeper can refund this
  tab." — the seller sees exactly the actions their address is
  entitled to: none.

### Step 5 — Release: settle the tab, seller paid
- With the buyer wallet (or switch Adena to the arbiter account),
  click **Release to seller** → Adena popup shows the MsgCall
  (`taverntab.Release`, no send value, fee `5000ugnot`).
- Approve in Adena.
- Expect: **"Confirmed — tab #N is now Released — the seller was
  paid."** The detail shows `RELEASED`, `Total paid: 1,000,000
  ugnot`, and the actions card reads "This tab is released — total
  paid 1 GNOT. Terminal states have no further actions."
- Expect: back on the board (`#/`, click "← Back to the board"), the
  tab is gone from the open list and the open count dropped by one.
- Expect: the seller's balance is `+1 GNOT` (check in Adena or via
  `gnokey query bank/balances/<seller-g1> -remote
  https://rpc.onyx.testnets.gno.land:443` before/after).

### Step 6 — Refund path (second take, arbiter key)
- Create a second tab the same way (any title, 1 GNOT), deposit it,
  then switch Adena to the **arbiter** account.
- Expect: the arbiter sees both Release and Refund enabled.
- Click **Refund to buyer** → approve → **"Confirmed — tab #N is now
  Refunded — the buyer was repaid."** Detail shows `REFUNDED`,
  `Total paid: 1,000,000 ugnot`; the buyer's balance is `+1 GNOT`
  (minus the deposit gas only).
- This is the same call shape as Release — the judges can try it from
  the board themselves.

## gnoweb fallback check (no custom frontend at all)
- Open `https://onyx.testnets.gno.land/r/<deployer-g1>/taverntab` →
  `Render` shows `Tavern Tab`, counts, the open tabs. After step 5
  the released tab is gone from that list.
- Deal detail uses the **colon** form:
  `https://onyx.testnets.gno.land/r/<deployer-g1>/taverntab:deal/<id>`
  → `Tavern Tab — Tab #N`, `State: Released`, `Total paid: 1000000
  ugnot`. (A `/deal/<id>` path 404s — gnoweb passes Render args after
  `:`.)
- Actions tab (`$help`) lists `CreateEscrow` / `Deposit` / `Release` /
  `Refund` forms. This is the fallback if the custom frontend ever
  fails live in front of a judge.

## Demo video script (60–90s, one happy path, 3–5 clicks)

Target: a judge who has never seen Gno. One take, no edits except
captions. Narration is calm, one sentence per shot. The board is the
backdrop for the whole video.

| # | Shot (what the judge sees) | Narration / caption |
|---|---|---|
| 0 | Title card (3s): "Tavern Tab — escrow, settled at the end of the night. Gno.land Onyx testnet." | — |
| 1 | Board loads, open tabs visible, no wallet connected. | "No wallet needed to see the deal — the chain is the source of truth." |
| 2 | Click **Connect Adena** → popup approve → `Connected: g1… · onyx-1`. | "One click connects Adena." |
| 3 | Fill "Open a new tab" (seller + innkeeper pasted, price `1`, title `Fix my landing page`) → **Pin this tab** → approve in Adena → new tab appears as `Created`. | "Every tab is its own escrow — one tab's money can never pay another tab's seller." |
| 4 | Open the tab → **Deposit exact price** → Adena popup shows the exact amount → approve → **"Confirmed — tab is now Funded"**, state chip flips, realm balance `1,000,000 ugnot`. | "The amount comes from the chain — it's never typed." |
| 5 | **Release to seller** → approve → **"Confirmed — tab is now Released"**, detail shows `Total paid: 1 GNOT`; board no longer lists the tab. Seller balance `+1 GNOT` (before/after on screen). | "Approved, and the seller is paid — on-chain, verifiable." |
| 6 | Click "view in gnoweb" → realm page shows the same state. Hold 3s on the tx hash. | "Same state in gnoweb — no custom frontend needed to verify it." |
| 7 | End card (3s): live URL, repo link, realm path, "Tavern Tab — Gnome Tavern Hackathon". | "If the work hadn't arrived, the innkeeper refunds it — same tab, same rule." |

Rules: never cut between a click and its state flip (the judge must
see cause → effect in one shot); keep the tx hash on screen ≥ 3s;
if anything fails mid-take, keep the gnoweb fallback as the closing
shot instead of re-shooting the whole video. The refund path is a
second take (Step 6 above), not part of the 90-second main flow.

## What the browser run still has to prove (open items for the runner)

- [ ] Adena connect / network switch / DoContract prompt contents
  (Steps 2–5) — never clicked through in a real browser.
- [ ] Role-contextual buttons from three different wallets (Step 4
  role check, Step 6 arbiter) — the logic is the same comparison the
  Node driver proves on-chain, but the rendered disabled states +
  reason lines are UI-only.
- [ ] Create-form validation copy (Step 3) — client-side only.
- [ ] The whole flow once against the deployed Onyx realm (not just
  the local devnet the driver uses) — DESIGN.md §6.2: "Works on
  devnet" is not "works on the network the judges will open".
