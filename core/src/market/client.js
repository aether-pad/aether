/**
 * client.js — market data through our relay (aether-app.xyz by default). The relay
 * holds the market data provider's key; Aether never does. Only the relay's public
 * market routes are called (all GET, no sign-in, no account, nothing about
 * the owner is sent):
 *
 *   /api/market/trending?chain=&window=&limit=
 *   /api/market/lanes?chain=[&lp_<lane>=&qt_<lane>=]
 *   /api/market/token/<address>?chain=
 *   /api/market/token/<address>/candles?chain=&res=&to=&limit=
 *   /api/market/token/<address>/holders?chain=
 *   /api/market/token/<address>/traders?chain=
 *   /api/market/search?q=&chain=
 *   /api/market/official      the site's own token
 *   /api/market/overview
 *
 * Every answer is untrusted: size-capped, parsed in a try, and copied field by
 * field into known shapes (numbers or null, short strings, https images only).
 *
 * Caching: each answer is kept for a few seconds (per route), the same request
 * in flight is shared, and an older copy is served (marked stale) while the
 * relay is failing. Backoff: after a failure (network, timeout, 5xx, 429) the
 * client waits 2 s, then doubles up to 60 s before it calls again; 429's
 * Retry-After is honoured. 4xx answers (bad address, unknown coin) are not
 * failures of the relay and do not start a backoff.
 */

import { isMarketChain, isAddressOn, normAddress, marketChain, RANK_CHAINS, LANE_CHAINS } from "./chains.js";

export const DEFAULT_MARKET_URL = "https://aether-app.xyz";
/** The app's own token. There is none yet: while this is empty nothing token-related shows. */
export const OFFICIAL_TOKEN = "";
export const WINDOWS = ["1m", "5m", "1h", "6h", "24h"];
export const RESOLUTIONS = ["1s", "30s", "1m", "5m", "15m", "1h", "4h", "1d"];
export const LANES = ["fresh", "soon", "graduated"];
const MAX_BODY = 4 * 1024 * 1024;
const TTL = { trending: 15_000, trendingSlow: 30_000, lanes: 5_000, token: 8_000, candles: 15_000, holders: 30_000, traders: 30_000, search: 30_000, official: 60_000, overview: 30_000 };
const STALE_FOR = 10 * 60_000; // how long an old copy may stand in while the relay is failing
const MAX_ENTRIES = 400;

export class MarketError extends Error {
  constructor(code, message, status = 0) { super(message); this.code = code; this.status = status; }
}

/**
 * The base URL to use: the market setting, else the relay the owner set for
 * the phone link (wss://host → https://host), else aether-app.xyz. Plain http is
 * accepted for 127.0.0.1 / localhost only (tests, a relay on this Mac).
 * → { url, from: "setting" | "relay" | "default" }
 */
export function resolveBaseUrl({ setting, relayUrl } = {}) {
  const s = cleanBase(setting);
  if (s) return { url: s, from: "setting" };
  if (typeof relayUrl === "string" && relayUrl.trim()) {
    const r = cleanBase(relayUrl.trim().replace(/^wss:/i, "https:").replace(/^ws:/i, "http:"));
    if (r) return { url: r, from: "relay" };
  }
  return { url: DEFAULT_MARKET_URL, from: "default" };
}

/** "https://host[:port]" from a URL string, or "" when it is not one we accept. */
export function cleanBase(v) {
  if (typeof v !== "string" || !v.trim() || v.length > 300) return "";
  let u;
  try { u = new URL(v.trim()); } catch { return ""; }
  if (u.username || u.password) return "";
  const local = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) return "";
  return u.origin;
}

/* ───────────── shapes (relay lib/terminal/src/terminal.ts) ───────────── */

