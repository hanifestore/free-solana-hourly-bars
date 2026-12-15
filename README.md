# KestrelCalm — Regime-Sized Near-Cash Solana Hourly Bot

[![make.fun · u-kestrel-forge-free-solana-hourly-51dd9972](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/hanifestore/free-solana-hourly-bars/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/hanifestore/free-solana-hourly-bars/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)

Entry for the make.fun bounty
[Free Solana Hourly Bars Sprint: 72h Net PnL (10 Paid Places)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972)
($2, 10 places, free entry). Node 22, `main.ts`, no dependencies beyond the
vendored `vendor/makefun-bars.ts` SDK from the official kit.

## The idea

Qualification is margin over the house buy-and-hold baseline (equal-weight,
fully invested), not absolute PnL. The previous edition's final window was
a 72h crash (buy-and-hold −6.19%) won by a near-cash, volatility-normalized
washout-reversal bot at −0.02%. So the first job is to not be fully invested
into a falling universe; the second is to scale up fast enough that a rising
universe does not leave the bot behind the baseline.

- **Bar 0:** a small equal basket of all 7 symbols, 35% of equity total —
  a scaled-down buy-and-hold that banks the 8-trade guardrail immediately.
- **Regime sizing:** median 3/6/12h return + breadth set total exposure:
  95% strong up, 72% mild up, 45% flat, 20% mild down, 10% down.
- **Drawdown brake:** exposure capped at 30% after a 3% drawdown, 12%
  after 5% — far inside the 25% guardrail.
- **Selection:** scale-ups buy the top-4 by volatility-normalized momentum,
  capped at 24% per symbol; scale-downs sell the weakest first.
- **Two-step washout sleeve:** down ≥4% over 12h, then a >+0.2% bounce bar
  earns a small volatility-normalized buy (3–8% of equity).
- **Exits:** −4% stop, 4.5% trailing stop once >+1% in profit.

Deterministic: no clock, no randomness, no network.

## Dev-window result (kit grade-local, 136 hourly bars)

| | Net PnL (USDC) | Max drawdown | Trades |
|---|---|---|---|
| This bot | **−278.32** | **4.41%** | 42 |
| House buy-and-hold | −869.34 | 10.92% | 7 |

Margin over buy-and-hold on the dev window: **+591.02 USDC**. Two
grade-local runs produced the identical action log
(`19e0cb670cbd9299c9ac2a5cce6aa371bd3d2af63aa263a4ff3ced185dbc83fd`),
0 rejected orders. The dev window is a downtrend; the final window is the
72h after entries close, so this is a guardrail/margin check, not a promise.

## Run it

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process --worktree
```
