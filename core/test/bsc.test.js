// BSC: Four.meme and Flap log decoding against real logs (test/fixtures/bsc-logs.json,
// fetched read-only from bsc-rpc.publicnode.com on 2026-11-27 with the eth_call answers
// for every coin in them), the assembler's engine events, the RPC pool's failover, the
// chain setting migration, BSC parameter scaling and the EVM key path.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { decodeBscLog, TOPIC, SEL, FOUR_HELPER, FLAP_PORTAL, FOUR_MANAGER, callData, parseFourInfo, parseFlapV5, abiString } from "../src/trench/bsc/decode.js";
import { createAssembler, fourReserves } from "../src/trench/bsc/assemble.js";
import { createBscTape } from "../src/trench/bsc/feed.js";
import { createEvmRpc, isNodeRefusal } from "../src/chain/evm-rpc.js";
import { chainParams, migrateChainSetting, CHAINS } from "../src/chain/index.js";
import { evmWalletKey, checksum, addressOf } from "../src/chain/evm-key.js";
import { mnemonicToSeed } from "../src/vault/seed.js";
import { resolveParams } from "../src/trench/strategies.js";
import { Market } from "../src/trench/market.js";
import { Trader } from "../src/trench/trader.js";
import { openDb } from "../src/db.js";
import { createConfig } from "../src/config.js";

const F = JSON.parse(readFileSync(new URL("./fixtures/bsc-logs.json", import.meta.url), "utf8"));
const kec = (s) => "0x" + Buffer.from(keccak_256(new TextEncoder().encode(s))).toString("hex");
const fixtureLookup = async (venue, token) => {
  const key = venue === "four" ? FOUR_HELPER + ":" + callData(SEL.fourInfo, token) : FLAP_PORTAL + ":" + callData(SEL.flapV5, token);
  const r = F.calls[key];
  if (!r || r.error) return null;
  return venue === "four" ? parseFourInfo(r) : parseFlapV5(r);
};
async function assembled() {
  const evs = [];
  const a = createAssembler({ lookup: fixtureLookup, emit: (e) => evs.push(e), now: () => 1_795_807_000_000 });
  const raw = [...F.logs].sort((x, y) => parseInt(x.blockNumber, 16) - parseInt(y.blockNumber, 16) || parseInt(x.logIndex, 16) - parseInt(y.logIndex, 16)).map(decodeBscLog).filter(Boolean);
  await a.ingest(raw);
  return { evs, a, raw };
}

test("topic hashes are keccak256 of the published event signatures", () => {
  assert.equal(TOPIC.fourCreate, kec("TokenCreate(address,address,uint256,string,string,uint256,uint256,uint256)"));
  assert.equal(TOPIC.fourBuy, kec("TokenPurchase(address,address,uint256,uint256,uint256,uint256,uint256,uint256)"));
  assert.equal(TOPIC.fourSell, kec("TokenSale(address,address,uint256,uint256,uint256,uint256,uint256,uint256)"));
  assert.equal(TOPIC.flapCreate, kec("TokenCreated(uint256,address,uint256,address,string,string,string)"));
  assert.equal(TOPIC.flapBuy, kec("TokenBought(uint256,address,address,uint256,uint256,uint256,uint256)"));
  assert.equal(TOPIC.flapSell, kec("TokenSold(uint256,address,address,uint256,uint256,uint256,uint256)"));
  assert.equal(TOPIC.flapCurve, kec("TokenCurveSetV2(address,uint256,uint256,uint256)"));
  assert.equal(TOPIC.flapQuote, kec("TokenQuoteSet(address,address)"));
  assert.equal(TOPIC.flapCirc, kec("FlapTokenCirculatingSupplyChanged(address,uint256)"));
  assert.equal(TOPIC.flapLaunched, kec("LaunchedToDEX(address,address,uint256,uint256)"));
  assert.equal(SEL.fourInfo, kec("getTokenInfo(address)").slice(0, 10));
  assert.equal(SEL.flapV5, kec("getTokenV5(address)").slice(0, 10));
});

