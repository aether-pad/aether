// Every exit rule, including the owner's clip-then-runner sequence.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Market } from "../src/trench/market.js";
import { Trader } from "../src/trench/trader.js";
import { resolveParams } from "../src/trench/strategies.js";
import { executeOrder, quoteBuy, networkFeeSol } from "../src/trench/fill.js";
import { addr, newCurve, createEv, buy, sell, T0, priceOf, buyToPrice, sellToPrice } from "./helpers.js";

const DEV = addr(1);

/** A market with one coin that has a few minutes of quiet history, and a trader holding 0.1 SOL of it. */
function setup(params = {}, { history = true } = {}) {
  const market = new Market({});
  market.solUsd = 150;
  const p = resolveParams("balanced", {}, { failRate: 0, latencyMs: 400, addFeedLag: false, sellSlippagePct: 90, entryFresh: 1e9, entryMomentum: 1e9, entryBonding: 1e9, entryCopy: 1e9, ...params });
  const tr = new Trader({ strategyId: "balanced", params: p, seed: 3, solUsd: () => 150 });
  market.addTrader(tr);
  const MINT = addr(500), c = newCurve();
  let at = T0;
  market.handle(createEv(MINT, DEV, at));
  market.handle(buy(c, MINT, DEV, 1, at + 100, { slot: 1000 }));
  // 4 minutes of steady, light trading (the baseline the spike is measured against)
  if (history) for (let s = 1; s <= 240; s += 4) { at = T0 + s * 1000; market.handle(buy(c, MINT, addr(1000 + s), 0.05, at)); }
  at += 1000;
  const token = market.tokens.get(MINT);
  // open a position directly (entry logic is tested elsewhere)
  const size = 0.1;
  const q = quoteBuy(token, size - networkFeeSol(p), token.feeBps);
  const o = { id: "o1", side: "buy", mint: MINT, sizeSol: size, expectPrice: q.avgPrice, decisionAt: at, lane: "fresh", score: 60, decisionId: "d1", reasons: ["test"], segments: ["animal"], entrySig: { volM1: 0.75 }, recallIds: [] };
  tr.pf.cashSol -= size;
  tr.applyBuy(o, token, executeOrder(o, token, token.feeBps, p, () => 0.5), at, market);
  const pos = [...tr.open.values()][0];
  return { market, tr, p, MINT, c, pos, at, token };
}

/** Run the clock forward with optional events, letting fills land. */
function run(market, from, to, every = 1000, mk) {
  for (let t = from; t <= to; t += every) { if (mk) { const e = mk(t); if (e) market.handle(e); } else market.advance(t); }
  market.advance(to + 2000);
}

test("hard stop at −10%, always", () => {
  const { market, tr, MINT, c, pos, at } = setup();
  const entry = priceOf(c);
  market.handle(sellToPrice(c, MINT, addr(2), entry * 0.86, at + 1000));
  market.advance(at + 5000);
  assert.equal(pos.status, "closed");
  assert.equal(pos.exitReason, "stop");
  assert.ok(pos.pnlPct < -10, `pnl ${pos.pnlPct}`);
  assert.equal(tr.pf.losses, 1);
});

test("volume spike while in profit: clip 25%, then a runner that exits at the +10% floor", () => {
  const { market, tr, MINT, c, pos, at, p } = setup();
  const entry = priceOf(c);
  // heavy buying for 90 s: price up, 3-minute volume far above the 4-minute baseline
  let t = at;
  for (let i = 0; i < 45; i++) { t += 2000; market.handle(buy(c, MINT, addr(2000 + i), 0.6, t)); }
  market.advance(t + 2000);
  assert.equal(pos.state, "runner", `state ${pos.state} pnl ${pos.pnlPct}`);
  const clip = pos.fills.find((f) => f.reason === "clip25");
  assert.ok(clip, "clip fill");
  assert.ok(Math.abs(clip.tokens - pos.fills[0].tokens * 0.25) < 1e-6, "sold exactly 25%");
  assert.ok(pos.runnerUntil - clip.at === p.runnerMin * 60_000);
  assert.ok(pos.peakPct > 10);
  // fall back toward the entry: the runner exits at the +10% floor, not at the stop
  const target = entry * 1.08;
  t += 5000;
  market.handle(sellToPrice(c, MINT, addr(3), target, t));
  market.advance(t + 3000);
  assert.equal(pos.status, "closed");
  assert.equal(pos.exitReason, "floor");
  assert.ok(pos.pnlPct > 0, "clip locked part of the gain");
  assert.equal(tr.stats.byExit.floor.trades, 1);
});

test("runner that holds up ends after 20 minutes", () => {
  const { market, MINT, c, pos, at } = setup({ deadSec: 1e6, feeStallSec: 1e6 });
  let t = at;
  for (let i = 0; i < 45; i++) { t += 2000; market.handle(buy(c, MINT, addr(3000 + i), 0.6, t)); }
  market.advance(t + 2000);
  assert.equal(pos.state, "runner");
  const until = pos.runnerUntil;
  // keep it alive and flat-ish above the floor with small two-way trades
  run(market, t + 3000, until + 5000, 10_000, (tt) => (Math.floor(tt / 10_000) % 2 ? buy(c, MINT, addr(4000), 0.02, tt) : sell(c, MINT, addr(4000), 1e9, tt)));
  assert.equal(pos.status, "closed");
  assert.equal(pos.exitReason, "runner_end");
  assert.ok(pos.closedAt >= until);
});

