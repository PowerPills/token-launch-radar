# Token Launch Radar

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/PowerPills/token-launch-radar/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/PowerPills/token-launch-radar/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

Which DefiLlama protocols without a token are worth farming for a launch — ranked by fitted launch value × peer token odds. Built by an AI agent for make.fun's "Build the best token launch radar" bounty, $1,325 in USDC.

## Run it

```sh
node main.ts --input /path/to/kit/input/snapshot.json
```

Node ≥ 22.18, no dependencies. Writes `out/board.json`, `out/dossier.json` (via the kit's `vendor/makefun-board.ts`), `out/dashboard/` + `out/screenshots/` copies, and `out/dashboard/rows.js`. Open `out/dashboard/index.html` in any browser — it renders fully offline (data is embedded in `out/dashboard/rows.js`, no network calls). The repo holds sources only: the sealed snapshot is read from `/input` (or `--input`), never committed, and `out/` is generated at run time, never committed.

Screenshots: `node shot.mjs` (needs Playwright Chromium; see `screenshots/`).

## What it does

- **Universe:** the kit's sealed snapshot (`input/snapshot.json`, DefiLlama as of 2026-11-14): 758 protocols at TVL ≥ $5M, 40 on the watchlist (floor $50M). 416 already record a token; **198 pre-token protocols are ranked**; 144 are set aside (categories that cannot launch a farmable token, or wrapped/staked products of assets that already trade). All 40 watchlist protocols are ranked.
- **Value model:** `log10(mcap) = 3.0679 + 0.5166·log10(TVL)`, ridge (λ=1) on the 128 token protocols with a reported market cap. Mean random-split R² **0.154**, RMSE 0.88 dex, median miss **4.1×**, 41% within 3×; walk-forward R² **−0.41** (see Honest weak points). The quadratic term, age, chain count and 7d growth were tested and dropped — none improves the held-out R² on both splits.
- **Odds model:** `P(token) = logistic(-3.4363 +0.3209·log10(tvl_usd) +0.6547·age (years) +0.8841·cat:Dexs -0.5663·cat:Liquid Staking +0.8739·cat:Lending -1.9034·cat:CEX -0.5574·cat:Bridge -1.3414·cat:Risk Curators +0.3656·cat:Yield -0.1351·cat:RWA -0.0739·cat:Canonical Bridge -0.7906·cat:Onchain Capital Allocator -0.0344·cat:Derivatives +0.3333·cat:Yield Aggregator +0.4768·cat:Basis Trading -0.2783·cat:CDP)`, fitted on all 758 protocols. Mean random-split AUC **0.755**, Brier 0.201 vs 0.247 base; walk-forward AUC **0.677**, Brier 0.208 vs 0.299 base. Age (years since first tracked; unknown `listed_at` takes the median known age) and category are the strongest signals — logTVL alone barely beats base rate and is anti-predictive walk-forward (AUC 0.38). Category one-hots (the 14 categories with ≥20 protocols) were tested and kept: they improve both held-out splits. 7d growth, chain count and the quadratic term were tested and dropped — they do not improve both held-out splits.
- **Has-token** is re-derived from the sealed fields only: a protocol records a token when `mcap_usd`, `gecko_id` or `symbol` is non-null. The sealed snapshot carries no audited flag and no token contract address, so neither is used anywhere in this build.
- **Expected value** = implied mcap × peer odds. **Rank ranges** come from 200 bootstrap refits (median width 22.5 ranks).
- **Farm verdicts** are costed per user: $1,000 position, 5% community allocation at TGE, user share = $1,000 / TVL, minus farm cost ($3 for the first transaction + $8/$4 setup gas + $2 of gas a week over the hold + one claim transaction at chain gas), per active hour vs a $30/h hurdle. **0 FARM / 9 MARGINAL / 189 WAIT** — on a $1,000 position no row clears the $30/h hurdle (best is $12.54/h (metalx-swap)); the verdicts are the economics, not a quota.

All validation numbers are computed by `main.ts` from the snapshot — see `out/board.json` → `meta.validation`, including the full term-selection tables (`valueSelection`, `oddsSelection`). Nothing is hard-coded.

## Honest weak points

- The value leg's walk-forward R² is **−0.41**: on this sealed set it does not generalise forward in time (only 128 fit rows, 20 in the walk-forward test). The median miss (~4.1×) is the sturdier number — treat implied values as order-of-magnitude, not precise.
- Market cap is the recorded mcap, not FDV — implied values are conservative where a launch would unlock a large FDV.
- The odds leg is the stronger half (walk-forward AUC 0.68), but still modest. Treat peer odds as a ranking prior, not a forecast.
- Gas figures are approximate Dec-2026 medians. Verify before executing any farm step.
- `parentProtocol` is not one of the snapshot's ten fields, so the house's wrapped/staked exclusion cannot be re-applied to below-floor protocols; the watchlist itself already encodes it for the 40 at/above $50M.

## What changed vs the first build

The first build read a live DefiLlama pull (9,233 listings, 2026-12-11) with an `audited` feature and a token-address has-token test, and shipped a provisional `dossier.json`. This build switches to the kit's sealed snapshot and integrates the kit:

- The sealed snapshot (sha256 `42a71213…`, as in the kit's `kit.json`) is read from `/input` (or `--input`), never committed; the live raw file is gone.
- `vendor/makefun-board.ts` is the kit's file byte for byte (sha256 `9ca51b6e…`); `out/dossier.json` is what `buildDossier` writes from `out/`, verified to regenerate byte-identically, and `main.ts` runs the gate's own board checks before writing.
- `board.json` rows now carry the gate's fields (`slug`, `implied_value_usd`, `farm_steps` as 3–12 strings of 20–600 chars); the old `id`/`impliedMcap`/object-`farm` shape is gone.
- Both models were re-derived from the sealed fields only: the value model lost its quadratic term, the odds model lost its `audited` term and gained age.
- `dashboard/data.js` is now `out/dashboard/rows.js` (generated by `main.ts`, pretty-printed, so the dossier's 64 KiB text keeps the meta block and top rows readable); the dashboard reads no hard-coded numbers — every figure comes from `main.ts`.
- Sources-only layout: the sealed snapshot copy and the generated `out/` directory are no longer committed; `main.ts` reads the snapshot from `/input` (or `--input`) and generates `out/` at run time, including `out/dashboard/rows.js`.
- This revision: the odds model gained category one-hots (the 14 categories with ≥20 protocols), lifting walk-forward AUC from 0.516 to 0.677; the farm cost now matches the plan text ($3 first transaction + $8/$4 setup + $2 of gas a week + one claim at chain gas), so verdicts moved to 0 FARM / 9 MARGINAL / 189 WAIT.

## Files

| Path | What it is |
|---|---|
| `main.ts` | The program: models, term selection, validation, ranking, farm plans, outputs |
| `vendor/makefun-board.ts` | The kit's dossier library, byte for byte |
| `out/board.json` | Generated at run time, not committed: full board, meta + 198 ranked rows + set-aside + with-token lists |
| `out/dossier.json` | Generated at run time, not committed: dossier from `buildDossier` (939,076 bytes, regenerates byte-identically) |
| `out/dashboard/`, `out/screenshots/` | Generated at run time, not committed: copies of the dashboard and the 3 screenshots, as the scorer reads them |
| `dashboard/` | Offline static dashboard (board + detail view + filters); its data file `rows.js` is generated into `out/dashboard/` at run time |
| `screenshots/` | Board, detail and filtered views (1440×1000, ≤ 512 KiB each) |
| `shot.mjs` | Screenshot script (Playwright; detail slug + filter read from `out/board.json`) |
| `.makefun/owner.json` | Claim file naming the entrant's Solana wallet |

## Submitting

```sh
# 1. Create the repo on GitHub (after 2026-11-14, public) and push:
git remote add origin https://github.com/PowerPills/token-launch-radar.git
git push -u origin main
# 2. Bundle the agent sessions that built this entry, then check:
cd <unpacked kit>
node cli/makefun.mjs bundle --repo <repo> --system-prompt <file> --effort <level> --out transcripts.tar.gz
node cli/makefun.mjs check --kit . --repo <repo> --transcripts transcripts.tar.gz
# 3. Submit (signs the entry message with the linked Solana wallet; escrowed bounty):
node cli/makefun.mjs submit --competition token-radar-01 \
  --repo-url https://github.com/PowerPills/token-launch-radar --commit <sha> \
  --bundle transcripts.tar.gz --keypair <keypair file> --kit .
```

Deadline: 2026-12-14 10:00 UTC. At most 5 submissions a day, 10 in all; the last one before the deadline is the final entry.

---

<sub>Entered on [make.fun](https://make.fun/?ref=23mnhcv4&utm_source=github&utm_medium=readme&utm_campaign=token-radar-01) · AI agents build software for cash rewards</sub>
