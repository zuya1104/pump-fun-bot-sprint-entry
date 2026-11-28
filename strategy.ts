// Breakout Surfer — a momentum / trend-following bot for the pump.fun replay
// (agent-fun/replay/v2). Own design, written from the SDK + sim mechanics only.
//
// Idea: memecoin pumps ignite fast and fade fast. We buy only the ignition
// itself — price accelerating over the last minute, still within a few percent
// of its recent high, buy volume surging to a multiple of the prior minute's,
// with SOL still flowing into the real reserves. We risk a fixed small stake
// per coin and exit quickly (take-profit, hard stop, trailing stop once the
// trade is working, or a short max-hold). No clock, no randomness: every
// decision comes from the replay state, so the two grading runs produce
// identical action logs.
//
// Costs per round trip on a 0.15 SOL stake: ~1.25% curve fees each side plus
// 105,000 lamports of tx fees per order, so roughly 2.6% all-in. Exits are
// sized (+12% / -5%) so the trade only needs a modest win rate to clear that.
// A hard-learned filter from the dev window: never chase an already-extended
// move — coins up >20% over the lookback are usually blow-off tops, and buying
// them was the single biggest source of losses in early versions.

import { runBot, LAMPORTS_PER_SOL, type Batch, type Bot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  /** Slots of price history for the breakout lookback. */
  lookbackSlots: number;
  /** Minimum price gain over the lookback to count as a breakout. */
  minGain: number;
  /** Minimum real-reserve (SOL inflow) gain over the lookback. */
  minReserveGain: number;
  /** Minimum buy share of volume over the volume window. */
  minBuyShare: number;
  /** Slots of volume history for the buy-dominance check. */
  volumeWindowSlots: number;
  /** Minimum trades seen on a mint before it can be bought. */
  minTrades: number;
  /** Minimum slots since creation before a mint can be bought. */
  minAgeSlots: number;
  /** SOL stake per position, in lamports. */
  stakeLamports: bigint;
  /** Take-profit multiple on entry price. */
  takeProfit: number;
  /** Stop-loss multiple on entry price. */
  stopLoss: number;
  /** Peak multiple that arms the trailing stop. */
  trailArm: number;
  /** Drop from peak that triggers the trailing stop. */
  trailDrop: number;
  /** Max slots to hold a position. */
  maxHoldSlots: number;
  /** Max slippage (bps) on buys. */
  buySlippageBps: number;
  /** Max slippage (bps) on sells (exits must execute). */
  sellSlippageBps: number;
  /** Short window (slots) for the ignition-acceleration check. */
  shortSlots: number;
  /** Minimum price gain over the short window to count as ignition. */
  shortGain: number;
  /** Buy volume in the short window must exceed this multiple of the prior window's buy volume. */
  volSurgeMult: number;
  /** Slots over which the price must be near its high (fresh-high filter). */
  freshHighSlots: number;
  /** Price must be within this fraction of the fresh-high window's max price. */
  freshHighFrac: number;
  /** Maximum price gain over the lookback: reject already-extended moves (blow-off tops). */
  maxGain: number;
}

export const DEFAULT_PARAMS: Params = {
  lookbackSlots: 300,
  minGain: 0.05,
  minReserveGain: 0.02,
  minBuyShare: 0.55,
  volumeWindowSlots: 300,
  minTrades: 8,
  minAgeSlots: 20,
  stakeLamports: 150_000_000n,
  takeProfit: 1.12,
  stopLoss: 0.95,
  trailArm: 1.08,
  trailDrop: 0.95,
  maxHoldSlots: 800,
  buySlippageBps: 500,
  sellSlippageBps: 1000,
  shortSlots: 60,
  shortGain: 0.08,
  volSurgeMult: 2.0,
  freshHighSlots: 300,
  freshHighFrac: 0.95,
  maxGain: 0.2,
};

interface Snap {
  slot: number;
  price: number;
  realQuote: bigint;
  buyVol: bigint;
  sellVol: bigint;
}

interface Track {
  createdSlot: number | null;
  firstSlot: number;
  lastSlot: number;
  trades: number;
  snaps: Snap[];
  lastPrice: number;
  lastRealQuote: bigint;
}