const n = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const s = (v, max = 120) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, max) : "");
const sOr = (v, max) => { const x = s(v, max); return x || null; };
const httpsUrl = (v) => (typeof v === "string" && v.length < 600 && /^https:\/\//i.test(v) ? v : null);
const arr = (v, max = 200) => (Array.isArray(v) ? v.slice(0, max) : []);
const VENUES = new Set(["pump", "pumpswap", "raydium", "meteora", "orca", "other"]);
const DEV = new Set(["holding", "sold", "burnt", "sold_part"]);

/** One list row (Coin). */
export function cleanCoin(c, chain) {
  if (!c || typeof c !== "object") return null;
  const mint = s(c.mint, 64);
  if (!mint) return null;
  const ch = isMarketChain(c.chain) ? c.chain : chain || "sol";
  const out = {
    mint, chain: ch,
    name: s(c.name, 80), symbol: s(c.symbol, 24), image: httpsUrl(c.image),
    priceUsd: n(c.priceUsd), mcapUsd: n(c.mcapUsd), liquidityUsd: n(c.liquidityUsd), volumeUsd: n(c.volumeUsd), changePct: n(c.changePct),
    buys: n(c.buys), sells: n(c.sells), holders: n(c.holders), createdAt: n(c.createdAt),
    venue: VENUES.has(c.venue) ? c.venue : "other", curvePct: n(c.curvePct),
    top10Pct: n(c.top10Pct), devPct: n(c.devPct), snipers: n(c.snipers), bundlerPct: n(c.bundlerPct),
    socials: {},
  };
  const so = c.socials && typeof c.socials === "object" ? c.socials : {};
  for (const k of ["x", "telegram", "website"]) { const u = httpsUrl(so[k]) || (k === "x" && typeof so[k] === "string" && /^@?\w{1,15}$/.test(so[k]) ? so[k] : null); if (u) out.socials[k] = u; }
  if (c.official === true) out.official = true;
  for (const k of ["launchpad", "quote", "devAddress"]) { const v = sOr(c[k], 64); if (v) out[k] = v; }
  for (const k of ["insidersPct", "snipersPct", "phishingPct", "freshPct", "botDegens", "kols", "smartMoney", "netBuyUsd", "feesNative"]) { const v = n(c[k]); if (v !== null) out[k] = v; }
  for (const k of ["dexPaid", "cto"]) if (typeof c[k] === "boolean") out[k] = c[k];
  if (DEV.has(c.devStatus)) out.devStatus = c.devStatus;
  return out;
}
const coins = (xs, chain, max = 100) => arr(xs, max).map((c) => cleanCoin(c, chain)).filter(Boolean);

const winStat = (w) => ({ changePct: n(w?.changePct), volumeUsd: n(w?.volumeUsd), buys: n(w?.buys), sells: n(w?.sells), buyVolumeUsd: n(w?.buyVolumeUsd), sellVolumeUsd: n(w?.sellVolumeUsd) });
const bOrNull = (v) => (typeof v === "boolean" ? v : null);

/** A coin page (TokenDetail). */
export function cleanToken(t, chain) {
  const base = cleanCoin(t, chain);
  if (!base) return null;
  const stats = {};
  for (const w of WINDOWS) stats[w] = winStat(t.stats?.[w]);
  const sf = t.safety || {};
  const pool = t.pool && typeof t.pool === "object" ? { address: sOr(t.pool.address, 64), venue: VENUES.has(t.pool.venue) ? t.pool.venue : "other", quoteSymbol: s(t.pool.quoteSymbol, 16), quoteReserve: n(t.pool.quoteReserve) } : null;
  const dev = t.dev && typeof t.dev === "object" ? { address: sOr(t.dev.address, 64), created: n(t.dev.created), graduated: n(t.dev.graduated), holdsPct: n(t.dev.holdsPct) } : null;
  return {
    ...base,
    description: sOr(t.description, 600), supply: n(t.supply), decimals: Number.isInteger(t.decimals) && t.decimals >= 0 && t.decimals <= 36 ? t.decimals : 18,
    creator: sOr(t.creator, 64), pool, athMcapUsd: n(t.athMcapUsd), stats,
    safety: { mintRenounced: bOrNull(sf.mintRenounced), freezeRenounced: bOrNull(sf.freezeRenounced), lpBurnedPct: n(sf.lpBurnedPct), top10Pct: n(sf.top10Pct), devPct: n(sf.devPct), insidersPct: n(sf.insidersPct), bundlersPct: n(sf.bundlersPct), snipersPct: n(sf.snipersPct), rugRatio: n(sf.rugRatio), honeypot: bOrNull(sf.honeypot) },
    dev, ts: n(t.ts),
  };
}
const tags = (v) => arr(v, 8).map((x) => s(x, 24)).filter(Boolean);
const cleanHolder = (h) => (h && typeof h === "object" && s(h.address, 64) ? { address: s(h.address, 64), pct: n(h.pct), amount: n(h.amount), valueUsd: n(h.valueUsd), tags: tags(h.tags), boughtUsd: n(h.boughtUsd), soldUsd: n(h.soldUsd), pnlUsd: n(h.pnlUsd) } : null);
const cleanTrader = (h) => (h && typeof h === "object" && s(h.address, 64) ? { address: s(h.address, 64), tags: tags(h.tags), boughtUsd: n(h.boughtUsd), soldUsd: n(h.soldUsd), pnlUsd: n(h.pnlUsd), pnlPct: n(h.pnlPct), holdsPct: n(h.holdsPct), buys: n(h.buys), sells: n(h.sells) } : null);
const cleanCandle = (c) => (c && typeof c === "object" && n(c.t) !== null && n(c.c) !== null ? { t: c.t, o: n(c.o) ?? c.c, h: n(c.h) ?? c.c, l: n(c.l) ?? c.c, c: c.c, v: n(c.v) ?? 0 } : null);

/* ───────────── the client ───────────── */

/**
 * createMarketClient({ baseUrl: () => string, fetch?, now?, timeoutMs?, log? })
 * Every method resolves to the cleaned answer plus `{ source: { url, at, stale, cached } }`,
 * or throws MarketError (code E_BAD | E_NOT_FOUND | E_RATE | E_UPSTREAM | E_NOT_SET_UP | E_RELAY_DOWN).
 */
export function createMarketClient({ baseUrl = () => DEFAULT_MARKET_URL, fetch: doFetch = globalThis.fetch, now = Date.now, timeoutMs = 8000, log = null, userAgent = "V-agent" } = {}) {
  const cache = new Map(); // key → { at, ttl, value }
  const inflight = new Map();
  const st = { fails: 0, backoffUntil: 0, lastOkAt: 0, lastError: null, lastErrorAt: 0, calls: 0, cacheHits: 0, base: "" };

  const put = (key, value, ttl) => {
    cache.delete(key);
    cache.set(key, { at: now(), ttl, value });
    if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value);
  };
  const fail = (msg, retryAfterMs = 0) => {
    st.fails++;
    const wait = Math.max(retryAfterMs, Math.min(60_000, 2000 * 2 ** Math.min(5, st.fails - 1)));
    st.backoffUntil = now() + wait;
    st.lastError = msg; st.lastErrorAt = now();
  };

  async function fetchJson(path) {
    const base = baseUrl();
    if (base !== st.base) { st.base = base; st.fails = 0; st.backoffUntil = 0; cache.clear(); }
    const url = base + path;
    st.calls++;
    let res;
    try {
      res = await doFetch(url, { method: "GET", headers: { accept: "application/json", "user-agent": userAgent }, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      const timeout = e?.name === "TimeoutError" || e?.name === "AbortError";
      const msg = timeout ? `The market relay (${hostOf(base)}) did not answer in ${Math.round(timeoutMs / 1000)} s.` : `Could not reach the market relay (${hostOf(base)}).`;
      fail(msg);
      throw new MarketError("E_RELAY_DOWN", msg);
    }
    const text = await readCapped(res);
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = null; }
    if (res.ok) {
      if (body === null || typeof body !== "object") { fail("The market relay sent an answer Aether could not read."); throw new MarketError("E_UPSTREAM", "The market relay sent an answer Aether could not read."); }
      st.fails = 0; st.backoffUntil = 0; st.lastOkAt = now();
      return body;
    }
    const code = typeof body?.error?.code === "string" ? body.error.code.replace(/[^A-Z_]/g, "").slice(0, 24) : "";
    const message = s(body?.error?.message, 200) || `The market relay answered ${res.status}.`;
    if (res.status === 429) {
      const ra = Number(res.headers?.get?.("retry-after"));
      fail("The market relay asked Aether to slow down.", Number.isFinite(ra) && ra > 0 ? Math.min(300, ra) * 1000 : 0);
      throw new MarketError("E_RATE", "The market relay asked Aether to slow down. It will try again shortly.", 429);
    }
    if (res.status >= 500) {
      // "not set up" is the relay's own state, not a network failure: back off, but say it plainly
      fail(message);
      throw new MarketError(code === "E_NOT_SET_UP" ? "E_NOT_SET_UP" : "E_UPSTREAM", code === "E_NOT_SET_UP" ? "The market relay has no market data set up yet." : message, res.status);
    }
    throw new MarketError(res.status === 404 ? "E_NOT_FOUND" : "E_BAD", message, res.status);
  }

  /** Cached GET of `path`, cleaned by `shape`. */
  async function get(path, ttl, shape, { fresh = false } = {}) {
    const key = path;
    const hit = cache.get(key);
    const t = now();
    if (hit && !fresh && t - hit.at < hit.ttl) { st.cacheHits++; return { ...hit.value, source: { url: st.base || baseUrl(), at: hit.at, cached: true, stale: false } }; }
    if (t < st.backoffUntil) {
      if (hit && t - hit.at < STALE_FOR) return { ...hit.value, source: { url: st.base, at: hit.at, cached: true, stale: true } };
      throw new MarketError("E_RELAY_DOWN", `${st.lastError || "The market relay is not answering."} Trying again in ${Math.ceil((st.backoffUntil - t) / 1000)} s.`);
    }
    if (inflight.has(key)) return inflight.get(key);
    const p = (async () => {
      try {
        const raw = await fetchJson(path);
        const value = shape(raw);
        put(key, value, ttl);
        return { ...value, source: { url: st.base, at: now(), cached: false, stale: false } };
      } catch (e) {
        if (!(e instanceof MarketError)) { log?.warn?.("market: " + (e?.message || e)); throw new MarketError("E_UPSTREAM", "The market relay answer could not be used."); }
        const old = cache.get(key);
        if (old && (e.code === "E_RELAY_DOWN" || e.code === "E_UPSTREAM" || e.code === "E_RATE") && now() - old.at < STALE_FOR) return { ...old.value, source: { url: st.base, at: old.at, cached: true, stale: true, error: e.message } };
        throw e;
      } finally { inflight.delete(key); }
    })();
    inflight.set(key, p);
    return p;
  }

  const bad = (m) => { throw new MarketError("E_BAD", m); };
  const chainOk = (chain, allowed, what) => {
    if (!isMarketChain(chain)) bad(`Pick a chain: ${allowed.join(", ")}.`);
    if (!allowed.includes(chain)) bad(`${marketChain(chain).name} has no ${what} on the relay (coin pages and search only).`);
    return chain;
  };
  const addrOk = (chain, a) => {
    if (!isMarketChain(chain)) bad("Pick a chain for that address.");
    const x = typeof a === "string" ? a.trim() : "";
    if (!isAddressOn(chain, x)) bad(`That is not a coin address on ${marketChain(chain).name}.`);
    return normAddress(chain, x);
  };
  const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== "").map(([k, v]) => [k, String(v)])).toString();

  return {
    async trending({ chain = "bsc", window = "1h", limit = 50, fresh } = {}) {
      chainOk(chain, RANK_CHAINS, "trending list");
      if (!WINDOWS.includes(window)) bad("Pick a window: " + WINDOWS.join(", ") + ".");
      const lim = Math.max(1, Math.min(100, Math.floor(Number(limit) || 50)));
      const slow = chain !== "bsc" && chain !== "sol";
      return get(`/api/market/trending?${qs({ chain, window, limit: lim })}`, slow ? TTL.trendingSlow : TTL.trending,
        (r) => ({ chain, window, coins: coins(r.coins, chain), ts: n(r.ts) }), { fresh });
    },
    async lanes({ chain = "bsc", lp = {}, qt = {}, fresh } = {}) {
      chainOk(chain, LANE_CHAINS, "launchpad lanes");
      const q = { chain };
      for (const l of LANES) {
        const a = arr(lp[l], 40).map((x) => s(x, 32)).filter((x) => /^[a-z0-9_]+$/.test(x));
        const b = arr(qt[l], 20).map((x) => s(x, 16)).filter((x) => /^[a-z0-9]+$/i.test(x));
        if (a.length) q["lp_" + l] = [...new Set(a)].sort().join(",");
        if (b.length) q["qt_" + l] = [...new Set(b)].sort().join(",");
      }
      return get(`/api/market/lanes?${qs(q)}`, TTL.lanes, (r) => ({ chain, fresh: coins(r.fresh, chain), soon: coins(r.soon, chain), graduated: coins(r.graduated, chain), ts: n(r.ts) }), { fresh });
    },
    async token({ chain, address, fresh } = {}) {
      const a = addrOk(chain, address);
      return get(`/api/market/token/${encodeURIComponent(a)}?${qs({ chain })}`, TTL.token, (r) => {
        const t = cleanToken(r, chain);
        if (!t) throw new MarketError("E_NOT_FOUND", "The relay has nothing on that coin.");
        return { token: t };
      }, { fresh });
    },
    async candles({ chain, address, res = "1m", to, limit = 120 } = {}) {
      const a = addrOk(chain, address);
      if (!RESOLUTIONS.includes(res)) bad("Pick a chart step: " + RESOLUTIONS.join(", ") + ".");
      const lim = Math.max(1, Math.min(500, Math.floor(Number(limit) || 120)));
      const toSec = to === undefined || to === null ? undefined : Math.floor(Number(to));
      if (toSec !== undefined && !(toSec > 1_400_000_000)) bad("`to` must be Unix seconds.");
      return get(`/api/market/token/${encodeURIComponent(a)}/candles?${qs({ chain, res, to: toSec, limit: lim })}`, TTL.candles,
        (r) => ({ chain, res, candles: arr(r.candles, 500).map(cleanCandle).filter(Boolean) }));
    },
    async holders({ chain, address } = {}) {
      const a = addrOk(chain, address);
      return get(`/api/market/token/${encodeURIComponent(a)}/holders?${qs({ chain })}`, TTL.holders, (r) => ({ chain, holders: arr(r.holders, 100).map(cleanHolder).filter(Boolean) }));
    },
    async traders({ chain, address } = {}) {
      const a = addrOk(chain, address);
      return get(`/api/market/token/${encodeURIComponent(a)}/traders?${qs({ chain })}`, TTL.traders, (r) => ({ chain, traders: arr(r.traders, 100).map(cleanTrader).filter(Boolean) }));
    },
    async search({ q, chain } = {}) {
      const text = typeof q === "string" ? q.trim() : "";
      if (!text || Array.from(text).length > 64) bad("Type 1 to 64 characters to search.");
      if (chain !== undefined && chain !== "all" && !isMarketChain(chain)) bad("Pick a chain or all.");
      const c = chain || "all";
      return get(`/api/market/search?${qs({ q: text, chain: c })}`, TTL.search, (r) => ({ chain: c, coins: coins(r.coins, c === "all" ? undefined : c, 50) }));
    },
    /** The site's own token: hidden while OFFICIAL_TOKEN is empty. */
    async official() {
      if (!OFFICIAL_TOKEN) return { show: false, name: "", symbol: "", mint: "", status: "", note: "", image: null, chain: "bsc", coin: null, ts: now() };
      return get("/api/market/official", TTL.official, (r) => ({
        show: r.show !== false, name: s(r.name, 40), symbol: s(r.symbol, 16), mint: sOr(r.mint, 64), status: s(r.status, 80), note: sOr(r.note, 300), image: httpsUrl(r.image),
        chain: isMarketChain(r.chain) ? r.chain : "sol", coin: r.coin ? cleanCoin(r.coin, isMarketChain(r.chain) ? r.chain : "sol") : null, ts: n(r.ts),
      }));
    },
    async overview() {
      return get("/api/market/overview", TTL.overview, (r) => ({ solUsd: n(r.solUsd), live: r.live === true, ts: n(r.ts) }));
    },
    status() {
      const t = now();
      return { url: st.base || baseUrl(), ok: st.fails === 0 && st.lastOkAt > 0, lastOkAt: st.lastOkAt || null, lastError: st.lastError, lastErrorAt: st.lastErrorAt || null, backoffSec: t < st.backoffUntil ? Math.ceil((st.backoffUntil - t) / 1000) : 0, calls: st.calls, cacheHits: st.cacheHits, cached: cache.size };
    },
    clear() { cache.clear(); st.fails = 0; st.backoffUntil = 0; },
  };
}

const hostOf = (u) => { try { return new URL(u).host; } catch { return "relay"; } };

async function readCapped(res) {
  const len = Number(res.headers?.get?.("content-length"));
  if (Number.isFinite(len) && len > MAX_BODY) { try { await res.body?.cancel?.(); } catch { /* */ } throw new MarketError("E_UPSTREAM", "The market relay answer was too large."); }
  if (!res.body?.getReader) { const t = await res.text(); if (t.length > MAX_BODY) throw new MarketError("E_UPSTREAM", "The market relay answer was too large."); return t; }
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) { try { await reader.cancel(); } catch { /* */ } throw new MarketError("E_UPSTREAM", "The market relay answer was too large."); }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}
