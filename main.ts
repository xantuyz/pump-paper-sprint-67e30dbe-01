// Lentera Sprint — a selective graduation-momentum paper trader for pump.fun replays.
//
// Design notes (why these knobs):
// * The final window is only 6 hours, yet the guardrail wants a round trip of at
//   least 0.01 SOL on at least 20 distinct mints. So the bot paces distinct
//   mints against elapsed slots and, late in the window, relaxes its filters
//   into small "qualifying probes" rather than discovering at the end that it
//   traded too few coins. Probes are tiny (0.02 SOL) so qualifying cannot sink
//   the book.
// * Fees are roughly 125 bps a side plus a fixed tx fee, so churn is the enemy:
//   one entry per mint, no re-entries, a hard distinct-mint budget, and exits
//   that are single full sells. The dev leaderboard's cautionary tale traded
//   217 mints and lost about a fifth of the bankroll; this bot trades a few
//   dozen at most.
// * Entries require real SOL already in the curve (someone else validated the
//   coin), broad buyer participation (not one wallet painting the tape), buy
//   dominance over the last few minutes, and momentum that is positive but not
//   yet vertical. Buying the first seconds of a launch is a lottery ticket;
//   buying proven flow heading toward graduation is a trade.
// * Risk is capped three ways: stake scales with curve depth (the harness caps a buy at 1% of
//   real reserves anyway) and winners are allowed to run: a wide trailing
//   stop banks momentum coins only after a deep retrace from their peak,
//   because pump.fun winners tend to multiply rather than mean-revert, at most four positions are open at
//   once, and new entries stop once equity has drawn down a few percent —
//   finishing above holding cash matters more than squeezing the last trade.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const SLOTS_PER_HOUR = 9_000; // ~400 ms slots

interface TapePoint {
  slot: number;
  price: number;
  buySol: number;
  sellSol: number;
}

interface Coin {
  mint: string;
  createdSlot: number | null;
  firstSlot: number;
  lastSlot: number;
  trades: number;
  buyers: Set<string>;
  tape: TapePoint[];
  realSol: number;
  price: number;
  complete: boolean;
}

interface Held {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  stakeSol: number;
  lastSellSlot: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const everBought = new Set<string>();
const lastAttempt = new Map<string, number>();
let startSlot: number | null = null;
let lastEntrySlot = -10_000;
let peakEquitySol = 10;

function coinFor(mint: string, slot: number): Coin {
  let coin = coins.get(mint);
  if (coin === undefined) {
    coin = {
      mint,
      createdSlot: null,
      firstSlot: slot,
      lastSlot: slot,
      trades: 0,
      buyers: new Set<string>(),
      tape: [],
      realSol: 0,
      price: 0,
      complete: false,
    };
    coins.set(mint, coin);
  }
  return coin;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function ingest(batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const event of batch.events) {
    const coin = coinFor(event.mint, event.slot);
    coin.lastSlot = event.slot;
    touched.add(event.mint);
    if (event.event === 'CreateEvent') {
      coin.createdSlot = event.slot;
      coin.price = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
      coin.realSol = 0;
    } else if (event.event === 'TradeEvent') {
      coin.trades += 1;
      coin.price = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
      coin.realSol = Number(BigInt(event.real_quote_reserves)) / LAMPORTS;
      const sol = Number(BigInt(event.quote_amount)) / LAMPORTS;
      if (event.is_buy) coin.buyers.add(event.user);
      coin.tape.push({
        slot: event.slot,
        price: coin.price,
        buySol: event.is_buy ? sol : 0,
        sellSol: event.is_buy ? 0 : sol,
      });
      // Keep roughly the last hour of tape; older points only cost memory.
      while (coin.tape.length > 0 && coin.tape[0].slot < event.slot - SLOTS_PER_HOUR) {
        coin.tape.shift();
      }
    } else {
      coin.complete = true;
    }
  }
  return touched;
}

interface WindowStats {
  buySol: number;
  sellSol: number;
  priceThen: number;
  trades: number;
}

function windowStats(coin: Coin, now: number, span: number): WindowStats {
  let buySol = 0;
  let sellSol = 0;
  let trades = 0;
  let priceThen = 0;
  for (const point of coin.tape) {
    if (point.slot < now - span) {
      priceThen = point.price;
      continue;
    }
    if (priceThen === 0) priceThen = point.price;
    buySol += point.buySol;
    sellSol += point.sellSol;
    trades += 1;
  }
  return { buySol, sellSol, priceThen, trades };
}

function equitySol(state: BotState): number {
  let equity = Number(state.cash) / LAMPORTS;
  for (const [mint, position] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined) continue;
    const mark = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    equity += (Number(position.token_amount) * mark * 0.9875) / LAMPORTS;
  }
  return equity;
}

