/**
 * bsc/assemble.js — raw Four.meme / Flap events (decode.js) → the engine's
 * tape events, the same shapes pump.fun produces (decode.js one level up), so
 * one Market, scorer and trader serve both chains.
 *
 * Units on the tape for a BSC coin: `sol`, `fee`, `vs` are in nano-BNB (1e9
 * per BNB, the lamport slot), `tok`, `vt`, `rt` in micro-tokens (1e6 per
 * token, pump's token unit). Every event carries chain: "bsc" and the venue.
 *
 * Only BNB-quoted coins are passed on: Four.meme and Flap also run curves in
 * USDT and other tokens, whose amounts are not BNB.
 *
 * Virtual reserves (what the paper fill model needs):
 *   Four.meme  constant product that ends at (maxOffers, maxFunds). With the
 *              trade's post-trade price p, remaining offers R and funds f:
 *              vt = (maxFunds − f)·R / ((maxFunds − f) − p·R),  vs = p·vt.
 *              Checked on live coins: it gives one fixed virtual start for
 *              every trade of a curve (T0 = 1.07397e9 for an 18.1 BNB curve).
 *   Flap       (reserve + r)·(1e9 + h − circulating) = k, so
 *              vt = 1e9 + h − circulating, vs = postPrice·vt.
 *
 * Coins first seen mid-life need one read-only lookup (Four.meme helper
 * getTokenInfo, Flap getTokenV5); their events wait for it (bounded), then
 * play in order. `lookup(venue, token)` is async and returns the parsed info.
 */
import { ZERO } from "./decode.js";

const NANO = 1_000_000_000n; // wei → nano-BNB
const MICRO = 1_000_000_000_000n; // wei-tokens (1e18) → micro-tokens (1e6)
const E18 = 1e18;
const toNano = (wei) => Number(wei / NANO);
const toMicro = (amt) => Number(amt / MICRO);
const f18 = (x) => Number(x) / E18;
const FLAP_SUPPLY = 1_000_000_000; // tokens

export function fourReserves({ price, offers, funds, maxFunds }) {
  const p = f18(price), R = f18(offers), df = f18(maxFunds) - f18(funds);
  let vt = df > 0 && R > 0 && df - p * R > 0 ? (df * R) / (df - p * R) : 0;
  if (!(vt > 0) || !Number.isFinite(vt)) vt = Math.max(R, 200_000_000); // at the end of the curve: the LP's side
  return { vt, vs: p * vt, p };
}

export function flapReserves({ price, circ, h }) {
  const p = f18(price);
  const vt = FLAP_SUPPLY + f18(h) - f18(circ);
  return { vt: vt > 0 ? vt : 0, vs: vt > 0 ? p * vt : 0, p };
}

/**
 * createAssembler({ lookup, emit, now, maxPending })
 *   ingest(rawEvents) → Promise  (raw events in chain order: block, then log index)
 *   info(token), stats()
 */
