/**
 * Market data over HTTPS (gmgn-http.js) and the poller (gmgn-feed.js), against a fake
 * request function: auth on every call, the weight budget, the pause on a
 * rate-limit answer, field mapping, migrated coins priced into the market.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createGmgnHttp, itemOf, dexPaidOf } from "../src/trench/gmgn-http.js";
import { createGmgnFeed } from "../src/trench/gmgn-feed.js";
import { Market } from "../src/trench/market.js";

function fakeReq(answer) {
  const calls = [];
  const fn = async (r) => { calls.push(r); return answer(r, calls.length); };
  fn.calls = calls;
  return fn;
}
const ok = (data) => ({ status: 200, headers: {}, body: JSON.stringify({ code: 0, data }) });

test("every call carries the key header, a timestamp and a fresh client_id; the key never goes in the URL", async () => {
  const req = fakeReq(() => ok({ x: 1 }));
  const h = createGmgnHttp({ getKey: async () => "KEY-123456", request: req });
  await h.get("/v1/token/info", { address: "M" });
  await h.get("/v1/token/info", { address: "M" });
  const [a, b] = req.calls;
  assert.equal(a.headers["X-APIKEY"], "KEY-123456");
  assert.ok(!a.path.includes("KEY-123456"));
  const qa = new URLSearchParams(a.path.split("?")[1]), qb = new URLSearchParams(b.path.split("?")[1]);
  assert.equal(qa.get("chain"), "sol");
  assert.ok(Number(qa.get("timestamp")) > 1e9);
  assert.notEqual(qa.get("client_id"), qb.get("client_id"));
});

test("the weight budget: no-wait calls are refused once the plan share is used", async () => {
  let t = 1_000_000;
  const req = fakeReq(() => ok({ rank: [] }));
  const h = createGmgnHttp({ getKey: async () => "k".repeat(10), request: req, plan: () => "free", budgetPct: () => 60, now: () => t });
  // free 5/s × 60% = 3 weight/s; rank costs 3
  await h.rank({});
  await assert.rejects(h.rank({}), /budget/);
  t += 1100;
  await h.rank({});
  assert.equal(req.calls.length, 2);
});

test("a rate-limit answer pauses every call until its reset time", async () => {
  let t = 2_000_000;
  const req = fakeReq((r, n) => (n === 1 ? { status: 429, headers: { "x-ratelimit-reset": String(Math.floor(t / 1000) + 20) }, body: JSON.stringify({ code: 429, error: "RATE_LIMIT_BANNED" }) } : ok({})));
  const h = createGmgnHttp({ getKey: async () => "k".repeat(10), request: req, now: () => t });
  await assert.rejects(h.get("/v1/token/info", { address: "A" }), /rate limit/);
  await assert.rejects(h.get("/v1/token/info", { address: "A" }), /paused/);
  assert.equal(req.calls.length, 1, "nothing was sent while banned (each request would extend it)");
  t += 22_000;
  await h.get("/v1/token/info", { address: "A" });
  assert.equal(req.calls.length, 2);
});

test("a route the plan does not include is parked instead of retried", async () => {
  const req = fakeReq(() => ({ status: 403, headers: {}, body: JSON.stringify({ code: 403, error: "PLAN_UPGRADE_REQUIRED" }) }));
  const h = createGmgnHttp({ getKey: async () => "k".repeat(10), request: req });
  await assert.rejects(h.get("/v1/market/token_kline", {}), /plan/);
  await assert.rejects(h.get("/v1/market/token_kline", {}), /not in this data plan/);
  assert.equal(req.calls.length, 1);
});

test("trenches asks for real types and pump.fun platforms; items parse string numbers and DEX-paid flags", async () => {
  const req = fakeReq(() => ok({}));
  const h = createGmgnHttp({ getKey: async () => "k".repeat(10), request: req });
  await h.trenches({});
  const body = JSON.parse(req.calls[0].body);
  assert.deepEqual(Object.keys(body).sort(), ["completed", "near_completion", "new_creation", "version"]);
  assert.ok(body.new_creation.launchpad_platform.includes("Pump.fun"));
  const x = itemOf({ address: "M", usd_market_cap: "25000.5", top_10_holder_rate: "0.31", dexscr_update_link: 1, creator_token_status: "creator_close", created_timestamp: 1794700000 });
  assert.equal(x.mcapUsd, 25000.5);
  assert.equal(Math.round(x.top10Pct), 31);
  assert.equal(x.dexPaid, true);
  assert.equal(x.devSold, true);
  assert.equal(x.createdAt, 1794700000000);
  assert.equal(dexPaidOf({}), undefined, "no fields = unknown, not false");
  assert.equal(dexPaidOf({ dexscr_ad: 0, dexscr_update_link: 0 }), false);
});

test("the feed prices migrated coins into the market, marks trending coins and fills holder data", async () => {
  const market = new Market({});
  market.solUsd = 100;
  market.keepMigratedUsd = 20_000;
  const now = Date.now();
  market.handle({ k: "T", at: now, mint: "LIVE", user: "u", buy: true, sol: 1e8, tok: 1e9, vs: 31e9, vt: 1.07e15, rs: 1e9, rt: 7.9e14, fee: 0, cfee: 0, ts: Math.floor(now / 1000) });
  const data = {
    new_creation: [{ address: "LIVE", top_10_holder_rate: "0.2", dexscr_ad: 1 }],
    completed: [{ address: "MIG", symbol: "MIG", usd_market_cap: "50000", total_supply: "1000000000", open_timestamp: Math.floor(now / 1000) - 60 }, { address: "SMALL", usd_market_cap: "9000" }],
  };
  const req = fakeReq((r) => (r.path.startsWith("/v1/trenches") ? ok(data) : ok({ rank: [{ address: "LIVE", rank: 3 }] })));
  const http = createGmgnHttp({ getKey: async () => "k".repeat(10), request: req, budgetPct: () => 90 });
  const feed = createGmgnFeed({ http, market, emit: (ev) => market.handle(ev), cfg: () => ({ trenchesSec: 3, rankSec: 5, heldSec: 4 }), keepMigratedUsd: () => 20_000 });
  await feed._poll.trenches();
  await feed._poll.rank();
  const live = market.tokens.get("LIVE");
  assert.equal(Math.round(live.gmgn.top10Pct), 20);
  assert.equal(live.dexPaid, true);
  assert.equal(live.trend.rank, 3);
  assert.equal(live.signals(Date.now()).trendRank, 3);
  const mig = market.tokens.get("MIG");
  assert.ok(mig?.migrated, "a migrated coin worth $50k joins the board");
  assert.equal(Math.round(mig.mcapSol * market.solUsd), 50_000);
  assert.equal(market.tokens.has("SMALL"), false, "a $9k migrated coin stays off");
  assert.equal(market.ammPrices, true);
});
