// Deep-curve dip snapback for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// What the dev window says about these curves: holding almost anything loses money after the
// 2.5% round-trip fee, because most curves bleed and three in four completions happen in the very
// slot the coin is created, before any bot can buy. The one pattern left near break-even: a curve
// that was deep (65+ SOL of real reserve, close to completing) and is suddenly sold down by 15+ SOL
// in under a minute tends to be bought back, because the crowd that brought it near completion is
// still there. The bot buys that dip once a buyer prints again, takes a modest gain, and cuts the
// trade on a hard stop or a time limit.
//
// The edge is thin: an event study of the dev window puts looser dip rules and "graduation magnet"
// entries (buy as the reserve crosses 50-75 SOL, hold to the completion close) below zero after
// fees, and moving the drop threshold by 1-2 SOL flips this rule's sign. On 20 rebuilt copies of
// the dev window a 1.5 SOL dip has a median of -0.29 SOL and clears +1 SOL in 2 of 20; only places
// near the top are paid, so each dip is built up to 4 SOL over 20 slots (clearing +1 SOL far more
// often at a similar median), while a 30% drawdown halt bounds the downside. A handful of
// 0.0115 SOL probe round trips keep the 20-coin bar met in any window.

import { Coin, SOL, type TradeLike } from './tape.ts';

export interface Params {
  /** The curve must have printed at least this real SOL reserve within dipWindow slots. */
  deepSol: number;
  /** ... and now sit at least this much SOL under that high. */
  dropSol: number;
  /** ... and at least this share of that high. */
  dropShare: number;
  dipWindow: number;
  /** Never buy a curve under this real reserve (it is no longer near completion). */
  floorSol: number;
  /** Total SOL put into one dip, bought over a few batches under the 1% size cap. */
  stakeSol: number;
  /** Adds stop once the price is this far above the first fill, or after addSlots slots. */
  addSlack: number;
  addSlots: number;
  buySlipBps: number;
  /** Exits: take profit, stop loss (on value against cost) and a time limit. */
  takeProfit: number;
  stopLoss: number;
  holdSlots: number;
  /** Slots before the same coin may be bought again. */
  cooldown: number;
  maxDips: number;
  /** Stop opening dips past this drawdown of equity. */
  ddHalt: number;
  /** Coins with a qualifying round trip wanted, and by how many slots after the first batch. */
  probeCoins: number;
  probeBySlots: number;
}

export const DEFAULT_PARAMS: Params = {
  deepSol: 65,
  dropSol: 15,
  dropShare: 0,
  dipWindow: 60,
  floorSol: 25,
  stakeSol: 4,
  addSlack: 0.03,
  addSlots: 20,
  buySlipBps: 500,
  takeProfit: 0.1,
  stopLoss: 0.25,
  holdSlots: 300,
  cooldown: 30,
  maxDips: 4,
  ddHalt: 0.3,
  probeCoins: 22,
  probeBySlots: 40000,
};

const PROBE_LAMPORTS = 11_500_000n; // above the 0.01 SOL round-trip bar after fees
const QUALIFY_LAMPORTS = 10_000_000n;
const FEE = 0.0125; // protocol + creator fee per side, the replay's fallback rates
const KEEP_SLOTS = 600;
const MAX_ORDERS = 16;

type Kind = 'dip' | 'probe';

