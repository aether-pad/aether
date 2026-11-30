/**
 * market — market data for every chain Aether can show, read through our relay
 * (aether-app.xyz, or the relay the owner set). The relay holds the market data
 * provider's key; this Mac never does, and sends nothing about the owner.
 *
 * Elysium is the default chain. BNB Chain and Solana keep their direct on-chain
 * feeds in the trench engine; for them this module only adds extras (trending,
 * coin facts, holders). On Elysium and the other chains it is the only source
 * of coins: trending and lane
 * boards, coin pages, search, and paper trading priced from relay data
 * (paper.js; marked relay-priced, seconds behind the chain). Live trading is
 * never offered from here.
 *
 * Settings (namespace "market"): view (the chain the board shows), baseUrl
 * (blank = the phone-link relay's host, else aether-app.xyz), paper start balance.
 */

import { createMarketClient, resolveBaseUrl, cleanBase, MarketError, WINDOWS, RESOLUTIONS } from "./client.js";
import { createPaperBook, PaperError, PAPER_MIGRATIONS, PAPER_DEFAULTS } from "./paper.js";
import { MARKET_CHAINS, isMarketChain, marketChain, publicChains, DEFAULT_VIEW, chainIdOf, chainsForAddress, launchStatus, LAUNCH_STATUS_LABEL, FEE_SPLIT, HOT_WALLET_LABEL, LAUNCH_TYPES } from "./chains.js";
import { createEvmRpc, ELYSIUM, ELYSIUM_HTTP_POOL, withOwnEndpoints } from "../chain/evm-rpc.js";
import { isMac, isRemote, isAgent } from "../policy.js";

export const MARKET_DEFAULTS = {
  view: DEFAULT_VIEW,
  baseUrl: "",
  paperStartUsd: PAPER_DEFAULTS.startUsd,
  refreshSec: 20,
  timeoutSec: 8,
};

