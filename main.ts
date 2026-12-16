// Pump.fun 6H paper sprint bot.
//
// Strategy sketch:
//  - Two momentum tiers. A coin must show real traction (many distinct
//    buyers, buy volume dominating sell volume) while its curve price is
//    rising at a measured pace; parabolic vertical moves are skipped.
//  - Quality stakes stay small and always inside the harness order cap.
//  - A minimum-size "filler" round trip on liquid coins clears the
//    distinct-coin guardrail (20 coins, >= 0.01 SOL each) early, so the
//    quality book never has to force trades late in the window.
//  - Exits are mechanical: hard stop, partial take-profit, trailing stop
//    off the peak mark, a quiet-market exit, and a max-hold clock.
// Everything is deterministic: decisions depend only on harness events.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// Guardrail: round trips of at least 0.01 SOL on at least 20 distinct coins.
const GUARDRAIL_COINS = 20;
const FILLER_LAMPORTS = 12_000_000n; // 0.012 SOL, just above the minimum
const FILLER_HOLD_SLOTS = 28;

// Quality-book sizing (SOL), before the harness per-order cap is applied.
const TIER1_STAKE_SOL = 0.025;
const TIER2_STAKE_SOL = 0.05;
const MIN_QUALITY_LAMPORTS = 20_000_000n;

// Exit rules, as fractions of entry cost unless noted.
const STOP_LOSS = -0.12;
const TAKE_PROFIT = 0.3; // sell half here, once
const TRAIL_ARM = 0.2; // trailing stop arms above this peak gain
const TRAIL_DROP = 0.12; // exit when value falls this far from its peak
const MAX_HOLD_SLOTS = 900; // ~6 minutes at 0.4s slots
const QUIET_SLOTS = 420; // no trades on the mint for this long

interface Tick {
  slot: number;
  price: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface CoinWatch {
  createdSlot: number | null;
  firstSlot: number;
  lastTradeSlot: number;
  ticks: Tick[];
  creator: string | null;
}

interface OpenTrade {
  kind: 'quality' | 'filler';
  entrySlot: number;
  peakValue: number; // lamports, best mark seen
  tookProfit: boolean;
  buyLamports: bigint;
  exiting: boolean; // a full sell is in flight; cleared when its fill lands
}

const watches = new Map<string, CoinWatch>();
const trades = new Map<string, OpenTrade>();
const roundTripped = new Set<string>();
const qualityTried = new Set<string>();
const fillerTried = new Set<string>();
let firstBatchSlot: number | null = null;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function watchFor(mint: string, slot: number): CoinWatch {
  let w = watches.get(mint);
  if (!w) {
    w = { createdSlot: null, firstSlot: slot, lastTradeSlot: slot, ticks: [], creator: null };
    watches.set(mint, w);
  }
  return w;
}

function ingest(batch: Batch): void {
  for (const ev of batch.events) {
    if (ev.event === 'CreateEvent') {
      const w = watchFor(ev.mint, ev.slot);
      w.createdSlot = ev.slot;
      w.creator = ev.creator;
    } else if (ev.event === 'TradeEvent') {
      const w = watchFor(ev.mint, ev.slot);
      w.lastTradeSlot = ev.slot;
      if (!w.creator) w.creator = ev.creator;
      const price = priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
      if (price > 0) {
        w.ticks.push({
          slot: ev.slot,
          price,
          buy: ev.is_buy,
          sol: Number(BigInt(ev.quote_amount)) / LAMPORTS,
          user: ev.user,
        });
        // Keep roughly the last 1500 slots of history per coin.
        while (w.ticks.length > 0 && w.ticks[0].slot < ev.slot - 1500) w.ticks.shift();
        if (w.ticks.length > 900) w.ticks.splice(0, w.ticks.length - 900);
      }
    }
  }
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      const t = trades.get(fill.mint);
      if (t && fill.side === 'sell') t.exiting = false; // retry the exit next batch
      if (t && fill.side === 'buy') trades.delete(fill.mint); // entry never opened
      continue;
    }
    if (fill.side === 'buy') {
      const t = trades.get(fill.mint);
      if (t) t.buyLamports = BigInt(fill.quote_lamports);
    } else {
      const t = trades.get(fill.mint);
      if (t && t.exiting) {
        if (t.buyLamports >= 10_000_000n) roundTripped.add(fill.mint);
        trades.delete(fill.mint);
      }
    }
  }
}

