// Scorer, lanes, flags and every guard, on hand-built signals.
import { test } from "node:test";
import assert from "node:assert/strict";
import { flagsOf, scoreOf, laneOf, guards, feesStalling, entryThreshold } from "../src/trench/scorer.js";
import { resolveParams, listStrategies, STRATEGY_IDS } from "../src/trench/strategies.js";

const P = resolveParams("balanced");
const base = (o = {}) => ({
  ageSec: 120, ageKnown: true, mcapSol: 60, bondingPct: 20, priceSol: 6e-8,
  volM1: 4, volM5: 10, volTotal: 15, buysM1: 30, sellsM1: 10, buysM5: 80, sellsM5: 30, buyRatioM1: 0.75, netM1: 2,
  buyersM1: 15, buyersM5: 30, uniq: 60, feesTotal: 0.5, feesM1: 0.05, feesM5: 0.12, feeGrowth: 1.6, feeRatePct: 1.25, feeToMcapPct: 0.8,
  chgM1: 12, chgM5: 40, fromPeakPct: -2, volSpike: 1.2, vol3PerMin: 3, volAccel: 1.4, lastTradeAgoSec: 1,
  devPct: 4, top10Pct: 25, bundlePct: 5, sniperPct: 3, devSold: false, devSoldPct: 0, smartBuys: 0, trackedBuys: 0, kolBuys: 0, trustedRecent: false,
  hype: 40, hasSocials: true, complete: false, ...o,
});

test("at least five strategies that really differ", () => {
  assert.ok(STRATEGY_IDS.length >= 5);
  const list = listStrategies();
  const lanes = new Set(list.map((s) => s.params.lanes));
  assert.ok(lanes.size >= 4, "different lane sets");
  assert.equal(list.find((s) => s.id === "strict_guards").params.riskVeto, true);
  assert.equal(list.find((s) => s.id === "fresh_scalper").params.takeProfitPct, 40);
  // bonding_momentum widens the stop to 15% (coins past 80% dip hard before they complete; tape study 2026-11-15)
  for (const s of list) { assert.equal(s.params.stopPct, s.id === "bonding_momentum" ? 15 : 10); assert.equal(s.params.sizePct, 10); assert.equal(s.params.clipPct, 25); assert.equal(s.params.runnerMin, 20); assert.equal(s.params.floorPct, 10); }
});

test("resolveParams applies overrides and ignores unknown keys", () => {
  const p = resolveParams("balanced", { balanced: { params: { stopPct: 12 } } }, { maxOpen: "3", bogus: 1, riskVeto: "true" });
  assert.equal(p.stopPct, 12);
  assert.equal(p.maxOpen, 3);
  assert.equal(p.riskVeto, true);
  assert.equal(p.bogus, undefined);
  assert.equal(resolveParams("nope"), null);
});

test("a healthy fresh coin scores well and passes the guards", () => {
  const s = base();
  const flags = flagsOf(s, P);
  const { score } = scoreOf(s, P, flags);
  assert.equal(laneOf(s, P), "fresh");
  assert.ok(score >= P.entryFresh, `score ${score}`);
  assert.deepEqual(guards(s, "fresh", P, { impactPct: 1 }).failed, []);
});

test("lanes: copy, bonding, fresh, momentum, watch", () => {
  assert.equal(laneOf(base({ trustedRecent: true }), P), "copy");
  assert.equal(laneOf(base({ bondingPct: 70, feesTotal: 2, feeGrowth: 1 }), P), "bonding");
  assert.equal(laneOf(base({ ageSec: 900, volSpike: 2, buyersM5: 20 }), P), "momentum");
  assert.equal(laneOf(base({ ageSec: 900, volSpike: 1, volAccel: 1, buyersM5: 20 }), P), "watch");
  assert.equal(laneOf(base({ ageKnown: false, ageSec: 30, volSpike: 1, volAccel: 1 }), P), "watch");
  assert.equal(entryThreshold("watch", P), Infinity);
});

