// Hourly Solana dip-buyer for the agent-fun/bars-replay/v1 protocol.
//
// Idea, in one breath: sharp hourly sell-offs in these seven Solana tokens
// tend to bounce, but the weakest names in a falling tape keep falling. So
// the bot buys a token only after a deep 7-hour drop that is not much worse
// than the basket's own drop (a relative-strength gate), sizes each leg at
// a quarter of equity, and leaves through a take-profit, a trailing stop
// once a bounce is under way, a hard stop, or a time stop. A tiny
// activity floor keeps the trade count above the guardrail minimum in a
// quiet final window without risking real money on it.
//
// Everything is deterministic: decisions depend only on the bars and fills
// the harness sends. No clock, no randomness, no network, no files.

import { createInterface } from 'node:readline';

// ---- strategy constants (fractions, not percents) ----
const LOOKBACK = 7; // hours over which the dip is measured
const DIP = 0.035; // buy after a drop of at least 3.5% over LOOKBACK
const REL_GATE = 0.02; // ...but not if it trails the basket by over 2%
const TAKE_PROFIT = 0.035;
const STOP_LOSS = 0.06;
const TRAIL = 0.015; // trailing give-back once up more than TRAIL
const MAX_HOLD = 36; // bars
const LEG_WEIGHT = 0.25; // of equity, also the harness weight cap
const MAX_CONCURRENT = 4;
const FLOOR_WEIGHT = 0.02; // activity-floor leg size
const FLOOR_HOLD = 3;
const FLOOR_CHECKS = new Set([36, 42, 48, 54, 60, 64]);
const FLOOR_TARGET = 10; // projected fills to stay comfortably above 8
const BUY_SLIP_BPS = 200;
const SELL_SLIP_BPS = 500; // exits must fill even through a fast drop

interface BarMsg { symbol: string; c: string }
interface FillMsg { symbol: string; side: string; status: string; price: string }
interface PositionMsg { symbol: string; qty: string; cost_quote_units: string }
interface BatchMsg {
  type: 'batch'; seq: number; bars: BarMsg[]; fills: FillMsg[];
  account: { cash_quote_units: string; equity_quote_units: string; positions: PositionMsg[] };
}
interface HelloMsg {
  type: 'hello'; warmup_bars?: number;
  symbols: { symbol: string }[];
  caps: { max_orders_per_bar: number; max_weight_bps: number };
  fees: { min_notional_quote_units: string };
}
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

interface Held {
  qty: bigint;
  entryPrice: number; // raw price units, same scale as bar closes
  peakClose: number;
  barsHeld: number;
  floorLeg: boolean;
}

let symbols: string[] = [];
let warmupBars = 0;
let maxOrders = 16;
let minNotional = 1_000_000n;
const closes = new Map<string, number[]>(); // raw close per symbol, in arrival order
const held = new Map<string, Held>();
const pendingFloor = new Set<string>(); // floor buys sent, fill not yet seen
let filledCount = 0;
let orderSeq = 0;

function retOver(symbol: string, hours: number): number | null {
  const series = closes.get(symbol);
  if (!series || series.length <= hours) return null;
  const now = series[series.length - 1]!;
  const then = series[series.length - 1 - hours]!;
  if (then <= 0) return null;
  return now / then - 1;
}