interface Traction {
  buys: number;
  buyers: number;
  buySol: number;
  sellSol: number;
  momentum: number; // price change vs ~120 slots ago
  lastPrice: number;
}

function traction(w: CoinWatch, slot: number): Traction | null {
  if (w.ticks.length < 8) return null;
  const last = w.ticks[w.ticks.length - 1];
  let buys = 0;
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  for (const t of w.ticks) {
    if (t.slot < slot - 450) continue;
    if (t.buy) {
      buys += 1;
      buySol += t.sol;
      buyers.add(t.user);
    } else {
      sellSol += t.sol;
    }
  }
  // Reference price: the last tick at or before slot-240, else the first tick.
  let ref = w.ticks[0].price;
  for (const t of w.ticks) {
    if (t.slot <= slot - 240) ref = t.price;
    else break;
  }
  if (ref <= 0) return null;
  return {
    buys,
    buyers: buyers.size,
    buySol,
    sellSol,
    momentum: last.price / ref - 1,
    lastPrice: last.price,
  };
}

// 0 = no entry, 1 = standard momentum, 2 = strong traction.
function qualityTier(w: CoinWatch, slot: number, realQuoteSol: number): number {
  if (slot - w.lastTradeSlot > 24) return 0; // must still be trading
  const age = slot - (w.createdSlot ?? w.firstSlot);
  if (age < 90 || age > 24000) return 0;
  if (realQuoteSol < 4 || realQuoteSol > 70) return 0;
  const tr = traction(w, slot);
  if (!tr) return 0;
  if (tr.momentum < 0.35 || tr.momentum > 1.0) return 0; // rising, not vertical
  if (tr.sellSol > 0.28 * tr.buySol) return 0; // sellers must not dominate
  if (tr.buys >= 34 && tr.buyers >= 22 && tr.buySol >= 6) return 2;
  if (tr.buys >= 24 && tr.buyers >= 16 && tr.buySol >= 3) return 1;
  return 0;
}

function distinctProgress(state: BotState): number {
  let n = roundTripped.size;
  for (const [mint, t] of trades) {
    if (!roundTripped.has(mint) && t.buyLamports >= 10_000_000n && state.positions.has(mint)) n += 1;
  }
  return n;
}

function pendingMints(state: BotState): Set<string> {
  const s = new Set<string>();
  for (const p of state.pending.values()) s.add(p.order.mint);
  return s;
}

function exitOrders(state: BotState, slot: number, pending: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    const trade = trades.get(mint);
    if (!trade || trade.exiting || pending.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const value = Number(holding.token_amount) * price; // lamports, before sell fees
    const cost = Number(holding.cost_lamports);
    if (cost <= 0 || value <= 0) continue;
    if (value > trade.peakValue) trade.peakValue = value;
    const pnl = value / cost - 1;
    const held = slot - trade.entrySlot;
    const w = watches.get(mint);
    const quietFor = w ? slot - w.lastTradeSlot : 0;

    let sellAll = false;
    if (trade.kind === 'filler') {
      sellAll = held >= FILLER_HOLD_SLOTS || pnl <= -0.25;
    } else if (pnl <= STOP_LOSS) {
      sellAll = true;
    } else if (held >= MAX_HOLD_SLOTS) {
      sellAll = true;
    } else if (quietFor >= QUIET_SLOTS && pnl < 0.05) {
      sellAll = true;
    } else if (
      trade.peakValue / cost - 1 >= TRAIL_ARM &&
      value <= trade.peakValue * (1 - TRAIL_DROP)
    ) {
      sellAll = true;
    }

    if (sellAll) {
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 3000 });
      trade.exiting = true; // ingest() retires the trade when the fill lands
    } else if (trade.kind === 'quality' && !trade.tookProfit && pnl >= TAKE_PROFIT) {
      const half = holding.token_amount / 2n;
      if (half > 0n) {
        orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 2500 });
        trade.tookProfit = true;
      }
    }
  }
  return orders;
}

