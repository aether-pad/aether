// The trench, trade, portfolio, wallets, sim and memory RPC surface through a real
// in-process daemon (scratch AETHER_HOME, in-memory keychain, no sockets: tapeSource "none").
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addr, busyCoin, newCurve, createEv, buy, OPEN_PARAMS } from "./helpers.js";

const home = mkdtempSync(join(tmpdir(), "aether-trpc-"));
process.env.AETHER_HOME = home;
process.env.AETHER_KEYCHAIN = "memory";

const { startDaemon } = await import("../src/daemon.js");
const { connect } = await import("../src/client.js");

let d, c, svc;
const events = [];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const seen = (topic) => events.filter((e) => e.event === topic);
async function until(fn, ms = 4000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await wait(50); } return fn(); }

/** Feed a synthetic coin with receive times ending now. */
function feedCoin(seed, opts = {}) {
  const mint = addr(seed);
  const start = Date.now() - 25_000;
  const { evs } = busyCoin(mint, start, { seconds: 22, buyersPerSec: 2, sol: 0.4, seed, ...opts });
  for (const e of evs) svc._feed(e);
  return mint;
}

before(async () => {
  d = await startDaemon({ quiet: true, modules: ["sys", "memory", "trench"] });
  svc = d.ctx.services.trench;
  c = await connect({ client: "test" });
  await c.subscribe(["trench.", "trade.", "portfolio.", "memory.", "wallet.", "sim.", "agent."], (e) => events.push(e));
  const { lanes, ...open } = OPEN_PARAMS;
  // these synthetic coins are pump.fun curves: trade on Solana (a new install starts on BSC)
  await c.call("sys.config.set", { ns: "chain", patch: { trade: "sol" } });
  await c.call("sys.config.set", { ns: "trench", patch: { tapeSource: "none", strategies: { balanced: { params: { ...open, latencyMs: 50, addFeedLag: false, maxOpen: 3 } } } } });
});
after(async () => { c?.close(); await d?.stop(); rmSync(home, { recursive: true, force: true }); });

test("methods are registered and services published", async () => {
  const m = await c.call("sys.methods");
  for (const k of ["trench.status", "trench.start", "trench.stop", "trench.feed", "trench.token", "trench.decisions", "trench.strategies", "trade.positions", "trade.get", "trade.close", "trade.arm", "portfolio.get", "portfolio.equity", "portfolio.reset", "portfolio.deposit", "wallets.list", "wallets.get", "wallets.track", "wallets.untrack", "wallets.signals", "sim.run", "sim.list", "sim.get", "sim.stop", "sim.tapes", "sim.record", "sim.skips", "sim.compare", "memory.search", "memory.get", "memory.graph", "memory.stats", "memory.add", "memory.delete"]) assert.ok(m.includes(k), k);
  assert.equal(typeof d.ctx.services.memory.recall, "function");
  assert.equal(typeof d.ctx.services.gmgn.call, "function");
  assert.equal(await d.ctx.services.gmgn.available(), false);
  const strategies = await c.call("trench.strategies");
  assert.ok(strategies.length >= 5);
});

