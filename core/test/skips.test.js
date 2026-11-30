// The conditional steepness limit, the rugs-bought count, the skipped-coin
// study and the variant race.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parabolicLimit } from "../src/trench/scorer.js";
import { BASE } from "../src/trench/strategies.js";
import { replay } from "../src/trench/sim.js";
import { skipOutcomes, compareVariants, guardKey, mergeSkipOutcomes, GATE_VARIANTS } from "../src/trench/skips.js";
import { addr, newCurve, createEv, buy, sellToPrice, priceOf, OPEN_PARAMS, T0 } from "./helpers.js";

const QUIET = { ...OPEN_PARAMS, latencyMs: 50, addFeedLag: false, maxEntryLagMs: 1e9 };

/** A coin bought up 1 SOL a second by `buys` different wallets, then `after(curve, mint, at)`. Mcap ≈ 28 × ((30 + buys) / 30)² SOL. */
function coin(seed, start, buys, after = () => []) {
  const mint = addr(seed), creator = addr(seed + 5000), c = newCurve();
  const evs = [createEv(mint, creator, start)];
  for (let j = 0; j < buys; j++) evs.push(buy(c, mint, addr(seed * 1000 + j), 1, start + 1000 + j * 1000, { creator, slot: 1001 + j }));
  evs.push(...after(c, mint, start + 1000 + buys * 1000, creator));
  return { mint, evs };
}
/** Sold down to `frac` of the price in six steps over 12 s, then left to trickle for 5 minutes. */
const dump = (frac) => (c, mint, at, creator) => {
  const out = [], p0 = priceOf(c);
  for (let j = 1; j <= 6; j++) out.push(sellToPrice(c, mint, addr(60_000 + j), p0 * frac ** (j / 6), at + j * 2000, { creator }));
  for (let j = 0; j < 30; j++) out.push(buy(c, mint, addr(61_000 + j), 0.001, at + 20_000 + j * 10_000, { creator }));
  return out;
};
const more = (n, sol = 1) => (c, mint, at, creator) => Array.from({ length: n }, (_, j) => buy(c, mint, addr(62_000 + j), sol, at + j * 4000, { creator }));
const tape = (...coins) => [{ k: "S", at: T0, usd: 150 }, ...coins.flatMap((c) => c.evs)].sort((a, b) => a.at - b.at);
const FRESH = { ...QUIET, bondingMinPct: 1e9 }; // keep the test coins in the fresh lane

test("the steepness limit rises only while fees are climbing fast", () => {
  const p = { ...BASE };
  const hot = { feesM1: 1.2, feeGrowth: 3 };
  assert.equal(p.parabolicFastPct, 0, "off by default");
  assert.equal(parabolicLimit(hot, p), p.maxParabolicPct);
  p.parabolicFastPct = 300;
  assert.equal(parabolicLimit(hot, p), 300);
  assert.equal(parabolicLimit({ feesM1: 0.4, feeGrowth: 3 }, p), p.maxParabolicPct, "fees in the last minute too small");
  assert.equal(parabolicLimit({ feesM1: 1.2, feeGrowth: 1.1 }, p), p.maxParabolicPct, "fees not growing");
  p.parabolicFastPct = 100;
  assert.equal(parabolicLimit(hot, p), p.maxParabolicPct, "never lowers the limit");
});

test("guard strings map to stable keys", () => {
  assert.equal(guardKey("fees 1.08 < 4 SOL", "bonding"), "fee_bonding");
  assert.equal(guardKey("fees 0.05 < 0.15 SOL", "fresh"), "fee_fresh");
  assert.equal(guardKey("parabolic +265%/1m", "bonding"), "parabolic");
  assert.equal(guardKey("something new", "fresh"), "other");
});

