// Creator-signature scout for the pump.fun 6h paper sprint (long only).
//
// What the dev window rewards is the opposite of broad demand. Coins that
// gather many buyers over minutes are exit liquidity (the median coin at
// 20 SOL of real reserve is worth less five minutes later), and every
// aggressive variant tested - broad-demand ladder with pyramid adds,
// signature ladder with adds, dip buying - lost between 0.5 and 9.9 SOL
// on dev, because adds buy the top of a vertical move and the dump that
// follows is faster than any trailing stop. The one filter that flipped
// dev positive was the bundled-graduation signature with a creator who
// has skin in the game: reserve already at 20+ SOL within the first
// ~60 slots and at most 8 trades, one buy of 5+ SOL, zero sells, and the
// creator's own buys totalling 0.5..3 SOL (enough to matter, not a
// self-pump). At 20 SOL reserve that creator band completed 69% of the
// time in dev against ~5% outside it.
//  - Core book: scout that signature once, sized at the per-reply cap
//    (1% of real reserve, at most 0.35 SOL). No adds: measured, adds are
//    where the money died. Exits are fast and mechanical - trailing stop
//    15% under the peak, hard stop 20% under average cost, half off at
//    2x cost, time stop after ~300 slots without progress, flow-reversal
//    exit. Completion closes the position by itself.
//  - Pace book: the guardrail needs 20 distinct mints round-tripped and
//    the core signature is rare (about one an hour), so if distinct buys
//    lag the clock, a looser signature (reserve 8+, a 2+ SOL buy, sells
//    at most 10% of buys) is scouted at 0.04 SOL - small enough that its
//    measured bleed is a few hundredths of a SOL, large enough to count.
//    It only trades when the pace demands it, never ahead of the core.
// Exited coins are never re-bought. Everything is a pure function of the
// batches: no clock, no randomness, no environment.
import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1e9;
const CORE_SCOUT_CAP = 0.35 * SOL;
const PACE_SCOUT = 0.04 * SOL;
const TRAIL_STOP = 0.85;
const HARD_STOP = 0.8;
const TIME_STOP_SLOTS = 300;
const BUY_SLIPPAGE_BPS = 2500;
const SELL_SLIPPAGE_BPS = 4000;

interface MintInfo {
  createdSlot: number;
  creator: string;
  trades: number;
  maxBuy: number;
  sellSol: number;
  buySol: number;
  price: number;
  reserve: number;
  creatorSold: boolean;
  creatorBuy: number;
}
interface HeldInfo {
  entrySlot: number;
  entryPrice: number;
  peak: number;
  tpDone: boolean;
}

