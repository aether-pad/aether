// Market data through the relay: the client (shapes, cache, backoff, timeouts, base URL),
// the chain picker setting, relay-priced paper trading on chains without a direct feed,
// and the agent's markets tool. The relay is a local fake answering the site's shapes.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeRelay, BASE_COIN, ETH_COIN, THIN_COIN } from "./helpers/fake-market-relay.js";
import { createMarketClient, resolveBaseUrl, cleanBase, cleanCoin, DEFAULT_MARKET_URL } from "../src/market/client.js";
import { quoteFill, PAPER_DEFAULTS, createPaperBook } from "../src/market/paper.js";
import { MARKET_CHAIN_IDS, DEFAULT_VIEW, chainIdOf, isAddressOn, chainsForAddress, publicChains, launchStatus, ELYSIUM_LAUNCH_LIVE, FEE_SPLIT, LAUNCH_TYPES } from "../src/market/chains.js";

const home = mkdtempSync(join(tmpdir(), "v-market-"));
process.env.AETHER_HOME = home;
process.env.AETHER_KEYCHAIN = "memory";
const { startDaemon } = await import("../src/daemon.js");
const { connect } = await import("../src/client.js");
const { createTools } = await import("../src/agent/tools.js");

let relay, d, cli;
before(async () => {
  relay = await startFakeRelay();
  d = await startDaemon({ quiet: true, modules: ["sys", "market"] });
  cli = await connect({ client: "cli" });
  await cli.call("sys.config.set", { ns: "market", patch: { baseUrl: relay.url } });
});
after(async () => { cli?.close(); await d?.stop(); await relay?.close(); rmSync(home, { recursive: true, force: true }); });

/* ── base URL ── */

test("the market relay URL: setting first, then the phone-link relay's host, else aether-app.xyz", () => {
  assert.deepEqual(resolveBaseUrl({}), { url: DEFAULT_MARKET_URL, from: "default" });
  assert.equal(DEFAULT_MARKET_URL, "https://aether-app.xyz");
  assert.deepEqual(resolveBaseUrl({ relayUrl: "wss://relay.example.org/api/remote/ws" }), { url: "https://relay.example.org", from: "relay" });
  assert.deepEqual(resolveBaseUrl({ setting: "https://mine.example/", relayUrl: "wss://relay.example.org" }), { url: "https://mine.example", from: "setting" });
  // plain http only on this Mac; names and passwords never
  assert.equal(cleanBase("http://example.com"), "");
  assert.equal(cleanBase("http://127.0.0.1:9999/x"), "http://127.0.0.1:9999");
  assert.equal(cleanBase("https://user:pw@example.com"), "");
  assert.deepEqual(resolveBaseUrl({ setting: "ftp://nope", relayUrl: "" }), { url: DEFAULT_MARKET_URL, from: "default" });
});

test("chains: 15 in the one order every list uses, Elysium first and the default, address checks per chain", () => {
  assert.deepEqual(MARKET_CHAIN_IDS, ["elysium", "bsc", "hyperevm", "sol", "base", "eth", "robinhood", "arbitrum", "avalanche", "arc", "monad", "xlayer", "stable", "megaeth", "tron"]);
  assert.equal(DEFAULT_VIEW, "elysium");
  assert.equal(chainIdOf("Elysium"), "elysium");
  { const e = publicChains()[0]; assert.deepEqual([e.id, e.native, e.evmChainId, e.rank, e.lanes, e.paper, e.direct, e.live], ["elysium", "HYPE", 99901, true, true, true, false, false]); }
  assert.deepEqual([launchStatus("elysium"), launchStatus("sol"), launchStatus("bsc"), launchStatus("base"), launchStatus("tron")], [ELYSIUM_LAUNCH_LIVE ? "live" : "deploying", "live", "soon", "soon", "none"]);
  assert.deepEqual(FEE_SPLIT, { coinBps: 5000, platformBps: 3000, hotBps: 2000 });
  assert.equal(LAUNCH_TYPES.length, 16);
  assert.deepEqual([LAUNCH_TYPES[0].id, LAUNCH_TYPES[14].id, LAUNCH_TYPES[15].id], ["creator", "jackpot", "crosschain"]);
  assert.equal(chainIdOf("Ethereum"), "eth");
  assert.equal(chainIdOf("BNB"), "bsc");
  assert.equal(chainIdOf("dogechain"), null);
  assert.ok(isAddressOn("base", BASE_COIN));
  assert.ok(!isAddressOn("sol", BASE_COIN));
  assert.equal(chainsForAddress(BASE_COIN)[0], "elysium");
  const pc = publicChains();
  assert.equal(pc.find((c) => c.id === "sol").live, true);
  assert.ok(pc.filter((c) => c.id !== "sol").every((c) => c.live === false), "live trading is Solana only");
  assert.ok(pc.find((c) => c.id === "bsc").direct && !pc.find((c) => c.id === "bsc").paper, "BSC keeps the engine's paper book");
  assert.ok(pc.find((c) => c.id === "base").paper);
  assert.ok(!pc.find((c) => c.id === "tron").rank && !pc.find((c) => c.id === "tron").paper);
});

