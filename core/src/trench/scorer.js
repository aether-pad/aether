/**
 * scorer.js — the millisecond entry read. Pure functions over a token's
 * signals (token.js) and a strategy's params (strategies.js). No I/O.
 *
 *   flagsOf(sig, p)            → string[]
 *   parabolicLimit(sig, p)     → number (the 1-minute price-change limit in force)
 *   scoreOf(sig, p, flags)     → { score, parts }
 *   laneOf(sig, p)             → Lane
 *   guards(sig, lane, p, ctx)  → { ok, failed: string[] }
 *   evaluate(token, at, p, x)  → { score, lane, flags, reasons, guards, signals }
 */

const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
const ramp = (x, lo, hi) => clamp((x - lo) / (hi - lo), 0, 1);
const lramp = (x, lo, hi) => (x <= lo ? 0 : x >= hi ? 1 : Math.log(x / lo) / Math.log(hi / lo));
const known = (v) => typeof v === "number" && Number.isFinite(v);

/** A price run on fees that are not keeping up: a few wallets walking it up. */
export function feesStalling(sig, p) {
  return sig.chgM1 >= p.stallPricePct && (sig.feeGrowth < p.stallMaxGrowth || sig.buyersM1 <= p.stallMaxBuyersM1);
}

/** The 1-minute price-change limit in force: the higher one only while fees are climbing fast. */
export function parabolicLimit(sig, p) {
  if (p.parabolicFastPct > p.maxParabolicPct && sig.feesM1 >= p.parabolicFastFeesM1Sol && sig.feeGrowth >= p.parabolicFastGrowth) return p.parabolicFastPct;
  return p.maxParabolicPct;
}

export function flagsOf(sig, p) {
  const f = [];
  if (feesStalling(sig, p)) f.push("FEES_STALL");
  if (sig.devSold) f.push("DEV_SOLD");
  if (known(sig.bundlePct) && sig.bundlePct >= 30) f.push("BUNDLE_HIGH");
  if (known(sig.devPct) && sig.devPct >= 15) f.push("DEV_HIGH");
  if (known(sig.top10Pct) && sig.top10Pct >= 50) f.push("TOP10_HIGH");
  if (known(sig.sniperPct) && sig.sniperPct >= 20) f.push("SNIPERS");
  if (!sig.hasSocials) f.push("NO_SOCIALS");
  if (sig.chgM1 >= parabolicLimit(sig, p)) f.push("PARABOLIC");
  if (sig.lastTradeAgoSec > 60) f.push("QUIET");
  if (sig.feesTotal >= p.feeTier2Sol) f.push("FEES_4SOL");
  else if (sig.feesTotal >= p.feeTier1Sol) f.push("FEES_1SOL");
  if (sig.bondingPct >= 80) f.push("NEAR_BOND");
  if (sig.trustedRecent) f.push("SMART_IN");
  if (sig.complete) f.push("COMPLETE");
  return f;
}

/** Composite 0–100 score. `parts` explains it (shown as reasons). */
export function scoreOf(sig, p, flags) {
  const u = p.unit || 1; // BNB per SOL on BSC (chain/index.js); 1 on Solana
  const activity = 25 * (0.6 * lramp(sig.volM1, 0.2 * u, 15 * u) + 0.4 * ramp(sig.buyersM5, 3, 40));
  const fees = 25 * (0.5 * lramp(sig.feesTotal, 0.05 * u, p.feeTier2Sol * 2) + 0.5 * ramp(sig.feeGrowth, 0.7, 2));
  let flow = 20 * (0.6 * ramp(sig.buyRatioM1, 0.45, 0.8) + 0.4 * ramp(sig.chgM1, -5, 30));
  if (flags.includes("PARABOLIC")) flow -= 10;
  const smart = Math.min(15, 6 * sig.trackedBuys + 4 * sig.kolBuys + 3 * sig.smartBuys + (sig.trustedRecent ? 6 : 0));
  const story = 15 * clamp(sig.hype / 100, 0, 1) * p.hypeWeight;
  // on the market data source's 1m/5m trending list: rank 1 earns the full weight, rank 50 a fifth of it
  const trend = p.trendWeight > 0 && sig.trendRank > 0 ? p.trendWeight * clamp(1.2 - sig.trendRank / 50, 0.2, 1) : 0;
  let risk = 0;
  if (known(sig.bundlePct) && sig.bundlePct > 20) risk += (sig.bundlePct - 20) * 0.4;
  if (known(sig.devPct) && sig.devPct > 10) risk += (sig.devPct - 10) * 1;
  if (known(sig.top10Pct) && sig.top10Pct > 35) risk += (sig.top10Pct - 35) * 0.5;
  if (known(sig.sniperPct) && sig.sniperPct > 20) risk += (sig.sniperPct - 20) * 0.3;
  if (sig.devSold && sig.ageSec < 600) risk += 10;
  // a strong story buys tolerance ("some coins get to 60% bundlers and still do 30x")
  risk = Math.min(40, risk) * p.riskWeight * (1 - 0.4 * clamp(sig.hype / 100, 0, 1));
  let penalty = 0;
  if (flags.includes("FEES_STALL")) penalty += 15;
  if (flags.includes("NO_SOCIALS")) penalty += 3;
  if (flags.includes("QUIET")) penalty += 10;
  const score = clamp(activity + fees + flow + smart + story + trend - risk - penalty, 0, 100);
  return { score, parts: { activity, fees, flow, smart, story, trend, risk, penalty } };
}

