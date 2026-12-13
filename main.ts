// Settled-launch rider for the pump.fun 6h paper replay.
//
// Idea: the first slots of a launch are mostly snipers and the creator's own
// bundle. A launch that, 2-10 slots after creation, already holds at least
// 1 SOL of real reserve with a creator buy that shows skin but no bundle
// (0.1-1.5 SOL), without the creator selling, with at least five outside
// buyers, and without one outside wallet supplying more than 80% of the
// buy volume has shown broad, settled demand rather than a
// single actor painting the curve. Ride that demand briefly with a small,
// reserve-capped stake and mechanical exits; never average down, never
// re-enter a mint, and leave at once if the creator sells.
//
// Sizing: stake = min(0.5 SOL, 1% of real reserve) -- the harness order cap
// is 100 bps of real reserve, so the stake can never be size-rejected, and
// at the 1 SOL reserve floor it is still >= 0.01 SOL, the guardrail round
// trip minimum. At most 5 positions (the harness cap), so worst-case
// exposure is bounded well inside the 50% drawdown guardrail on 10 SOL.
//
// Exits (all ratios are estimated sell value / cost, fees deducted):
// take-profit, stop-loss, a trailing stop armed after a run-up, a maximum
// hold, a stale exit when the tape goes quiet, and an immediate exit on a
// creator sell. Parameters were chosen from a sweep over the dev window,
// taking the middle of a flat region rather than the single best point, so
// the unseen final window is not being fit coin by coin.
//
// Deterministic: no clock, no environment, no randomness; every decision
// uses only slot numbers and curve state delivered by the harness.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// Exit parameters (swept; see README). Ratios are fractions of cost.
const P = { tp: 0.20, sl: 0.15, arm: 0.10, trail: 0.06, hold: 600, stale: 240, slip: 1800 };

const SOL = Number(LAMPORTS_PER_SOL);
const MIN_RESERVE = 1.0 * SOL; // real SOL reserve floor at entry
const MAX_CREATOR_BUY = 1.5 * SOL; // creator buy ceiling at entry
const MIN_CREATOR_BUY = 0.1 * SOL; // creator must have some skin in the launch
const MAX_STAKE = 0.5 * SOL;
const MAX_OUTSIDE_SHARE = 0.8; // one non-creator wallet's share of buy volume
const ENTRY_MIN_AGE = 2; // slots after CreateEvent
const ENTRY_MAX_AGE = 10;
const FEE_RATE = 0.0125; // protocol + creator fallback bps, for valuation
const TX_FEE = 105_000; // base + priority lamports per order

interface Launch {
  createdSlot: number;
  creator: string;
  creatorBuy: number;
  creatorSold: boolean;
  totalBuy: number;
  outsideBuy: Map<string, number>;
  lastTradeSlot: number;
  attempted: boolean;
}

interface Held {
  entrySlot: number;
  peak: number; // best value/cost ratio seen
  selling: boolean;
}

const launches = new Map<string, Launch>();
const held = new Map<string, Held>();

function launchOf(mint: string, slot: number, creator: string): Launch {
  let l = launches.get(mint);
  if (!l) {
    l = {
      createdSlot: slot,
      creator,
      creatorBuy: 0,
      creatorSold: false,
      totalBuy: 0,
      outsideBuy: new Map(),
      lastTradeSlot: slot,
      attempted: false,
    };
    launches.set(mint, l);
  }
  return l;
}

function observe(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      launchOf(e.mint, e.slot, e.creator);
    } else if (e.event === 'TradeEvent') {
      const l = launchOf(e.mint, e.slot, e.creator);
      l.lastTradeSlot = e.slot;
      const amount = Number(BigInt(e.quote_amount));
      if (e.is_buy) {
        l.totalBuy += amount;
        if (e.user === l.creator) l.creatorBuy += amount;
        else l.outsideBuy.set(e.user, (l.outsideBuy.get(e.user) ?? 0) + amount);
      } else if (e.user === l.creator) {
        l.creatorSold = true;
      }
    }
  }
  for (const f of batch.fills) {
    if (f.side === 'sell' && f.status !== 'rejected') {
      const h = held.get(f.mint);
      if (h) h.selling = false;
    }
  }
}

