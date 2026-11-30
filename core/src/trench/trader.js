/**
 * trader.js — one strategy's paper portfolio over the shared market.
 *
 * Clock-driven and deterministic: every time comes from the tape (`at`) or the
 * market's tick, randomness from a seeded PRNG. The daemon's main trader and
 * every sim trader are the same class; hooks decide what reaches the outside
 * (events, thoughts, memory, SQLite).
 *
 * Exits, in the owner's words:
 *   hard stop at −10% always;
 *   "if volume spikes in the last 3–5 mins and we [are] in the up side we clip 25%",
 *   then the rest is a runner for 20 minutes unless PnL falls back to +10% or goes under −10%;
 *   fees must keep growing while holding (fee-stall exit), dev dump exit,
 *   rotate out of flat positions into better launches, dead-coin timeout.
 * Positions in a coin that migrates are sold at the PumpSwap pool's opening price.
 */
import { performance } from "node:perf_hooks";
import { evaluate, guards, entryThreshold, laneOf, feesStalling, decisionSignals } from "./scorer.js";
import { chainParams } from "../chain/index.js";
import { quoteBuy, quoteSell, executeOrder, networkFeeSol, rng, hashStr } from "./fill.js";

const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
const r2 = (x) => Math.round(x * 100) / 100;
const r6 = (x) => Math.round(x * 1e6) / 1e6;
const DUST = 1e-9;
export const AMM_FEE_BPS = 125; // PumpSwap fee assumption at migration (LP + protocol + creator)
// A "rug bought": a coin that traded this far below our entry price within this long of the buy.
export const RUG_DROP_PCT = 70;
export const RUG_WINDOW_MS = 600_000;

export class Trader {
  /**
   * @param {object} o
   *   id, strategyId, params (resolved), mode, seed, startSol, solUsd() → number,
   *   hooks: { decision, open, update, close, fill, think, act, recall(token, lane, ev, at) → {adj, reasons, ids}, file(pos), portfolio, bought(mint, at) },
   *   newId(kind) → string
   */
  constructor({ id, strategyId, params, mode = "paper", seed = 1, startSol, solUsd = () => 150, hooks = {}, newId, keepClosed = 500, skipLogMs = 60_000, chain = null, bnbPerSol }) {
    this.id = id || strategyId;
    this.strategyId = strategyId;
    // chain: null = trades whatever the tape carries (sims, old tests); "sol" | "bsc" = only that chain's coins
    this.chain = chain;
    this.bnbPerSol = bnbPerSol;
    this.p = params;
    this.mode = mode;
    this.rand = rng((seed >>> 0) ^ hashStr(strategyId));
    this.hooks = hooks;
    this.solUsd = solUsd;
    let n = 0;
    this.newId = newId || ((k) => `${this.id}-${k}-${++n}`);
    this.keepClosed = keepClosed;
    this.skipLogMs = skipLogMs; // a skip is filed at most this often per coin
    this.resetPortfolio(startSol ?? this.p.startSol, 0);
  }

  /** Params are kept in the trading chain's units (chain/index.js chainParams). */
  get p() { return this._p; }
  set p(v) { this._p = this.chain ? chainParams(v, this.chain, this.bnbPerSol) : v; }
  get unit() { return this.chain === "bsc" ? "BNB" : "SOL"; }
  /** Does this trader trade `token`'s chain? */
  trades(token) { return !this.chain || (token?.chain || "sol") === this.chain; }

  resetPortfolio(startSol, at) {
    this.pf = {
      startSol, cashSol: startSol, realizedSol: 0, feesSol: 0, trades: 0, wins: 0, losses: 0,
      bestPct: undefined, worstPct: undefined, cycle: this.pf?.cycle || 0, bankedUsd: this.pf?.bankedUsd || 0,
      peakEquity: startSol, maxDrawdownPct: 0, updatedAt: at,
    };
    this.open = new Map(); // id -> position
    this.byMint = new Map(); // mint -> position
    this.pending = []; // orders
    this.pendingMints = new Set();
    this.closed = [];
    this.decisions = [];
    this.cooldown = new Map();
    this.skipLogAt = new Map();
    this.rugWatch = new Map(); // mint -> { pos, floor, until }
    this.armed = new Map(); // mint -> { at, lane, hi, score, reasons } (confirm entries waiting for their trigger)
    this.equity = [{ at, equitySol: startSol }];
    this.lastEquityAt = at;
    this.stats = { skipped: 0, failedFills: 0, entries: 0, rugs: 0, byLane: {}, byExit: {}, holdSecTotal: 0, winPcts: [], lossPcts: [] };
    this.goalHit = false;
    this.halted = false;
  }

  /* ───────────── portfolio ───────────── */
  /** Add paper cash. The basis (startSol) and the peak move with it, so PnL and drawdown stay about trading. */
  deposit(sol, at) {
    this.pf.cashSol += sol;
    this.pf.startSol += sol;
    this.pf.peakEquity += sol;
    this.pf.depositedSol = (this.pf.depositedSol || 0) + sol;
    this.pf.updatedAt = at;
    this.equity.push({ at, equitySol: r6(this.equitySol()) });
    this.lastEquityAt = at;
  }
  reservedSol() { let s = 0; for (const o of this.pending) if (o.side === "buy") s += o.sizeSol; return s; }
  equitySol() {
    let v = this.pf.cashSol + this.reservedSol();
    for (const pos of this.open.values()) v += pos.valueSol;
    return v;
  }
  portfolio(at) {
    const eq = this.equitySol();
    const usd = this.solUsd();
    const pf = this.pf;
    return {
      mode: this.mode, chain: this.chain || "sol", unit: this.unit, startSol: r6(pf.startSol), cashSol: r6(pf.cashSol), equitySol: r6(eq), equityUsd: r2(eq * usd), solUsd: usd,
      goalUsd: this.p.goalUsd, goalPct: r2(Math.min(100, ((eq * usd) / this.p.goalUsd) * 100)), cycle: pf.cycle,
      open: this.open.size, trades: pf.trades, wins: pf.wins, losses: pf.losses, winRate: pf.trades ? r2(pf.wins / pf.trades) : 0,
      realizedSol: r6(pf.realizedSol), feesSol: r6(pf.feesSol), bestPct: pf.bestPct ?? 0, worstPct: pf.worstPct ?? 0, updatedAt: at ?? pf.updatedAt,
    };
  }
  sampleEquity(at, force = false) {
    if (!force && at - this.lastEquityAt < 30_000) return;
    const eq = this.equitySol();
    this.equity.push({ at, equitySol: r6(eq) });
    if (this.equity.length > 4000) this.equity.splice(1, 2); // keep the first point, thin the rest
    this.lastEquityAt = at;
    if (eq > this.pf.peakEquity) this.pf.peakEquity = eq;
    const dd = this.pf.peakEquity > 0 ? (1 - eq / this.pf.peakEquity) * 100 : 0;
    if (dd > this.pf.maxDrawdownPct) this.pf.maxDrawdownPct = dd;
  }