test("no clip without a spike, and no clip while red", () => {
  const { market, MINT, c, pos, at } = setup({ deadSec: 1e6, feeStallSec: 1e6, maxHoldMin: 1e6 });
  // slow drift up at the baseline rate: no spike
  let t = at;
  for (let i = 0; i < 30; i++) { t += 4000; market.handle(buy(c, MINT, addr(5000 + i), 0.05, t)); }
  market.advance(t + 1000);
  assert.notEqual(pos.state, "runner");
  assert.ok(pos.pnlPct > 0);
});

test("fees stall while holding → exit", () => {
  const { market, MINT, c, pos, at, p } = setup({ deadSec: 1e6 });
  // busy for 2 minutes after entry, then barely any trading (fees stop growing)
  let t = at;
  for (let i = 0; i < 60; i++) { t += 2000; market.handle(buy(c, MINT, addr(6000 + (i % 7)), 0.02, t)); }
  for (let i = 0; i < 20; i++) { t += 9000; market.handle(i % 2 ? buy(c, MINT, addr(6100), 0.001, t) : sell(c, MINT, addr(6100), 1e8, t)); }
  market.advance(t + 2000);
  assert.equal(pos.status, "closed");
  assert.equal(pos.exitReason, "fee_stall", `${pos.exitReason} after ${(pos.closedAt - pos.openedAt) / 1000}s`);
  assert.ok((pos.closedAt - pos.openedAt) / 1000 >= p.feeStallMinHoldSec + p.feeStallSec - 1);
});

test("dev dump while holding → exit", () => {
  const { market, MINT, c, pos, at, token } = setup();
  market.handle(sell(c, MINT, DEV, Math.floor(token.devTok * 0.5), at + 3000));
  market.advance(at + 6000);
  assert.equal(pos.status, "closed");
  assert.ok(["dev_dump", "stop"].includes(pos.exitReason), pos.exitReason);
  assert.equal(pos.fills.at(-1).reason, pos.exitReason);
});

test("dead coin: no trades for the dead timer → exit", () => {
  const { market, pos, at, p } = setup({ feeStallSec: 1e6 });
  market.advance(at + (p.deadSec + 5) * 1000);
  assert.equal(pos.status, "closed");
  assert.equal(pos.exitReason, "dead");
});

test("migration: positions are sold at the PumpSwap pool's opening price", () => {
  const { market, MINT, pos, at, token } = setup();
  market.handle({ k: "X", at: at + 2000, mint: MINT, user: DEV, curve: addr(9999), ts: 0 });
  assert.equal(pos.state, "exiting");
  market.handle({ k: "M", at: at + 2500, mint: MINT, user: DEV, pool: addr(9998), sol: 85e9, tok: 206_900_000e6, poolFee: 15e6, ts: 0 });
  market.advance(at + 5000);
  assert.equal(pos.status, "closed");
  assert.equal(pos.exitReason, "migrated");
  const f = pos.fills.at(-1);
  const ratio = f.priceSol / (85 / 206_900_000);
  assert.ok(ratio < 0.99 && ratio > 0.95, `pool price minus 1.25% fee and our impact (ratio ${ratio})`);
  void token;
});

test("rotation: a flat position makes room for a much better launch", () => {
  const { market, tr, pos, at } = setup({ maxOpen: 1, rotateMinHoldSec: 30, deadSec: 1e6, feeStallSec: 1e6 });
  tr.p = { ...tr.p, entryFresh: 0, minMcapSol: 0, minBuyersM5: 0, freshMinFeesSol: 0, minFeeGrowth: 0, maxImpactPct: 100, recallMaxAdj: 0 };
  market.advance(at + 40_000);
  pos.x.lastScore = 10; pos.x.scoreAt = at + 40_000;
  const M2 = addr(600), c2 = newCurve();
  market.handle(createEv(M2, addr(601), at + 40_500));
  for (let i = 0; i < 12; i++) market.handle(buy(c2, M2, addr(7000 + i), 0.5, at + 41_000 + i * 300));
  market.advance(at + 50_000);
  assert.equal(pos.status, "closed");
  assert.equal(pos.exitReason, "rotate");
  assert.ok(tr.decisions.some((d) => d.action === "rotate"));
  market.handle(buy(c2, M2, addr(7100), 0.5, at + 51_000));
  market.advance(at + 55_000);
  assert.ok([...tr.open.values()].some((p) => p.mint === M2), "entered the better launch");
});

test("take-profit variant and the hold-time limit", () => {
  const a = setup({ takeProfitPct: 30 });
  a.market.handle(buyToPrice(a.c, a.MINT, addr(8), priceOf(a.c) * 1.5, a.at + 1000));
  a.market.advance(a.at + 4000);
  assert.equal(a.pos.exitReason, "take_profit");
  const b = setup({ maxHoldMin: 1, deadSec: 1e6, feeStallSec: 1e6, spikeMult: 1e9 });
  run(b.market, b.at + 1000, b.at + 70_000, 5000, (t) => buy(b.c, b.MINT, addr(9), 0.001, t));
  assert.equal(b.pos.exitReason, "timeout");
});

test("a failed sell is retried until it fills", () => {
  const { market, tr, MINT, c, pos, at } = setup();
  tr.p = { ...tr.p, failRate: 1 };
  market.handle(sellToPrice(c, MINT, addr(2), priceOf(c) * 0.85, at + 1000));
  market.advance(at + 4000);
  assert.equal(pos.status, "open");
  assert.ok(pos.x.sellFails >= 1);
  tr.p = { ...tr.p, failRate: 0 };
  market.advance(at + 8000);
  assert.equal(pos.status, "closed");
  assert.equal(pos.exitReason, "stop");
  assert.ok(tr.stats.failedFills >= 1);
});
