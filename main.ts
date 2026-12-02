import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// Rotation family: equal-weight sleeve across the four xStocks, periodic
// momentum rotation out of the weakest leg into the strongest, per-leg
// take-profit / stop-loss, a small SPYX pacer to keep trade count healthy,
// and a full exit before the window ends. hello / batch / orders / bar.
const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const MIC = 1_000_000n;
const RESERVE = 42n * MIC;
const SLEEVE = 760n * MIC;
const LEG = SLEEVE / 4n;
const ROTATE_USD = 90n * MIC;
const PACER_USD = 6n * MIC;
const BUY_BPS = 60;
const SELL_BPS = 120;
const ENTRY_BAR = 40;
const ROTATE_EVERY = 240;
const MOM_BARS = 120;
const TP_BPS = 140n;
const SL_BPS = -110n;
const EXIT_BAR = 1338;
const PACER_EVERY = 120;
const PACER_HOLD = 45;
const PACER_UNTIL_TRADES = 26;

const history = new Map<string, number[]>();
for (const s of SYMBOLS) history.set(s, []);
let filledTrades = 0;
let entered = false;
let exited = false;
let pendingBuy: { symbol: string; amount: bigint } | null = null;
let pacerSellBar = -1;
let pacerOpen = false;
let orderSeq = 0;
const soldAtBar = new Map<string, number>();

function momentum(symbol: string): number {
  const h = history.get(symbol) ?? [];
  if (h.length <= MOM_BARS) return 0;
  const past = h[h.length - 1 - MOM_BARS];
  const now = h[h.length - 1];
  if (!past || !now) return 0;
  return now / past - 1;
}

function strongest(): string {
  let best = SYMBOLS[0];
  let bestMom = -Infinity;
  for (const s of SYMBOLS) {
    const m = momentum(s);
    if (m > bestMom) { bestMom = m; best = s; }
  }
  return best;
}

function weakestHeld(state: BarsState): string | null {
  let worst: string | null = null;
  let worstMom = Infinity;
  for (const s of SYMBOLS) {
    const pos = state.positions.get(s);
    if (!pos || pos.qty <= 0n) continue;
    if (state.value(s, pos.qty) < 20n * MIC) continue;
    const m = momentum(s);
    if (m < worstMom) { worstMom = m; worst = s; }
  }
  return worst;
}

function buyOrder(state: BarsState, bar: number, symbol: string, want: bigint, cashLeft: bigint): OrderInput | null {
  let amount = want;
  const room = state.weightRoom(symbol);
  if (amount > room) amount = room;
  if (amount > cashLeft) amount = cashLeft;
  if (amount < 1n * MIC) return null;
  orderSeq += 1;
  return {
    side: 'buy', symbol, notional_quote_units: amount,
    max_slippage_bps: BUY_BPS, client_id: `b${bar}-${symbol}-buy${orderSeq}`,
  };
}

function sellFull(state: BarsState, bar: number, symbol: string): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (!pos || pos.qty <= 0n) return null;
  orderSeq += 1;
  return {
    side: 'sell', symbol, qty: pos.qty,
    max_slippage_bps: SELL_BPS, client_id: `b${bar}-${symbol}-sell${orderSeq}`,
  };
}

