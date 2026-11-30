#!/usr/bin/env node
/**
 * probe.js — print decoded live pump.fun events and counts. Network check, not a test.
 *
 *   node core/scripts/probe.js [seconds=30] [--quiet] [--fixtures <dir>] [--no-pp]
 *
 * --fixtures saves the raw log lines of a few transactions per event kind
 * (trade, create, complete, migrate) so tests can decode captured real bytes.
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { decodeLogs, PUMP_PROGRAM, priceOf, mcapOf, bondingPctOf } from "../src/trench/decode.js";
import { createLiveTape } from "../src/trench/live.js";

const args = process.argv.slice(2);
const secs = Number(args.find((a) => /^\d+$/.test(a)) || 30);
const quiet = args.includes("--quiet");
const fixIdx = args.indexOf("--fixtures");
const fixDir = fixIdx >= 0 ? args[fixIdx + 1] : null;

const counts = {};
const fixtures = { trade: [], create: [], complete: [], migrate: [] };
const kindName = { T: "trade", C: "create", X: "complete", M: "migrate" };
let printed = 0;

// Raw socket for fixture capture (logs as delivered), decode via the same function the engine uses.
const tape = createLiveTape({
  pumpportal: !args.includes("--no-pp"),
  log: Object.assign((...a) => console.error(...a), { warn: (...a) => console.error(...a), error: (...a) => console.error(...a) }),
  onEvent(ev) {
    counts[ev.k] = (counts[ev.k] || 0) + 1;
    if (quiet) return;
    if (ev.k === "T" && printed++ < 40) {
      console.log(`T ${ev.buy ? "BUY " : "SELL"} ${ev.mint.slice(0, 8)}… ${(ev.sol / 1e9).toFixed(4)} SOL ${(ev.tok / 1e6).toFixed(0)} tok px=${priceOf(ev.vs, ev.vt).toExponential(3)} mcap=${mcapOf(ev.vs, ev.vt).toFixed(1)} SOL bond=${bondingPctOf(ev.rt).toFixed(1)}% fee=${ev.fee} cfee=${ev.cfee} xfee=${ev.xfee} ix=${ev.ix} lag=${ev.at - ev.ts * 1000}ms`);
    }
    if (ev.k === "C") console.log(`C CREATE ${ev.mint} ${JSON.stringify(ev.symbol)} ${JSON.stringify(ev.name)} creator=${ev.creator.slice(0, 8)} vs=${ev.vs} vt=${ev.vt} rt=${ev.rt} supply=${ev.supply} mayhem=${ev.mayhem} uri=${ev.uri.slice(0, 60)}`);
    if (ev.k === "X") console.log(`X COMPLETE ${ev.mint} sig=${ev.sig}`);
    if (ev.k === "M") console.log(`M MIGRATE ${ev.mint} pool=${ev.pool} sol=${ev.sol / 1e9} tok=${ev.tok / 1e6} poolFee=${ev.poolFee / 1e9} sig=${ev.sig}`);
    if (ev.k === "P" && printed < 200) console.log(`P PUMPPORTAL ${ev.mint} ${JSON.stringify(ev.symbol)} mcap=${ev.mcapSol}`);
  },
});

let raw = null;
if (fixDir) {
  raw = new WebSocket("wss://api.mainnet-beta.solana.com");
  raw.onopen = () => raw.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "logsSubscribe", params: [{ mentions: [PUMP_PROGRAM] }, { commitment: "processed" }] }));
  raw.onmessage = (m) => {
    const j = JSON.parse(m.data);
    const v = j.params?.result?.value;
    if (!v || v.err) return;
    for (const ev of decodeLogs(v.logs)) {
      const k = kindName[ev.k];
      if (k && fixtures[k].length < (k === "trade" ? 12 : 4) && !fixtures[k].some((f) => f.sig === v.signature)) {
        fixtures[k].push({ sig: v.signature, slot: j.params.result.context.slot, logs: v.logs, decoded: ev });
      }
    }
  };
}

tape.start();
const tick = setInterval(() => console.error("[probe]", JSON.stringify(tape.stats()), JSON.stringify(counts)), 10_000);
setTimeout(() => {
  clearInterval(tick);
  console.log("\nSUMMARY", JSON.stringify({ seconds: secs, counts, stats: tape.stats() }));
  tape.stop();
  if (fixDir) {
    mkdirSync(fixDir, { recursive: true });
    for (const [k, list] of Object.entries(fixtures)) if (list.length) writeFileSync(join(fixDir, `pump-${k}.json`), JSON.stringify(list, null, 1));
    console.log("fixtures:", Object.fromEntries(Object.entries(fixtures).map(([k, v]) => [k, v.length])));
    raw?.close();
  }
  setTimeout(() => process.exit(0), 200);
}, secs * 1000);
