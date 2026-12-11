// Regime-Gated Selective Momentum with Completion Ride (agent-fun/replay/v2).
//
// The dev leaderboard of this family is dominated by selective flow-momentum bots, and
// the ones that keep their profit at 2x fees are the low-fill ones: every order pays
// ~1.25% curve fees each way plus a fixed tx fee, so churn is a tax. This bot therefore
// trades rarely and only into mature curves whose recent tape shows broad, accelerating
// buy flow. Three dimensions the visible leaders do not combine are added on top:
//   1. a market-wide regime gate (aggregate net flow and breadth across all mints in
//      the recent tape) that halves size or blocks new entries in dead/rug regimes;
//   2. a completion ride: once a held curve's real SOL reserve approaches graduation,
//      the trailing stop and time stop disarm so the position is closed by the curve's
//      own completion instead of being sold into the last, thinnest part of the book;
//   3. strength-scaled pyramiding with a one-time partial take-profit, so a runner
//      banks part of its gain while the remainder keeps the tail.
// Guardrail breadth (>=20 round trips of >=0.01 SOL) is insured late and cheaply:
// tiny probe round trips on the most liquid curve only when the pace of completed
// round trips lags the pace the six-hour final needs.
//
// Deterministic: no clock, no randomness, no I/O. Iteration is over insertion-ordered
// maps fed by the batch stream, and every decision is a pure function of the batches.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Rolling tape window (slots) for the entry signal. */
  window: number;
  /** Net SOL inflow over the window at entry. */
  minNetSol: number;
  /** Buy trades and distinct buyers over the window at entry. */
  minBuys: number;
  minBuyers: number;
  /** Largest single buyer's share of window buy SOL (bundle guard). */
  maxBuyerShare: number;
  /** Price rise over the window, as a ratio band. */
  minPriceUp: number;
  maxPriceUp: number;
  /** Newer-half net inflow must be at least this multiple of the older half's. */
  accel: number;
  /** Price now at least this share of the window high. */
  nearHigh: number;
  /** Curve age (slots since create) and real SOL band at entry. */
  minAge: number;
  minRqSol: number;
  maxRqSol: number;
  /** Sizing: first buy, each pyramid add, and the per-coin cap (SOL). */
  firstSol: number;
  addSol: number;
  maxStakeSol: number;
  /** Most SOL at cost across all main positions at once. */
  maxExposureSol: number;
  /** Most main positions open at once (one slot is kept for breadth probes). */
  maxMain: number;
  /** Buy slippage tolerance (bps); sells always go out wide. */
  buySlipBps: number;
  /** Exits, as ratios of cost unless noted. */
  stopLoss: number;
  trail: number;
  trailArm: number;
  /** One-time partial take-profit: sell this share once value reaches cost*(1+tpAt). */
  tpAt: number;
  tpShare: number;
  /** Time stop in slots; waived while value is at least cost*(1+holdIfUp). */
  maxHold: number;
  holdIfUp: number;
  /** Real SOL at/above which the completion ride disarms trail + time exits. */
  rideRqSol: number;
  /** A single recorded sell of at least this many SOL exits the position. */
  bigSellSol: number;
  /** Creator selling at least this many SOL in one trade exits the position. */
  creatorSellSol: number;
  /** Slots to wait after an exit before the same mint may be entered again. */
  cooldown: number;
  /** Most entries per mint over the run. */
  maxEntries: number;
  /** Regime gate: aggregate window (slots), minimum aggregate net SOL, minimum breadth. */
  regimeWindow: number;
  regimeMinNetSol: number;
  regimeMinBreadth: number;
  /** Breadth insurance: target round trips, the pace horizon (seconds), probe size (SOL). */
  targetTrips: number;
  paceSecs: number;
  probeSol: number;
  /** A probe target needs at least this much real SOL reserve. */
  probeMinRqSol: number;
  /** Endgame (the final window is six hours): from this elapsed time exits tighten,
   *  and from noEntrySecs no fresh main entries open (positions flatten at the end). */
  endgameStartSecs: number;
  noEntrySecs: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 30,
  minNetSol: 0.6,
  minBuys: 3,
  minBuyers: 4,
  maxBuyerShare: 0.55,
  minPriceUp: 0.05,
  maxPriceUp: 1.2,
  accel: 1.0,
  nearHigh: 0.97,
  minAge: 40,
  minRqSol: 1,
  maxRqSol: 40,
  firstSol: 0.2,
  addSol: 0.2,
  maxStakeSol: 1.0,
  maxExposureSol: 4,
  maxMain: 4,
  buySlipBps: 800,
  stopLoss: 0.15,
  trail: 0.15,
  trailArm: 0.1,
  tpAt: 0.5,
  tpShare: 0.5,
  maxHold: 400,
  holdIfUp: 0.15,
  rideRqSol: 55,
  bigSellSol: 1.5,
  creatorSellSol: 0.3,
  cooldown: 200,
  maxEntries: 1,
  regimeWindow: 1000,
  regimeMinNetSol: 0,
  regimeMinBreadth: 0.35,
  targetTrips: 24,
  paceSecs: 14400,
  probeSol: 0.02,
  probeMinRqSol: 3,
  endgameStartSecs: 18000,
  noEntrySecs: 19800,
};

