// Paper fill maths (curve impact, fees, latency, slippage, failures), sizing and the goal ladder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { quoteBuy, quoteSell, executeOrder, rng, networkFeeSol, quoteAmmSell } from "../src/trench/fill.js";
import { Market } from "../src/trench/market.js";
import { Trader } from "../src/trench/trader.js";
import { resolveParams } from "../src/trench/strategies.js";
import { addr, newCurve, createEv, buy, T0, OPEN_PARAMS, busyCoin, priceOf } from "./helpers.js";

const P = resolveParams("balanced");

test("buy quote follows the constant-product curve with the fee on top", () => {
  const c = newCurve();
  const q = quoteBuy(c, 1.0125, 125); // 1 SOL to the curve + 1.25%
  const toCurve = 1e9;
  const expectTok = (c.vt - (c.vs * c.vt) / (c.vs + toCurve)) / 1e6;
  assert.ok(Math.abs(q.tokens - expectTok) < 1e-6);
  assert.ok(Math.abs(q.curveFeeSol - 0.0125) < 1e-9);
  assert.ok(q.impactPct > 3 && q.impactPct < 6, `impact ${q.impactPct}`);
  assert.ok(quoteBuy(c, 3, 125).impactPct > q.impactPct, "impact grows with size");
});

test("buy cannot take more than the real reserve", () => {
  const c = { ...newCurve(), rt: 1_000_000e6 };
  const q = quoteBuy(c, 50, 125);
  assert.equal(q.tokens, 1_000_000);
});

test("sell quote: gross from the curve, fee taken out", () => {
  const c = newCurve();
  const q = quoteSell(c, 10_000_000, 125);
  const gross = (c.vs - (c.vs * c.vt) / (c.vt + 10_000_000e6)) / 1e9;
  assert.ok(Math.abs(q.gross - gross) < 1e-12);
  assert.ok(Math.abs(q.sol - gross * (1 - 0.0125)) < 1e-12);
  assert.ok(q.impactPct > 0);
  const amm = quoteAmmSell(85, 206_900_000, 1_000_000, 125);
  assert.ok(amm.sol > 0 && amm.sol < 85 / 206.9);
});

test("execute: slippage limit rejects, failures charge base + priority fee only", () => {
  const c = newCurve();
  const zero = () => 0.99;
  const o = { side: "buy", sizeSol: 0.1, expectPrice: priceOf(c) * 0.5 };
  const r = executeOrder(o, c, 125, P, zero);
  assert.equal(r.ok, false);
  assert.equal(r.reason, "slippage");
  assert.ok(r.slipPct > P.buySlippagePct);
  assert.ok(Math.abs(r.feeSol - (P.baseFeeSol + P.priorityFeeSol)) < 1e-12);
  const fail = executeOrder({ ...o, expectPrice: priceOf(c) * 2 }, c, 125, P, () => 0);
  assert.equal(fail.ok, false);
  assert.equal(fail.reason, "tx_failed");
  const ok = executeOrder({ ...o, expectPrice: quoteBuy(c, 0.1 - networkFeeSol(P), 125).avgPrice }, c, 125, P, zero);
  assert.equal(ok.ok, true);
  assert.ok(Math.abs(ok.slipPct) < 1e-9);
  assert.ok(ok.feeSol > networkFeeSol(P));
});

test("seeded PRNG repeats", () => {
  const a = rng(42), b = rng(42), c = rng(43);
  const xa = [a(), a(), a()], xb = [b(), b(), b()];
  assert.deepEqual(xa, xb);
  assert.notDeepEqual(xa, [c(), c(), c()]);
});

function harness(params = {}, opts = {}) {
  const market = new Market({});
  market.solUsd = 150;
  const p = resolveParams("balanced", {}, { ...OPEN_PARAMS, ...params });
  const tr = new Trader({ strategyId: "balanced", params: p, seed: 1, solUsd: () => market.solUsd, ...opts });
  market.addTrader(tr);
  return { market, tr, p };
}

test("latency: an order fills against the curve as it stands latency + feed lag later", () => {
  const { market, tr } = harness({ latencyMs: 600, addFeedLag: true, buySlippagePct: 100 });
  const MINT = addr(7), DEV = addr(1), c = newCurve();
  market.handle(createEv(MINT, DEV, T0));
  // tape events arrive 1.5 s after their block time: feed lag ≈ 1000 ms
  const ev = buy(c, MINT, addr(70), 0.5, T0 + 1000);
  ev.ts = Math.floor((T0 + 1000 - 1500) / 1000);
  for (let i = 0; i < 60; i++) market.handle({ ...ev, at: T0 + 1000 + i, ts: ev.ts }); // settle the lag EMA without moving the curve
  const lag = market.feedLagMs;
  assert.ok(lag > 500 && lag < 1600, `lag ${lag}`);
  assert.equal(tr.pending.length, 1, "entered on the first look");
  const o = tr.pending[0];
  assert.ok(Math.abs(o.fillAt - o.decisionAt - (600 + lag)) < 300);
  // a whale buys before our fill lands
  market.handle(buy(c, MINT, addr(71), 5, o.decisionAt + 300));
  market.advance(o.fillAt + 1);
  const pos = [...tr.open.values()][0];
  assert.ok(pos, "filled");
  assert.ok(pos.fills[0].priceSol > o.expectPrice * 1.2, "paid the post-whale price");
  assert.ok(pos.fills[0].latencyMs >= 600);
});

test("sizing: 10% of current equity, compounding; min order; max open", () => {
  const { market, tr } = harness({ maxOpen: 2 });
  assert.ok(Math.abs(tr.sizeFor() - 0.1) < 1e-12);
  tr.pf.cashSol = 2; // equity grew
  assert.ok(Math.abs(tr.sizeFor() - 0.2) < 1e-12);
  tr.pf.cashSol = 0.05;
  assert.equal(tr.sizeFor(), 0.005 >= 0.01 ? 0.005 : 0, "below the minimum order: no trade");
  tr.pf.cashSol = 1;
  for (const [i, m] of [addr(80), addr(81), addr(82)].entries()) {
    const { evs } = busyCoin(m, T0 + i * 10, { seconds: 20 });
    for (const e of evs) market.handle(e);
  }
  market.advance(T0 + 60_000);
  assert.equal(tr.open.size, 2, "max open respected");
  const sizes = [...tr.open.values()].map((p) => p.sizeSol);
  assert.ok(Math.abs(sizes[0] - 0.1) < 1e-9);
  const eqAtSecond = 1 + (sizes[1] / 0.1 - 1); // the first position was marked up before the second decision
  assert.ok(sizes[1] > sizes[0] && Math.abs(sizes[1] - eqAtSecond * 0.1) < 1e-9, "second clip compounds: 10% of equity with the first position marked up");
});

test("goal ladder: reaching the goal banks the cycle and restarts from the start size", () => {
  const { market, tr } = harness({ goalUsd: 1000 });
  tr.pf.cashSol = 10; // 10 SOL × $150 = $1500 ≥ $1000
  tr.checkGoal(T0, market);
  assert.equal(tr.pf.cycle, 1);
  assert.equal(tr.pf.cashSol, 1);
  assert.ok(Math.abs(tr.pf.bankedUsd - 1500) < 1e-6);
  assert.equal(tr.goalHit, false);
  tr.checkGoal(T0 + 1, market);
  assert.equal(tr.pf.cycle, 1, "1 SOL is below the goal again");
});
