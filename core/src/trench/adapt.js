/**
 * adapt.js — the agent tunes itself while it trades ("Auto" strategy).
 *
 * Beside the main trader, a handful of paper shadows trade the same live coins:
 * the other strategy presets and small variations of the current settings.
 * Every evaluation round each one is scored on its recent closed trades
 * (return on the SOL it put in). When a shadow has clearly done better over
 * enough trades, the main trader takes its settings; when nothing makes money,
 * the main trader sits out new entries until something does. Every switch is
 * explained in words, kept in a history, and stays inside fixed bounds:
 *
 *   - only the keys in TUNABLE move, each within its range;
 *   - sizing (start, size %, max open, minimum order, goal) is never touched;
 *   - in live mode nothing changes unless the owner turned adaptLive on.
 *
 * Shadows are plain Traders in paper mode with no hooks: they write nothing,
 * say nothing and cost only the scorer's microseconds per trade.
 */
import { Trader } from "./trader.js";
import { resolveParams, STRATEGIES } from "./strategies.js";
import { rng } from "./fill.js";

/** key → [min, max, step] for numbers, or { choices: [...] }. */
export const TUNABLE = {
  entryFresh: [40, 75, 1],
  entryMomentum: [40, 75, 1],
  entryBonding: [40, 75, 1],
  minBuyersM5: [3, 80, 1],
  minFeeGrowth: [0.5, 2, 0.05],
  freshMinFeesSol: [0.05, 5, 0.05],
  freshMaxAgeSec: [60, 900, 30],
  maxChaseM1Pct: [0, 300, 10],
  maxParabolicPct: [60, 1500, 20],
  minFirstHoldPct: [0, 80, 5],
  maxBundlePct: [0, 40, 1],
  maxSniperPct: [0, 40, 1],
  maxTop10Pct: [0, 60, 1],
  confirmPullbackPct: [0, 25, 1],
  confirmMaxDipPct: [15, 50, 1],
  confirmRangePct: [0, 12, 0.5],
  confirmBuyRatio: [0.45, 0.8, 0.01],
  confirmWindowSec: [30, 300, 10],
  stopPct: [6, 20, 1],
  breakExitPct: [0, 10, 0.5],
  probeFrac: [0.25, 1, 0.05],
  addAtPct: [3, 25, 1],
  takeProfitPct: [0, 150, 5],
  feeStallSec: [20, 120, 5],
  holdMinFeeGrowth: [0.2, 1, 0.05],
  deadSec: [30, 180, 10],
  spikeMult: [1.5, 4, 0.1],
  clipPct: [10, 60, 5],
  floorPct: [0, 30, 1],
  entryMode: { choices: ["confirm", "chase"] },
  // any set of real lanes is accepted (presets carry their own); mutation picks from these
  lanes: { lanes: true, choices: ["fresh", "fresh,momentum", "momentum", "fresh,momentum,bonding", "bonding", "momentum,bonding", "fresh,momentum,bonding,copy"] },
  lockLadder: { choices: ["", "100:15,50:10,25:5", "100:15,50:10", "60:12,30:5", "150:40,80:20", "40:10,20:3"] },
};

/** Keys that are the owner's and never adapt. */
export const OWNER_KEYS = ["startSol", "sizePct", "maxOpen", "minOrderSol", "goalUsd", "liveMaxSol"];

const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
const snap = (x, step) => Math.round(x / step) * step;
const round = (x) => Math.round(x * 1e6) / 1e6;

/** Only the tunable keys of a params object. */
export function tunables(p) {
  const out = {};
  for (const k of Object.keys(TUNABLE)) if (p[k] !== undefined) out[k] = p[k];
  return out;
}

/** Clamp every tunable into its bounds (numbers) or its choices. */
export function bounded(t) {
  const out = {};
  for (const [k, v] of Object.entries(t)) {
    const b = TUNABLE[k];
    if (!b) continue;
    if (Array.isArray(b)) { const n = Number(v); if (Number.isFinite(n)) out[k] = round(snap(clamp(n, b[0], b[1]), b[2])); }
    else if (b.lanes) { const l = String(v).split(",").map((x) => x.trim()).filter((x) => LANES.includes(x)); if (l.length) out[k] = [...new Set(l)].join(","); }
    else if (b.choices.includes(v)) out[k] = v;
  }
  return out;
}
const LANES = ["fresh", "momentum", "bonding", "copy"];

/** Change `n` random tunables a little (numbers) or pick another choice. */
export function mutate(t, rand, n = 3) {
  const keys = Object.keys(TUNABLE);
  const out = { ...t };
  for (let i = 0; i < n; i++) {
    const k = keys[Math.floor(rand() * keys.length)];
    const b = TUNABLE[k];
    if (Array.isArray(b)) {
      const [lo, hi, step] = b;
      const cur = Number.isFinite(Number(out[k])) ? Number(out[k]) : (lo + hi) / 2;
      // a normal-ish step of ~15% of the range
      const g = (rand() + rand() + rand() - 1.5) * 0.35 * (hi - lo);
      out[k] = round(snap(clamp(cur + g, lo, hi), step));
    } else out[k] = b.choices[Math.floor(rand() * b.choices.length)];
  }
  return out;
}

