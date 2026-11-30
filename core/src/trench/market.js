/**
 * market.js — the shared token universe one tape drives. Several traders
 * (the live trader, live sims, replay variants) read the same Market; each
 * keeps its own portfolio.
 *
 * Clock: the tape's receive time `at`. Ticks fire every second of that clock
 * (time-based exits, equity samples, wallet evaluation, drops). Orders fill
 * when the clock passes their fill time, against the curve as it stood then.
 */
import { TokenState } from "./token.js";
import { keywordSegments, baseHype } from "./meta.js";

export class Market {
  constructor({ tracker = null, hooks = {}, maxTokens = 5000, dropIdleSec = 1200, dropDeadSec = 300, segmentStat = null } = {}) {
    this.tokens = new Map();
    this.traders = [];
    this.tracker = tracker;
    this.hooks = hooks;
    this.maxTokens = maxTokens;
    this.dropIdleSec = dropIdleSec;
    this.dropDeadSec = dropDeadSec;
    this.segmentStat = segmentStat; // (segment) → winRate | undefined
    this.ammPrices = false; // true while something feeds PumpSwap prices ("A" events) for migrated coins
    this.keepMigratedUsd = 0; // keep migrated coins in the universe while their pool is worth this much (0 = drop 2 min after)
    this.solUsd = 150;
    this.bnbUsd = 850; // BNB/USD for BSC coins ("S" events with chain "bsc")
    this.feedLagMs = 0;
    this.lagChain = ""; // "" = every event counts; else only that chain's trades move feedLagMs
    this.clock = 0;
    this.nextTick = 0;
    this.lastSweep = 0;
    this.lastHype = 0;
    this.counts = { T: 0, C: 0, P: 0, U: 0, X: 0, M: 0, S: 0, dropped: 0 };
    if (tracker) tracker.market = this;
  }

  addTrader(t) { this.traders.push(t); return t; }
  removeTrader(t) { this.traders = this.traders.filter((x) => x !== t); }

  token(mint, at, ev) {
    let t = this.tokens.get(mint);
    if (!t) {
      t = new TokenState(mint, at);
      if (ev?.chain === "bsc") { t.chain = "bsc"; t.pool = ev.venue || "four"; }
      this.tokens.set(mint, t);
    }
    return t;
  }

  /** USD per unit of a coin's native currency (SOL or BNB). */
  usdOf(t) { return (t?.chain || "sol") === "bsc" ? this.bnbUsd : this.solUsd; }

  /** Move the clock to `at`: fire whole-second ticks and due fills first. */
  advance(at) {
    if (!this.nextTick) this.nextTick = Math.ceil(at / 1000) * 1000;
    while (this.nextTick <= at) {
      const t = this.nextTick;
      for (const tr of this.traders) tr.advance(t, this);
      this.tick(t);
      this.nextTick += 1000;
    }
    for (const tr of this.traders) tr.advance(at, this);
    if (at > this.clock) this.clock = at;
  }

  tick(at) {
    this.clock = Math.max(this.clock, at);
    for (const tr of this.traders) tr.tick(at, this);
    this.tracker?.tick(at, this);
    if (at - this.lastHype >= 5000) { this.lastHype = at; this.refreshHype(at); }
    if (at - this.lastSweep >= 10_000) { this.lastSweep = at; this.sweep(at); }
    this.hooks.tick?.(at, this);
  }

  /** Deterministic hype for active tokens (the LLM may override a token's hype). */
  refreshHype(at) {
    for (const t of this.tokens.values()) {
      if (at - t.lastTradeAt > 60_000 || t.narrativeSource === "llm") continue;
      const sig = t.signals(at);
      const wr = this.segmentStat ? this.segmentStat(t.segments[0]) : undefined;
      t.hype = baseHype({ socials: t.socials, segments: t.segments, buyersM5: sig.buyersM5, feesTotal: sig.feesTotal, segmentWinRate: wr });
    }
  }

  held(mint) { for (const tr of this.traders) if (tr.byMint.has(mint) || tr.pendingMints.has(mint)) return true; return false; }

