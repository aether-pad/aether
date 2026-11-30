#!/usr/bin/env node
/**
 * bsc-probe.js — watch the BSC tape (Four.meme + Flap) for a while and check
 * decoded trades against their transactions. Read-only network check: it
 * makes eth_subscribe / eth_getLogs / eth_call / eth_getTransactionReceipt
 * calls on public BSC nodes and nothing else.
 *
 *   node core/scripts/bsc-probe.js [seconds = 60]
 *
 * For up to 8 decoded trades of BNB-quoted coins:
 *   token amount == the ERC-20 Transfer of that token to (buy) / from (sell) the trader in the same transaction
 * Prints the tape's counters, the RPC pool's health and the busiest coins.
 */
import { createEvmRpc } from "../src/chain/evm-rpc.js";
import { createBscTape } from "../src/trench/bsc/feed.js";
import { Market } from "../src/trench/market.js";
import { tokenSnap } from "../src/trench/snapshot.js";

const secs = Number(process.argv[2] || 60);
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const rpc = createEvmRpc({});
const market = new Market({});
market.bnbUsd = 550;
const trades = [];
const counts = {};
const tape = createBscTape({
  rpc,
  onEvent: (ev) => {
    counts[ev.k + ":" + ev.venue] = (counts[ev.k + ":" + ev.venue] || 0) + 1;
    market.handle(ev);
    if (ev.k === "T" && ev.tok > 0 && trades.length < 8) trades.push(ev);
  },
  log: Object.assign((m) => console.log(m), { warn: (m) => console.log("warn: " + m), error: (m, e) => console.log("error: " + m + " " + (e?.message || "")) }),
});
tape.start();
const iv = setInterval(() => market.advance(Date.now()), 250);
await new Promise((r) => setTimeout(r, secs * 1000));
tape.stop();
clearInterval(iv);

const st = tape.stats();
console.log(`\n${secs} s: ${st.logs} logs, ${st.events} engine events, lag ${st.lagMs} ms, source ${st.source}, polls ${st.polls} (${st.pollErrors} failed), duplicates ${st.duplicates}`);
console.log("events", counts);
console.log("assembler", st.assembler);
for (const p of st.pool || []) console.log(`  ${p.url}  calls ${p.calls}  fails ${p.fails}  logs ${p.logs ? "yes" : "no"}`);

let ok = 0, bad = 0;
for (const t of trades) {
  const rc = await rpc.call("eth_getTransactionReceipt", [t.sig]).catch(() => null);
  if (!rc) { console.log("  no receipt for", t.sig); continue; }
  const user = t.user.slice(2).padStart(64, "0");
  const moved = rc.logs.filter((l) => l.address.toLowerCase() === t.mint && l.topics[0] === TRANSFER && (t.buy ? l.topics[2]?.endsWith(user) : l.topics[1]?.endsWith(user)))
    .reduce((a, l) => a + BigInt(l.data), 0n);
  const want = BigInt(Math.round(t.tok)) * 1_000_000_000_000n;
  const diff = moved > want ? moved - want : want - moved;
  const good = moved > 0n && diff <= 1_000_000_000_000n; // within one micro-token (the tape keeps 6 decimals)
  good ? ok++ : bad++;
  console.log(`  ${good ? "ok " : "BAD"} ${t.venue} ${t.buy ? "buy " : "sell"} ${t.mint} tokens ${t.tok / 1e6} vs transfer ${Number(moved) / 1e18}  ${t.sig}`);
}
console.log(`trade check: ${ok} ok, ${bad} mismatched`);
const top = [...market.tokens.values()].sort((a, b) => b.volSol - a.volSol).slice(0, 5);
for (const t of top) { const s = tokenSnap(t, Date.now(), market.bnbUsd); console.log(`  ${s.pool} ${s.symbol || "?"} ${s.mint} mcap ${s.mcapSol} BNB ($${s.mcapUsd}) bonding ${s.bondingPct}% vol ${s.vol.total} BNB`); }
process.exit(bad ? 1 : 0);
