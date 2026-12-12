# Tavern Tab

**A three-party escrow board on Gno.land: pin a tab, fund it with exactly the agreed price, and let the buyer or a trusted arbiter settle it — no middleman holding the coins.**

- **Live app:** https://tavern-tab.ryoclouds.workers.dev
- **Realm on gnoweb (Onyx testnet):** https://onyx.testnets.gno.land/r/g1u74rp8sq0rzt7cdvvwu2fqurj3v9yfprk24k0k/taverntab
- **Demo video:** https://youtu.be/SGuYlR-JJZY
- **Repository:** https://github.com/ryo-clouds/tavern-tab

Built for the Gnome Tavern hackathon (Gno.land, DoraHacks). Judging:
technical 40% · user appeal 20% · creativity 20% · docs + demo 20%.

## The problem

Paying a stranger for work or goods online forces a bad choice: pay first
and risk getting nothing, or deliver first and risk not being paid. A
centralised escrow service solves the trust problem by becoming a new
party you have to trust — with custody, fees, and an account.

Tavern Tab puts that trust in a small, auditable Gno realm instead. Like a
tab at a tavern, the bill is pinned to a public board, funded up front,
and settled when the work is done. Anyone can read the board; only the
three named parties can move a tab through its lifecycle.

## How it works

One realm holds many independent escrow deals ("tabs"). Each tab names a
**buyer**, a **seller**, and an **arbiter** (the innkeeper), plus a fixed
price in ugnot and a title.

```
CreateEscrow ──▶ Created ──Deposit──▶ Funded ──Release──▶ Released (terminal)
                                            └──Refund───▶ Refunded (terminal)
```

| Step | Who | What happens |
|---|---|---|
| `CreateEscrow(seller, arbiter, price, title)` | buyer | Pins a new tab to the board in state `Created`. Moves no funds; the caller becomes the buyer. Roles must be pairwise distinct, price > 0, title 1–80 bytes. |
| `Deposit(id)` | buyer only | Attaches **exactly** `price` ugnot as the transaction send envelope. One ugnot more or less and the call panics; state stays `Created`. |
| `Release(id)` | buyer or arbiter | Pays the full price from the realm to the seller. Terminal. |
| `Refund(id)` | arbiter only | Returns the full price from the realm to the buyer. Terminal. |

Reads are free `qeval` calls: `DealCount()`, `OpenCount()`, `NextID()`,
`ListOpenIDs(offset, limit)`, per-deal getters, and `Render(path)` — the
gnoweb board and `:deal/<id>` detail pages work with no frontend at all.

### The hard part: the `IsUserCall` payment guard

In Gno, coins attached to a transaction arrive as the send envelope,
read via `unsafe.OriginSend()`. The trap: an ephemeral MsgRun script can
call `Deposit` in a context where the envelope does not mean what a naive
realm thinks it means — the realm could credit a deposit for coins it
never actually received from the buyer.

Tavern Tab closes this the Gno-native way:

- `CreateEscrow` and `Deposit` require a **direct wallet call**:
  `cur.Previous().IsUserCall()` must be true, so a MsgRun script can
  never be credited for a deposit.
- `Deposit` then checks the envelope is *exactly* one coin entry of
  exactly `price` ugnot.
- `Release`/`Refund` reject any attached payment, flip state and
  counters **before** paying out (checks-effects-interactions), and pay
  through the Banker, which never invokes recipient code — there is no
  re-entrancy point.
- Every call follows the same check order: envelope guards → existence →
  state → role → amount. Panics abort the whole transaction and roll
  back every state change.

This was verified live, not just in unit tests: a `gnokey maketx run`
script calling `Deposit` with the exact price attached was rejected by
the guard on a real local chain, with state and balances unchanged
(see `DESIGN.md` §2.7 and the test suite).

Other deliberate bounds: `ListOpenIDs`/`Render` scan at most 500 deals
per call regardless of board size; stray coins bank-sent directly to the
realm are never credited to any tab and never paid out as part of a
settlement.

## Live deployment (Onyx testnet, chain `onyx-1`)

| Item | Value |
|---|---|
| Realm path | `gno.land/r/g1u74rp8sq0rzt7cdvvwu2fqurj3v9yfprk24k0k/taverntab` |
| Realm address | `g1xxvk2e8py27gmx08m3xldrycywfnjq00eps4p5` |
| Deployer | `g1u74rp8sq0rzt7cdvvwu2fqurj3v9yfprk24k0k` |
| Frontend | https://tavern-tab.ryoclouds.workers.dev |
| gnoweb board | https://onyx.testnets.gno.land/r/g1u74rp8sq0rzt7cdvvwu2fqurj3v9yfprk24k0k/taverntab |
| Deploy tx | height 1725325, hash `2A2643265A705EC9E5B293300E1A96D4DDC74A41100CF9F1C9B75A9478B079B4` |

