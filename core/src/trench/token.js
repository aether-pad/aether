/**
 * token.js — rolling per-mint state built from the tape.
 *
 * Two rings of buckets per token, both fixed-size Float64Arrays (no per-trade
 * allocation): 64 one-second buckets (the last minute) and 60 ten-second
 * buckets (the last ten minutes). Each bucket holds volume, buy volume, fees,
 * buy count, sell count, "new buyers" and the last/high price.
 *
 * Holder structure is estimated from the trades we saw: per-wallet net token
 * balance (transfers are invisible), creator activity, same-slot buy clusters
 * near launch (bundle estimate) and first-slot buyers (sniper estimate). These
 * are only defined when we saw the coin from its create event; otherwise they
 * stay undefined until the market data source fills them in.
 */
import { TOTAL_SUPPLY, TOKEN_UNIT, INITIAL_REAL_TOKENS } from "./decode.js";

const LAMPORTS = 1e9;
// ring layouts
const S1 = 64, S1F = 6; // vol, buyVol, fees, buys, sells, newBuyers(60s)
const S10 = 60, S10F = 9; // vol, buyVol, fees, buys, sells, newBuyers(300s), lastPrice, highPrice, lowPrice
const F_VOL = 0, F_BVOL = 1, F_FEES = 2, F_BUYS = 3, F_SELLS = 4, F_NEW = 5, F_LAST = 6, F_HIGH = 7, F_LOW = 8;

const MAX_WALLETS = 4000;
const BUNDLE_WINDOW_SLOTS = 12; // slots after create where same-slot clusters count as bundles
const BUNDLE_MIN_WALLETS = 3;
const SNIPER_SLOTS = 2;
const EARLY_BUYERS = 15;

export const W_BUNDLE = 1, W_SNIPER = 2;

export class TokenState {
  constructor(mint, at) {
    this.mint = mint;
    this.chain = "sol"; // "bsc" for Four.meme / Flap coins (amounts in BNB), set from the first event
    this.symbol = "";
    this.name = "";
    this.uri = undefined;
    this.image = undefined;
    this.description = undefined;
    this.socials = {};
    this.creator = "";
    this.createdAt = at; // best estimate (chain time of create, or first seen)
    this.firstSeenAt = at;
    this.seenFromCreate = false;
    this.createSlot = 0;
    this.supply = TOTAL_SUPPLY;
    this.mayhem = 0;
    this.pool = "pump";
    // curve
    this.vs = 0; this.vt = 0; this.rs = 0; this.rt = INITIAL_REAL_TOKENS;
    this.rt0 = INITIAL_REAL_TOKENS; // real tokens on the curve at launch (pump: 793.1M; Four.meme / Flap: 800M)
    this.price = 0; this.openPrice = 0; this.peakPrice = 0; this.firstMinHigh = 0;
    this.bondAt = {}; // bonding level (10, 20 … 90) → first time the curve got there
    this.ammPriceAt = 0; // last post-migration price update (PumpSwap, from a poller)
    this.trend = null; // { rank, interval, at } when a trending list carries this coin
    this.dexPaid = undefined; // true when a DEX Screener profile/ad was paid for (Market data / DEX Screener)
    this.fbps = 95; this.cbps = 30; this.xbps = 0;
    this.complete = false; this.completeAt = 0; this.migrated = false; this.migration = null;
    // totals
    this.volSol = 0; this.buyVolSol = 0; this.feesSol = 0; this.buys = 0; this.sells = 0;
    this.lastTradeAt = 0; this.lastTs = 0;
    // rings
    this.s1 = new Float64Array(S1 * S1F); this.s1Sec = 0;
    this.s10 = new Float64Array(S10 * S10F); this.s10Idx = 0;
    // holders
    this.wallets = new Map(); // addr -> {tok, solIn, solOut, firstAt, lastAt, lastBuyAt, buys, sells, entryPrice, flags}
    this.walletsCapped = false;
    this.devTok = 0; this.devBought = 0; this.devSold = false; this.devSoldTok = 0; this.devSoldSol = 0; this.devLastSellAt = 0;
    this.slotCur = 0; this.slotWallets = []; this.slotsSeen = 0;
    this.early = []; // [{wallet, at, price}]
    this.paid = false; // reached "this paid" for early-buyer credit
    // smart money
    this.smart = { buys: 0, kolBuys: 0, trackedBuys: 0, wallets: [] };
    this.lastTrackedBuyAt = 0; this.lastTrustedBuy = null; // {wallet, at, confidence}
    // narrative
    this.segments = ["other"]; this.hype = 0; this.story = undefined; this.narrativeSource = "keywords";
    this.x = undefined;
    // scoring outputs (filled by the scorer)
    this.score = 0; this.lane = "watch"; this.flags = []; this.reasons = [];
    this.gmgn = null; // Market data overrides when present
    this.enriched = { gmgn: false, x: false };
    // caches
    this._holdAt = -1; this._hold = null;
    this._sigAt = -1; this._sig = null;
    this.updatedAt = at;
    this.eyeAt = 0; // last "caught my eye" narration
    this.metaRequested = false;
  }

