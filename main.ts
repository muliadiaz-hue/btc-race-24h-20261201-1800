// Core-150 + deep-dip-120 cbBTC bot
// make.fun bounty btc-race-24h-20261201-1800 — "Race a BTC trading bot live for 24 hours".
//
// The bot runs four sleeves on one-minute cbBTC/USDC bars, all long-only on
// $1,000 of paper money, and every decision is a pure function of the bars and
// fills seen so far: no clock, no randomness, no network, no files.
//
//   core   — one $150 buy on the very first scored bar, held to the end.
//   churn  — a slow $100 scalp that keeps the bot touching the market, at most
//            one fill per 90 bars inside each 240-bar block, only on a down
//            one-minute print, with a tiny take-profit and a tight stop.
//   dip    — a $100 mean-reversion buy whenever the close sits at least
//            30 bps under its 20-bar average, at most two lots open.
//   deep   — a $100 buy only when the close sits at least 120 bps under its
//            60-bar average; it exits on a +200 bps recovery alone, with no
//            stop-loss and no time stop, so it can ride a waterfall bounce.
//
// Every buy in one bar is checked against a shadow cash balance that starts
// at the account cash and falls by each buy decided in that bar, so the bot
// never asks for more cash than it holds. Lot prices, quantities and fill
// bars are taken from the fill events themselves, and a lot is always sold
// whole, in the exact quantity it filled in.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, Fill, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 10000;

// Quote units are millionths of a USDC, so $100 is 100_000_000 units.
const LOT_UNITS = 100_000_000n;
const CORE_UNITS = 150_000_000n;

// Churn tempo: one target fill per 90 bars inside each block of 240 bars.
const BLOCK_BARS = 240;
const TEMPO_BARS = 90;

// Waterfall pause: skip fresh churn entries while the close is at least
// 80 bps under the 60-bar average.
const WATERFALL_BPS = 80;

type Sleeve = 'core' | 'churn' | 'dip' | 'deep';

interface Lot {
  sleeve: Sleeve;
  qty: bigint;
  fillPrice: number;
  fillBar: number;
}

interface PendingOrder {
  sleeve: Sleeve;
  kind: 'buy' | 'sell';
  lot: Lot | null;
}

interface SleeveRules {
  takeProfitBps: number;
  stopLossBps: number | null;
  maxHoldBars: number | null;
}

// Exit rules per sleeve, in basis points away from the lot's fill price.
const EXIT_RULES: Record<Exclude<Sleeve, 'core'>, SleeveRules> = {
  churn: { takeProfitBps: 6, stopLossBps: 8, maxHoldBars: 6 },
  dip: { takeProfitBps: 40, stopLossBps: 80, maxHoldBars: 45 },
  deep: { takeProfitBps: 200, stopLossBps: null, maxHoldBars: null },
};

const MAX_OPEN_LOTS: Record<Exclude<Sleeve, 'core'>, number> = {
  churn: 3,
  dip: 2,
  deep: 6,
};

function bpsToFactor(bps: number): number {
  return 1 + bps / 10000;
}

function mean(values: number[]): number {
  let total = 0;
  for (const v of values) total += v;
  return total / values.length;
}