test("real BSC logs decode: every kind present, fields typed and in range", () => {
  const kinds = {};
  for (const l of [...F.logs, ...F.launchedToDex]) { const e = decodeBscLog(l); if (e) kinds[e.kind] = (kinds[e.kind] || 0) + 1; }
  for (const k of ["fourCreate", "fourBuy", "fourSell", "flapCreate", "flapBuy", "flapSell", "flapCurve", "flapQuote", "flapCirc", "flapLaunched"]) assert.ok(kinds[k] > 0, k);
  const buy = F.logs.map(decodeBscLog).find((e) => e?.kind === "fourBuy");
  assert.match(buy.token, /^0x[0-9a-f]{40}$/);
  assert.match(buy.user, /^0x[0-9a-f]{40}$/);
  assert.equal(buy.buy, true);
  assert.ok(buy.price > 0n && buy.amount > 0n && buy.cost > 0n && buy.offers <= 800_000_000n * 10n ** 18n);
  assert.ok(Math.abs(Number(buy.fee) / Number(buy.cost) - 0.01) < 0.0005, "Four.meme charges 1% on the curve");
  assert.ok(buy.ts > 1_795_000_000 && buy.block > 136_000_000 && buy.tx.startsWith("0x"));
  const create = F.logs.map(decodeBscLog).find((e) => e?.kind === "flapCreate");
  assert.ok(create.name.length > 0 && create.symbol.length > 0);
  assert.match(create.meta, /^[a-z0-9]{40,}$/i, "Flap meta is an IPFS CID");
  const fc = F.logs.map(decodeBscLog).find((e) => e?.kind === "fourCreate");
  assert.equal(fc.totalSupply, 1_000_000_000n * 10n ** 18n);
  const ld = F.launchedToDex.map(decodeBscLog)[0];
  assert.equal(ld.kind, "flapLaunched");
  assert.match(ld.pool, /^0x[0-9a-f]{40}$/);
  assert.ok(ld.amount > 0n && ld.eth > 0n);
});

test("look-alike events from any other contract are ignored", () => {
  const real = F.logs.find((l) => l.topics[0] === TOPIC.fourBuy);
  assert.ok(decodeBscLog(real));
  assert.equal(decodeBscLog({ ...real, address: "0x000000000000000000000000000000000000dead" }), null);
  assert.equal(decodeBscLog({ ...real, address: FLAP_PORTAL }), null, "a Four.meme topic from the Flap portal is not trusted");
  assert.equal(decodeBscLog({ ...real, removed: true }), null);
  assert.equal(decodeBscLog({ ...real, data: "0x1234" }), null);
});

test("assembler: only BNB-quoted coins reach the engine, in pump's units, priced like the chain", async () => {
  const { evs, a, raw } = await assembled();
  assert.ok(evs.length > 10);
  for (const e of evs) { assert.equal(e.chain, "bsc"); assert.ok(["four", "flap", "pancake"].includes(e.venue)); assert.match(e.mint, /^0x[0-9a-f]{40}$/); }
  // a coin whose quote is not BNB never shows up
  const notBnb = [...new Set(raw.map((r) => r.token))].filter((t) => a.info(t)?.ok === false);
  assert.ok(notBnb.length > 0, "the fixture has USDT / other-quote coins");
  assert.ok(!evs.some((e) => notBnb.includes(e.mint)));
  // each trade's mid price (vs/vt in nano-BNB and micro-tokens) is the launchpad's own price
  const byTx = new Map(raw.filter((r) => /Buy|Sell/.test(r.kind)).map((r) => [r.tx + ":" + r.ix, r]));
  let checked = 0;
  for (const e of evs.filter((x) => x.k === "T")) {
    const r = byTx.get(e.sig + ":" + e.ix);
    const mid = (e.vs / 1e9) / (e.vt / 1e6);
    const want = Number(r.price) / 1e18;
    if (want > 0) { assert.ok(Math.abs(mid / want - 1) < 1e-6, `${e.venue} price ${mid} vs ${want}`); checked++; }
    assert.equal(e.sol, Number((r.cost ?? r.eth) / 1_000_000_000n));
    assert.ok(e.rt >= 0 && e.rt <= e.rt0 && e.rt0 === 800_000_000e6);
  }
  assert.ok(checked >= 10);
});