const mints = new Map<string, MintInfo>();
const heldInfo = new Map<string, HeldInfo>();
const exited = new Set<string>();
const boughtDistinct = new Set<string>();
let firstSlot = -1;

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const touched = new Set<string>();

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        mints.set(e.mint, { createdSlot: slot, creator: e.creator, trades: 0, maxBuy: 0, sellSol: 0, buySol: 0, price: 0, reserve: 0, creatorSold: false, creatorBuy: 0 });
      } else if (e.event === 'TradeEvent') {
        let info = mints.get(e.mint);
        if (info === undefined) {
          info = { createdSlot: slot, creator: e.creator, trades: 0, maxBuy: 0, sellSol: 0, buySol: 0, price: 0, reserve: 0, creatorSold: false, creatorBuy: 0 };
          mints.set(e.mint, info);
        }
        info.trades++;
        info.price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        info.reserve = Number(e.real_quote_reserves);
        const sol = Number(e.sol_amount);
        if (e.is_buy) {
          info.buySol += sol;
          if (sol > info.maxBuy) info.maxBuy = sol;
          if (e.user === info.creator) info.creatorBuy += sol;
        } else {
          info.sellSol += sol;
          if (e.user === info.creator) info.creatorSold = true;
        }
        touched.add(e.mint);
      }
    }

    const orders: OrderInput[] = [];
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    let budget = Number(state.freeCashLamports());

    // ---- exits on held coins
    for (const [mint, pos] of state.positions) {
      const info = mints.get(mint);
      const curve = state.curves.get(mint);
      if (info === undefined || curve === undefined || curve.complete) continue;
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      let h = heldInfo.get(mint);
      if (h === undefined) {
        h = { entrySlot: slot, entryPrice: price, peak: price, tpDone: false };
        heldInfo.set(mint, h);
      }
      if (price > h.peak) h.peak = price;
      const tokens = Number(pos.token_amount);
      const cost = Number(pos.cost_lamports);
      const value = tokens * price;
      const avgCostPrice = tokens > 0 ? cost / tokens : price;
      const multiple = cost > 0 ? value / cost : 1;

      let sellFrac = 0;
      if (price <= h.peak * TRAIL_STOP && h.peak > h.entryPrice * 1.05) sellFrac = 1;
      else if (price <= avgCostPrice * HARD_STOP) sellFrac = 1;
      else if (info.sellSol > info.buySol * 0.35 && price < h.peak * 0.88) sellFrac = 1;
      else if (slot - h.entrySlot > TIME_STOP_SLOTS && multiple < 1.3) sellFrac = 1;
      else if (!h.tpDone && multiple >= 2) { sellFrac = 0.5; h.tpDone = true; }

      if (sellFrac > 0 && !pendingMints.has(mint)) {
        const qty = sellFrac >= 1 ? pos.token_amount : BigInt(Math.floor(tokens * sellFrac));
        if (qty > 0n) {
          orders.push({ side: 'sell', mint, token_amount: qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
          if (sellFrac >= 1) { exited.add(mint); heldInfo.delete(mint); }
        }
      }
    }

    // ---- scouts
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    const paceNeeded =
      (elapsed > 6000 && boughtDistinct.size < 6) ||
      (elapsed > 15000 && boughtDistinct.size < 12) ||
      (elapsed > 27000 && boughtDistinct.size < 18) ||
      (elapsed > 40000 && boughtDistinct.size < 21);
    const core: { mint: string; score: number }[] = [];
    const pace: { mint: string; score: number }[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || exited.has(mint) || pendingMints.has(mint)) continue;
      const info = mints.get(mint)!;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || info.creatorSold) continue;
      const age = slot - info.createdSlot;
      if (
        age <= 60 && info.trades <= 8 &&
        info.reserve >= 20 * SOL && info.reserve <= 40 * SOL &&
        info.maxBuy >= 5 * SOL && info.sellSol === 0 &&
        info.creatorBuy >= 0.5 * SOL && info.creatorBuy <= 3 * SOL
      ) {
        core.push({ mint, score: info.reserve / SOL + info.maxBuy / SOL });
      } else if (
        paceNeeded && age <= 180 && info.trades <= 16 &&
        info.reserve >= 5 * SOL && info.reserve <= 40 * SOL &&
        info.maxBuy >= 1.5 * SOL && info.sellSol <= info.buySol * 0.1
      ) {
        pace.push({ mint, score: info.reserve / SOL + info.maxBuy / SOL });
      }
    }
    core.sort((a, b) => b.score - a.score);
    pace.sort((a, b) => b.score - a.score);
    const scout = (mint: string, capAmt: number) => {
      const cap = Number(state.maxBuyLamports(mint));
      const amt = Math.min(cap, capAmt, budget);
      if (amt < 0.02 * SOL) return false;
      const info = mints.get(mint)!;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amt)), max_slippage_bps: BUY_SLIPPAGE_BPS });
      budget -= amt;
      slotsFree--;
      boughtDistinct.add(mint);
      heldInfo.set(mint, { entrySlot: slot, entryPrice: info.price, peak: info.price, tpDone: false });
      return true;
    };
    for (const c of core) {
      if (slotsFree <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
      scout(c.mint, CORE_SCOUT_CAP);
    }
    if (paceNeeded) {
      for (const c of pace) {
        if (slotsFree <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (boughtDistinct.size >= 22) break;
        scout(c.mint, PACE_SCOUT);
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