  sizeFor() {
    const eq = this.equitySol();
    let size = (eq * this.p.sizePct) / 100;
    if (size > this.pf.cashSol) size = this.pf.cashSol;
    return size >= this.p.minOrderSol ? size : 0;
  }

  /* ───────────── decisions ───────────── */
  decide(action, token, lane, score, reasons, signals, ms, at) {
    const d = { id: this.newId("d"), at, mint: token.mint, symbol: token.symbol || "", action, lane, score: Math.round(score * 10) / 10, reasons, signals, ms: Math.round(ms * 1000) / 1000 };
    this.decisions.push(d);
    if (this.decisions.length > 1000) this.decisions.splice(0, 200);
    this.hooks.decision?.(d, this);
    return d;
  }

  logSkip(token, lane, score, failed, sig, ms, at) {
    this.stats.skipped++;
    const last = this.skipLogAt.get(token.mint) || 0;
    if (at - last < this.skipLogMs) return;
    this.skipLogAt.set(token.mint, at);
    if (this.skipLogAt.size > 5000) this.skipLogAt.clear();
    this.decide("skip", token, lane, score, failed.slice(0, 4), decisionSignals(sig), ms, at);
  }

  /* ───────────── market callbacks ───────────── */
  /** Process orders whose fill time has come (state as of just before `at`). */
  advance(at, market) {
    if (!this.pending.length) return;
    let i = 0;
    while (i < this.pending.length) {
      const o = this.pending[i];
      if (o.fillAt > at) { i++; continue; }
      this.pending.splice(i, 1);
      this.fillOrder(o, market.tokens.get(o.mint), at, market);
    }
  }

  onTrade(token, ev, market) {
    const at = ev.at;
    const rw = this.rugWatch.get(token.mint);
    if (rw) {
      if (at > rw.until) this.rugWatch.delete(token.mint);
      else if (token.price <= rw.floor) { rw.pos.rugged = true; this.stats.rugs++; this.rugWatch.delete(token.mint); }
    }
    const pos = this.byMint.get(token.mint);
    if (pos) { this.manage(pos, token, at, market); return; }
    if (!this.trades(token)) return;
    // sitOut: the adapter found nothing making money right now (adapt.js); exits above still run
    if (token.complete || this.halted || this.goalHit || this.sitOut) return;
    this.maybeEnter(token, at, market);
  }

  tick(at, market) {
    for (const pos of [...this.open.values()]) {
      const token = market.tokens.get(pos.mint);
      if (token) this.manage(pos, token, at, market);
      // restored after a restart and its coin has not traded for 10 minutes since: we cannot price or sell it
      else if (pos.x.ghost && at - (pos.x.ghostSince || pos.openedAt) > 600_000 && !pos.x.pendingSell) this.exit(pos, null, at, "lost_tape", market, true);
    }
    this.sampleEquity(at);
    this.checkGoal(at, market);
  }

  onComplete(token, at, market) {
    const pos = this.byMint.get(token.mint);
    if (!pos) return;
    pos.x.awaitMigrationUntil = at + 60_000;
    pos.state = "exiting";
    this.hooks.think?.("observe", `$${pos.symbol} finished its curve; selling at migration`, this, pos, 0.6);
  }

  onMigrate(token, ev, at, market) {
    const pos = this.byMint.get(token.mint);
    if (!pos || pos.x.pendingSell) return;
    const m = token.migration;
    const amm = { sol: m.sol, tok: m.tok, feeBps: AMM_FEE_BPS };
    // keep a share through migration only when something prices PumpSwap for us afterwards
    const keep = this.p.migrateKeepPct > 0 && market.ammPrices ? Math.min(100, this.p.migrateKeepPct) : 0;
    if (keep > 0 && keep < 100) {
      pos.state = "running"; pos.x.awaitMigrationUntil = 0; pos.x.postMig = at;
      this.hooks.think?.("decide", `$${pos.symbol} migrated: selling ${100 - keep}% at the pool's opening price, keeping ${keep}% for the milestones`, this, pos, 0.7);
      return this.placeSell(pos, token, pos.tokens * (1 - keep / 100), at, "migrated", market, { amm, expectPrice: m.sol / m.tok, force: true });
    }
    this.placeSell(pos, token, pos.tokens, at, "migrated", market, { amm, expectPrice: m.sol / m.tok, force: true });
  }

  /** A polled PumpSwap price for a migrated coin we still hold. */
  onAmmPrice(token, at, market) {
    const pos = this.byMint.get(token.mint);
    if (pos) this.manage(pos, token, at, market);
  }

  /** Pool reserves at the current price (constant product from the migration's opening reserves). */
  ammAt(token) {
    const m = token.migration;
    if (!m || !(token.price > 0)) return null;
    const k = m.sol * m.tok;
    return { sol: Math.sqrt(k * token.price), tok: Math.sqrt(k / token.price), feeBps: AMM_FEE_BPS };
  }