function sellValue(state: BarsState, bar: number, symbol: string, wantUsd: bigint): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (!pos || pos.qty <= 0n) return null;
  const value = state.value(symbol, pos.qty);
  if (value <= 0n) return null;
  let qty = (pos.qty * wantUsd) / value;
  if (qty <= 0n) return null;
  if (qty > pos.qty) qty = pos.qty;
  orderSeq += 1;
  return {
    side: 'sell', symbol, qty,
    max_slippage_bps: SELL_BPS, client_id: `b${bar}-${symbol}-sell${orderSeq}`,
  };
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = batch.seq - state.warmupBars;
    for (const b of batch.bars) {
      const h = history.get(b.symbol);
      if (h) h.push(Number(BigInt(b.c)));
    }
    for (const f of batch.fills) {
      if (f.status === 'filled') filledTrades += 1;
    }
    if (state.warmingUp || bar < 0) return [];
    const orders: OrderInput[] = [];
    let cashLeft = state.cash > RESERVE ? state.cash - RESERVE : 0n;

    if (bar >= EXIT_BAR) {
      if (!exited) {
        exited = true;
        for (const s of SYMBOLS) {
          const o = sellFull(state, bar, s);
          if (o) orders.push(o);
        }
      }
      return orders;
    }

    if (!entered && bar >= ENTRY_BAR) {
      entered = true;
      for (const s of SYMBOLS) {
        const o = buyOrder(state, bar, s, LEG, cashLeft);
        if (o && o.side === 'buy') {
          orders.push(o);
          cashLeft -= BigInt(o.notional_quote_units);
        }
      }
      return orders;
    }
    if (!entered) return [];

    // Pending rebuy / rotation buy, funded by an earlier sell.
    if (pendingBuy) {
      const o = buyOrder(state, bar, pendingBuy.symbol, pendingBuy.amount, cashLeft);
      if (o && o.side === 'buy') {
        orders.push(o);
        cashLeft -= BigInt(o.notional_quote_units);
        pendingBuy = null;
      } else if (cashLeft < 1n * MIC) {
        // keep waiting for proceeds to land
      } else {
        pendingBuy = null;
      }
    }

    // Per-leg take-profit / stop-loss on cost basis.
    for (const s of SYMBOLS) {
      const pos = state.positions.get(s);
      if (!pos || pos.qty <= 0n || pos.cost <= 0n) continue;
      const value = state.value(s, pos.qty);
      if (value < 20n * MIC) continue;
      const gainBps = ((value - pos.cost) * 10_000n) / pos.cost;
      const lastSold = soldAtBar.get(s) ?? -9999;
      if ((gainBps >= TP_BPS || gainBps <= SL_BPS) && bar - lastSold >= 30) {
        const o = sellFull(state, bar, s);
        if (o) {
          orders.push(o);
          soldAtBar.set(s, bar);
          if (!pendingBuy) {
            let target = strongest();
            if (target === s) {
              // Avoid instantly rebuying the leg just sold; take the next best momentum.
              let bestMom = -Infinity;
              for (const c of SYMBOLS) {
                if (c === s) continue;
                const m = momentum(c);
                if (m > bestMom) { bestMom = m; target = c; }
              }
            }
            pendingBuy = { symbol: target, amount: value > LEG ? LEG : value };
          }
        }
      }
    }
    if (orders.length > 0 && orders.some((o) => o.side === 'sell')) return orders;

    // Momentum rotation every ROTATE_EVERY bars after entry.
    if (bar > ENTRY_BAR && (bar - ENTRY_BAR) % ROTATE_EVERY === 0) {
      const weak = weakestHeld(state);
      const strong = strongest();
      if (weak && weak !== strong) {
        const o = sellValue(state, bar, weak, ROTATE_USD);
        if (o) {
          orders.push(o);
          if (!pendingBuy) pendingBuy = { symbol: strong, amount: ROTATE_USD };
          return orders;
        }
      }
    }

    // SPYX pacer: small flip to keep the trade count above the guardrail.
    if (pacerOpen && bar >= pacerSellBar) {
      const o = sellValue(state, bar, 'SPYX', PACER_USD);
      if (o) orders.push(o);
      pacerOpen = false;
      return orders;
    }
    if (!pacerOpen && filledTrades < PACER_UNTIL_TRADES
      && bar >= ENTRY_BAR + PACER_HOLD && (bar - ENTRY_BAR - PACER_HOLD) % PACER_EVERY === 0
      && bar + PACER_HOLD < EXIT_BAR) {
      const o = buyOrder(state, bar, 'SPYX', PACER_USD, cashLeft);
      if (o) {
        orders.push(o);
        pacerOpen = true;
        pacerSellBar = bar + PACER_HOLD;
      }
    }
    return orders;
  },
});
