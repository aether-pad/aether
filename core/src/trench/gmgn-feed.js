/**
 * gmgn-feed.js — the market data source as the second eye on the trenches, polled (Market data has no
 * push). The chain tape stays the source for every curve trade (it is faster);
 * Market data adds what the tape cannot see:
 *
 *   trenches  new / near migration / migrated lists → holder quality, dev
 *             status, DEX-paid flags on coins we track; migrated coins' pool
 *             prices ("A" events), so migrated coins stay on the board and a
 *             position kept through migration can be priced and sold;
 *   rank      1m / 5m trending among coins 1–10 minutes old → token.trend;
 *   info      the pool price of every migrated coin we still hold.
 *
 * Everything goes through gmgn-http.js's budget; a paused or missing key just
 * means the feed waits. Nothing here trades.
 */
import { itemOf } from "./gmgn-http.js";

export const FEED_DEFAULTS = {
  enabled: true, // runs only when a Solana data key is in the Keychain
  plan: "plus",
  budgetPct: 35,
  trenchesSec: 3,
  rankSec: 5,
  heldSec: 4,
};

export function createGmgnFeed({ http, market, emit, cfg, heldMints = () => [], keepMigratedUsd = () => 20_000, log = () => {} }) {
  const timers = [];
  const st = { trenches: 0, rank: 0, held: 0, migratedPriced: 0, trending: 0, errors: 0, lastAt: 0, lastError: null };
  let busy = { trenches: false, rank: false, held: false };
  let rankTurn = 0;
  let running = false;

  const solUsd = () => market.solUsd || 150;
  const note = (e) => { st.errors++; st.lastError = e?.code || "error"; };

  function enrich(t, x) {
    const g = {};
    for (const k of ["top10Pct", "bundleVolPct", "insiderPct", "holders", "smartWallets", "kolWallets", "devSold", "ratPct", "sniperCount", "cto", "washTrading"]) if (x[k] !== undefined) g[k] = x[k];
    t.gmgn = { ...(t.gmgn || {}), ...g };
    if (x.dexPaid !== undefined) t.dexPaid = x.dexPaid;
    t.enriched.gmgn = true; t._holdAt = -1; t._sigAt = -1;
  }

  async function pollTrenches() {
    if (busy.trenches || http.paused()) return;
    busy.trenches = true;
    try {
      const data = await http.trenches({ limit: 40 });
      st.trenches++; st.lastAt = Date.now();
      // positions kept through migration can be priced from now on (trader.onMigrate checks this)
      market.ammPrices = true;
      const now = Date.now();
      for (const it of [...(data?.new_creation || []), ...(data?.pump || []), ...(data?.near_completion || [])]) {
        const x = itemOf(it);
        const t = x.mint && market.tokens.get(x.mint);
        if (t) enrich(t, x);
      }
      for (const it of data?.completed || []) {
        const x = itemOf(it);
        if (!x.mint || !(x.mcapUsd > 0)) continue;
        const t = market.tokens.get(x.mint);
        if (t) enrich(t, x);
        // a migrated coin worth keeping on the board: its pool price, in SOL per whole token
        if (x.mcapUsd >= keepMigratedUsd() || (t && market.held(x.mint))) {
          emit({ k: "A", at: now, mint: x.mint, priceSol: x.mcapUsd / solUsd() / x.supply, src: "gmgn", meta: { symbol: x.symbol, name: x.name, createdAt: x.createdAt, migratedAt: x.openedAt } });
          st.migratedPriced++;
        }
      }
    } catch (e) { note(e); } finally { busy.trenches = false; }
  }

  async function pollRank() {
    if (busy.rank || http.paused()) return;
    busy.rank = true;
    const interval = rankTurn++ % 2 ? "5m" : "1m";
    try {
      const data = await http.rank({ interval, limit: 50, minAge: "1m", maxAge: "10m" });
      st.rank++;
      const list = Array.isArray(data?.rank) ? data.rank : Array.isArray(data) ? data : [];
      const now = Date.now();
      let n = 0;
      list.forEach((it, i) => {
        const x = itemOf(it);
        const t = x.mint && market.tokens.get(x.mint);
        if (!t) return;
        const rank = x.rank || i + 1;
        // keep the better rank of the two lists while both are fresh
        if (!t.trend || now - t.trend.at > 15_000 || rank < t.trend.rank) t.trend = { rank, interval, at: now };
        enrich(t, x);
        n++;
      });
      st.trending = n;
    } catch (e) { note(e); } finally { busy.rank = false; }
  }

  async function pollHeld() {
    if (busy.held || http.paused()) return;
    const mints = heldMints().filter((m) => market.tokens.get(m)?.migrated);
    if (!mints.length) return;
    busy.held = true;
    try {
      for (const mint of mints.slice(0, 5)) {
        const info = await http.tokenInfo(mint).catch((e) => { note(e); return null; });
        const price = Number(info?.price?.price);
        if (!(price > 0)) continue;
        // Market data prices are USD per token
        emit({ k: "A", at: Date.now(), mint, priceSol: price / solUsd(), src: "gmgn" });
        st.held++;
      }
    } finally { busy.held = false; }
  }

  return {
    start() {
      if (running) return;
      running = true;
      const c = cfg();
      const every = (fn, sec) => { const iv = setInterval(fn, Math.max(1, sec) * 1000); iv.unref?.(); timers.push(iv); };
      every(pollTrenches, c.trenchesSec);
      every(pollRank, c.rankSec);
      every(pollHeld, c.heldSec);
      pollTrenches(); pollRank();
      log("gmgn feed: started");
    },
    stop() {
      if (!running) return;
      running = false;
      for (const t of timers.splice(0)) clearInterval(t);
      market.ammPrices = false;
    },
    running: () => running,
    status: () => ({ running, ...st, http: http.status() }),
    // tests
    _poll: { trenches: pollTrenches, rank: pollRank, held: pollHeld },
  };
}