/* ── the client ── */

const mk = (o = {}) => {
  let t = 1_000_000;
  const clock = { now: () => t, add: (ms) => { t += ms; } };
  return { c: createMarketClient({ baseUrl: () => relay.url, now: clock.now, timeoutMs: 400, ...o }), clock };
};

test("trending: relay rows are cleaned into known shapes, and a second ask is served from the cache", async () => {
  relay.mode = "ok"; relay.hits.length = 0;
  const { c, clock } = mk();
  const r = await c.trending({ chain: "base", window: "1h", limit: 5 });
  assert.equal(r.chain, "base");
  assert.equal(r.coins.length, 2, "a row without an address is dropped");
  const [a, thin] = r.coins;
  assert.equal(a.mint, BASE_COIN);
  assert.equal(a.chain, "base");
  assert.equal(a.priceUsd, 0.01);
  assert.equal(a.socials.x, "https://x.com/degen");
  assert.equal(a.socials.website, undefined, "a javascript: link never comes through");
  assert.equal(thin.image, null, "http images are dropped");
  assert.equal(thin.priceUsd, null, "a price that is not a number becomes null, never 0");
  assert.equal(r.source.cached, false);
  assert.match(relay.hits[0], /^\/api\/market\/trending\?chain=base&window=1h&limit=5$/);
  const again = await c.trending({ chain: "base", window: "1h", limit: 5 });
  assert.equal(again.source.cached, true);
  assert.equal(relay.hits.length, 1, "no second request inside the cache time");
  clock.add(31_000);
  await c.trending({ chain: "base", window: "1h", limit: 5 });
  assert.equal(relay.hits.length, 2, "asked again once the copy is old");
});

test("inputs are checked before any request: chain, window, address", async () => {
  relay.hits.length = 0;
  const { c } = mk();
  await assert.rejects(c.trending({ chain: "tron" }), (e) => e.code === "E_BAD" && /no trending list/.test(e.message));
  await assert.rejects(c.trending({ chain: "base", window: "2h" }), (e) => e.code === "E_BAD");
  await assert.rejects(c.token({ chain: "base", address: "So11111111111111111111111111111111111111112" }), (e) => e.code === "E_BAD" && /not a coin address on Base/.test(e.message));
  await assert.rejects(c.lanes({ chain: "monad" }), (e) => e.code === "E_BAD");
  await assert.rejects(c.search({ q: "" }), (e) => e.code === "E_BAD");
  assert.equal(relay.hits.length, 0);
});

