/**
 * skips.js — what happened to the coins a strategy turned down.
 *
 * Replays a tape with one trader and follows every coin from the moment of
 * its first skip (and, as a yardstick, every coin it bought): how far the
 * price went up, whether it fell 10% before it rose 25%, where it stood at the
 * end of the horizon, whether it bonded, whether it rugged.
 *
 * Prices are measured from the first trade at least `delayMs` after the
 * decision, the price a buy sent at that moment could have got. Nothing here
 * models a fill; compare.js does that for whole strategies.
 *
 *   skipOutcomes(events, { strategy, params, userStrategies, seed, delayMs, horizonMin, minWatchMin })
 *     → { meta, groups: { [key]: Summary }, coins: Outcome[] }
 *
 * Groups: `skipped` (each coin from its first skip), one per guard from the
 * first time that guard blocked the coin (`fee_bonding`, `fee_fresh`,
 * `parabolic`, …), `only_<guard>` when it was the only guard that failed at
 * that moment, and `entered`. Every skip is looked at, not only the
 * once-a-minute rows the daemon files.
 */
import { createSimMarket, replay, tapeChain } from "./sim.js";
import { RUG_DROP_PCT } from "./trader.js";

/** Short key for one failed-guard string of scorer.guards(). */
export function guardKey(reason, lane) {
  const r = String(reason);
  if (r.startsWith("fees ")) return "fee_" + lane;
  if (r.startsWith("fee growth")) return "fee_growth";
  if (r.startsWith("no fees yet")) return "no_fees";
  if (r.startsWith("price running on stalled fees")) return "fees_stalled";
  if (r.startsWith("parabolic")) return "parabolic";
  if (r.startsWith("bonding ")) return "near_migration";
  if (r.startsWith("mcap ") && r.includes("<")) return "mcap_low";
  if (r.startsWith("mcap ")) return "mcap_high";
  if (r.startsWith("buyers ")) return "buyers";
  if (r.startsWith("impact ")) return "impact";
  if (r.startsWith("feed is")) return "feed_lag";
  if (r.startsWith("full ") || r.startsWith("no cash")) return "book_full";
  if (r.startsWith("memory")) return "memory";
  if (r.startsWith("no recent trades")) return "idle";
  if (r.startsWith("curve complete")) return "complete";
  return "other";
}

const median = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : 0);
const r1 = (x) => Math.round(x * 10) / 10;

export function summarize(list) {
  const n = list.length;
  return {
    coins: n,
    up25BeforeDown10Pct: pct(list.filter((o) => o.first === "up").length, n),
    down10FirstPct: pct(list.filter((o) => o.first === "down").length, n),
    reached50Pct: pct(list.filter((o) => o.peakPct >= 50).length, n),
    reached100Pct: pct(list.filter((o) => o.peakPct >= 100).length, n),
    ruggedPct: pct(list.filter((o) => o.rugged).length, n),
    bondedPct: pct(list.filter((o) => o.bonded).length, n),
    endedDownPct: pct(list.filter((o) => o.endPct < 0).length, n),
    medianPeakPct: r1(median(list.map((o) => o.peakPct))),
    medianEndPct: r1(median(list.map((o) => o.endPct))),
    meanEndPct: r1(n ? list.reduce((s, o) => s + o.endPct, 0) / n : 0),
  };
}