test("Four.meme virtual reserves: one fixed curve start for every trade of a coin", async () => {
  const { evs } = await assembled();
  const four = evs.filter((e) => e.k === "T" && e.venue === "four");
  assert.ok(four.length >= 3);
  const byMint = new Map();
  for (const e of four) { const sold = e.rt0 - e.rt; const T0 = e.vt + sold; (byMint.get(e.mint) || byMint.set(e.mint, []).get(e.mint)).push(T0); }
  for (const [, T0s] of byMint) for (const x of T0s) assert.ok(Math.abs(x / T0s[0] - 1) < 1e-6, "T0 stays put along the curve");
  // the 18.1 BNB curve measured on 2026-11-27: T0 = 1.07397e9 tokens
  const r = fourReserves({ price: 7373700000n, offers: 676_200_000n * 10n ** 18n, funds: 808_000_000_000_000_000n, maxFunds: 18_100_000_000_000_000_000n });
  assert.ok(Math.abs((r.vt + 123_800_000) / 1.07397e9 - 1) < 0.002);
});

test("assembler: Flap creates carry name, symbol and the IPFS metadata link; graduation becomes complete + migrated", async () => {
  const { evs } = await assembled();
  const c = evs.find((e) => e.k === "C" && e.venue === "flap");
  assert.ok(c && c.name && c.symbol && c.uri.startsWith("ipfs://"));
  assert.equal(c.creator, c.user);
  // graduation: a LaunchedToDEX for a coin known as BNB-quoted
  const ld = decodeBscLog(F.launchedToDex[0]);
  const out = [];
  const a = createAssembler({ lookup: async () => ({ quote: "0x0000000000000000000000000000000000000000", n2q: false, circ: 800_000_000n * 10n ** 18n, h: 107_036_752n, thresh: 800_000_000n * 10n ** 18n, status: 4 }), emit: (e) => out.push(e), now: () => 5 });
  await a.ingest([ld]);
  assert.deepEqual(out.map((e) => e.k), ["X", "M"]);
  assert.equal(out[1].pool, ld.pool);
  assert.equal(out[1].venue, "pancake");
  assert.equal(out[1].tok, Number(ld.amount / 1_000_000_000_000n));
});

test("a coin first seen mid-life is named from its ERC-20 name() and symbol()", async () => {
  const sym = "0x" + "20".padStart(64, "0") + "4".padStart(64, "0") + Buffer.from("TEST").toString("hex").padEnd(64, "0");
  assert.equal(abiString(sym), "TEST");
  const buy = F.logs.map(decodeBscLog).find((e) => e?.kind === "fourBuy");
  const out = [];
  const a = createAssembler({ lookup: async () => ({ quote: "0x0000000000000000000000000000000000000000", manager: FOUR_MANAGER, maxOffers: 800_000_000n * 10n ** 18n, maxFunds: 18n * 10n ** 18n, symbol: "TEST", name: "Test coin" }), emit: (e) => out.push(e), now: () => 5 });
  await a.ingest([buy]);
  assert.deepEqual(out.map((e) => e.k), ["P", "T"]);
  assert.equal(out[0].symbol, "TEST");
});

test("BSC coins on the shared Market: chain tag, BNB price, bonding on an 800M curve; the BSC trader ignores Solana coins", async () => {
  const { evs } = await assembled();
  const m = new Market({});
  const tr = new Trader({ id: "t", strategyId: "balanced", params: resolveParams("balanced"), chain: "bsc" });
  m.addTrader(tr);
  for (const e of evs) m.handle(e);
  const toks = [...m.tokens.values()];
  assert.ok(toks.length > 3);
  for (const t of toks) { assert.equal(t.chain, "bsc"); assert.ok(["four", "flap", "pancake"].includes(t.pool)); assert.ok(t.bondingPct >= 0 && t.bondingPct <= 100); }
  const t = toks.find((x) => x.price > 0);
  assert.equal(m.usdOf(t), m.bnbUsd);
  assert.ok(t.mcapSol > 1 && t.mcapSol < 100, "a curve coin is worth a few to a few dozen BNB");
  // params are in BNB on this trader
  assert.equal(tr.p.startSol, 0.2);
  assert.equal(tr.p.unitName, "BNB");
  assert.equal(tr.portfolio(0).chain, "bsc");
  assert.equal(tr.trades({ chain: "sol" }), false);
  assert.equal(tr.trades(t), true);
});

/* ───────────── RPC pool ───────────── */

function fakeFetch(handlers) {
  const calls = [];
  const f = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, method: body.method });
    const h = handlers[url];
    const r = await h(body);
    if (r.http) return { ok: false, status: r.http, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: body.id, ...r }) };
  };
  f.calls = calls;
  return f;
}

