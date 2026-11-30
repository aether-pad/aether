#!/usr/bin/env node
/**
 * compare.js — race settings variants of one strategy over several tapes. Offline.
 *
 *   node core/scripts/compare.js <tape.jsonl.gz> [more tapes] [--strategy balanced] [--seeds 1,2,3,4,5]
 *                                [--variant name:key=value,key=value ...] [--json]
 *
 * Without --variant it runs the bonding-gate question: the current settings,
 * the bonding fee bar at 1 SOL, the steepness limit at 300% while fees are
 * climbing fast, and both. Each variant runs alone on its own copy of the
 * market, once per seed; the seed changes only the modelled fill luck.
 */
import { loadTape } from "../src/trench/tape.js";
import { compareVariants, meanOf, GATE_VARIANTS } from "../src/trench/skips.js";
import { LIMITS } from "../src/trench/fill.js";

const args = process.argv.slice(2);
const arg = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const valued = new Set(["--strategy", "--seeds", "--variant", "--start"]);
const paths = args.filter((a, i) => !a.startsWith("--") && !valued.has(args[i - 1]));
if (!paths.length) { console.error("usage: compare.js <tape.jsonl.gz> [more tapes] [--strategy balanced] [--seeds 1,2,3] [--variant name:key=value,key=value]"); process.exit(2); }
const strategy = arg("--strategy", "balanced");
const seeds = String(arg("--seeds", "1,2,3,4,5")).split(",").map(Number).filter(Number.isFinite);
const custom = [];
args.forEach((a, i) => {
  if (a !== "--variant") return;
  const [name, rest = ""] = String(args[i + 1]).split(":");
  custom.push({ name, params: Object.fromEntries(rest.split(",").filter(Boolean).map((kv) => kv.split("="))) });
});
const variants = custom.length ? [{ name: "current", params: {} }, ...custom.filter((v) => v.name !== "current")] : GATE_VARIANTS;
const startSol = arg("--start") ? Number(arg("--start")) : undefined;

const tapes = [];
for (const p of paths) {
  const events = await loadTape(p);
  const name = p.split("/").pop().replace(/\.jsonl(\.gz)?$/, "");
  const minutes = events.length ? (events[events.length - 1].at - events[0].at) / 60000 : 0;
  const rows = await compareVariants(events, { strategy, variants, seeds, startSol });
  tapes.push({ name, minutes, startedAt: events[0]?.at, rows });
}
// all tapes together: one portfolio per tape, results added up per seed
const all = variants.map((v, vi) => {
  const runs = seeds.map((seed, si) => {
    const rs = tapes.map((t) => t.rows[vi].runs[si]);
    const sum = (k) => rs.reduce((s, r) => s + (r[k] || 0), 0);
    return { seed, pnlSol: sum("pnlSol"), trades: sum("trades"), wins: sum("wins"), losses: sum("losses"), rugs: sum("rugs"), feesSol: sum("feesSol"), worstPct: Math.min(...rs.map((r) => r.worstPct)), bestPct: Math.max(...rs.map((r) => r.bestPct)), maxDrawdownPct: Math.max(...rs.map((r) => r.maxDrawdownPct)) };
  });
  return { name: v.name, params: v.params, runs, mean: meanOf(runs) };
});

if (args.includes("--json")) { console.log(JSON.stringify({ strategy, seeds, tapes, all }, null, 1)); process.exit(0); }

const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);
const sgn = (x, d = 3) => (x >= 0 ? "+" : "") + x.toFixed(d);
function table(title, rows) {
  console.log("\n" + title);
  console.log(pad("variant", 24) + lpad("net SOL", 9) + lpad("range over seeds", 20) + lpad("trades", 8) + lpad("win%", 6) + lpad("worst%", 8) + lpad("best%", 8) + lpad("maxDD%", 8) + lpad("rugs", 6) + lpad("costs", 8));
  for (const r of rows) {
    const m = r.mean;
    console.log(pad(r.name, 24) + lpad(sgn(m.pnlSol), 9) + lpad(`${sgn(m.pnlSolMin)} to ${sgn(m.pnlSolMax)}`, 20) + lpad(m.trades, 8) + lpad(Math.round(m.winRate * 100), 6) + lpad(m.worstPct, 8) + lpad(m.bestPct, 8) + lpad(m.maxDrawdownWorstPct, 8) + lpad(m.rugs, 6) + lpad(m.feesSol.toFixed(3), 8));
  }
}
console.log(`strategy ${strategy}, ${seeds.length} seed(s) per variant, each tape starts from ${startSol ?? 1} SOL`);
for (const t of tapes) table(`${t.name}: ${t.minutes.toFixed(1)} min from ${new Date(t.startedAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`, t.rows);
if (tapes.length > 1) table(`all ${tapes.length} tapes added up`, all);
console.log(`\nnet SOL = end balance minus start, after modelled network costs, pump fees and slippage; mean over seeds. trades, rugs and costs are means per seed; worst%, best% and maxDD% are the extremes over seeds. A rug is a coin that traded 70% or more below our entry within 10 minutes of the buy.`);
console.log("\nWhat the fill model cannot capture:");
for (const l of LIMITS) console.log("  - " + l);
