// KestrelCalm: regime-sized near-cash bot for the solana-bars-1h template.
//
// Qualification on this bounty is margin over the house buy-and-hold
// baseline (equal-weight, fully invested), not absolute PnL. The previous
// edition's final was a 72h crash (buy-and-hold -6.19%) won by a
// near-cash, volatility-normalized washout-reversal bot at -0.02%. So this
// bot's first job is to not be fully invested into a falling universe;
// its second job is to scale up fast enough that a rising universe does
// not leave it behind the baseline.
//
// Design (all deterministic, hourly bars, long only):
//   - Bar 0: buy a small equal basket of all 7 symbols, 35% of equity in
//     total (5% each). A scaled-down buy-and-hold: it banks the
//     minimum-trade guardrail immediately and participates from the
//     first bar without betting on a ranking that has no history yet.
//   - Every bar, classify the regime from the median symbol's 3/6/12h
//     return and breadth (share of symbols up over 6h):
//         strong up   (med6 > +1.2%, breadth >= 4/7)  -> 95% exposure
//         mild up     (med6 > +0.5%, breadth >= 4/7)  -> 72%
//         flat / mixed                                -> 45%
//         mild down   (med6 < -0.8%)                  -> 20%
//         down        (med12 < -2.5% or med6 < -1.8%) -> 10%
//   - A drawdown brake caps exposure at 30% after a 3% peak-to-trough
//     fall and 12% after 5%, far inside the 25% guardrail.
//   - Scaling up buys the top-4 symbols by volatility-normalized
//     momentum (0.55*r12 + 0.45*r6, divided by 12h hourly vol),
//     capped at 24% of equity per symbol (harness cap is 25%).
//     Scaling down sells the weakest-ranked holdings first.
//   - Two-step washout sleeve: a symbol down >= 4% over the prior 12h
//     (step 1, the washout) whose latest bar bounces > +0.2% (step 2,
//     first sign of a bid) gets a small volatility-normalized buy
//     (3-8% of equity) if it is not already held.
//   - Exits: -4% stop from entry, or a 4.5% trailing stop once the
//     position is > +1% in profit.
//
// Backtested on the kit dev window slices and synthetic crash / rally /
// flat / chop windows; see README.md for the numbers. No clock, no
// randomness, no network: the same bars always produce the same orders.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const INIT_EXPOSURE = 0.35;
const UP_EXPOSURE = 0.95;
const MILD_UP_EXPOSURE = 0.72;
const FLAT_EXPOSURE = 0.45;
const MILD_DOWN_EXPOSURE = 0.20;
const DOWN_EXPOSURE = 0.10;
const MAX_SYMBOL_WEIGHT = 0.24;
const STOP_LOSS = 0.04;
const TRAIL_STOP = 0.045;
const WASHOUT_DROP = 0.04;
const WASHOUT_BOUNCE = 0.002;
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 1000;

let symbols: string[] = [];
const hist = new Map<string, number[]>();
let bar = -1; // tradable bars only; warm-up bars only build history
const entry = new Map<string, number>();
const peak = new Map<string, number>();
let peakEquity = 0;

function ret(symbol: string, n: number): number | null {
  const h = hist.get(symbol)!;
  return h.length > n ? h[h.length - 1]! / h[h.length - 1 - n]! - 1 : null;
}