  /* ───────────── entries ───────────── */
  maybeEnter(token, at, market) {
    if (this.pendingMints.has(token.mint)) return;
    const cd = this.cooldown.get(token.mint);
    if (cd && cd > at) return;
    const p = this.p;
    const t0 = performance.now();
    const armed = this.armed.get(token.mint);
    if (armed) return this.checkArmed(armed, token, at, market, t0);
    const ev = evaluate(token, at, p);
    let lane = ev.lane;
    if (lane === "copy") {
      const tb = token.lastTrustedBuy;
      if (!tb || tb.confidence < p.copyMinConfidence || !p.laneSet.has("copy")) lane = laneOf({ ...ev.sig, trustedRecent: false }, p);
    }
    if (!p.laneSet.has(lane)) return;
    const thr = entryThreshold(lane, p);
    if (ev.score < thr - p.recallMaxAdj) return;
    const size = this.sizeFor();
    const q = size > 0 ? quoteBuy(token, size - networkFeeSol(p), token.feeBps) : null;
    // confirm mode arms a coin on its read and waits for the entry itself, so the spike guards wait too
    const confirm = p.entryMode === "confirm";
    const g = guards(ev.sig, lane, p, { impactPct: q?.impactPct, confirmed: confirm, at });
    if (!g.ok) { if (ev.score >= thr) this.logSkip(token, lane, ev.score, g.failed, ev.sig, performance.now() - t0, at); return; }
    // A late feed means the price we are reading is old: sit out until it catches up.
    if (p.maxEntryLagMs > 0 && market.feedLagMs > p.maxEntryLagMs) { if (ev.score >= thr) this.logSkip(token, lane, ev.score, [`feed is ${(market.feedLagMs / 1000).toFixed(1)} s behind`], ev.sig, performance.now() - t0, at); return; }
    // millisecond recall of what memory says about this segment / coin
    const rc = this.hooks.recall ? this.hooks.recall(token, lane, ev, at, this) : null;
    const adj = rc ? clamp(rc.adj || 0, -p.recallMaxAdj, p.recallMaxAdj) : 0;
    const score = clamp(ev.score + adj, 0, 100);
    if (score < thr) { if (adj < 0) this.logSkip(token, lane, score, [`memory says no (${adj.toFixed(0)})`, ...(rc?.reasons || [])], ev.sig, performance.now() - t0, at); return; }
    const reasons = [...ev.reasons];
    if (rc?.reasons?.length) reasons.splice(1, 0, ...rc.reasons.slice(0, 2));
    if (confirm) { this.arm(token, lane, score, reasons, at); return; }
    if (!size || !q) { this.logSkip(token, lane, score, ["no cash for a 10% clip"], ev.sig, performance.now() - t0, at); return; }
    if (this.open.size >= p.maxOpen || this.pf.cashSol < size) {
      if (p.rotate && this.tryRotate(token, score, lane, reasons, ev, at, market, t0)) return;
      this.logSkip(token, lane, score, [`full (${this.open.size}/${p.maxOpen} open)`], ev.sig, performance.now() - t0, at);
      return;
    }
    const d = this.decide("enter", token, lane, score, reasons, decisionSignals(ev.sig, { recallAdj: adj, impactPct: q.impactPct, sizeSol: size }), performance.now() - t0, at);
    this.placeBuy(token, size, q, lane, score, d, ev, at, market, rc);
  }

  /** Confirm mode: remember a coin that read well; checkArmed() buys it only on a trigger. */
  arm(token, lane, score, reasons, at) {
    if (this.armed.size >= 300) this.armed.delete(this.armed.keys().next().value);
    this.armed.set(token.mint, { at, lane, hi: token.price, score, reasons });
  }

  /**
   * An armed coin traded: buy on a pullback that turns up (higher low, buyers
   * back in control) or on a break above a tight 30 s box; drop it when the
   * window runs out or the dip turns into a dump.
   */
  checkArmed(a, token, at, market, t0) {
    const p = this.p;
    if (at - a.at > p.confirmWindowSec * 1000 || token.complete) { this.armed.delete(token.mint); return; }
    if (token.price > a.hi) a.hi = token.price;
    const sig = token.signals(at);
    const dip = a.hi > 0 ? (1 - token.price / a.hi) * 100 : 0;
    if (dip > p.confirmMaxDipPct) {
      this.armed.delete(token.mint);
      this.logSkip(token, a.lane, a.score, [`fell ${dip.toFixed(0)}% from its high while waiting for an entry`], sig, performance.now() - t0, at);
      return;
    }
    if (sig.trades10 < 3 || sig.buyRatio10 < p.confirmBuyRatio || sig.netVol10 <= 0) return;
    let trigger = null;
    if (p.confirmPullbackPct > 0 && dip >= p.confirmPullbackPct && sig.higherLow && sig.chg10 > 0) trigger = `pulled back ${dip.toFixed(0)}% and made a higher low`;
    // a real box: 30 s of trading before this candle (a brand-new coin has no range to break out of)
    else if (p.confirmRangePct > 0 && sig.ageSec >= 40 && sig.boxTrades >= 4 && sig.boxHi > 0 && sig.boxPct <= p.confirmRangePct && token.price > sig.boxHi * 1.01 && dip < 3) trigger = `broke out of a ${sig.boxPct.toFixed(1)}% range`;
    if (!trigger) return;
    this.armed.delete(token.mint);
    const ev = evaluate(token, at, p);
    const lane = p.laneSet.has(a.lane) ? a.lane : ev.lane;
    if (!p.laneSet.has(lane)) return;
    const thr = entryThreshold(lane, p);
    const rc = this.hooks.recall ? this.hooks.recall(token, lane, ev, at, this) : null;
    const adj = rc ? clamp(rc.adj || 0, -p.recallMaxAdj, p.recallMaxAdj) : 0;
    const score = clamp(ev.score + adj, 0, 100);
    if (score < thr - p.confirmSlack) { this.logSkip(token, lane, score, [`read faded to ${Math.round(score)} while waiting`], ev.sig, performance.now() - t0, at); return; }
    const size = this.sizeFor();
    const first = size * (p.probeFrac > 0 && p.probeFrac < 1 ? p.probeFrac : 1);
    const q = first > 0 ? quoteBuy(token, first - networkFeeSol(p), token.feeBps) : null;
    const g = guards(ev.sig, lane, p, { impactPct: q?.impactPct, trigger: true, ageGraceSec: p.confirmWindowSec, at });
    if (!g.ok) { this.logSkip(token, lane, score, g.failed, ev.sig, performance.now() - t0, at); return; }
    if (p.maxEntryLagMs > 0 && market.feedLagMs > p.maxEntryLagMs) { this.logSkip(token, lane, score, [`feed is ${(market.feedLagMs / 1000).toFixed(1)} s behind`], ev.sig, performance.now() - t0, at); return; }
    const reasons = [trigger, `armed ${Math.round((at - a.at) / 1000)} s ago`, ...a.reasons.slice(0, 4)];
    if (!size || !q) { this.logSkip(token, lane, score, ["no cash for a clip"], ev.sig, performance.now() - t0, at); return; }
    if (this.open.size >= p.maxOpen || this.pf.cashSol < first) {
      if (p.rotate && this.tryRotate(token, score, lane, reasons, ev, at, market, t0)) return;
      this.logSkip(token, lane, score, [`full (${this.open.size}/${p.maxOpen} open)`], ev.sig, performance.now() - t0, at);
      return;
    }
    const d = this.decide("enter", token, lane, score, reasons, decisionSignals(ev.sig, { recallAdj: adj, impactPct: q.impactPct, sizeSol: first }), performance.now() - t0, at);
    this.placeBuy(token, size, q, lane, score, d, ev, at, market, rc);
  }

