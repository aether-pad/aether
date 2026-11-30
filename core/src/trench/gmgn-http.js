/**
 * gmgn-http.js — the market data source's read-only OpenAPI over HTTPS, without starting a
 * gmgn-cli process per call. Trading stays on the CLI path (gmgn.js), which
 * signs with the trading key; nothing here can trade.
 *
 * Auth (gmgn-cli 1.7.1 dist/client/OpenApiClient.js): header X-APIKEY, and on
 * every request query `timestamp` (unix s, ±5 s) + `client_id` (a fresh UUID;
 * replays are refused within 7 s). Envelope {code, data, error, reset_at}.
 * IPv4 only (Market data answers 401/403 over IPv6).
 *
 * Rate limits are a leaky bucket per plan (Free 5, Plus 20, Pro 50 weight/s);
 * each route costs a weight (trenches 2, rank 3, kline 2, holders/traders 5,
 * info/security 1, signal 3). We spend at most `budgetPct` of the plan, and on
 * any RATE_LIMIT answer stop every call until its reset time: every request
 * during a ban extends it. PLAN_UPGRADE_REQUIRED parks that route for an hour.
 * The key is read from the Keychain per call and never logged.
 */
import { request as httpsRequest } from "node:https";
import { randomUUID } from "node:crypto";

export const GMGN_HOST = "openapi.gmgn.ai";
export const PLAN_RATE = { free: 5, plus: 20, pro: 50 };
export const ROUTE_WEIGHT = {
  "/v1/trenches": 2, "/v1/market/rank": 3, "/v1/market/token_kline": 2, "/v1/market/token_top_holders": 5,
  "/v1/market/token_top_traders": 5, "/v1/token/info": 1, "/v1/token/security": 1, "/v1/token/pool_info": 1, "/v1/market/token_signal": 3,
};

