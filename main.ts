// Pump.fun 6H paper sprint bot (agent-fun/replay/v2).
//
// Wire shape, briefly: the harness opens with a hello (capital, caps, fees, latency),
// then sends one batch per slot that carries events; each batch we answer with orders
// decided on that slot, which fill a couple of slots later. Orders are buys sized in
// lamports or sells sized in tokens. Everything below is deterministic: decisions use
// only slot numbers and event data from hello/batch messages, never the clock.
//
// Idea: most fresh bonding curves die quietly, and buying them early-but-unproven
// loses a few percent a trade after fees. The curves that keep running are the ones
// that have already proven broad traction: several SOL of real reserves (which also
// lifts the per-order size cap, 1% of real reserves, to something worth trading),
// twenty-eight-plus distinct buying wallets, buy volume dominating sell volume, no
// creator selling, and recent momentum still positive but not vertical. Even those
// only get a modest stake (0.018-0.035 SOL): dev grading showed quality expectancy
// still negative after ~2.5% round-trip fees, so size is kept near filler level and
// the win comes from losing less, not from swinging bigger. Proven curves are rare
// anyway - only a handful per 6h window - while the guardrail wants round trips on
// at least 20 coins, so a second tier trades minimum-size filler positions on
// decent curves purely to clear that bar; if a filler later proves itself it can be
// upgraded with a second buy. Exits are fast and mechanical: filler banks +18% or
// cuts at -10% outright, quality takes a partial profit into strength, trails off
// its peak, and quiet/time exits recycle slots into fresh candidates.
// Pacing runs off the slot clock (6h is roughly 50k slots): filler flow is gated by
// how far the traded-coin count lags the pace needed for 20+, and late in the window
// the filler bar drops further rather than miss the guardrail.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- tunable parameters -----------------------------------------------------
const CYCLE_SLOTS = 50_000; // ~6h of slots; pacing clock for the 20-coin guardrail
const MIN_AGE_SLOTS = 12; // let the first prints land before judging a curve
const MOMO_LOOKBACK = 140; // slots (~1min) for the momentum read
const MAX_BUYS_PER_BATCH = 3;
const BUY_SLIPPAGE_BPS = 700;
const SELL_SLIPPAGE_BPS = 1_200;

// Tier A: proven traction, real stake.
const A_MIN_REAL_SOL = 6.5; // real reserves floor (1% cap then allows >= 0.065 SOL)
const A_MAX_REAL_SOL = 45; // beyond this the easy multiple is gone and dumps get heavy
const A_MIN_BUYERS = 28; // distinct buying wallets: demand broader proof before staking
const A_MIN_BUY_SHARE = 0.68; // buy SOL / (buy + sell SOL), lifetime
const A_MIN_AGE_SLOTS = 40; // the first seconds are mostly bundlers and noise
const A_MAX_AGE_SLOTS = 3_000;
const A_MOMO_MIN = 0.08; // still rising over the lookback, entered earlier in the move
const A_MOMO_MAX = 0.45; // ...but not a vertical candle we would be chasing
const A_MIN_RECENT_BUYERS = 8;
const A_MIN_RECENT_SHARE = 0.62;
const A_BASE_STAKE_SOL = 0.018; // quality expectancy still negative: stake near filler size
const A_MAX_STAKE_SOL = 0.035;

// Tier B: minimum-size filler for the 20-coin guardrail, decent-but-unproven curves.
const B_MIN_REAL_SOL = 1.1; // 1% cap then allows the 0.011 SOL filler stake
const B_MAX_REAL_SOL = 30;
const B_MIN_BUYERS = 6; // filler still needs real breadth, not just a live curve
const B_MIN_BUY_SHARE = 0.52;
const B_MAX_AGE_SLOTS = 4_000;
const B_MOMO_MIN = -0.05; // no falling knives, even at minimum size
const B_MOMO_MAX = 0.55;
const B_MIN_RECENT_BUYERS = 2;
const B_MIN_RECENT_SHARE = 0.5;
const B_STAKE_SOL = 0.011; // just over the 0.01 SOL round-trip guardrail

