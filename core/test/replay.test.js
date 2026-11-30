// Tape recorder/reader round trip and replay determinism.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTapeWriter, loadTape, listTapes, tapePath, safeTapeName } from "../src/trench/tape.js";
import { replay } from "../src/trench/sim.js";
import { STRATEGY_IDS } from "../src/trench/strategies.js";
import { addr, busyCoin, newCurve, createEv, buy, sell, T0 } from "./helpers.js";

const dir = mkdtempSync(join(tmpdir(), "aether-tape-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** A synthetic 12-minute tape: many coins, some pump and dump, one migrates. */
function synthTape() {
  const evs = [{ k: "S", at: T0, usd: 150 }];
  for (let i = 0; i < 14; i++) {
    const m = addr(10_000 + i), start = T0 + i * 40_000;
    const { evs: e, curve } = busyCoin(m, start, { seconds: 60 + (i % 4) * 30, buyersPerSec: 1 + (i % 3), sol: 0.2 + (i % 5) * 0.15, seed: i + 1, creator: addr(20_000 + i) });
    evs.push(...e);
    // aftermath: dumps for some, quiet bleed for others
    let at = start + 200_000;
    for (let j = 0; j < 40; j++) {
      at += 3000;
      evs.push(i % 3 === 0 ? sell(curve, m, addr(30_000 + j), Math.floor(curve.vt * 0.01), at) : buy(curve, m, addr(31_000 + j), 0.05, at));
    }
  }
  const c = newCurve(), M = addr(40_000);
  evs.push(createEv(M, addr(40_001), T0 + 100_000));
  for (let j = 0; j < 120; j++) evs.push(buy(c, M, addr(41_000 + j), 1.2, T0 + 101_000 + j * 1500));
  evs.push({ k: "X", at: T0 + 290_000, mint: M, user: addr(1), curve: addr(2), ts: 0 });
  evs.push({ k: "M", at: T0 + 291_000, mint: M, user: addr(1), pool: addr(3), sol: 85e9, tok: 206_900_000e6, poolFee: 15e6, ts: 0 });
  evs.sort((a, b) => a.at - b.at);
  return evs;
}

test("tape: write, read back identically, list with a sidecar", async () => {
  const evs = synthTape().slice(0, 500);
  const w = createTapeWriter(dir, "unit-a");
  for (const e of evs) w.write(e);
  w.write({ k: "Q", mint: "x" }); // non-SOL quote events are not recorded
  await w.close();
  const back = await loadTape(tapePath(dir, "unit-a"));
  assert.equal(back.length, evs.length);
  assert.deepEqual(back[10], evs[10]);
  const l = listTapes(dir).find((t) => t.name === "unit-a");
  assert.equal(l.events, evs.length);
  assert.ok(l.sizeMb >= 0);
  assert.throws(() => safeTapeName("../etc/passwd"), /bad tape name/);
  assert.throws(() => safeTapeName(".hidden"), /bad tape name/);
});

test("replay: same tape + same seed → identical results for every strategy", async () => {
  const evs = synthTape();
  const a = await replay(evs, { strategies: STRATEGY_IDS, seed: 7 });
  const b = await replay(evs, { strategies: STRATEGY_IDS, seed: 7 });
  assert.deepEqual(a.results, b.results);
  const traded = Object.values(a.results).reduce((s, r) => s + r.trades, 0);
  assert.ok(traded > 0, "the synthetic tape produces trades");
  // decisions and fills line up one for one
  for (let i = 0; i < a.traders.length; i++) {
    assert.deepEqual(a.traders[i].decisions.map((d) => [d.at, d.action, d.mint]), b.traders[i].decisions.map((d) => [d.at, d.action, d.mint]));
    assert.deepEqual(a.traders[i].closed.map((p) => p.fills.map((f) => [f.at, f.sol, f.reason])), b.traders[i].closed.map((p) => p.fills.map((f) => [f.at, f.sol, f.reason])));
  }
});

test("replay: from a recorded file is the same as from memory", async () => {
  const evs = synthTape();
  const w = createTapeWriter(dir, "unit-b");
  for (const e of evs) w.write(e);
  await w.close();
  const fromFile = await replay(await loadTape(tapePath(dir, "unit-b")), { strategies: ["balanced", "fresh_scalper"], seed: 3 });
  const fromMem = await replay(evs, { strategies: ["balanced", "fresh_scalper"], seed: 3 });
  assert.deepEqual(fromFile.results, fromMem.results);
});

test("replay: a different seed changes only the random parts (failures)", async () => {
  const evs = synthTape();
  const p = { failRate: 0.5 };
  const a = await replay(evs, { strategies: ["balanced"], seed: 1, params: p });
  const b = await replay(evs, { strategies: ["balanced"], seed: 2, params: p });
  const c = await replay(evs, { strategies: ["balanced"], seed: 1, params: p });
  assert.deepEqual(a.results, c.results);
  assert.ok(a.results.balanced.failedFills > 0);
  assert.notDeepEqual(a.results, b.results, "another seed draws different failures");
});

test("replay results carry the SimResult shape and the model's limits", async () => {
  const out = await replay(synthTape(), { strategies: ["balanced"], seed: 1 });
  const r = out.results.balanced;
  for (const k of ["startSol", "endSol", "pnlSol", "pnlPct", "trades", "wins", "losses", "winRate", "avgWinPct", "avgLossPct", "bestPct", "worstPct", "maxDrawdownPct", "feesSol", "avgHoldSec", "skipped", "failedFills", "equity", "byLane", "byExit"]) assert.ok(k in r, k);
  assert.equal(r.trades, r.wins + r.losses);
  assert.ok(Math.abs(r.endSol - r.startSol - r.pnlSol) < 1e-6);
  assert.ok(out.meta.limits.length >= 5);
  assert.equal(out.market.counts.M, 1);
});

test("wallet tracker: confidence follows hit rate, trust has hysteresis, bots are never trusted", async () => {
  const { WalletTracker } = await import("../src/trench/wallets.js");
  const tr = new WalletTracker({});
  const w = tr.track(addr(8801), { source: "top_trader", confidence: 40, at: 0 });
  w.hits = 66; w.misses = 147; tr.reconfidence(w); tr.restatus(w);
  assert.ok(w.confidence < 40, `a 31% hit rate is not confidence ${w.confidence}`);
  assert.equal(w.status, "watching");
  const g = tr.track(addr(8802), { source: "top_trader", confidence: 40, at: 0 });
  g.hits = 9; g.misses = 1; tr.reconfidence(g); tr.restatus(g);
  assert.equal(g.status, "trusted", `confidence ${g.confidence}`);
  g.misses = 3; tr.reconfidence(g); tr.restatus(g);
  assert.ok(g.confidence < 70 && g.confidence >= 60);
  assert.equal(g.status, "trusted", "hysteresis keeps it trusted above 60");
  // a wallet that buys 50 different coins inside an hour is a bot
  const token = (i) => ({ mint: addr(9000 + i), symbol: "", price: 1, smart: { buys: 0, kolBuys: 0, trackedBuys: 0, wallets: [] }, early: [], paid: true });
  for (let i = 0; i < 50; i++) tr.onTrade(token(i), { user: g.address, buy: 1, sol: 1e8 }, null, 1000 + i);
  assert.ok(g.tags.includes("bot"));
  assert.equal(g.status, "muted");
});

test("wallet tracker: a wallet that trades constantly on a few coins is muted as a bot", async () => {
  const { WalletTracker } = await import("../src/trench/wallets.js");
  const tr = new WalletTracker({});
  const w = tr.track(addr(8803), { source: "top_trader", confidence: 40, at: 0 });
  const tok = { mint: addr(9100), symbol: "", price: 1, smart: { buys: 0, kolBuys: 0, trackedBuys: 0, wallets: [] }, early: [], paid: true };
  for (let i = 0; i < 300; i++) tr.onTrade(tok, { user: w.address, buy: i % 2, sol: 1e7 }, null, 1000 + i * 1000);
  assert.ok(w.tags.includes("bot"));
  assert.equal(w.status, "muted");
  assert.ok(tr.signals.length <= 241, `signals stop once muted (${tr.signals.length})`);
});