/** One HTTPS call (IPv4). Resolves { status, headers, body }. */
function nodeRequest({ method, path, headers, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const req = httpsRequest({ host: GMGN_HOST, port: 443, method, path, headers, family: 4, timeout: timeoutMs }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { if (data.length < 4 * 2 ** 20) data += c; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on("timeout", () => req.destroy(Object.assign(new Error("timeout"), { code: "E_GMGN_TIMEOUT" })));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

const num = (v) => (v === undefined || v === null || v === "" || !Number.isFinite(Number(v)) ? undefined : Number(v));
const pct = (v) => { const n = num(v); return n === undefined ? undefined : n * 100; };

/**
 * createGmgnHttp({ getKey, plan(), budgetPct(), request, now, log })
 * → { get(path, query), post(path, query, body), status(), tokenRisk(mint), trenches(opts), rank(opts), tokenInfo(mint) }
 */
export function createGmgnHttp({ getKey, plan = () => "plus", budgetPct = () => 35, request = nodeRequest, now = () => Date.now(), log = () => {} }) {
  let level = 0, levelAt = now(); // weight units used, leaking at the budget rate
  let pausedUntil = 0, pauseWhy = "";
  const parked = new Map(); // path → until (plan does not include it)
  const st = { calls: 0, fails: 0, weight: 0, rateLimited: 0, lastError: null, lastOkAt: 0 };

  const rate = () => Math.max(0.5, (PLAN_RATE[plan()] || PLAN_RATE.free) * Math.min(90, Math.max(5, budgetPct())) / 100);
  const leak = () => { const t = now(); level = Math.max(0, level - ((t - levelAt) / 1000) * rate()); levelAt = t; };
  const fail = (code, msg) => { st.fails++; st.lastError = code; return Object.assign(new Error(msg), { code }); };

  /** Spend `w` weight now if the budget allows; otherwise how long to wait. */
  function take(w) {
    leak();
    const cap = Math.max(w, rate()); // a one-second burst at most
    if (level + w <= cap) { level += w; return 0; }
    return ((level + w - cap) / rate()) * 1000;
  }

  async function call(method, path, query = {}, body = null, { timeoutMs = 10_000, wait = true } = {}) {
    if (now() < pausedUntil) throw fail("E_GMGN_RATE", `Data source paused ${Math.ceil((pausedUntil - now()) / 1000)} s (${pauseWhy})`);
    if ((parked.get(path) || 0) > now()) throw fail("E_GMGN_PLAN", `${path} is not in this data plan`);
    const w = ROUTE_WEIGHT[path] || 1;
    let delay = take(w);
    if (delay > 0) {
      if (!wait || delay > 15_000) throw fail("E_GMGN_BUDGET", "Data request budget used up for now");
      await new Promise((r) => setTimeout(r, delay));
      delay = take(w);
      if (delay > 0) throw fail("E_GMGN_BUDGET", "Data request budget used up for now");
    }
    const key = await getKey();
    if (!key) throw fail("E_NO_KEY", "no Solana data key in the Keychain");
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...query, timestamp: Math.floor(now() / 1000), client_id: randomUUID() })) {
      if (Array.isArray(v)) for (const x of v) qs.append(k, String(x)); else if (v !== undefined) qs.set(k, String(v));
    }
    const bodyStr = body ? JSON.stringify(body) : null;
    st.calls++; st.weight += w;
    let res;
    try {
      res = await request({ method, path: `${path}?${qs}`, headers: { "X-APIKEY": key, "Content-Type": "application/json", "User-Agent": "aether", ...(bodyStr ? { "Content-Length": Buffer.byteLength(bodyStr) } : {}) }, body: bodyStr, timeoutMs });
    } catch (e) { throw fail(e?.code === "E_GMGN_TIMEOUT" ? "E_GMGN_TIMEOUT" : "E_GMGN_NET", `Data source ${path} ${e?.code === "E_GMGN_TIMEOUT" ? "timed out" : "unreachable"}`); }
    let j = null;
    try { j = JSON.parse(res.body); } catch { /* not JSON */ }
    if (j && j.code === 0) { st.lastOkAt = now(); return j.data; }
    const err = String(j?.error || "");
    if (res.status === 429 || /^RATE_LIMIT|ERROR_RATE_LIMIT/.test(err)) {
      st.rateLimited++;
      const hdr = num(Array.isArray(res.headers?.["x-ratelimit-reset"]) ? res.headers["x-ratelimit-reset"][0] : res.headers?.["x-ratelimit-reset"]) || num(j?.reset_at);
      const until = err === "RATE_LIMIT_BANNED_MAX" ? now() + 300_000 : hdr ? hdr * 1000 + 1000 : now() + 30_000;
      pausedUntil = Math.max(pausedUntil, Math.min(until, now() + 300_000));
      pauseWhy = err || "429";
      log.warn?.(`gmgn: ${pauseWhy}; pausing every call for ${Math.ceil((pausedUntil - now()) / 1000)} s`);
      throw fail("E_GMGN_RATE", "Data rate limit; paused");
    }
    if (err === "PLAN_UPGRADE_REQUIRED" || err === "PRO_PLAN_REQUIRED" || /PLAN/.test(err)) { parked.set(path, now() + 3_600_000); throw fail("E_GMGN_PLAN", `${path} needs a higher data plan`); }
    throw fail("E_GMGN", `Data source ${path} failed: HTTP ${res.status}${err ? " " + err : ""}`);
  }

  const get = (path, query, o) => call("GET", path, { chain: "sol", ...query }, null, o);
  const post = (path, query, body, o) => call("POST", path, { chain: "sol", ...query }, body, o);
  const PUMP = ["Pump.fun", "pump_mayhem", "pump_mayhem_agent", "pump_agent"];

  return {
    get, post,
    status: () => ({ ...st, plan: plan(), budgetPerSec: Math.round(rate() * 10) / 10, pausedMs: Math.max(0, pausedUntil - now()), pauseWhy: now() < pausedUntil ? pauseWhy : "", parked: [...parked.entries()].filter(([, u]) => u > now()).map(([p]) => p) }),
    paused: () => now() < pausedUntil,

    /** The launchpad lifecycle lists (pump.fun): new, near completion (key `pump`), completed. */
    trenches({ types = ["new_creation", "near_completion", "completed"], limit = 40, filters = {} } = {}) {
      const section = { filters: ["offchain", "onchain"], launchpad_platform_v2: true, limit, launchpad_platform: PUMP, ...filters };
      const body = { version: "v2" };
      for (const t of types) body[t] = { ...section };
      return post("/v1/trenches", {}, body, { wait: false });
    },
    /** Trending: interval 1m | 5m | 1h …; coins created between minAge and maxAge ("1m", "10m"). */
    rank({ interval = "1m", limit = 50, minAge = "1m", maxAge = "10m", orderBy } = {}) {
      return get("/v1/market/rank", { interval, limit, platforms: PUMP, min_created: minAge, max_created: maxAge, ...(orderBy ? { order_by: orderBy, direction: "desc" } : {}) }, { wait: false });
    },
    tokenInfo: (mint) => get("/v1/token/info", { address: mint }, { wait: false }),

    /** Token info + security folded into the holder fields the scorer uses (percent), as gmgn.js tokenRisk does over the CLI. */
    async tokenRisk(mint) {
      const [info, sec] = await Promise.all([
        get("/v1/token/info", { address: mint }).catch(() => null),
        get("/v1/token/security", { address: mint }).catch(() => null),
      ]);
      if (!info && !sec) return null;
      const s = info?.stat || {};
      const dev = info?.dev || {};
      return {
        top10Pct: pct(s.top_10_holder_rate ?? sec?.top_10_holder_rate),
        devPct: pct(s.creator_hold_rate ?? sec?.creator_balance_rate),
        insiderPct: pct(sec?.suspected_insider_hold_rate),
        freshWalletPct: pct(s.fresh_wallet_rate),
        bundleVolPct: pct(s.top_bundler_trader_percentage ?? sec?.bundler_trader_amount_rate),
        phishingPct: pct(s.top_entrapment_trader_percentage),
        sniperCount: num(sec?.sniper_count),
        holders: num(info?.holder_count),
        smartWallets: num(info?.wallet_tags_stat?.smart_wallets),
        kolWallets: num(info?.wallet_tags_stat?.renowned_wallets),
        devSold: dev.creator_token_status ? dev.creator_token_status === "sell" : undefined,
        devLaunched: num(dev.creator_open_count),
        devFundedBy: typeof dev.fund_from === "string" ? dev.fund_from.slice(0, 64) : undefined,
        dexPaid: dexPaidOf(dev),
        cto: dev.cto_flag ? !!Number(dev.cto_flag) : undefined,
        twitter: info?.link?.twitter_username ? "https://x.com/" + String(info.link.twitter_username).replace(/[^A-Za-z0-9_]/g, "") : undefined,
        rugRatio: num(sec?.rug_ratio),
      };
    },
  };
}

/** DEX Screener paid for: a paid profile/socials update, an ad, a trending bar or boosts. undefined = no data. */
export function dexPaidOf(o) {
  if (!o) return undefined;
  const keys = ["dexscr_update_link", "dexscr_ad", "dexscr_trending_bar", "dexscr_boost_fee"];
  if (!keys.some((k) => o[k] !== undefined && o[k] !== null)) return undefined;
  return keys.some((k) => Number(o[k]) > 0);
}

/** Fields of a trenches / rank item, numbers parsed (Market data sends many as strings). */
export function itemOf(it) {
  const supply = num(it.total_supply) || 1e9;
  return {
    mint: String(it.address || ""),
    symbol: String(it.symbol || "").slice(0, 32),
    name: String(it.name || "").slice(0, 64),
    mcapUsd: num(it.usd_market_cap) ?? num(it.market_cap),
    supply,
    createdAt: (num(it.created_timestamp) ?? num(it.creation_timestamp) ?? 0) * 1000 || undefined,
    openedAt: (num(it.open_timestamp) ?? num(it.complete_timestamp) ?? 0) * 1000 || undefined,
    exchange: it.exchange ? String(it.exchange) : undefined,
    holders: num(it.holder_count),
    top10Pct: pct(it.top_10_holder_rate),
    bundleVolPct: pct(it.bundler_trader_amount_rate ?? it.bundler_rate),
    ratPct: pct(it.rat_trader_amount_rate),
    insiderPct: pct(it.suspected_insider_hold_rate),
    sniperCount: num(it.sniper_count),
    smartWallets: num(it.smart_degen_count),
    kolWallets: num(it.renowned_count),
    devSold: it.creator_token_status ? it.creator_token_status === "creator_close" : undefined,
    dexPaid: dexPaidOf(it),
    cto: it.cto_flag !== undefined ? !!Number(it.cto_flag) : undefined,
    washTrading: it.is_wash_trading !== undefined ? !!it.is_wash_trading : undefined,
    rank: num(it.rank),
    volUsd: num(it.volume) ?? num(it.volume_1h),
  };
}