  tryRotate(token, score, lane, reasons, ev, at, market, t0) {
    const p = this.p;
    let worst = null;
    for (const pos of this.open.values()) {
      if (pos.state === "runner" || pos.x.pendingSell) continue;
      const held = (at - pos.openedAt) / 1000;
      if (held < p.rotateMinHoldSec || Math.abs(pos.pnlPct) > p.rotateFlatPct) continue;
      if (score < (pos.x.lastScore ?? pos.entryScore) + p.rotateEdge) continue;
      if (!worst || (pos.x.lastScore ?? 0) < (worst.x.lastScore ?? 0)) worst = pos;
    }
    if (!worst) return false;
    const d = this.decide("rotate", token, lane, score, [`rotate out of $${worst.symbol} (flat ${worst.pnlPct.toFixed(1)}%, score ${Math.round(worst.x.lastScore ?? worst.entryScore)})`, ...reasons.slice(0, 3)], decisionSignals(ev.sig), performance.now() - t0, at);
    worst.decisionIds.push(d.id);
    this.hooks.think?.("decide", `Rotating: $${worst.symbol} is flat at ${worst.pnlPct.toFixed(1)}%, $${token.symbol || token.mint.slice(0, 4)} reads ${Math.round(score)}`, this, worst, 0.7, token);
    this.exit(worst, market.tokens.get(worst.mint), at, "rotate", market);
    this.cooldown.set(token.mint, 0);
    return true;
  }

  feedLag(market) { return this.p.addFeedLag ? clamp(market.feedLagMs || 0, 0, this.p.maxFeedLagMs) : 0; }

  placeBuy(token, planned, q, lane, score, d, ev, at, market, rc) {
    // probe: buy a share first; manage() adds the rest only if the trade works
    const probe = this.p.probeFrac > 0 && this.p.probeFrac < 1;
    const size = probe ? planned * this.p.probeFrac : planned;
    if (probe && size < this.p.minOrderSol) return;
    if (probe) q = quoteBuy(token, size - networkFeeSol(this.p), token.feeBps) || q;
    const o = { id: this.newId("o"), side: "buy", mint: token.mint, sizeSol: size, plannedSol: planned, expectPrice: q.avgPrice, decisionAt: at, fillAt: at + this.p.latencyMs + this.feedLag(market), lane, score, decisionId: d.id, reasons: d.reasons, segments: [...token.segments], entrySig: d.signals, recallIds: rc?.ids || [] };
    this.pf.cashSol -= size;
    this.pending.push(o);
    this.pendingMints.add(token.mint);
    this.stats.entries++;
    this.hooks.think?.("decide", `Entering $${token.symbol || token.mint.slice(0, 4)} with ${size.toFixed(3)} ${this.unit}: ${d.reasons.slice(0, 3).join(", ")}`, this, null, 0.8, token);
    this.hooks.act?.("buy", `Buy ${size.toFixed(3)} ${this.unit} of $${token.symbol || token.mint.slice(0, 4)}`, this, token, "start", o.id);
  }

  /** The rest of a probed position, once it is up and still making higher lows. */
  placeAdd(pos, token, at, market) {
    const want = Math.min((pos.x.planned || 0) - pos.x.cost, this.pf.cashSol);
    pos.x.added = true;
    if (!(want >= this.p.minOrderSol)) return;
    const q = quoteBuy(token, want - networkFeeSol(this.p), token.feeBps);
    if (!q || q.impactPct > this.p.maxImpactPct) return;
    const o = { id: this.newId("o"), side: "buy", mint: token.mint, positionId: pos.id, sizeSol: want, expectPrice: q.avgPrice, decisionAt: at, fillAt: at + this.p.latencyMs + this.feedLag(market), lane: pos.lane, score: pos.x.lastScore ?? pos.entryScore, add: true };
    this.pf.cashSol -= want;
    this.pending.push(o);
    this.pendingMints.add(token.mint);
    this.decideOn(pos, token, "add", [`up ${pos.pnlPct.toFixed(1)}% with a higher low`, `adding ${want.toFixed(3)} ${this.unit}`], token.signals(at), at);
    this.hooks.think?.("decide", `$${pos.symbol} is working (+${pos.pnlPct.toFixed(0)}%, higher low): adding the rest, ${want.toFixed(3)} ${this.unit}`, this, pos, 0.7);
    this.hooks.act?.("buy", `Add ${want.toFixed(3)} ${this.unit} to $${pos.symbol}`, this, token, "start", o.id, pos);
  }

  placeSell(pos, token, tokens, at, reason, market, extra = {}) {
    if (pos.x.pendingSell) return;
    const curve = token || { vs: 0, vt: 0 };
    const q = extra.amm ? { avgPrice: extra.expectPrice } : quoteSell(curve, tokens, token ? token.feeBps : 125);
    const o = {
      id: this.newId("o"), side: "sell", mint: pos.mint, positionId: pos.id, tokens, reason,
      expectPrice: extra.expectPrice ?? q?.avgPrice ?? pos.priceSol, decisionAt: at, fillAt: at + this.p.latencyMs + this.feedLag(market),
      amm: extra.amm, force: !!extra.force || (pos.x.sellFails || 0) >= 3, full: tokens >= pos.tokens - DUST,
    };
    pos.x.pendingSell = o.id;
    if (o.full) pos.state = "exiting";
    this.pending.push(o);
    this.hooks.act?.("sell", `Sell ${o.full ? "all" : Math.round((tokens / pos.tokens) * 100) + "%"} of $${pos.symbol} (${reason})`, this, token, "start", o.id, pos);
  }