  /* ───────────── ring maintenance ───────────── */
  roll(at) {
    const sec = Math.floor(at / 1000);
    if (sec > this.s1Sec) {
      const gap = Math.min(S1, sec - this.s1Sec);
      for (let i = 1; i <= gap; i++) this.s1.fill(0, ((this.s1Sec + i) % S1) * S1F, ((this.s1Sec + i) % S1) * S1F + S1F);
      this.s1Sec = sec;
    }
    const idx = Math.floor(at / 10_000);
    if (idx > this.s10Idx) {
      const gap = Math.min(S10, idx - this.s10Idx);
      const carry = this.price;
      for (let i = 1; i <= gap; i++) {
        const o = ((this.s10Idx + i) % S10) * S10F;
        this.s10.fill(0, o, o + S10F);
        this.s10[o + F_LAST] = carry; // price carries forward through quiet buckets
        this.s10[o + F_HIGH] = carry;
        this.s10[o + F_LOW] = carry;
      }
      this.s10Idx = idx;
    }
  }
  sum1(f, secs, at) {
    this.roll(at);
    const n = Math.min(S1 - 1, secs);
    let t = 0;
    for (let i = 0; i < n; i++) t += this.s1[((this.s1Sec - i + S1 * 4) % S1) * S1F + f];
    return t;
  }
  /** Sum over 10 s buckets [from, to) counted back from now: sum10(f, 0, 6) = last 60 s. */
  sum10(f, from, to, at) {
    this.roll(at);
    let t = 0;
    for (let i = from; i < Math.min(to, S10); i++) t += this.s10[((this.s10Idx - i + S10 * 4) % S10) * S10F + f];
    return t;
  }
  /** Price `secs` ago (bucket close), falling back to the first price we saw. */
  priceAgo(secs, at) {
    this.roll(at);
    const back = Math.round(secs / 10);
    if (back >= S10 || at - secs * 1000 < this.firstSeenAt) return this.openPrice || this.price;
    const v = this.s10[((this.s10Idx - back + S10 * 4) % S10) * S10F + F_LAST];
    return v || this.openPrice || this.price;
  }

  /** Highest high / lowest low over 10 s buckets [from, to) counted back from now. */
  hiLo(from, to, at) {
    this.roll(at);
    let hi = 0, lo = Infinity;
    for (let i = from; i < Math.min(to, S10); i++) {
      const o = ((this.s10Idx - i + S10 * 4) % S10) * S10F;
      const h = this.s10[o + F_HIGH], l = this.s10[o + F_LOW];
      if (h > hi) hi = h;
      if (l > 0 && l < lo) lo = l;
    }
    return { hi, lo: lo === Infinity ? 0 : lo };
  }

