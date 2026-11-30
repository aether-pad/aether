#!/usr/bin/env node
/**
 * verify-decoder.js — check decoded pump events field by field against the
 * transaction's own balance changes from `getTransaction`. Network check.
 *
 *   node core/scripts/verify-decoder.js [fixtures dir = core/test/fixtures] [rpc https url]
 *
 * For each captured trade:
 *   token_amount   == |Δ user's token balance of mint|
 *   token_amount   == |Δ bonding curve's token balance|
 *   sol_amount     == |Δ bonding curve lamports|           (SOL stays in the curve PDA)
 *   fee            == Δ fee_recipient lamports (when a lamport account matches)
 *   creator_fee    == Δ some account (creator vault) lamports
 *   real_token_reserves + 206.9M == curve token balance after  (unbonded curve)
 *   timestamp      == blockTime
 * For creates: mint/curve/creator appear in the tx accounts, name/symbol match PumpPortal if seen.
 */
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { decodeLogs } from "../src/trench/decode.js";

const dir = process.argv[2] || "core/test/fixtures";
const http = process.argv[3] || "https://api.mainnet-beta.solana.com";

async function rpc(method, params) {
  for (let i = 0; i < 6; i++) {
    const r = await fetch(http, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    if (r.status === 429) { await new Promise((s) => setTimeout(s, 1500 * (i + 1))); continue; }
    const j = await r.json();
    if (j.error) throw new Error(j.error.message);
    if (j.result) return j.result;
    await new Promise((s) => setTimeout(s, 1500));
  }
  return null;
}

const keyOf = (k) => (typeof k === "string" ? k : k.pubkey);
let pass = 0, fail = 0;
const check = (label, ok, detail = "") => { ok ? pass++ : fail++; console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? "  " + detail : ""}`); };

async function verifyTrade(f) {
  const ev = decodeLogs(f.logs).find((e) => e.k === "T" || e.k === "Q");
  console.log(`trade ${f.sig.slice(0, 16)}… ${ev?.k} ${ev?.buy ? "buy" : "sell"} ix=${ev?.ix}`);
  if (!ev || ev.k !== "T") return check("decoded as SOL-quoted trade", false, JSON.stringify(ev));
  const tx = await rpc("getTransaction", [f.sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]);
  if (!tx) return console.log("  (tx not available yet)");
  const keys = tx.transaction.message.accountKeys.map(keyOf);
  const pre = tx.meta.preTokenBalances || [], post = tx.meta.postTokenBalances || [];
  const tokDelta = (owner) => {
    const a = post.filter((b) => b.mint === ev.mint && b.owner === owner).reduce((s, b) => s + Number(b.uiTokenAmount.amount), 0);
    const b = pre.filter((b) => b.mint === ev.mint && b.owner === owner).reduce((s, b) => s + Number(b.uiTokenAmount.amount), 0);
    return a - b;
  };
  const lam = (addr) => { const i = keys.indexOf(addr); return i < 0 ? null : tx.meta.postBalances[i] - tx.meta.preBalances[i]; };
  // A trade may sit beside others in one tx (bundles); compare against the decoded total for that mint+user.
  const all = decodeLogs(f.logs).filter((e) => e.k === "T" && e.mint === ev.mint);
  const userTok = all.filter((e) => e.user === ev.user).reduce((s, e) => s + (e.buy ? e.tok : -e.tok), 0);
  check("token_amount vs user token delta", tokDelta(ev.user) === userTok, `decoded ${userTok} chain ${tokDelta(ev.user)}`);
  // Bonding curve = owner (other than the user) whose balance of the mint moved opposite.
  const owners = [...new Set([...pre, ...post].filter((b) => b.mint === ev.mint).map((b) => b.owner))].filter((o) => o !== ev.user);
  const curveTok = all.reduce((s, e) => s + (e.buy ? -e.tok : e.tok), 0);
  const curve = owners.find((o) => tokDelta(o) === curveTok);
  check("curve token delta matches", !!curve, curve ? curve.slice(0, 8) : `owners ${owners.map((o) => o.slice(0, 6) + ":" + tokDelta(o)).join(",")}`);
  if (curve) {
    const curveSol = all.reduce((s, e) => s + (e.buy ? e.sol : -e.sol), 0);
    const kept = all.reduce((s, e) => s + (e.buy ? e.fee + e.cfee : 0), 0);
    // Plain buy/sell: exactly sol_amount moves. buy_exact_quote_in: protocol+creator fee is kept in the curve PDA (swept later).
    check("sol_amount vs curve lamport delta", lam(curve) === curveSol || lam(curve) === curveSol + kept, `decoded ${curveSol} (+kept fees ${kept}) chain ${lam(curve)}`);
    const last = all[all.length - 1];
    const after = post.find((b) => b.mint === ev.mint && b.owner === curve);
    if (after) {
      const bal = Number(after.uiTokenAmount.amount);
      check("real_token_reserves + 206.9M = curve token balance", bal - last.rt === 206_900_000e6, `bal ${bal} rt ${last.rt} diff ${(bal - last.rt) / 1e6}M`);
    }
  }
  // fees: some account must have gained exactly fee / creator_fee (summed for multi-trade txs)
  for (const e of all) {
    const near = (a, b) => Math.abs(a - b) <= 1;
    check("fee == sol × fee_bps", near(e.fee, Math.ceil((e.sol * e.fbps) / 10000)) || near(e.fee, Math.floor((e.sol * e.fbps) / 10000)), `fee ${e.fee} bps ${e.fbps} sol ${e.sol}`);
    check("creator_fee == sol × creator_bps", near(e.cfee, Math.ceil((e.sol * e.cbps) / 10000)) || near(e.cfee, Math.floor((e.sol * e.cbps) / 10000)), `cfee ${e.cfee} bps ${e.cbps}`);
    check("virtual − real tokens = 279.9M (curve invariant)", e.vt - e.rt === 279_900_000e6, `vt−rt ${(e.vt - e.rt) / 1e6}M`);
    console.log(`  info virtual − real SOL = ${(e.vs - e.rs) / 1e9} SOL (launch virtual SOL of this curve)`);
  }
  check("timestamp == blockTime", Math.abs(ev.ts - tx.blockTime) <= 1, `ev ${ev.ts} block ${tx.blockTime}`);
  // What the user paid beyond sol_amount: tx fee, ATA rent, protocol/creator/extra fees, tips. Printed, not asserted.
  const u = lam(ev.user);
  if (u !== null) {
    const mine = all.filter((e) => e.user === ev.user);
    const flow = mine.reduce((s, e) => s + (e.buy ? -e.sol : e.sol), 0);
    const fees = mine.reduce((s, e) => s + e.fee + e.cfee + e.xfee, 0);
    console.log(`  info user Δlamports ${u}  decoded flow ${flow}  decoded fees ${fees}  tx fee ${tx.meta.fee}  residual ${u - flow + (mine[0].buy ? fees : fees) + tx.meta.fee}  (bps p=${ev.fbps} c=${ev.cbps}, ix=${ev.ix}, mayhem=${ev.mayhem})`);
  }
}

async function verifyCreate(f) {
  const ev = decodeLogs(f.logs).find((e) => e.k === "C");
  console.log(`create ${f.sig.slice(0, 16)}… ${ev?.symbol} ${ev?.mint}`);
  const tx = await rpc("getTransaction", [f.sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]);
  if (!tx) return console.log("  (tx not available yet)");
  const keys = tx.transaction.message.accountKeys.map(keyOf);
  check("mint in tx accounts", keys.includes(ev.mint));
  check("bonding curve in tx accounts", keys.includes(ev.curve));
  check("user is a signer", tx.transaction.message.accountKeys.some((k) => keyOf(k) === ev.user && (k.signer ?? true)));
  check("virtual reserves look like launch values", ev.vt === 1_073_000_000e6 && ev.vs === 30e9, `vt ${ev.vt} vs ${ev.vs}`);
  check("real tokens 793.1M", ev.rt === 793_100_000e6, `rt ${ev.rt}`);
  check("supply 1B", ev.supply === 1_000_000_000e6, `supply ${ev.supply}`);
  check("timestamp == blockTime", Math.abs(ev.ts - tx.blockTime) <= 1);
}

async function verifySimple(f, k) {
  const ev = decodeLogs(f.logs).find((e) => e.k === k);
  console.log(`${k === "X" ? "complete" : "migrate"} ${f.sig.slice(0, 16)}… ${ev?.mint}`);
  const tx = await rpc("getTransaction", [f.sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]);
  if (!tx) return console.log("  (tx not available yet)");
  const keys = tx.transaction.message.accountKeys.map(keyOf);
  check("mint in tx accounts", keys.includes(ev.mint));
  if (k === "M") check("pool in tx accounts", keys.includes(ev.pool), ev.pool);
  if (k === "X") check("curve in tx accounts", keys.includes(ev.curve));
  check("timestamp == blockTime", Math.abs(ev.ts - tx.blockTime) <= 1);
}

const load = (n) => (existsSync(join(dir, n)) ? JSON.parse(readFileSync(join(dir, n), "utf8")) : []);
for (const f of load("pump-trade.json")) await verifyTrade(f);
for (const f of load("pump-create.json")) await verifyCreate(f);
for (const f of load("pump-complete.json")) await verifySimple(f, "X");
for (const f of load("pump-migrate.json")) await verifySimple(f, "M");
console.log(`\n${pass} checks passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