export async function register(ctx) {
  const { rpc, RpcError, db, bus, config } = ctx;
  const log = ctx.log.child ? ctx.log.child("market") : ctx.log;
  config.define("market", MARKET_DEFAULTS);
  db.migrate("market", PAPER_MIGRATIONS);
  const cfg = () => config.get("market");
  config.describe("market", {
    title: "Market data", group: "Trading", order: 6,
    fields: [
      { key: "view", label: "Board chain", type: "select", options: MARKET_CHAINS.map((c) => ({ value: c.id, label: c.name + (c.direct ? " (direct feed)" : c.rank ? " (relay)" : " (coin pages only)") })), help: "Which chain the Feed shows. BNB Chain and Solana are read straight from the chain; the others come from the relay at aether-app.xyz and are watch-only plus paper." },
      { key: "baseUrl", label: "Market relay", type: "text", advanced: true, help: "Blank: the phone-link relay's host if one is set, else https://aether-app.xyz. The relay holds the market data key; this Mac never does." },
      { key: "paperStartUsd", label: "Paper dollars per relay chain", type: "number", min: 10, max: 1_000_000, step: 10, unit: "USD", advanced: true, help: "Start balance of each relay-priced paper account (used on the next reset)." },
    ],
  });

  const base = () => resolveBaseUrl({ setting: cfg().baseUrl, relayUrl: config.get("remote")?.relayUrl });
  const client = createMarketClient({ baseUrl: () => base().url, timeoutMs: Math.max(2, Math.min(30, Number(cfg().timeoutSec) || 8)) * 1000, log, userAgent: `Aether-agent/${ctx.version || "0"}` });
  const paper = createPaperBook({ db, client, bus, log, opts: () => ({ startUsd: Number(cfg().paperStartUsd) > 0 ? Number(cfg().paperStartUsd) : PAPER_DEFAULTS.startUsd }) });

  const E = (e) => {
    if (e instanceof MarketError || e instanceof PaperError) return new RpcError(e.code === "E_BAD" ? "E_BAD_REQUEST" : e.code, e.message);
    return e;
  };
  const wrap = (fn) => async (p = {}, meta = {}) => { try { return await fn(p || {}, meta); } catch (e) { throw E(e); } };
  const bad = (m) => { throw new RpcError("E_BAD_REQUEST", m); };
  const chainParam = (c, fallback = cfg().view) => {
    const id = c === undefined || c === null || c === "" ? fallback : chainIdOf(c);
    if (!id) bad(`unknown chain: ${String(c).slice(0, 20)}. Chains: ${MARKET_CHAINS.map((x) => x.id).join(", ")}`);
    return id;
  };
  const view = () => (isMarketChain(cfg().view) ? cfg().view : DEFAULT_VIEW);
  const status = () => {
    const b = base();
    return { ...client.status(), url: b.url, from: b.from, view: view(), chains: publicChains(), windows: WINDOWS, resolutions: RESOLUTIONS };
  };

  rpc.handle("market.status", () => status());
  rpc.handle("market.chains", () => publicChains());
  /** Where coins can be launched and what the fees are: the same facts for the Launch app, the agent and the terminal. */
  rpc.handle("market.launch.info", () => ({
    default: DEFAULT_VIEW,
    venues: publicChains().map((c) => ({ chain: c.id, name: c.name, native: c.native, status: launchStatus(c.id), label: LAUNCH_STATUS_LABEL[launchStatus(c.id)], venue: c.launch === "pump" ? "Pump.fun" : c.launch === "none" ? "" : "Aether contracts" })),
    feeSplit: FEE_SPLIT, hotWalletLabel: HOT_WALLET_LABEL, types: LAUNCH_TYPES,
  }));
  rpc.handle("market.view.get", () => ({ view: view(), chain: publicChains().find((c) => c.id === view()) }));
  rpc.handle("market.view.set", ({ chain } = {}) => {
    const id = chainIdOf(chain);
    if (!id) bad("unknown chain");
    config.set("market", { view: id });
    bus.emit("market.view", { view: id });
    return { view: id, chain: publicChains().find((c) => c.id === id) };
  });
  rpc.handle("market.trending", wrap(({ chain, window = "1h", limit = 50 }) => client.trending({ chain: chainParam(chain), window, limit })));
  rpc.handle("market.lanes", wrap(({ chain, lp, qt }) => client.lanes({ chain: chainParam(chain), lp: lp || {}, qt: qt || {} })));
  rpc.handle("market.token", wrap(async ({ chain, address, mint }) => {
    const a = String(address || mint || "").trim();
    const c = chain ? chainParam(chain) : (chainsForAddress(a).includes(view()) ? view() : chainsForAddress(a)[0]);
    if (!c) bad("that is not a coin address on any chain Aether knows");
    return client.token({ chain: c, address: a });
  }));
  rpc.handle("market.candles", wrap(({ chain, address, mint, res = "1m", to, limit = 120 }) => client.candles({ chain: chainParam(chain), address: address || mint, res, to, limit })));
  rpc.handle("market.holders", wrap(({ chain, address, mint }) => client.holders({ chain: chainParam(chain), address: address || mint })));
  rpc.handle("market.traders", wrap(({ chain, address, mint }) => client.traders({ chain: chainParam(chain), address: address || mint })));
  rpc.handle("market.search", wrap(({ q, chain }) => client.search({ q, chain: chain === "all" || chain === undefined ? "all" : chainParam(chain) })));
  rpc.handle("market.official", wrap(() => client.official()));

  /* ── relay-priced paper (chains without a direct feed) ── */
  const ownerOnly = (meta, what) => {
    if (isMac(meta) || isRemote(meta)) return;
    throw new RpcError("E_FORBIDDEN", isAgent(meta) ? `the agent cannot ${what}; the owner does that from the Aether app` : `${what} is done from the Aether app, the terminal or the paired phone`);
  };
  rpc.handle("market.paper.account", wrap(({ chain }) => paper.account(chainParam(chain))));
  rpc.handle("market.paper.positions", wrap(({ chain, status: st = "open", limit = 50 }) => paper.positions({ chain: chain === "all" ? "all" : chain ? chainParam(chain) : undefined, status: st, limit })));
  rpc.handle("market.paper.get", wrap(({ id }) => paper.get(id)));
  rpc.handle("market.paper.buy", wrap(async ({ chain, mint, address, usd }, meta) => {
    ownerOnly(meta, "place a paper buy");
    const c = chainParam(chain);
    const p = await paper.buy({ chain: c, mint: address || mint, usd, by: meta?.client || "owner" });
    ctx.think?.("act", `Paper buy of $${p.symbol} on ${marketChain(c).name} for $${p.costUsd} (relay-priced)`, [], 0.6, "system");
    return p;
  }));
  rpc.handle("market.paper.sell", wrap(async ({ id, pct = 100 }, meta) => {
    ownerOnly(meta, "sell a paper position");
    const p = await paper.sell({ id, pct });
    ctx.think?.("act", `Paper sell of $${p.symbol} on ${marketChain(p.chain).name}: ${p.status === "closed" ? "closed" : pct + "%"} (relay-priced)`, [], 0.6, "system");
    return p;
  }));
  rpc.handle("market.paper.reset", wrap(({ chain, startUsd }, meta) => {
    ownerOnly(meta, "reset a paper account");
    return paper.reset(chainParam(chain), startUsd);
  }));

  /* ── Elysium, read straight from its public nodes (read-only: the pool cannot send) ── */
  const elysiumPool = async () => {
    const own = [];
    try { const k = await ctx.keys?.getKey?.("elysium_rpc_url"); if (k && /^https:\/\//.test(k)) own.push(k); } catch { /* none */ }
    return withOwnEndpoints(ELYSIUM_HTTP_POOL, own); // public nodes in rotation; the owner's own node is the last resort
  };
  const elysium = { rpc: createEvmRpc({ endpoints: ELYSIUM_HTTP_POOL, rotate: true }), own: 0, net: null };
  const elysiumRpc = async () => {
    const eps = await elysiumPool();
    if (eps.length - ELYSIUM_HTTP_POOL.length !== elysium.own) { elysium.rpc = createEvmRpc({ endpoints: eps, rotate: true }); elysium.own = eps.length - ELYSIUM_HTTP_POOL.length; }
    return elysium.rpc;
  };
  /** market.network → is Elysium reachable, at which block, at what gas price. Cached 10 s. */
  rpc.handle("market.network", async ({ chain = "elysium", refresh } = {}) => {
    if (chainIdOf(chain) !== "elysium") bad("network status is read for Elysium only");
    const t = Date.now();
    if (!refresh && elysium.net && t - elysium.net.at < 10_000) return elysium.net;
    const pool = await elysiumRpc();
    const out = { chain: "elysium", name: ELYSIUM.name, native: ELYSIUM.native, chainId: ELYSIUM.chainId, ok: false, block: 0, gasGwei: null, error: "", at: t, endpoints: [], publicEndpoints: ELYSIUM_HTTP_POOL.length, launch: launchStatus("elysium") };
    try {
      const id = await pool.call("eth_chainId", []);
      if (String(id).toLowerCase() !== ELYSIUM.chainIdHex) throw new Error(`a node answered chain id ${String(id).slice(0, 12)}, not ${ELYSIUM.chainId}`);
      out.block = await pool.blockNumber();
      try { out.gasGwei = Math.round(Number(BigInt(await pool.call("eth_gasPrice", []))) / 1e6) / 1e3; } catch { /* some nodes refuse it */ }
      out.ok = out.block > 0;
    } catch (e) { out.error = String(e?.message || e).slice(0, 160); }
    out.endpoints = pool.health().map((h) => ({ host: new URL(h.url).host, ok: h.ok, fails: h.fails, calls: h.calls, lastResort: h.lastResort }));
    elysium.net = out;
    return out;
  });
  ctx.services.elysium = { rpc: elysiumRpc };

  ctx.services.market = { client, paper, status, chains: publicChains, view, base };

  let timer = null, busy = false;
  return {
    start() {
      const every = Math.max(5, Math.min(300, Number(cfg().refreshSec) || 20)) * 1000;
      timer = setInterval(async () => {
        if (busy || !paper.hasOpen()) return;
        busy = true;
        try { await paper.refresh({ max: 8 }); } catch (e) { log.debug?.("market refresh: " + e.message); } finally { busy = false; }
      }, every);
      timer.unref?.();
      log(`market: data through ${base().url} (${base().from})`);
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
  };
}

export { cleanBase };