const HARD_STOP_RATIO = 0.82; // sell everything at -18% estimated value vs cost
const PARTIAL_TP_RATIO = 1.45; // bank half at +45%, let the rest run
const PARTIAL_TP_FRACTION = 0.5;
const TRAIL_ARM_RATIO = 1.22; // trailing stop arms once up 22%
const TRAIL_GIVEBACK = 0.16; // exit if value falls 16% below its peak ratio
const QUIET_SLOTS_SOFT = 200; // no trades for ~100s and not winning: leave
const QUIET_SLOTS_HARD = 600; // no trades for ~5min: leave regardless
const MAX_HOLD_SOFT = 3_000; // ~20min: leave unless clearly winning
const MAX_HOLD_HARD = 4_000; // ~33min: leave regardless
// -----------------------------------------------------------------------------

interface Snapshot {
  slot: number;
  price: number;
  realSol: number;
}

interface RecentTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface MintStats {
  createdSlot: number;
  creator: string;
  buyers: Set<string>;
  sellers: Set<string>;
  buyerCounts: Map<string, number>;
  creatorBuySol: number;
  buyCount: number;
  sellCount: number;
  buySol: number;
  sellSol: number;
  largestBuySol: number;
  creatorSold: boolean;
  creatorSellSol: number;
  firstPrice: number;
  peakPrice: number;
  lastTradeSlot: number;
  lastPrice: number;
  snapshots: Snapshot[];
  recent: RecentTrade[];
}

interface PositionMeta {
  entrySlot: number;
  peakRatio: number;
  partialTaken: boolean;
  creatorDumped: boolean;
  upgraded: boolean; // a filler position already topped up to a tier-A stake
  tierA: boolean; // opened (or upgraded) as a quality trade, not filler
}

const stats = new Map<string, MintStats>();
const meta = new Map<string, PositionMeta>();
const attempted = new Set<string>(); // mints we have bought or have a buy in flight for
const cooldownUntil = new Map<string, number>(); // retry time after a rejected/failed buy
const buyTierByClient = new Map<string, 'A' | 'B' | 'U'>(); // tier of each buy we sent
let orderCounter = 0;
let firstSlot = -1;
let cycleStartSlot = -1;
let cycleCoins = new Set<string>(); // distinct mints bought in the current pacing cycle
let lastPruneSlot = -1;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualQuote <= 0n || virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