export async function skipOutcomes(events, { strategy = "balanced", params = {}, userStrategies = {}, seed = 1, delayMs = 1000, horizonMin = 10, minWatchMin = 3, yieldEvery = false, signal, onProgress } = {}) {
  const total = events.length;
  if (!total) return { meta: { events: 0 }, groups: {}, coins: [] };
  const tapeEnd = events[total - 1].at;
  const horizonMs = horizonMin * 60_000;
  const watches = new Map(); // mint -> Outcome[]
  const seen = new Set(); // `${mint}:${kind}` — first skip and first entry per coin only
  const all = [];
  // one outcome per coin for its first skip ("skipped"), one per coin and guard
  // for the first time that guard blocked it, one per coin for its first entry
  const watch = (d, kind, key, keys) => {
    const tag = d.mint + ":" + kind + ":" + key;
    if (seen.has(tag)) return;
    seen.add(tag);
    const o = { mint: d.mint, symbol: d.symbol || "", kind, key, lane: d.lane, score: d.score, at: d.at, reasons: d.reasons, sole: keys.length === 1, sig: d.signals, p0: 0, peakPct: 0, lowPct: 0, endPct: 0, first: "neither", rugged: false, bonded: false, peakSec: 0, watchedSec: 0, done: false };
    all.push(o);
    let l = watches.get(d.mint);
    if (!l) watches.set(d.mint, (l = []));
    l.push(o);
  };
  const { market } = createSimMarket({
    strategies: [strategy], seed, params, userStrategies, chain: tapeChain(events), traderOpts: { skipLogMs: 0 },
    traderHooks: () => ({
      decision(d) {
        if (d.action === "skip") {
          const keys = [...new Set(d.reasons.map((r) => guardKey(r, d.lane)))];
          watch(d, "skip", "skipped", keys);
          for (const k of keys) watch(d, "guard", k, keys);
        } else if (d.action === "enter") watch(d, "enter", "entered", ["entered"]);
      },
    }),
  });
  const mark = (o, price, at) => {
    if (o.done) return;
    if (at < o.at + delayMs) return;
    if (!o.p0) { o.p0 = price; o.t0 = at; return; }
    if (at - o.t0 > horizonMs) { o.done = true; return; }
    const ch = (price / o.p0 - 1) * 100;
    o.endPct = ch; o.watchedSec = (at - o.t0) / 1000;
    if (ch > o.peakPct) { o.peakPct = ch; o.peakSec = o.watchedSec; }
    if (ch < o.lowPct) o.lowPct = ch;
    if (o.first === "neither") { if (ch <= -10) o.first = "down"; else if (ch >= 25) o.first = "up"; }
    if (ch <= -RUG_DROP_PCT) o.rugged = true;
  };
  market.hooks = {
    trade(t, ev) { const l = watches.get(ev.mint); if (l) for (const o of l) mark(o, t.price, ev.at); },
    migrate(t, ev) {
      const l = watches.get(ev.mint);
      if (!l) return;
      const price = t.migration && t.migration.tok > 0 ? t.migration.sol / t.migration.tok : t.price;
      for (const o of l) { if (o.done) continue; mark(o, price, ev.at); if (o.p0) { o.bonded = true; o.done = true; } }
    },
  };
  let i = 0;
  for (; i < total; i++) {
    if (signal?.aborted) break;
    market.handle(events[i]);
    if (i % 2000 === 0) { onProgress?.(i / total); if (yieldEvery) await new Promise((r) => setImmediate(r)); }
  }
  // keep coins we could price and follow for long enough to say something
  const coins = all.filter((o) => o.p0 && (o.done || tapeEnd - o.t0 >= minWatchMin * 60_000));
  const out = groupOutcomes(coins);
  const pub = coins.map(({ done, t0, sig, p0, ...o }) => ({ ...o, bondingPct: sig?.bondingPct, feesTotal: sig?.feesTotal, chgM1: sig?.chgM1, ageSec: sig?.ageSec, peakPct: r1(o.peakPct), lowPct: r1(o.lowPct), endPct: r1(o.endPct), peakSec: Math.round(o.peakSec), watchedSec: Math.round(o.watchedSec) }));
  return {
    meta: { events: i, tapeMinutes: (tapeEnd - events[0].at) / 60000, strategy, delayMs, horizonMin, minWatchMin, rugDropPct: RUG_DROP_PCT, decisions: all.length, tooLate: all.length - coins.length },
    groups: out,
    coins: pub,
  };
}

function groupOutcomes(coins) {
  const groups = {};
  const add = (k, o) => (groups[k] ||= []).push(o);
  for (const o of coins) { add(o.key, o); if (o.kind === "guard" && o.sole) add("only_" + o.key, o); }
  const out = {};
  for (const [k, l] of Object.entries(groups)) out[k] = summarize(l);
  return out;
}

/** Merge the coin lists of several tapes into one set of group summaries. */
export function mergeSkipOutcomes(results) { return groupOutcomes(results.flatMap((r) => r.coins)); }

/** The bonding-gate question: the settings as they are, each change alone, then both. */
export const GATE_VARIANTS = [
  { name: "current", params: {} },
  { name: "fee bar 1 SOL", params: { feeTier2Sol: 1 } },
  { name: "steep 300 on fast fees", params: { parabolicFastPct: 300 } },
  { name: "both", params: { feeTier2Sol: 1, parabolicFastPct: 300 } },
];

/**
 * Race variants of one strategy over one tape. Each variant gets its own
 * market, so one variant's buys cannot change what another sees.
 *   variants: [{ name, params }]   seeds: number[]
 *   → [{ name, params, runs: SimResult[], mean: {...} }]
 */
export async function compareVariants(events, { strategy = "balanced", variants, seeds = [1], startSol, userStrategies = {}, yieldEvery = false, signal, onProgress }) {
  const out = [];
  let done = 0;
  for (const v of variants) {
    const runs = [];
    for (const seed of seeds) {
      const r = await replay(events, { strategies: [strategy], seed, startSol, params: v.params || {}, userStrategies, yieldEvery, signal });
      const res = r.results[strategy];
      runs.push({ seed, ...res, equity: undefined });
      onProgress?.(++done / (variants.length * seeds.length));
    }
    out.push({ name: v.name, params: v.params || {}, runs, mean: meanOf(runs) });
  }
  return out;
}

export function meanOf(runs) {
  const n = runs.length || 1;
  const avg = (k) => runs.reduce((s, r) => s + (r[k] || 0), 0) / n;
  const r4 = (x) => Math.round(x * 1e4) / 1e4;
  const trades = runs.reduce((s, r) => s + r.trades, 0), wins = runs.reduce((s, r) => s + r.wins, 0);
  return {
    runs: runs.length,
    pnlSol: r4(avg("pnlSol")), pnlSolMin: r4(Math.min(...runs.map((r) => r.pnlSol))), pnlSolMax: r4(Math.max(...runs.map((r) => r.pnlSol))),
    trades: r1(avg("trades")), winRate: trades ? Math.round((wins / trades) * 1000) / 1000 : 0,
    worstPct: r1(Math.min(...runs.map((r) => r.worstPct))), bestPct: r1(Math.max(...runs.map((r) => r.bestPct))),
    maxDrawdownPct: r1(avg("maxDrawdownPct")), maxDrawdownWorstPct: r1(Math.max(...runs.map((r) => r.maxDrawdownPct))),
    rugs: r1(avg("rugs")), feesSol: r4(avg("feesSol")),
  };
}