// Estimated lamports received for selling the whole position now:
// constant-product output on virtual reserves, less curve and tx fees.
function sellValue(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  const vt = Number(c.virtual_token_reserves);
  const vq = Number(c.virtual_quote_reserves);
  const t = Number(tokens);
  const gross = (vq * t) / (vt + t);
  return Math.max(0, gross * (1 - FEE_RATE) - TX_FEE);
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of state.positions) {
    let h = held.get(mint);
    if (!h) {
      h = { entrySlot: batch.slot, peak: 1, selling: false };
      held.set(mint, h);
    }
    if (h.selling) continue;
    const cost = Number(pos.cost_lamports);
    if (cost <= 0) continue;
    const ratio = sellValue(state, mint, pos.token_amount) / cost;
    if (ratio > h.peak) h.peak = ratio;
    const l = launches.get(mint);
    const age = batch.slot - h.entrySlot;
    const quiet = l ? batch.slot - l.lastTradeSlot : 0;
    const creatorLeft = l?.creatorSold === true;
    const trailing = h.peak >= 1 + P.arm && ratio <= h.peak * (1 - P.trail);
    const stale = quiet >= P.stale && age >= P.stale;
    if (
      creatorLeft ||
      ratio >= 1 + P.tp ||
      ratio <= 1 - P.sl ||
      trailing ||
      age >= P.hold ||
      stale
    ) {
      h.selling = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: 3000,
      });
    }
  }
  // Forget positions the harness no longer reports (filled sells, completes).
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) held.delete(mint);
  }
  return orders;
}

function entryOrders(state: BotState, batch: Batch, room: number): OrderInput[] {
  if (room <= 0) return [];
  // Capital guard: stop opening new risk if cash has bled far from start.
  if (Number(state.cash) < 6.5 * SOL) return [];
  const candidates: { mint: string; stake: bigint; reserve: number }[] = [];
  for (const [mint, l] of launches) {
    if (l.attempted || l.creatorSold) continue;
    const age = batch.slot - l.createdSlot;
    if (age < ENTRY_MIN_AGE || age > ENTRY_MAX_AGE) continue;
    if (l.creatorBuy > MAX_CREATOR_BUY || l.creatorBuy < MIN_CREATOR_BUY) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete || curve.created_slot === null) continue;
    const reserve = Number(curve.real_quote_reserves);
    if (reserve < MIN_RESERVE) continue;
    if (l.totalBuy <= 0 || l.outsideBuy.size < 5) continue;
    let biggestOutside = 0;
    for (const v of l.outsideBuy.values()) if (v > biggestOutside) biggestOutside = v;
    if (biggestOutside / l.totalBuy > MAX_OUTSIDE_SHARE) continue;
    if (state.positions.has(mint)) continue;
    const cap = state.maxBuyLamports(mint);
    const stake = cap < BigInt(MAX_STAKE) ? cap : BigInt(MAX_STAKE);
    if (stake < 10_000_000n) continue; // guardrail round-trip floor
    candidates.push({ mint, stake, reserve });
  }
  // Prefer the deepest settled reserve when seats are scarce; mint order
  // breaks ties so the choice is deterministic.
  candidates.sort((a, b) => b.reserve - a.reserve || (a.mint < b.mint ? -1 : 1));
  const orders: OrderInput[] = [];
  let free = state.freeCashLamports();
  for (const c of candidates.slice(0, room)) {
    if (free < c.stake + BigInt(TX_FEE)) break;
    free -= c.stake + BigInt(TX_FEE);
    const l = launches.get(c.mint);
    if (l) l.attempted = true;
    orders.push({
      side: 'buy',
      mint: c.mint,
      quote_lamports: c.stake,
      max_slippage_bps: P.slip,
    });
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    observe(batch);
    const exits = exitOrders(state, batch);
    const room = state.hello.caps.max_open_positions - state.committedPositionCount();
    const entries = entryOrders(state, batch, room);
    return [...exits, ...entries].slice(0, state.hello.caps.max_orders_per_batch);
  },
});