  /* ───────────── fills ───────────── */
  fillOrder(o, token, at, market) {
    if (this.executor && this.mode === "live") return this.fillLive(o, token, at, market);
    const curve = token || { vs: 0, vt: 0 };
    if (o.side === "buy" && (!token || token.complete)) return this.applyBuy(o, token, { ok: false, reason: "curve_complete", feeSol: 0 }, at, market);
    const r = executeOrder(o, curve, token ? token.feeBps : 125, this.p, this.rand);
    return o.side === "buy" ? this.applyBuy(o, token, r, at, market) : this.applySell(o, token, r, at, market);
  }

  /**
   * LIVE path — NEVER EXERCISED (see live-exec.js). The executor's promise
   * settles later; the result is applied with the same bookkeeping as paper.
   */
  fillLive(o, token, at, market) {
    const held = this.open.get(o.positionId)?.tokens || o.tokens;
    const job = o.side === "buy" ? this.executor.buy(o.mint, o.sizeSol, this.p) : this.executor.sell(o.mint, Math.min(100, (o.tokens / Math.max(1e-12, held)) * 100), this.p);
    const apply = (r) => {
      const now = Date.now();
      const tok = market.tokens.get(o.mint);
      if (o.side === "buy") this.applyBuy(o, tok, r.ok ? { ...r, slipPct: (r.priceSol / o.expectPrice - 1) * 100 } : r, now, market);
      else this.applySell(o, tok, r.ok ? { ...r, slipPct: (o.expectPrice / r.priceSol - 1) * 100 } : r, now, market);
    };
    job.then(apply, (e) => apply({ ok: false, reason: e?.code || "live_error", feeSol: 0 }));
  }

  applyBuy(o, token, r, at, market) {
    this.pendingMints.delete(o.mint);
    // an add whose position closed before it filled becomes a position of its own (live fills must never go untracked)
    if (o.add && (this.open.has(o.positionId) || !r.ok)) return this.applyAdd(o, token, r, at);
    if (!r.ok) {
      this.pf.cashSol += o.sizeSol - r.feeSol;
      this.pf.feesSol += r.feeSol;
      this.pf.realizedSol -= r.feeSol;
      this.stats.failedFills++;
      this.cooldown.set(o.mint, at + 30_000);
      const sym = token?.symbol || o.mint.slice(0, 4);
      this.hooks.act?.("buy", `Buy failed (${r.reason}${r.slipPct ? " " + r.slipPct.toFixed(1) + "%" : ""})`, this, token, "fail", o.id);
      this.hooks.think?.("warn", `Buy of $${sym} failed: ${r.reason}${r.slipPct ? ` (${r.slipPct.toFixed(1)}% slippage)` : ""}`, this, null, 0.5, token);
      return;
    }
    const fill = { id: this.newId("f"), at, side: "buy", sol: r6(r.sol), tokens: r.tokens, priceSol: r.priceSol, feeSol: r6(r.feeSol), slipPct: r2(r.slipPct || 0), latencyMs: at - o.decisionAt, reason: "entry", ...(r.sig ? { sig: r.sig } : {}) };
    if (r.sol < o.sizeSol) this.pf.cashSol += o.sizeSol - r.sol; // a live fill may spend less than was reserved
    const pos = {
      id: this.newId("p"), mint: o.mint, chain: token?.chain || this.chain || "sol", symbol: token?.symbol || o.mint.slice(0, 4), name: token?.name || "", mode: this.mode, lane: o.lane, status: "open",
      openedAt: at, sizeSol: r6(r.sol), tokens: r.tokens, avgEntry: r.priceSol, priceSol: token ? token.price : r.priceSol, valueSol: r.tokens * (token ? token.price : r.priceSol),
      realizedSol: 0, pnlSol: 0, pnlPct: 0, peakPct: 0, state: "probing", segments: o.segments, entryScore: Math.round(o.score * 10) / 10,
      fills: [fill], decisionIds: [o.decisionId],
      x: { cost: r.sol, planned: o.plannedSol || r.sol, added: !(o.plannedSol > o.sizeSol * 1.05), entrySig: o.entrySig, reasons: o.reasons, recallIds: o.recallIds, lastScore: o.score, entryVolPerMin: o.entrySig?.volM1 || 0, stallSince: 0, sellFails: 0, pendingSell: null, lastEmitAt: 0, lastEmitPct: 0, scoreAt: at },
    };
    this.pf.feesSol += r.feeSol;
    if (token) this.mark(pos, token);
    this.open.set(pos.id, pos);
    this.byMint.set(pos.mint, pos);
    this.rugWatch.set(pos.mint, { pos, floor: r.priceSol * (1 - RUG_DROP_PCT / 100), until: at + RUG_WINDOW_MS });
    this.stats.byLane[pos.lane] ||= { trades: 0, pnlSol: 0, wins: 0 };
    this.hooks.act?.("buy", `Bought ${r.tokens.toFixed(0)} $${pos.symbol} at ${r.priceSol.toExponential(3)} (${fill.slipPct}% slip)`, this, token, "done", o.id, pos);
    this.hooks.open?.(pos, this);
    this.hooks.bought?.(pos.mint, at);
  }

  applyAdd(o, token, r, at) {
    const pos = this.open.get(o.positionId);
    if (!r.ok) {
      this.pf.cashSol += o.sizeSol - r.feeSol;
      this.pf.feesSol += r.feeSol; this.pf.realizedSol -= r.feeSol; this.stats.failedFills++;
      this.hooks.act?.("buy", `Add failed (${r.reason})`, this, token, "fail", o.id, pos);
      return;
    }
    if (r.sol < o.sizeSol) this.pf.cashSol += o.sizeSol - r.sol;
    const fill = { id: this.newId("f"), at, side: "buy", sol: r6(r.sol), tokens: r.tokens, priceSol: r.priceSol, feeSol: r6(r.feeSol), slipPct: r2(r.slipPct || 0), latencyMs: at - o.decisionAt, reason: "add", ...(r.sig ? { sig: r.sig } : {}) };
    pos.fills.push(fill);
    const tok = pos.tokens + r.tokens;
    pos.avgEntry = tok > 0 ? (pos.avgEntry * pos.tokens + r.priceSol * r.tokens) / tok : pos.avgEntry;
    pos.tokens = tok;
    pos.x.cost += r.sol;
    pos.sizeSol = r6(pos.sizeSol + r.sol);
    this.pf.feesSol += r.feeSol;
    if (token) this.mark(pos, token);
    pos.peakPct = pos.pnlPct; // the peak restarts on the bigger cost basis
    this.hooks.act?.("buy", `Added ${r.tokens.toFixed(0)} $${pos.symbol} at ${r.priceSol.toExponential(3)}`, this, token, "done", o.id, pos);
    this.hooks.update?.(pos, this, true);
  }

