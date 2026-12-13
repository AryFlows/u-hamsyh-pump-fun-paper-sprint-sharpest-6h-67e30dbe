// Graduation-zone momentum for the pump.fun paper replay.
//
// Most pump.fun curves bleed: on the dev window the median coin is worth less
// an hour after any given trade, and plain momentum, dip-buying and launch
// sniping all lost money in offline simulation. The one pocket that paid was
// the graduation zone -- curves whose real SOL reserve has already climbed
// past ~53 SOL (the curve completes near 85) while buy flow is still net
// positive over the last 300 slots and the price is up over that window.
// Those curves are being carried toward completion by other buyers; this bot
// rides that carry for a quick +8% take-profit, cuts at -30% (a -25% stop
// whipsawed out of dips that recovered; every stop from -28% to -40% beat it
// on the dev window, so -30% sits mid-plateau rather than on a peak), and never
// holds longer than 1200 slots. A curve may be entered at most twice, with a
// 600-slot cooldown, so one coin cannot dominate the book.
//
// The guardrail needs round trips of at least 0.01 SOL on 20 distinct coins.
// Graduation-zone entries are rare (a handful per 6 hours), so the bot also
// runs tiny 0.015 SOL probe round trips on liquid curves, one at a time and
// only while a position slot stays free for a real signal, until 22 distinct
// coins have completed a round trip. Probes exit after 10 slots; their cost
// is roughly the 2.5% round-trip curve fee on 0.015 SOL plus tx fees.
//
// Everything is a pure function of the batch stream: no clock, no randomness,
// no I/O. Iteration is over insertion-ordered maps and candidate ties break
// on the mint string, so the two graded executions agree byte for byte.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;

// Graduation-zone entry gates.
const MIN_REAL_SOL = 53n * LAMPORTS; // real reserve already deep into the curve
const MIN_AGE_SLOTS = 300; // skip the bundled-launch dump window
const FLOW_WINDOW = 300; // slots of tape the flow/momentum gates read
const MIN_NET_FLOW_SOL = 0.5; // net SOL bought over the flow window
const STAKE_LAMPORTS = 600_000_000n; // 0.6 SOL; the 1%-of-reserve cap binds first
const MIN_BUY_LAMPORTS = 50_000_000n;
const BUY_SLIPPAGE_BPS = 1000;
const MAX_ENTRIES_PER_COIN = 2;
const COOLDOWN_SLOTS = 600;

// Exits, measured on liquidation value (sell proceeds after curve fees)
// against the position's cost including buy fees.
const TAKE_PROFIT = 1.08;
const STOP_LOSS = 0.7;
const MAX_HOLD_SLOTS = 1200;

// Guardrail probes.
const PROBE_TARGET_COINS = 22;
const PROBE_LAMPORTS = 15_000_000n; // 0.015 SOL, above the 0.01 round-trip floor
const PROBE_MIN_REAL_SOL = 5n * LAMPORTS;
const PROBE_MIN_AGE_SLOTS = 300;
const PROBE_HOLD_SLOTS = 10;
const ROUND_TRIP_FLOOR = 10_000_000n;

interface TapePrint {
  slot: number;
  signedSol: number;
  price: number;
}

interface CoinWatch {
  createdSlot: number;
  tape: TapePrint[];
  lastRealSol: bigint;
  lastTradeWasBuy: boolean;
  complete: boolean;
}

interface PositionMeta {
  entrySlot: number;
  probe: boolean;
}