test("fee guard: tiers by lane and growth", () => {
  assert.match(guards(base({ feesTotal: 0.1 }), "fresh", P).failed.join(), /fees 0.10 < 0.15/);
  assert.match(guards(base({ feesTotal: 0.8 }), "momentum", P).failed.join(), /< 1 SOL/);
  assert.match(guards(base({ feesTotal: 3 }), "bonding", P).failed.join(), /< 4 SOL/);
  assert.equal(guards(base({ feesTotal: 4.2, bondingPct: 70 }), "bonding", P).ok, true);
  assert.match(guards(base({ feeGrowth: 0.7 }), "fresh", P).failed.join(), /fee growth/);
  assert.match(guards(base({ ageSec: 30, feesM1: 0 }), "fresh", P).failed.join(), /no fees yet/);
});

test("fee stall: price running while fees do not keep up is flagged and blocked", () => {
  const s = base({ chgM1: 35, feeGrowth: 0.6 });
  assert.equal(feesStalling(s, P), true);
  assert.ok(flagsOf(s, P).includes("FEES_STALL"));
  assert.match(guards(s, "fresh", P).failed.join(), /stalled fees/);
  const few = base({ chgM1: 35, feeGrowth: 1.5, buyersM1: 2 });
  assert.equal(feesStalling(few, P), true, "walked up by a few wallets");
  const sc = scoreOf(s, P, flagsOf(s, P)).score;
  assert.ok(sc < scoreOf(base(), P, flagsOf(base(), P)).score);
});

test("market guards: mcap, bonding, idle, buyers, parabolic, impact, age", () => {
  const g = (o, lane = "fresh", x = {}) => guards(base(o), lane, P, x).failed.join(" | ");
  assert.match(g({ mcapSol: 10 }), /mcap 10 < 20/);
  assert.match(g({ mcapSol: 500 }), /> 420/);
  assert.match(g({ bondingPct: 95 }), /too close to migration/);
  assert.match(g({ lastTradeAgoSec: 60 }), /no recent trades/);
  assert.match(g({ buyersM5: 2 }), /buyers 2 < 5/);
  assert.match(g({ chgM1: 200 }), /parabolic/);
  assert.match(g({}, "fresh", { impactPct: 9 }), /impact 9.0% > 6%/);
  assert.match(g({ ageKnown: false }), /age unknown/);
  assert.match(g({ complete: true }), /curve complete/);
});

test("risk inputs: penalties by default, vetoes only for strict", () => {
  const risky = base({ bundlePct: 45, devPct: 18, top10Pct: 60, devSold: true });
  const fl = flagsOf(risky, P);
  for (const f of ["BUNDLE_HIGH", "DEV_HIGH", "TOP10_HIGH", "DEV_SOLD"]) assert.ok(fl.includes(f), f);
  assert.ok(scoreOf(risky, P, fl).parts.risk > 20);
  assert.equal(guards(risky, "fresh", P).ok, true, "balanced does not veto risk");
  const S = resolveParams("strict_guards");
  const failed = guards(risky, "fresh", S).failed.join(" | ");
  assert.match(failed, /bundles 45%/);
  assert.match(failed, /dev holds 18%/);
  assert.match(failed, /top10 60%/);
  assert.match(failed, /dev sold/);
  assert.match(guards(base({ hasSocials: false }), "fresh", S).failed.join(), /no socials/);
  // a strong story buys tolerance
  const hyped = scoreOf({ ...risky, hype: 100 }, P, fl).parts.risk;
  assert.ok(hyped < scoreOf(risky, P, fl).parts.risk);
});

test("dip buyer only buys real dips with buyers back", () => {
  const D = resolveParams("dip_buyer");
  assert.match(guards(base({ fromPeakPct: -5 }), "fresh", D).failed.join(), /not a 25–50% dip/);
  assert.equal(guards(base({ fromPeakPct: -35, chgM1: 5 }), "fresh", D).ok, true);
  assert.match(guards(base({ fromPeakPct: -35, buyRatioM1: 0.4 }), "fresh", D).failed.join(), /sellers/);
});

test("scorer is fast (well under a millisecond per call)", () => {
  const s = base();
  const t0 = performance.now();
  for (let i = 0; i < 20_000; i++) { const f = flagsOf(s, P); scoreOf(s, P, f); laneOf(s, P); guards(s, "fresh", P, { impactPct: 1 }); }
  const per = (performance.now() - t0) / 20_000;
  assert.ok(per < 0.05, `${per} ms per evaluation`);
});
