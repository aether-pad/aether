// Live tape with a fake WebSocket: one subscription, dedup, failed txs, stamping, reconnect, rpc_url.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createLiveTape, wsUrlOf, rateMeter, DEFAULT_RPC_WS } from "../src/trench/live.js";

const fixtures = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "pump-trade.json"), "utf8"));
const RealWS = globalThis.WebSocket;
after(() => { globalThis.WebSocket = RealWS; });

const sockets = [];
class FakeWS {
  constructor(url) { this.url = url; this.sent = []; sockets.push(this); setTimeout(() => this.onopen?.(), 1); }
  send(m) { this.sent.push(JSON.parse(m)); }
  close() { setTimeout(() => this.onclose?.(), 1); }
  push(obj) { this.onmessage?.({ data: JSON.stringify(obj) }); }
}

const note = (f, err = null) => ({ jsonrpc: "2.0", method: "logsNotification", params: { result: { context: { slot: f.slot }, value: { signature: f.sig, err, logs: f.logs } } } });

test("one logsSubscribe at confirmed; events stamped; duplicates and failed txs dropped; reconnect", async () => {
  globalThis.WebSocket = FakeWS;
  const got = [];
  const states = [];
  const tape = createLiveTape({ getRpcUrl: async () => "https://my-rpc.example/?api-key=x", onEvent: (e) => got.push(e), onState: (s) => states.push(s), pumpportal: false });
  tape.start();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sockets.length, 1);
  const ws = sockets[0];
  assert.equal(ws.url, "wss://my-rpc.example/?api-key=x", "rpc_url key used, http → ws");
  assert.equal(ws.sent.length, 1);
  assert.equal(ws.sent[0].method, "logsSubscribe");
  assert.deepEqual(ws.sent[0].params, [{ mentions: ["6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"] }, { commitment: "confirmed" }]);
  ws.push({ jsonrpc: "2.0", id: 1, result: 42 });
  assert.equal(tape.stats().rpc, true);
  ws.push(note(fixtures[0]));
  ws.push(note(fixtures[0])); // same signature again
  ws.push(note(fixtures[1], { InstructionError: [0, "x"] }));
  ws.push(note(fixtures[2]));
  const trades = got.filter((e) => e.k === "T");
  assert.equal(trades.length, 2);
  assert.equal(trades[0].sig, fixtures[0].sig);
  assert.equal(trades[0].slot, fixtures[0].slot);
  assert.ok(trades[0].at > 0);
  const st = tape.stats();
  assert.equal(st.duplicates, 1);
  assert.equal(st.failedTx, 1);
  assert.ok(st.eventsPerSec >= 0 && typeof st.lagMs === "number");
  // drop → reconnect with backoff
  ws.close();
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(sockets.length, 2, "reconnected");
  assert.equal(tape.stats().reconnects, 1);
  tape.stop();
  assert.equal(tape.stats().rpc, false);
});

test("url and rate helpers", () => {
  assert.equal(wsUrlOf(null), DEFAULT_RPC_WS);
  assert.equal(wsUrlOf("wss://a.b"), "wss://a.b");
  assert.equal(wsUrlOf("http://a.b"), "ws://a.b");
  assert.equal(wsUrlOf("ftp://x"), DEFAULT_RPC_WS);
  const m = rateMeter(10);
  const t = 1_000_000_000;
  for (let i = 0; i < 90; i++) m.add(1, t + i * 100);
  assert.ok(Math.abs(m.rate(t + 9_500) - 10) < 1.5, "≈10 per second");
});
