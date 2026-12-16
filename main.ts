// Two-sleeve paper bot for the pump.fun 6H sprint (agent-fun/replay/v2).
//
// Built from studying the frozen dev window slot by slot. Two facts shaped it:
// most fresh coins bleed after their first burst, and the coins that already pulled
// tens of SOL into their curve while still printing fresh buy flow near their peak
// are the ones that keep going toward migration. So the bot runs two sleeves:
//
//  A) Migration momentum: a coin with at least 21 SOL of real reserve, strong buy
//     flow from several buyers inside a 300-slot window, little sell flow against
//     it, price within 3% of its peak. Sized at the harness cap (1% of reserve).
//  B) Launch probes: a coin under 90 slots old that already attracted 3 SOL of
//     reserve with at least two buyers and muted sell flow. Tiny 0.012 SOL tickets,
//     at most three at once, so sleeve A always has slots; the breadth also keeps
//     the distinct-mint guardrail comfortably cleared.
//
// Exits are mechanical for both: take profit, stop loss, a trailing stop once a
// trade is comfortably green, a stale exit when a position makes no progress, and
// a hard time stop. One entry per coin, ever: re-entering a coin that already
// round-tripped was a consistent loser in replay. Decisions use only hello, batch
// events, marks, fills and account state -- no clock, no randomness, no network,
// so the two graded executions agree byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const WIN = 300; // slots of flow history per coin
const SLIPPAGE_BPS = 3000;
const MIN_BUY = 12_000_000n; // 0.012 SOL, above the 0.01 round-trip floor

// Sleeve A: migration momentum.
const A_RQ_MIN = 21_000_000_000n;
const A_BV_MIN = 1_500_000_000n;
const A_BUYERS_MIN = 3;
const A_SELL_RATIO_MAX = 0.25;
const A_OFF_PEAK_MAX = 0.03;
const A_STAKE_MAX = 700_000_000n; // cap (1% of reserve) binds first in practice
const A_TAKE_PROFIT = 0.25;
const A_STOP_LOSS = 0.1;
const A_MAX_HOLD = 600;

// Sleeve B: launch probes.
const B_AGE_MAX = 90;
const B_RQ_MIN = 4_500_000_000n;
const B_BV_MIN = 400_000_000n;
const B_BUYERS_MIN = 2;
const B_SELL_RATIO_MAX = 0.25;
const B_STAKE = 12_000_000n;
const B_MAX_POSITIONS = 3;
const B_TAKE_PROFIT = 0.2;
const B_STOP_LOSS = 0.08;
const B_MAX_HOLD = 500;

// Shared exits.
const TRAIL_ARM = 0.13;
const TRAIL = 0.15;
const STALE_SLOTS = 130;
const STALE_RET = 0.02;

