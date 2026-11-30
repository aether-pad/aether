/**
 * decode.js — pump.fun bonding-curve events from `logsSubscribe` log lines.
 *
 * Layouts follow the program's published Anchor IDL (pump-fun/pump-public-docs
 * idl/pump.json, fetched 2026-11-13) and were checked field by field against
 * live transactions with core/scripts/verify-decoder.js (getTransaction balance
 * deltas). Only `Program data:` lines emitted while the pump program itself is
 * on top of the invoke stack are trusted: any program in a transaction can log
 * bytes that start with the pump discriminator, so attribution matters.
 *
 * Output events are small plain objects with Number fields (lamports and raw
 * token units fit in 2^53 on these curves) so the tape can be JSON lines.
 *
 *   T  trade     {k:"T", mint, user, buy, sol, tok, vs, vt, rs, rt, fbps, fee, cbps, cfee, xfee, creator, ts, ix, mayhem}
 *   C  create    {k:"C", mint, name, symbol, uri, curve, user, creator, ts, vt, vs, rt, supply, mayhem, cashback}
 *   X  complete  {k:"X", mint, user, curve, ts}                        (curve finished; migration follows)
 *   M  migrated  {k:"M", mint, user, pool, sol, tok, poolFee, ts}       (liquidity moved to PumpSwap)
 *
 * Coins quoted in anything other than SOL (the program supports other quote
 * mints and multi-hop curve swaps) are reported as {k:"Q", mint} and ignored by
 * the engine: their reserves are not in SOL.
 */

export const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
export const PUMP_AMM_PROGRAM = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
export const WSOL = "So11111111111111111111111111111111111111112";
export const DEFAULT_PUBKEY = "11111111111111111111111111111111";

/** sha256("event:<Name>")[0..8], confirmed present in live pump logs (see scripts/probe.js). */
export const DISC = {
  trade: "bddb7fd34ee661ee",
  create: "1b72a94ddeeb6376",
  complete: "5f72619cd42e9808",
  migrate: "bde95db95c94ea94",
};

const LAMPORTS = 1e9;
export const TOKEN_DECIMALS = 6;
export const TOKEN_UNIT = 1e6;
/** Real token reserves at launch: when they hit 0 the curve completes. */
export const INITIAL_REAL_TOKENS = 793_100_000 * TOKEN_UNIT;
export const INITIAL_VIRTUAL_TOKENS = 1_073_000_000 * TOKEN_UNIT;
export const INITIAL_VIRTUAL_SOL = 30 * LAMPORTS;
export const TOTAL_SUPPLY = 1_000_000_000 * TOKEN_UNIT;

const DATA_PREFIX = "Program data: ";
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Base58 for a 32-byte key; byte arithmetic, no BigInt. */
export function base58(buf, off = 0, len = 32) {
  let zeros = 0;
  while (zeros < len && buf[off + zeros] === 0) zeros++;
  const digits = [];
  for (let i = off + zeros; i < off + len; i++) {
    let carry = buf[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) { digits.push(carry % 58); carry = (carry / 58) | 0; }
  }
  let s = "1".repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i--) s += B58[digits[i]];
  return s;
}

/** Little cursor over a Buffer. u64 values are returned as Number. */
class Reader {
  constructor(buf, off = 8) { this.b = buf; this.o = off; }
  left() { return this.b.length - this.o; }
  pk() { const v = base58(this.b, this.o, 32); this.o += 32; return v; }
  isZeroPk() { for (let i = 0; i < 32; i++) if (this.b[this.o + i] !== 0) return false; return true; }
  skip(n) { this.o += n; }
  u8() { return this.b[this.o++]; }
  bool() { return this.b[this.o++] !== 0; }
  u16() { const v = this.b.readUInt16LE(this.o); this.o += 2; return v; }
  u32() { const v = this.b.readUInt32LE(this.o); this.o += 4; return v; }
  u64() { const lo = this.b.readUInt32LE(this.o), hi = this.b.readUInt32LE(this.o + 4); this.o += 8; return hi * 4294967296 + lo; }
  i64() { const lo = this.b.readUInt32LE(this.o), hi = this.b.readInt32LE(this.o + 4); this.o += 8; return hi * 4294967296 + lo; }
  str(max = 512) { const n = this.u32(); if (n > max || n > this.left()) throw new Error("bad string"); const s = this.b.toString("utf8", this.o, this.o + n); this.o += n; return s; }
}