// Fold one batch's events into per-mint statistics. The SDK state already tracks the
// latest reserves per curve; here we keep the flow history (who bought, how much,
// whether the creator sold) that the entry filter reads.
function ingest(batch: Batch): string[] {
  const touched: string[] = [];
  const seen = new Set<string>();
  for (const e of batch.events) {
    if (!seen.has(e.mint)) {
      seen.add(e.mint);
      touched.push(e.mint);
    }
    if (e.event === 'CreateEvent') {
      if (!stats.has(e.mint)) {
        const p = priceOf(BigInt(e.virtual_quote_reserves || '0'), BigInt(e.virtual_token_reserves || '0'));
        stats.set(e.mint, {
          createdSlot: e.slot,
          creator: e.creator || e.user || '',
          buyers: new Set<string>(),
          sellers: new Set<string>(),
          buyerCounts: new Map<string, number>(),
          creatorBuySol: 0,
          buyCount: 0,
          sellCount: 0,
          buySol: 0,
          sellSol: 0,
          largestBuySol: 0,
          creatorSold: false,
          creatorSellSol: 0,
          firstPrice: p,
          peakPrice: p,
          lastTradeSlot: e.slot,
          lastPrice: p,
          snapshots: p > 0 ? [{ slot: e.slot, price: p, realSol: 0 }] : [],
          recent: [],
        });
      }
      continue;
    }
    if (e.event !== 'TradeEvent') continue;
    let s = stats.get(e.mint);
    if (s === undefined) {
      // First sighting is a trade (curve created before the window): age is unknown,
      // so anchor it here and let the buyer/flow filters do the work.
      s = {
        createdSlot: e.slot,
        creator: e.creator || '',
        buyers: new Set<string>(),
        sellers: new Set<string>(),
        buyerCounts: new Map<string, number>(),
        creatorBuySol: 0,
        buyCount: 0,
        sellCount: 0,
        buySol: 0,
        sellSol: 0,
        largestBuySol: 0,
        creatorSold: false,
        creatorSellSol: 0,
        firstPrice: 0,
        peakPrice: 0,
        lastTradeSlot: e.slot,
        lastPrice: 0,
        snapshots: [],
        recent: [],
      };
      stats.set(e.mint, s);
    }
    const sol = Number(BigInt(e.quote_amount || e.sol_amount || '0')) / LAMPORTS;
    const p = priceOf(BigInt(e.virtual_quote_reserves || '0'), BigInt(e.virtual_token_reserves || '0'));
    const realSol = Number(BigInt(e.real_quote_reserves || '0')) / LAMPORTS;
    if (e.is_buy) {
      s.buyCount += 1;
      s.buySol += sol;
      if (sol > s.largestBuySol) s.largestBuySol = sol;
      if (s.buyers.size < 600) s.buyers.add(e.user);
      if (s.buyerCounts.size < 600 || s.buyerCounts.has(e.user)) {
        s.buyerCounts.set(e.user, (s.buyerCounts.get(e.user) ?? 0) + 1);
      }
      if (s.creator !== '' && e.user === s.creator) s.creatorBuySol += sol;
    } else {
      s.sellCount += 1;
      s.sellSol += sol;
      if (s.sellers.size < 600) s.sellers.add(e.user);
      if (s.creator !== '' && e.user === s.creator) {
        s.creatorSold = true;
        s.creatorSellSol += sol;
        const m = meta.get(e.mint);
        if (m !== undefined) m.creatorDumped = true;
      }
    }
    s.lastTradeSlot = e.slot;
    if (p > 0) {
      if (s.firstPrice === 0) s.firstPrice = p;
      if (p > s.peakPrice) s.peakPrice = p;
      s.lastPrice = p;
      const last = s.snapshots[s.snapshots.length - 1];
      if (last === undefined || e.slot - last.slot >= 8) {
        s.snapshots.push({ slot: e.slot, price: p, realSol });
        while (s.snapshots.length > 90) s.snapshots.shift();
      }
    }
    s.recent.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
    while (s.recent.length > 160) s.recent.shift();
  }
  return touched;
}

// Price change versus the snapshot nearest to `lookback` slots ago. Returns null when
// there is no snapshot old enough to judge (curve younger than the lookback).
function momentum(s: MintStats, slot: number, lookback: number): number | null {
  if (s.lastPrice <= 0) return null;
  const target = slot - lookback;
  let base: Snapshot | null = null;
  for (const snap of s.snapshots) {
    if (snap.slot <= target) base = snap;
    else break;
  }
  if (base === null || base.price <= 0) return null;
  return s.lastPrice / base.price - 1;
}

interface FlowRead {
  recentBuyers: number;
  netSol: number;
  buyShare: number;
  trades: number;
}

// Flow over the last `window` slots: fresh buyers arriving and net SOL direction are
// the difference between a live run and a curve being distributed into.
function recentFlow(s: MintStats, slot: number, window: number): FlowRead {
  const buyers = new Set<string>();
  let buySol = 0;
  let sellSol = 0;
  let trades = 0;
  for (let i = s.recent.length - 1; i >= 0; i--) {
    const t = s.recent[i];
    if (t.slot < slot - window) break;
    trades += 1;
    if (t.buy) {
      buySol += t.sol;
      buyers.add(t.user);
    } else {
      sellSol += t.sol;
    }
  }
  const total = buySol + sellSol;
  return {
    recentBuyers: buyers.size,
    netSol: buySol - sellSol,
    buyShare: total > 0 ? buySol / total : 0,
    trades,
  };
}

