/**
 * strategies.js — named parameter sets over the same engine. Every number the
 * scorer, guards, sizing, fill model and exits use lives here, so the desktop
 * settings panel and the sim lab can change it (config namespace "trench",
 * key `strategies`, merged over these defaults).
 *
 * The owner's rules are the BASE: −10% hard stop, 25% clip on a volume spike
 * while in profit, then a 20-minute runner with a +10% floor, 10% of equity per
 * buy from 1 SOL, $100k goal ladder, fee tiers 1 and 4 SOL. Variants change
 * which lanes they trade and how strict the guards are; none of them change
 * the owner's exit rules except where a variant name says so (fresh_scalper
 * adds a take-profit on top of them).
 */

export const BASE = {
  // lanes this strategy may enter
  lanes: "fresh,momentum,bonding,copy",
  // sizing and goal (owner)
  startSol: 1,
  sizePct: 10,
  minOrderSol: 0.01,
  maxOpen: 5,
  goalUsd: 100_000,
  // entry thresholds per lane (score 0–100)
  // Set from the score's range before any tape result was seen: a busy, clean
  // coin with no smart money and middling hype scores ~50–60 of 100.
  entryFresh: 50,
  entryMomentum: 52,
  entryBonding: 48,
  entryCopy: 40,
  watchScore: 35,
  // fee guard (owner: "fees must be growing"; tiers 1 and 4 SOL)
  feeTier1Sol: 1,
  feeTier2Sol: 4,
  freshMinFeesSol: 0.15,
  // fees a bonding-lane coin needs (the owner's 4 SOL tier unless a strategy says otherwise)
  bondingMinFeesSol: 4,
  // bonding lane: only within this many seconds of the curve first reaching bondingMinPct (0 = any time)
  bondingCrossSec: 0,
  copyMinFeesSol: 0.2,
  minFeeGrowth: 1.0,
  // a price run on stalled fees = walked up by a few wallets
  stallPricePct: 20,
  stallMaxGrowth: 0.8,
  stallMaxBuyersM1: 3,
  // market guards
  freshMaxAgeSec: 300,
  bondingMinPct: 60,
  maxBondingPct: 93,
  minMcapSol: 20,
  maxMcapSol: 420,
  maxImpactPct: 6,
  maxIdleSec: 20,
  minBuyersM5: 5,
  maxParabolicPct: 150,
  // a higher steepness limit that applies only while fees are climbing fast:
  // at least parabolicFastFeesM1Sol of fees in the last minute, growing by
  // parabolicFastGrowth or more (0 = no exception, maxParabolicPct always applies)
  parabolicFastPct: 0,
  parabolicFastFeesM1Sol: 1,
  parabolicFastGrowth: 1.5,
  reentryCooldownSec: 600,
  // risk inputs: penalties by default ("not automatic vetoes"); strict sets riskVeto
  riskWeight: 1,
  riskVeto: false,
  vetoBundlePct: 25,
  vetoDevPct: 10,
  vetoTop10Pct: 45,
  vetoDevSold: true,
  requireSocials: false,
  // narrative
  hypeWeight: 1,
  // exits (owner)
  stopPct: 10,
  clipPct: 25,
  clipMinPnlPct: 0,
  spikeMult: 2,
  spikeMinSolPerMin: 1,
  runnerMin: 20,
  floorPct: 10,
  probeSec: 20,
  takeProfitPct: 0, // 0 = none (owner rules have no fixed TP)
  feeStallSec: 45,
  feeStallMinHoldSec: 40,
  holdMinFeeGrowth: 0.5,
  devDumpPct: 30,
  deadSec: 90,
  maxHoldMin: 30,
  rotate: true,
  rotateFlatPct: 5,
  rotateMinHoldSec: 90,
  rotateEdge: 15,
  // copy trading
  copyMinConfidence: 70,
  // dip entries (dip_buyer): 0 = off
  dipMinPct: 0,
  dipMaxPct: 0,
  // ── entries (2026-11-15, from 605 paper trades: half the buys never traded higher) ──
  // "chase" buys the moment a coin qualifies; "confirm" arms it and buys only on a
  // pullback that turns up (higher low, buyers back in control) or on a breakout
  // from a tight range, within confirmWindowSec.
  entryMode: "chase",
  confirmWindowSec: 120,
  confirmPullbackPct: 8,
  confirmMaxDipPct: 35,
  confirmRangePct: 6,
  confirmBuyRatio: 0.55,
  confirmSlack: 10,
  // never buy a coin already up this much in the last minute (0 = no limit)
  maxChaseM1Pct: 0,
  // the launch candle must keep this share of its rise ("first candle holds half"); 0 = off
  minFirstHoldPct: 0,
  // holder quality caps (percent of supply; 0 = off). Penalties stay in the score either way.
  maxBundlePct: 0,
  maxSniperPct: 0,
  maxTop10Pct: 0,
  // skip coins whose dev already sold (the owner: a dev selling the first pump is normal, so off by default)
  skipDevSold: false,
  // Market data trending: score points for a coin on the 1m/5m trending list (0 = ignore)
  trendWeight: 0,
  // ── sizing: a probe first, the rest only when the trade proves itself ──
  probeFrac: 1,
  addAtPct: 8,
  addMinSec: 8,
  addMaxSec: 90,
  // ── exits ──
  // profit locks "peak:floor,…": once PnL has peaked past `peak`%, sell if it falls back to `floor`%
  lockLadder: "",
  // thesis break: down this much (%) with sellers in control over the last 10 s → out before the hard stop (0 = off)
  breakExitPct: 0,
  breakBuyRatio: 0.35,
  // market-cap milestones in USD "mcap:sellPct,…" — sell that share of what is left the first time the coin gets there
  milestones: "",
  // share of the position kept through migration (needs a PumpSwap price source; otherwise all is sold)
  migrateKeepPct: 0,
  // a paid DEX Screener profile/ad buys this many extra seconds before fee-stall and dead-coin exits
  dexPaidHoldSec: 0,
  // memory recall adjustment cap (score points)
  recallMaxAdj: 8,
  // fill model
  latencyMs: 600,
  addFeedLag: true,
  maxFeedLagMs: 8000,
  // no new entries while the feed is this far behind the chain (0 = no limit)
  maxEntryLagMs: 4000,
  buySlippagePct: 15,
  sellSlippagePct: 35,
  priorityFeeSol: 0.0003,
  tipSol: 0.0005,
  baseFeeSol: 0.000005,
  failRate: 0.03,
};