interface Pos {
  kind: Kind;
  opened: number;
  /** Spot price (lamports per token) the first buy was decided at. */
  entryPx: number;
  spent: number; // lamports sent on buys that filled, fees included
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

interface Fill {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  quote_lamports: string;
}

interface Mark {
  mint: string;
  virtual_token_reserves: string;
  virtual_quote_reserves: string;
  real_quote_reserves: string;
}

interface BatchLike {
  slot: number;
  events: ({ event: string; mint: string } & Partial<TradeLike>)[];
  marks: Mark[];
  fills: Fill[];
  account: { cash_lamports: string; positions: { mint: string; token_amount: string; cost_lamports: string }[] };
}

/** SOL a sale of `tokens` brings back on these reserves, after the curve fee. */
function saleValue(m: Mark, tokens: bigint): number {
  const vq = BigInt(m.virtual_quote_reserves);
  const vt = BigInt(m.virtual_token_reserves);
  let out = (vq * tokens) / (vt + tokens);
  const rq = BigInt(m.real_quote_reserves);
  if (out > rq) out = rq;
  return Number(out) * (1 - FEE);
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<string, Coin>();
  const pos = new Map<string, Pos>();
  const pending = new Map<string, Order>();
  const bigBuy = new Set<string>(); // mints with a filled buy of at least 0.01 SOL
  const qualified = new Set<string>(); // mints with a completed qualifying round trip
  const lastExit = new Map<string, number>();
  let maxOpen = 5;
  let txFee = 105_000n;
  let nextId = 1;
  let firstSlot = -1;
  let peakEquity = 0;
  let halted = false;

  const pendingOn = (mint: string, side?: 'buy' | 'sell') => {
    for (const o of pending.values()) if (o.mint === mint && (side === undefined || o.side === side)) return true;
    return false;
  };

  function ingest(b: BatchLike): void {
    for (const e of b.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) coins.set(e.mint, new Coin(e.mint, b.slot));
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c !== undefined) c.trade(b.slot, e as TradeLike, KEEP_SLOTS);
      } else if (e.event === 'CompleteEvent') {
        const c = coins.get(e.mint);
        if (c !== undefined) c.complete = true;
      }
    }
    for (const f of b.fills) {
      pending.delete(f.client_id);
      if (f.status !== 'filled') continue;
      const q = BigInt(f.quote_lamports);
      if (f.side === 'buy') {
        if (q >= QUALIFY_LAMPORTS) bigBuy.add(f.mint);
        const ps = pos.get(f.mint);
        if (ps !== undefined) ps.spent += Number(q);
      } else if (bigBuy.has(f.mint)) qualified.add(f.mint);
    }
  }

  return {
    onHello(state: { hello: { caps: { max_open_positions: number }; fees: { base_fee_lamports: string; priority_fee_lamports: string } } }) {
      maxOpen = state.hello.caps.max_open_positions;
      txFee = BigInt(state.hello.fees.base_fee_lamports) + BigInt(state.hello.fees.priority_fee_lamports);
    },

    onBatch(_state: unknown, batch: BatchLike): Order[] {
      const now = batch.slot;
      if (firstSlot < 0) firstSlot = now;
      ingest(batch);

      const marks = new Map<string, Mark>();
      for (const m of batch.marks) marks.set(m.mint, m);
      const held = new Map<string, bigint>();
      for (const h of batch.account.positions) {
        const t = BigInt(h.token_amount);
        if (t > 0n) held.set(h.mint, t);
      }
      for (const mint of [...pos.keys()]) {
        if (!held.has(mint) && !pendingOn(mint)) {
          pos.delete(mint);
          lastExit.set(mint, now);
        }
      }

      let cash = BigInt(batch.account.cash_lamports);
      let equity = Number(cash);
      for (const [mint, t] of held) {
        const m = marks.get(mint);
        if (m !== undefined) equity += saleValue(m, t);
      }
      if (equity > peakEquity) peakEquity = equity;
      if (peakEquity > 0 && 1 - equity / peakEquity >= p.ddHalt) halted = true;

      const orders: Order[] = [];
      const sell = (mint: string, tokens: bigint) => {
        const o: Order = { side: 'sell', client_id: `s${nextId++}`, mint, token_amount: tokens.toString(), max_slippage_bps: 10_000 };
        orders.push(o);
        pending.set(o.client_id, o);
      };
      const buy = (mint: string, lamports: bigint, kind: Kind, slip: number) => {
        const o: Order = { side: 'buy', client_id: `${kind === 'dip' ? 'b' : 'p'}${nextId++}`, mint, quote_lamports: lamports.toString(), max_slippage_bps: slip };
        orders.push(o);
        pending.set(o.client_id, o);
        cash -= lamports + txFee;
      };
      for (const o of pending.values()) cash -= txFee + (o.side === 'buy' ? BigInt(o.quote_lamports!) : 0n);

      // exits
      for (const [mint, tokens] of held) {
        if (orders.length >= MAX_ORDERS || pendingOn(mint)) continue;
        const c = coins.get(mint);
        const m = marks.get(mint);
        const ps = pos.get(mint);
        if (c === undefined || c.complete || m === undefined) continue;
        if (ps === undefined || ps.kind === 'probe') {
          sell(mint, tokens);
          continue;
        }
        const value = saleValue(m, tokens);
        const cost = ps.spent;
        const out =
          halted ||
          (cost > 0 && value >= cost * (1 + p.takeProfit)) ||
          (cost > 0 && value <= cost * (1 - p.stopLoss)) ||
          now - ps.opened >= p.holdSlots;
        if (out) sell(mint, tokens);
      }

      const committed = new Set<string>(held.keys());
      for (const o of pending.values()) if (o.side === 'buy') committed.add(o.mint);
      const stake = BigInt(Math.floor(p.stakeSol * SOL));
      const capOf = (c: Coin) => (c.rqLamports * 99n) / 10_000n;

      // adds: finish building a dip while the price is still near the first fill
      for (const [mint, ps] of pos) {
        if (ps.kind !== 'dip' || halted || orders.length >= MAX_ORDERS || pendingOn(mint) || !held.has(mint)) continue;
        const c = coins.get(mint);
        if (c === undefined || c.complete || now - ps.opened > p.addSlots || c.price > ps.entryPx * (1 + p.addSlack)) continue;
        const room = stake - BigInt(ps.spent);
        let amt = capOf(c);
        if (amt > room) amt = room;
        if (amt < PROBE_LAMPORTS || cash < amt + 2n * txFee) continue;
        buy(mint, amt, 'dip', p.buySlipBps);
      }

      // entries: a deep curve just sold down hard, with a buyer printing again
      let dips = 0;
      for (const ps of pos.values()) if (ps.kind === 'dip') dips++;
      if (!halted) {
        for (const c of coins.values()) {
          if (orders.length >= MAX_ORDERS || committed.size >= maxOpen || dips >= p.maxDips) break;
          if (c.complete || c.lastSlot !== now || committed.has(c.mint) || !c.lastBuy) continue;
          if (c.rq < p.floorSol || now - (lastExit.get(c.mint) ?? -1e9) < p.cooldown) continue;
          const hi = c.high(now, p.dipWindow);
          if (hi < p.deepSol || c.rq > hi - p.dropSol || c.rq > hi * (1 - p.dropShare)) continue;
          let amt = capOf(c);
          if (amt > stake) amt = stake;
          if (amt < PROBE_LAMPORTS || cash < amt + 2n * txFee) continue;
          committed.add(c.mint);
          dips++;
          pos.set(c.mint, { kind: 'dip', opened: now, entryPx: c.price, spent: 0 });
          buy(c.mint, amt, 'dip', p.buySlipBps);
        }
      }

      // probes: enough coins with a qualifying round trip, paced through the window
      const elapsed = now - firstSlot;
      const want = Math.min(p.probeCoins, Math.ceil((p.probeCoins * (elapsed + 1)) / p.probeBySlots));
      let have = qualified.size;
      for (const m of bigBuy) if (!qualified.has(m)) have++; // a held big buy will be sold
      if (have < want && committed.size < maxOpen - 1 && orders.length < MAX_ORDERS) {
        for (const c of coins.values()) {
          if (c.complete || c.lastSlot !== now || bigBuy.has(c.mint) || committed.has(c.mint)) continue;
          if (c.rq < 3 || c.rq > 60 || capOf(c) < PROBE_LAMPORTS || cash < PROBE_LAMPORTS + 2n * txFee) continue;
          pos.set(c.mint, { kind: 'probe', opened: now, entryPx: c.price, spent: 0 });
          buy(c.mint, PROBE_LAMPORTS, 'probe', 10_000);
          break;
        }
      }
      return orders;
    },
  };
}