// Filler urgency from the pacing clock: 0 = on pace (filler only while it keeps us
// ahead of the 20-coin line), 1 = behind pace, 2 = late and short of 20, when the
// filler bar drops rather than miss the guardrail. The final window is 6h; on a
// longer dev window the clock rolls into a new cycle, keeping the same trade rate.
function fillerUrgency(slot: number): number {
  const elapsed = slot - cycleStartSlot;
  const coins = cycleCoins.size;
  if (elapsed > CYCLE_SLOTS * 0.7 && coins < 20) return 2;
  if (elapsed > CYCLE_SLOTS * 0.5 && coins < 12) return 2;
  const pace = (elapsed / CYCLE_SLOTS) * 24; // aim past 20 for failed-tx margin
  if (coins < pace - 2) return 1;
  return 0;
}

// Whether a filler buy is wanted at all right now: yes while the coin count is not
// already comfortably ahead of pace, no once 24+ coins are banked this cycle.
function fillerWanted(slot: number): boolean {
  const elapsed = slot - cycleStartSlot;
  if (cycleCoins.size >= 24) return false;
  const pace = (elapsed / CYCLE_SLOTS) * 24;
  return cycleCoins.size < pace + 2;
}

interface Candidate {
  mint: string;
  tier: 'A' | 'B' | 'U'; // quality, filler, or filler upgraded to quality
  score: number;
  stakeSol: number;
}