/** Score of a trader's recent closed trades: return on the SOL put in, and counts. */
export function scoreTrades(closed, sinceAt = 0, last = 40) {
  const list = closed.filter((p) => p.closedAt >= sinceAt).slice(-last);
  let pnl = 0, cost = 0, wins = 0;
  for (const p of list) { pnl += p.pnlSol; cost += p.x?.cost || p.sizeSol || 0; if (p.pnlSol > 0) wins++; }
  return { trades: list.length, pnlSol: round(pnl), retPct: cost > 0 ? round((pnl / cost) * 100) : 0, winRate: list.length ? round(wins / list.length) : 0 };
}

export const ADAPT_DEFAULTS = {
  enabled: true, // only does anything while the Auto strategy runs
  shadows: 6, // variations beside the presets
  presets: "confirm_scalper,bonding_momentum,pullback_reclaim,quality_only,migration_rider,trend_radar,balanced",
  evalEveryMin: 20,
  minTrades: 12,
  windowTrades: 40,
  marginPct: 1.5, // a challenger must beat the champion's return on capital by this many points
  sitOutBelowPct: -4, // champion losing more than this per SOL put in, and no shadow above 0: stop new entries
  adaptLive: false,
};

export class Adapter {
  /**
   * @param {object} o
   *   market, main (Trader), cfg() → ADAPT_DEFAULTS-shaped, userStrategies() → {}, seed,
   *   hooks: { think(kind, text, intensity), switched(record), sitOut(on, why), save(state) }, state (restored)
   */
  constructor({ market, main, cfg, userStrategies = () => ({}), seed = 1, hooks = {}, state = null, baseId = "auto" }) {
    this.baseId = baseId; // the strategy whose untunable settings everything runs on (the owner's strategy before Auto)
    this.market = market;
    this.main = main;
    this.cfg = cfg;
    this.userStrategies = userStrategies;
    this.rand = rng((seed >>> 0) ^ 0x5eed);
    this.hooks = hooks;
    this.shadows = []; // { trader, kind: "preset" | "variant" | "champion", name, tun, since }
    this.history = state?.history || [];
    this.champion = state?.champion || null; // { name, tun, at }
    this.lastEvalAt = 0;
    this.startedAt = 0;
    this.round = state?.round || 0;
  }

  /** Params of strategy `baseId` with these tunables over it; the owner's sizing always comes from the main trader. */
  paramsFor(baseId, tun) {
    const owner = Object.fromEntries(OWNER_KEYS.map((k) => [k, this.main.p[k]]).filter(([, v]) => v !== undefined));
    return resolveParams(baseId, this.userStrategies(), { ...bounded(tun), ...owner }) || resolveParams("auto", {}, { ...bounded(tun), ...owner });
  }

  makeShadow(name, kind, baseId, tun, at) {
    const p = this.paramsFor(baseId, tun);
    let n = 0;
    const eq = Math.max(1, this.main.equitySol());
    const tr = new Trader({ id: "shadow:" + name, strategyId: "shadow:" + name, params: p, mode: "paper", seed: Math.floor(this.rand() * 1e9), startSol: eq, solUsd: this.main.solUsd, hooks: {}, newId: (k) => `sh-${name}-${k}${++n}`, keepClosed: 200, skipLogMs: 1e12, chain: this.main.chain, bnbPerSol: this.main.bnbPerSol });
    tr.decide = function (action, token, lane, score) { return { id: "", action, lane, score }; }; // shadows file no decisions
    this.market.addTrader(tr);
    const s = { trader: tr, kind, name, baseId, tun: bounded(tun), since: at };
    this.shadows.push(s);
    return s;
  }

  dropShadow(s) { s.trader.closeAll(this.market.clock || Date.now(), this.market, "shadow_end"); this.market.removeTrader(s.trader); this.shadows = this.shadows.filter((x) => x !== s); }

  start(at) {
    if (this.startedAt) return;
    this.startedAt = at;
    if (this.champion?.tun) { this.champion.baseId ||= this.baseId; this.main.p = this.paramsFor(this.champion.baseId, this.champion.tun); }
    else this.champion = { name: this.baseId, baseId: this.baseId, tun: tunables(this.main.p), at };
    this.makeShadow("champion", "champion", this.champion.baseId, this.champion.tun, at);
    const user = this.userStrategies();
    const presets = [...new Set([...String(this.cfg().presets || "").split(",").map((x) => x.trim()), ...Object.keys(user)])].filter((id) => (STRATEGIES[id] || user[id]) && id !== "auto" && id !== this.champion.name);
    for (const id of presets) this.makeShadow(id, "preset", id, tunables(resolveParams(id, user)), at);
    for (let i = 0; i < this.cfg().shadows; i++) this.newVariant(at);
  }

