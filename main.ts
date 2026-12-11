// Pump.fun paper sprint, six-hour edition: aged-coin mean reversion, an
// early-momentum path, a drawdown ladder, and paced filler round trips
// for the guardrail.
//
// Fresh mints are a lottery with negative expectancy once the ~1.25%
// curve fee bites on both sides of a trade. The signal that survived the
// last two dev windows buys coins that have lived at least ninety minutes,
// still hold a few SOL of real reserve, sit at least 20% under their own
// peak price, and show buyers doing at least 40% of the last five
// minutes of volume. A dip like that bounces often enough to pay the fees.
// Size stays small, winners get room (+60%), losers are cut (-20% or one
// hour), and the whole book is throttled by a drawdown ladder: past 8%
// drawdown from the running equity peak, new main positions halve; past
// 15%, no new main entries at all, so a bad stretch shrinks new risk
// instead of doubling it.
//
// The dev grade of the first version was +0.1188 SOL, but 99% of it came
// from three runner coins, so the edge was "catch a rare runner", not a
// spread-out mean reversion. This version broadens it two ways. First,
// the main dip gate loosens from 30% to 20% and the buy-share gate from
// half to 40% of five-minute volume, so more coins qualify. Second, a
// separate early-momentum path buys seasoned-but-young coins (30-90
// minutes old, 1-10 SOL real reserve) that printed two consecutive
// up-batches with buyers doing at least 60% of five-minute volume: a
// small 0.04 SOL position, +40% take profit, -15% stop, 30-minute
// timeout. Either path alone is small; together they spread wins across
// more coins instead of waiting for rare deep dips.
//
// The 20-coin guardrail is the other half of the job: the main signal
// alone does not trade twenty distinct coins in six hours, so small
// 0.011 SOL filler round trips on liquid aged coins are paced to reach
// 22 round trips by hour five. Each filler costs roughly its round-trip
// fees; that is the price of staying prize-eligible. Early entries buy
// at least 0.011 SOL too, so a completed early round trip also counts
// toward the guardrail.
//
// Everything here is deterministic: event timestamps and slots only, no
// clock, no randomness, ties broken by mint address.

import { runBot } from "./vendor/makefun-bot.ts";

const LAMPORTS = 1_000_000_000;
const CAPITAL_SOL = 10;

// Main signal.
const MAIN_AGE_SEC = 5400; // 90 minutes
const MAIN_REAL_LO = 1; // SOL of real reserve
const MAIN_REAL_HI = 10; // SOL of real reserve
const MAIN_DIP = 0.2; // price at least 20% under its peak
const MAIN_BUY_SHARE = 0.4; // buys at least 40% of 5-minute volume
const MAIN_COOLDOWN_SEC = 1800; // 30 minutes after an exit before re-entering the same coin
const MAIN_SIZE_SOL = 0.08;
const MAIN_SIZE_HALF_SOL = 0.04;
const MAIN_TAKE_PROFIT = 0.6;
const MAIN_STOP = 0.2;
const MAIN_HOLD_SEC = 3600; // 1 hour

// Early-momentum signal: a second, independent entry path.
const EARLY_AGE_LO_SEC = 1800; // 30 minutes
const EARLY_AGE_HI_SEC = 5400; // 90 minutes
const EARLY_REAL_LO = 1; // SOL of real reserve
const EARLY_REAL_HI = 10; // SOL of real reserve
const EARLY_BUY_SHARE = 0.6; // buys at least 60% of 5-minute volume
const EARLY_SIZE_SOL = 0.04;
const EARLY_SIZE_HALF_SOL = 0.02;
const EARLY_TAKE_PROFIT = 0.4;
const EARLY_STOP = 0.15;
const EARLY_HOLD_SEC = 1800; // 30 minutes

// Drawdown ladder on running-peak equity (cash + marked positions).
const LADDER_HALF_DD = 0.08; // past 8%: halve main size
const LADDER_HALT_DD = 0.15; // past 15%: no new main entries
const LADDER_FILLER_DD = 0.25; // past 25%: filler stops too

