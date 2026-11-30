/**
 * The Auto strategy's adapter (core/src/trench/adapt.js): bounds, mutation,
 * scoring, switching to a shadow that clearly did better, sitting out when
 * everything loses, and never touching the owner's sizing.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Adapter, TUNABLE, OWNER_KEYS, bounded, mutate, scoreTrades, tunables } from "../src/trench/adapt.js";
import { Trader } from "../src/trench/trader.js";
import { resolveParams, parsePairs } from "../src/trench/strategies.js";
import { rng } from "../src/trench/fill.js";

function fakeMarket() {
  return { traders: [], clock: 0, tokens: new Map(), addTrader(t) { this.traders.push(t); }, removeTrader(t) { this.traders = this.traders.filter((x) => x !== t); } };
}
const closed = (n, pnlPct, at = 1000) => Array.from({ length: n }, (_, i) => ({ closedAt: at + i, pnlSol: pnlPct / 100, sizeSol: 1, x: { cost: 1 } }));

test("bounded() clamps numbers to their range and step, drops unknown keys and bad choices", () => {
  const b = bounded({ stopPct: 99, entryFresh: 41.4, entryMode: "yolo", lanes: "fresh", sizePct: 50, nonsense: 1 });
  assert.equal(b.stopPct, TUNABLE.stopPct[1]);
  assert.equal(b.entryFresh, 41);
  assert.equal(b.entryMode, undefined);
  assert.equal(b.lanes, "fresh");
  assert.equal(b.sizePct, undefined, "sizing is the owner's, never tunable");
  for (const k of OWNER_KEYS) assert.ok(!(k in TUNABLE), k + " must not be tunable");
});

test("mutate() stays inside the bounds", () => {
  const r = rng(3);
  let t = tunables(resolveParams("auto"));
  for (let i = 0; i < 500; i++) {
    t = mutate(t, r, 4);
    for (const [k, v] of Object.entries(t)) {
      const b = TUNABLE[k];
      if (Array.isArray(b)) assert.ok(v >= b[0] - 1e-9 && v <= b[1] + 1e-9, `${k}=${v}`);
      else if (b.lanes) assert.ok(String(v).split(",").every((l) => ["fresh", "momentum", "bonding", "copy"].includes(l)), `${k}=${v}`);
      else assert.ok(b.choices.includes(v), `${k}=${v}`);
    }
  }
});

test("scoreTrades: return on the SOL put in over the recent window", () => {
  const s = scoreTrades([...closed(10, -10, 0), ...closed(10, 20, 100)], 50, 40);
  assert.deepEqual([s.trades, s.retPct, s.winRate], [10, 20, 1]);
});

test("parsePairs reads ladders and milestones", () => {
  assert.deepEqual(parsePairs("50:10, 100:15,bad,25:5"), [[100, 15], [50, 10], [25, 5]]);
});

function setup(cfgOver = {}) {
  const market = fakeMarket();
  const main = new Trader({ id: "main", strategyId: "auto", params: resolveParams("auto", {}, { sizePct: 0.3, startSol: 128 }), startSol: 128 });
  const cfg = { enabled: true, shadows: 2, presets: "confirm_scalper,balanced", evalEveryMin: 20, minTrades: 12, windowTrades: 40, marginPct: 1.5, sitOutBelowPct: -4, adaptLive: false, ...cfgOver };
  const events = [];
  const ad = new Adapter({ market, main, cfg: () => cfg, hooks: { switched: (r) => events.push(["switch", r]), sitOut: (on) => events.push(["sit", on]) } });
  ad.start(1);
  return { market, main, ad, events, cfg };
}

test("start: a champion shadow, the presets and the variations trade beside the main trader", () => {
  const { market, ad } = setup();
  assert.equal(ad.shadows.filter((s) => s.kind === "champion").length, 1);
  assert.deepEqual(ad.shadows.filter((s) => s.kind === "preset").map((s) => s.name).sort(), ["balanced", "confirm_scalper"]);
  assert.equal(ad.shadows.filter((s) => s.kind === "variant").length, 2);
  assert.equal(market.traders.length, ad.shadows.length);
  for (const s of ad.shadows) assert.equal(s.trader.mode, "paper");
});

test("a challenger that clearly did better is promoted; sizing stays the owner's", () => {
  const { main, ad, events } = setup();
  const champ = ad.shadows.find((s) => s.kind === "champion");
  const bal = ad.shadows.find((s) => s.name === "balanced");
  champ.trader.closed.push(...closed(20, -2));
  bal.trader.closed.push(...closed(20, 6));
  ad.evaluate(10_000);
  assert.equal(events[0]?.[0], "switch");
  assert.equal(ad.champion.name, "balanced");
  assert.equal(main.p.sizePct, 0.3);
  assert.equal(main.p.startSol, 128);
  assert.equal(main.p.lanes, resolveParams("balanced").lanes, "balanced's lanes now drive the main trader");
  assert.equal(ad.history.at(-1).kind, "switch");
});

test("no switch on too few trades or a thin edge", () => {
  const { ad, events } = setup();
  const champ = ad.shadows.find((s) => s.kind === "champion");
  champ.trader.closed.push(...closed(20, 2));
  ad.shadows.find((s) => s.name === "balanced").trader.closed.push(...closed(5, 50));
  ad.shadows.find((s) => s.name === "confirm_scalper").trader.closed.push(...closed(20, 3));
  ad.evaluate(10_000);
  assert.equal(events.length, 0);
});

test("everything losing → sit out new entries; something making money → back in", () => {
  const { main, ad, events } = setup({ shadows: 0 });
  for (const s of ad.shadows) s.trader.closed.push(...closed(20, -8));
  ad.evaluate(10_000);
  assert.equal(main.sitOut, true);
  assert.deepEqual(events.at(-1), ["sit", true]);
  // a preset turns positive by more than the margin: it is promoted and entries resume
  ad.shadows.find((s) => s.name === "confirm_scalper").trader.closed.push(...closed(30, 5, 50_000));
  ad.evaluate(20_000);
  assert.equal(main.sitOut, false);
});

test("live mode: nothing changes unless adaptLive is on", () => {
  const { main, ad, events } = setup();
  main.mode = "live";
  ad.shadows.find((s) => s.kind === "champion").trader.closed.push(...closed(20, -5));
  ad.shadows.find((s) => s.name === "balanced").trader.closed.push(...closed(20, 9));
  ad.evaluate(10_000);
  assert.equal(events.length, 0);
});

test("stop() removes every shadow from the market", () => {
  const { market, ad } = setup();
  ad.stop();
  assert.equal(market.traders.length, 0);
});
