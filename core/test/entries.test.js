// The 2026-11-15 entry and exit rules: confirmed entries, probe-then-add,
// profit locks, the thesis-break exit, market-cap milestones, keeping a share
// through migration, the chase guard.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Market } from "../src/trench/market.js";
import { Trader } from "../src/trench/trader.js";
import { resolveParams } from "../src/trench/strategies.js";
import { guards } from "../src/trench/scorer.js";
import { executeOrder, quoteBuy, networkFeeSol } from "../src/trench/fill.js";
import { addr, newCurve, createEv, buy, sell, T0, priceOf, buyToPrice, sellToPrice } from "./helpers.js";

const DEV = addr(1);
const QUIET = { failRate: 0, latencyMs: 400, addFeedLag: false, sellSlippagePct: 90, deadSec: 1e6, feeStallSec: 1e6, spikeMult: 99 };

function coin(market, at = T0) {
  const MINT = addr(600), c = newCurve();
  market.handle(createEv(MINT, DEV, at));
  market.handle(buy(c, MINT, DEV, 1, at + 100, { slot: 1000 }));
  for (let s = 1; s <= 120; s += 4) market.handle(buy(c, MINT, addr(1000 + s), 0.05, at + s * 1000));
  return { MINT, c, at: at + 121_000 };
}

/** A position opened directly, as exits.test.js does. */
function holding(params = {}, size = 0.3) {
  const market = new Market({});
  market.solUsd = 150;
  const p = resolveParams("balanced", {}, { ...QUIET, entryFresh: 1e9, entryMomentum: 1e9, entryBonding: 1e9, entryCopy: 1e9, ...params });
  const tr = new Trader({ strategyId: "balanced", params: p, seed: 3, solUsd: () => 150, startSol: 10 });
  market.addTrader(tr);
  const { MINT, c, at } = coin(market);
  const token = market.tokens.get(MINT);
  const q = quoteBuy(token, size - networkFeeSol(p), token.feeBps);
  const o = { id: "o1", side: "buy", mint: MINT, sizeSol: size, plannedSol: params.planned || size, expectPrice: q.avgPrice, decisionAt: at, lane: "fresh", score: 60, decisionId: "d1", reasons: ["test"], segments: [], entrySig: { volM1: 0.75 }, recallIds: [] };
  tr.pf.cashSol -= size;
  tr.applyBuy(o, token, executeOrder(o, token, token.feeBps, p, () => 0.5), at, market);
  return { market, tr, p, MINT, c, at, token, pos: [...tr.open.values()][0] };
}

test("profit lock: after peaking past +50% a fall back to +10% sells", () => {
  const { market, MINT, c, at, pos } = holding({ lockLadder: "100:15,50:10" });
  const entry = priceOf(c);
  market.handle(buyToPrice(c, MINT, addr(2), entry * 1.7, at + 1000));
  market.advance(at + 3000);
  assert.ok(pos.peakPct > 50, `peak ${pos.peakPct}`);
  market.handle(sellToPrice(c, MINT, addr(3), entry * 1.12, at + 4000));
  market.advance(at + 7000);
  assert.equal(pos.status, "closed");
  assert.equal(pos.exitReason, "lock");
  assert.ok(pos.pnlPct > 0);
});

test("thesis break: −5% with sellers in control exits before the −10% stop", () => {
  const { market, MINT, c, at, pos } = holding({ breakExitPct: 5 });
  const entry = priceOf(c);
  let t = at + 6000;
  for (const f of [0.985, 0.975, 0.965, 0.955, 0.945]) { t += 1000; market.handle(sellToPrice(c, MINT, addr(3000 + Math.round(f * 1000)), entry * f, t)); market.advance(t + 100); if (pos.status !== "open" || pos.x.pendingSell) break; }
  market.advance(t + 4000);
  assert.equal(pos.status, "closed");
  assert.equal(pos.exitReason, "break");
  assert.ok(pos.pnlPct > -10, `pnl ${pos.pnlPct}`);
});

test("probe: a third first, the rest when it is up with a higher low", () => {
  const { market, MINT, c, at, pos, tr } = holding({ probeFrac: 0.34, addAtPct: 8, addMinSec: 8, addMaxSec: 120, planned: 0.9 }, 0.3);
  const entry = priceOf(c);
  // 40 s of steady buying: a rising staircase, higher lows, buyers in control
  let t = at;
  for (let i = 0; i < 40; i++) { t += 1000; market.handle(buy(c, MINT, addr(5000 + i), 0.05, t)); if (i % 10 === 9) market.handle(sell(c, MINT, addr(5000 + i), 0.005, t + 200)); }
  market.advance(t + 2000);
  assert.ok(priceOf(c) > entry * 1.08);
  const add = pos.fills.find((f) => f.reason === "add");
  assert.ok(add, "added the rest");
  assert.ok(Math.abs(pos.x.cost - 0.9) < 0.02, `cost ${pos.x.cost}`);
  assert.equal(pos.x.added, true);
  assert.ok(tr.pf.cashSol < 10 - 0.85);
});

test("probe that never works stays small", () => {
  const { market, at, pos } = holding({ probeFrac: 0.34, addMaxSec: 30, planned: 0.9 }, 0.3);
  market.advance(at + 60_000);
  assert.equal(pos.fills.filter((f) => f.reason === "add").length, 0);
  assert.equal(pos.x.added, true, "gave up adding after addMaxSec");
  assert.ok(pos.x.cost < 0.31);
});