test("RPC pool: a dead node, a node that refuses logs, then a good one; the dead one cools down", async () => {
  let t = 1000;
  const fetchImpl = fakeFetch({
    "https://a": async () => ({ http: 503 }),
    "https://b": async (b) => (b.method === "eth_getLogs" ? { error: { code: -32005, message: "limit exceeded" } } : { result: "0x10" }),
    "https://c": async (b) => (b.method === "eth_getLogs" ? { result: [{ ok: 1 }] } : { result: "0x20" }),
  });
  const rpc = createEvmRpc({ endpoints: [{ url: "https://a", maxRange: 100 }, { url: "https://b", maxRange: 100 }, { url: "https://c", maxRange: 100 }], fetchImpl, now: () => t });
  assert.equal(await rpc.blockNumber(), 16, "b answers once a is down");
  const logs = await rpc.getLogs({ fromBlock: 1, toBlock: 5, address: ["0x1"] });
  assert.deepEqual(logs, [{ ok: 1 }]);
  const h = Object.fromEntries(rpc.health().map((x) => [x.url, x]));
  assert.equal(h["https://a"].ok, false);
  assert.ok(h["https://a"].cooldownMs > 0);
  assert.equal(h["https://b"].logs, false, "b is not asked for logs again");
  // the next getLogs goes straight to c
  fetchImpl.calls.length = 0;
  await rpc.getLogs({ fromBlock: 6, toBlock: 6, address: ["0x1"] });
  assert.deepEqual(fetchImpl.calls.map((c) => c.url), ["https://c"]);
  // after the cooldown the pool still answers (a stays behind the nodes without failures)
  t += 120_000;
  assert.equal(await rpc.blockNumber(), 16);
});

test("RPC pool: an answer about the request (execution reverted) is not retried elsewhere; send methods are refused", async () => {
  const fetchImpl = fakeFetch({
    "https://a": async () => ({ error: { code: 3, message: "execution reverted" } }),
    "https://b": async () => ({ result: "0x" }),
  });
  const rpc = createEvmRpc({ endpoints: ["https://a", "https://b"], fetchImpl });
  await assert.rejects(rpc.ethCall("0x0000000000000000000000000000000000000001", "0x"), (e) => e.code === "E_RPC_ERROR");
  assert.deepEqual(fetchImpl.calls.map((c) => c.url), ["https://a"]);
  for (const m of ["eth_sendRawTransaction", "eth_sendTransaction", "eth_sign", "personal_sign"]) await assert.rejects(rpc.call(m, []), (e) => e.code === "E_FORBIDDEN");
  assert.ok(isNodeRefusal({ code: -32005, message: "limit exceeded" }));
  assert.ok(!isNodeRefusal({ code: 3, message: "execution reverted" }));
});

test("RPC pool: getLogs is cut into the range a node accepts", async () => {
  const seen = [];
  const fetchImpl = fakeFetch({ "https://a": async (b) => { const [f] = b.params; seen.push([parseInt(f.fromBlock, 16), parseInt(f.toBlock, 16)]); return { result: [] }; } });
  const rpc = createEvmRpc({ endpoints: [{ url: "https://a", maxRange: 50 }], fetchImpl });
  await rpc.getLogs({ fromBlock: 100, toBlock: 219, address: ["0x1"] });
  assert.deepEqual(seen, [[100, 149], [150, 199], [200, 219]]);
});

test("RPC pool: every node down is one clear error", async () => {
  const rpc = createEvmRpc({ endpoints: ["https://a", "https://b"], fetchImpl: async () => { throw new Error("ECONNREFUSED"); } });
  await assert.rejects(rpc.blockNumber(), (e) => e.code === "E_RPC_DOWN" && e.tried.length === 2);
});

test("BSC tape: polled logs and the same logs again from the socket are handled once, in chain order", async () => {
  const logs = F.logs.slice(0, 120);
  const got = [];
  const tape = createBscTape({ rpc: { ethCall: async () => "0x", getLogs: async () => [], blockNumber: async () => 0 }, onEvent: (e) => got.push(e), WebSocketImpl: null });
  // no lookups answer here: this is about de-duplication, not decoding
  await tape._handleLogs(logs);
  const n = tape.stats().logs;
  await tape._handleLogs([...logs].reverse());
  assert.equal(tape.stats().logs, n);
  assert.equal(tape.stats().duplicates, logs.length);
});