  /* ───────────── events ───────────── */
  applyCreate(ev) {
    this.name = ev.name || this.name;
    this.symbol = ev.symbol || this.symbol;
    this.uri = ev.uri || this.uri;
    this.creator = ev.creator || ev.user || this.creator;
    this.createdAt = ev.ts ? ev.ts * 1000 : ev.at;
    this.seenFromCreate = true;
    this.createSlot = ev.slot || 0;
    this.slotCur = 0;
    if (ev.supply) this.supply = ev.supply;
    if (ev.rt0 > 0) this.rt0 = ev.rt0;
    if (!this.vs && ev.rt >= 0 && ev.chain) this.rt = ev.rt;
    this.mayhem = ev.mayhem || 0;
    if (!this.vs && ev.vs && ev.vt) { this.vs = ev.vs; this.vt = ev.vt; this.rt = ev.rt; this.price = (ev.vs / LAMPORTS) / (ev.vt / TOKEN_UNIT); this.openPrice = this.price; this.peakPrice = this.price; }
  }

  applyPumpPortal(ev) {
    if (!this.name && ev.name) this.name = ev.name;
    if (!this.symbol && ev.symbol) this.symbol = ev.symbol;
    if (!this.uri && ev.uri) this.uri = ev.uri;
    if (!this.creator && ev.creator) this.creator = ev.creator;
  }

  applyMeta(ev) {
    if (ev.image) this.image = ev.image;
    if (ev.description) this.description = ev.description;
    const s = {};
    if (ev.twitter) s.twitter = ev.twitter;
    if (ev.telegram) s.telegram = ev.telegram;
    if (ev.website) s.website = ev.website;
    this.socials = s;
  }

  /** Apply one trade. Returns the wallet record (for the tracker). */
  applyTrade(ev) {
    const at = ev.at;
    this.roll(at);
    const sol = ev.sol / LAMPORTS;
    const fees = (ev.fee + ev.cfee + (ev.xfee || 0)) / LAMPORTS;
    this.vs = ev.vs; this.vt = ev.vt; this.rs = ev.rs; this.rt = ev.rt;
    if (ev.rt0 > 0) this.rt0 = ev.rt0;
    this.price = ev.vt > 0 ? (ev.vs / LAMPORTS) / (ev.vt / TOKEN_UNIT) : this.price;
    if (!this.openPrice) this.openPrice = this.price;
    if (this.price > this.peakPrice) this.peakPrice = this.price;
    this.fbps = ev.fbps ?? this.fbps; this.cbps = ev.cbps ?? this.cbps;
    this.xbps = ev.sol > 0 && ev.xfee ? Math.round((ev.xfee / ev.sol) * 10000) : 0;
    if (!this.creator && ev.creator) this.creator = ev.creator;
    this.mayhem = ev.mayhem ?? this.mayhem;
    this.volSol += sol; this.feesSol += fees;
    this.lastTradeAt = at; this.lastTs = ev.ts || this.lastTs; this.updatedAt = at;

    const o1 = (this.s1Sec % S1) * S1F, o10 = (this.s10Idx % S10) * S10F;
    this.s1[o1 + F_VOL] += sol; this.s10[o10 + F_VOL] += sol;
    this.s1[o1 + F_FEES] += fees; this.s10[o10 + F_FEES] += fees;
    this.s10[o10 + F_LAST] = this.price;
    if (this.price > this.s10[o10 + F_HIGH]) this.s10[o10 + F_HIGH] = this.price;
    if (!this.s10[o10 + F_LOW] || this.price < this.s10[o10 + F_LOW]) this.s10[o10 + F_LOW] = this.price;
    // the launch candle: the highest price of the coin's first minute (only when we saw the create)
    if (this.seenFromCreate && at - this.createdAt <= 60_000 && this.price > this.firstMinHigh) this.firstMinHigh = this.price;

    let w = this.wallets.get(ev.user);
    if (!w && !this.walletsCapped) {
      if (this.wallets.size >= MAX_WALLETS) this.walletsCapped = true;
      else { w = { tok: 0, solIn: 0, solOut: 0, firstAt: at, lastAt: at, lastBuyAt: 0, buys: 0, sells: 0, entryPrice: 0, flags: 0 }; this.wallets.set(ev.user, w); }
    }
    const isDev = ev.user === this.creator;
    if (ev.buy) {
      this.buys++; this.buyVolSol += sol;
      this.s1[o1 + F_BVOL] += sol; this.s10[o10 + F_BVOL] += sol;
      this.s1[o1 + F_BUYS] += 1; this.s10[o10 + F_BUYS] += 1;
      const prev = w ? w.lastBuyAt : 0;
      if (!prev || at - prev > 60_000) this.s1[o1 + F_NEW] += 1;
      if (!prev || at - prev > 300_000) this.s10[o10 + F_NEW] += 1;
      if (w) {
        if (!w.entryPrice) w.entryPrice = this.price;
        w.tok += ev.tok; w.solIn += sol; w.buys++; w.lastBuyAt = at; w.lastAt = at;
      }
      if (isDev) this.devBought += ev.tok;
      // launch structure: only meaningful when we saw the create
      if (this.seenFromCreate && ev.slot && this.createSlot && w) {
        const rel = ev.slot - this.createSlot;
        if (rel >= 0 && rel < SNIPER_SLOTS && !isDev) w.flags |= W_SNIPER;
        if (rel >= 0 && rel <= BUNDLE_WINDOW_SLOTS) {
          if (ev.slot !== this.slotCur) { this.closeSlot(); this.slotCur = ev.slot; }
          if (!this.slotWallets.includes(ev.user)) this.slotWallets.push(ev.user);
        } else if (this.slotWallets.length) this.closeSlot();
      }
      if (!isDev && this.early.length < EARLY_BUYERS && at - this.createdAt < 120_000) this.early.push({ wallet: ev.user, at, price: this.price });
    } else {
      this.sells++;
      this.s1[o1 + F_SELLS] += 1; this.s10[o10 + F_SELLS] += 1;
      if (w) { w.tok = Math.max(0, w.tok - ev.tok); w.solOut += sol; w.sells++; w.lastAt = at; }
      if (isDev) { this.devSold = true; this.devSoldTok += ev.tok; this.devSoldSol += sol; this.devLastSellAt = at; }
    }
    if (isDev && w) this.devTok = w.tok;
    const lvl = Math.floor(this.bondingPct / 10) * 10;
    for (let l = lvl; l >= 10 && !this.bondAt[l]; l -= 10) this.bondAt[l] = at;
    this._sigAt = -1;
    return w;
  }