test("milestones: the first time the coin is worth $X, sell that share of what is left", () => {
  const { market, MINT, c, at, pos } = holding({ milestones: "30000:50" }, 0.3);
  const token = market.tokens.get(MINT);
  const need = 30000 / 150 / (token.supply / 1e6); // price in SOL for a $30k cap at $150/SOL
  market.handle(buyToPrice(c, MINT, addr(2), need * 1.02, at + 1000));
  market.advance(at + 3000);
  const ms = pos.fills.filter((f) => f.reason === "milestone");
  assert.equal(ms.length, 1);
  assert.ok(Math.abs(ms[0].tokens - pos.fills[0].tokens * 0.5) / pos.fills[0].tokens < 0.01);
  assert.equal(pos.status, "open", "half is still held");
});

test("migration: keep a share only when a pool price source exists", () => {
  for (const priced of [false, true]) {
    const { market, MINT, at, pos } = holding({ migrateKeepPct: 50 }, 0.3);
    market.ammPrices = priced;
    const token = market.tokens.get(MINT);
    market.handle({ k: "X", at: at + 1000, mint: MINT, user: DEV, ts: Math.floor((at + 1000) / 1000) });
    market.handle({ k: "M", at: at + 2000, mint: MINT, user: DEV, pool: addr(9), sol: 80e9, tok: 2e14, poolFee: 0, ts: Math.floor((at + 2000) / 1000) });
    market.advance(at + 5000);
    if (!priced) { assert.equal(pos.status, "closed", "no price source: all sold at migration"); continue; }
    assert.equal(pos.status, "open");
    assert.ok(pos.x.postMig, "kept half through migration");
    // a pool price at 2× the opening price, then a stale feed: sold
    const open = 80 / 2e8;
    market.handle({ k: "A", at: at + 6000, mint: MINT, priceSol: open * 2 });
    market.advance(at + 8000);
    assert.ok(pos.pnlPct > 0);
    market.advance(at + 6000 + 301_000);
    market.advance(at + 6000 + 304_000);
    assert.equal(pos.status, "closed");
    assert.equal(pos.exitReason, "lost_tape");
    assert.ok(token.migrated);
  }
});

test("chase guard and launch-candle guard", () => {
  const p = resolveParams("balanced", {}, { maxChaseM1Pct: 60, minFirstHoldPct: 50 });
  const base = { feesTotal: 1, feeGrowth: 1.5, ageSec: 120, feesM1: 0.1, mcapSol: 60, bondingPct: 30, lastTradeAgoSec: 1, buyersM5: 20, chgM1: 20, buyRatioM1: 0.6, buyersM1: 5, ageKnown: true };
  assert.equal(guards(base, "fresh", p).failed.filter((f) => /chase|launch/.test(f)).length, 0);
  assert.ok(guards({ ...base, chgM1: 90 }, "fresh", p).failed.some((f) => /chase limit/.test(f)));
  assert.ok(!guards({ ...base, chgM1: 90 }, "fresh", p, { confirmed: true }).failed.some((f) => /chase limit/.test(f)), "arming waits for the pullback");
  assert.ok(guards({ ...base, firstHoldPct: 20 }, "fresh", p).failed.some((f) => /launch candle/.test(f)));
});

test("confirm mode arms on the read and buys only on a pullback that turns up", () => {
  const market = new Market({});
  market.solUsd = 150;
  const p = resolveParams("confirm_scalper", {}, { ...QUIET, confirmRangePct: 0, entryFresh: 0, entryMomentum: 0, minBuyersM5: 0, freshMinFeesSol: 0, minFeeGrowth: 0, maxChaseM1Pct: 0, minFirstHoldPct: 0, maxBundlePct: 0, maxSniperPct: 0, maxTop10Pct: 0, freshMaxAgeSec: 1e6, maxImpactPct: 100, probeFrac: 1, confirmPullbackPct: 8 });
  const tr = new Trader({ strategyId: "confirm_scalper", params: p, seed: 1, solUsd: () => 150, startSol: 10 });
  market.addTrader(tr);
  const MINT = addr(700), c = newCurve();
  let t = T0;
  market.handle(createEv(MINT, DEV, t));
  // a run up: armed, no buy yet
  for (let i = 0; i < 20; i++) { t += 1000; market.handle(buy(c, MINT, addr(100 + i), 0.3, t)); }
  market.advance(t + 1500);
  assert.ok(tr.armed.has(MINT), "armed on the read");
  assert.equal(tr.open.size + tr.pending.length, 0, "no buy into the run itself");
  const high = priceOf(c);
  // pull back ~12% over 30 s, then buyers return with a higher low
  for (let i = 0; i < 6; i++) { t += 5000; market.handle(sellToPrice(c, MINT, addr(300 + i), high * (1 - 0.02 * (i + 1)), t)); }
  for (let i = 0; i < 25 && !tr.open.size && !tr.pending.length; i++) { t += 800; market.handle(buy(c, MINT, addr(400 + i), 0.08, t)); }
  market.advance(t + 1500);
  assert.equal(tr.open.size, 1, "bought on the turn");
  const pos = [...tr.open.values()][0];
  assert.ok(pos.avgEntry < high, "below the high it would have chased");
});
