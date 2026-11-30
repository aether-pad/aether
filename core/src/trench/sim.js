/**
 * sim.js — run strategy variants over one tape (replay) side by side.
 * Every variant sees the identical Market; each has its own portfolio, PRNG
 * and wallet-tracker-free copy of nothing else, so results are comparable and
 * a replay with the same tape and seed returns the same numbers.
 */
import { Market } from "./market.js";
import { Trader } from "./trader.js";
import { WalletTracker } from "./wallets.js";
import { resolveParams } from "./strategies.js";
import { LIMITS } from "./fill.js";
import { chainParams } from "../chain/index.js";

/**
 * Build a market with one trader per strategy.
 * opts: { strategies: string[], seed, startSol, params (overrides for all), userStrategies, tracked: TrackedWallet[] (copied in), traderHooks: per-trader hooks factory, traderOpts: extra Trader options }
 */
export function createSimMarket({ strategies, seed = 1, startSol, params = {}, userStrategies = {}, tracked = [], traderHooks = () => ({}), traderOpts = {}, solUsd = 150, idPrefix = "sim", chain = null, bnbPerSol }) {
  const tracker = new WalletTracker({});
  for (const w of tracked) { try { const t = tracker.track(w.address, { label: w.label, source: w.source, tags: w.tags, confidence: w.confidence, at: 0 }); t.hits = w.hits || 0; t.misses = w.misses || 0; tracker.restatus(t); } catch { /* skip bad */ } }
  const market = new Market({ tracker });
  market.solUsd = solUsd;
  const traders = [];
  for (const id of strategies) {
    const p = resolveParams(id, userStrategies, params);
    if (!p) throw new Error("unknown strategy: " + id);
    let n = 0;
    const tr = new Trader({ id, strategyId: id, params: p, seed, startSol: startSol ?? chainParams(p, chain || "sol", bnbPerSol).startSol, solUsd: () => (chain === "bsc" ? market.bnbUsd : market.solUsd), hooks: {}, newId: (k) => `${idPrefix}-${id}-${k}${++n}`, chain, bnbPerSol, ...traderOpts });
    tr.hooks = { bought: (mint, at) => tracker.noteBought(mint, at), ...traderHooks(tr) };
    market.addTrader(tr);
    traders.push(tr);
  }
  return { market, tracker, traders };
}

/**
 * Replay an in-memory tape. `onProgress(frac)` is called every ~2000 events;
 * when `yieldEvery` is set the loop yields to the event loop (daemon use).
 */
export async function replay(events, opts = {}) {
  // a BSC tape trades in BNB with BSC-scaled params unless the caller says otherwise
  const chain = opts.chain !== undefined ? opts.chain : tapeChain(events);
  const { market, tracker, traders } = createSimMarket({ ...opts, chain });
  const total = events.length;
  const t0 = Date.now();
  let i = 0;
  for (; i < total; i++) {
    if (opts.signal?.aborted) break;
    market.handle(events[i]);
    if (i % 2000 === 0) {
      opts.onProgress?.(i / total);
      if (opts.yieldEvery) await new Promise((r) => setImmediate(r));
    }
  }
  const end = market.clock;
  market.advance(end + 30_000); // let in-flight orders resolve
  for (const tr of traders) tr.closeAll(market.clock, market, "sim_end");
  const results = {};
  for (const tr of traders) results[tr.strategyId] = tr.result(market.clock);
  return {
    results, traders, market, tracker,
    meta: { events: i, total, tapeMinutes: total ? (events[total - 1].at - events[0].at) / 60000 : 0, wallMs: Date.now() - t0, counts: market.counts, tokensLeft: market.tokens.size, tracked: tracker.tracked.size, feedLagMs: Math.round(market.feedLagMs), limits: LIMITS },
  };
}

/** The chain a tape was recorded on: that of its first trade (null when it has none). */
export function tapeChain(events) {
  for (let i = 0; i < Math.min(events.length, 5000); i++) { const e = events[i]; if (e && e.k === "T") return e.chain === "bsc" ? "bsc" : "sol"; }
  return null;
}
