/**
 * wallets.js — the wallet tracker. Pure and clock-driven so sims can run it.
 *
 * Candidates come from:
 *   - the tape: wallets that were among the first buyers of coins that went on
 *     to pay (3× from launch or 70% bonded), again and again ("tape-early");
 *   - top traders of coins we bought, ranked by their PnL in that coin from the
 *     tape, if active in the last 12 hours ("tape-pnl"); the market data source's top-trader and
 *     wallet-stat data replaces the tape estimate when the key is there;
 *   - KOLscan leaders (ctx.services.intel.kol) and manual adds.
 * Confidence moves with hits (the coin ran ≥ 1.5× from their entry within 30
 * minutes) and misses (fell to 0.6× or went nowhere). Trusted wallets unlock
 * the copy lane.
 */

const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);

export const WALLET_DEFAULTS = {
  trustAt: 70,
  untrustAt: 60, // hysteresis: a trusted wallet drops back only below this
  priorWeight: 5, // confidence = hit rate shrunk toward the source prior by this many pseudo-trades
  botCoinsPerHour: 40, // buying more distinct coins than this an hour = a bot, never trusted
  botTradesPerHour: 240, // or trading more than this an hour (one every 15 s)
  trustMinHits: 3,
  muteAt: 10,
  hitMult: 1.5,
  missMult: 0.6,
  evalWindowMin: 30,
  paidMult: 3,
  paidBondingPct: 70,
  promoteHits: 3,
  promoteRate: 0.5,
  candidateWindowH: 12,
  topScanMin: 10,
  topMinPnlSol: 1,
  topActiveH: 12,
  maxTracked: 300,
};

export class WalletTracker {
  constructor({ params = {}, hooks = {} } = {}) {
    this.p = { ...WALLET_DEFAULTS, ...params };
    this.hooks = hooks;
    this.tracked = new Map();
    this.candidates = new Map(); // addr -> {hits, misses, firstAt, lastAt}
    this.rates = new Map(); // tracked addr -> {hourStart, hourCoins, lastMints}
    this.evals = []; // {addr, mint, price, at}
    this.signals = [];
    this.bought = new Map(); // mint -> at (coins our traders bought)
    this.lastEval = 0;
    this.lastScan = 0;
    this.market = null;
  }

  /* ───────────── registry ───────────── */
  track(address, { label, source = "manual", tags = [], confidence, note, at = Date.now(), pnl12hSol, winRate, trades12h } = {}) {
    if (typeof address !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) throw new Error("bad wallet address");
    let w = this.tracked.get(address);
    const isNew = !w;
    if (!w) {
      if (this.tracked.size >= this.p.maxTracked) this.evictWeakest();
      w = { address, source, tags: [], addedAt: at, confidence: confidence ?? (source === "manual" ? 50 : source === "kolscan" ? 40 : 35), status: "watching", hits: 0, misses: 0 };
      this.tracked.set(address, w);
    }
    if (label) w.label = String(label).slice(0, 60);
    if (note) w.note = String(note).slice(0, 200);
    if (source && (isNew || source === "manual")) w.source = source;
    for (const t of tags) if (!w.tags.includes(t)) w.tags.push(t);
    if (typeof confidence === "number" && !isNew) w.confidence = clamp(Math.max(w.confidence, confidence), 0, 100);
    if (typeof pnl12hSol === "number") w.pnl12hSol = pnl12hSol;
    if (typeof winRate === "number") w.winRate = winRate;
    if (typeof trades12h === "number") w.trades12h = trades12h;
    this.restatus(w);
    if (isNew) this.hooks.tracked?.(w); else this.hooks.update?.(w);
    return w;
  }

  untrack(address) { return this.tracked.delete(address); }
  get(address) { return this.tracked.get(address) || null; }
  list(status = "all") { return [...this.tracked.values()].filter((w) => status === "all" || w.status === status).sort((a, b) => b.confidence - a.confidence); }

  evictWeakest() {
    let worst = null;
    for (const w of this.tracked.values()) if (w.source !== "manual" && (!worst || w.confidence < worst.confidence)) worst = w;
    if (worst) this.tracked.delete(worst.address);
  }