function entryOrders(state: BotState, slot: number, pending: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  const maxPositions = state.hello.caps.max_open_positions;
  let slotsFree = maxPositions - state.committedPositionCount();
  if (slotsFree <= 0) return orders;
  let cash = state.freeCashLamports();

  interface Candidate {
    mint: string;
    tier: number;
    score: number;
    realQuoteSol: number;
  }
  const candidates: Candidate[] = [];
  for (const [mint, curve] of state.curves) {
    if (curve.complete || state.positions.has(mint) || pending.has(mint) || trades.has(mint)) continue;
    const w = watches.get(mint);
    if (!w) continue;
    const realQuoteSol = Number(curve.real_quote_reserves) / LAMPORTS;
    if (!qualityTried.has(mint)) {
      const tier = qualityTier(w, slot, realQuoteSol);
      if (tier > 0) {
        const tr = traction(w, slot);
        candidates.push({ mint, tier, score: (tr?.buySol ?? 0) * tier, realQuoteSol });
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score);

  for (const c of candidates) {
    if (slotsFree <= 0) break;
    const cap = state.maxBuyLamports(c.mint);
    const wanted = BigInt(Math.round((c.tier === 2 ? TIER2_STAKE_SOL : TIER1_STAKE_SOL) * LAMPORTS));
    let stake = wanted < cap ? wanted : (cap * 9n) / 10n;
    if (stake > cash) stake = cash;
    if (stake < MIN_QUALITY_LAMPORTS) continue;
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: stake, max_slippage_bps: 1800 });
    trades.set(c.mint, {
      kind: 'quality',
      entrySlot: slot,
      peakValue: 0,
      tookProfit: false,
      buyLamports: stake,
      exiting: false,
    });
    qualityTried.add(c.mint);
    cash -= stake;
    slotsFree -= 1;
  }

  // Guardrail filler: only when a slot is still free after quality entries,
  // and only until the distinct-coin count is safely covered.
  if (slotsFree > 0 && distinctProgress(state) < GUARDRAIL_COINS + 2) {
    let best: { mint: string; realQuoteSol: number } | null = null;
    for (const [mint, curve] of state.curves) {
      if (curve.complete || state.positions.has(mint) || pending.has(mint) || trades.has(mint)) continue;
      if (roundTripped.has(mint) || fillerTried.has(mint)) continue;
      const w = watches.get(mint);
      if (!w || slot - w.lastTradeSlot > 40) continue;
      const realQuoteSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (realQuoteSol < 3 || realQuoteSol > 70) continue;
      if (state.maxBuyLamports(mint) < FILLER_LAMPORTS) continue;
      const tr = traction(w, slot);
      if (!tr || tr.buys < 5 || tr.sellSol > 0.6 * tr.buySol) continue;
      if (!best || realQuoteSol > best.realQuoteSol) best = { mint, realQuoteSol };
    }
    if (best && cash >= FILLER_LAMPORTS) {
      orders.push({ side: 'buy', mint: best.mint, quote_lamports: FILLER_LAMPORTS, max_slippage_bps: 1500 });
      trades.set(best.mint, {
        kind: 'filler',
        entrySlot: slot,
        peakValue: 0,
        tookProfit: false,
        buyLamports: FILLER_LAMPORTS,
        exiting: false,
      });
      fillerTried.add(best.mint);
    }
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    if (firstBatchSlot === null) firstBatchSlot = batch.slot;
    ingest(batch);
    const pending = pendingMints(state);
    const exits = exitOrders(state, batch.slot, pending);
    const entries = entryOrders(state, batch.slot, pending);
    const all = [...exits, ...entries];
    return all.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