export function laneOf(sig, p) {
  if (sig.trustedRecent) return "copy";
  if (sig.bondingPct >= p.bondingMinPct && sig.feesTotal >= p.feeTier1Sol && sig.feeGrowth >= 0.9) return "bonding";
  if (sig.ageKnown && sig.ageSec <= p.freshMaxAgeSec) return "fresh";
  if ((sig.volSpike >= 1.5 || sig.volAccel >= 1.5) && sig.buyersM5 >= 10) return "momentum";
  return "watch";
}

export function entryThreshold(lane, p) {
  return lane === "fresh" ? p.entryFresh : lane === "momentum" ? p.entryMomentum : lane === "bonding" ? p.entryBonding : lane === "copy" ? p.entryCopy : Infinity;
}

/**
 * Guards a strategy applies before entering. `x.impactPct` is our own price
 * impact at the intended size. Returns every failed guard (most important first).
 */
export function guards(sig, lane, p, x = {}) {
  const failed = [];
  // fee guard (owner): total past the lane's tier, and growing
  const minFees = lane === "bonding" ? p.bondingMinFeesSol ?? p.feeTier2Sol : lane === "momentum" ? p.feeTier1Sol : lane === "copy" ? p.copyMinFeesSol : p.freshMinFeesSol;
  if (sig.feesTotal < minFees) failed.push(`fees ${sig.feesTotal.toFixed(p.unit < 1 ? 3 : 2)} < ${+minFees.toFixed(4)} ${p.unitName || "SOL"}`);
  if (sig.ageSec >= 60 && sig.feeGrowth < p.minFeeGrowth) failed.push(`fee growth ${sig.feeGrowth.toFixed(2)} < ${p.minFeeGrowth}`);
  if (sig.ageSec < 60 && sig.feesM1 <= 0) failed.push("no fees yet");
  if (feesStalling(sig, p)) failed.push("price running on stalled fees");
  // market
  if (sig.complete) failed.push("curve complete");
  if (lane === "bonding" && p.bondingCrossSec > 0) {
    const first = sig.bondAt?.[Math.floor(p.bondingMinPct / 10) * 10];
    if (!first || x.at - first > p.bondingCrossSec * 1000) failed.push(`reached ${p.bondingMinPct}% more than ${p.bondingCrossSec} s ago`);
  }
  if (sig.bondingPct >= p.maxBondingPct) failed.push(`bonding ${sig.bondingPct.toFixed(0)}% too close to migration`);
  if (sig.mcapSol < p.minMcapSol) failed.push(`mcap ${sig.mcapSol.toFixed(p.unit < 1 ? 1 : 0)} < ${+p.minMcapSol.toFixed(2)} ${p.unitName || "SOL"}`);
  if (sig.mcapSol > p.maxMcapSol) failed.push(`mcap ${sig.mcapSol.toFixed(p.unit < 1 ? 1 : 0)} > ${+p.maxMcapSol.toFixed(2)} ${p.unitName || "SOL"}`);
  if (sig.lastTradeAgoSec > p.maxIdleSec) failed.push("no recent trades");
  if (sig.buyersM5 < p.minBuyersM5 && lane !== "copy") failed.push(`buyers ${sig.buyersM5} < ${p.minBuyersM5}`);
  if (sig.chgM1 >= parabolicLimit(sig, p) && !x.confirmed && !x.trigger) failed.push(`parabolic +${sig.chgM1.toFixed(0)}%/1m`);
  // chasing: the trades that lost most were bought after the coin was already far up in its last minute
  if (p.maxChaseM1Pct > 0 && sig.chgM1 > p.maxChaseM1Pct && !x.confirmed) failed.push(`already +${sig.chgM1.toFixed(0)}% in 1m (chase limit ${p.maxChaseM1Pct}%)`);
  // "the first candle should hold half": a launch that gave back most of its first-minute rise
  if (p.minFirstHoldPct > 0 && known(sig.firstHoldPct) && sig.ageSec > 60 && sig.firstHoldPct < p.minFirstHoldPct) failed.push(`launch candle held ${Math.max(0, sig.firstHoldPct).toFixed(0)}% < ${p.minFirstHoldPct}%`);
  // holder quality caps (0 = off)
  if (p.maxBundlePct > 0 && known(sig.bundlePct) && sig.bundlePct > p.maxBundlePct) failed.push(`bundles ${sig.bundlePct.toFixed(0)}% > ${p.maxBundlePct}%`);
  if (p.maxSniperPct > 0 && known(sig.sniperPct) && sig.sniperPct > p.maxSniperPct) failed.push(`snipers ${sig.sniperPct.toFixed(0)}% > ${p.maxSniperPct}%`);
  if (p.maxTop10Pct > 0 && known(sig.top10Pct) && sig.top10Pct > p.maxTop10Pct) failed.push(`top 10 ${sig.top10Pct.toFixed(0)}% > ${p.maxTop10Pct}%`);
  if (p.skipDevSold && sig.devSold && sig.ageSec < 600) failed.push("dev sold");
  if (known(x.impactPct) && x.impactPct > p.maxImpactPct) failed.push(`impact ${x.impactPct.toFixed(1)}% > ${p.maxImpactPct}%`);
  if (lane === "fresh" && !sig.ageKnown) failed.push("age unknown (created before we watched)");
  if (lane === "fresh" && sig.ageSec > p.freshMaxAgeSec + (x.ageGraceSec || 0)) failed.push("too old for fresh");
  if (known(p.dipMinPct) && p.dipMinPct > 0) {
    const dip = -sig.fromPeakPct;
    if (dip < p.dipMinPct || dip > (p.dipMaxPct || 100)) failed.push(`not a ${p.dipMinPct}–${p.dipMaxPct}% dip (${dip.toFixed(0)}%)`);
    if (sig.buyRatioM1 < 0.5) failed.push("sellers still in control");
  }
  // risk vetoes (strict strategies only)
  if (p.riskVeto) {
    if (known(sig.bundlePct) && sig.bundlePct > p.vetoBundlePct) failed.push(`bundles ${sig.bundlePct.toFixed(0)}%`);
    if (known(sig.devPct) && sig.devPct > p.vetoDevPct) failed.push(`dev holds ${sig.devPct.toFixed(0)}%`);
    if (known(sig.top10Pct) && sig.top10Pct > p.vetoTop10Pct) failed.push(`top10 ${sig.top10Pct.toFixed(0)}%`);
    if (p.vetoDevSold && sig.devSold) failed.push("dev sold");
    if (!sig.ageKnown) failed.push("holder data unknown");
  }
  if (p.requireSocials && !sig.hasSocials) failed.push("no socials");
  return { ok: failed.length === 0, failed };
}