// Judge one mint as a possible entry. Tier A needs proven traction; tier B is the
// minimum-size guardrail filler; tier U tops up a held filler that has since proven
// itself. Returns null when no tier's filters pass.
function judge(state: BotState, mint: string, slot: number, urgency: number): Candidate | null {
  const s = stats.get(mint);
  const curve = state.curves.get(mint);
  if (s === undefined || curve === undefined || curve.complete) return null;
  const holding = state.positions.get(mint);
  const m = meta.get(mint);
  const upgradeable =
    holding !== undefined && m !== undefined && !m.upgraded && !m.tierA &&
    Number(holding.cost_lamports) / LAMPORTS < 0.03;
  if (holding !== undefined && !upgradeable) return null;
  if (holding === undefined && attempted.has(mint)) return null;
  const cool = cooldownUntil.get(mint);
  if (cool !== undefined && slot < cool) return null;

  const age = slot - s.createdSlot;
  if (age < MIN_AGE_SLOTS) return null;
  if (slot - s.lastTradeSlot > 60) return null; // must be trading right now
  if (s.creatorSold && s.creatorSellSol > 0.05) return null; // creator already exiting
  const totalSol = s.buySol + s.sellSol;
  if (totalSol <= 0) return null;
  const buyShare = s.buySol / totalSol;
  if (s.buySol > 0 && s.largestBuySol / s.buySol > 0.45) return null; // one wallet's show
  const peakDrawdown = s.peakPrice > 0 ? 1 - s.lastPrice / s.peakPrice : 0;

  const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
  const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
  const momo = momentum(s, slot, MOMO_LOOKBACK);
  if (momo === null) return null;
  const flow = recentFlow(s, slot, 220);
  if (flow.trades < 4 || flow.netSol <= 0) return null;

  // Quality score: breadth, pressure, momentum in the sweet band, speed of traction,
  // and a reserve band that prefers proven-but-not-exhausted curves. It ranks
  // candidates within a batch and scales the tier-A stake.
  const breadth = clamp(Math.log2(Math.max(1, s.buyers.size)) / 6, 0, 1);
  const pressure = clamp((buyShare - 0.5) * 2, 0, 1);
  const momoScore = clamp(1 - Math.abs(momo - 0.25) / 0.6, 0, 1);
  const speed = clamp(realSol / Math.max(1, age / 150), 0, 1); // SOL of reserves per ~minute
  const band = clamp(1 - Math.abs(Math.log2(Math.max(1, realSol)) - 3.4) / 2.6, 0, 1);
  const fresh = clamp(flow.recentBuyers / 14, 0, 1);
  const score =
    0.24 * breadth + 0.2 * pressure + 0.2 * momoScore + 0.14 * speed + 0.1 * band + 0.12 * fresh;

  let tierA =
    age >= A_MIN_AGE_SLOTS && age <= A_MAX_AGE_SLOTS &&
    realSol >= A_MIN_REAL_SOL && realSol <= A_MAX_REAL_SOL &&
    s.buyers.size >= A_MIN_BUYERS &&
    s.sellers.size <= s.buyers.size * 0.6 &&
    buyShare >= A_MIN_BUY_SHARE &&
    momo >= A_MOMO_MIN && momo <= A_MOMO_MAX &&
    flow.recentBuyers >= A_MIN_RECENT_BUYERS &&
    flow.buyShare >= A_MIN_RECENT_SHARE &&
    peakDrawdown <= 0.12 &&
    capSol >= 0.04;
  if (tierA) {
    // Wash-trading check: if many buyers are repeat wallets, breadth is fake.
    let repeats = 0;
    for (const count of s.buyerCounts.values()) if (count > 1) repeats += 1;
    if (s.buyers.size > 0 && repeats / s.buyers.size > 0.2) tierA = false;
  }
  if (tierA) {
    const stake = clamp(
      A_BASE_STAKE_SOL + score * (A_MAX_STAKE_SOL - A_BASE_STAKE_SOL),
      A_BASE_STAKE_SOL,
      A_MAX_STAKE_SOL,
    );
    return { mint, tier: upgradeable ? 'U' : 'A', score, stakeSol: Math.min(stake, capSol) };
  }
  if (holding !== undefined) return null; // held filler that has not proven itself

  // Tier B thresholds widen with urgency: behind pace, and especially late and short
  // of 20 coins, a merely-alive curve at minimum size beats missing the guardrail.
  const widen = urgency === 2 ? 1 : urgency === 1 ? 0.5 : 0;
  const tierB =
    age <= B_MAX_AGE_SLOTS + widen * 1_400 &&
    realSol >= B_MIN_REAL_SOL - widen * 0.15 && realSol <= B_MAX_REAL_SOL &&
    s.buyers.size >= B_MIN_BUYERS - widen * 3 &&
    buyShare >= B_MIN_BUY_SHARE - widen * 0.06 &&
    momo >= B_MOMO_MIN - widen * 0.13 && momo <= B_MOMO_MAX &&
    flow.recentBuyers >= B_MIN_RECENT_BUYERS - widen * 2 &&
    flow.buyShare >= B_MIN_RECENT_SHARE - widen * 0.07 &&
    peakDrawdown <= 0.42 + widen * 0.12 &&
    capSol >= B_STAKE_SOL;
  if (!tierB) return null;
  return { mint, tier: 'B', score: score - 1, stakeSol: B_STAKE_SOL };
}

// Estimated net SOL from selling `tokens` into the curve now: constant-product
// proceeds, less the ~1.25% curve fees and one tx fee. This is the exit yardstick.
function sellValueSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || tokens <= 0n) return 0;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves) / LAMPORTS;
  const t = Number(tokens);
  if (vt <= 0 || vq <= 0 || t <= 0) return 0;
  const gross = (vq * t) / (vt + t);
  return Math.max(0, gross * 0.9875 - Number(state.txFeeLamports()) / LAMPORTS);
}