  applySell(o, token, r, at, market) {
    const pos = this.open.get(o.positionId);
    if (!pos) return;
    pos.x.pendingSell = null;
    if (!r.ok) {
      pos.x.sellFails = (pos.x.sellFails || 0) + 1;
      this.pf.cashSol -= r.feeSol; this.pf.feesSol += r.feeSol; pos.realizedSol -= r.feeSol;
      this.stats.failedFills++;
      if (pos.state === "exiting" && !o.full) pos.state = "running";
      this.hooks.act?.("sell", `Sell failed (${r.reason}), retrying`, this, token, "fail", o.id, pos);
      if (o.amm) this.placeSell(pos, token, pos.tokens, at, o.reason, { feedLagMs: 0 }, { amm: o.amm, expectPrice: o.expectPrice, force: true });
      else if (o.full) pos.x.retryReason = o.reason;
      return;
    }
    const fill = { id: this.newId("f"), at, side: "sell", sol: r6(r.sol), tokens: r.tokens, priceSol: r.priceSol, feeSol: r6(r.feeSol), slipPct: r2(r.slipPct || 0), latencyMs: at - o.decisionAt, reason: o.reason, ...(r.sig ? { sig: r.sig } : {}) };
    pos.fills.push(fill);
    pos.tokens = Math.max(0, pos.tokens - r.tokens);
    pos.realizedSol += r.sol;
    this.pf.cashSol += r.sol;
    this.pf.feesSol += r.feeSol;
    pos.x.retryReason = null;
    if (o.reason === "clip25") {
      pos.state = "runner";
      pos.runnerUntil = at + this.p.runnerMin * 60_000;
    }
    this.hooks.act?.("sell", `Sold ${o.full ? "all" : "part"} of $${pos.symbol} for ${r.sol.toFixed(4)} ${this.unit} (${o.reason})`, this, token, "done", o.id, pos);
    if (pos.tokens <= DUST || o.full) this.close(pos, token, at, o.reason, market);
    else { if (token) this.mark(pos, token); this.hooks.update?.(pos, this, true); }
  }

  /* ───────────── holding ───────────── */
  mark(pos, token) {
    // after migration: the polled pool price when there is one, else the pool's opening price
    const price = token ? (token.migrated && token.migration && !token.ammPriceAt ? token.migration.sol / token.migration.tok : token.price) : pos.priceSol;
    pos.priceSol = price;
    pos.valueSol = pos.tokens * price;
    pos.pnlSol = pos.realizedSol + pos.valueSol - pos.x.cost;
    pos.pnlPct = pos.x.cost > 0 ? (pos.pnlSol / pos.x.cost) * 100 : 0;
    if (pos.pnlPct > pos.peakPct) pos.peakPct = pos.pnlPct;
  }