test("lanes, coin page, holders, traders, candles, search and the official token", async () => {
  relay.mode = "ok"; relay.hits.length = 0;
  const { c } = mk();
  const l = await c.lanes({ chain: "base", lp: { fresh: ["clanker", "zora", "Bad Id!"] }, qt: { soon: ["eth"] } });
  assert.deepEqual([l.fresh[0].symbol, l.soon[0].symbol, l.graduated[0].symbol], ["FRSH", "SOON", "GRAD"]);
  assert.equal(l.fresh[0].curvePct, 40);
  assert.match(relay.hits.at(-1), /lp_fresh=clanker%2Czora/);
  assert.match(relay.hits.at(-1), /qt_soon=eth/);
  assert.doesNotMatch(relay.hits.at(-1), /Bad/);
  const t = await c.token({ chain: "base", address: BASE_COIN.toUpperCase().replace("0X", "0x") });
  assert.equal(t.token.mint, BASE_COIN);
  assert.equal(t.token.safety.honeypot, false);
  assert.equal(t.token.stats["1h"].buys, 10);
  assert.equal(t.token.stats["24h"].buys, null);
  assert.match(relay.hits.at(-1), new RegExp(`/api/market/token/${BASE_COIN}\\?chain=base`), "EVM addresses are sent in lower case");
  const h = await c.holders({ chain: "base", address: BASE_COIN });
  assert.equal(h.holders.length, 1);
  assert.deepEqual(h.holders[0].tags, ["whale"]);
  const tr = await c.traders({ chain: "base", address: BASE_COIN });
  assert.equal(tr.traders[0].pnlPct, 80);
  const k = await c.candles({ chain: "base", address: BASE_COIN, res: "5m", limit: 50 });
  assert.equal(k.candles.length, 1);
  assert.match(relay.hits.at(-1), /candles\?chain=base&res=5m&limit=50/);
  const s = await c.search({ q: "pepe" });
  assert.equal(s.coins.length, 2);
  assert.equal(s.coins[1].chain, "eth");
  assert.match(relay.hits.at(-1), /search\?q=pepe&chain=all/);
  const o = await c.official();
  assert.equal(o.show, false, "no official token yet: nothing shows");
  assert.equal(o.mint, "");
  await assert.rejects(c.token({ chain: "base", address: "0x" + "9".repeat(40) }), (e) => e.code === "E_NOT_FOUND");
  assert.equal(c.status().ok, true, "a 404 is not a relay failure");
});

test("a failing relay: stale copy while it is down, then backoff without calling, then recovery", async () => {
  relay.mode = "ok"; relay.hits.length = 0;
  const { c, clock } = mk();
  await c.trending({ chain: "eth" });
  clock.add(40_000);
  relay.mode = "down";
  const stale = await c.trending({ chain: "eth" });
  assert.equal(stale.source.stale, true, "the old list stands in, marked stale");
  assert.equal(stale.coins[0].mint, ETH_COIN);
  const n = relay.hits.length;
  await assert.rejects(c.lanes({ chain: "eth" }), (e) => e.code === "E_RELAY_DOWN" && /Trying again in \d+ s/.test(e.message));
  assert.equal(relay.hits.length, n, "no request while backing off");
  assert.ok(c.status().backoffSec > 0);
  clock.add(2_100);
  await assert.rejects(c.lanes({ chain: "eth" }), (e) => e.code === "E_UPSTREAM");
  assert.ok(c.status().backoffSec >= 3, "the wait doubles after another failure");
  clock.add(5_000);
  relay.mode = "ok";
  const l = await c.lanes({ chain: "eth" });
  assert.equal(l.fresh.length, 1);
  assert.equal(c.status().ok, true);
  assert.equal(c.status().backoffSec, 0);
});

test("429 honours Retry-After; 503 not-set-up says so plainly", async () => {
  relay.mode = "rate";
  const { c } = mk();
  await assert.rejects(c.trending({ chain: "base" }), (e) => e.code === "E_RATE");
  assert.ok(c.status().backoffSec >= 7);
  const b = mk().c;
  relay.mode = "notsetup";
  await assert.rejects(b.trending({ chain: "base" }), (e) => e.code === "E_NOT_SET_UP" && /no market data set up/.test(e.message));
  relay.mode = "ok";
});

test("a relay that does not answer in time times out, and one that is not there fails fast", async () => {
  relay.mode = "slow"; relay.delayMs = 900;
  const { c } = mk({ timeoutMs: 150 });
  const t0 = Date.now();
  await assert.rejects(c.trending({ chain: "base" }), (e) => e.code === "E_RELAY_DOWN" && /did not answer/.test(e.message));
  assert.ok(Date.now() - t0 < 800);
  relay.mode = "ok";
  const gone = createMarketClient({ baseUrl: () => "http://127.0.0.1:9", timeoutMs: 500 });
  await assert.rejects(gone.trending({ chain: "base" }), (e) => e.code === "E_RELAY_DOWN");
});