  stop() {
    for (const s of [...this.shadows]) this.dropShadow(s);
    this.startedAt = 0;
  }

  tick(at) {
    if (!this.startedAt) return;
    if (at - this.lastEvalAt < this.cfg().evalEveryMin * 60_000) return;
    this.lastEvalAt = at;
    this.evaluate(at);
  }

  status() {
    return {
      running: !!this.startedAt, champion: this.champion?.name, sittingOut: !!this.main.sitOut, round: this.round,
      shadows: this.shadows.map((s) => ({ name: s.name, kind: s.kind, ...scoreTrades(s.trader.closed, s.since, this.cfg().windowTrades), open: s.trader.open.size })),
      history: this.history.slice(-20),
    };
  }

  evaluate(at) {
    const c = this.cfg();
    if (this.main.mode === "live" && !c.adaptLive) return;
    const champ = this.shadows.find((s) => s.kind === "champion");
    const cs = champ ? scoreTrades(champ.trader.closed, champ.since, c.windowTrades) : { trades: 0, retPct: 0 };
    const scored = this.shadows.filter((s) => s.kind !== "champion").map((s) => ({ s, sc: scoreTrades(s.trader.closed, s.since, c.windowTrades) }));
    const ready = scored.filter((x) => x.sc.trades >= c.minTrades).sort((a, b) => b.sc.retPct - a.sc.retPct);
    const best = ready[0];
    const champReady = cs.trades >= c.minTrades;
    // 1. switch when a challenger clearly did better and made money
    if (best && best.sc.retPct > 0 && (!champReady || best.sc.retPct > cs.retPct + c.marginPct)) {
      const from = this.champion?.name || this.main.strategyId;
      const why = `${best.s.name} made ${best.sc.retPct.toFixed(1)}% on ${best.sc.trades} trades vs ${champReady ? cs.retPct.toFixed(1) + "% on " + cs.trades : "too few trades for"} ${from}`;
      this.promote(best.s, at, why, { challenger: best.sc, champion: cs });
    }
    // 2. sit out when the champion is losing and nothing is making money; come back when something is
    const anyUp = ready.some((x) => x.sc.retPct > 0) || (champReady && cs.retPct > 0);
    if (!this.main.sitOut && champReady && cs.retPct < c.sitOutBelowPct && !anyUp) {
      this.main.sitOut = true;
      const why = `every setting I am testing is losing (best ${ready[0] ? ready[0].sc.retPct.toFixed(1) : cs.retPct.toFixed(1)}% per SOL put in); sitting out new entries until one of them makes money`;
      this.record(at, "sit_out", why, { champion: cs });
      this.hooks.sitOut?.(true, why);
    } else if (this.main.sitOut && anyUp) {
      this.main.sitOut = false;
      const why = "a tested setting is making money again; back to taking entries";
      this.record(at, "resume", why, {});
      this.hooks.sitOut?.(false, why);
    }
    // 3. replace the weakest variants with new variations of the champion
    const variants = scored.filter((x) => x.s.kind === "variant" && x.sc.trades >= c.minTrades).sort((a, b) => a.sc.retPct - b.sc.retPct);
    for (const x of variants.slice(0, Math.max(1, Math.floor(variants.length / 2)))) {
      if (x.sc.retPct > cs.retPct) continue;
      this.dropShadow(x.s);
      this.newVariant(at);
    }
    this.hooks.save?.(this.state());
  }

  promote(s, at, why, stats) {
    const from = this.champion?.name;
    const before = tunables(this.main.p);
    this.champion = { name: s.name, baseId: s.baseId, tun: s.tun, at };
    this.main.p = this.paramsFor(s.baseId, s.tun);
    const old = this.shadows.find((x) => x.kind === "champion");
    if (old) this.dropShadow(old);
    this.makeShadow("champion", "champion", s.baseId, s.tun, at);
    if (s.kind === "variant") { this.dropShadow(s); this.newVariant(at); }
    this.main.sitOut = false;
    this.record(at, "switch", why, { from, to: this.champion.name, ...stats, changed: diff(before, s.tun) });
    this.hooks.switched?.({ at, from, to: this.champion.name, why });
  }

  /** A small random variation of the champion. */
  newVariant(at) {
    return this.makeShadow(`v${++this.round}`, "variant", this.champion.baseId || this.baseId, mutate(this.champion.tun, this.rand, 2 + Math.floor(this.rand() * 3)), at);
  }

  record(at, kind, why, extra) {
    this.history.push({ at, kind, why, ...extra });
    if (this.history.length > 200) this.history.splice(0, this.history.length - 200);
    this.hooks.think?.(kind === "switch" ? "decide" : "observe", kind === "switch" ? `Switching my settings: ${why}` : why, 0.8);
  }

  state() { return { champion: this.champion, history: this.history, round: this.round }; }
}

/** Tunables that differ between two sets (for the history). */
function diff(a, b) {
  const out = {};
  for (const k of Object.keys(TUNABLE)) if (b[k] !== undefined && a[k] !== b[k]) out[k] = b[k];
  return out;
}