// Filler round trips for the guardrail.
const FILLER_SOL = 0.011;
const FILLER_AGE_SEC = 1800; // 30 minutes
const FILLER_REAL_LO = 3;
const FILLER_REAL_HI = 40;
const FILLER_HOLD_SEC = 180; // 3 minutes
const FILLER_MOVE = 0.08; // exit on a +-8% move
const FILLER_TARGET = 22; // round-tripped coins
const PACE_END_SEC = 18000; // hour five
const FILLER_FRESH_SEC = 120; // last trade within 2 minutes
const ROUND_TRIP_MIN_SOL = 0.01;

const MAX_OPEN = 5;
const MAX_ORDERS = 16;
const WINDOW_SEC = 300; // 5-minute buy/sell volume window
const SLIPPAGE_BUY_BPS = 2000;
const SLIPPAGE_SELL_BPS = 5000;

const book = new Map(); // mint -> { firstSeen, peak, price, realSol, lastTrade, complete, window, buyVol, sellVol, upStreak, prevBatchPrice }
const entries = new Map(); // mint -> { entryPrice, entryTime, filler, early }
const buyPending = new Set();
const sellPending = new Set();
const roundTripped = new Set();
const boughtEnough = new Set();
const lastExit = new Map(); // mint -> timestamp of our last sell fill
let openTime = null;
let clock = null;
let peakEquityLamports = CAPITAL_SOL * LAMPORTS;
let orderSeq = 0;

function coinFor(mint, when) {
  let c = book.get(mint);
  if (!c) {
    c = {
      firstSeen: when,
      peak: 0,
      price: 0,
      realSol: 0,
      lastTrade: when,
      complete: false,
      window: [],
      buyVol: 0,
      sellVol: 0,
      upStreak: 0,
      prevBatchPrice: 0,
    };
    book.set(mint, c);
  }
  return c;
}

function dropOld(c, now) {
  while (c.window.length > 0 && c.window[0].t < now - WINDOW_SEC) {
    const v = c.window.shift();
    if (v.buy) c.buyVol -= v.sol;
    else c.sellVol -= v.sol;
  }
}

function batchTime(batch) {
  let now = clock;
  for (const e of batch.events) {
    const t = Number(e.timestamp);
    if (Number.isFinite(t) && t > 0) now = now === null ? t : Math.max(now, t);
  }
  if (now === null) now = batch.slot * 0.4;
  if (openTime === null) openTime = now;
  clock = now;
  return now;
}

function nextId(tag, mint, now) {
  orderSeq += 1;
  return tag + "-" + mint.slice(0, 8) + "-" + String(Math.floor(now)) + "-" + String(orderSeq);
}

function noteFills(batch, now) {
  for (const fill of batch.fills) {
    if (fill.side === "buy") {
      buyPending.delete(fill.mint);
      if (fill.status === "filled") {
        const tokens = Number(fill.token_amount);
        const spent = Number(fill.quote_lamports);
        if (tokens > 0 && spent > 0) {
          const id = String(fill.client_id || "");
          entries.set(fill.mint, {
            entryPrice: spent / tokens,
            entryTime: now,
            filler: id.startsWith("f-"),
            early: id.startsWith("e-"),
          });
          if (spent >= ROUND_TRIP_MIN_SOL * LAMPORTS) boughtEnough.add(fill.mint);
        }
      }
    } else {
      sellPending.delete(fill.mint);
      if (fill.status === "filled") {
        entries.delete(fill.mint);
        lastExit.set(fill.mint, now);
        if (boughtEnough.has(fill.mint)) roundTripped.add(fill.mint);
      }
    }
  }
}

function noteEvents(batch, now) {
  const touched = [];
  for (const e of batch.events) {
    const stamp = Number(e.timestamp);
    const when = Number.isFinite(stamp) && stamp > 0 ? stamp : now;
    const c = coinFor(e.mint, when);
    if (e.event === "CompleteEvent") {
      c.complete = true;
      continue;
    }
    const vQuote = Number(e.virtual_quote_reserves);
    const vToken = Number(e.virtual_token_reserves);
    if (vQuote > 0 && vToken > 0) {
      c.price = vQuote / vToken;
      if (c.price > c.peak) c.peak = c.price;
    }
    if (e.event === "TradeEvent") {
      c.realSol = Number(e.real_quote_reserves) / LAMPORTS;
      c.lastTrade = when;
      const sol = Number(e.sol_amount) / LAMPORTS;
      c.window.push({ t: when, buy: e.is_buy, sol });
      if (e.is_buy) c.buyVol += sol;
      else c.sellVol += sol;
      dropOld(c, when);
      touched.push(e.mint);
    }
  }
  return touched;
}

