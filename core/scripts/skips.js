#!/usr/bin/env node
/**
 * skips.js — what happened to the coins a strategy turned down. Offline.
 *
 *   node core/scripts/skips.js <tape.jsonl.gz> [more tapes] [--strategy balanced] [--set key=value ...]
 *                              [--horizon 10] [--delay 1000] [--coins fee_bonding] [--json]
 *
 * Each coin is followed from its first skip for `--horizon` minutes (or to the
 * end of the tape, or to migration). "entered" is the same measure for the
 * coins the strategy bought, as a yardstick.
 */
import { loadTape } from "../src/trench/tape.js";
import { skipOutcomes, mergeSkipOutcomes } from "../src/trench/skips.js";

const args = process.argv.slice(2);
const arg = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const valued = new Set(["--strategy", "--set", "--horizon", "--delay", "--coins"]);
const paths = args.filter((a, i) => !a.startsWith("--") && !valued.has(args[i - 1]));
if (!paths.length) { console.error("usage: skips.js <tape.jsonl.gz> [more tapes] [--strategy balanced] [--set key=value] [--horizon 10] [--coins <group>] [--json]"); process.exit(2); }
const params = {};
args.forEach((a, i) => { if (a === "--set") { const [k, v] = String(args[i + 1]).split("="); params[k] = v; } });
const opts = { strategy: arg("--strategy", "balanced"), params, horizonMin: Number(arg("--horizon", "10")), delayMs: Number(arg("--delay", "1000")) };

const results = [];
for (const p of paths) {
  const events = await loadTape(p);
  const r = await skipOutcomes(events, opts);
  r.tape = p.split("/").pop().replace(/\.jsonl(\.gz)?$/, "");
  results.push(r);
}
const merged = mergeSkipOutcomes(results);
if (args.includes("--json")) { console.log(JSON.stringify({ tapes: results.map((r) => ({ tape: r.tape, meta: r.meta, groups: r.groups })), all: merged, coins: results.flatMap((r) => r.coins.map((c) => ({ tape: r.tape, ...c }))) }, null, 1)); process.exit(0); }

const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);
function table(title, groups) {
  console.log("\n" + title);
  console.log(pad("group", 22) + lpad("coins", 6) + lpad("+25 first", 10) + lpad("-10 first", 10) + lpad(">=+50", 7) + lpad(">=+100", 7) + lpad("rugged", 7) + lpad("bonded", 7) + lpad("end<0", 7) + lpad("med peak", 9) + lpad("med end", 8) + lpad("mean end", 9));
  const order = Object.keys(groups).sort((a, b) => (a === "entered" ? -2 : a === "skipped" ? -1 : 0) - (b === "entered" ? -2 : b === "skipped" ? -1 : 0) || groups[b].coins - groups[a].coins);
  for (const k of order) {
    const g = groups[k];
    console.log(pad(k, 22) + lpad(g.coins, 6) + lpad(g.up25BeforeDown10Pct + "%", 10) + lpad(g.down10FirstPct + "%", 10) + lpad(g.reached50Pct + "%", 7) + lpad(g.reached100Pct + "%", 7) + lpad(g.ruggedPct + "%", 7) + lpad(g.bondedPct + "%", 7) + lpad(g.endedDownPct + "%", 7) + lpad(g.medianPeakPct + "%", 9) + lpad(g.medianEndPct + "%", 8) + lpad(g.meanEndPct + "%", 9));
  }
}
for (const r of results) table(`${r.tape}: ${r.meta.tapeMinutes.toFixed(1)} min, ${opts.strategy}, followed ${opts.horizonMin} min from ${opts.delayMs} ms after the decision (${r.meta.tooLate} decisions too close to the end left out)`, r.groups);
if (results.length > 1) table(`all ${results.length} tapes`, merged);
const g = arg("--coins");
if (g) {
  console.log(`\ncoins in ${g}:`);
  for (const r of results) for (const c of r.coins) {
    if (!(c.key === g || (c.kind === "guard" && c.sole && "only_" + c.key === g))) continue;
    console.log(`  ${pad(r.tape, 22)} ${pad(c.symbol || c.mint.slice(0, 6), 12)} ${pad(c.lane, 9)} score ${lpad(c.score, 5)}  bond ${lpad(Math.round(c.bondingPct ?? 0), 3)}%  fees ${lpad((c.feesTotal ?? 0).toFixed(2), 5)}  peak ${lpad(c.peakPct, 7)}%  low ${lpad(c.lowPct, 6)}%  end ${lpad(c.endPct, 7)}%  ${pad(c.first, 7)} ${c.bonded ? "bonded " : ""}${c.rugged ? "rugged " : ""} ${c.reasons.join("; ")}`);
  }
}
console.log(`\n"+25 first" = rose 25% before it fell 10%; "-10 first" = the reverse (a −10% stop would have hit). "rugged" = traded ${results[0].meta.rugDropPct}% or more below the reference price. No fills are modelled here.`);