export function createAssembler({ lookup, emit, now = Date.now, maxPending = 2000 }) {
  const info = new Map(); // token → { venue, ok, quote, ... }  ok=false: skip (not BNB, wrong manager)
  const pendingCreate = new Map(); // token → raw create waiting for its Flap setters in the same tx
  const looking = new Map(); // token → Promise
  const st = { events: 0, skippedQuote: 0, unresolved: 0, lookups: 0, lookupFails: 0, creates: 0, trades: 0, migrations: 0 };

  function flapNew(t) { let i = info.get(t); if (!i) { i = { venue: "flap", ok: undefined, quote: undefined, circ: 0n, h: 0n, thresh: 0n, born: true }; info.set(t, i); } return i; }

  async function resolve(venue, token) {
    if (info.has(token) && info.get(token).ok !== undefined) return info.get(token);
    if (looking.has(token)) return looking.get(token);
    const p = (async () => {
      st.lookups++;
      let r = null;
      try { r = await lookup(venue, token); } catch { r = null; }
      if (!r) { st.lookupFails++; return null; }
      let i;
      if (venue === "four") i = { venue, ok: r.quote === ZERO && (!r.manager || r.manager === "0x5c952063c7fc8610ffdb798152d69f0b9550762b"), quote: r.quote, maxOffers: r.maxOffers, maxFunds: r.maxFunds, done: r.done };
      else i = { venue, ok: r.quote === ZERO && !r.n2q, quote: r.quote, circ: r.circ, h: r.h, thresh: r.thresh, status: r.status };
      if (!i.ok) st.skippedQuote++;
      if (r.symbol || r.name) { i.symbol = r.symbol || ""; i.name = r.name || ""; }
      info.set(token, { ...(info.get(token) || {}), ...i });
      return info.get(token);
    })().finally(() => looking.delete(token));
    looking.set(token, p);
    return p;
  }

  const base = (e, at) => ({ chain: "bsc", venue: e.venue, at, ts: e.ts || Math.floor(at / 1000), slot: e.block, sig: e.tx, ix: e.ix });

  function out(ev) { st.events++; try { emit(ev); } catch { /* the engine logs its own errors */ } }

  function flushCreate(token, at) {
    const c = pendingCreate.get(token);
    if (!c) return;
    pendingCreate.delete(token);
    const i = info.get(token);
    if (!i || i.ok === false) { st.skippedQuote++; return; }
    if (i.quote === undefined) { i.quote = ZERO; i.ok = true; } // a Flap create with no TokenQuoteSet: native BNB
    i.ok = i.quote === ZERO;
    if (!i.ok) { st.skippedQuote++; return; }
    st.creates++;
    const uri = /^[a-z0-9]{40,100}$/i.test(c.meta || "") ? "ipfs://" + c.meta : /^https:\/\//.test(c.meta || "") ? c.meta : undefined;
    out({ k: "C", ...base(c, at), mint: token, name: c.name, symbol: c.symbol, uri, user: c.creator, creator: c.creator, supply: FLAP_SUPPLY * 1e6, rt0: toMicro(i.thresh || 800_000_000n * 10n ** 18n), rt: toMicro(i.thresh || 800_000_000n * 10n ** 18n) });
  }

  /** A coin first seen mid-life: its ERC-20 name and symbol, once, before its first trade. */
  function nameOnce(e, at) {
    const i = info.get(e.token);
    if (!i || i.named || !(i.symbol || i.name)) return;
    i.named = true;
    out({ k: "P", chain: "bsc", venue: e.venue, at, mint: e.token, name: i.name, symbol: i.symbol, src: "chain" });
  }

  function apply(e, at) {
    const t = e.token;
    if (e.kind === "fourBuy" || e.kind === "fourSell" || e.kind === "flapBuy" || e.kind === "flapSell") nameOnce(e, at);
    switch (e.kind) {
      case "fourCreate": {
        const i = info.get(t);
        if (!i?.ok) { st.skippedQuote++; return; }
        st.creates++;
        const supply = toMicro(e.totalSupply) || 1e15;
        out({ k: "C", ...base(e, at), mint: t, name: e.name, symbol: e.symbol, user: e.creator, creator: e.creator, supply, rt0: toMicro(i.maxOffers), rt: toMicro(i.maxOffers) });
        return;
      }
      case "fourBuy":
      case "fourSell": {
        const i = info.get(t);
        if (!i?.ok) { st.skippedQuote++; return; }
        const { vt, vs } = fourReserves({ price: e.price, offers: e.offers, funds: e.funds, maxFunds: i.maxFunds });
        const sol = toNano(e.cost), fee = toNano(e.fee);
        st.trades++;
        out({ k: "T", ...base(e, at), mint: t, user: e.user, buy: e.buy ? 1 : 0, sol, tok: toMicro(e.amount), vs: Math.round(vs * 1e9), vt: Math.round(vt * 1e6), rs: toNano(e.funds), rt: toMicro(e.offers), rt0: toMicro(i.maxOffers), fbps: sol > 0 ? Math.round((fee / sol) * 10000) : 100, fee, cbps: 0, cfee: 0, xfee: 0, mayhem: 0 });
        if (e.offers === 0n && !i.complete) {
          // The curve is sold out: Four.meme moves the liquidity to PancakeSwap (an operator transaction follows).
          i.complete = true; st.migrations++;
          out({ k: "X", ...base(e, at), mint: t, user: e.user });
          const lpTok = i.maxOffers > 0n ? 1_000_000_000n * 10n ** 18n - i.maxOffers : 200_000_000n * 10n ** 18n;
          out({ k: "M", ...base(e, at), mint: t, user: e.user, pool: "", venue: "pancake", sol: toNano(e.funds), tok: toMicro(lpTok), poolFee: 25 });
        }
        return;
      }
      case "flapCreate": {
        flapNew(t);
        pendingCreate.set(t, e);
        return;
      }
      case "flapQuote": { const i = flapNew(t); i.quote = e.quote; i.ok = e.quote === ZERO; return; }
      case "flapCurve": { const i = flapNew(t); i.h = e.h; i.r = e.r; return; }
      case "flapThresh": { const i = flapNew(t); i.thresh = e.thresh; return; }
      case "flapCirc": { const i = info.get(t); if (i) i.circ = e.circ; return; }
      case "flapProgress": return;
      case "flapBuy":
      case "flapSell": {
        flushCreate(t, at);
        const i = info.get(t);
        if (!i?.ok) { st.skippedQuote++; return; }
        const { vt, vs } = flapReserves({ price: e.price, circ: i.circ, h: i.h });
        const sol = toNano(e.eth), fee = toNano(e.fee);
        const thresh = i.thresh || 800_000_000n * 10n ** 18n;
        st.trades++;
        out({ k: "T", ...base(e, at), mint: t, user: e.user, buy: e.buy ? 1 : 0, sol, tok: toMicro(e.amount), vs: Math.round(vs * 1e9), vt: Math.round(vt * 1e6), rs: 0, rt: Math.max(0, toMicro(thresh - i.circ)), rt0: toMicro(thresh), fbps: sol > 0 ? Math.round((fee / sol) * 10000) : 100, fee, cbps: 0, cfee: 0, xfee: 0, mayhem: 0 });
        return;
      }
      case "flapLaunched": {
        const i = info.get(t);
        if (!i?.ok || i.complete) return;
        i.complete = true; st.migrations++;
        out({ k: "X", ...base(e, at), mint: t, user: ZERO });
        out({ k: "M", ...base(e, at), mint: t, user: ZERO, pool: e.pool, venue: "pancake", sol: toNano(e.eth), tok: toMicro(e.amount), poolFee: 25 });
        return;
      }
      default:
    }
  }

  const tokenNeedsLookup = (e) => {
    if (e.kind.startsWith("four")) return !info.has(e.token) || info.get(e.token).ok === undefined;
    if (["flapBuy", "flapSell", "flapLaunched"].includes(e.kind)) {
      const i = info.get(e.token);
      return !i || (i.ok === undefined && !i.born);
    }
    return false;
  };

  async function ingest(raw) {
    if (!raw.length) return;
    const at = now();
    // learn what this batch's new Flap coins say about themselves before deciding on lookups
    for (const e of raw) if (e.kind === "flapCreate") flapNew(e.token);
    const need = new Map();
    for (const e of raw) if (tokenNeedsLookup(e)) need.set(e.token, e.venue);
    if (need.size > maxPending) { st.unresolved += need.size - maxPending; }
    const list = [...need].slice(0, maxPending);
    // a few at a time: the public endpoints rate-limit bursts
    for (let i = 0; i < list.length; i += 8) await Promise.all(list.slice(i, i + 8).map(([t, v]) => resolve(v, t)));
    let tx = "";
    for (const e of raw) {
      if (e.tx !== tx) { for (const t of [...pendingCreate.keys()]) flushCreate(t, at); tx = e.tx; }
      const i = info.get(e.token);
      if (e.kind.startsWith("four") && (!i || i.ok === undefined)) { st.unresolved++; continue; }
      apply(e, at);
    }
    for (const t of [...pendingCreate.keys()]) flushCreate(t, at);
    if (info.size > 50_000) { let n = info.size - 40_000; for (const k of info.keys()) { if (n-- <= 0) break; info.delete(k); } }
  }

  return { ingest, info: (t) => info.get(t), stats: () => ({ ...st, known: info.size }) };
}