  closeSlot() {
    if (this.slotWallets.length >= BUNDLE_MIN_WALLETS) {
      for (const a of this.slotWallets) { const w = this.wallets.get(a); if (w) w.flags |= W_BUNDLE; }
    }
    this.slotWallets.length = 0;
  }

  applyComplete(ev) { this.complete = true; this.completeAt = ev.at; this.rt = 0; this._sigAt = -1; }
  applyMigrate(ev) {
    this.complete = true; this.migrated = true; this.pool = ev.chain === "bsc" ? ev.venue || "pancake" : "pump-amm";
    this.migration = { at: ev.at, pool: ev.pool, sol: ev.sol / LAMPORTS, tok: ev.tok / TOKEN_UNIT };
    this._sigAt = -1;
  }

  /** A PumpSwap price after migration (polled; the curve tape no longer sees trades). */
  applyAmmPrice(ev) {
    if (!(ev.priceSol > 0)) return;
    this.roll(ev.at);
    this.price = ev.priceSol;
    if (this.price > this.peakPrice) this.peakPrice = this.price;
    const o10 = (this.s10Idx % S10) * S10F;
    this.s10[o10 + F_LAST] = this.price;
    if (this.price > this.s10[o10 + F_HIGH]) this.s10[o10 + F_HIGH] = this.price;
    if (!this.s10[o10 + F_LOW] || this.price < this.s10[o10 + F_LOW]) this.s10[o10 + F_LOW] = this.price;
    this.ammPriceAt = ev.at; this.updatedAt = ev.at;
    if (ev.volM5Sol >= 0) this.ammVolM5 = ev.volM5Sol;
    this._sigAt = -1;
  }