function pendingFor(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

// Exit rules for every held position. Sells are full-position except the one partial
// take-profit; a pending sell suppresses duplicates until its fill reports back.
function exitOrders(state: BotState, slot: number, budget: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    if (orders.length >= budget) break;
    if (pendingFor(state, mint, 'sell')) continue;
    let m = meta.get(mint);
    if (m === undefined) {
      m = { entrySlot: slot, peakRatio: 1, partialTaken: false, creatorDumped: false, upgraded: false, tierA: false };
      meta.set(mint, m);
    }
    const costSol = Number(holding.cost_lamports) / LAMPORTS;
    if (costSol <= 0) continue;
    const valueSol = sellValueSol(state, mint, holding.token_amount);
    const ratio = valueSol / costSol;
    if (ratio > m.peakRatio) m.peakRatio = ratio;
    const held = slot - m.entrySlot;
    const s = stats.get(mint);
    const quietFor = s === undefined ? held : slot - s.lastTradeSlot;

    // Filler positions exit faster than quality ones: bank a modest win outright,
    // cut sooner, and free the slot for the next candidate.
    const isFiller = !m.tierA;
    const stopRatio = isFiller ? 0.9 : HARD_STOP_RATIO; // filler: cut at -10%, it only exists for the guardrail
    let fraction = 0;
    if (m.creatorDumped && held > 4) fraction = 1;
    else if (ratio <= stopRatio) fraction = 1;
    else if (pendingFor(state, mint, 'buy')) fraction = 0; // upgrade in flight: wait for it
    else if (isFiller && ratio >= 1.18) fraction = 1; // bank a modest filler win before it round-trips
    else if (m.peakRatio >= TRAIL_ARM_RATIO && ratio <= m.peakRatio * (1 - TRAIL_GIVEBACK)) fraction = 1;
    else if (!m.partialTaken && ratio >= PARTIAL_TP_RATIO) fraction = PARTIAL_TP_FRACTION;
    else if (quietFor >= QUIET_SLOTS_HARD) fraction = 1;
    else if (quietFor >= (isFiller ? 150 : QUIET_SLOTS_SOFT) && ratio < 0.98) fraction = 1;
    else if (held >= MAX_HOLD_HARD) fraction = 1;
    else if (held >= MAX_HOLD_SOFT && ratio < 1.3) fraction = 1;

    if (fraction <= 0) continue;
    let tokens = holding.token_amount;
    if (fraction < 1) {
      tokens = (holding.token_amount * BigInt(Math.round(fraction * 100))) / 100n;
      if (tokens <= 0n) continue;
      m.partialTaken = true;
    }
    orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SELL_SLIPPAGE_BPS });
  }
  return orders;
}

// Drop statistics for old, unheld curves so a long window cannot grow memory without
// bound; held and recently active mints always stay.
function prune(state: BotState, slot: number): void {
  if (slot - lastPruneSlot < 4_000) return;
  lastPruneSlot = slot;
  for (const [mint, s] of stats) {
    if (state.positions.has(mint) || attempted.has(mint)) continue;
    if (slot - s.lastTradeSlot > 9_000) stats.delete(mint);
  }
  for (const mint of [...meta.keys()]) {
    if (!state.positions.has(mint) && !pendingFor(state, mint, 'sell')) meta.delete(mint);
  }
}

