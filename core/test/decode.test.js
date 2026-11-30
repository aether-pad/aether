// Decoder against captured real pump.fun log lines (core/test/fixtures, captured by
// core/scripts/probe.js on 2026-11-13 and checked against getTransaction balance deltas
// by core/scripts/verify-decoder.js: 130/130 field checks passed).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeLogs, decodeData, base58, DISC, PUMP_PROGRAM, priceOf, mcapOf, bondingPctOf } from "../src/trench/decode.js";

const dir = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const fx = (k) => JSON.parse(readFileSync(join(dir, `pump-${k}.json`), "utf8"));

test("discriminators are sha256('event:<Name>')[0..8]", async () => {
  const { createHash } = await import("node:crypto");
  const d = (n) => createHash("sha256").update("event:" + n).digest("hex").slice(0, 16);
  assert.equal(DISC.trade, d("TradeEvent"));
  assert.equal(DISC.create, d("CreateEvent"));
  assert.equal(DISC.complete, d("CompleteEvent"));
  assert.equal(DISC.migrate, d("CompletePumpAmmMigrationEvent"));
});

test("base58 encodes 32-byte keys (leading zeros and a known key)", () => {
  assert.equal(base58(Buffer.alloc(32)), "11111111111111111111111111111111");
  // round-trip a known address through a tiny decoder
  const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = 0n;
  for (const ch of PUMP_PROGRAM) n = n * 58n + BigInt(A.indexOf(ch));
  const hex = n.toString(16).padStart(64, "0");
  assert.equal(base58(Buffer.from(hex, "hex")), PUMP_PROGRAM);
});

test("trade: a captured sell decodes to the values the chain shows", () => {
  const f = fx("trade").find((x) => x.sig.startsWith("4EwYSN3cv5Tv"));
  const [ev] = decodeLogs(f.logs);
  assert.equal(ev.k, "T");
  assert.equal(ev.mint, "6fi1Mgvb2howncx8UaynK6CJuXWpLatjm2FLhxWwpump");
  assert.equal(ev.buy, 0);
  assert.equal(ev.sol, 15734761); // = curve lamport delta on chain
  assert.equal(ev.tok, 20057745774356); // = user token delta on chain
  assert.equal(ev.user, "BwWK17cbHxwWBKZkUYvzxLcNQ1YVyaFezduWbtm2de6s");
  assert.equal(ev.ts, 1794558740); // = blockTime
  assert.equal(ev.rt, 770809393791639); // curve token balance − 206.9M
  assert.equal(ev.vt - ev.rt, 279_900_000e6); // curve invariant
  assert.equal(ev.ix, "sell");
  assert.equal(ev.fee, 0); // mayhem coin: fee-free at the time
});

test("trade: buy_exact_quote_in with 95/30 bps fees", () => {
  const f = fx("trade").find((x) => x.sig.startsWith("KqywF3"));
  const [ev] = decodeLogs(f.logs);
  assert.equal(ev.ix, "buy_exact_quote_in");
  assert.equal(ev.buy, 1);
  assert.equal(ev.sol, 4543209);
  assert.equal(ev.fbps, 95);
  assert.equal(ev.cbps, 30);
  assert.equal(ev.fee, Math.ceil((ev.sol * 95) / 1e4));
  assert.equal(ev.cfee, Math.ceil((ev.sol * 30) / 1e4));
  assert.ok(priceOf(ev.vs, ev.vt) > 0);
  assert.ok(Math.abs(mcapOf(ev.vs, ev.vt) - priceOf(ev.vs, ev.vt) * 1e9) < 1e-6);
});

test("every captured trade decodes, and data from other programs is ignored", () => {
  let n = 0, foreign = 0;
  for (const f of fx("trade")) {
    const st = { truncated: 0, foreign: 0 };
    const evs = decodeLogs(f.logs, st).filter((e) => e.k === "T");
    assert.ok(evs.length >= 1, f.sig);
    for (const e of evs) {
      assert.match(e.mint, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
      assert.ok(e.vs > 0 && e.vt > 0);
      assert.equal(e.vt - e.rt, 279_900_000e6);
    }
    n += evs.length; foreign += st.foreign;
  }
  assert.ok(n >= 12);
  assert.ok(foreign > 0, "fixtures include Program data lines from other programs");
});

test("a TradeEvent logged by a different program is not trusted", () => {
  const f = fx("trade")[0];
  const data = f.logs.find((l) => l.startsWith("Program data: vdt/"));
  const spoof = ["Program Evil1111111111111111111111111111111111 invoke [1]", data, "Program Evil1111111111111111111111111111111111 success"];
  assert.deepEqual(decodeLogs(spoof), []);
  const real = [`Program ${PUMP_PROGRAM} invoke [1]`, data, `Program ${PUMP_PROGRAM} success`];
  assert.equal(decodeLogs(real).length, 1);
});

test("create: name, symbol, uri, creator and launch reserves", () => {
  const f = fx("create")[0];
  const ev = decodeLogs(f.logs).find((e) => e.k === "C");
  assert.equal(ev.mint, "Cha5QMxxFKnjpFsBWrW3wTPp3jGVM6mJbdBmWYAmpump");
  assert.equal(ev.symbol, "elonsballs");
  assert.equal(ev.name, "TESLA");
  assert.match(ev.uri, /^https:\/\/ipfs\.io\/ipfs\//);
  assert.equal(ev.creator, "FzZXFikf3BsuqyaLBvTm31sYxJjJy4RR95toN5SZBZ9M");
  assert.equal(ev.vt, 1_073_000_000e6);
  assert.equal(ev.vs, 30e9);
  assert.equal(ev.rt, 793_100_000e6);
  assert.equal(ev.supply, 1_000_000_000e6);
  assert.equal(bondingPctOf(ev.rt), 0);
});

test("complete and migration events", () => {
  const c = decodeLogs(fx("complete")[0].logs);
  const x = c.find((e) => e.k === "X");
  assert.equal(x.mint, "6fi1Mgvb2howncx8UaynK6CJuXWpLatjm2FLhxWwpump");
  assert.match(x.curve, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  const last = c.find((e) => e.k === "T");
  assert.equal(last.rt, 0); // the buy that finished the curve
  assert.equal(bondingPctOf(last.rt), 100);
  const m = decodeLogs(fx("migrate")[0].logs).find((e) => e.k === "M");
  assert.equal(m.mint, x.mint);
  assert.equal(m.pool, "DHHWXP8vjo8c5CSqRJqViinCa6uqeY8VHGFhQJ6ZWbKy");
  assert.equal(m.tok, 206_900_000e6);
  assert.equal(m.sol, 302784022);
  assert.equal(m.poolFee, 15000001);
});

test("garbage and short payloads never throw", () => {
  assert.equal(decodeData(""), null);
  assert.equal(decodeData(Buffer.from(DISC.trade, "hex").toString("base64")), null);
  assert.equal(decodeData(Buffer.concat([Buffer.from(DISC.create, "hex"), Buffer.alloc(10)]).toString("base64")), null);
  assert.deepEqual(decodeLogs(["Log truncated", "Program data: !!!!"]), []);
});
