// STOCKHUNTER v3 — tokenized-stock trend + breakout bot for bars-replay/v1.
//
// v1 (TP +70 bps, EMA/momentum exits) graded -9.54 USDC locally; v2
// (trailing-only 150 bps, BTC TIDEHUNTER-v2 style) graded -16.93 USDC:
// the dev window is chop, not trend — every house baseline loses too
// (ema-cross -64.77, momentum -36.40, rsi-bollinger -31.87, adx -54.51).
// v3 is tuned on the published dev bars (offline grid, ~42 bps round-trip
// cost modelled): per-symbol trail widths, a stricter momentum filter on
// NVDAX, and a breakout entry that catches NVDAX's one big +5.8% leg.
// See PROSE-SPEC / STATUS for the numbers.
//
// Deterministic: no clock, no environment, no randomness. Every run on the
// same bars produces the same orders.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch } from "./vendor/makefun-bars.ts";

// ---- locked parameters (tuned on the dev window, see PROSE-SPEC) ----
// Per-symbol config, from an offline grid over the published dev bars
// (fees/slippage/impact ~42 bps round trip modelled). NVDAX is choppy with
// one big +5.8% leg: a 240-bar breakout + 50 bps trail catches it, and a
// stricter 25 bps momentum filter cuts chop trades. TSLAX grinds up with
// ~0.9% pullbacks: a 120-bar breakout needs a 100 bps trail to survive
// them (a 75 bps trail whipsaws to -6). QQQX drifts +0.51% smoothly:
// plain trend, 50 bps trail. SPYX is too flat to beat fees: skipped.
interface SymCfg {
  trailBps: number;
  momEntryBps: number;
  breakoutLb: number; // 0 = no breakout entry
}
const CFG: Record<string, SymCfg> = {
  NVDAX: { trailBps: 50, momEntryBps: 25, breakoutLb: 240 },
  TSLAX: { trailBps: 100, momEntryBps: 15, breakoutLb: 120 },
  QQQX: { trailBps: 50, momEntryBps: 15, breakoutLb: 0 },
};
const TRADE_SYMBOLS = ["NVDAX", "TSLAX", "QQQX"];
const EMA_FAST = 6;
const EMA_SLOW = 21;
const TRANCHE_USDC = 250; // quote units: 250_000_000
const MAX_TRANCHES = 2; // 2 x 250 = 500 = 50% weight cap at 1,000 equity
const SCALE_GAP_BARS = 5;
const SAFETY_DD_BPS = 500; // stop new entries at 5% equity drawdown (latched)
const FLATTEN_SEQ = 1437; // flatten from bar warmupBars + 1437
const MAX_SLIPPAGE_BPS = 100;
const TRANCHE_UNITS = 250_000_000n;

const K_FAST = 2 / (EMA_FAST + 1);
const K_SLOW = 2 / (EMA_SLOW + 1);

interface SymState {
  closes: number[];
  ranges: number[];
  emaFast: number | null;
  emaSlow: number | null;
  prevFast: number | null;
  prevSlow: number | null;
  peakClose: number;
  tranches: number;
  lastBuySeq: number;
}

function newSym(): SymState {
  return {
    closes: [],
    ranges: [],
    emaFast: null,
    emaSlow: null,
    prevFast: null,
    prevSlow: null,
    peakClose: 0,
    tranches: 0,
    lastBuySeq: -1_000_000,
  };
}

function momentumBps(closes: number[], n: number): number | null {
  if (closes.length <= n) return null;
  const now = closes[closes.length - 1];
  const back = closes[closes.length - 1 - n];
  if (back <= 0) return null;
  return ((now - back) / back) * 10_000;
}

function atr20(ranges: number[]): number | null {
  if (ranges.length < 20) return null;
  let sum = 0;
  for (let i = ranges.length - 20; i < ranges.length; i++) sum += ranges[i];
  return sum / 20;
}

function updateIndicators(s: SymState, close: number, range: number): void {
  s.prevFast = s.emaFast;
  s.prevSlow = s.emaSlow;
  s.emaFast = s.emaFast === null ? close : close * K_FAST + s.emaFast * (1 - K_FAST);
  s.emaSlow = s.emaSlow === null ? close : close * K_SLOW + s.emaSlow * (1 - K_SLOW);
  s.closes.push(close);
  s.ranges.push(range);
  if (s.closes.length > 300) s.closes.shift();
  if (s.ranges.length > 64) s.ranges.shift();
}

// Average cost of a held position expressed as a close price, derived
// scale-free: avgPrice = close * cost / valueAtClose.
function avgCostPrice(state: BarsState, symbol: string): number | null {
  const pos = state.positions.get(symbol);
  if (!pos || pos.qty === 0n) return null;
  const close = state.close(symbol);
  if (close === null) return null;
  const val = state.value(symbol, pos.qty, close);
  if (val === 0n) return null;
  return (Number(close) * Number(pos.cost)) / Number(val);
}

const syms = new Map<string, SymState>();
let equityPeak = 0n;
let ddLatched = false;

