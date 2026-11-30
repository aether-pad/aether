// Token state: rolling windows, fee growth, price history, holder estimates.
import { test } from "node:test";
import assert from "node:assert/strict";
import { TokenState } from "../src/trench/token.js";
import { addr, newCurve, createEv, buy, sell, T0 } from "./helpers.js";

const MINT = addr(5);
const DEV = addr(1);

function fresh() {
  const t = new TokenState(MINT, T0);
  t.applyCreate(createEv(MINT, DEV, T0, { slot: 1000 }));
  return t;
}

test("1 s and 10 s windows: volume, counts, new buyers", () => {
  const t = fresh(), c = newCurve();
  t.applyTrade(buy(c, MINT, addr(10), 1, T0 + 1000));
  t.applyTrade(buy(c, MINT, addr(11), 2, T0 + 2000));
  t.applyTrade(buy(c, MINT, addr(10), 0.5, T0 + 3000)); // same wallet again within 60 s: not a new buyer
  t.applyTrade(sell(c, MINT, addr(11), 1e12, T0 + 4000));
  const s = t.signals(T0 + 5000);
  assert.ok(Math.abs(s.volM1 - (3.5 + t.volSol - 3.5)) < 1e-9);
  assert.equal(s.buysM1, 3);
  assert.equal(s.sellsM1, 1);
  assert.equal(s.buyersM1, 2);
  assert.equal(s.buyersM5, 2);
  assert.ok(Math.abs(s.volM5 - s.volM1) < 1e-9);
  // 70 s later the 1 m window is empty, the 5 m window still has it
  const s2 = t.signals(T0 + 75_000);
  assert.equal(s2.volM1, 0);
  assert.equal(s2.buysM1, 0);
  assert.ok(s2.volM5 > 3.5);
  // 6 minutes later both are empty, totals remain
  const s3 = t.signals(T0 + 400_000);
  assert.equal(s3.volM5, 0);
  assert.ok(s3.volTotal > 3.5);
  assert.equal(s3.lastTradeAgoSec, 396);
});

test("fees: totals from events, rate vs volume, growth up and stalling", () => {
  const t = fresh(), c = newCurve();
  // slow fees 3 min → 1 min ago, then a burst in the last minute
  for (let i = 0; i < 12; i++) t.applyTrade(buy(c, MINT, addr(20 + i), 0.1, T0 + 60_000 + i * 10_000));
  for (let i = 0; i < 20; i++) t.applyTrade(buy(c, MINT, addr(50 + i), 0.5, T0 + 185_000 + i * 2_000));
  const s = t.signals(T0 + 230_000);
  assert.ok(Math.abs(s.feeRatePct - 1.25) < 0.01, "95 + 30 bps of volume");
  assert.ok(s.feeGrowth > 2, `growth ${s.feeGrowth}`);
  // then nothing: growth collapses
  const s2 = t.signals(T0 + 330_000);
  assert.ok(s2.feeGrowth < 0.2, `stall ${s2.feeGrowth}`);
});

test("price history: change over 1 m, peak drawdown, bonding progress", () => {
  const t = fresh(), c = newCurve();
  t.applyTrade(buy(c, MINT, addr(30), 1, T0 + 5_000));
  const p0 = t.price;
  t.applyTrade(buy(c, MINT, addr(31), 10, T0 + 70_000));
  const s = t.signals(T0 + 71_000);
  assert.ok(s.chgM1 > 50, `chg ${s.chgM1}`);
  assert.ok(t.price > p0);
  t.applyTrade(sell(c, MINT, addr(31), Math.floor(c.vt * 0.1), T0 + 72_000));
  const s2 = t.signals(T0 + 73_000);
  assert.ok(s2.fromPeakPct < 0);
  assert.ok(s2.bondingPct > 0 && s2.bondingPct < 100);
});

test("holders: dev share, dev sold, bundle and sniper estimates from slots", () => {
  const t = fresh(), c = newCurve();
  // dev buys in the create slot, three wallets buy in the same slot right after: a bundle
  t.applyTrade(buy(c, MINT, DEV, 2, T0 + 100, { slot: 1000 }));
  for (const i of [40, 41, 42]) t.applyTrade(buy(c, MINT, addr(i), 1, T0 + 200, { slot: 1001 }));
  t.applyTrade(buy(c, MINT, addr(43), 0.5, T0 + 9_000, { slot: 1030 })); // later, alone
  const h = t.holders(T0 + 20_000);
  assert.ok(h.devPct > 4, `dev ${h.devPct}`);
  assert.ok(h.bundlePct > 5, `bundle ${h.bundlePct}`);
  assert.ok(h.sniperPct > 5, `snipers ${h.sniperPct}`);
  assert.ok(h.top10Pct >= h.devPct);
  assert.equal(t.devSold, false);
  t.applyTrade(sell(c, MINT, DEV, Math.floor(t.devTok / 2), T0 + 30_000, { slot: 1100 }));
  const s = t.signals(T0 + 31_000);
  assert.equal(s.devSold, true);
  assert.ok(Math.abs(s.devSoldPct - 50) < 1);
});

test("a coin we did not see launch has no holder numbers (never a fake 0)", () => {
  const t = new TokenState(MINT, T0), c = newCurve();
  t.applyTrade(buy(c, MINT, addr(60), 1, T0 + 1000));
  const s = t.signals(T0 + 2000);
  assert.equal(s.devPct, undefined);
  assert.equal(s.top10Pct, undefined);
  assert.equal(s.bundlePct, undefined);
  assert.equal(s.devSold, undefined);
  assert.equal(s.ageKnown, false);
});

test("hot path allocation: rings are fixed size", () => {
  const t = fresh(), c = newCurve();
  const before = [t.s1.length, t.s10.length];
  for (let i = 0; i < 5000; i++) t.applyTrade(buy(c, MINT, addr(i % 50), 0.01, T0 + i * 137));
  assert.deepEqual([t.s1.length, t.s10.length], before);
  assert.equal(t.wallets.size, 50);
});