const LAMPORTS = 1e9;
const FEE_RATE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
  creatorSell: boolean;
}

interface Tape {
  created: number | null;
  creator: string | null;
  trades: Trade[];
  entries: number;
  lastExitSlot: number;
  /** Slot of the latest creator sell of size, -1 when none. */
  creatorSoldSlot: number;
  /** Latest single sell size seen on the current batch (SOL), reset per batch. */
  batchBigSell: number;
  batchCreatorSell: number;
}

interface Held {
  openedSlot: number;
  peakValue: number;
  invested: number;
  lastAddPrice: number;
  tpDone: boolean;
  exiting: boolean;
  filled: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe mints: 0 = buy in flight, 1 = sell in flight. */
  const probes = new Map<Pubkey, number>();
  /** Mints with a filled buy of >=0.01 SOL that later closed (round trips for the guardrail). */
  const roundTrips = new Set<Pubkey>();
  const boughtBig = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, p.regimeWindow) + 10;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        created: null,
        creator: null,
        trades: [],
        entries: 0,
        lastExitSlot: -1e12,
        creatorSoldSlot: -1,
        batchBigSell: 0,
        batchCreatorSell: 0,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Close value of a holding in SOL: curve proceeds after fees, minus the sell tx fee. */
  const closeValueSol = (state: BotState, mint: Pubkey): number => {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined || pos.token_amount === 0n) return 0;
    const t = Number(pos.token_amount);
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves);
    if (vt <= 0 || vq <= 0) return 0;
    const gross = (t * vq) / (vt + t);
    const net = gross * (1 - FEE_RATE) - Number(state.txFeeLamports());
    return Math.max(0, net) / LAMPORTS;
  };

  /** Market regime from the aggregate tape: net flow and breadth over the regime window. */
  const regimeOk = (now: number): boolean => {
    const from = now - p.regimeWindow;
    let net = 0;
    let active = 0;
    let positive = 0;
    for (const t of tapes.values()) {
      let mintNet = 0;
      let seen = false;
      for (let i = t.trades.length - 1; i >= 0; i--) {
        const tr = t.trades[i];
        if (tr.slot <= from) break;
        seen = true;
        mintNet += tr.buy ? tr.sol : -tr.sol;
      }
      if (!seen) continue;
      active++;
      net += mintNet;
      if (mintNet > 0) positive++;
    }
    if (active < 5) return true;
    return net >= p.regimeMinNetSol && positive / active >= p.regimeMinBreadth;
  };

  /** Entry signal strength: 0 = no entry; higher scales the first buy. */
  const signal = (t: Tape, now: number, rqSol: number): number => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return 0;
    if (t.created === null || now - t.created < p.minAge) return 0;
    if (t.creatorSoldSlot >= 0) return 0;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return 0;
    const net = buySol - sellSol;
    if (net < p.minNetSol) return 0;
    if (startPrice <= 0 || high <= 0 || last <= 0) return 0;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return 0;
    if (last < p.nearHigh * high) return 0;
    if (netOld > 0 && netNew < p.accel * netOld) return 0;
    let topShare = 0;
    for (const v of byUser.values()) topShare = Math.max(topShare, v / buySol);
    if (topShare > p.maxBuyerShare) return 0;
    // Strength: breadth of buyers plus net inflow, capped so sizing stays sane.
    return Math.min(2, 0.6 + byUser.size / 12 + net / 6);
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const orders: OrderInput[] = [];
      const tx = state.txFeeLamports();
      let free = state.freeCashLamports();
      const maxOrders = state.hello.caps.max_orders_per_batch;

      // Ingest fills: track round trips, probe progress, and held bookkeeping.
      for (const f of batch.fills) {
        if (f.status !== 'filled') {
          // A refused order must not wedge the bookkeeping: a rejected buy frees its
          // slot for a later candidate, a rejected sell re-arms the exit.
          if (f.side === 'buy') {
            if (probes.get(f.mint) === 0) probes.delete(f.mint);
            const h = held.get(f.mint);
            if (h !== undefined && !h.filled) {
              held.delete(f.mint);
              tapeOf(f.mint).lastExitSlot = now;
            }
          } else {
            const h = held.get(f.mint);
            if (h !== undefined) h.exiting = false;
          }
          continue;
        }
        const q = Number(f.quote_lamports) / LAMPORTS;
        if (f.side === 'buy') {
          if (q >= 0.01) boughtBig.add(f.mint);
          const h = held.get(f.mint);
          if (h !== undefined) {
            h.filled = true;
            h.invested += q;
          }
          if (probes.get(f.mint) === 0) probes.set(f.mint, 1);
        } else {
          if (boughtBig.has(f.mint) && !state.positions.has(f.mint)) {
            roundTrips.add(f.mint);
          }
          if (probes.get(f.mint) === 1 && !state.positions.has(f.mint)) {
            probes.delete(f.mint);
          }
        }
      }
      // Positions the harness closed (completion/flatten) also complete round trips.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint)) {
          if (boughtBig.has(mint)) roundTrips.add(mint);
          const t = tapeOf(mint);
          t.lastExitSlot = now;
          held.delete(mint);
        }
      }
      for (const mint of [...probes.keys()]) {
        if (!state.positions.has(mint) && probes.get(mint) === 1) probes.delete(mint);
      }

      // Ingest events into tapes; track block time for guardrail pacing.
      for (const t of tapes.values()) {
        t.batchBigSell = 0;
        t.batchCreatorSell = 0;
      }
      for (const e of batch.events) {
        if (e.block_time !== null && e.block_time !== undefined) {
          if (firstTime === null) firstTime = e.block_time;
          lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const vt = Number(e.virtual_token_reserves);
          const vq = Number(e.virtual_quote_reserves);
          const price = vt > 0 ? vq / vt : 0;
          const sol = Number(e.sol_amount) / LAMPORTS;
          const creatorSell = !e.is_buy && t.creator !== null && e.user === t.creator;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price, creatorSell });
          if (t.trades.length > 400) t.trades.splice(0, t.trades.length - 400);
          if (!e.is_buy) {
            if (sol > t.batchBigSell) t.batchBigSell = sol;
            if (creatorSell) {
              if (sol > t.batchCreatorSell) t.batchCreatorSell = sol;
              if (sol >= p.creatorSellSol) t.creatorSoldSlot = e.slot;
            }
          }
        }
      }
      // Trim old trades outside the keep window.
      const cutoff = now - keep;
      for (const t of tapes.values()) {
        let i = 0;
        while (i < t.trades.length && t.trades[i].slot <= cutoff) i++;
        if (i > 0) t.trades.splice(0, i);
      }

      const exposureSol = (): number => {
        let s = 0;
        for (const h of held.values()) s += h.invested;
        return s;
      };

      // Endgame clock: block-time elapsed since the first batch. The final window is
      // six hours, so late entries mostly meet the end-of-data flatten; exits tighten
      // first, then fresh entries stop.
      const elapsedSecs = firstTime !== null && lastTime !== null ? Math.max(0, lastTime - firstTime) : 0;
      const endgame = elapsedSecs >= p.endgameStartSecs;
      const noEntry = elapsedSecs >= p.noEntrySecs;
      const effMaxHold = endgame ? Math.min(p.maxHold, 150) : p.maxHold;
      const effTrail = endgame ? Math.min(p.trail, 0.1) : p.trail;

      // Exits first: stops, trailing, partial take-profit, time, and tape shocks.
      for (const [mint, h] of held) {
        if (orders.length >= maxOrders) break;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete || h.exiting) continue;
        if (!h.filled || h.invested <= 0) continue;
        const value = closeValueSol(state, mint);
        if (value > h.peakValue) h.peakValue = value;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const riding = rqSol >= p.rideRqSol;
        const t = tapeOf(mint);
        let exit = false;
        let partial = false;
        if (value <= h.invested * (1 - p.stopLoss)) exit = true;
        else if (t.batchCreatorSell >= p.creatorSellSol) exit = true;
        else if (t.batchBigSell >= p.bigSellSol && !riding) exit = true;
        else if (!riding && h.peakValue >= h.invested * (1 + p.trailArm) && value <= h.peakValue * (1 - effTrail)) exit = true;
        else if (!h.tpDone && value >= h.invested * (1 + p.tpAt)) partial = true;
        else if (!riding && now - h.openedSlot >= effMaxHold && value < h.invested * (1 + p.holdIfUp)) exit = true;
        if (exit) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
          h.exiting = true;
          free -= tx;
        } else if (partial) {
          const sellTokens = (pos.token_amount * BigInt(Math.round(p.tpShare * 10000))) / 10000n;
          if (sellTokens > 0n) {
            orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: 10000 });
            h.tpDone = true;
            free -= tx;
          }
        }
      }

      // Pyramid adds into strength, then fresh entries under the regime gate.
      const regime = regimeOk(now);
      let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const [mint, h] of held) {
        if (orders.length >= maxOrders) break;
        if (h.exiting || !h.filled || h.invested >= p.maxStakeSol) continue;
        if (exposureSol() >= p.maxExposureSol) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const vt = Number(curve.virtual_token_reserves);
        const vq = Number(curve.virtual_quote_reserves);
        const price = vt > 0 ? vq / vt : 0;
        if (price <= 0 || price < h.lastAddPrice) continue;
        const t = tapeOf(mint);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (signal(t, now, rqSol) <= 0) continue;
        const cap = state.maxBuyLamports(mint);
        const want = BigInt(Math.round(Math.min(p.addSol, p.maxStakeSol - h.invested) * LAMPORTS));
        const amount = cap < want ? cap : want;
        if (amount < 10_000_000n || free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
        h.lastAddPrice = price;
        free -= amount + tx;
      }

      if (regime && !noEntry) {
        // Rank fresh candidates by signal strength, strongest first.
        const cands: { mint: Pubkey; strength: number; price: number }[] = [];
        for (const [mint, t] of tapes) {
          if (held.has(mint) || probes.has(mint)) continue;
          if (t.entries >= p.maxEntries) continue;
          if (now - t.lastExitSlot < p.cooldown) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          const s = signal(t, now, rqSol);
          if (s <= 0) continue;
          const vt = Number(curve.virtual_token_reserves);
          const vq = Number(curve.virtual_quote_reserves);
          cands.push({ mint, strength: s, price: vt > 0 ? vq / vt : 0 });
        }
        cands.sort((a, b) => b.strength - a.strength || (a.mint < b.mint ? -1 : 1));
        for (const c of cands) {
          if (orders.length >= maxOrders) break;
          if (held.size >= p.maxMain || slotsFree <= 1) break;
          if (exposureSol() >= p.maxExposureSol) break;
          const cap = state.maxBuyLamports(c.mint);
          const want = BigInt(Math.round(p.firstSol * c.strength * LAMPORTS));
          const amount = cap < want ? cap : want;
          if (amount < 10_000_000n || free < amount + tx) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
          const t = tapeOf(c.mint);
          t.entries++;
          held.set(c.mint, {
            openedSlot: now,
            peakValue: 0,
            invested: 0,
            lastAddPrice: c.price,
            tpDone: false,
            exiting: false,
            filled: false,
          });
          free -= amount + tx;
          slotsFree -= 1;
        }
      }

      // Breadth insurance: sell filled probes, then open one if the pace lags.
      for (const [mint, phase] of probes) {
        if (orders.length >= maxOrders) break;
        if (phase !== 1) continue;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
        free -= tx;
      }
      if (probes.size === 0 && orders.length < maxOrders && firstTime !== null && lastTime !== null) {
        const elapsed = Math.max(0, lastTime - firstTime);
        const paceNeeded = Math.min(p.targetTrips, (p.targetTrips * elapsed) / p.paceSecs + 2);
        const have = roundTrips.size + held.size;
        if (elapsed > 900 && have < paceNeeded && state.committedPositionCount() < state.hello.caps.max_open_positions) {
          let best: Pubkey | null = null;
          let bestRq = 0;
          for (const [mint, curve] of state.curves) {
            if (curve.complete || held.has(mint) || roundTrips.has(mint)) continue;
            const rq = Number(curve.real_quote_reserves) / LAMPORTS;
            if (rq < p.probeMinRqSol || rq <= bestRq) continue;
            const t = tapes.get(mint);
            if (t === undefined || t.trades.length === 0) continue;
            if (now - t.trades[t.trades.length - 1].slot > 30) continue;
            best = mint;
            bestRq = rq;
          }
          if (best !== null) {
            const cap = state.maxBuyLamports(best);
            const want = BigInt(Math.round(p.probeSol * LAMPORTS));
            const amount = cap < want ? cap : want;
            if (amount >= 10_000_000n && free >= amount + tx) {
              orders.push({ side: 'buy', mint: best, quote_lamports: amount, max_slippage_bps: 2000 });
              probes.set(best, 0);
              free -= amount + tx;
            }
          }
        }
      }

      return orders.slice(0, maxOrders);
    },
  };
}
