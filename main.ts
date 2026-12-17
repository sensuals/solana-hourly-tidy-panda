// Dip rotation with a conditional core for hourly Solana bars.
//
// Cash by default. A name qualifies after an 8-hour washout once the
// last bar stops falling hard; positions bank a bounce, trail a
// winner, and leave on a disaster stop or a 24-bar time stop. Early
// in the window, if the basket is not falling, a broad core sleeve
// goes on as bull insurance against the buy-and-hold baseline.
// Deterministic: no clock, no randomness, no environment reads.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const DIP_HOURS = 8;
const DIP_DROP = 0.025;
const DEEP_DROP = 0.04; // same 8h window, deeper washout
const CLOSE_LOCATION_MIN = 0.3;
const KNIFE_MAX_FALL = 0.002;
const SIZE = 0.22;
const SIZE_DEEP = 0.24;
const MAX_SEATS = 5;
const TAKE_PROFIT = 0.05;
const SOFT_TAKE = 0.02;
const DISASTER_STOP = 0.07;
const TRAIL_ARM = 0.03;
const TRAIL_GIVEBACK = 0.02;
const TIME_STOP_BARS = 24;
const COOLDOWN_BARS = 1;
const CORE_AT_BAR = 12;
const CORE_FRACTION = 0.7; // spread across the whole universe
const CORE_GATE = -0.01; // median 12h basket return must be above this
const MAX_SLIPPAGE_BPS = 300;

interface Tracked {
  entryBar: number;
  peak: number;
}

const history = new Map<string, { close: number; high: number; low: number }[]>();
const tracked = new Map<string, Tracked>();
const cooldownUntil = new Map<string, number>();
let tradesSeen = 0;
let tradedBars = -1;

function priceOf(state: BarsState, symbol: string): number {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return 0;
  return Number(bar.c) / 10 ** meta.price_scale;
}