function distinctBudget(elapsedSlots: number): number {
  const hours = elapsedSlots / SLOTS_PER_HOUR;
  return Math.min(36, Math.floor(11 + hours * 4.2));
}

interface Candidate {
  coin: Coin;
  score: number;
  stakeSol: number;
  probe: boolean;
}

function evaluate(coin: Coin, now: number, elapsed: number, equity: number): Candidate | null {
  if (coin.complete || coin.price <= 0) return null;
  if (everBought.has(coin.mint) || held.has(coin.mint)) return null;
  if (now - (lastAttempt.get(coin.mint) ?? -10_000) < 900) return null;
  const age = coin.createdSlot === null ? now - coin.firstSlot : now - coin.createdSlot;
  if (age < 30 || age > 13_500) return null;

  const distinct = everBought.size;
  const hours = elapsed / SLOTS_PER_HOUR;
  // Late-window qualifying mode: the 20-mint guardrail outranks selectivity,
  // but only with probe stakes.
  const probeMode = (hours > 4 && distinct < 24) || (hours > 2.5 && distinct < 13);

  const recent = windowStats(coin, now, 600);
  const quicker = windowStats(coin, now, 150);
  const flow = recent.buySol + recent.sellSol;
  if (flow <= 0) return null;
  const buyShare = recent.buySol / flow;
  const momentum = recent.priceThen > 0 ? coin.price / recent.priceThen - 1 : 0;
  const quickMomentum = quicker.priceThen > 0 ? coin.price / quicker.priceThen - 1 : 0;

  if (probeMode) {
    if (coin.realSol < 2.5 || coin.trades < 8 || coin.buyers.size < 5) return null;
    if (buyShare < 0.5 || momentum < -0.05 || momentum > 1.6) return null;
    return { coin, score: buyShare + Math.min(momentum, 0.5), stakeSol: 0.02, probe: true };
  }

  if (equity < 9.55) return null; // drawdown cap: protect the above-cash finish
  if (coin.realSol < 6 || coin.realSol > 72) return null;
  if (coin.trades < 18 || coin.buyers.size < 10) return null;
  if (recent.buySol < 1.1 || buyShare < 0.62) return null;
  if (momentum < 0.07 || momentum > 1.15) return null;
  if (quickMomentum < -0.03) return null; // flow already rolling over

  const depthStake = coin.realSol * 0.010;
  const conviction = 0.8 + Math.min(0.6, buyShare - 0.5) + Math.min(0.4, momentum);
  const stakeSol = Math.min(0.55, Math.max(0.08, depthStake * conviction));
  const score =
    Math.log1p(recent.buySol) + buyShare * 1.4 + Math.min(momentum, 0.8) + Math.min(coin.buyers.size, 60) / 90;
  return { coin, score, stakeSol, probe: false };
}