export const STRATEGIES = {
  balanced: {
    name: "Balanced",
    description: "All lanes, the owner's rules as stated, moderate guards. Fees must be growing; risk inputs are penalties, not vetoes.",
    params: {},
  },
  fresh_scalper: {
    name: "Fresh scalper",
    description: "First 3 minutes only, small fee floor, fast in and out: +40% take-profit on top of the owner's exits, short dead-coin timer.",
    params: { lanes: "fresh", freshMaxAgeSec: 180, entryFresh: 46, freshMinFeesSol: 0.1, minMcapSol: 15, maxMcapSol: 120, takeProfitPct: 40, deadSec: 45, maxHoldMin: 6, minBuyersM5: 4, rotate: false },
  },
  momentum: {
    name: "Momentum",
    description: "Coins past their first minutes whose volume and new buyers are accelerating, with fees over the 1 SOL tier and rising.",
    params: { lanes: "momentum", entryMomentum: 50, minFeeGrowth: 1.2, minBuyersM5: 12, minMcapSol: 40, maxMcapSol: 380 },
  },
  bonding_runner: {
    name: "Bonding runner",
    description: "Higher entries on coins racing to migration with fees past the 4 SOL tier; holds longer, exits at migration at the pool's opening price.",
    params: { lanes: "bonding", entryBonding: 45, bondingMinPct: 55, maxBondingPct: 96, maxMcapSol: 450, maxHoldMin: 40, hypeWeight: 1.5, riskWeight: 0.7 },
  },
  copy_led: {
    name: "Copy-led",
    description: "Buys when a trusted tracked wallet buys (copy lane), plus momentum only when smart wallets are already in.",
    params: { lanes: "copy,momentum", entryCopy: 36, entryMomentum: 62, copyMinConfidence: 60, minBuyersM5: 4 },
  },
  strict_guards: {
    name: "Strict guards",
    description: "Balanced lanes but risk inputs veto: bundles > 25%, dev > 10%, top 10 > 45%, dev sold, no socials. Higher score bar.",
    params: { riskVeto: true, requireSocials: true, entryFresh: 56, entryMomentum: 58, entryBonding: 54, riskWeight: 1.5, minFeeGrowth: 1.1 },
  },
  dip_buyer: {
    name: "Dip buyer",
    description: "Fresh and momentum coins 25–50% off their peak whose fees are still growing and buyers still arriving; same owner exits.",
    params: { lanes: "fresh,momentum", dipMinPct: 25, dipMaxPct: 50, entryFresh: 44, entryMomentum: 46, maxParabolicPct: 60, freshMaxAgeSec: 600 },
  },
};