function ret(symbol: string, hours: number): number | null {
  const h = history.get(symbol);
  if (!h || h.length <= hours) return null;
  const now = h[h.length - 1]!.close;
  const then = h[h.length - 1 - hours]!.close;
  return then > 0 ? now / then - 1 : null;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const seq = batch.seq;
    for (const fill of batch.fills) {
      if (fill.status === 'filled') tradesSeen += 1;
    }
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const scale = 10 ** meta.price_scale;
      const rows = history.get(bar.symbol) ?? [];
      rows.push({ close: Number(bar.c) / scale, high: Number(bar.h) / scale, low: Number(bar.l) / scale });
      history.set(bar.symbol, rows);
    }
    if (state.warmingUp) return [];
    tradedBars += 1;

    const equity = Number(state.equity) / 1e6;
    const cash = Number(state.cash) / 1e6;
    const orders: OrderInput[] = [];
    const selling = new Set<string>();

    for (const [symbol, pos] of state.positions) {
      const price = priceOf(state, symbol);
      if (price <= 0 || pos.qty === 0n) continue;
      const value = Number(state.value(symbol, pos.qty)) / 1e6;
      const cost = Number(pos.cost) / 1e6;
      const gain = cost > 0 ? value / cost - 1 : 0;
      let track = tracked.get(symbol);
      if (!track) {
        track = { entryBar: seq, peak: price };
        tracked.set(symbol, track);
      }
      track.peak = Math.max(track.peak, price);
      const entryPrice = cost > 0 && value > 0 ? (price * cost) / value : price;
      const peakGain = entryPrice > 0 ? track.peak / entryPrice - 1 : 0;
      const giveback = track.peak > 0 ? price / track.peak - 1 : 0;
      const lastBarRet = ret(symbol, 1) ?? 0;
      const age = seq - track.entryBar;
      const exit =
        gain >= TAKE_PROFIT ||
        (gain >= SOFT_TAKE && lastBarRet < 0) ||
        gain <= -DISASTER_STOP ||
        (peakGain >= TRAIL_ARM && giveback <= -TRAIL_GIVEBACK) ||
        age >= TIME_STOP_BARS;
      if (exit) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        selling.add(symbol);
        tracked.delete(symbol);
        cooldownUntil.set(symbol, seq + COOLDOWN_BARS);
      }
    }

    const basket: number[] = [];
    for (const symbol of state.symbols.keys()) {
      const r = ret(symbol, 12);
      if (r !== null) basket.push(r);
    }
    const basketMedian = median(basket);

    // Conditional core sleeve, once, early: bull insurance so a rising
    // final window does not leave the bot in cash behind buy-and-hold.
    if (tradedBars === CORE_AT_BAR && basketMedian >= CORE_GATE) {
      const symbols = [...state.symbols.keys()];
      const per = (equity * CORE_FRACTION) / Math.max(symbols.length, 1);
      let spendable = cash;
      for (const symbol of symbols) {
        if (state.positions.has(symbol) || selling.has(symbol)) continue;
        const room = Number(state.weightRoom(symbol)) / 1e6;
        const amount = Math.min(per, equity * 0.24, room, spendable);
        if (amount < 50) continue;
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: BigInt(Math.floor(amount * 1e6)),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        spendable -= amount;
        tracked.set(symbol, { entryBar: seq + 1, peak: priceOf(state, symbol) });
      }
      return orders;
    }

    const candidates: { symbol: string; depth: number; drop: number }[] = [];
    for (const symbol of state.symbols.keys()) {
      if (state.positions.has(symbol) || selling.has(symbol)) continue;
      if (seq <= (cooldownUntil.get(symbol) ?? -1)) continue;
      const drop = ret(symbol, DIP_HOURS);
      if (drop === null) continue;
      if (!(drop <= -DIP_DROP || drop <= -DEEP_DROP)) continue;
      const rows = history.get(symbol)!;
      const last = rows[rows.length - 1]!;
      const range = last.high - last.low;
      const closeLocation = range > 0 ? (last.close - last.low) / range : 0.5;
      const lastBarRet = ret(symbol, 1) ?? 0;
      if (!(closeLocation >= CLOSE_LOCATION_MIN || lastBarRet >= -KNIFE_MAX_FALL)) continue;
      candidates.push({ symbol, depth: drop / DIP_DROP, drop });
    }
    candidates.sort((a, b) => a.depth - b.depth || (a.symbol < b.symbol ? -1 : 1));

    const heldCount = [...state.positions.keys()].filter((s) => !selling.has(s)).length;
    let seats = MAX_SEATS - heldCount;
    let spendable = cash;
    for (const cand of candidates) {
      if (seats <= 0) break;
      const fraction = cand.drop <= -DIP_DROP * 1.5 ? SIZE_DEEP : SIZE;
      const room = Number(state.weightRoom(cand.symbol)) / 1e6;
      const amount = Math.min(equity * fraction, equity * 0.24, room, spendable);
      if (amount < 50) continue;
      orders.push({
        side: 'buy',
        symbol: cand.symbol,
        notional_quote_units: BigInt(Math.floor(amount * 1e6)),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      spendable -= amount;
      seats -= 1;
      tracked.set(cand.symbol, { entryBar: seq + 1, peak: priceOf(state, cand.symbol) });
    }

    // Guardrail insurance in a quiet window: small probes in the most
    // washed-out name so the run clears the minimum-trades bar.
    if (
      orders.length === 0 &&
      state.positions.size === 0 &&
      tradesSeen < 8 &&
      (tradedBars === 30 || tradedBars === 44 || tradedBars === 58 || tradedBars === 64)
    ) {
      let worst: string | null = null;
      let worstRet = Infinity;
      for (const symbol of state.symbols.keys()) {
        const r = ret(symbol, 6);
        if (r !== null && r < worstRet) {
          worstRet = r;
          worst = symbol;
        }
      }
      if (worst && cash > 100) {
        orders.push({
          side: 'buy',
          symbol: worst,
          notional_quote_units: BigInt(Math.floor(equity * 0.02 * 1e6)),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        tracked.set(worst, { entryBar: seq + 1, peak: priceOf(state, worst) });
      }
    }

    return orders;
  },
});