  restatus(w) {
    const before = w.status;
    const bot = w.tags.includes("bot");
    if ((w.confidence <= this.p.muteAt || bot) && w.source !== "manual") w.status = "muted";
    else if (!bot && w.hits >= this.p.trustMinHits && (w.confidence >= this.p.trustAt || (before === "trusted" && w.confidence >= this.p.untrustAt))) w.status = "trusted";
    else w.status = "watching";
    return before !== w.status;
  }

  /** Confidence from the record, not the count: hit rate shrunk toward the source prior. */
  reconfidence(w) {
    if (w.prior === undefined) w.prior = w.confidence;
    const n = w.hits + w.misses, k = this.p.priorWeight;
    w.confidence = clamp(Math.round(((w.prior * k) + (n ? (100 * w.hits) / n : 0) * n) / (k + n)), 0, 100);
  }

  rateOf(addr) { let r = this.rates.get(addr); if (!r) { r = {}; this.rates.set(addr, r); } return r; }

  /** Count distinct coins a wallet buys per hour; flag bots (they buy everything). */
  noteTrade(rec, mint, buy, at) {
    if (!rec.hourStart || at - rec.hourStart > 3.6e6) { rec.hourStart = at; rec.hourCoins = 0; rec.hourTrades = 0; rec.lastMints = []; }
    rec.hourTrades++;
    if (buy && !rec.lastMints.includes(mint)) { rec.hourCoins++; rec.lastMints.push(mint); if (rec.lastMints.length > 50) rec.lastMints.shift(); }
    return rec.hourCoins > this.p.botCoinsPerHour || rec.hourTrades > this.p.botTradesPerHour;
  }

  /* ───────────── tape ───────────── */
  onTrade(token, ev, wrec, at) {
    const w = this.tracked.get(ev.user);
    if (w && this.noteTrade(this.rateOf(w.address), token.mint, ev.buy, at) && !w.tags.includes("bot")) {
      w.tags.push("bot");
      const changed = this.restatus(w);
      this.hooks.update?.(w, { bot: true, statusChanged: changed });
    }
    if (w && w.status !== "muted") {
      w.lastActiveAt = at;
      const sig = { at, address: w.address, label: w.label, side: ev.buy ? "buy" : "sell", mint: token.mint, symbol: token.symbol || "", sol: Math.round((ev.sol / 1e9) * 1e4) / 1e4, confidence: Math.round(w.confidence) };
      this.signals.push(sig);
      if (this.signals.length > 1000) this.signals.splice(0, 200);
      if (ev.buy) {
        token.smart.buys++;
        token.smart.trackedBuys++;
        if (w.source === "kolscan") token.smart.kolBuys++;
        if (!token.smart.wallets.includes(w.address) && token.smart.wallets.length < 10) token.smart.wallets.push(w.address);
        token.lastTrackedBuyAt = at;
        if (w.status === "trusted") token.lastTrustedBuy = { wallet: w.address, at, confidence: w.confidence };
        if (this.evals.length < 5000) this.evals.push({ addr: w.address, mint: token.mint, price: token.price, at });
      }
      // the tracker runs before the traders on the same event, so a trusted buy
      // is already visible to the copy lane (token.lastTrustedBuy) when they look
      this.hooks.signal?.(sig, w, token);
    }
    // a coin that "paid": credit its first buyers once
    if (!token.paid && token.seenFromCreate && token.openPrice > 0 && (token.price >= token.openPrice * this.p.paidMult || token.bondingPct >= this.p.paidBondingPct)) {
      token.paid = true;
      for (const e of token.early) this.credit(e.wallet, true, at);
    }
  }

  onDrop(token, at) {
    if (token.paid || !token.seenFromCreate) return;
    for (const e of token.early) this.credit(e.wallet, false, at);
  }