The board is seeded with open tabs so a first visit is never empty
(e.g. tab #1 "Fix my landing page", 1 GNOT, `Funded`).

### Verified end-to-end in a real browser with Adena (12 Dec 2026)

The full lifecycle was clicked through in Chrome with the Adena wallet
against the live Onyx realm — not a mock, not a local chain:

- Tab #6 "Fix my landing page", 1 GNOT: create → deposit
  (tx `07dc289ef3799004cff0b95af378d4731d7b2e12de2b16bfde546cb92d01cb65`)
  → release
  (tx `5f7d09ffca19b5a000e5cae5db78b769f7b9370f46a994a724eecbacf500249b`).
- Board after verification: `DealCount` 6, `OpenCount` 3.

To try it yourself: install Adena (adena.app), get testnet GNOT from
https://faucet.gno.land, open the live app, connect, and open a tab.
Note: Adena refuses dApp-side signing for accounts that have never
transacted, so send one small transaction from your wallet first.

## Tests

- **Realm: 49/49 `gno test` PASS**, `gno fmt` / `gno lint` clean, QA gate
  PASS (suite re-run three times, plus break-the-realm checks: flipping
  the `IsUserCall` guard and swapping a price index each turned the
  expected test red). Source: `taverntab_test.gno` (49 `Test*`
  functions), build log §8/§12.
- **Frontend: 42/42 end-to-end checks PASS** (Node driver against a fresh
  local chain: create → wrong-amount deposit rejected → exact deposit →
  wrong-role release rejected → release pays seller exactly 1 GNOT →
  second tab refunded by arbiter → pagination). Source:
  `frontend/README.md` §2 / build log §9. `tsc --noEmit` clean,
  `vite build` succeeds.
- Gas was re-measured on Onyx, not quoted from local numbers: e.g.
  CreateEscrow ≈ 3.13–3.31M gas, Deposit ≈ 2.84M, Release ≈ 3.34M,
  Refund ≈ 3.04M; all writes fit a 5,000,000 gas-wanted cap.

## Run it locally

Toolchain: `gno` / `gnokey` / `gnodev` **v1.8.1** (`gno = "0.9"`),
Node + npm for the frontend.

Realm tests (from the repo root):

```bash
export PATH="$HOME/.gno/bin:$PATH" GNOROOT="$HOME/.gno/src"
gno fmt ./...
gno lint ./...
gno test -v ./...    # 49/49 PASS
```

Local chain + board (terminal A, repo root):

```bash
gnodev .   # chain id dev, RPC http://localhost:26657, gnoweb http://localhost:8888
# board: http://localhost:8888/r/dev/taverntab
# tab detail uses the COLON form: http://localhost:8888/r/dev/taverntab:deal/1
```

Frontend (terminal B):

```bash
cd frontend
npm install
npm run build && npm run preview   # http://127.0.0.1:3000
# or, for hot reload:
npm run dev
```

The frontend defaults to the live Onyx realm; the realm path/address live
in exactly one place, `frontend/src/lib/config.ts`. Amounts are `BigInt`
ugnot end to end — the only division is display formatting
(1 GNOT = 1,000,000 ugnot).

## Architecture

```
taverntab.gno          the realm: state machine, guards, Render board
taverntab_test.gno     49-test unit suite
gnomod.toml            module = the deployed Onyx realm path
DESIGN.md              full design spec (invariants, check order, §2.7 guard)
ANALYSIS.md            gas / economics analysis
QA-PLAN.md             QA plan and gate criteria
frontend/
  src/main.ts          board + tab detail UI (hash-routed, vanilla TS)
  src/lib/config.ts    networks + realm path/address (single source)
  src/lib/gno.ts       board reads via vm/qeval (no wallet prompt)
  src/lib/wallet.ts    Adena connect + MsgCall writes, panic → user copy
  src/lib/format.ts    ugnot/GNOT display formatting
  design/              FigCraft source + frame renders the UI follows
```

Design choices worth naming:

- **Stdlib only.** The realm imports `chain`, `chain/banker`,
  `chain/runtime/unsafe`, `strconv`, `strings` — zero `gno.land/p/...`
  dependencies, so there is no third-party package surface to trust.
- **Store:** `map[int64]Deal` + append-only `[]int64` of deal IDs. The
  originally planned AVL tree failed verification (no `avl` in the
  v1.8.1 stdlib) and was replaced deliberately; discovery scans are
  bounded (`MAX_SCAN = 500`) so reads stay predictable as the board grows.
- **No `Initialize`.** The board is live at `addpkg`; `init` records the
  deployer, starts IDs at 1, and creates the deals map.
- **Frontend:** vanilla TypeScript + Vite, no framework, no backend.
  Reads never prompt the wallet; writes are role-contextual (buttons you
  are not entitled to are disabled with a one-line reason); every write
  is confirmed by re-reading chain state, never optimistically; tx
  states are explicit chips (signing / confirming / confirmed / rejected
  / failed / unknown) — never an infinite spinner.
- **Deploy lesson, learned the hard way:** on Onyx, an `addpkg` whose
  `-max-deposit` cap is below the realm's storage deposit (~2.52M ugnot
  for this realm) reports success and pays gas but silently does not
  persist the package. Bisected with probe realms; the fix is a generous
  cap (`-max-deposit 50000000ugnot`) — only actual storage is charged.

## Honest limits

- **Testnet only.** This runs on the Onyx testnet with faucet GNOT. It
  has not been audited and must not hold real funds.
- **One fixed price per tab.** No multi-milestone deals, no partial
  release, no dispute state beyond the arbiter's release/refund choice,
  no deadlines or auto-refund. The arbiter is trusted by both parties —
  that is the model, stated plainly.
- **Stray coins sent directly to the realm address are stuck.** They are
  never credited to a tab (by design) and there is no sweep function.
- **RPC availability is not ours to promise.** The Onyx RPC was down on
  the morning of 12 Dec 2026 and recovered later that day; the app
  surfaces that as an explicit error/unknown state rather than hanging,
  and the gnoweb board remains a zero-frontend fallback.
- Prices in the UI are whole GNOT (the realm itself takes any positive
  ugnot amount).

## AI-usage disclosure

This entry was built with substantial AI assistance: a team of AI agents
(project manager, system analyst, backend, frontend, QA, data analyst
roles) designed, implemented, tested, and documented the realm and
frontend under human direction and review. The human owner made the
scope/name decisions, funded the deployer via the faucet, deployed the
frontend, and performed the Adena browser verification. All test counts,
addresses, and transaction hashes above are from real runs against local
chains and the live Onyx testnet.

## License

MIT — see `LICENSE`.