test("the same request in flight is shared", async () => {
  relay.mode = "slow"; relay.delayMs = 60; relay.hits.length = 0;
  const { c } = mk({ timeoutMs: 2000 });
  const [a, b] = await Promise.all([c.search({ q: "dgt", chain: "base" }), c.search({ q: "dgt", chain: "base" })]);
  assert.equal(a.coins.length, b.coins.length);
  assert.equal(relay.hits.length, 1);
  relay.mode = "ok";
});

test("cleanCoin ignores junk", () => {
  assert.equal(cleanCoin(null), null);
  assert.equal(cleanCoin({ mint: 5 }), null);
  const c = cleanCoin({ mint: "abc", name: "x".repeat(500), priceUsd: Infinity, venue: "evil", devStatus: "rich" }, "base");
  assert.equal(c.name.length, 80);
  assert.equal(c.priceUsd, null);
  assert.equal(c.venue, "other");
  assert.equal(c.devStatus, undefined);
});

/* ── through the daemon: chain picker, market routes, relay-priced paper ── */

test("the chain picker setting: Elysium by default, any relay chain can be picked, unknown ones refused", async () => {
  const v = await cli.call("market.view.get");
  assert.equal(v.view, "elysium");
  assert.equal(v.chain.native, "HYPE");
  const info = await cli.call("market.launch.info");
  assert.equal(info.default, "elysium");
  assert.equal(info.venues[0].chain, "elysium");
  assert.equal(info.venues.find((x) => x.chain === "sol").venue, "Pump.fun");
  assert.equal(info.types.length, 16);
  const set = await cli.call("market.view.set", { chain: "base" });
  assert.equal(set.view, "base");
  assert.equal(set.chain.name, "Base");
  assert.equal((await cli.call("sys.config.get", { ns: "market" })).view, "base");
  await assert.rejects(cli.call("market.view.set", { chain: "dogechain" }), (e) => e.code === "E_BAD_REQUEST");
  const st = await cli.call("market.status");
  assert.equal(st.url, relay.url);
  assert.equal(st.from, "setting");
  assert.equal(st.view, "base");
  // the board's default chain answers when no chain is named
  const tr = await cli.call("market.trending", {});
  assert.equal(tr.chain, "base");
  await cli.call("market.view.set", { chain: "bsc" });
});

test("market routes over RPC, with relay errors as plain RPC errors", async () => {
  const r = await cli.call("market.token", { address: ETH_COIN, chain: "eth" });
  assert.equal(r.token.symbol, "DGT");
  await assert.rejects(cli.call("market.trending", { chain: "tron" }), (e) => e.code === "E_BAD_REQUEST");
  await assert.rejects(cli.call("market.trending", { chain: "nope" }), (e) => e.code === "E_BAD_REQUEST" && /unknown chain/.test(e.message));
});

test("paper fills priced from relay data: impact against half the pool plus a flat cost", () => {
  const q = quoteFill({ priceUsd: 2, liquidityUsd: 100_000 }, 1000, "buy");
  assert.ok(Math.abs(q.impactPct - 2) < 1e-9, "1000 against 50 000 of quote side is 2%");
  assert.ok(Math.abs(q.fillPriceUsd - 2.04) < 1e-9);
  assert.equal(q.costUsd, (1000 * PAPER_DEFAULTS.costBps) / 1e4);
  assert.throws(() => quoteFill({ priceUsd: 2, liquidityUsd: 900 }, 10, "buy"), (e) => e.code === "E_THIN");
  assert.throws(() => quoteFill({ priceUsd: 2, liquidityUsd: 100_000 }, 6000, "buy"), (e) => e.code === "E_THIN");
  assert.throws(() => quoteFill({ priceUsd: null, liquidityUsd: 100_000 }, 10, "buy"), (e) => e.code === "E_NO_PRICE");
});