/** TradeEvent per IDL. Returns null on a short/odd buffer. */
export function decodeTrade(buf) {
  if (buf.length < 225) return null;
  const r = new Reader(buf);
  const ev = {
    k: "T",
    mint: r.pk(),
    sol: r.u64(),
    tok: r.u64(),
    buy: r.bool() ? 1 : 0,
    user: r.pk(),
    ts: r.i64(),
    vs: r.u64(),
    vt: r.u64(),
    rs: r.u64(),
    rt: r.u64(),
    fbps: 0,
    fee: 0,
    cbps: 0,
    cfee: 0,
    xfee: 0,
    creator: "",
    ix: "",
    mayhem: 0,
  };
  r.skip(32); // fee_recipient (not needed downstream)
  ev.fbps = r.u64(); // fee_basis_points (protocol)
  ev.fee = r.u64();
  ev.creator = r.pk();
  ev.cbps = r.u64(); // creator_fee_basis_points
  ev.cfee = r.u64();
  // Fields after creator_fee arrived with later program versions; read them if present.
  if (r.left() >= 33 + 4) {
    r.skip(1 + 8 + 8 + 8 + 8); // track_volume, total_unclaimed_tokens, total_claimed_tokens, current_sol_volume, last_update_timestamp
    try { ev.ix = r.str(64); } catch { return ev; }
    if (r.left() >= 1 + 32) {
      ev.mayhem = r.bool() ? 1 : 0;
      r.u64(); // cashback_fee_basis_points
      const cashback = r.u64();
      r.u64(); // buyback_fee_basis_points
      const buyback = r.u64();
      const nShare = r.u32();
      if (nShare > 64 || nShare * 34 > r.left()) return ev;
      r.skip(nShare * 34); // Shareholder {address, share_bps u16}
      if (r.left() >= 32 + 8 * 7) {
        const solQuote = r.isZeroPk() || base58(r.b, r.o, 32) === WSOL;
        if (!solQuote) return { k: "Q", mint: ev.mint, ts: ev.ts };
        r.skip(32); // quote_mint
        r.skip(8 * 3); // quote_amount, virtual_quote_reserves, real_quote_reserves
        r.u64(); // holder_rewards_bps
        const holder = r.u64();
        // Extra fee legs paid by the trader beyond protocol + creator fee.
        ev.xfee = cashback + buyback + holder;
      }
    }
  }
  // A SOL-quoted curve always has virtual SOL; zero means another quote mint (older layout).
  if (ev.vs === 0) return { k: "Q", mint: ev.mint, ts: ev.ts };
  return ev;
}

export function decodeCreate(buf) {
  const r = new Reader(buf);
  const ev = { k: "C", name: r.str(256), symbol: r.str(64), uri: r.str(512) };
  ev.mint = r.pk();
  ev.curve = r.pk();
  ev.user = r.pk();
  ev.creator = r.pk();
  ev.ts = r.i64();
  ev.vt = r.u64();
  ev.vs = r.u64();
  ev.rt = r.u64();
  ev.supply = r.u64();
  ev.mayhem = 0; ev.cashback = 0;
  if (r.left() >= 32 + 2) {
    r.skip(32); // token_program
    ev.mayhem = r.bool() ? 1 : 0;
    ev.cashback = r.bool() ? 1 : 0;
    if (r.left() >= 32 + 8) {
      const solQuote = r.isZeroPk() || base58(r.b, r.o, 32) === WSOL;
      r.skip(32);
      const vq = r.u64();
      if (!solQuote) return { k: "Q", mint: ev.mint, ts: ev.ts };
      if (!ev.vs && vq) ev.vs = vq;
    }
  }
  return ev;
}

export function decodeComplete(buf) {
  const r = new Reader(buf);
  return { k: "X", user: r.pk(), mint: r.pk(), curve: r.pk(), ts: r.i64() };
}

export function decodeMigrate(buf) {
  const r = new Reader(buf);
  const ev = { k: "M", user: r.pk(), mint: r.pk(), tok: r.u64(), sol: r.u64(), poolFee: r.u64() };
  r.skip(32); // bonding_curve
  ev.ts = r.i64();
  ev.pool = r.pk();
  return ev;
}

const DECODERS = new Map([
  [DISC.trade, decodeTrade],
  [DISC.create, decodeCreate],
  [DISC.complete, decodeComplete],
  [DISC.migrate, decodeMigrate],
]);

/** Decode one base64 payload; returns an event or null. */
export function decodeData(b64) {
  const buf = Buffer.from(b64, "base64");
  if (buf.length < 8) return null;
  const fn = DECODERS.get(buf.toString("hex", 0, 8));
  if (!fn) return null;
  try { return fn(buf); } catch { return null; }
}

/**
 * Walk one transaction's log lines and return the pump events in order.
 * Tracks the invoke stack so only data emitted by the pump program counts.
 * `stats` (optional) counts truncations and foreign lines.
 */
export function decodeLogs(logs, stats) {
  const out = [];
  const stack = [];
  for (let i = 0; i < logs.length; i++) {
    const l = logs[i];
    if (l.charCodeAt(0) !== 80 /* P */) { if (stats && l.startsWith("Log truncated")) stats.truncated++; continue; }
    if (l.startsWith(DATA_PREFIX)) {
      if (stack[stack.length - 1] !== PUMP_PROGRAM) { if (stats) stats.foreign++; continue; }
      const ev = decodeData(l.slice(DATA_PREFIX.length));
      if (ev) out.push(ev);
      continue;
    }
    if (l.startsWith("Program ")) {
      // "Program <id> invoke [n]" | "Program <id> success" | "Program <id> failed: …" | "Program <id> consumed …"
      const sp = l.indexOf(" ", 8);
      if (sp < 0) continue;
      const rest = l.charCodeAt(sp + 1);
      if (rest === 105 /* i */ && l.startsWith(" invoke", sp)) stack.push(l.slice(8, sp));
      else if ((rest === 115 /* s */ && l.startsWith(" success", sp)) || (rest === 102 /* f */ && l.startsWith(" failed", sp))) stack.pop();
    }
  }
  return out;
}

/** Price in SOL per whole token from virtual reserves. */
export const priceOf = (vs, vt) => (vt > 0 ? (vs / LAMPORTS) / (vt / TOKEN_UNIT) : 0);
/** Market cap in SOL (1B supply). */
export const mcapOf = (vs, vt) => priceOf(vs, vt) * (TOTAL_SUPPLY / TOKEN_UNIT);
/** Bonding progress 0–100 from real token reserves. */
export const bondingPctOf = (rt) => Math.max(0, Math.min(100, 100 * (1 - rt / INITIAL_REAL_TOKENS)));