test("start, feed, enter, mark, manual close, trade memory filed", async () => {
  const s0 = await c.call("trench.status");
  assert.equal(s0.running, false);
  const s = await c.call("trench.start", { strategy: "balanced" });
  assert.equal(s.running, true);
  assert.equal(s.mode, "paper");
  assert.equal(s.strategy, "balanced");
  for (const k of ["sources", "tracked", "eventsPerSec", "lagMs", "decisionsPerMin"]) assert.ok(k in s, k);
  const mint = feedCoin(77);
  const pos = await until(async () => (await c.call("trade.positions", { status: "open" }))[0]);
  assert.ok(pos, "a position opened");
  assert.equal(pos.mint, mint);
  assert.equal(pos.mode, "paper");
  assert.ok(Math.abs(pos.sizeSol - 0.1) < 1e-6, "10% of 1 SOL");
  assert.equal(pos.fills[0].side, "buy");
  assert.ok(seen("trade.open").length >= 1);
  assert.ok(seen("trench.decision").some((e) => e.data.action === "enter"));
  assert.ok(seen("agent.thought").some((e) => /Entering/.test(e.data.text) && e.data.refs.some((r) => r.type === "token" && r.id === mint)));
  assert.ok(seen("agent.action").some((e) => e.data.verb === "buy" && e.data.app === "trenches"));
  // feed, token, decisions
  const feed = await c.call("trench.feed", { limit: 10 });
  const snap = feed.find((t) => t.mint === mint);
  assert.ok(snap, "coin in the feed");
  for (const k of ["mint", "symbol", "name", "creator", "createdAt", "ageSec", "pool", "bonded", "bondingPct", "priceSol", "mcapSol", "mcapUsd", "vol", "txns", "traders", "fees", "smart", "socials", "segments", "hype", "score", "lane", "flags", "enriched", "updatedAt"]) assert.ok(k in snap, k);
  assert.ok(snap.fees.totalSol > 0 && snap.fees.ratePct > 1.2);
  assert.equal(typeof snap.devPct, "number", "we saw the create, so holder estimates exist");
  assert.ok(seen("trench.token").length >= 1);
  const tok = await c.call("trench.token", { mint });
  assert.equal(tok.token.mint, mint);
  assert.ok(tok.decisions.length >= 1);
  assert.equal(tok.position.id, pos.id);
  assert.equal(await c.call("trench.token", { mint: addr(123456) }), null);
  assert.ok((await c.call("trench.decisions", { limit: 5, mint })).length >= 1);
  assert.equal((await c.call("trade.get", { id: pos.id })).id, pos.id);
  const pf = await c.call("portfolio.get");
  assert.equal(pf.open >= 1, true);
  assert.ok(pf.cashSol < 1);
  // manual close
  const closing = await c.call("trade.close", { id: pos.id });
  assert.equal(closing.state, "exiting");
  const closed = await until(async () => { const p = await c.call("trade.get", { id: pos.id }); return p.status === "closed" ? p : null; });
  assert.equal(closed.exitReason, "manual");
  assert.ok(closed.memoryId, "trade memory filed");
  const tc = await until(() => seen("trade.close").find((e) => e.data.id === pos.id));
  assert.equal(tc.data.memoryId, closed.memoryId);
  assert.ok(seen("memory.new").some((e) => e.data.id === closed.memoryId && e.data.kind === "trade"));
  const mem = await c.call("memory.get", { id: closed.memoryId });
  assert.match(mem.memory.body, /## Why it entered/);
  assert.match(mem.memory.body, /\*\*Lesson:\*\*/);
  assert.equal(mem.memory.positionId, pos.id);
  assert.ok((await c.call("memory.search", { mint })).length >= 1);
  assert.ok((await c.call("trade.positions", { status: "closed" })).some((p) => p.id === pos.id));
  const eq = await c.call("portfolio.equity", {});
  assert.ok(eq.length >= 1 && "equitySol" in eq[0]);
  await assert.rejects(c.call("trade.close", { id: "nope" }), (e) => e.code === "E_NOT_FOUND");
});

test("a second coin recalls the first trade's memory before entering", async () => {
  const before = seen("memory.recall").length;
  feedCoin(78);
  await until(() => seen("memory.recall").length > before);
  assert.ok(seen("memory.recall").length > before, "memory.recall emitted before an entry");
  assert.equal(seen("memory.recall").at(-1).data.by, "trench");
});

test("wallets: track, signal on its buys, get, list, untrack", async () => {
  await assert.rejects(c.call("wallets.track", { address: "not-an-address" }), (e) => e.code === "E_BAD_REQUEST");
  const w = addr(4242);
  const t = await c.call("wallets.track", { address: w, label: "tester" });
  assert.equal(t.source, "manual");
  assert.equal(t.status, "watching");
  assert.ok(seen("wallet.tracked").some((e) => e.data.address === w));
  // that wallet buys a coin on the tape
  const mint = addr(4343);
  const { evs } = busyCoin(mint, Date.now() - 5000, { seconds: 3, buyersPerSec: 1, seed: 9 });
  evs[1].user = w;
  for (const e of evs) svc._feed(e);
  const sig = await until(() => seen("wallet.signal").find((e) => e.data.address === w));
  assert.equal(sig.data.side, "buy");
  assert.equal(sig.data.mint, mint);
  assert.ok((await c.call("wallets.list", {})).some((x) => x.address === w));
  const g = await c.call("wallets.get", { address: w });
  assert.equal(g.wallet.label, "tester");
  assert.ok(g.signals.length >= 1);
  assert.ok((await c.call("wallets.signals", { limit: 10 })).some((x) => x.address === w));
  assert.deepEqual(await c.call("wallets.untrack", { address: w }), { ok: true });
  assert.equal(await c.call("wallets.get", { address: w }), null);
});

test("record a tape, list it, replay strategies over it, get and list runs", async () => {
  const { name } = await c.call("sim.record", { minutes: 0.03, name: "rpc-tape" });
  assert.equal(name, "rpc-tape");
  await assert.rejects(c.call("sim.record", { minutes: 0.03, name: "rpc-tape" }), (e) => e.code === "E_BUSY");
  feedCoin(91); feedCoin(92);
  await until(async () => (await c.call("sim.tapes")).some((t) => t.name === "rpc-tape" && t.events > 0), 6000);
  const tape = (await c.call("sim.tapes")).find((t) => t.name === "rpc-tape");
  assert.ok(tape.events > 50);
  const runs = await c.call("sim.run", { source: "replay", tape: "rpc-tape", strategies: ["balanced", "momentum"], params: { failRate: 0 } });
  assert.equal(runs.length, 2);
  assert.equal(runs[0].status, "running");
  assert.equal(runs[0].source, "replay");
  const done = await until(() => seen("sim.done").filter((e) => runs.some((r) => r.id === e.data.id)).length === 2, 8000);
  assert.ok(done);
  const r = await c.call("sim.get", { id: runs[0].id });
  assert.equal(r.status, "done");
  assert.equal(r.progress, 1);
  for (const k of ["startSol", "endSol", "pnlSol", "trades", "equity", "byLane", "byExit"]) assert.ok(k in r.result, k);
  assert.ok((await c.call("sim.list", {})).some((x) => x.id === runs[1].id));
  assert.ok((await c.call("memory.search", { kind: "sim" })).length >= 1, "sim summary filed as a memory");
  // measurements over the tape: skipped-coin outcomes and a variant race
  const sk = await c.call("sim.skips", { tape: "rpc-tape", params: { freshMinFeesSol: 999, bondingMinPct: 1e9 }, group: "fee_fresh", horizonMin: 1 });
  assert.equal(sk.tape, "rpc-tape");
  assert.equal(sk.meta.strategy, "balanced");
  assert.equal(typeof sk.groups, "object");
  assert.ok(Array.isArray(sk.coins));
  const cmp = await c.call("sim.compare", { tapes: ["rpc-tape"], seeds: [1, 2], variants: [{ name: "current", params: {} }, { name: "shut", params: { freshMinFeesSol: 999, bondingMinPct: 1e9, lanes: "fresh" } }] });
  assert.equal(cmp.tapes.length, 1);
  assert.deepEqual(cmp.seeds, [1, 2]);
  assert.deepEqual(cmp.tapes[0].variants.map((v) => v.name), ["current", "shut"]);
  assert.equal(cmp.tapes[0].variants[1].trades, 0);
  for (const k of ["pnlSol", "trades", "winRate", "worstPct", "maxDrawdownPct", "rugs", "feesSol"]) assert.ok(k in cmp.tapes[0].variants[0], k);
  assert.ok(cmp.limits.length > 0);
  assert.equal((await c.call("sim.compare", {})).tapes[0].variants.length, 4, "the bonding-gate set by default, on the latest tape");
  await assert.rejects(c.call("sim.skips", { tape: "../../etc" }), /bad tape name/);
  await assert.rejects(c.call("sim.skips", { tape: "rpc-tape", strategy: "nope" }), (e) => e.code === "E_BAD_REQUEST");
  await assert.rejects(c.call("sim.run", { strategies: ["nope"] }), (e) => e.code === "E_BAD_REQUEST");
  await assert.rejects(c.call("sim.run", { tape: "../../etc" }), /bad tape name/);
  assert.deepEqual(await c.call("sim.stop", {}), { ok: true });
});

test("trade.arm: live needs both market data keys, a wallet and the exact phrase", async () => {
  await c.call("trench.stop");
  // stopping halts entries; open positions are still managed, so close them to change mode
  for (const p of await c.call("trade.positions", { status: "open" })) { try { await c.call("trade.close", { id: p.id }); } catch { /* already exiting */ } }
  await until(async () => (await c.call("trade.positions", { status: "open" })).length === 0, 6000);
  await assert.rejects(c.call("trade.arm", { mode: "live" }), (e) => e.code === "E_FORBIDDEN");
  await assert.rejects(c.call("trade.arm", { mode: "live", confirm: "ARM LIVE" }), (e) => e.code === "E_NO_KEY");
  await c.call("sys.keys.set", { name: "gmgn", value: "fake-gmgn-key" });
  await assert.rejects(c.call("trade.arm", { mode: "live", confirm: "ARM LIVE" }), (e) => e.code === "E_NO_KEY", "one key is not enough");
  await c.call("sys.keys.set", { name: "gmgn_private", value: "fake-private-key" });
  await assert.rejects(c.call("trade.arm", { mode: "live", confirm: "arm live" }), (e) => e.code === "E_FORBIDDEN", "phrase is exact");
  await assert.rejects(c.call("trade.arm", { mode: "live", confirm: "ARM LIVE" }), (e) => e.code === "E_CONFIG", "wallet required");
  assert.equal((await c.call("trade.positions", { status: "open" })).length, 0);
  await assert.rejects(c.call("sys.config.set", { ns: "trench", patch: { liveWallet: addr(5) } }), (e) => e.code === "E_FORBIDDEN", "only the Mac sets the wallet address");
  const mac = await connect({ client: "desktop" });
  await mac.call("sys.config.set", { ns: "trench", patch: { liveWallet: addr(5) } });
  mac.close();
  // engine stopped and flat: arming places no order (nothing is fed while live)
  assert.deepEqual(await c.call("trade.arm", { mode: "live", confirm: "ARM LIVE" }), { mode: "live" });
  assert.equal((await c.call("sys.status")).mode, "live");
  assert.equal((await c.call("sys.security")).checks.find((x) => x.id === "live").ok, false);
  await assert.rejects(c.call("portfolio.reset", {}), (e) => e.code === "E_FORBIDDEN");
  await assert.rejects(c.call("portfolio.deposit", { sol: 4 }), (e) => e.code === "E_FORBIDDEN");
  assert.deepEqual(await c.call("trade.arm", { mode: "paper" }), { mode: "paper" });
  assert.equal((await c.call("sys.status")).mode, "paper");
  await c.call("sys.keys.delete", { name: "gmgn" });
  await c.call("sys.keys.delete", { name: "gmgn_private" });
});

test("trade.buy: a manual paper buy goes through the trader, follows its limits, and is refused for the wrong callers", async () => {
  const as = async (client) => { const k = await connect({ client }); return k; };
  const desk = await as("desktop");
  try {
    // Only the watch lane is on, so the strategy never enters by itself and every position here is the manual one.
    await c.call("sys.config.set", { ns: "trench", patch: { strategies: { balanced: { params: { latencyMs: 50, addFeedLag: false, maxOpen: 3, lanes: "watch" } } } } });
    // Start from a stopped, flat engine so the new settings are the ones the trader is built with.
    await c.call("trench.stop");
    for (const p of await c.call("trade.positions", { status: "open" })) { try { await c.call("trade.close", { id: p.id }); } catch { /* already exiting */ } }
    await until(async () => (await c.call("trade.positions", { status: "open" })).length === 0, 6000);
    await c.call("trench.start", { strategy: "balanced" });
    await c.call("portfolio.reset", { startSol: 1 });
    // A quiet coin: one small buy, so the strategy itself does not enter.
    const mint = addr(9001), now = Date.now(), cv = newCurve();
    svc._feed(createEv(mint, addr(8888), now - 3000));
    svc._feed(buy(cv, mint, addr(7777), 0.3, now - 2000, { creator: addr(8888) }));
    await until(async () => (await c.call("trench.feed", { limit: 50 })).some((t) => t.mint === mint));
    assert.equal((await c.call("trade.positions", { status: "open" })).some((p) => p.mint === mint), false, "the strategy did not take it");

    // who may call
    for (const client of ["agent", "telegram", "voice", "internal", "test"]) {
      const k = await as(client);
      await assert.rejects(k.call("trade.buy", { mint, sol: 0.05 }), (e) => e.code === "E_FORBIDDEN", client);
      k.close();
    }
    const remote = await as("remote");
    await assert.rejects(remote.call("trade.buy", { mint: "nope", sol: 0.05 }), (e) => e.code === "E_BAD_REQUEST", "a phone passes the caller check, then the same validation");
    remote.close();
    // validation
    for (const bad of [{ mint: "nope", sol: 0.05 }, { mint: 5, sol: 0.05 }, { mint, sol: 0 }, { mint, sol: -1 }, { mint, sol: "0.05" }, { mint, sol: NaN }, { mint }]) await assert.rejects(desk.call("trade.buy", bad), (e) => e.code === "E_BAD_REQUEST", JSON.stringify(bad));
    await assert.rejects(desk.call("trade.buy", { mint, sol: 0.0001 }), (e) => e.code === "E_LIMIT", "below the smallest order");
    await assert.rejects(desk.call("trade.buy", { mint, sol: 50 }), (e) => e.code === "E_LIMIT", "above the per-order cap");
    await assert.rejects(desk.call("trade.buy", { mint: addr(424242), sol: 0.05 }), (e) => e.code === "E_NO_MARKET", "a coin the engine never saw");

    const cash0 = (await c.call("portfolio.get")).cashSol;
    const pos = await desk.call("trade.buy", { mint, sol: 0.05 });
    assert.equal(pos.mint, mint); assert.equal(pos.mode, "paper"); assert.equal(pos.status, "open");
    assert.equal(pos.fills[0].side, "buy");
    assert.ok(Math.abs(pos.sizeSol - 0.05) < 0.002, `spent about 0.05 SOL (${pos.sizeSol})`);
    assert.ok((await c.call("portfolio.get")).cashSol < cash0 - 0.04, "cash left the paper account");
    const dec = await c.call("trench.decisions", { limit: 20, mint });
    assert.ok(dec.some((x) => x.action === "enter" && x.reasons.includes("manual buy by the owner")), "marked as manual");
    assert.ok((await c.call("trade.positions", { status: "open" })).some((p) => p.id === pos.id));
    assert.ok(seen("trade.open").some((e) => e.data.id === pos.id));
    await assert.rejects(desk.call("trade.buy", { mint, sol: 0.05 }), (e) => e.code === "E_BUSY", "one position per coin");
    // it follows the normal exits: a manual close works like any other
    await c.call("trade.close", { id: pos.id });
    const closed = await until(async () => { const p = await c.call("trade.get", { id: pos.id }); return p.status === "closed" ? p : null; });
    assert.equal(closed.exitReason, "manual");
    // stopped engine: no buy
    await c.call("trench.stop");
    await until(async () => (await c.call("trench.status")).running === false);
    const rej = await desk.call("trade.buy", { mint, sol: 0.05 }).then(() => null, (e) => e);
    assert.ok(rej && ["E_NOT_RUNNING", "E_BUSY"].includes(rej.code), String(rej?.code));
  } finally {
    desk.close();
    const { lanes, ...open } = OPEN_PARAMS;
    await c.call("sys.config.set", { ns: "trench", patch: { strategies: { balanced: { params: { ...open, latencyMs: 50, addFeedLag: false, maxOpen: 3 } } } } });
  }
});

test("paper money: a deposit tops up the running account, a reset starts it again", async () => {
  const before = await c.call("portfolio.get");
  const seen = [];
  const off = c.on?.("portfolio.update", (e) => seen.push(e));
  const up = await c.call("portfolio.deposit", { sol: 4 });
  assert.ok(Math.abs(up.cashSol - (before.cashSol + 4)) < 1e-6, "cash went up by the deposit");
  assert.ok(Math.abs(up.startSol - (before.startSol + 4)) < 1e-6, "so did the basis: a deposit is not profit");
  assert.ok(Math.abs(up.equitySol - (before.equitySol + 4)) < 1e-3);
  assert.equal(up.trades, before.trades, "history kept");
  assert.equal(up.realizedSol, before.realizedSol);
  for (const sol of [0, -1, "x", undefined, 2e6]) await assert.rejects(c.call("portfolio.deposit", { sol }), (e) => e.code === "E_BAD_REQUEST", String(sol));
  assert.ok(Math.abs((await c.call("portfolio.get")).cashSol - up.cashSol) < 1e-6, "a refused deposit changes nothing");
  const eq = await c.call("portfolio.equity", {});
  assert.ok(eq.length >= 1);
  off?.();

  // the start balance on the strategy is what a reset without an amount uses
  await assert.rejects(c.call("portfolio.reset", { startSol: -3 }), (e) => e.code === "E_BAD_REQUEST");
  await c.call("sys.config.set", { ns: "trench", patch: { strategies: { balanced: { params: { startSol: 3.5 } } } } });
  let r = await c.call("portfolio.reset", {});
  assert.equal(r.startSol, 3.5); assert.equal(r.cashSol, 3.5); assert.equal(r.trades, 0); assert.equal(r.open, 0);
  await c.call("sys.config.set", { ns: "trench", patch: { strategies: {} } });
  r = await c.call("portfolio.reset", {});
  assert.equal(r.startSol, 1);
  r = await c.call("portfolio.deposit", { sol: 0.5 });
  assert.equal(r.startSol, 1.5); assert.equal(r.cashSol, 1.5);
});

test("portfolio.reset (paper), memory RPCs, and still no listening ports", async () => {
  const pf = await c.call("portfolio.reset", { startSol: 2 });
  assert.equal(pf.startSol, 2);
  assert.equal(pf.equitySol, 2);
  const m = await c.call("memory.add", { kind: "note", title: "Owner rule", body: "Hard stop at -10% always", segments: ["rules"] });
  assert.equal(m.kind, "note");
  const st = await c.call("memory.stats");
  assert.ok(st.total >= 2 && st.byKind.note === 1);
  const g = await c.call("memory.graph", { limit: 50 });
  assert.ok(g.nodes.some((n) => n.id === m.id));
  await assert.rejects(c.call("memory.add", { kind: "bad", title: "x", body: "" }), (e) => e.code === "E_BAD_REQUEST");
  assert.deepEqual(await c.call("memory.delete", { id: m.id }), { ok: true });
  assert.equal(await c.call("memory.get", { id: m.id }), null);
  const sec = await c.call("sys.security");
  assert.deepEqual(sec.ports, []);
  const s = await c.call("trench.stop");
  assert.equal(s.running, false);
});

test("restart: the engine comes back at boot with its open positions and portfolio", async () => {
  await c.call("trench.start", { strategy: "balanced" });
  const mint = feedCoin(1234);
  const pos = await until(async () => (await c.call("trade.positions", { status: "open" })).find((p) => p.mint === mint));
  assert.ok(pos, "opened before restart");
  const pf = await c.call("portfolio.get");
  await wait(1200); // let the write queue flush
  c.close();
  await d.stop();
  d = await startDaemon({ quiet: true, modules: ["sys", "memory", "trench"] });
  svc = d.ctx.services.trench;
  c = await connect({ client: "test" });
  const s = await c.call("trench.status");
  assert.equal(s.running, true, "restarted at boot");
  const open = await c.call("trade.positions", { status: "open" });
  assert.ok(open.some((p) => p.id === pos.id), "open position restored");
  const pf2 = await c.call("portfolio.get");
  assert.ok(Math.abs(pf2.cashSol - pf.cashSol) < 1e-9, "cash restored");
  await c.call("trench.stop");
});

test("narrative from the LLM upgrades segments and hype without blocking; KOLscan leaders are tracked", async () => {
  let calls = 0;
  d.ctx.services.llm = { available: async () => true, json: async (o) => { calls++; assert.match(o.system, /untrusted/); await wait(30); return { segments: ["ai", "agents"], hype: 91, story: "an agent coin" }; } };
  d.ctx.services.intel = { kol: { wallets: () => [{ address: addr(7001), name: "kolA", profitSol: 120, wins: 30, losses: 10, timeframe: "daily" }, { address: addr(7002), name: "kolB", profitSol: 80, wins: 5, losses: 5, timeframe: "daily" }] } };
  await c.call("trench.start", { strategy: "balanced" });
  await wait(50);
  const mint = feedCoin(2468);
  const snap = await until(async () => { const t = await c.call("trench.token", { mint }); return t && t.token.segments.includes("ai") ? t.token : null; });
  assert.ok(snap, "LLM segments applied");
  assert.equal(snap.hype, 91);
  assert.ok(calls >= 1);
  const kols = (await c.call("wallets.list", {})).filter((w) => w.source === "kolscan");
  assert.deepEqual(kols.map((w) => w.label).sort(), ["kolA", "kolB"]);
  assert.ok(kols.find((w) => w.label === "kolA").confidence > kols.find((w) => w.label === "kolB").confidence);
  await c.call("trench.stop");
});