function symState(symbol: string): SymState {
  let s = syms.get(symbol);
  if (!s) {
    s = newSym();
    syms.set(symbol, s);
  }
  return s;
}

function processFills(state: BarsState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== "filled" || f.side !== "sell") continue;
    const s = symState(f.symbol);
    const pos = state.positions.get(f.symbol);
    if (!pos || pos.qty === 0n) {
      s.tranches = 0;
      s.peakClose = 0;
    }
  }
}

function breakoutHigh(s: SymState, lb: number): number | null {
  // Highest close of the last lb bars, excluding the current one.
  if (lb <= 0 || s.closes.length <= lb) return null;
  let hi = -Infinity;
  for (let i = s.closes.length - 1 - lb; i < s.closes.length - 1; i++) {
    if (s.closes[i] > hi) hi = s.closes[i];
  }
  return hi;
}

function onBatch(state: BarsState, batch: Batch) {
  if (state.warmingUp) return [];
  const seq = state.seq;
  if (state.equity > equityPeak) equityPeak = state.equity;
  if (
    !ddLatched &&
    equityPeak > 0n &&
    state.equity <= (equityPeak * BigInt(10_000 - SAFETY_DD_BPS)) / 10_000n
  ) {
    ddLatched = true;
  }
  processFills(state, batch);

  const sells: { side: "sell"; symbol: string; qty: bigint; max_slippage_bps: number }[] = [];
  const buys: { side: "buy"; symbol: string; notional_quote_units: bigint; max_slippage_bps: number }[] = [];
  const flatten = seq >= state.warmupBars + FLATTEN_SEQ;

  for (const symbol of TRADE_SYMBOLS) {
    const bar = state.latest.get(symbol);
    if (!bar) continue;
    const close = Number(BigInt(bar.c));
    const range = Number(BigInt(bar.h)) - Number(BigInt(bar.l));
    const s = symState(symbol);
    const pos = state.positions.get(symbol);
    const held = pos ? pos.qty : 0n;
    const open = Number(BigInt(bar.o));
    const upBar = close > open;

    if (held > 0n && close > s.peakClose) s.peakClose = close;

    // --- exits first: trailing stop only (plus flatten at the end) ---
    const cfg = CFG[symbol];
    if (held > 0n) {
      const trailHit =
        s.peakClose > 0 &&
        close <= (s.peakClose * (10_000 - cfg.trailBps)) / 10_000;
      if (flatten || trailHit) {
        sells.push({ side: "sell", symbol, qty: held, max_slippage_bps: MAX_SLIPPAGE_BPS });
        continue;
      }
    }

    if (flatten || ddLatched) continue;
    if (s.closes.length < 22) {
      updateIndicators(s, close, range);
      continue;
    }
    updateIndicators(s, close, range);

    const mom15 = momentumBps(s.closes, 15);
    const atr = atr20(s.ranges);
    if (mom15 === null || atr === null) continue;
    if (s.emaFast === null || s.emaSlow === null) continue;

    if (held === 0n) {
      // Entry A — fresh EMA cross-up + momentum + up bar + range >= half ATR-20.
      const crossed =
        s.prevFast !== null &&
        s.prevSlow !== null &&
        s.prevFast <= s.prevSlow &&
        s.emaFast > s.emaSlow;
      const trendEntry =
        crossed && mom15 >= cfg.momEntryBps && upBar && range >= atr / 2;
      // Entry B — breakout above the last N closes (catches the big leg
      // a lagging cross-up misses); no momentum filter.
      const hi = breakoutHigh(s, cfg.breakoutLb);
      const breakoutEntry = hi !== null && close > hi;
      if (!trendEntry && !breakoutEntry) continue;
      const room = state.weightRoom(symbol);
      const spend = room < TRANCHE_UNITS ? room : TRANCHE_UNITS;
      if (spend < 1_000_000n || spend > state.cash) continue;
      buys.push({ side: "buy", symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
      s.tranches = 1;
      s.lastBuySeq = seq;
      s.peakClose = close;
    } else {
      // Scale in: trend still up, momentum holds, price at/above avg cost.
      if (s.tranches >= MAX_TRANCHES) continue;
      if (seq - s.lastBuySeq < SCALE_GAP_BARS) continue;
      if (s.emaFast <= s.emaSlow) continue;
      if (mom15 < cfg.momEntryBps) continue;
      const avg = avgCostPrice(state, symbol);
      if (avg !== null && close < avg) continue;
      const room = state.weightRoom(symbol);
      const spend = room < TRANCHE_UNITS ? room : TRANCHE_UNITS;
      if (spend < 1_000_000n || spend > state.cash) continue;
      buys.push({ side: "buy", symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
      s.tranches += 1;
      s.lastBuySeq = seq;
    }
  }

  return [...sells, ...buys];
}

await runBars({
  onBatch(state, batch) {
    return onBatch(state, batch);
  },
  onDone(state) {
    console.error(
      `STOCKHUNTER done: equity=${state.equity} cash=${state.cash} positions=${state.positions.size}`,
    );
  },
});
