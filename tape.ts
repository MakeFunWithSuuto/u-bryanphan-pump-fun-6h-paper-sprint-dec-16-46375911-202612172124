// Per-coin memory built only from the batch stream: the curve's latest reserves and a short
// rolling tape of its trades. Everything here is deterministic: maps iterate in insertion order
// and nothing reads a clock or a random source.

export const SOL = 1_000_000_000;
export const EARLY_SLOTS = 10;

export interface Print {
  slot: number;
  buy: boolean;
  sol: number; // SOL of the trade
  user: string;
  rq: number; // real SOL reserve after the trade, in SOL
}

export class Coin {
  readonly mint: string;
  readonly firstSlot: number;
  /** Slot of its CreateEvent, -1 when the bot never saw the launch (history unknown). */
  createdSlot = -1;
  /** Real token reserve at launch. */
  rt0 = 0n;
  /** Net tokens taken off the curve in the first EARLY_SLOTS slots: snipers and bundled wallets. */
  earlyTokens = 0n;
  vq = 0n;
  vt = 0n;
  rt = 0n;
  rqLamports = 0n;
  lastSlot = 0;
  complete = false;
  /** Prints inside the longest window any rule looks at. */
  readonly prints: Print[] = [];

  constructor(mint: string, slot: number) {
    this.mint = mint;
    this.firstSlot = slot;
  }

  /** Real SOL reserve in SOL. */
  get rq(): number {
    return Number(this.rqLamports) / SOL;
  }

  /** Spot price in lamports per token. */
  get price(): number {
    return this.vt > 0n ? Number(this.vq) / Number(this.vt) : 0;
  }

  /** SOL a sale of `tokens` would bring back before fees (constant product). */
  saleLamports(tokens: bigint): bigint {
    if (tokens <= 0n || this.vt <= 0n) return 0n;
    const out = (this.vq * tokens) / (this.vt + tokens);
    return out > this.rqLamports ? this.rqLamports : out;
  }

  launch(slot: number, realTokens: string): void {
    this.createdSlot = slot;
    this.rt0 = BigInt(realTokens);
    this.rt = this.rt0;
  }

  /** Share of the tokens now off the curve that were taken in the launch slots (0 when unknown). */
  get earlyShare(): number {
    const out = this.rt0 - this.rt;
    return this.createdSlot < 0 || out <= 0n ? 0 : Number(this.earlyTokens) / Number(out);
  }

  trade(slot: number, e: TradeLike, keep: number): void {
    const rt = BigInt(e.real_token_reserves);
    if (this.createdSlot >= 0 && slot - this.createdSlot <= EARLY_SLOTS) this.earlyTokens += this.rt - rt;
    this.rt = rt;
    this.vq = BigInt(e.virtual_quote_reserves);
    this.vt = BigInt(e.virtual_token_reserves);
    this.rqLamports = BigInt(e.real_quote_reserves);
    this.lastSlot = slot;
    this.prints.push({ slot, buy: e.is_buy, sol: Number(e.sol_amount) / SOL, user: e.user, rq: this.rq });
    const cut = slot - keep;
    let drop = 0;
    while (drop < this.prints.length && this.prints[drop]!.slot < cut) drop++;
    if (drop > 0) this.prints.splice(0, drop);
  }

  /** Highest real SOL reserve printed in the last `w` slots (the current one when none). */
  high(now: number, w: number): number {
    let hi = this.rq;
    for (let i = this.prints.length - 1; i >= 0; i--) {
      const p = this.prints[i]!;
      if (p.slot <= now - w) break;
      if (p.rq > hi) hi = p.rq;
    }
    return hi;
  }

  /** Whether the latest print was a buy. */
  get lastBuy(): boolean {
    const p = this.prints[this.prints.length - 1];
    return p !== undefined && p.buy;
  }

  /** Flow statistics over the last `w` slots, ending at `now`. */
  flow(now: number, w: number): Flow {
    const from = now - w;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let startRq = -1;
    const buyers = new Set<string>();
    for (const p of this.prints) {
      if (p.slot < from) continue;
      if (startRq < 0) startRq = p.rq - (p.buy ? p.sol : -p.sol);
      if (p.buy) {
        buySol += p.sol;
        buys++;
        buyers.add(p.user);
      } else sellSol += p.sol;
    }
    return { buySol, sellSol, buys, buyers: buyers.size, rise: startRq < 0 ? 0 : this.rq - startRq };
  }
}

export interface Flow {
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: number;
  /** Real SOL reserve now minus at the start of the window. */
  rise: number;
}

export interface TradeLike {
  mint: string;
  is_buy: boolean;
  sol_amount: string;
  user: string;
  virtual_quote_reserves: string;
  virtual_token_reserves: string;
  real_quote_reserves: string;
  real_token_reserves: string;
}