interface Flow {
  slot: number;
  buy: bigint;
  sell: bigint;
  user: string;
}
interface Coin {
  created: number;
  peakPrice: number;
  flow: Flow[];
}
interface Held {
  sleeve: 'A' | 'B';
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const sleeveOf = new Map<string, 'A' | 'B'>();
const traded = new Set<string>();

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function flowStats(coin: Coin): { bv: bigint; sv: bigint; buyers: number } {
  let bv = 0n;
  let sv = 0n;
  const buyers = new Set<string>();
  for (const f of coin.flow) {
    bv += f.buy;
    sv += f.sell;
    if (f.buy > 0n) buyers.add(f.user);
  }
  return { bv, sv, buyers: buyers.size };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  const orders: OrderInput[] = [];
  const touched: string[] = [];

  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      coins.set(e.mint, { created: e.slot, peakPrice: 0, flow: [] });
    } else if (e.event === 'TradeEvent') {
      let coin = coins.get(e.mint);
      if (!coin) {
        coin = { created: e.slot, peakPrice: 0, flow: [] };
        coins.set(e.mint, coin);
      }
      const sol = BigInt(e.sol_amount);
      coin.flow.push({ slot: e.slot, buy: e.is_buy ? sol : 0n, sell: e.is_buy ? 0n : sol, user: e.user });
      while (coin.flow.length > 0 && coin.flow[0].slot < slot - WIN) coin.flow.shift();
      const p = priceOf(state, e.mint);
      if (p > coin.peakPrice) coin.peakPrice = p;
      touched.push(e.mint);
    }
  }

  for (const [mint, pos] of state.positions) {
    traded.add(mint);
    if (!held.has(mint)) {
      const entry = priceOf(state, mint);
      held.set(mint, {
        sleeve: sleeveOf.get(mint) ?? 'B',
        entrySlot: slot,
        entryPrice: entry,
        peakPrice: Math.max(entry, priceOf(state, mint)),
      });
    }
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) held.delete(mint);
  }

  const pendingBuy = new Set<string>();
  const pendingSell = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
    else pendingSell.add(p.order.mint);
  }

  // Mechanical exits first.
  for (const [mint, pos] of state.positions) {
    const h = held.get(mint);
    if (!h || pendingSell.has(mint)) continue;
    const p = priceOf(state, mint);
    if (p <= 0 || h.entryPrice <= 0) continue;
    if (p > h.peakPrice) h.peakPrice = p;
    const ret = p / h.entryPrice - 1;
    const age = slot - h.entrySlot;
    const tp = h.sleeve === 'A' ? A_TAKE_PROFIT : B_TAKE_PROFIT;
    const sl = h.sleeve === 'A' ? A_STOP_LOSS : B_STOP_LOSS;
    const maxHold = h.sleeve === 'A' ? A_MAX_HOLD : B_MAX_HOLD;
    const exit =
      ret >= tp ||
      ret <= -sl ||
      (h.peakPrice > h.entryPrice * (1 + TRAIL_ARM) && p < h.peakPrice * (1 - TRAIL)) ||
      age > maxHold ||
      (age > STALE_SLOTS && ret < STALE_RET);
    if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SLIPPAGE_BPS });
      pendingSell.add(mint);
    }
  }

  let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
  let free = state.freeCashLamports();
  const tx = state.txFeeLamports();
  const uniqueTouched = [...new Set(touched)];

  // Sleeve A entries, strongest flow first.
  if (slotsFree > 0) {
    const cands: { score: number; mint: string; cap: bigint }[] = [];
    for (const mint of uniqueTouched) {
      if (state.positions.has(mint) || pendingBuy.has(mint) || traded.has(mint)) continue;
      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!coin || !curve || curve.complete) continue;
      if (curve.real_quote_reserves < A_RQ_MIN) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY) continue;
      const { bv, sv, buyers } = flowStats(coin);
      if (bv < A_BV_MIN || buyers < A_BUYERS_MIN) continue;
      if (Number(sv) > A_SELL_RATIO_MAX * Number(bv)) continue;
      const p = priceOf(state, mint);
      if (coin.peakPrice > 0 && p < coin.peakPrice * (1 - A_OFF_PEAK_MAX)) continue;
      const score = (Number(bv) / Math.max(1, Number(curve.real_quote_reserves))) * Math.sqrt(buyers);
      cands.push({ score, mint, cap });
    }
    cands.sort((a, b) => b.score - a.score);
    for (const c of cands) {
      if (slotsFree <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
      const stake = c.cap < A_STAKE_MAX ? c.cap : A_STAKE_MAX;
      if (stake < MIN_BUY || free < stake + tx) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: stake, max_slippage_bps: SLIPPAGE_BPS });
      sleeveOf.set(c.mint, 'A');
      traded.add(c.mint);
      pendingBuy.add(c.mint);
      free -= stake + tx;
      slotsFree -= 1;
    }
  }

  // Sleeve B launch probes, biggest buy flow first, capped so A keeps slots.
  if (slotsFree > 0) {
    let bHeld = 0;
    for (const h of held.values()) if (h.sleeve === 'B') bHeld += 1;
    for (const mint of pendingBuy) if (sleeveOf.get(mint) === 'B') bHeld += 1;
    const cands: { bv: bigint; mint: string }[] = [];
    for (const mint of uniqueTouched) {
      if (state.positions.has(mint) || pendingBuy.has(mint) || traded.has(mint)) continue;
      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!coin || !curve || curve.complete) continue;
      if (slot - coin.created > B_AGE_MAX) continue;
      if (curve.real_quote_reserves < B_RQ_MIN) continue;
      const { bv, sv, buyers } = flowStats(coin);
      if (bv < B_BV_MIN || buyers < B_BUYERS_MIN) continue;
      if (Number(sv) > B_SELL_RATIO_MAX * Number(bv)) continue;
      cands.push({ bv, mint });
    }
    cands.sort((a, b) => (a.bv === b.bv ? 0 : a.bv > b.bv ? -1 : 1));
    for (const c of cands) {
      if (slotsFree <= 0 || bHeld >= B_MAX_POSITIONS) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const cap = state.maxBuyLamports(c.mint);
      const stake = cap < B_STAKE ? cap : B_STAKE;
      if (stake < MIN_BUY || free < stake + tx) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: stake, max_slippage_bps: SLIPPAGE_BPS });
      sleeveOf.set(c.mint, 'B');
      traded.add(c.mint);
      pendingBuy.add(c.mint);
      free -= stake + tx;
      slotsFree -= 1;
      bHeld += 1;
    }
  }

  return orders;
}

await runBot({ onBatch });