/** Short reasons, most important first, from the score parts and signals. */
export function reasonsOf(sig, parts, lane, unit = "SOL", u = 1) {
  const r = [];
  r.push(`${lane} lane`);
  if (sig.feesTotal >= 0.01 * u) r.push(`fees ${sig.feesTotal.toFixed(u < 1 ? 3 : 2)} ${unit} ×${sig.feeGrowth.toFixed(1)}`);
  if (sig.volM1 > 0) r.push(`vol ${sig.volM1.toFixed(u < 1 ? 2 : 1)} ${unit}/1m`);
  if (sig.buyersM5) r.push(`${sig.buyersM5} new buyers/5m`);
  if (sig.trustedRecent) r.push("trusted wallet bought");
  else if (sig.trackedBuys) r.push(`${sig.trackedBuys} tracked buys`);
  if (sig.hype >= 50) r.push(`hype ${Math.round(sig.hype)}`);
  if (sig.trendRank > 0) r.push(`Trending #${sig.trendRank}`);
  if (sig.bondingPct >= 50) r.push(`bonding ${sig.bondingPct.toFixed(0)}%`);
  if (parts.risk >= 5) r.push(`risk −${parts.risk.toFixed(0)}`);
  return r.slice(0, 6);
}

/** One call for the engine: score, lane, flags, reasons for a token at `at` under params `p`. */
export function evaluate(token, at, p) {
  const sig = token.signals(at);
  const flags = flagsOf(sig, p);
  const { score, parts } = scoreOf(sig, p, flags);
  const lane = laneOf(sig, p);
  return { sig, flags, score, parts, lane, reasons: reasonsOf(sig, parts, lane, p.unitName, p.unit) };
}

/** The numeric subset of signals filed with a decision (Decision.signals). */
export function decisionSignals(sig, extra = {}) {
  const pick = ["ageSec", "mcapSol", "bondingPct", "volM1", "volM5", "buyersM5", "buyRatioM1", "feesTotal", "feesM1", "feeGrowth", "chgM1", "volSpike", "devPct", "top10Pct", "bundlePct", "sniperPct", "hype", "trackedBuys", "chg10", "chg30", "pullbackPct", "buyRatio10", "rangePct30", "firstHoldPct", "trendRank"];
  const out = {};
  for (const k of pick) { const v = sig[k]; if (known(v)) out[k] = Math.round(v * 1000) / 1000; }
  if (typeof sig.devSold === "boolean") out.devSold = sig.devSold;
  if (typeof sig.higherLow === "boolean") out.higherLow = sig.higherLow;
  if (typeof sig.dexPaid === "boolean") out.dexPaid = sig.dexPaid;
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) out[k] = typeof v === "number" ? Math.round(v * 1000) / 1000 : v;
  return out;
}
