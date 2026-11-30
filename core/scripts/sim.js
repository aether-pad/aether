#!/usr/bin/env node
/**
 * sim.js — replay strategies over a recorded tape and print a table. Offline.
 *
 *   node core/scripts/sim.js <tape.jsonl.gz> [--strategies a,b,c] [--seed 1] [--start 1] [--json] [--set key=value ...] [--trades]
 *
 * The same tape and seed always give the same numbers.
 */
import { loadTape } from "../src/trench/tape.js";
import { replay } from "../src/trench/sim.js";
import { STRATEGY_IDS } from "../src/trench/strategies.js";
import { LIMITS } from "../src/trench/fill.js";

const args = process.argv.slice(2);
const arg = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const path = args.find((a) => !a.startsWith("--") && (a.endsWith(".gz") || a.endsWith(".jsonl")));
if (!path) { console.error("usage: sim.js <tape.jsonl.gz> [--strategies a,b] [--seed n]"); process.exit(2); }
const strategies = (arg("--strategies", STRATEGY_IDS.join(","))).split(",");
const seed = Number(arg("--seed", "1"));
const startSol = Number(arg("--start", "1"));
const params = {};
args.forEach((a, i) => { if (a === "--set") { const [k, v] = String(args[i + 1]).split("="); params[k] = v; } });

const t0 = Date.now();
const events = await loadTape(path);
const loadMs = Date.now() - t0;
const out = await replay(events, { strategies, seed, startSol, params });

if (args.includes("--json")) { console.log(JSON.stringify({ meta: out.meta, results: Object.fromEntries(Object.entries(out.results).map(([k, v]) => [k, { ...v, equity: undefined }])) }, null, 1)); process.exit(0); }

const m = out.meta;
console.log(`tape ${path}`);
console.log(`events ${m.events} over ${m.tapeMinutes.toFixed(1)} min (T ${m.counts.T}, creates ${m.counts.C}, completes ${m.counts.X}, migrations ${m.counts.M}, metadata ${m.counts.U}); replay ${m.wallMs} ms (load ${loadMs} ms); seed ${seed}; start ${startSol} SOL; mean feed lag ${m.feedLagMs} ms; wallets tracked by tape ${m.tracked}`);
const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);
console.log(pad("strategy", 16) + lpad("trades", 7) + lpad("W/L", 8) + lpad("win%", 6) + lpad("pnl SOL", 10) + lpad("pnl%", 8) + lpad("avgW%", 7) + lpad("avgL%", 7) + lpad("best%", 7) + lpad("worst%", 8) + lpad("maxDD%", 7) + lpad("fees", 8) + lpad("hold s", 7) + lpad("skip", 6) + lpad("fail", 5) + "  exits");
for (const [id, r] of Object.entries(out.results)) {
  const exits = Object.entries(r.byExit).map(([k, v]) => `${k}:${v.trades}`).join(" ");
  console.log(pad(id, 16) + lpad(r.trades, 7) + lpad(`${r.wins}/${r.losses}`, 8) + lpad(Math.round(r.winRate * 100), 6) + lpad(r.pnlSol.toFixed(4), 10) + lpad(r.pnlPct.toFixed(1), 8) + lpad(r.avgWinPct.toFixed(1), 7) + lpad(r.avgLossPct.toFixed(1), 7) + lpad(r.bestPct.toFixed(1), 7) + lpad(r.worstPct.toFixed(1), 8) + lpad(r.maxDrawdownPct.toFixed(1), 7) + lpad(r.feesSol.toFixed(4), 8) + lpad(r.avgHoldSec, 7) + lpad(r.skipped, 6) + lpad(r.failedFills, 5) + "  " + exits);
}
if (args.includes("--trades")) {
  for (const tr of out.traders) {
    console.log(`\n${tr.strategyId}:`);
    for (const p of tr.closed) console.log(`  ${p.symbol.padEnd(12)} ${p.lane.padEnd(9)} score ${p.entryScore}  ${p.pnlPct.toFixed(1).padStart(7)}%  peak ${p.peakPct.toFixed(1)}%  ${((p.closedAt - p.openedAt) / 1000).toFixed(0)}s  ${p.exitReason}  fills ${p.fills.map((f) => f.reason + ":" + f.slipPct + "%/" + f.latencyMs + "ms").join(",")}`);
  }
}
console.log("\nWhat the fill model cannot capture:");
for (const l of LIMITS) console.log("  - " + l);
