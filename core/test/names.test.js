/**
 * Names for coins first seen through a trade: the Token-2022 metadata reader
 * and its request queue, against canned RPC answers. No network is used.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { httpUrlOf, parseMintInfo, createNameFetcher, DEFAULT_RPC_HTTP } from "../src/trench/names.js";

const answer = (state) => ({ value: { owner: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", data: { program: "spl-token-2022", parsed: { info: { decimals: 6, extensions: [{ extension: "metadataPointer", state: {} }, ...(state ? [{ extension: "tokenMetadata", state }] : [])] } } } } });

test("names: the RPC URL is used over http whatever form the key has", () => {
  assert.equal(httpUrlOf(null), DEFAULT_RPC_HTTP);
  assert.equal(httpUrlOf("wss://rpc.example.com/?api-key=k"), "https://rpc.example.com/?api-key=k");
  assert.equal(httpUrlOf("https://rpc.example.com/x"), "https://rpc.example.com/x");
  assert.equal(httpUrlOf("ws://127.0.0.1:8900"), "http://127.0.0.1:8900");
  assert.equal(httpUrlOf("ftp://nope"), DEFAULT_RPC_HTTP);
});

test("names: name, symbol and link come out of the mint's metadata extension", () => {
  assert.deepEqual(parseMintInfo(answer({ name: "Lamps", symbol: "LAMP", uri: "https://ipfs.io/ipfs/abc" })), { name: "Lamps", symbol: "LAMP", uri: "https://ipfs.io/ipfs/abc" });
  assert.deepEqual(parseMintInfo(answer({ name: " A\u0000‮B\n", symbol: "x".repeat(60), uri: "" })), { name: "AB", symbol: "x".repeat(24) }, "control characters go, lengths are capped");
  assert.equal(parseMintInfo(answer(null)), null, "an old-program mint has no extension");
  assert.equal(parseMintInfo(answer({ name: "", symbol: "" })), null);
  assert.equal(parseMintInfo({ value: null }), null);
  assert.equal(parseMintInfo(undefined), null);
  assert.equal(parseMintInfo({ value: { data: ["base64", "base64"] } }), null);
});

test("names: each mint is asked once, spaced out, and a rate limit pauses the queue", async () => {
  const calls = []; let mode = "ok";
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, at: Date.now(), mint: body.params[0], method: body.method });
    if (mode === "429") return { status: 429, ok: false, json: async () => ({}) };
    if (body.params[0] === "old") return { status: 200, ok: true, json: async () => ({ result: answer(null) }) };
    if (body.params[0] === "boom") throw new Error("ECONNRESET");
    return { status: 200, ok: true, json: async () => ({ result: answer({ name: "Coin " + body.params[0], symbol: body.params[0].toUpperCase(), uri: "https://example.com/m.json" }) }) };
  };
  const named = [];
  const f = createNameFetcher({ getRpcUrl: async () => "wss://rpc.example.com", onName: (mint, m) => named.push([mint, m.symbol]), perSec: 50, fetchImpl });
  assert.equal(f.enqueue("aaa"), true);
  assert.equal(f.enqueue("aaa"), false, "not asked twice");
  assert.equal(f.enqueue(42), false);
  for (const m of ["old", "boom", "bbb"]) f.enqueue(m);
  await new Promise((r) => setTimeout(r, 250));
  assert.deepEqual(named, [["aaa", "AAA"], ["bbb", "BBB"]]);
  assert.deepEqual(calls.map((c) => c.mint), ["aaa", "old", "boom", "bbb"]);
  assert.ok(calls.every((c) => c.url === "https://rpc.example.com" && c.method === "getAccountInfo"));
  for (let i = 1; i < calls.length; i++) assert.ok(calls[i].at - calls[i - 1].at >= 15, "requests are spaced");
  assert.deepEqual(f.stats(), { asked: 4, named: 2, failed: 1, limited: 0, queued: 0 });

  mode = "429";
  f.enqueue("ccc"); f.enqueue("ddd");
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(calls.length, 5, "after a 429 nothing else is sent for a while");
  assert.equal(f.stats().limited, 1);
  f.stop();
  assert.equal(f.enqueue("eee"), false);
});
