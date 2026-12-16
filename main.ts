// Dual-horizon cross-sectional momentum for hourly Solana bars.
//
// The scored window is 72 forward hourly bars; the dev window shows a
// falling tape where buy-and-hold loses heavily, so the edge here is
// selectivity: hold only names in a genuine uptrend, otherwise cash.
//
// Every 24 bars the universe is ranked by a blend of 24-bar and 6-bar
// log returns, penalised by realised volatility. A name qualifies only
// if its 24-bar return is positive and its price sits above its 24-bar
// mean. At most three names are held, sized inverse to volatility
// inside the weight cap. A position down 12% from cost is cut at once,
// even between rebalances. Sells leave on the rebalance bar; buys go
// out next bar, once the proceeds are cash.
//
// Deterministic: no clock, no randomness; ties keep universe order.
import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const TOP = 3;
const REBAL = 24;
const STOP = 0.12;
const history = new Map<string, (number | null)[]>();
let nextRebal = 24;
let entering: { symbol: string; weight: number }[] | null = null;

interface Ranked {
  symbol: string;
  score: number;
  vol: number;
}

function rank(state: BarsState, seq: number): Ranked[] {
  const out: Ranked[] = [];
  for (const { symbol } of state.hello.symbols) {
    const h = history.get(symbol)!;
    const now = h[seq];
    const d6 = h[seq - 6];
    const d24 = h[seq - 24];
    if (now == null || d6 == null || d24 == null) continue;
    if (now <= 0 || d6 <= 0 || d24 <= 0) continue;
    const r24 = Math.log(now / d24);
    const r6 = Math.log(now / d6);
    if (r24 <= 0) continue; // long only: positive trend or cash
    let mean = 0;
    let cnt = 0;
    for (let i = seq - 23; i <= seq; i++) {
      if (h[i] != null) {
        mean += h[i]!;
        cnt++;
      }
    }
    if (cnt === 0 || now < mean / cnt) continue;
    let varSum = 0;
    let vn = 0;
    for (let i = seq - 23; i <= seq; i++) {
      if (h[i] != null && h[i - 1] != null && h[i - 1]! > 0) {
        const r = Math.log(h[i]! / h[i - 1]!);
        varSum += r * r;
        vn++;
      }
    }
    const vol = vn > 0 ? Math.sqrt(varSum / vn) : 0.02;
    // 6-bar return scaled to a 24-bar horizon, vol-penalised.
    const score = (0.65 * r24 + 0.7 * r6) / (0.01 + vol * Math.sqrt(24));
    out.push({ symbol, score, vol: Math.max(vol, 0.002) });
  }
  out.sort((a, b) => b.score - a.score);
  const slots = Math.min(TOP, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar);
  return out.slice(0, slots);
}

function buys(state: BarsState, want: { symbol: string; weight: number }[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const room = Math.min(TOP, caps.max_open_positions) - state.positions.size;
  const coming = want
    .filter((w) => !state.positions.has(w.symbol) && state.close(w.symbol) !== null)
    .slice(0, Math.max(room, 0));
  if (coming.length === 0) return [];
  const wSum = coming.reduce((s, w) => s + w.weight, 0);
  const orders: BuyInput[] = [];
  let cashLeft = state.cash;
  for (const w of coming) {
    const share = BigInt(Math.floor((w.weight / wSum) * 1e6));
    let slice = (state.cash * share) / 1_000_000n;
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    const roomW = state.weightRoom(w.symbol);
    if (slice > byWeight) slice = byWeight;
    if (slice > roomW) slice = roomW;
    if (slice > cashLeft) slice = cashLeft;
    if (slice <= 0n || slice < BigInt(fees.min_notional_quote_units)) continue;
    orders.push({ side: 'buy', symbol: w.symbol, notional_quote_units: slice, max_slippage_bps: 10_000 });
    cashLeft -= slice;
  }
  return orders;
}

await runBars({
  onHello(state) {
    nextRebal = Math.max(24, state.warmupBars);
    if ((nextRebal - 24) % REBAL !== 0) nextRebal += REBAL - ((nextRebal - 24) % REBAL);
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const h = history.get(symbol) ?? [];
      const c = state.close(symbol);
      h.push(c === null ? null : Number(c));
      history.set(symbol, h);
    }
    if (state.warmingUp) return [];
    if (entering !== null) {
      const orders = buys(state, entering);
      entering = null;
      return orders;
    }
    // Hard stop between rebalances.
    const stops: OrderInput[] = [];
    for (const [symbol, p] of state.positions) {
      const v = state.value(symbol, p.qty);
      if (p.cost > 0n && v * 100n < p.cost * BigInt(Math.round((1 - STOP) * 100))) {
        stops.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: 10_000 });
      }
    }
    if (batch.seq < nextRebal) return stops;
    nextRebal = batch.seq + REBAL;
    const want = rank(state, batch.seq).map((r) => ({ symbol: r.symbol, weight: 1 / r.vol }));
    const wantSet = new Set(want.map((w) => w.symbol));
    const sells: OrderInput[] = [...state.positions]
      .filter(([symbol]) => !wantSet.has(symbol))
      .map(([symbol, p]) => ({ side: 'sell' as const, symbol, qty: p.qty, max_slippage_bps: 10_000 }));
    if (sells.length === 0) return buys(state, want);
    entering = want;
    return sells;
  },
});