  credit(addr, hit, at) {
    let c = this.candidates.get(addr);
    if (!c) {
      if (this.candidates.size >= 20_000) this.candidates.delete(this.candidates.keys().next().value);
      c = { hits: 0, misses: 0, firstAt: at, lastAt: at };
      this.candidates.set(addr, c);
    }
    if (at - c.firstAt > this.p.candidateWindowH * 3.6e6) { c.hits = 0; c.misses = 0; c.firstAt = at; }
    if (hit) c.hits++; else c.misses++;
    c.lastAt = at;
    if (hit && !this.tracked.has(addr) && !this.botLike(addr, at) && c.hits >= this.p.promoteHits && c.hits / (c.hits + c.misses) >= this.p.promoteRate) {
      const w = this.track(addr, { source: "top_trader", tags: ["tape-early"], confidence: clamp(35 + c.hits * 5, 0, 65), at, note: `early in ${c.hits} coins that paid (${c.misses} that did not) in ${this.p.candidateWindowH}h` });
      w.hits = c.hits; w.misses = c.misses;
      this.reconfidence(w);
      this.restatus(w);
      this.hooks.promoted?.(w, c);
    }
  }

  noteBought(mint, at) { this.bought.set(mint, at); }

  /** Early-buyer candidates that turn up in too many launches are bots, not traders to copy. */
  botLike(addr, at) {
    const c = this.candidates.get(addr);
    if (!c) return false;
    const hours = Math.max(1 / 6, (at - c.firstAt) / 3.6e6);
    return (c.hits + c.misses) / hours > this.p.botCoinsPerHour;
  }

  tick(at, market) {
    if (at - this.lastEval >= 5000) { this.lastEval = at; this.evaluate(at, market); }
    if (at - this.lastScan >= this.p.topScanMin * 60_000) { this.lastScan = at; this.scanTopTraders(at, market); }
  }

  /** Settle tracked-wallet buys into hits and misses. */
  evaluate(at, market) {
    const keep = [];
    for (const e of this.evals) {
      const w = this.tracked.get(e.addr);
      if (!w) continue;
      const t = market.tokens.get(e.mint);
      const price = t ? t.price : 0;
      const age = at - e.at;
      let res = null;
      if (t && price >= e.price * this.p.hitMult) res = true;
      else if (!t || price <= e.price * this.p.missMult || age > this.p.evalWindowMin * 60_000) res = false;
      if (res === null) { keep.push(e); continue; }
      if (res) w.hits++; else w.misses++;
      this.reconfidence(w);
      const changed = this.restatus(w);
      this.hooks.update?.(w, { hit: res, mint: e.mint, statusChanged: changed });
    }
    this.evals = keep;
  }

  /** Top traders of coins we bought (tape estimate). The daemon adds market data on top. */
  scanTopTraders(at, market) {
    const since = at - 2 * 3.6e6;
    const found = [];
    for (const [mint, bAt] of this.bought) {
      if (bAt < since) { this.bought.delete(mint); continue; }
      const t = market.tokens.get(mint);
      if (!t) continue;
      for (const [addr, w] of t.wallets) {
        if (addr === t.creator || this.tracked.has(addr)) continue;
        const pnl = w.solOut - w.solIn + (w.tok / 1e6) * t.price;
        if (pnl >= this.p.topMinPnlSol && at - w.lastAt < this.p.topActiveH * 3.6e6) found.push({ addr, pnl, mint, sym: t.symbol });
      }
    }
    found.sort((a, b) => b.pnl - a.pnl);
    for (const f of found.slice(0, 5)) {
      const w = this.track(f.addr, { source: "top_trader", tags: ["tape-pnl"], confidence: 40, at, note: `+${f.pnl.toFixed(2)} SOL in $${f.sym || f.mint.slice(0, 4)} (tape)` });
      this.hooks.promoted?.(w, { pnl: f.pnl, mint: f.mint });
    }
    this.hooks.scan?.([...this.bought.keys()], at);
  }

  recentSignals(limit = 100) { return this.signals.slice(-limit).reverse(); }
  signalsFor(address, limit = 50) { return this.signals.filter((s) => s.address === address).slice(-limit).reverse(); }
}