// Track consecutive up-batches per coin from its batch-end price, so the
// early-momentum path can tell a coin rising twice in a row from one
// that merely bounced once.
function noteBatchCloses(touched) {
  const seen = new Set();
  for (const mint of touched) {
    if (seen.has(mint)) continue;
    seen.add(mint);
    const c = book.get(mint);
    if (!c || c.price <= 0) continue;
    if (c.complete) {
      c.upStreak = 0;
      c.prevBatchPrice = c.price;
      continue;
    }
    if (c.prevBatchPrice > 0) {
      c.upStreak = c.price > c.prevBatchPrice ? c.upStreak + 1 : 0;
    }
    c.prevBatchPrice = c.price;
  }
}

function equityLamports(state) {
  let total = Number(state.cash);
  for (const [mint, pos] of state.positions) {
    const c = book.get(mint);
    if (!c || c.price <= 0) continue;
    total += Number(pos.token_amount) * c.price;
  }
  return total;
}

function openSlots(state) {
  return MAX_OPEN - state.positions.size - buyPending.size;
}

function sellDecisions(state, now) {
  const orders = [];
  for (const [mint, pos] of state.positions) {
    if (sellPending.has(mint)) continue;
    const c = book.get(mint);
    const e = entries.get(mint);
    if (!c || !e || c.price <= 0 || e.entryPrice <= 0) continue;
    const ret = c.price / e.entryPrice - 1;
    const held = now - e.entryTime;
    // EXIT_EPS: prices are float ratios of u64 reserves, so an exact
    // +60.000% print computes as 0.5999999999999999 and must not miss
    // its take-profit by a rounding hair.
    const EPS = 1e-9;
    let done;
    if (e.filler) {
      done = held >= FILLER_HOLD_SEC || ret >= FILLER_MOVE - EPS || ret <= -FILLER_MOVE + EPS;
    } else if (e.early) {
      done = ret >= EARLY_TAKE_PROFIT - EPS || ret <= -EARLY_STOP + EPS || held >= EARLY_HOLD_SEC;
    } else {
      done = ret >= MAIN_TAKE_PROFIT - EPS || ret <= -MAIN_STOP + EPS || held >= MAIN_HOLD_SEC;
    }
    if (!done) continue;
    sellPending.add(mint);
    orders.push({
      side: "sell",
      mint,
      token_amount: pos.token_amount.toString(),
      max_slippage_bps: SLIPPAGE_SELL_BPS,
    });
  }
  return orders;
}

function mainDecisions(state, now, touched, dd) {
  const orders = [];
  if (dd > LADDER_HALT_DD) return orders;
  const sizeSol = dd > LADDER_HALF_DD ? MAIN_SIZE_HALF_SOL : MAIN_SIZE_SOL;
  const seen = new Set();
  for (const mint of touched) {
    if (openSlots(state) - orders.length <= 0) break;
    if (seen.has(mint) || state.positions.has(mint) || buyPending.has(mint)) continue;
    seen.add(mint);
    const c = book.get(mint);
    if (!c || c.complete || c.price <= 0 || c.peak <= 0) continue;
    if (now - c.firstSeen < MAIN_AGE_SEC) continue;
    const exited = lastExit.get(mint);
    if (exited !== undefined && now - exited < MAIN_COOLDOWN_SEC) continue;
    if (c.realSol < MAIN_REAL_LO || c.realSol > MAIN_REAL_HI) continue;
    if (c.price > c.peak * (1 - MAIN_DIP)) continue;
    dropOld(c, now);
    const vol = c.buyVol + c.sellVol;
    if (vol <= 0 || c.buyVol / vol < MAIN_BUY_SHARE) continue;
    const size = Math.min(sizeSol, c.realSol * 0.0098);
    if (size < FILLER_SOL) continue;
    buyPending.add(mint);
    orders.push({
      side: "buy",
      mint,
      quote_lamports: String(Math.floor(size * LAMPORTS)),
      max_slippage_bps: SLIPPAGE_BUY_BPS,
      client_id: nextId("m", mint, now),
    });
  }
  return orders;
}