/* ───────────── chain setting ───────────── */

function freshConfig() {
  const dir = mkdtempSync(join(tmpdir(), "v-chain-"));
  const db = openDb(join(dir, "t.db"));
  const config = createConfig(db, null);
  db.migrate("trench", ["CREATE TABLE trench_positions (id TEXT PRIMARY KEY, mode TEXT NOT NULL, status TEXT NOT NULL, mint TEXT NOT NULL, opened_at INTEGER NOT NULL, closed_at INTEGER, json TEXT NOT NULL)"]);
  return { db, config, done: () => { db.close?.(); rmSync(dir, { recursive: true, force: true }); } };
}

test("chain setting: a new install starts on BSC; the setting is written once", () => {
  const { db, config, done } = freshConfig();
  try {
    assert.deepEqual(migrateChainSetting({ config, db, now: 5 }), { chain: "bsc", reason: "new_install" });
    assert.equal(config.get("chain").trade, "bsc");
    assert.equal(config.get("chain").migratedAt, 5);
    config.set("chain", { trade: "sol" });
    assert.deepEqual(migrateChainSetting({ config, db, now: 9 }), { chain: "sol", reason: "set" }, "the owner's choice is kept");
  } finally { done(); }
});

test("chain setting: a Solana install with open positions stays on Solana; one with only history moves to BSC and keeps its rows", () => {
  {
    const { db, config, done } = freshConfig();
    try {
      db.run("INSERT INTO trench_positions (id, mode, status, mint, opened_at, json) VALUES ('p1', 'paper', 'open', 'So1', 1, '{}')");
      assert.deepEqual(migrateChainSetting({ config, db }), { chain: "sol", reason: "open_solana_positions" });
    } finally { done(); }
  }
  {
    const { db, config, done } = freshConfig();
    try {
      db.run("INSERT INTO trench_positions (id, mode, status, mint, opened_at, json) VALUES ('p1', 'paper', 'closed', 'So1', 1, '{}')");
      assert.deepEqual(migrateChainSetting({ config, db }), { chain: "bsc", reason: "existing_install" });
      assert.equal(db.get("SELECT COUNT(*) AS n FROM trench_positions").n, 1);
    } finally { done(); }
  }
});

test("BSC params: SOL amounts scaled by bnbPerSol, percentages and times untouched, network fees BSC's; idempotent and reversible", () => {
  const raw = resolveParams("balanced");
  const b = chainParams(raw, "bsc", 0.2);
  assert.equal(b.startSol, raw.startSol * 0.2);
  assert.equal(b.minMcapSol, raw.minMcapSol * 0.2);
  assert.equal(b.feeTier2Sol, raw.feeTier2Sol * 0.2);
  assert.equal(b.spikeMinSolPerMin, raw.spikeMinSolPerMin * 0.2);
  assert.equal(b.stopPct, raw.stopPct);
  assert.equal(b.runnerMin, raw.runnerMin);
  assert.equal(b.vetoDevSold, raw.vetoDevSold);
  assert.equal(b.tipSol, 0);
  assert.equal(b.priorityFeeSol, 0);
  assert.ok(b.laneSet instanceof Set);
  assert.equal(chainParams(b, "bsc", 0.2), b);
  assert.equal(chainParams(b, "sol"), raw);
  const copy = chainParams({ ...b, startSol: 0.5 }, "bsc", 0.2);
  assert.equal(copy.startSol, 0.5, "a copied BSC set is not scaled twice");
  assert.equal(copy.minMcapSol, b.minMcapSol);
  assert.equal(CHAINS.bsc.live, false, "paper only on BSC for now");
});

/* ───────────── EVM key ───────────── */

test("EVM wallet: BIP44 m/44'/60'/0'/0/i from the vault phrase matches the standard test vector", () => {
  const seed = mnemonicToSeed("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about");
  const w0 = evmWalletKey(seed, 0), w1 = evmWalletKey(seed, 1);
  assert.equal(w0.address, "0x9858EfFD232B4033E47d90003D41EC34EcaEda94");
  assert.equal(w1.address, "0x6Fac4D18c912343BF86fa7049364Dd4E424Ab9C0");
  assert.equal(addressOf(w0.priv), w0.address);
  assert.equal(checksum("0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed"), "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"); // EIP-55 example
});