/**
 * Strategies added 2026-11-15 from the agent's own 605 paper trades and the
 * migration study (124 PumpSwap coins). What the trades showed:
 *   - 13.6% of buys won; the median position never traded above its entry, so
 *     entries were at local tops (worst when the coin was already +60%/1m);
 *   - stops filled at −16% median against a −10% stop (latency + fees);
 *   - bundles > 15%, snipers > 12.5%, top 10 > 28%, dev already sold: all worse;
 *   - migration exits won every time (8/8).
 * The study: only ~40% of migrated coins hold their migration price an hour
 * later; the $75k–140k band is the first real dump zone.
 */
Object.assign(STRATEGIES, {
  confirm_scalper: {
    name: "Confirm scalper",
    description: "Fresh and momentum coins, but never on the spike: waits for a pullback that turns up or a breakout from a tight range. Probe a third first, add when it works, lock profits.",
    params: {
      lanes: "fresh,momentum", entryMode: "confirm", maxChaseM1Pct: 60, maxParabolicPct: 400, minFirstHoldPct: 50,
      maxBundlePct: 20, maxSniperPct: 15, maxTop10Pct: 35,
      entryFresh: 50, entryMomentum: 52, freshMaxAgeSec: 300, minBuyersM5: 8,
      probeFrac: 0.34, lockLadder: "100:15,50:10,25:5", breakExitPct: 5, takeProfitPct: 0,
      reentryCooldownSec: 900,
    },
  },
  pullback_reclaim: {
    name: "Pullback reclaim",
    description: "Buys the dip only once it holds: a 12–35% pullback from the recent high that prints a higher low with buyers back in control. Tight thesis-break exit.",
    params: {
      lanes: "fresh,momentum,bonding", entryMode: "confirm", confirmPullbackPct: 12, confirmMaxDipPct: 35, confirmWindowSec: 240, confirmRangePct: 0,
      maxChaseM1Pct: 0, maxParabolicPct: 1000, freshMaxAgeSec: 600, entryFresh: 46, entryMomentum: 48, entryBonding: 46,
      maxBundlePct: 25, maxSniperPct: 20, probeFrac: 0.5, lockLadder: "60:12,30:5", breakExitPct: 6,
    },
  },
  bonding_momentum: {
    name: "Bonding momentum",
    description: "Coins that just reached 80% of their curve with fees still speeding up and no vertical spike, held to migration with a −15% stop and no early exits. Migration exits paid every time; the stops are the cost.",
    params: {
      // best of a 48-setting grid on the tapes: the launch-to-80%-in-a-minute coins (+500%/1m) are excluded by maxParabolicPct
      lanes: "bonding", bondingMinPct: 80, bondingCrossSec: 60, maxBondingPct: 99, bondingMinFeesSol: 0.5, minFeeGrowth: 1.5, entryBonding: 30, minBuyersM5: 5,
      maxMcapSol: 600, maxParabolicPct: 100, stopPct: 15, spikeMult: 99, feeStallSec: 900, feeStallMinHoldSec: 900, deadSec: 120,
      rotate: false, maxHoldMin: 30, takeProfitPct: 0, reentryCooldownSec: 3600, riskWeight: 0.5,
    },
  },
  migration_rider: {
    name: "Migration rider",
    description: "Coins past 70% of their curve with fees past the 4 SOL tier. Holds through the curve, sells half at migration and trims the rest at the $90k and $450k dump zones.",
    params: {
      lanes: "bonding", entryMode: "confirm", confirmPullbackPct: 6, confirmRangePct: 5, bondingMinPct: 70, maxBondingPct: 97,
      entryBonding: 44, maxMcapSol: 480, maxHoldMin: 60, feeStallSec: 90, deadSec: 150,
      migrateKeepPct: 50, milestones: "90000:50,450000:50,800000:100", lockLadder: "150:40,80:20", dexPaidHoldSec: 300,
      maxBundlePct: 25, probeFrac: 0.5,
    },
  },
  quality_only: {
    name: "Quality only",
    description: "Only clean launches: bundles ≤ 15%, snipers ≤ 12%, top 10 ≤ 28%, dev still holding, socials present. Confirmed entries, longer holds.",
    params: {
      lanes: "fresh,momentum,bonding", entryMode: "confirm", maxBundlePct: 15, maxSniperPct: 12.5, maxTop10Pct: 28, skipDevSold: true, riskVeto: true, requireSocials: true,
      maxChaseM1Pct: 80, entryFresh: 46, entryMomentum: 48, entryBonding: 46, probeFrac: 0.5, lockLadder: "100:20,50:10", breakExitPct: 6, dexPaidHoldSec: 300,
    },
  },
  trend_radar: {
    name: "Trend radar",
    description: "Coins 1–10 minutes old that the 1m/5m trending lists carry (needs a Solana data key), with confirmed entries.",
    params: {
      lanes: "fresh,momentum", entryMode: "confirm", trendWeight: 12, freshMaxAgeSec: 600, maxChaseM1Pct: 100, entryFresh: 54, entryMomentum: 54,
      maxBundlePct: 25, probeFrac: 0.5, lockLadder: "100:15,40:8", breakExitPct: 6,
    },
  },
  auto: {
    name: "Auto (adapts)",
    description: "Starts from Confirm scalper and keeps paper shadows of the other strategies and small variations running on the same live coins. When one has clearly done better over its recent trades, the agent switches to it, within safe bounds, and says why.",
    params: {
      lanes: "fresh,momentum", entryMode: "confirm", maxChaseM1Pct: 60, maxParabolicPct: 400, minFirstHoldPct: 50,
      maxBundlePct: 20, maxSniperPct: 15, maxTop10Pct: 35,
      entryFresh: 50, entryMomentum: 52, freshMaxAgeSec: 300, minBuyersM5: 8,
      probeFrac: 0.34, lockLadder: "100:15,50:10,25:5", breakExitPct: 5, reentryCooldownSec: 900,
    },
  },
});