  sweep(at) {
    const drop = [];
    for (const t of this.tokens.values()) {
      const idle = (at - (t.lastTradeAt || t.firstSeenAt)) / 1000;
      if (idle > this.dropIdleSec) drop.push([t, "idle"]);
      else if (idle > this.dropDeadSec && t.bondingPct < 5 && t.volSol < 1) drop.push([t, "dead"]);
      else if (t.migrated && at - (t.migration?.at || 0) > 120_000) {
        const alive = this.keepMigratedUsd > 0 && t.ammPriceAt && at - t.ammPriceAt < 300_000 && t.mcapSol * this.solUsd >= this.keepMigratedUsd;
        if (!alive) drop.push([t, "migrated"]);
      }
    }
    if (this.tokens.size - drop.length > this.maxTokens) {
      const rest = [...this.tokens.values()].filter((t) => !drop.some(([d]) => d === t)).sort((a, b) => a.lastTradeAt - b.lastTradeAt);
      for (let i = 0; i < this.tokens.size - drop.length - this.maxTokens; i++) drop.push([rest[i], "capacity"]);
    }
    for (const [t, reason] of drop) {
      if (this.held(t.mint)) continue;
      this.tokens.delete(t.mint);
      this.counts.dropped++;
      this.tracker?.onDrop(t, at);
      this.hooks.drop?.(t, reason);
    }
  }

  /** Feed one tape event. */
  handle(ev) {
    const at = ev.at;
    if (!at) return;
    this.advance(at);
    switch (ev.k) {
      case "T": {
        this.counts.T++;
        // the lag the trader checks is the trading chain's (a second, watched chain has its own pace)
        if (ev.ts && (!this.lagChain || (ev.chain || "sol") === this.lagChain)) { const lag = at - ev.ts * 1000 - 500; this.feedLagMs = this.feedLagMs ? this.feedLagMs * 0.98 + lag * 0.02 : lag; }
        const t = this.token(ev.mint, at, ev);
        const w = t.applyTrade(ev);
        this.tracker?.onTrade(t, ev, w, at, this);
        for (const tr of this.traders) tr.onTrade(t, ev, this);
        this.hooks.trade?.(t, ev, this);
        break;
      }
      case "C": {
        this.counts.C++;
        const t = this.token(ev.mint, at, ev);
        t.applyCreate(ev);
        t.segments = keywordSegments(t.name, t.symbol, t.description);
        this.hooks.create?.(t, ev, this);
        break;
      }
      case "P": {
        this.counts.P++;
        const t = this.token(ev.mint, at, ev);
        t.applyPumpPortal(ev);
        if (t.segments[0] === "other") t.segments = keywordSegments(t.name, t.symbol, t.description);
        this.hooks.create?.(t, ev, this);
        break;
      }
      case "U": {
        this.counts.U++;
        const t = this.tokens.get(ev.mint);
        if (!t) break;
        t.applyMeta(ev);
        if (t.narrativeSource !== "llm") t.segments = keywordSegments(t.name, t.symbol, t.description);
        this.hooks.meta?.(t, ev, this);
        break;
      }
      case "X": {
        this.counts.X++;
        const t = this.tokens.get(ev.mint);
        if (!t) break;
        t.applyComplete(ev);
        for (const tr of this.traders) tr.onComplete(t, at, this);
        this.hooks.complete?.(t, ev, this);
        break;
      }
      case "M": {
        this.counts.M++;
        const t = this.tokens.get(ev.mint);
        if (!t) break;
        t.applyMigrate(ev);
        for (const tr of this.traders) tr.onMigrate(t, ev, at, this);
        this.hooks.migrate?.(t, ev, this);
        break;
      }
      case "A": {
        // a PumpSwap price for a migrated coin (polled; the curve tape no longer sees its trades)
        this.counts.A = (this.counts.A || 0) + 1;
        let t = this.tokens.get(ev.mint);
        if (!t && ev.meta && this.keepMigratedUsd > 0) {
          t = this.token(ev.mint, at);
          t.symbol = ev.meta.symbol || ""; t.name = ev.meta.name || "";
          if (ev.meta.createdAt) t.createdAt = ev.meta.createdAt;
          t.complete = true; t.migrated = true; t.pool = "pump-amm"; t.rt = 0;
          t.migration = { at: ev.meta.migratedAt || at, pool: "", sol: 0, tok: 0 };
          t.openPrice = ev.priceSol; t.peakPrice = ev.priceSol;
        }
        if (!t || !t.migrated) break;
        t.applyAmmPrice(ev);
        for (const tr of this.traders) tr.onAmmPrice?.(t, at, this);
        this.hooks.amm?.(t, ev, this);
        break;
      }
      case "S":
        this.counts.S++;
        if (ev.usd > 0) { if (ev.chain === "bsc") this.bnbUsd = ev.usd; else this.solUsd = ev.usd; }
        break;
      default:
        break;
    }
  }
}
