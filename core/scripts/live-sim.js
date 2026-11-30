#!/usr/bin/env node
/**
 * live-sim.js — prove the live path end to end: start a daemon on a SCRATCH home
 * (refuses the default home), run the main paper trader on the live tape and N
 * strategies side by side through sim.run {source:"live"}, then print the table.
 * Network tool; never places an order (paper mode, in-memory keychain).
 *
 *   AETHER_HOME=/tmp/x AETHER_KEYCHAIN=memory node core/scripts/live-sim.js [--minutes 5] [--strategy balanced] [--strategies a,b]
 */
import { join } from "node:path";
import { homedir } from "node:os";

const home = process.env.AETHER_HOME;
if (!home || home === join(homedir(), "Library", "Application Support", "Aether")) {
  console.error("set AETHER_HOME to a scratch folder (never the default home)");
  process.exit(2);
}
if (process.env.AETHER_KEYCHAIN !== "memory") { console.error("set AETHER_KEYCHAIN=memory"); process.exit(2); }

const arg = (k, d) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : d; };
const minutes = Number(arg("--minutes", "5"));
const main = arg("--strategy", "balanced");
const { startDaemon } = await import("../src/daemon.js");
const { connect } = await import("../src/client.js");
const { STRATEGY_IDS } = await import("../src/trench/strategies.js");
const strategies = arg("--strategies", STRATEGY_IDS.join(",")).split(",");

const d = await startDaemon({ quiet: true, modules: ["sys", "memory", "trench"] });
const c = await connect({ client: "live-sim" });
const counts = {};
const thoughts = [];
const runs = new Map();
await c.subscribe(["*"], (e) => {
  counts[e.event] = (counts[e.event] || 0) + 1;
  if (e.event === "agent.thought") { thoughts.push(e.data); if (thoughts.length <= 60 || /Entering|Stopped|clipping|Exiting|Recalled|Tracking|trusted/.test(e.data.text)) console.log(`  [${new Date(e.data.at).toISOString().slice(11, 19)}] ${e.data.kind.padEnd(7)} ${e.data.text}`); }
  if (e.event === "sim.done") runs.set(e.data.id, e.data);
});
console.log("security:", JSON.stringify((await c.call("sys.security")).ports), "mode:", (await c.call("sys.status")).mode);
console.log("start:", JSON.stringify(await c.call("trench.start", { strategy: main })));
const started = await c.call("sim.run", { source: "live", minutes, strategies });
console.log(`live sim: ${started.length} strategies for ${minutes} min`);
const t0 = Date.now();
const tick = setInterval(async () => {
  const s = await c.call("trench.status");
  const pf = await c.call("portfolio.get");
  console.log(`[${Math.round((Date.now() - t0) / 1000)}s] tape=${s.sources.tape} rpc=${s.sources.rpc} pp=${s.sources.pumpportal} ev/s=${s.eventsPerSec} lag=${s.lagMs}ms tracked=${s.tracked} dec/min=${s.decisionsPerMin} | main ${main}: equity ${pf.equitySol.toFixed(4)} open ${pf.open} trades ${pf.trades}`);
}, 30_000);
while (runs.size < started.length && Date.now() - t0 < (minutes + 2) * 60_000) await new Promise((r) => setTimeout(r, 2000));
clearInterval(tick);

const pf = await c.call("portfolio.get");
const closed = await c.call("trade.positions", { status: "closed", limit: 100 });
const open = await c.call("trade.positions", { status: "open" });
const mem = await c.call("memory.stats");
const feed = await c.call("trench.feed", { limit: 5 });
console.log("\nMAIN TRADER (" + main + ", paper):", JSON.stringify({ equitySol: pf.equitySol, trades: pf.trades, wins: pf.wins, losses: pf.losses, open: open.length, feesSol: pf.feesSol }));
for (const p of closed) console.log(`  ${p.symbol.padEnd(12)} ${p.lane.padEnd(9)} ${p.pnlPct.toFixed(1).padStart(7)}%  ${p.exitReason.padEnd(10)} memory ${p.memoryId ? "filed" : "-"}`);
console.log("memory:", JSON.stringify(mem.byKind), "feed top:", feed.map((t) => `${t.symbol}:${Math.round(t.score)}:${t.lane}`).join(" "));
console.log("\nLIVE SIDE-BY-SIDE (" + minutes + " min):");
console.log("strategy".padEnd(16) + "trades".padStart(7) + "W/L".padStart(8) + "pnl SOL".padStart(10) + "pnl%".padStart(8) + "maxDD%".padStart(8) + "fees".padStart(8) + "fail".padStart(6) + "  exits");
for (const r of [...runs.values()].sort((a, b) => a.strategy.localeCompare(b.strategy))) {
  const x = r.result;
  console.log(r.strategy.padEnd(16) + String(x.trades).padStart(7) + `${x.wins}/${x.losses}`.padStart(8) + x.pnlSol.toFixed(4).padStart(10) + x.pnlPct.toFixed(1).padStart(8) + x.maxDrawdownPct.toFixed(1).padStart(8) + x.feesSol.toFixed(4).padStart(8) + String(x.failedFills).padStart(6) + "  " + Object.entries(x.byExit).map(([k, v]) => `${k}:${v.trades}`).join(" "));
}
console.log("\nevents:", JSON.stringify(counts));
console.log("thoughts:", thoughts.length, "in", Math.round((Date.now() - t0) / 1000), "s");
await c.call("trench.stop");
c.close();
await d.stop();
process.exit(0);