export const STRATEGY_IDS = Object.keys(STRATEGIES);

/** "a:b,c:d" → [[a,b],[c,d]] sorted by a descending; bad parts are skipped. */
export function parsePairs(str) {
  const out = [];
  for (const part of String(str || "").split(",")) {
    const [a, b] = part.split(":").map((x) => Number(x.trim()));
    if (Number.isFinite(a) && Number.isFinite(b)) out.push([a, b]);
  }
  return out.sort((x, y) => y[0] - x[0]);
}

/** Merge base ← strategy ← user overrides (config) ← per-run params. Unknown keys are ignored. */
export function resolveParams(id, userStrategies = {}, extra = {}) {
  const s = STRATEGIES[id] || userStrategies[id];
  if (!s) return null;
  const merged = { ...BASE, ...(STRATEGIES[id]?.params || {}), ...((userStrategies[id] && userStrategies[id].params) || {}) };
  for (const [k, v] of Object.entries(extra || {})) {
    if (k in merged) {
      if (typeof merged[k] === "number" || merged[k] === undefined) { const n = Number(v); if (Number.isFinite(n)) merged[k] = n; }
      else if (typeof merged[k] === "boolean") merged[k] = v === true || v === "true";
      else if (typeof merged[k] === "string") merged[k] = String(v).slice(0, 200);
    }
  }
  merged.laneSet = new Set(String(merged.lanes).split(",").map((x) => x.trim()).filter(Boolean));
  merged.lockRungs = parsePairs(merged.lockLadder);
  merged.milestoneRungs = parsePairs(merged.milestones).sort((x, y) => x[0] - y[0]);
  return merged;
}

export function listStrategies(userStrategies = {}) {
  const ids = [...new Set([...STRATEGY_IDS, ...Object.keys(userStrategies || {})])];
  return ids.map((id) => {
    const p = resolveParams(id, userStrategies);
    const { laneSet, lockRungs, milestoneRungs, ...params } = p;
    const meta = STRATEGIES[id] || userStrategies[id] || {};
    return { id, name: meta.name || id, description: meta.description || "", params };
  });
}