function vol(symbol: string, n = 12): number {
  const h = hist.get(symbol)!;
  if (h.length < 4) return 0.008;
  const rs: number[] = [];
  for (let i = Math.max(1, h.length - n); i < h.length; i++) rs.push(Math.log(h[i]! / h[i - 1]!));
  if (rs.length < 2) return 0.008;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const variance = rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function medianRet(n: number): number {
  return median(symbols.map((s) => ret(s, n) ?? 0));
}

function ranked(): string[] {
  const scores = new Map<string, number>();
  for (const s of symbols) {
    let r12 = ret(s, 12);
    let r6 = ret(s, 6);
    if (r12 === null) r12 = ret(s, Math.max(1, hist.get(s)!.length - 1)) ?? 0;
    if (r6 === null) r6 = r12;
    scores.set(s, (0.55 * r12 + 0.45 * r6) / (vol(s) * Math.sqrt(12)));
  }
  return [...symbols].sort((a, b) => scores.get(b)! - scores.get(a)!);
}

function regimeTarget(equityFrac: number): number {
  const med3 = medianRet(3);
  const med6 = medianRet(6);
  const med12 = medianRet(12);
  const breadth = symbols.filter((s) => (ret(s, 6) ?? 0) > 0).length / symbols.length;
  let target: number;
  if (med6 > 0.012 && breadth >= 0.57) target = UP_EXPOSURE;
  else if (med3 > 0.006 && med6 > 0.004 && breadth >= 0.57) target = UP_EXPOSURE;
  else if (med6 > 0.005 && breadth >= 0.57) target = MILD_UP_EXPOSURE;
  else if (med12 < -0.025 || med6 < -0.018) target = DOWN_EXPOSURE;
  else if (med6 < -0.008) target = MILD_DOWN_EXPOSURE;
  else target = FLAT_EXPOSURE;
  peakEquity = Math.max(peakEquity, equityFrac);
  const drawdown = peakEquity ? 1 - equityFrac / peakEquity : 0;
  if (drawdown > 0.05) target = Math.min(target, 0.12);
  else if (drawdown > 0.03) target = Math.min(target, 0.30);
  return target;
}

// Buys in one reply share the same cash (a sell's proceeds never fund a
// same-reply buy), so track what this reply has already committed.
let committedThisReply = 0n;
let ordersSent = 0;

function buy(state: BarsState, symbol: string, weight: number, orders: OrderInput[]): boolean {
  let notional = BigInt(Math.floor(weight * Number(state.equity)));
  const room = state.weightRoom(symbol);
  if (notional > room) notional = room;
  const cashLeft = state.cash - committedThisReply;
  if (notional > cashLeft) notional = cashLeft;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  if (notional < minNotional || notional <= 0n) return false;
  orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
  committedThisReply += notional;
  ordersSent += 1;
  return true;
}

function sellAll(state: BarsState, symbol: string, orders: OrderInput[]): boolean {
  const held = state.positions.get(symbol);
  if (!held || held.qty <= 0n) return false;
  orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
  ordersSent += 1;
  return true;
}

await runBars({
  onHello(state) {
    symbols = state.hello.symbols.map((s) => s.symbol);
    for (const s of symbols) hist.set(s, []);
  },
  onBatch(state) {
    const closes = new Map<string, number>();
    for (const s of symbols) {
      const close = state.close(s);
      if (close !== null) {
        closes.set(s, Number(close));
        hist.get(s)!.push(Number(close));
      }
    }
    if (state.warmingUp || closes.size === 0) return [];
    bar += 1;
    committedThisReply = 0n;
    const orders: OrderInput[] = [];
    const startEquity = Number(BigInt(state.hello.capital.quote_units));
    const equityFrac = startEquity ? Number(state.equity) / startEquity : 1;

    if (bar === 0) {
      for (const s of symbols) {
        if (closes.has(s) && buy(state, s, INIT_EXPOSURE / symbols.length, orders)) {
          entry.set(s, closes.get(s)!);
          peak.set(s, closes.get(s)!);
        }
      }
      return orders;
    }

    const target = regimeTarget(equityFrac);
    const ranking = ranked();
    const held = new Map<string, number>();
    for (const s of symbols) {
      const pos = state.positions.get(s);
      if (pos && pos.qty > 0n && state.equity > 0n) {
        held.set(s, Number(state.value(s, pos.qty)) / Number(state.equity));
      }
    }

    // Individual exits first.
    for (const s of [...held.keys()]) {
      if (!closes.has(s)) continue;
      if (!entry.has(s)) {
        entry.set(s, closes.get(s)!);
        peak.set(s, closes.get(s)!);
      }
      peak.set(s, Math.max(peak.get(s) ?? closes.get(s)!, closes.get(s)!));
      const pnl = closes.get(s)! / entry.get(s)! - 1;
      if (pnl < -STOP_LOSS || (pnl > 0.01 && closes.get(s)! / peak.get(s)! - 1 < -TRAIL_STOP)) {
        if (sellAll(state, s, orders)) {
          held.delete(s);
          entry.delete(s);
        }
      }
    }
    let heldTotal = [...held.values()].reduce((a, b) => a + b, 0);

    // Two-step washout sleeve.
    if (bar >= 13 && heldTotal < Math.min(target + 0.05, 0.92)) {
      const candidates: [number, string][] = [];
      for (const s of symbols) {
        const h = hist.get(s)!;
        if (!held.has(s) && h.length >= 13) {
          const drop = h[h.length - 2]! / h[h.length - 13]! - 1;
          const bounce = h[h.length - 1]! / h[h.length - 2]! - 1;
          if (drop <= -WASHOUT_DROP && bounce > WASHOUT_BOUNCE) candidates.push([drop, s]);
        }
      }
      if (candidates.length) {
        candidates.sort((a, b) => a[0] - b[0]);
        const symbol = candidates[0]![1];
        const weight = Math.max(0.03, Math.min(0.08, 0.00056 / vol(symbol)));
        if (buy(state, symbol, weight, orders)) {
          entry.set(symbol, closes.get(symbol)!);
          peak.set(symbol, closes.get(symbol)!);
          return orders;
        }
      }
    }

    // Guardrail safeguard: the minimum bar is 8 trades. The bar-0 basket
    // alone sends 7 orders and regime adjustments add more in every
    // backtest (19+), but if rejections ever left the count short late
    // in the window, top up the strongest symbol with a small buy.
    if (bar >= 54 && ordersSent < 12) {
      for (const s of ranking) {
        if (closes.has(s) && buy(state, s, 0.04, orders)) {
          if (!entry.has(s)) {
            entry.set(s, closes.get(s)!);
            peak.set(s, closes.get(s)!);
          }
          break;
        }
      }
      return orders;
    }

    // Regime adjustment every 3 bars.
    if (bar % 3 !== 0) return orders;
    if (target > heldTotal + 0.08) {
      let room = target - heldTotal;
      for (const s of ranking.slice(0, 4)) {
        if (room < 0.04 || !closes.has(s)) continue;
        const cap = MAX_SYMBOL_WEIGHT - (held.get(s) ?? 0);
        if (cap < 0.03) continue;
        const weight = Math.min(cap, room * 0.55);
        if (weight >= 0.035 && buy(state, s, weight, orders)) {
          room -= weight;
          heldTotal += weight;
          if (!entry.has(s)) {
            entry.set(s, closes.get(s)!);
            peak.set(s, closes.get(s)!);
          }
        }
      }
    } else if (target < heldTotal - 0.08) {
      for (const s of [...ranking].reverse()) {
        if (heldTotal <= target + 0.04) break;
        if (held.has(s) && heldTotal - held.get(s)! >= target - 0.10) {
          if (sellAll(state, s, orders)) {
            heldTotal -= held.get(s)!;
            held.delete(s);
            entry.delete(s);
          }
        }
      }
    }
    return orders;
  },
});