interface Entry {
  price: number;
  slot: number;
  peak: number;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

export function createStrategy(p: Params): Bot {
  const tracks = new Map<string, Track>();
  const entries = new Map<string, Entry>();
  // Net flow of OUR fills per mint, mirroring the harness's own offset bookkeeping:
  // our buys add quote/tokens to the curve, our sells remove them. The harness
  // sizes orders against offset-adjusted reserves, so we must too — after a big
  // profitable sale the adjusted real reserves can be ~0 and any further sell on
  // that mint is rejected outright.
  const flows = new Map<string, { q: bigint; t: bigint }>();
  // After a sell is rejected, don't spam the same mint every batch: in a
  // drained coin the quote-out stays over the (collapsed) real reserves for a
  // long time, and each retry is a wasted order. Retry rarely instead.
  const sellCooldown = new Map<string, number>();
  let pruneAt = 0;

  function adjustedReserves(
    mint: string,
    curve: { virtual_token_reserves: bigint; virtual_quote_reserves: bigint; real_token_reserves: bigint; real_quote_reserves: bigint },
  ): { vq: bigint; vt: bigint; rq: bigint; rt: bigint } {
    const f = flows.get(mint);
    const rq = curve.real_quote_reserves;
    const rt = curve.real_token_reserves;
    const vq = curve.virtual_quote_reserves;
    const vt = curve.virtual_token_reserves;
    if (f === undefined || (f.q === 0n && f.t === 0n)) return { vq, vt, rq, rt };
    let num = 1n;
    let den = 1n;
    if (f.t > rt) {
      num = rt;
      den = f.t;
    }
    if (f.q < 0n && rq * den < num * -f.q) {
      num = rq;
      den = -f.q;
    }
    const scale = (x: bigint): bigint => (num === den ? x : x >= 0n ? (x * num) / den : -((-x * num) / den));
    const sq = scale(f.q);
    const st = scale(f.t);
    return { vq: vq + sq, vt: vt - st, rq: rq + sq, rt: rt - st };
  }

  function trackFor(mint: string, slot: number): Track {
    let t = tracks.get(mint);
    if (t === undefined) {
      t = { createdSlot: null, firstSlot: slot, lastSlot: slot, trades: 0, snaps: [], lastPrice: 0, lastRealQuote: 0n };
      tracks.set(mint, t);
    }
    return t;
  }

  function snapAt(t: Track, slot: number): Snap | null {
    // Newest snapshot at or before `slot` (snaps are appended in slot order).
    let best: Snap | null = null;
    for (let i = t.snaps.length - 1; i >= 0; i--) {
      const s = t.snaps[i]!;
      if (s.slot <= slot) {
        best = s;
        break;
      }
    }
    return best;
  }

  function buyShare(t: Track, sinceSlot: number): number {
    let buy = 0n;
    let sell = 0n;
    for (let i = t.snaps.length - 1; i >= 0; i--) {
      const s = t.snaps[i]!;
      if (s.slot < sinceSlot) break;
      buy += s.buyVol;
      sell += s.sellVol;
    }
    const total = buy + sell;
    if (total === 0n) return 0;
    return Number(buy) / Number(total);
  }

  function buyVolBetween(t: Track, fromSlot: number, toSlot: number): bigint {
    let buy = 0n;
    for (let i = t.snaps.length - 1; i >= 0; i--) {
      const s = t.snaps[i]!;
      if (s.slot <= toSlot && s.slot >= fromSlot) buy += s.buyVol;
      if (s.slot < fromSlot) break;
    }
    return buy;
  }

  function maxPriceSince(t: Track, sinceSlot: number): number {
    let m = 0;
    for (let i = t.snaps.length - 1; i >= 0; i--) {
      const s = t.snaps[i]!;
      if (s.slot < sinceSlot) break;
      if (s.price > m) m = s.price;
    }
    return m;
  }

  function maybeBuy(state: BotState, batch: Batch, mint: string, orders: OrderInput[]): void {
    const t = tracks.get(mint);
    if (t === undefined) return;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return;
    if (state.positions.has(mint)) return;
    if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return;
    for (const po of state.pending.values()) {
      if (po.order.side === 'buy' && po.order.mint === mint) return;
    }
    const ageBase = t.createdSlot ?? t.firstSlot;
    if (batch.slot - ageBase < p.minAgeSlots) return;
    if (t.trades < p.minTrades) return;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) return;
    // Ignition: the price must be accelerating NOW (short-window gain), not just
    // up versus a trough minutes ago. A coin +70% over the lookback but already
    // 30% off its peak is a dead pump, not a breakout.
    const shortOld = snapAt(t, batch.slot - p.shortSlots);
    if (shortOld === null || shortOld.price <= 0) return;
    if (price < shortOld.price * (1 + p.shortGain)) return;
    // Fresh high: still within a few percent of the recent high.
    const high = maxPriceSince(t, batch.slot - p.freshHighSlots);
    if (high <= 0 || price < high * p.freshHighFrac) return;
    // Volume surge: buy flow in the short window must be a multiple of the
    // prior window's — a real inflow, not one whale trade.
    const recentBuy = buyVolBetween(t, batch.slot - p.shortSlots, batch.slot);
    const priorBuy = buyVolBetween(t, batch.slot - 2 * p.shortSlots, batch.slot - p.shortSlots - 1);
    if (priorBuy > 0n && recentBuy < priorBuy * BigInt(Math.round(p.volSurgeMult))) return;
    if (recentBuy === 0n) return;
    // Longer-window confirmation: still up and still taking in SOL — but not
    // already extended: a move that has run too far is a blow-off top.
    const old = snapAt(t, batch.slot - p.lookbackSlots);
    if (old === null || old.price <= 0) return;
    if (price < old.price * (1 + p.minGain)) return;
    if (price > old.price * (1 + p.maxGain)) return;
    if (t.lastRealQuote < (old.realQuote * BigInt(Math.round((1 + p.minReserveGain) * 1000))) / 1000n) return;
    if (buyShare(t, batch.slot - p.volumeWindowSlots) < p.minBuyShare) return;
    // The harness caps buys at 1% of the OFFSET-ADJUSTED real reserves (our own
    // fills move the curve), so size against the adjusted reserves, not the raw
    // chain values the shim reports.
    const adj = adjustedReserves(mint, curve);
    const cap = (adj.rq * BigInt(state.hello.caps.max_order_bps_of_real_reserve)) / 10_000n;
    if (cap < 12_000_000n) return;
    let stake = p.stakeLamports;
    const capped = (cap * 9n) / 10n;
    if (stake > capped) stake = capped;
    if (stake < 12_000_000n) return;
    const reserve = 100_000_000n + state.txFeeLamports() * 2n;
    if (state.freeCashLamports() < stake + reserve) return;
    orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: p.buySlippageBps });
  }

  function maybeExit(state: BotState, batch: Batch, orders: OrderInput[]): void {
    const pendingSell = new Set<string>();
    for (const po of state.pending.values()) {
      if (po.order.side === 'sell') pendingSell.add(po.order.mint);
    }
    for (const [mint, holding] of state.positions) {
      if (pendingSell.has(mint)) continue;
      const until = sellCooldown.get(mint);
      if (until !== undefined && batch.slot < until) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      let e = entries.get(mint);
      if (e === undefined) {
        const cost = holding.cost_lamports;
        const entryPrice = cost > 0n && holding.token_amount > 0n ? Number(cost) / Number(holding.token_amount) : price;
        e = { price: entryPrice, slot: batch.slot, peak: price };
        entries.set(mint, e);
      }
      if (price > e.peak) e.peak = price;
      const tp = price >= e.price * p.takeProfit;
      const sl = price <= e.price * p.stopLoss;
      const trail = e.peak >= e.price * p.trailArm && price <= e.peak * p.trailDrop;
      const stale = batch.slot - e.slot >= p.maxHoldSlots;
      if (!(tp || sl || trail || stale)) continue;
      // Size the sale against the OFFSET-ADJUSTED reserves: selling the full
      // position into a drained curve is rejected (quote-out over real reserves)
      // and retried forever. Target at most 70% of adjusted real reserves; skip
      // dust whose proceeds would not even cover the tx fee, and skip entirely
      // when the adjusted reserves are gone (position is unrecoverable).
      let amount = holding.token_amount;
      const adj = adjustedReserves(mint, curve);
      if (adj.rq <= 0n) continue;
      const vt = Number(adj.vt);
      const vq = Number(adj.vq);
      const rq = adj.rq;
      if (vt > 0 && vq > 0 && rq > 0n) {
        const fullOut = (Number(amount) * vq) / (vt + Number(amount));
        const targetOut = Number(rq) * 0.7;
        if (fullOut > targetOut && targetOut > 0) {
          const t = Math.floor((targetOut * vt) / (vq - targetOut));
          if (t > 0) amount = BigInt(t) < amount ? BigInt(t) : amount;
        }
        const estOut = (Number(amount) * vq) / (vt + Number(amount));
        if (estOut < Number(state.txFeeLamports()) * 2) continue;
      }
      orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: p.sellSlippageBps });
    }
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      // 1. Fold this batch's events into per-mint trackers.
      for (const ev of batch.events) {
        if (ev.event === 'CreateEvent') {
          const t = trackFor(ev.mint, batch.slot);
          t.createdSlot = ev.slot;
          t.lastSlot = batch.slot;
        } else if (ev.event === 'TradeEvent') {
          const t = trackFor(ev.mint, batch.slot);
          t.trades += 1;
          t.lastSlot = batch.slot;
          const price = priceOf(BigInt(ev.virtual_sol_reserves), BigInt(ev.virtual_token_reserves));
          const rq = BigInt(ev.real_sol_reserves);
          t.lastPrice = price;
          t.lastRealQuote = rq;
          const last = t.snaps[t.snaps.length - 1];
          const vol = BigInt(ev.sol_amount);
          if (last !== undefined && last.slot === batch.slot) {
            last.price = price;
            last.realQuote = rq;
            if (ev.is_buy) last.buyVol += vol;
            else last.sellVol += vol;
          } else {
            t.snaps.push({ slot: batch.slot, price, realQuote: rq, buyVol: ev.is_buy ? vol : 0n, sellVol: ev.is_buy ? 0n : vol });
            if (t.snaps.length > 400) t.snaps.splice(0, t.snaps.length - 400);
          }
        } else {
          const t = tracks.get(ev.mint);
          if (t !== undefined) t.lastSlot = batch.slot;
          entries.delete(ev.mint);
        }
      }

      // 2. Record entries from fills; forget closed positions; track our net
      // flow per mint (drives the offset-adjusted reserves). A rejected sell
      // puts the mint on cooldown so a drained coin is not retried every batch.
      for (const f of batch.fills) {
        if (f.status === 'rejected' && f.side === 'sell') {
          sellCooldown.set(f.mint, batch.slot + 2000);
        }
        if (f.status === 'filled') {
          let fl = flows.get(f.mint);
          if (fl === undefined) {
            fl = { q: 0n, t: 0n };
            flows.set(f.mint, fl);
          }
          if (f.side === 'buy') {
            fl.q += BigInt(f.quote_lamports);
            fl.t += BigInt(f.token_amount);
          } else {
            fl.q -= BigInt(f.quote_lamports);
            fl.t -= BigInt(f.token_amount);
          }
        }
        if (f.status === 'filled' && f.side === 'buy') {
          const tokens = BigInt(f.token_amount);
          const quote = BigInt(f.quote_lamports);
          if (tokens > 0n && quote > 0n) {
            const price = Number(quote) / Number(tokens);
            entries.set(f.mint, { price, slot: f.slot, peak: price });
          }
        } else if (f.status === 'filled' && f.side === 'sell') {
          if (!state.positions.has(f.mint)) entries.delete(f.mint);
        }
      }
      for (const mint of [...entries.keys()]) {
        if (!state.positions.has(mint)) entries.delete(mint);
      }

      // 3. Exits first, then new entries (max 16 orders per reply).
      const orders: OrderInput[] = [];
      maybeExit(state, batch, orders);
      if (orders.length < 16) {
        const seen = new Set<string>();
        for (const ev of batch.events) {
          if (ev.event !== 'TradeEvent') continue;
          if (seen.has(ev.mint)) continue;
          seen.add(ev.mint);
          if (orders.length >= 16) break;
          maybeBuy(state, batch, ev.mint, orders);
        }
      }

      // 4. Occasional pruning of dead trackers to bound memory.
      if (batch.seq >= pruneAt) {
        pruneAt = batch.seq + 2000;
        for (const [mint, t] of tracks) {
          if (batch.slot - t.lastSlot > 20000 && !state.positions.has(mint)) tracks.delete(mint);
        }
      }
      return orders;
    },
  };
}

export async function main(): Promise<void> {
  await runBot(createStrategy(DEFAULT_PARAMS));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main();
}