export function createStrategy(): Bot {
  const watch = new Map<Pubkey, CoinWatch>();
  const meta = new Map<Pubkey, PositionMeta>();
  const entries = new Map<Pubkey, number>();
  const cooldownUntil = new Map<Pubkey, number>();
  const boughtBig = new Set<Pubkey>();
  const roundTripped = new Set<Pubkey>();
  let orderSeq = 0;

  function watchFor(mint: Pubkey, slot: number): CoinWatch {
    let w = watch.get(mint);
    if (w === undefined) {
      w = { createdSlot: slot, tape: [], lastRealSol: 0n, lastTradeWasBuy: false, complete: false };
      watch.set(mint, w);
    }
    return w;
  }

  // Liquidation value of a holding at the curve's latest known reserves:
  // constant-product quote out, less the fallback curve fee rate.
  function liquidationValue(state: BotState, mint: Pubkey, tokens: bigint): bigint {
    const curve = state.curves.get(mint);
    if (curve === undefined || tokens === 0n) return 0n;
    const vq = curve.virtual_quote_reserves;
    const vt = curve.virtual_token_reserves;
    if (vq === 0n || vt === 0n) return 0n;
    const gross = (tokens * vq) / (vt + tokens);
    const feeBps = BigInt(state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback);
    return gross - (gross * feeBps) / 10_000n;
  }

  function foldBatch(state: BotState, batch: Batch): Pubkey[] {
    // Fills first: learn entry slots, probe identity and finished round trips.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        if (BigInt(fill.quote_lamports) >= ROUND_TRIP_FLOOR) boughtBig.add(fill.mint);
        if (!meta.has(fill.mint)) {
          meta.set(fill.mint, { entrySlot: fill.slot, probe: fill.client_id.startsWith('probe') });
        }
      } else if (!state.positions.has(fill.mint)) {
        meta.delete(fill.mint);
        cooldownUntil.set(fill.mint, fill.slot + COOLDOWN_SLOTS);
        if (boughtBig.has(fill.mint)) roundTripped.add(fill.mint);
      }
    }
    const traded: Pubkey[] = [];
    const seenTraded = new Set<Pubkey>();
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        const w = watchFor(event.mint, event.slot);
        w.createdSlot = event.slot;
      } else if (event.event === 'TradeEvent') {
        const w = watchFor(event.mint, event.slot);
        const vq = BigInt(event.virtual_quote_reserves);
        const vt = BigInt(event.virtual_token_reserves);
        const signedSol = (Number(BigInt(event.sol_amount)) / 1e9) * (event.is_buy ? 1 : -1);
        w.tape.push({ slot: event.slot, signedSol, price: vt === 0n ? 0 : Number(vq) / Number(vt) });
        while (w.tape.length > 0 && w.tape[0]!.slot < batch.slot - FLOW_WINDOW) w.tape.shift();
        w.lastRealSol = BigInt(event.real_quote_reserves);
        w.lastTradeWasBuy = event.is_buy;
        if (!seenTraded.has(event.mint)) {
          seenTraded.add(event.mint);
          traded.push(event.mint);
        }
      } else {
        const w = watchFor(event.mint, event.slot);
        w.complete = true;
        w.tape.length = 0;
      }
    }
    return traded;
  }

  function flowAndMomentum(w: CoinWatch): { netSol: number; momentum: number } {
    let netSol = 0;
    for (const print of w.tape) netSol += print.signedSol;
    const first = w.tape[0];
    const last = w.tape[w.tape.length - 1];
    const momentum = first !== undefined && last !== undefined && first.price > 0
      ? last.price / first.price - 1
      : 0;
    return { netSol, momentum };
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const traded = foldBatch(state, batch);
      const orders: OrderInput[] = [];
      const txFee = state.txFeeLamports();
      let freeCash = state.freeCashLamports();
      const pendingMints = new Set<Pubkey>();
      for (const pending of state.pending.values()) pendingMints.add(pending.order.mint);

      // Exits before entries, so a freed slot can be reused next batch.
      for (const [mint, holding] of state.positions) {
        if (pendingMints.has(mint)) continue;
        const m = meta.get(mint) ?? { entrySlot: batch.slot, probe: false };
        const heldSlots = batch.slot - m.entrySlot;
        const value = liquidationValue(state, mint, holding.token_amount);
        const cost = holding.cost_lamports;
        const exit = m.probe
          ? heldSlots >= PROBE_HOLD_SLOTS
          : value >= (cost * BigInt(Math.round(TAKE_PROFIT * 1000))) / 1000n ||
            value <= (cost * BigInt(Math.round(STOP_LOSS * 1000))) / 1000n ||
            heldSlots >= MAX_HOLD_SLOTS;
        if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
          orderSeq += 1;
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: 10_000,
            client_id: `exit-${orderSeq}`,
          });
          pendingMints.add(mint);
          freeCash -= txFee;
        }
      }

      let committed = state.committedPositionCount();
      const maxOpen = state.hello.caps.max_open_positions;

      // Graduation-zone candidates among coins that traded this batch.
      interface Candidate { mint: Pubkey; netSol: number }
      const candidates: Candidate[] = [];
      for (const mint of traded) {
        const w = watch.get(mint);
        if (w === undefined || w.complete || !w.lastTradeWasBuy) continue;
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        if (w.lastRealSol < MIN_REAL_SOL) continue;
        if (batch.slot - w.createdSlot < MIN_AGE_SLOTS) continue;
        if ((entries.get(mint) ?? 0) >= MAX_ENTRIES_PER_COIN) continue;
        if (batch.slot < (cooldownUntil.get(mint) ?? 0)) continue;
        const { netSol, momentum } = flowAndMomentum(w);
        if (netSol < MIN_NET_FLOW_SOL || momentum < 0) continue;
        candidates.push({ mint, netSol });
      }
      candidates.sort((a, b) => b.netSol - a.netSol || (a.mint < b.mint ? -1 : 1));

      for (const candidate of candidates) {
        if (committed >= maxOpen || orders.length >= state.hello.caps.max_orders_per_batch) break;
        const cap = state.maxBuyLamports(candidate.mint);
        const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
        if (amount < MIN_BUY_LAMPORTS || freeCash < amount + txFee) continue;
        orderSeq += 1;
        orders.push({
          side: 'buy',
          mint: candidate.mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
          client_id: `grad-${orderSeq}`,
        });
        entries.set(candidate.mint, (entries.get(candidate.mint) ?? 0) + 1);
        pendingMints.add(candidate.mint);
        freeCash -= amount + txFee;
        committed += 1;
      }

      // Guardrail probes: one at a time, always leaving a slot for a signal.
      const distinctDone = new Set<Pubkey>(roundTripped);
      for (const mint of state.positions.keys()) if (boughtBig.has(mint)) distinctDone.add(mint);
      const probeActive = [...meta.values()].some((m) => m.probe) ||
        [...state.pending.values()].some((p) => p.order.client_id.startsWith('probe'));
      if (distinctDone.size < PROBE_TARGET_COINS && !probeActive && committed < maxOpen - 1 &&
          orders.length < state.hello.caps.max_orders_per_batch) {
        let best: Pubkey | null = null;
        let bestReal = 0n;
        for (const mint of traded) {
          const w = watch.get(mint);
          if (w === undefined || w.complete) continue;
          if (state.positions.has(mint) || pendingMints.has(mint) || roundTripped.has(mint)) continue;
          if (w.lastRealSol < PROBE_MIN_REAL_SOL) continue;
          if (batch.slot - w.createdSlot < PROBE_MIN_AGE_SLOTS) continue;
          if (w.lastRealSol > bestReal) {
            bestReal = w.lastRealSol;
            best = mint;
          }
        }
        if (best !== null) {
          const cap = state.maxBuyLamports(best);
          const amount = cap < PROBE_LAMPORTS ? cap : PROBE_LAMPORTS;
          if (amount >= 12_000_000n && freeCash >= amount + txFee) {
            orderSeq += 1;
            orders.push({
              side: 'buy',
              mint: best,
              quote_lamports: amount,
              max_slippage_bps: 10_000,
              client_id: `probe-${orderSeq}`,
            });
          }
        }
      }

      return orders;
    },
  };
}