  /* ───────────── derived ───────────── */
  get bondingPct() { return Math.max(0, Math.min(100, 100 * (1 - this.rt / (this.rt0 || INITIAL_REAL_TOKENS)))); }
  get mcapSol() { return this.price * (this.supply / TOKEN_UNIT); }
  /** Fee rate a trade pays on this curve right now, in basis points (protocol + creator + extra legs). */
  get feeBps() { return (this.fbps || 0) + (this.cbps || 0) + (this.xbps || 0); }

  /** Holder estimates from the tape, cached for 2 s. Undefined fields mean "no data". */
  holders(at) {
    if (this._hold && at - this._holdAt < 2000) return this._hold;
    if (this.slotWallets.length && at - this.createdAt > 15_000) this.closeSlot();
    const out = { devPct: undefined, top10Pct: undefined, bundlePct: undefined, sniperPct: undefined, holders: 0 };
    if (this.seenFromCreate && !this.walletsCapped) {
      const top = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
      let bundle = 0, sniper = 0, holders = 0;
      for (const w of this.wallets.values()) {
        if (w.tok <= 0) continue;
        holders++;
        if (w.flags & W_BUNDLE) bundle += w.tok;
        if (w.flags & W_SNIPER) sniper += w.tok;
        if (w.tok > top[9]) { let i = 9; while (i > 0 && top[i - 1] < w.tok) { top[i] = top[i - 1]; i--; } top[i] = w.tok; }
      }
      const s = this.supply;
      out.devPct = (this.devTok / s) * 100;
      out.top10Pct = (top.reduce((a, b) => a + b, 0) / s) * 100;
      out.bundlePct = (bundle / s) * 100;
      out.sniperPct = (sniper / s) * 100;
      out.holders = holders;
    }
    const g = this.gmgn;
    if (g) for (const k of ["devPct", "top10Pct", "bundlePct", "sniperPct"]) if (typeof g[k] === "number") out[k] = g[k];
    this._hold = out; this._holdAt = at;
    return out;
  }

  /**
   * The last half minute against the half minute before it, from the 10 s
   * candles and the 1 s ring: is the price making a higher low, is it pulling
   * back from its recent high, are buyers in control right now.
   */
  shortSignals(at) {
    const p10 = this.priceAgo(10, at), p30 = this.priceAgo(30, at);
    const recent = this.hiLo(0, 3, at), prior = this.hiLo(3, 6, at), m1 = this.hiLo(0, 6, at), box = this.hiLo(1, 4, at);
    const b10 = this.sum1(F_BUYS, 10, at), s10 = this.sum1(F_SELLS, 10, at);
    const v10 = this.sum1(F_VOL, 10, at), bv10 = this.sum1(F_BVOL, 10, at);
    return {
      chg10: p10 > 0 ? (this.price / p10 - 1) * 100 : 0,
      chg30: p30 > 0 ? (this.price / p30 - 1) * 100 : 0,
      hiM1: m1.hi, loM1: m1.lo,
      pullbackPct: m1.hi > 0 ? (1 - this.price / m1.hi) * 100 : 0,
      higherLow: recent.lo > 0 && prior.lo > 0 && recent.lo > prior.lo,
      rangePct30: recent.lo > 0 ? (recent.hi / recent.lo - 1) * 100 : 0,
      priorHi30: prior.hi,
      // the 30 s box before the current 10 s candle: a tight box then a break above it is a continuation
      boxHi: box.hi, boxPct: box.lo > 0 ? (box.hi / box.lo - 1) * 100 : 0,
      boxTrades: this.sum10(F_BUYS, 1, 4, at) + this.sum10(F_SELLS, 1, 4, at),
      buyRatio10: b10 + s10 ? b10 / (b10 + s10) : 0.5,
      netVol10: bv10 - (v10 - bv10),
      trades10: b10 + s10,
    };
  }