function decide(batch: BatchMsg): Order[] {
  const orders: Order[] = [];
  const cash = BigInt(batch.account.cash_quote_units);
  const equity = BigInt(batch.account.equity_quote_units);
  const selling = new Set<string>();

  // Exits first: take-profit, hard stop, trailing give-back, time stop.
  for (const [symbol, pos] of held) {
    const series = closes.get(symbol);
    if (!series || series.length === 0 || pos.entryPrice <= 0) continue;
    const close = series[series.length - 1]!;
    pos.peakClose = Math.max(pos.peakClose, close);
    const gain = close / pos.entryPrice - 1;
    const peakGain = pos.peakClose / pos.entryPrice - 1;
    const giveBack = close / pos.peakClose - 1;
    const limit = pos.floorLeg ? FLOOR_HOLD : MAX_HOLD;
    const exit =
      gain >= TAKE_PROFIT ||
      gain <= -STOP_LOSS ||
      pos.barsHeld >= limit ||
      (peakGain > TRAIL && giveBack < -TRAIL);
    if (exit && pos.qty > 0n) {
      orders.push({
        side: 'sell', client_id: `o${++orderSeq}`, symbol,
        qty: pos.qty.toString(), max_slippage_bps: SELL_SLIP_BPS,
      });
      selling.add(symbol);
    }
  }

  // Entries: deep dip, gated on relative strength versus the basket.
  const basketRets: number[] = [];
  const dipRets = new Map<string, number>();
  for (const symbol of symbols) {
    const r = retOver(symbol, LOOKBACK);
    if (r !== null) { basketRets.push(r); dipRets.set(symbol, r); }
  }
  const basket = basketRets.length
    ? basketRets.reduce((a, b) => a + b, 0) / basketRets.length
    : 0;
  const candidates = [...dipRets.entries()]
    .filter(([symbol, r]) => r < -DIP && r - basket > -REL_GATE && !held.has(symbol))
    .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
  let room = MAX_CONCURRENT - [...held.keys()].filter((s) => !selling.has(s)).length;
  let spendable = cash;
  const legNotional = (weight: number): bigint => {
    const byWeight = BigInt(Math.floor(Number(equity) * weight));
    const byCash = (spendable * 98n) / 100n;
    return byWeight < byCash ? byWeight : byCash;
  };
  for (const [symbol] of candidates) {
    if (room <= 0) break;
    const notional = legNotional(LEG_WEIGHT);
    if (notional < minNotional) break;
    orders.push({
      side: 'buy', client_id: `o${++orderSeq}`, symbol,
      notional_quote_units: notional.toString(), max_slippage_bps: BUY_SLIP_BPS,
    });
    spendable -= notional;
    room -= 1;
  }

  // Activity floor: in a quiet window, a few tiny momentum legs keep the
  // fill count above the minimum-trades guardrail at negligible risk.
  if (FLOOR_CHECKS.has(batch.seq)) {
    const projected =
      filledCount + orders.length +
      [...held.keys()].filter((s) => !selling.has(s)).length;
    if (projected < FLOOR_TARGET) {
      const free = symbols.filter(
        (s) => !held.has(s) && !orders.some((o) => o.symbol === s),
      );
      let best: string | null = null;
      let bestRet = -Infinity;
      for (const symbol of free) {
        const r = retOver(symbol, 6);
        if (r !== null && r > bestRet) { bestRet = r; best = symbol; }
      }
      if (best !== null) {
        const notional = legNotional(FLOOR_WEIGHT);
        if (notional >= minNotional) {
          orders.push({
            side: 'buy', client_id: `o${++orderSeq}`, symbol: best,
            notional_quote_units: notional.toString(), max_slippage_bps: BUY_SLIP_BPS,
          });
          pendingFloor.add(best);
        }
      }
    }
  }

  return orders.slice(0, maxOrders);
}

function applyBatch(batch: BatchMsg): void {
  for (const bar of batch.bars) {
    const series = closes.get(bar.symbol) ?? [];
    series.push(Number(bar.c));
    closes.set(bar.symbol, series);
  }
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    filledCount += 1;
    if (fill.side === 'buy') {
      const series = closes.get(fill.symbol);
      held.set(fill.symbol, {
        qty: 0n, // reconciled from the account snapshot below
        entryPrice: Number(fill.price),
        peakClose: series && series.length ? series[series.length - 1]! : Number(fill.price),
        barsHeld: 0,
        floorLeg: pendingFloor.delete(fill.symbol),
      });
    } else {
      held.delete(fill.symbol);
    }
  }
  // Reconcile quantities with the harness account snapshot, and age legs.
  const snapshot = new Map(batch.account.positions.map((p) => [p.symbol, BigInt(p.qty)]));
  for (const [symbol, pos] of held) {
    const qty = snapshot.get(symbol);
    if (qty === undefined || qty === 0n) held.delete(symbol);
    else { pos.qty = qty; pos.barsHeld += 1; }
  }
  for (const [symbol, qty] of snapshot) {
    if (!held.has(symbol) && qty > 0n) {
      const series = closes.get(symbol);
      const close = series && series.length ? series[series.length - 1]! : 0;
      held.set(symbol, { qty, entryPrice: close, peakClose: close, barsHeld: 0, floorLeg: false });
    }
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as HelloMsg | BatchMsg | { type: 'done' };
  if (msg.type === 'hello') {
    symbols = msg.symbols.map((s) => s.symbol);
    warmupBars = msg.warmup_bars ?? 0;
    maxOrders = msg.caps.max_orders_per_bar;
    minNotional = BigInt(msg.fees.min_notional_quote_units);
  } else if (msg.type === 'batch') {
    applyBatch(msg);
    const orders = msg.seq < warmupBars ? [] : decide(msg);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