  /** Mark the position and apply the exit rules in order. */
  manage(pos, token, at, market) {
    const p = this.p;
    this.mark(pos, token);
    this.hooks.update?.(pos, this, false);
    if (pos.x.pendingSell) return;
    if (pos.state === "exiting") {
      // waiting for migration; if it never comes, sell what the curve last showed
      if (pos.x.awaitMigrationUntil && at > pos.x.awaitMigrationUntil) this.placeSell(pos, token, pos.tokens, at, "migrated", market, { amm: { sol: Math.max(1e-9, token.vs / 1e9), tok: Math.max(1e-9, token.vt / 1e6), feeBps: AMM_FEE_BPS }, expectPrice: token.price, force: true });
      else if (!pos.x.awaitMigrationUntil) this.exit(pos, token, at, pos.x.retryReason || "retry", market);
      return;
    }
    if (pos.x.retryReason) return this.exit(pos, token, at, pos.x.retryReason, market);
    const held = (at - pos.openedAt) / 1000;
    if (pos.state === "probing" && (held >= p.probeSec || pos.pnlPct >= 5)) pos.state = "running";
    // 1. hard stop, always
    if (pos.pnlPct <= -p.stopPct) return this.exit(pos, token, at, "stop", market);
    const sig = token.signals(at);
    // 1b. profit locks: once the peak passed a rung, falling back to its floor sells
    for (const [peak, floor] of p.lockRungs || []) {
      if (pos.peakPct < peak) continue;
      if (pos.pnlPct <= floor) return this.exit(pos, token, at, "lock", market);
      break;
    }
    // 1c. market-cap milestones: sell the rung's share of what is left the first time the coin gets there
    if (p.milestoneRungs?.length) {
      const mcapUsd = token.mcapSol * this.solUsd();
      const i = pos.x.ms || 0;
      if (i < p.milestoneRungs.length && mcapUsd >= p.milestoneRungs[i][0]) {
        const [lvl, pct] = p.milestoneRungs[i];
        pos.x.ms = i + 1;
        this.decideOn(pos, token, "clip", [`$${Math.round(lvl / 1000)}k milestone`, `selling ${pct}% of what is left`], sig, at);
        if (pct >= 100) return this.exit(pos, token, at, "milestone", market);
        return this.placeSell(pos, token, pos.tokens * (pct / 100), at, "milestone", market, token.migrated ? { amm: this.ammAt(token), expectPrice: token.price, force: true } : {});
      }
    }
    // after migration the curve rules (fees, dev, quiet curve) no longer apply: hold on the pool price
    if (pos.x.postMig) {
      const stale = token.ammPriceAt ? (at - token.ammPriceAt) / 1000 : (at - pos.x.postMig) / 1000;
      if (stale > 300 || (at - pos.x.postMig) / 1000 > 120 * 60) return this.exitAmm(pos, token, at, stale > 300 ? "lost_tape" : "timeout", market);
      return;
    }
    if (at - pos.x.scoreAt >= 2000) { pos.x.lastScore = evaluate(token, at, p).score; pos.x.scoreAt = at; }
    // 1d. thesis break: down and sellers in control right now → out before the hard stop fills worse
    if (p.breakExitPct > 0 && held >= 5 && pos.pnlPct <= -p.breakExitPct && sig.buyRatio10 <= p.breakBuyRatio && sig.netVol10 < 0) return this.exit(pos, token, at, "break", market);
    // 1e. probe: add the rest once the trade works (up, a higher low, buyers in control)
    if (!pos.x.added && pos.x.planned > pos.x.cost * 1.05 && !this.pendingMints.has(pos.mint)) {
      if (held > p.addMaxSec) pos.x.added = true;
      else if (held >= p.addMinSec && pos.pnlPct >= p.addAtPct && sig.higherLow && sig.buyRatio10 >= p.confirmBuyRatio) return this.placeAdd(pos, token, at, market);
    }
    const paidHold = sig.dexPaid ? p.dexPaidHoldSec || 0 : 0;
    // 2. runner: 20 minutes, unless PnL falls back to the floor (once it has been above it)
    if (pos.state === "runner") {
      if (at >= pos.runnerUntil) return this.exit(pos, token, at, "runner_end", market);
      if (pos.peakPct > p.floorPct && pos.pnlPct <= p.floorPct) return this.exit(pos, token, at, "floor", market);
    } else {
      if (p.takeProfitPct > 0 && pos.pnlPct >= p.takeProfitPct) return this.exit(pos, token, at, "take_profit", market);
      // 3. volume spike in the last 3 min vs before (or vs when we entered) while in profit → clip 25%
      const base = Math.max(sig.vol3PerMin / Math.max(sig.volSpike, 1e-9) - 0.05, pos.x.entryVolPerMin, 0.05);
      const spike = sig.vol3PerMin / base;
      if (pos.pnlPct > p.clipMinPnlPct && spike >= p.spikeMult && sig.vol3PerMin >= p.spikeMinSolPerMin && held >= 15) {
        this.hooks.think?.("decide", `Volume on $${pos.symbol} spiked ${spike.toFixed(1)}× and we're up ${pos.pnlPct.toFixed(0)}%: clipping ${p.clipPct}%, the rest runs ${p.runnerMin} min`, this, pos, 0.8);
        this.decideOn(pos, token, "clip", [`volume ×${spike.toFixed(1)} in 3m`, `pnl +${pos.pnlPct.toFixed(1)}%`], sig, at);
        return this.placeSell(pos, token, pos.tokens * (p.clipPct / 100), at, "clip25", market);
      }
      if (held >= p.maxHoldMin * 60) return this.exit(pos, token, at, "timeout", market);
    }
    // 4. dev dump
    if (token.devSold && token.devLastSellAt > pos.openedAt && sig.devSoldPct >= p.devDumpPct) return this.exit(pos, token, at, "dev_dump", market);
    // 5. fees must keep growing while we hold
    if (held >= p.feeStallMinHoldSec && (sig.feeGrowth < p.holdMinFeeGrowth || feesStalling(sig, p))) {
      if (!pos.x.stallSince) pos.x.stallSince = at;
      else if (at - pos.x.stallSince >= (p.feeStallSec + paidHold) * 1000) return this.exit(pos, token, at, "fee_stall", market);
    } else pos.x.stallSince = 0;
    // 6. dead coin
    if (sig.lastTradeAgoSec >= p.deadSec + paidHold) return this.exit(pos, token, at, "dead", market);
  }

  /** Sell all of a post-migration position at the pool price. */
  exitAmm(pos, token, at, reason, market) {
    if (pos.x.pendingSell) return;
    this.decideOn(pos, token, "exit", [reason, `pnl ${pos.pnlPct >= 0 ? "+" : ""}${pos.pnlPct.toFixed(1)}%`], token.signals(at), at);
    this.placeSell(pos, token, pos.tokens, at, reason, market, { amm: this.ammAt(token), expectPrice: token.price, force: true });
  }

  decideOn(pos, token, action, reasons, sig, at) {
    const d = this.decide(action, token, pos.lane, pos.x.lastScore ?? pos.entryScore, reasons, decisionSignals(sig, { pnlPct: pos.pnlPct, peakPct: pos.peakPct }), 0, at);
    pos.decisionIds.push(d.id);
    return d;
  }

  exit(pos, token, at, reason, market, force = false) {
    if (pos.x.pendingSell) return;
    if (token && reason !== "retry" && pos.x.lastExitReason !== reason) {
      pos.x.lastExitReason = reason;
      this.decideOn(pos, token, "exit", [reason, `pnl ${pos.pnlPct >= 0 ? "+" : ""}${pos.pnlPct.toFixed(1)}%`, `peak +${pos.peakPct.toFixed(1)}%`], token.signals(at), at);
      const verb = reason === "stop" ? `Stopped out of $${pos.symbol} at ${pos.pnlPct.toFixed(1)}%` : `Exiting $${pos.symbol} (${reason.replace("_", " ")}) at ${pos.pnlPct >= 0 ? "+" : ""}${pos.pnlPct.toFixed(1)}%`;
      this.hooks.think?.(reason === "stop" || reason === "dev_dump" ? "warn" : "decide", verb, this, pos, 0.7);
    }
    if (!token) { this.close(pos, null, at, reason, market); return; }
    const amm = token.migrated && token.migration ? { amm: this.ammAt(token), expectPrice: token.price } : {};
    this.placeSell(pos, token, pos.tokens, at, reason === "retry" ? pos.x.lastExitReason || "retry" : reason, market, { force, ...amm });
  }