test("a coin that falls 70% within ten minutes of the buy counts as a rug bought", async () => {
  // bought near mcap 150 SOL (40 buys in), run to 219, then sold down to about 33
  const params = { ...FRESH, minMcapSol: 150, maxOpen: 1 };
  const a = await replay(tape(coin(501, T0 + 1000, 54, dump(0.15))), { strategies: ["balanced"], seed: 3, params });
  assert.equal(a.results.balanced.trades, 1, "it bought the coin and was stopped out");
  assert.equal(a.results.balanced.rugs, 1);
  const b = await replay(tape(coin(502, T0 + 1000, 54, more(20, 0.2))), { strategies: ["balanced"], seed: 3, params });
  assert.ok(b.results.balanced.feesSol > 0, "it bought the coin");
  assert.equal(b.results.balanced.rugs, 0);
});

test("skipped coins are followed from the guard that blocked them", async () => {
  const runner = coin(601, T0 + 1000, 54, more(26));
  const dumper = coin(602, T0 + 3000, 54, dump(0.15));
  const evs = tape(runner, dumper);
  // the fee bar blocks both from the first trade; the mcap cap blocks them from 200 SOL (51 buys in)
  const params = { ...FRESH, freshMinFeesSol: 999, maxMcapSol: 200 };
  const r = await skipOutcomes(evs, { strategy: "balanced", params, minWatchMin: 1 });
  assert.equal(r.groups.entered, undefined, "nothing was bought");
  assert.equal(r.groups.skipped.coins, 2);
  assert.equal(r.groups.fee_fresh.coins, 2);
  assert.equal(r.groups.only_fee_fresh.coins, 2, "at the first skip the fee bar was the only guard failing");
  assert.equal(r.groups.fee_fresh.up25BeforeDown10Pct, 100, "from the first trade both coins rose");
  assert.equal(r.groups.mcap_high.coins, 2);
  assert.equal(r.groups.only_mcap_high, undefined);
  const by = Object.fromEntries(r.coins.filter((c) => c.key === "mcap_high").map((c) => [c.mint, c]));
  assert.equal(by[runner.mint].first, "up");
  assert.ok(by[runner.mint].peakPct >= 50);
  assert.equal(by[runner.mint].rugged, false);
  assert.equal(by[dumper.mint].first, "down");
  assert.equal(by[dumper.mint].rugged, true);
  assert.ok(by[dumper.mint].peakPct < 25);
  assert.equal(r.groups.mcap_high.ruggedPct, 50);
  assert.equal(r.groups.mcap_high.up25BeforeDown10Pct, 50);
  assert.equal(mergeSkipOutcomes([r, r]).mcap_high.coins, 4);
  assert.equal(r.meta.rugDropPct, 70);
  // with the fee bar open the same coins are bought and show up as the yardstick
  const open = await skipOutcomes(evs, { strategy: "balanced", params: { ...FRESH }, minWatchMin: 1 });
  assert.equal(open.groups.entered.coins, 2);
});

test("variants run alone and repeat exactly", async () => {
  const evs = tape(coin(701, T0 + 1000, 54, more(26)), coin(702, T0 + 3000, 54, dump(0.15)), coin(703, T0 + 5000, 40, more(30, 0.5)));
  const variants = [{ name: "open", params: { ...FRESH } }, { name: "shut", params: { ...FRESH, freshMinFeesSol: 999 } }];
  const a = await compareVariants(evs, { variants, seeds: [1, 2] });
  const b = await compareVariants(evs, { variants, seeds: [1, 2] });
  assert.deepEqual(a.map((v) => v.mean), b.map((v) => v.mean));
  assert.equal(a[0].runs.length, 2);
  assert.ok(a[0].mean.trades >= 1);
  assert.equal(a[1].mean.trades, 0, "the shut variant buys nothing");
  assert.equal(a[1].mean.pnlSol, 0);
  for (const k of ["pnlSol", "pnlSolMin", "pnlSolMax", "trades", "winRate", "worstPct", "maxDrawdownPct", "rugs", "feesSol"]) assert.ok(k in a[0].mean, k);
  assert.equal(GATE_VARIANTS[0].name, "current");
  assert.deepEqual(GATE_VARIANTS[0].params, {});
});