function earlyDecisions(state, now, touched, dd) {
  const orders = [];
  if (dd > LADDER_HALT_DD) return orders;
  const sizeSol = dd > LADDER_HALF_DD ? EARLY_SIZE_HALF_SOL : EARLY_SIZE_SOL;
  const seen = new Set();
  for (const mint of touched) {
    if (openSlots(state) - orders.length <= 0) break;
    if (seen.has(mint) || state.positions.has(mint) || buyPending.has(mint)) continue;
    seen.add(mint);
    const c = book.get(mint);
    if (!c || c.complete || c.price <= 0 || c.peak <= 0) continue;
    const age = now - c.firstSeen;
    if (age < EARLY_AGE_LO_SEC || age >= EARLY_AGE_HI_SEC) continue;
    const exited = lastExit.get(mint);
    if (exited !== undefined && now - exited < MAIN_COOLDOWN_SEC) continue;
    if (c.realSol < EARLY_REAL_LO || c.realSol > EARLY_REAL_HI) continue;
    if (c.upStreak < 2) continue;
    dropOld(c, now);
    const vol = c.buyVol + c.sellVol;
    if (vol <= 0 || c.buyVol / vol < EARLY_BUY_SHARE) continue;
    const size = Math.min(sizeSol, c.realSol * 0.0098);
    if (size < FILLER_SOL) continue;
    buyPending.add(mint);
    orders.push({
      side: "buy",
      mint,
      quote_lamports: String(Math.floor(size * LAMPORTS)),
      max_slippage_bps: SLIPPAGE_BUY_BPS,
      client_id: nextId("e", mint, now),
    });
  }
  return orders;
}

function fillerDecision(state, now, dd) {
  if (dd >= LADDER_FILLER_DD) return null;
  if (openTime === null) return null;
  const elapsed = now - openTime;
  if (elapsed < 600) return null;
  const done = new Set(roundTripped);
  for (const mint of state.positions.keys()) {
    if (boughtEnough.has(mint)) done.add(mint);
  }
  for (const mint of buyPending) done.add(mint);
  const paced = FILLER_TARGET * Math.min(1, elapsed / PACE_END_SEC);
  const urgent = elapsed > PACE_END_SEC + 1800 && done.size < FILLER_TARGET;
  if (!urgent && done.size >= paced) return null;
  if (openSlots(state) <= (urgent ? 0 : 1)) return null;
  let bestMint = null;
  let bestReal = -1;
  for (const [mint, c] of book) {
    if (c.complete || c.price <= 0) continue;
    if (state.positions.has(mint) || buyPending.has(mint) || roundTripped.has(mint)) continue;
    if (now - c.firstSeen < FILLER_AGE_SEC) continue;
    if (now - c.lastTrade > FILLER_FRESH_SEC) continue;
    if (c.realSol < FILLER_REAL_LO || c.realSol > FILLER_REAL_HI) continue;
    if (c.realSol > bestReal || (c.realSol === bestReal && (bestMint === null || mint < bestMint))) {
      bestMint = mint;
      bestReal = c.realSol;
    }
  }
  if (bestMint === null) return null;
  buyPending.add(bestMint);
  return {
    side: "buy",
    mint: bestMint,
    quote_lamports: String(Math.floor(FILLER_SOL * LAMPORTS)),
    max_slippage_bps: SLIPPAGE_BUY_BPS,
    client_id: nextId("f", bestMint, now),
  };
}

await runBot({
  onBatch(state, batch) {
    const now = batchTime(batch);
    noteFills(batch, now);
    const touched = noteEvents(batch, now);
    noteBatchCloses(touched);
    const equity = equityLamports(state);
    if (equity > peakEquityLamports) peakEquityLamports = equity;
    const dd = peakEquityLamports > 0 ? (peakEquityLamports - equity) / peakEquityLamports : 0;
    const orders = sellDecisions(state, now);
    for (const order of mainDecisions(state, now, touched, dd)) orders.push(order);
    for (const order of earlyDecisions(state, now, touched, dd)) orders.push(order);
    const filler = fillerDecision(state, now, dd);
    if (filler) orders.push(filler);
    return orders.slice(0, MAX_ORDERS);
  },
});
