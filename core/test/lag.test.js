// The trader sits out while the feed is behind the chain.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Market } from "../src/trench/market.js";
import { Trader } from "../src/trench/trader.js";
import { resolveParams } from "../src/trench/strategies.js";
import { addr, busyCoin, OPEN_PARAMS, T0 } from "./helpers.js";

/** Replay one busy coin whose events arrive `lagMs` after their block time. */
function play(lagMs, params = {}) {
  const market = new Market({});
  market.solUsd = 150;
  const p = resolveParams("balanced", {}, { ...OPEN_PARAMS, addFeedLag: false, ...params });
  const tr = new Trader({ strategyId: "balanced", params: p, seed: 1, solUsd: () => 150 });
  const decisions = [];
  tr.hooks = { ...(tr.hooks || {}), decision: (d) => decisions.push(d) };
  market.addTrader(tr);
  const { evs } = busyCoin(addr(900), T0, { seconds: 40 });
  for (const ev of evs) market.handle({ ...ev, ts: Math.floor((ev.at - lagMs - 500) / 1000) });
  market.advance(T0 + 60_000);
  return { tr, market, decisions };
}

test("default: no entries while the feed is more than 4 s behind", () => {
  assert.equal(resolveParams("balanced", {}).maxEntryLagMs, 4000);
  const late = play(10_000);
  assert.ok(late.market.feedLagMs > 9000, `measured lag ${late.market.feedLagMs}`);
  assert.equal(late.tr.pf.trades + late.tr.open.size, 0, "nothing bought on a stale feed");
  assert.ok(late.tr.stats.skipped > 0, "the skip is counted");

  const live = play(300);
  assert.ok(live.market.feedLagMs < 2000, `measured lag ${live.market.feedLagMs}`);
  assert.ok(live.tr.pf.trades + live.tr.open.size > 0, "the same coin is bought on a live feed");
});

test("the limit can be raised or switched off", () => {
  const off = play(10_000, { maxEntryLagMs: 0 });
  assert.ok(off.tr.pf.trades + off.tr.open.size > 0);
  const wide = play(10_000, { maxEntryLagMs: 20_000 });
  assert.ok(wide.tr.pf.trades + wide.tr.open.size > 0);
});