await runBot({
  onHello(state) {
    // hello carries the caps and fees; nothing to precompute beyond noting the start.
    void state;
  },

  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) {
      firstSlot = slot;
      cycleStartSlot = slot;
    }
    if (slot - cycleStartSlot >= CYCLE_SLOTS) {
      cycleStartSlot = slot;
      cycleCoins = new Set<string>();
    }

    // Fills first: a filled buy starts its position clock and counts for pacing; a
    // rejected or failed buy frees the mint for a later retry after a short cooldown.
    for (const f of batch.fills) {
      if (f.side !== 'buy') continue;
      const tier = buyTierByClient.get(f.client_id);
      buyTierByClient.delete(f.client_id);
      if (f.status === 'filled') {
        cycleCoins.add(f.mint);
        let m = meta.get(f.mint);
        if (m === undefined) {
          m = { entrySlot: f.slot, peakRatio: 1, partialTaken: false, creatorDumped: false, upgraded: false, tierA: false };
          meta.set(f.mint, m);
        }
        if (tier === 'A') m.tierA = true;
        if (tier === 'U') {
          m.tierA = true;
          m.upgraded = true;
          m.entrySlot = f.slot; // the quality stake restarts the hold clock
          m.peakRatio = Math.max(m.peakRatio, 1);
        }
      } else {
        // Rejected or failed: a fresh mint may retry later; a held filler stays held
        // and may retry its upgrade after the cooldown.
        if (!state.positions.has(f.mint)) attempted.delete(f.mint);
        cooldownUntil.set(f.mint, slot + 30);
      }
    }

    const touched = ingest(batch);
    prune(state, slot);

    const maxOrders = state.hello.caps.max_orders_per_batch;
    const orders: OrderInput[] = exitOrders(state, slot, maxOrders);

    // Entries: only mints that traded in this batch can be fresh enough to judge.
    // Tier A/U buys are always wanted; tier B filler only while pacing needs it.
    // Filler may use all but one position slot (keeping room for a quality arrival),
    // unless urgency is high, when the guardrail outranks slot reservation.
    if (orders.length < maxOrders) {
      // Equity guard: if the book is bleeding, shrink quality stakes; if it is badly
      // down, stop quality buys altogether (minimum-size filler still runs).
      let equitySol = Number(state.cash) / LAMPORTS;
      for (const [mint, holding] of state.positions) {
        equitySol += sellValueSol(state, mint, holding.token_amount);
      }
      const startSol = Number(BigInt(state.hello.capital.lamports)) / LAMPORTS;
      const qualityAllowed = equitySol > startSol * 0.8;
      const stakeScale = equitySol < startSol * 0.92 ? 0.55 : 1;
      const urgency = fillerUrgency(slot);
      const wantFiller = fillerWanted(slot);

      const candidates: Candidate[] = [];
      for (const mint of touched) {
        if (pendingFor(state, mint, 'buy') || pendingFor(state, mint, 'sell')) continue;
        const c = judge(state, mint, slot, urgency);
        if (c === null) continue;
        if (c.tier === 'B' && !wantFiller) continue;
        if (c.tier !== 'B' && !qualityAllowed) continue;
        candidates.push(c);
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      let committed = state.committedPositionCount();
      const maxPositions = state.hello.caps.max_open_positions;
      let freeCash = state.freeCashLamports();
      const tx = state.txFeeLamports();
      let buys = 0;
      for (const c of candidates) {
        if (buys >= MAX_BUYS_PER_BATCH || orders.length >= maxOrders) break;
        if (c.tier === 'A' && committed >= maxPositions) continue;
        // Filler keeps one slot free for quality arrivals unless pacing is desperate.
        if (c.tier === 'B' && committed >= (urgency === 2 ? maxPositions : maxPositions - 1)) continue;
        const scaled = c.tier === 'B' ? c.stakeSol : c.stakeSol * stakeScale;
        const amount = BigInt(Math.floor(scaled * LAMPORTS));
        if (amount < 10_000_000n) continue; // guardrail round trip needs >= 0.01 SOL
        if (freeCash < amount + tx) continue;
        orderCounter += 1;
        const clientId = `b${orderCounter}`;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
          client_id: clientId,
        });
        buyTierByClient.set(clientId, c.tier);
        attempted.add(c.mint);
        if (c.tier === 'A' || c.tier === 'B') committed += 1;
        freeCash -= amount + tx;
        buys += 1;
      }
    }
    return orders;
  },

  onDone() {
    // The harness flattens open positions itself; nothing to send after done.
  },
});