  close(pos, token, at, reason, market) {
    if (token) this.mark(pos, token);
    // closed = what came back in SOL; any tokens left (no market) count as zero
    pos.valueSol = 0;
    pos.pnlSol = pos.realizedSol - pos.x.cost;
    pos.pnlPct = pos.x.cost ? (pos.pnlSol / pos.x.cost) * 100 : 0;
    pos.status = "closed";
    pos.closedAt = at;
    pos.exitReason = reason;
    pos.state = "exiting";
    this.open.delete(pos.id);
    this.byMint.delete(pos.mint);
    const pf = this.pf;
    pf.trades++;
    pf.realizedSol += pos.pnlSol;
    if (pos.pnlSol > 0) { pf.wins++; this.stats.winPcts.push(pos.pnlPct); } else { pf.losses++; this.stats.lossPcts.push(pos.pnlPct); }
    pf.bestPct = pf.bestPct === undefined ? pos.pnlPct : Math.max(pf.bestPct, pos.pnlPct);
    pf.worstPct = pf.worstPct === undefined ? pos.pnlPct : Math.min(pf.worstPct, pos.pnlPct);
    pf.updatedAt = at;
    const lane = (this.stats.byLane[pos.lane] ||= { trades: 0, pnlSol: 0, wins: 0 });
    lane.trades++; lane.pnlSol += pos.pnlSol; if (pos.pnlSol > 0) lane.wins++;
    const ex = (this.stats.byExit[reason] ||= { trades: 0, pnlSol: 0 });
    ex.trades++; ex.pnlSol += pos.pnlSol;
    this.stats.holdSecTotal += (at - pos.openedAt) / 1000;
    this.cooldown.set(pos.mint, at + this.p.reentryCooldownSec * 1000);
    this.closed.push(pos);
    if (this.closed.length > this.keepClosed) this.closed.shift();
    this.sampleEquity(at, true);
    this.hooks.close?.(pos, this);
  }

  /** Close everything now (sim end, manual stop). */
  closeAll(at, market, reason = "sim_end") {
    for (const pos of [...this.open.values()]) {
      const token = market.tokens.get(pos.mint);
      pos.x.pendingSell = null;
      if (!token) { this.close(pos, null, at, reason, market); continue; }
      const o = { side: "sell", tokens: pos.tokens, expectPrice: token.price, force: true, amm: token.migrated && token.migration ? { sol: token.migration.sol, tok: token.migration.tok, feeBps: AMM_FEE_BPS } : undefined };
      const r = executeOrder(o, token, token.feeBps, { ...this.p, failRate: 0 }, this.rand);
      if (r.ok) {
        pos.fills.push({ id: this.newId("f"), at, side: "sell", sol: r6(r.sol), tokens: r.tokens, priceSol: r.priceSol, feeSol: r6(r.feeSol), slipPct: 0, latencyMs: 0, reason });
        pos.tokens = 0; pos.realizedSol += r.sol; this.pf.cashSol += r.sol; this.pf.feesSol += r.feeSol;
      }
      this.close(pos, token, at, reason, market);
    }
    for (const o of this.pending) if (o.side === "buy") this.pf.cashSol += o.sizeSol;
    this.pending = []; this.pendingMints.clear();
  }

  /** $100k goal: bank the cycle and start again (paper). */
  checkGoal(at, market) {
    const eqUsd = this.equitySol() * this.solUsd();
    if (!this.goalHit && eqUsd >= this.p.goalUsd) {
      this.goalHit = true;
      this.hooks.think?.("decide", `Goal reached: $${Math.round(eqUsd).toLocaleString("en-US")}. Banking the cycle and starting again from ${this.pf.startSol} ${this.unit}`, this, null, 1);
      for (const pos of [...this.open.values()]) this.exit(pos, market.tokens.get(pos.mint), at, "goal", market);
    }
    if (this.goalHit && this.open.size === 0 && this.pending.length === 0) {
      const banked = this.equitySol() * this.solUsd();
      const cycle = this.pf.cycle + 1, bankedUsd = this.pf.bankedUsd + banked;
      const keep = { closed: this.closed, decisions: this.decisions, stats: this.stats, equity: this.equity };
      this.resetPortfolio(this.pf.startSol, at);
      Object.assign(this, keep);
      this.pf.cycle = cycle; this.pf.bankedUsd = bankedUsd;
      this.goalHit = false;
      this.hooks.portfolio?.(this, "cycle");
    }
  }

  /* ───────────── results ───────────── */
  result(at) {
    const pf = this.pf, st = this.stats;
    const end = this.equitySol();
    const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
    const byLane = {};
    for (const [k, v] of Object.entries(st.byLane)) byLane[k] = { trades: v.trades, pnlSol: r6(v.pnlSol), winRate: v.trades ? r2(v.wins / v.trades) : 0 };
    const byExit = {};
    for (const [k, v] of Object.entries(st.byExit)) byExit[k] = { trades: v.trades, pnlSol: r6(v.pnlSol) };
    const eq = this.equity.length > 400 ? this.equity.filter((_, i) => i % Math.ceil(this.equity.length / 400) === 0 || i === this.equity.length - 1) : this.equity;
    return {
      startSol: pf.startSol, endSol: r6(end), pnlSol: r6(end - pf.startSol), pnlPct: r2(((end - pf.startSol) / pf.startSol) * 100),
      trades: pf.trades, wins: pf.wins, losses: pf.losses, winRate: pf.trades ? r2(pf.wins / pf.trades) : 0,
      avgWinPct: r2(avg(st.winPcts)), avgLossPct: r2(avg(st.lossPcts)), bestPct: r2(pf.bestPct ?? 0), worstPct: r2(pf.worstPct ?? 0),
      maxDrawdownPct: r2(pf.maxDrawdownPct), feesSol: r6(pf.feesSol), avgHoldSec: pf.trades ? Math.round(st.holdSecTotal / pf.trades) : 0,
      skipped: st.skipped, failedFills: st.failedFills, rugs: st.rugs || 0, equity: eq.map((e) => ({ at: e.at, equitySol: e.equitySol })), byLane, byExit,
    };
  }
}

/** The contract shape of a position (drops internal fields). */
export function publicPosition(pos) {
  const { x, ...rest } = pos;
  const out = { ...rest, fills: pos.fills.slice(), decisionIds: pos.decisionIds.slice(), segments: pos.segments.slice() };
  for (const k of ["sizeSol", "valueSol", "realizedSol", "pnlSol"]) out[k] = r6(out[k]);
  out.pnlPct = r2(out.pnlPct); out.peakPct = r2(out.peakPct);
  return out;
}
