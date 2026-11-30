#!/usr/bin/env node
/**
 * record.js — record the live pump.fun tape without a daemon. Network tool.
 *
 *   node core/scripts/record.js --minutes 20 [--name tape-name] [--dir <tapes dir>] [--rpc wss://…]
 *
 * Writes <dir>/<name>.jsonl.gz plus a <name>.json sidecar. The default dir is
 * $AETHER_HOME/tapes (so point AETHER_HOME at a scratch folder). Also records SOL/USD
 * (S events) and token metadata fetched from create URIs (U events), so replays
 * see exactly what the live engine would have seen.
 */
import { join } from "node:path";
import { createLiveTape } from "../src/trench/live.js";
import { createTapeWriter } from "../src/trench/tape.js";
import { createMetaFetcher } from "../src/trench/meta.js";
import { createSolPrice } from "../src/trench/solprice.js";
import { PATHS } from "../src/paths.js";

const arg = (k, d) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : d; };
const minutes = Number(arg("--minutes", "20"));
const name = arg("--name", "tape-" + new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-"));
const dir = arg("--dir", PATHS.tapes);
const rpc = arg("--rpc", null);

const writer = createTapeWriter(dir, name, { source: "live", note: `record.js ${minutes} min` });
const counts = {};
const meta = createMetaFetcher({ onMeta: (mint, m) => { const ev = { k: "U", at: Date.now(), mint, ...m }; writer.write(ev); counts.U = (counts.U || 0) + 1; } });
const sol = createSolPrice({ onChange: (p) => { writer.write({ k: "S", at: Date.now(), usd: p.usd, source: p.source }); counts.S = (counts.S || 0) + 1; } });
const logf = Object.assign((...a) => console.error(new Date().toISOString(), ...a), { warn: (...a) => console.error("WARN", ...a), error: (...a) => console.error("ERR", ...a) });

const tape = createLiveTape({
  getRpcUrl: async () => rpc,
  log: logf,
  onEvent(ev) {
    if (ev.k === "Q") { counts.Q = (counts.Q || 0) + 1; return; }
    writer.write(ev);
    counts[ev.k] = (counts[ev.k] || 0) + 1;
    if (ev.k === "C" || ev.k === "P") meta.enqueue(ev.mint, ev.uri);
  },
});

await sol.refresh();
writer.write({ k: "S", at: Date.now(), usd: sol.usd(), source: sol.get().source });
sol.start();
tape.start();
console.error(`recording ${minutes} min → ${join(dir, name)}.jsonl.gz  (SOL $${sol.usd()} via ${sol.get().source})`);

const tick = setInterval(() => console.error(new Date().toISOString(), JSON.stringify(tape.stats()), JSON.stringify(counts), "meta", JSON.stringify(meta.stats())), 30_000);
const finish = async () => {
  clearInterval(tick);
  tape.stop(); sol.stop();
  await writer.close();
  console.log(JSON.stringify({ name, path: writer.path, events: writer.events, counts, stats: tape.stats() }));
  process.exit(0);
};
setTimeout(finish, minutes * 60_000);
process.on("SIGINT", finish);
process.on("SIGTERM", finish);