test("relay-priced paper on Base: buy, the price moves, sell, PnL in paper dollars", async () => {
  relay.mode = "ok";
  relay.prices.set(BASE_COIN, 0.01);
  const a0 = await cli.call("market.paper.account", { chain: "base" });
  assert.equal(a0.cashUsd, 1000);
  assert.equal(a0.pricing, "relay");
  const p = await cli.call("market.paper.buy", { chain: "base", mint: BASE_COIN, usd: 100 });
  assert.equal(p.pricing, "relay");
  assert.equal(p.unit, "USD");
  assert.equal(p.chain, "base");
  // 100 against 200 000 quote side = 0.05% impact; 1% cost
  const fill = 0.01 * (1 + 100 / 200_000);
  assert.ok(Math.abs(p.tokens - 99 / fill) < 1e-6);
  assert.ok(p.fills[0].priceAgeMs >= 0);
  const a1 = await cli.call("market.paper.account", { chain: "base" });
  assert.equal(a1.cashUsd, 900);
  assert.equal(a1.open, 1);
  await assert.rejects(cli.call("market.paper.buy", { chain: "base", mint: BASE_COIN, usd: 10 }), (e) => e.code === "E_BUSY");
  relay.prices.set(BASE_COIN, 0.02);
  d.ctx.services.market.client.clear();
  const n = await d.ctx.services.market.paper.refresh();
  assert.equal(n, 1);
  const marked = await cli.call("market.paper.get", { id: p.id });
  assert.ok(marked.pnlPct > 90 && marked.pnlPct < 100, "marked at the relay's new price");
  const half = await cli.call("market.paper.sell", { id: p.id, pct: 50 });
  assert.equal(half.status, "open");
  const done = await cli.call("market.paper.sell", { id: p.id });
  assert.equal(done.status, "closed");
  assert.ok(done.pnlUsd > 80, "about doubled, less impact and costs");
  const a2 = await cli.call("market.paper.account", { chain: "base" });
  assert.equal(a2.trades, 1);
  assert.equal(a2.wins, 1);
  assert.ok(a2.cashUsd > 1080);
  const closed = await cli.call("market.paper.positions", { chain: "base", status: "closed" });
  assert.equal(closed[0].id, p.id);
});

test("relay paper refuses: thin pools, BSC and Solana (the engine's), coin-page-only chains, the agent, stale prices", async () => {
  await assert.rejects(cli.call("market.paper.buy", { chain: "base", mint: THIN_COIN, usd: 10 }), (e) => e.code === "E_THIN");
  await assert.rejects(cli.call("market.paper.buy", { chain: "bsc", mint: BASE_COIN, usd: 10 }), (e) => e.code === "E_BAD_REQUEST" && /Aether engine/.test(e.message));
  await assert.rejects(cli.call("market.paper.buy", { chain: "tron", mint: "T" + "1".repeat(33), usd: 10 }), (e) => e.code === "E_BAD_REQUEST");
  await assert.rejects(cli.call("market.paper.buy", { chain: "base", mint: BASE_COIN, usd: "10" }), (e) => e.code === "E_BAD_REQUEST");
  const agent = await connect({ client: "agent" });
  try { await assert.rejects(agent.call("market.paper.buy", { chain: "base", mint: BASE_COIN, usd: 10 }), (e) => e.code === "E_FORBIDDEN"); } finally { agent.close(); }
  // relay down: an old cached price is not good enough to trade on
  const { c, clock } = mk();
  const book = createPaperBook({ db: d.ctx.db, client: c, now: clock.now });
  await c.token({ chain: "eth", address: ETH_COIN });
  clock.add(40_000);
  relay.mode = "down";
  await assert.rejects(book.buy({ chain: "eth", mint: ETH_COIN, usd: 10 }), (e) => e.code === "E_STALE");
  relay.mode = "ok";
  assert.equal(book.positions({ chain: "eth" }).length, 0);
});

test("the agent's markets tool reads trending and coins on any chain, and cannot trade", async () => {
  const ctx = { ...d.ctx, act: () => ({ app: "trenches", verb: "read", id: "a1" }) };
  const tools = createTools(ctx, { mac: {}, skills: {}, approvals: {}, osState: {} });
  let r = await tools.run("markets", { action: "trending", chain: "base", limit: 3 });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /DGT/);
  assert.match(r.text, /"chain": ?"base"/);
  r = await tools.run("markets", { action: "coin", chain: "eth", address: ETH_COIN });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /safety/);
  r = await tools.run("markets", { action: "search", q: "pepe" });
  assert.match(r.text, /PEPE/);
  r = await tools.run("markets", { action: "lanes", chain: "base", lane: "soon" });
  assert.match(r.text, /SOON/);
  r = await tools.run("markets", { action: "buy", chain: "base" });
  assert.equal(r.isError, true, "no trading action exists");
  r = await tools.run("markets", { action: "coin", chain: "base" });
  assert.equal(r.isError, true);
});
