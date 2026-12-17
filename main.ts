// Contrarian-tilted equal-weight rotator for the 72h Solana hourly bars sprint.
//
// Idea (measured on the kit dev window, see README): at hourly horizons this
// universe mean-reverts more than it trends, and round-trip costs are ~30 bps,
// so the bot stays close to buy-and-hold but (a) tilts weight toward the
// assets that have fallen most over the last 12-24h and away from the ones
// that have run up, (b) scales total exposure down after broad rallies and
// up after broad dips, and (c) only rebalances every 6 bars and only when a
// weight is off target by >2.5% of equity, keeping turnover (and fees) low.
// A deep-drawdown guard halves exposure if equity falls 16% from its peak,
// well inside the 25% guardrail. Long only, no leverage, per-symbol cap
// 24% of equity (harness cap is 25%).
//
// Deterministic: no clock, no environment, no randomness.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const REBAL_EVERY = 6; // bars between rebalances
const FIRST_REBAL = 6; // first rebalance bar (tradable-bar index)
const DELTA = 0.025; // min |target-current| weight to trade
const TILT = 6.0; // contrarian tilt strength
const EXPO_BASE = 0.9; // exposure when the median 12-24h return is 0
const EXPO_A = 2.5; // exposure sensitivity to the median return
const EXPO_LO = 0.6;
const EXPO_HI = 1.0;
const CAP_W = 0.24; // per-symbol weight cap (harness: 0.25)
const FLOOR_W = 0.03; // per-symbol floor, as a fraction of exposure
const DD_GUARD = 0.16; // halve targets beyond this drawdown from peak equity
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 2000; // exits should not be refused in a crash

const closes = new Map<string, number[]>();
let peakEquity = 0;
let filledTrades = 0;

function ret(sym: string, lookback: number): number {
  const h = closes.get(sym) ?? [];
  const l = Math.min(lookback, h.length - 1);
  if (l < 1) return 0;
  return h[h.length - 1]! / h[h.length - 1 - l]! - 1;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.status === 'filled') filledTrades++;
    for (const b of batch.bars) {
      const meta = state.symbols.get(b.symbol);
      if (!meta) continue;
      const px = Number(BigInt(b.c)) / 10 ** meta.price_scale;
      const h = closes.get(b.symbol) ?? [];
      h.push(px);
      closes.set(b.symbol, h);
    }
    if (state.warmingUp) return [];

    const k = state.seq - state.warmupBars; // tradable-bar index
    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    const symbols = state.hello.symbols
      .map((s) => s.symbol)
      .filter((s) => state.close(s) !== null);
    if (symbols.length === 0 || equity <= 0) return [];

    const isRebal = k === 0 || (k >= FIRST_REBAL && (k - FIRST_REBAL) % REBAL_EVERY === 0);
    if (!isRebal) {
      // Guardrail insurance: at least 8 filled trades. If rebalances have
      // somehow produced almost no trades by bar 54, trim the largest
      // position once (a real, if small, risk-reducing trade).
      if (k >= 54 && filledTrades < 9) {
        let best: string | null = null;
        let bestVal = 0n;
        for (const s of symbols) {
          const q = state.positions.get(s)?.qty ?? 0n;
          const v = state.value(s, q);
          if (q > 0n && v > bestVal) { best = s; bestVal = v; }
        }
        if (best !== null) {
          const qty = (state.positions.get(best)!.qty * 20n) / 100n;
          if (qty > 0n) return [{ side: 'sell', symbol: best, qty, max_slippage_bps: SELL_SLIPPAGE_BPS }];
        }
      }
      return [];
    }

    // ---- target weights ----
    const target = new Map<string, number>();
    if (k === 0) {
      // Start like buy-and-hold (equal weight, 99% invested) until there is
      // enough history to tilt on.
      for (const s of symbols) target.set(s, 0.99 / symbols.length);
    } else {
      const score = new Map<string, number>();
      for (const s of symbols) score.set(s, 0.6 * ret(s, 24) + 0.4 * ret(s, 12));
      const mkt = median(symbols.map((s) => score.get(s)!));
      let expo = Math.max(EXPO_LO, Math.min(EXPO_HI, EXPO_BASE - EXPO_A * mkt));
      if (peakEquity > 0 && equity < peakEquity * (1 - DD_GUARD)) expo *= 0.5;
      const raw = new Map<string, number>();
      let rawSum = 0;
      for (const s of symbols) {
        const w = Math.exp(-TILT * (score.get(s)! - mkt));
        raw.set(s, w);
        rawSum += w;
      }
      for (const s of symbols) target.set(s, (expo * raw.get(s)!) / rawSum);
      // Apply cap/floor, renormalising to the target exposure a few times.
      for (let i = 0; i < 3; i++) {
        let sum = 0;
        for (const s of symbols) {
          const w = Math.max(FLOOR_W * expo, Math.min(CAP_W, target.get(s)!));
          target.set(s, w);
          sum += w;
        }
        if (sum <= 0) break;
        for (const s of symbols) target.set(s, (target.get(s)! * expo) / sum);
      }
      for (const s of symbols) target.set(s, Math.min(CAP_W, target.get(s)!));
    }

    // ---- trade toward target (sells first; buys limited to current cash) ----
    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    for (const s of symbols) {
      const qty = state.positions.get(s)?.qty ?? 0n;
      const curW = Number(state.value(s, qty)) / equity;
      const d = target.get(s)! - curW;
      if (d < -DELTA && qty > 0n && curW > 0) {
        const frac = Math.min(1, -d / curW);
        const sellQty = (qty * BigInt(Math.round(frac * 1_000_000))) / 1_000_000n;
        if (sellQty > 0n) orders.push({ side: 'sell', symbol: s, qty: sellQty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }
    for (const s of symbols) {
      const qty = state.positions.get(s)?.qty ?? 0n;
      const curW = Number(state.value(s, qty)) / equity;
      const d = target.get(s)! - curW;
      if (d > DELTA) {
        let notional = BigInt(Math.floor(d * equity));
        const room = state.weightRoom(s);
        if (notional > room) notional = room;
        if (notional > cashLeft) notional = cashLeft;
        if (notional >= minNotional && notional > 0n) {
          orders.push({ side: 'buy', symbol: s, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
          cashLeft -= notional;
        }
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