async function main(): Promise<void> {
  // Scales read from hello at runtime; the dev kit uses price 5 / qty 8.
  let priceScale = 5;
  let qtyScale = 8;

  const closes: number[] = [];
  const lots: Lot[] = [];
  const pending = new Map<string, PendingOrder>();
  const fillsPerBlock = new Map<number, number>();
  const idCounters = new Map<string, number>();
  let coreBought = false;

  // A fill event names its bar by close time in milliseconds, not by
  // sequence number, so every bar's close time is mapped back to the
  // scored-bar index it belongs to before any fill is folded in.
  let firstCloseMs = 0;
  const indexByCloseMs = new Map<number, number>();

  function nextClientId(prefix: string): string {
    const n = (idCounters.get(prefix) ?? 0) + 1;
    idCounters.set(prefix, n);
    return `${prefix}${n}`;
  }

  function priceToUsd(raw: bigint): number {
    return Number(raw) / 10 ** priceScale;
  }

  function openLots(sleeve: Sleeve): Lot[] {
    return lots.filter((lot) => lot.sleeve === sleeve);
  }

  function foldFills(batch: Batch, warmupBars: number): void {
    for (const fill of batch.fills as Fill[]) {
      const order = pending.get(fill.client_id);
      pending.delete(fill.client_id);
      if (fill.status !== 'filled' || order === undefined) {
        // A rejected sell puts its lot back on the shelf; a rejected buy
        // simply never became a lot.
        if (fill.status === 'rejected' && order !== undefined && order.kind === 'sell' && order.lot !== null) {
          lots.push(order.lot);
        }
        continue;
      }
      const fillBar =
        indexByCloseMs.get(fill.fill_bar) ??
        Math.round((fill.fill_bar - firstCloseMs) / 60000) - warmupBars;
      const block = Math.floor(fillBar / BLOCK_BARS);
      fillsPerBlock.set(block, (fillsPerBlock.get(block) ?? 0) + 1);
      if (order.kind === 'buy') {
        lots.push({
          sleeve: order.sleeve,
          qty: BigInt(fill.qty),
          fillPrice: priceToUsd(BigInt(fill.price)),
          fillBar,
        });
      }
      // A filled sell needs no extra bookkeeping: its lot left the shelf
      // when the sell was decided.
    }
  }

  function exitOrders(bar: number, close: number): OrderInput[] {
    const orders: OrderInput[] = [];
    // Exits are checked sleeve by sleeve, churn first, then dip, then deep.
    // A lot leaves the shelf as soon as its sell is decided, so the same
    // lot is never sold twice while its fill is still in flight.
    for (const sleeve of ['churn', 'dip', 'deep'] as const) {
      const rules = EXIT_RULES[sleeve];
      for (let i = lots.length - 1; i >= 0; i--) {
        const lot = lots[i]!;
        if (lot.sleeve !== sleeve) continue;
        const age = bar - lot.fillBar;
        const takeProfit = close >= lot.fillPrice * bpsToFactor(rules.takeProfitBps);
        const stoppedOut =
          rules.stopLossBps !== null && close <= lot.fillPrice * bpsToFactor(-rules.stopLossBps);
        const timedOut = rules.maxHoldBars !== null && age >= rules.maxHoldBars;
        if (!takeProfit && !stoppedOut && !timedOut) continue;
        lots.splice(i, 1);
        const clientId = nextClientId('x');
        pending.set(clientId, { sleeve, kind: 'sell', lot });
        orders.push({
          side: 'sell',
          symbol: SYMBOL,
          qty: lot.qty.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: clientId,
        });
      }
    }
    return orders;
  }

  await runBars({
    onHello(state: BarsState): void {
      firstCloseMs = state.hello.first_close_ms;
      const symbol = state.hello.symbols.find((s) => s.symbol === SYMBOL);
      if (symbol !== undefined) {
        priceScale = symbol.price_scale;
        qtyScale = symbol.qty_scale;
      }
    },

    onBatch(state: BarsState, batch: Batch): OrderInput[] {
      const warmupBars = state.warmupBars;
      const bar = state.seq - warmupBars;
      indexByCloseMs.set(batch.t, bar);
      foldFills(batch, warmupBars);

      const barData = batch.bars.find((b) => b.symbol === SYMBOL);
      if (barData === undefined) return [];
      indexByCloseMs.set(barData.t, bar);
      closes.push(priceToUsd(BigInt(barData.c)));
      if (state.warmingUp) return [];

      const close = closes[closes.length - 1]!;
      const previousClose = closes.length >= 2 ? closes[closes.length - 2]! : close;
      const sma20 = closes.length >= 20 ? mean(closes.slice(-20)) : null;
      const sma60 = closes.length >= 60 ? mean(closes.slice(-60)) : null;

      let shadowCash = state.cash;
      const orders: OrderInput[] = [];
      orders.push(...exitOrders(bar, close));

      function tryBuy(sleeve: Sleeve, prefix: string): boolean {
        if (shadowCash < LOT_UNITS) return false;
        shadowCash -= LOT_UNITS;
        const clientId = nextClientId(prefix);
        pending.set(clientId, { sleeve, kind: 'buy', lot: null });
        orders.push({
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: LOT_UNITS.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: clientId,
        });
        return true;
      }

      // Core: a single $150 buy on the first scored bar, never sold.
      if (bar === 0 && !coreBought && shadowCash >= CORE_UNITS) {
        shadowCash -= CORE_UNITS;
        coreBought = true;
        const clientId = nextClientId('k');
        pending.set(clientId, { sleeve: 'core', kind: 'buy', lot: null });
        orders.push({
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: CORE_UNITS.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: clientId,
        });
      }

      // Dip sleeve: buy $100 when the close is 30 bps or more under SMA20.
      if (sma20 !== null && openLots('dip').length < MAX_OPEN_LOTS.dip) {
        const dipBps = (close / sma20 - 1) * 10000;
        if (dipBps <= -30) tryBuy('dip', 'd');
      }

      // Deep-dip sleeve: buy $100 when the close is 120 bps or more under SMA60.
      if (sma60 !== null && openLots('deep').length < MAX_OPEN_LOTS.deep) {
        const dipBps = (close / sma60 - 1) * 10000;
        if (dipBps <= -120) tryBuy('deep', 'p');
      }

      // Churn sleeve: paced by the block tempo, one target fill per 90 bars.
      const block = Math.floor(bar / BLOCK_BARS);
      const positionInBlock = bar - block * BLOCK_BARS;
      const target = Math.floor(positionInBlock / TEMPO_BARS);
      const fillsInBlock = fillsPerBlock.get(block) ?? 0;
      const churnActive = fillsInBlock < target;
      if (churnActive && bar >= 1 && openLots('churn').length < MAX_OPEN_LOTS.churn) {
        const waterfall = sma60 !== null && close <= sma60 * bpsToFactor(-WATERFALL_BPS);
        if (!waterfall) {
          const oneMinuteBps = (close / previousClose - 1) * 10000;
          const behind = target - fillsInBlock;
          const urgent = behind >= 4 && oneMinuteBps <= 0;
          const routine = behind < 4 && oneMinuteBps <= -2;
          if (urgent || routine) tryBuy('churn', 'h');
        }
      }

      // The sleeve rules cap the reply at 15 orders by construction; if a
      // future tweak ever pushed it past the 16-order cap, the churn entry
      // is the first to go.
      while (orders.length > 16) {
        const churnIndex = orders.findIndex(
          (o) => o.side === 'buy' && o.client_id !== undefined && o.client_id.startsWith('h'),
        );
        if (churnIndex === -1) break;
        const removed = orders.splice(churnIndex, 1)[0]!;
        pending.delete(removed.client_id!);
        shadowCash += LOT_UNITS;
      }

      return orders;
    },
  });
}

await main();