  /**
   * Market signals at time `at` (cached per clock tick). All SOL values in SOL.
   * The object is rebuilt only when a trade landed or the clock moved ≥ 250 ms.
   */
  signals(at) {
    if (this._sig && this._sigAt >= 0 && at - this._sigAt < 250) return this._sig;
    const volM1 = this.sum1(F_VOL, 60, at);
    const volM5 = this.sum10(F_VOL, 0, 30, at);
    const buysM1 = this.sum1(F_BUYS, 60, at), sellsM1 = this.sum1(F_SELLS, 60, at);
    const buysM5 = this.sum10(F_BUYS, 0, 30, at), sellsM5 = this.sum10(F_SELLS, 0, 30, at);
    const bvolM1 = this.sum1(F_BVOL, 60, at);
    const feesM1 = this.sum1(F_FEES, 60, at);
    const feesM5 = this.sum10(F_FEES, 0, 30, at);
    const feesPrev = this.sum10(F_FEES, 6, 18, at) / 2; // per-minute fee rate 3 min → 1 min ago
    const vol3 = this.sum10(F_VOL, 0, 18, at) / 3; // per minute, last 3 min
    const volBase = this.sum10(F_VOL, 18, 48, at) / 5; // per minute, the 5 min before that
    const ageSec = (at - this.createdAt) / 1000;
    const p60 = this.priceAgo(60, at), p300 = this.priceAgo(300, at);
    const eps = 0.002;
    const h = this.holders(at);
    const sig = {
      ageSec,
      ageKnown: this.seenFromCreate,
      mcapSol: this.mcapSol,
      bondingPct: this.bondingPct,
      priceSol: this.price,
      volM1, volM5, volTotal: this.volSol,
      buysM1, sellsM1, buysM5, sellsM5,
      buyRatioM1: buysM1 + sellsM1 ? buysM1 / (buysM1 + sellsM1) : 0.5,
      netM1: bvolM1 - (volM1 - bvolM1),
      buyersM1: this.sum1(F_NEW, 60, at),
      buyersM5: this.sum10(F_NEW, 0, 30, at),
      uniq: this.wallets.size,
      feesTotal: this.feesSol, feesM1, feesM5,
      // fee velocity: last minute vs the per-minute rate in the two minutes before it
      feeGrowth: Math.min(10, (feesM1 + eps) / (feesPrev + eps)),
      feeRatePct: this.volSol > 0 ? (this.feesSol / this.volSol) * 100 : 0,
      feeToMcapPct: this.mcapSol > 0 ? (this.feesSol / this.mcapSol) * 100 : 0,
      chgM1: p60 > 0 ? (this.price / p60 - 1) * 100 : 0,
      chgM5: p300 > 0 ? (this.price / p300 - 1) * 100 : 0,
      fromPeakPct: this.peakPrice > 0 ? (this.price / this.peakPrice - 1) * 100 : 0,
      volSpike: Math.min(20, (vol3 + 0.05) / (volBase + 0.05)),
      vol3PerMin: vol3,
      volAccel: Math.min(20, (volM1 + 0.05) / (volM5 / 5 + 0.05)),
      lastTradeAgoSec: this.lastTradeAt ? (at - this.lastTradeAt) / 1000 : 1e9,
      devPct: h.devPct, top10Pct: h.top10Pct, bundlePct: h.bundlePct, sniperPct: h.sniperPct,
      devSold: this.seenFromCreate ? this.devSold : undefined,
      devSoldPct: this.devBought > 0 ? (this.devSoldTok / this.devBought) * 100 : 0,
      smartBuys: this.smart.buys, trackedBuys: this.smart.trackedBuys, kolBuys: this.smart.kolBuys,
      trustedRecent: !!(this.lastTrustedBuy && at - this.lastTrustedBuy.at < 60_000),
      hype: this.hype,
      ...this.shortSignals(at),
      firstHoldPct: this.firstMinHigh > this.openPrice && this.openPrice > 0 ? ((this.price - this.openPrice) / (this.firstMinHigh - this.openPrice)) * 100 : undefined,
      // seconds since the curve first reached the bonding level `bondLevel` (set by the caller's params)
      bondAt: this.bondAt,
      trendRank: this.trend && at - this.trend.at < 120_000 ? this.trend.rank : 0,
      dexPaid: this.dexPaid,
      hasSocials: !!(this.socials.twitter || this.socials.telegram || this.socials.website),
      complete: this.complete,
    };
    this._sig = sig; this._sigAt = at;
    return sig;
  }
}