function exitOrders(state: BotState, now: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, position] of state.positions) {
    const coin = coins.get(mint);
    const info = held.get(mint);
    if (coin === undefined || info === undefined) continue;
    if (now - info.lastSellSlot < 25) continue;
    let pendingSell = false;
    for (const pending of state.pending.values()) {
      if (pending.order.mint === mint && pending.order.side === 'sell') pendingSell = true;
    }
    if (pendingSell) continue;

    if (coin.price > info.peakPrice) info.peakPrice = coin.price;
    const gain = info.entryPrice > 0 ? coin.price / info.entryPrice - 1 : 0;
    const peakGain = info.entryPrice > 0 ? info.peakPrice / info.entryPrice - 1 : 0;
    const heldSlots = now - info.entrySlot;
    const recent = windowStats(coin, now, 300);
    const flow = recent.buySol + recent.sellSol;
    const sellShare = flow > 0 ? recent.sellSol / flow : 0;

    const takeProfit = gain >= 1.20;
    const trailing = peakGain >= 0.50 && coin.price <= info.peakPrice * 0.78;
    const stopLoss = gain <= -0.25;
    const flowFlip = heldSlots > 300 && sellShare > 0.72 && gain < 0.04;
    const stale = heldSlots > 4_500 && gain < 0.05;
    const hardStop = heldSlots > 18_000;
    const quiet = now - coin.lastSlot > 1_100 && heldSlots > 600;

    if (takeProfit || trailing || stopLoss || flowFlip || stale || hardStop || quiet) {
      info.lastSellSlot = now;
      orders.push({
        side: 'sell',
        mint,
        token_amount: position.token_amount,
        max_slippage_bps: 600,
      });
    }
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (startSlot === null) startSlot = batch.slot;
    const now = batch.slot;
    const elapsed = now - startSlot;
    const touched = ingest(batch);

    // Reconcile held bookkeeping with fills the account already reflects.
    for (const fill of batch.fills) {
      if (fill.side === 'buy' && fill.status !== 'filled') {
        // A rejected or failed buy never traded: refund its distinct-mint
        // budget slot instead of letting slippage rejects starve the book.
        everBought.delete(fill.mint);
        held.delete(fill.mint);
        lastAttempt.set(fill.mint, now);
      }
      if (fill.side === 'buy' && fill.status === 'filled') {
        const coin = coins.get(fill.mint);
        if (coin !== undefined && !held.has(fill.mint)) {
          held.set(fill.mint, {
            entrySlot: now,
            entryPrice: coin.price,
            peakPrice: coin.price,
            stakeSol: Number(BigInt(fill.quote_lamports)) / LAMPORTS,
            lastSellSlot: -10_000,
          });
        }
      }
      if (fill.side === 'sell' && fill.status === 'filled' && !state.positions.has(fill.mint)) {
        held.delete(fill.mint);
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) {
        let pendingBuy = false;
        for (const pending of state.pending.values()) {
          if (pending.order.mint === mint && pending.order.side === 'buy') pendingBuy = true;
        }
        if (!pendingBuy) held.delete(mint);
      }
    }

    const orders = exitOrders(state, now);
    const equity = equitySol(state);
    if (equity > peakEquitySol) peakEquitySol = equity;

    const openCount = state.committedPositionCount();
    const budget = distinctBudget(elapsed);
    if (openCount >= 4 || everBought.size >= budget) return orders;
    if (now - lastEntrySlot < 35) return orders;
    if (peakEquitySol - equity > 0.55 && everBought.size >= 24) return orders;

    const candidates: Candidate[] = [];
    for (const mint of touched) {
      const coin = coins.get(mint);
      if (coin === undefined) continue;
      const candidate = evaluate(coin, now, elapsed, equity);
      if (candidate !== null) candidates.push(candidate);
    }
    candidates.sort((a, b) => b.score - a.score);

    let slotsLeft = Math.min(2, 4 - openCount, budget - everBought.size);
    for (const candidate of candidates) {
      if (slotsLeft <= 0) break;
      const cap = Number(state.maxBuyLamports(candidate.coin.mint)) / LAMPORTS;
      const stake = Math.min(candidate.stakeSol, cap * 0.92);
      if (stake < 0.012) continue;
      const free = Number(state.freeCashLamports()) / LAMPORTS;
      if (stake > free - 0.05) continue;
      everBought.add(candidate.coin.mint);
      held.set(candidate.coin.mint, {
        entrySlot: now,
        entryPrice: candidate.coin.price,
        peakPrice: candidate.coin.price,
        stakeSol: stake,
        lastSellSlot: -10_000,
      });
      orders.push({
        side: 'buy',
        mint: candidate.coin.mint,
        quote_lamports: BigInt(Math.floor(stake * LAMPORTS)),
        max_slippage_bps: candidate.probe ? 400 : 300,
      });
      lastEntrySlot = now;
      slotsLeft -= 1;
    }
    return orders;
  },
});
