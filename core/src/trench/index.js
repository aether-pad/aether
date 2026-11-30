/**
 * trench — Aether's trader. Live tape → token state → millisecond scorer →
 * paper (or, when armed, live) trades with the owner's exits → a memory filed
 * for every closed trade. Also the wallet tracker, tape recorder, replays and
 * live side-by-side sims, and the market data source client (ctx.services.gmgn).
 *
 * Hot path: one tape event updates one TokenState (fixed rings, no SQLite) and
 * lets each trader look at that mint. Everything that touches SQLite goes
 * through a write queue flushed once a second in one transaction.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createLiveTape } from "./live.js";
import { createTapeWriter, listTapes, tapePath, loadTape, safeTapeName } from "./tape.js";
import { createMetaFetcher, NARRATIVE_SCHEMA, NARRATIVE_SYSTEM, twitterHandle } from "./meta.js";
import { createSolPrice } from "./solprice.js";
import { createNameFetcher } from "./names.js";
import { Market } from "./market.js";
import { Trader, publicPosition } from "./trader.js";
import { WalletTracker } from "./wallets.js";
import { resolveParams, listStrategies, STRATEGIES } from "./strategies.js";
import { Adapter, ADAPT_DEFAULTS, OWNER_KEYS } from "./adapt.js";
import { evaluate, decisionSignals } from "./scorer.js";
import { tokenSnap, stageOf } from "./snapshot.js";
import { createGmgn } from "./gmgn.js";
import { createGmgnHttp } from "./gmgn-http.js";
import { createGmgnFeed, FEED_DEFAULTS } from "./gmgn-feed.js";
import { createLiveExecutor } from "./live-exec.js";
import { replay as runReplay } from "./sim.js";
import { skipOutcomes, compareVariants, GATE_VARIANTS } from "./skips.js";
import { LIMITS, quoteBuy, networkFeeSol } from "./fill.js";
import { isMac, isRemote } from "../policy.js";
import { CHAINS, CHAIN_DEFAULTS, chainParams, migrateChainSetting, isChain, chainOf } from "../chain/index.js";
import { createEvmRpc, BSC_HTTP_POOL, BSC_WS_URL, withOwnEndpoints } from "../chain/evm-rpc.js";
import { createBscTape } from "./bsc/feed.js";

export const DEFAULTS = {
  strategy: "balanced",
  running: false,
  strategies: {}, // user parameter overrides: { id: { name?, description?, params: {...} } }
  seed: 1,
  feedMinScore: 15,
  tokenEventMs: 1000,
  tradeEventMs: 1000,
  rpcCommitment: "confirmed",
  pumpportal: true,
  solUsdDefault: 150,
  bnbUsdDefault: 550, // BNB/USD when every ticker fails (it was ~553 on 2026-11-27)
  liveWallet: "",
  liveMaxSol: 0.5,
  autoTrackKol: 20,
  llmNarrative: true,
  llmPerMin: 6,
  xPerMin: 4,
  gmgnEnrich: true,
  narrateEyeScore: 50,
  tapeSource: "live", // "live" | "none" (no sockets; events come from services.trench._feed — tests and tools)
};

const MIGRATIONS = [
  "CREATE TABLE trench_positions (id TEXT PRIMARY KEY, mode TEXT NOT NULL, status TEXT NOT NULL, mint TEXT NOT NULL, opened_at INTEGER NOT NULL, closed_at INTEGER, json TEXT NOT NULL)",
  "CREATE INDEX trench_positions_status ON trench_positions(status, opened_at)",
  "CREATE INDEX trench_positions_mint ON trench_positions(mint)",
  "CREATE TABLE trench_decisions (id TEXT PRIMARY KEY, at INTEGER NOT NULL, mint TEXT NOT NULL, action TEXT NOT NULL, json TEXT NOT NULL)",
  "CREATE INDEX trench_decisions_at ON trench_decisions(at)",
  "CREATE INDEX trench_decisions_mint ON trench_decisions(mint, at)",
  "CREATE TABLE trench_equity (at INTEGER NOT NULL, mode TEXT NOT NULL, equity_sol REAL NOT NULL)",
  "CREATE INDEX trench_equity_at ON trench_equity(mode, at)",
  "CREATE TABLE trench_state (key TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at INTEGER NOT NULL)",
  "CREATE TABLE trench_wallets (address TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at INTEGER NOT NULL)",
  "CREATE TABLE trench_wallet_signals (at INTEGER NOT NULL, address TEXT NOT NULL, json TEXT NOT NULL)",
  "CREATE INDEX trench_wallet_signals_addr ON trench_wallet_signals(address, at)",
  "CREATE TABLE trench_sims (id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, json TEXT NOT NULL)",
  // 2026-11-27: BSC. Rows written before this are Solana's.
  "ALTER TABLE trench_positions ADD COLUMN chain TEXT NOT NULL DEFAULT 'sol'",
  "ALTER TABLE trench_equity ADD COLUMN chain TEXT NOT NULL DEFAULT 'sol'",
  "CREATE INDEX trench_positions_chain ON trench_positions(chain, status, mode)",
];

const sym = (t) => "$" + (t?.symbol || (t?.mint || "").slice(0, 4));
const fmtPct = (x) => `${x >= 0 ? "+" : ""}${x.toFixed(1)}%`;

function createWriteQueue(db, log) {
  let q = [];
  const flush = () => {
    if (!q.length) return;
    const batch = q; q = [];
    try { db.tx(() => { for (const [sql, args] of batch) db.run(sql, ...args); }); } catch (e) { log.warn?.("trench: write batch failed " + e.message); }
  };
  const timer = setInterval(flush, 1000);
  timer.unref?.();
  return { push(sql, ...args) { q.push([sql, args]); if (q.length > 5000) flush(); }, flush, stop() { clearInterval(timer); flush(); } };
}

export async function register(ctx) {
  const { rpc, RpcError, db, bus, config, keys, paths } = ctx;
  const log = ctx.log.child ? ctx.log.child("trench") : ctx.log;
  config.define("trench", DEFAULTS);
  const cfg = () => config.get("trench");
  const mode = () => (config.get("app").mode === "live" ? "live" : "paper");
  db.migrate("trench", MIGRATIONS);
  const writes = createWriteQueue(db, log);

  /* ───────────── chain: BSC first, Solana too (core/src/chain) ───────────── */
  const chainMig = migrateChainSetting({ config, db });
  if (chainMig.reason !== "set") log(`trench: trading chain is ${chainMig.chain} (${chainMig.reason})`);
  config.describe("chain", {
    title: "Chain", group: "Trading", order: 5,
    fields: [
      { key: "trade", label: "Trade on", type: "select", options: [{ value: "bsc", label: "BNB Chain (Four.meme, Flap)" }, { value: "sol", label: "Solana (pump.fun)" }], help: "One paper balance per chain; BNB and SOL never mix. BSC is paper only for now." },
      { key: "watchOther", label: "Also show the other chain's launches", type: "bool", help: "Watch only: the trader enters coins on its own chain." },
      { key: "bnbPerSol", label: "BNB per SOL in the strategy settings", type: "number", min: 0.02, max: 2, step: 0.01, advanced: true, help: "The strategies were tuned in SOL on pump.fun. On BSC every SOL amount is multiplied by this (curve sizes: ~85 SOL vs ~18 BNB)." },
      { key: "bscRpcPool", label: "Extra BSC RPC URLs", type: "text", advanced: true, help: "Comma separated https URLs. The public nodes are tried first, in turn; these, and a bsc_rpc_url key in the Keychain, are the last resort when every public node fails." },
    ],
  });
  const chainCfg = () => config.get("chain");
  const tradeChain = () => (isChain(chainCfg().trade) ? chainCfg().trade : "bsc");
  const bnbPerSol = () => { const v = Number(chainCfg().bnbPerSol); return v > 0 ? v : CHAIN_DEFAULTS.bnbPerSol; };
  const watching = (c) => tradeChain() === c || !!chainCfg().watchOther;
  const unitOf = (c) => CHAINS[c]?.native || "SOL";
  const pfKey = (m, c = tradeChain()) => (c === "sol" ? "pf:" + m : `pf:${c}:` + m);
  async function bscPool() {
    const extra = [];
    try { const k = await keys.getKey("bsc_rpc_url"); if (k && /^https:\/\//.test(k)) extra.push({ url: k, maxRange: 1000 }); } catch { /* none */ }
    for (const u of String(chainCfg().bscRpcPool || "").split(",").map((x) => x.trim()).filter((x) => /^https:\/\//.test(x))) extra.push({ url: u, maxRange: 500 });
    return withOwnEndpoints(BSC_HTTP_POOL, extra); // public nodes first; the owner's own endpoints are the last resort
  }
  const bscRpcHolder = { rpc: createEvmRpc({ endpoints: BSC_HTTP_POOL }) };
  ctx.services.bsc = { rpc: () => bscRpcHolder.rpc, chain: tradeChain };
  const bad = (m) => { throw new RpcError("E_BAD_REQUEST", m); };

  /* ───────────── the market data source ───────────── */
  const gmgn = createGmgn({ keys, RpcError, sandbox: join(paths.home, "gmgn-sandbox"), log });
  ctx.services.gmgn = { available: gmgn.available, call: gmgn.call, canTrade: gmgn.canTrade, status: gmgn.status };
  const avail = { gmgn: false, x: false, llm: false };
  /* Market data over HTTPS (read-only, no process per call) and the board's view rules */
  config.define("gmgnfeed", FEED_DEFAULTS);
  config.describe("gmgnfeed", {
    title: "Solana trending feed", group: "Trading", order: 30,
    fields: [
      { key: "enabled", label: "Use the Solana trending feed", type: "bool", help: "New, near-migration and migrated lists plus 1m/5m trending, polled over HTTPS with your Solana data key. Runs only when the key is set." },
      { key: "plan", label: "Data plan", type: "select", options: [{ value: "free", label: "Free (5/s)" }, { value: "plus", label: "Plus (20/s)" }, { value: "pro", label: "Pro (50/s)" }] },
      { key: "budgetPct", label: "Share of the plan's rate to use", type: "number", min: 5, max: 90, step: 5, unit: "%", help: "The data source bans a key that bursts; staying well under the limit keeps it safe." },
      { key: "trenchesSec", label: "Lists every", type: "number", min: 1, max: 60, step: 1, unit: "s", advanced: true },
      { key: "rankSec", label: "Trending every", type: "number", min: 2, max: 120, step: 1, unit: "s", advanced: true },
    ],
  });
  config.define("feedview", { enabled: true, youngMin: 10, youngShowUsd: 5000, oldHideUsd: 5000, oldShowUsd: 6000, migratedMinUsd: 20000 });
  config.describe("feedview", {
    title: "Feed", group: "Trading", order: 25,
    fields: [
      { key: "enabled", label: "Filter the board by market cap", type: "bool", help: "What the board shows. The agent still watches and trades every coin." },
      { key: "youngMin", label: "A coin counts as new for", type: "number", min: 1, max: 60, step: 1, unit: "min" },
      { key: "youngShowUsd", label: "New coins show from", type: "number", min: 0, max: 100000, step: 500, unit: "$", help: "Shown at this market cap, hidden again below it, back when it returns." },
      { key: "oldHideUsd", label: "Older coins hide below", type: "number", min: 0, max: 100000, step: 500, unit: "$" },
      { key: "oldShowUsd", label: "Older coins come back from", type: "number", min: 0, max: 100000, step: 500, unit: "$" },
      { key: "migratedMinUsd", label: "Migrated coins show from", type: "number", min: 0, max: 1000000, step: 1000, unit: "$" },
    ],
  });
  let viewCfg = config.get("feedview");
  const gmgnHttp = createGmgnHttp({ getKey: () => keys.getKey("gmgn"), plan: () => config.get("gmgnfeed").plan, budgetPct: () => config.get("gmgnfeed").budgetPct, log });
  const feedOn = () => !!S.gfeed?.running();
  const refreshAvail = async () => {
    try { avail.gmgn = await gmgn.available(); } catch { avail.gmgn = false; }
    try { avail.gmgnKey = await keys.hasKey("gmgn"); } catch { avail.gmgnKey = false; }
    syncFeed();
    try { avail.x = !!(await ctx.services.intel?.x?.available?.()); } catch { avail.x = false; }
    try { avail.llm = !!(await ctx.services.llm?.available?.()); } catch { avail.llm = false; }
  };

  /* ───────────── state ───────────── */
  const S = {
    market: null, tape: null, meta: null, trader: null, since: undefined,
    recorders: new Map(), // name -> { writer, until, timer }
    sims: new Map(), // id -> SimRun
    simJobs: new Map(), // group id -> { abort, traders, kind, timer }
    timers: [],
    lastStatusAt: 0, lastPfAt: 0, lastStateSaveAt: 0, lastEquityAt: 0,
    narr: { tokens: 4, at: Date.now() },
    llmCalls: [], xCalls: [], gmgnPending: 0,
  };

  /* ───────────── narration (a readable stream, not a log) ───────────── */
  function think(kind, text, refs = [], intensity = 0.5, source = "trench") {
    const now = Date.now();
    const n = S.narr;
    n.tokens = Math.min(4, n.tokens + ((now - n.at) / 1000) * 2);
    n.at = now;
    if (n.tokens < 1 && intensity < 0.7) return null;
    n.tokens = Math.max(-2, n.tokens - 1);
    return ctx.think(kind, text, { source, refs, intensity });
  }
  const tokRef = (t) => ({ type: "token", id: t.mint, label: sym(t) });
  const posRef = (p) => ({ type: "position", id: p.id, label: "$" + p.symbol });

  /* ───────────── wallet tracker (persistent) ───────────── */
  const wUpd = new Map(); // address -> last wallet.update emit
  const saveWallet = (w) => writes.push("INSERT INTO trench_wallets (address, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(address) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at", w.address, JSON.stringify(w), Date.now());
  const tracker = new WalletTracker({
    hooks: {
      tracked(w) {
        saveWallet(w);
        bus.emit("wallet.tracked", { ...w, tags: w.tags.slice() });
        think("think", `Tracking wallet ${w.label || w.address.slice(0, 6)}… (${w.source}${w.note ? ": " + w.note : ""})`, [{ type: "wallet", id: w.address, label: w.label }], 0.5, "wallets");
        ctx.act("wallets", "focus", `Track ${w.label || w.address.slice(0, 6)}`, { target: "wallet:" + w.address });
      },
      update(w, info) {
        // a busy wallet settles many evaluations: persist and emit at most every 5 s unless its status changed
        const now = Date.now();
        if (!info?.statusChanged && !info?.bot && now - (wUpd.get(w.address) || 0) < 5000) return;
        wUpd.set(w.address, now);
        if (wUpd.size > 5000) wUpd.clear();
        saveWallet(w);
        bus.emit("wallet.update", { ...w, tags: w.tags.slice() });
        if (info?.bot) think("observe", `Muted ${w.label || w.address.slice(0, 6)}…: it trades like a bot (every coin, all the time)`, [{ type: "wallet", id: w.address, label: w.label }], 0.5, "wallets");
        if (info?.statusChanged && w.status === "trusted") think("decide", `Wallet ${w.label || w.address.slice(0, 6)} is now trusted (${w.hits} hits, ${w.misses} misses): copy buys unlocked`, [{ type: "wallet", id: w.address, label: w.label }], 0.7, "wallets");
      },
      signal(sig, w, token) {
        writes.push("INSERT INTO trench_wallet_signals (at, address, json) VALUES (?, ?, ?)", sig.at, sig.address, JSON.stringify(sig));
        bus.emit("wallet.signal", sig);
        if (sig.side === "buy" && w.status === "trusted") think("observe", `${w.label || w.address.slice(0, 6)} (confidence ${Math.round(w.confidence)}) bought ${sym(token)}`, [{ type: "wallet", id: w.address, label: w.label }, tokRef(token)], 0.6, "wallets");
      },
      promoted() {},
      scan(mints) { if (avail.gmgn) gmgnTopTraders(mints).catch(() => {}); },
    },
  });
  for (const r of db.all("SELECT json FROM trench_wallets")) { try { const w = JSON.parse(r.json); tracker.tracked.set(w.address, w); } catch { /* skip */ } }

  async function gmgnTopTraders(mints) {
    for (const mint of mints.slice(0, 3)) {
      const list = await gmgn.topTraders(mint, 20).catch(() => []);
      const now = Date.now() / 1000;
      const good = list.filter((w) => w.address && (w.profitUsd || 0) > 0 && w.lastActive && now - w.lastActive < 12 * 3600).slice(0, 5);
      if (!good.length) continue;
      const stats = await gmgn.walletStats(good.map((w) => w.address)).catch(() => []);
      const solUsd = solPrice.usd();
      for (const w of good) {
        const st = stats.find((s) => s.address === w.address);
        try { tracker.track(w.address, { source: "top_trader", tags: ["gmgn-top", ...w.tags.slice(0, 3)], label: w.name, confidence: 45, pnl12hSol: w.profitUsd / solUsd, winRate: st?.winRate, note: `Market data top trader in ${mint.slice(0, 6)}…`, at: Date.now() }); } catch { /* bad address */ }
      }
    }
  }

  /* ───────────── SOL price, metadata ───────────── */
  const solPrice = createSolPrice({ defaultUsd: cfg().solUsdDefault, log, onChange: (p) => feed({ k: "S", at: Date.now(), usd: p.usd, source: p.source }) });
  const bnbPrice = createSolPrice({ symbol: "BNB", defaultUsd: cfg().bnbUsdDefault, log, onChange: (p) => feed({ k: "S", chain: "bsc", at: Date.now(), usd: p.usd, source: p.source }) });

  /* ───────────── market (shared by the main trader and live sims) ───────────── */
  const market = new Market({ tracker, segmentStat: (seg) => { const s = ctx.services.memory?.segmentStats?.().find((x) => x.segment === seg); return s && s.trades >= 3 ? s.winRate : undefined; } });
  S.market = market;
  market.bnbUsd = cfg().bnbUsdDefault;
  market.lagChain = tradeChain();
  let displayParams = resolveParams(cfg().strategy, cfg().strategies) || resolveParams("balanced");
  const dispFor = (t) => chainParams(displayParams, t.chain || "sol", bnbPerSol());

  function feed(ev) {
    market.handle(ev);
    for (const r of S.recorders.values()) r.writer.write(ev);
  }

  S.gfeed = createGmgnFeed({ http: gmgnHttp, market, emit: (ev) => feed(ev), cfg: () => config.get("gmgnfeed"), heldMints: () => (S.trader ? [...S.trader.byMint.keys()] : []), keepMigratedUsd: () => viewCfg.migratedMinUsd, log });
  function syncFeed() {
    const want = !!S.tape && !S.tape.offline && !!S.tape.sol && avail.gmgnKey && config.get("gmgnfeed").enabled;
    if (want && !S.gfeed.running()) S.gfeed.start();
    else if (!want && S.gfeed.running()) S.gfeed.stop();
    market.keepMigratedUsd = S.gfeed.running() ? viewCfg.migratedMinUsd : 0;
  }
  bus?.on?.("config.changed", (e) => { if (e?.ns === "gmgnfeed") syncFeed(); if (e?.ns === "feedview") { viewCfg = config.get("feedview"); syncFeed(); } });
  bus?.on?.("sys.keys", () => { refreshAvail().catch(() => {}); });

  /**
   * The board's view rules (owner, 2026-11-15): a coin under 10 minutes old shows
   * from $5k, hides below it and comes back above it; an older coin hides under
   * $5k and comes back only over $6k; a migrated coin shows from $20k. Coins we
   * hold always show. This filters what the board sees, never what is traded.
   */
  function visibleNow(t, at) {
    const v = viewCfg;
    if (!v.enabled || S.trader?.byMint.has(t.mint)) return true;
    const usd = t.mcapSol * market.usdOf(t);
    if (t.migrated || t.complete) return usd >= v.migratedMinUsd;
    if ((at - t.createdAt) / 60_000 < v.youngMin) return usd >= v.youngShowUsd;
    return t._vis ? usd >= v.oldHideUsd : usd >= v.oldShowUsd;
  }
  /** Update a coin's visibility; tell the board when it drops out. */
  function gate(t, at) {
    const vis = visibleNow(t, at);
    if (vis !== !!t._vis) {
      t._vis = vis;
      if (!vis && t._emitted) { t._emitted = false; bus.emit("trench.drop", { mint: t.mint, reason: "hidden" }); }
    }
    return vis;
  }

  market.hooks = {
    trade(t, ev) {
      const at = ev.at;
      if (at - (t._dispAt || 0) >= 500) {
        t._dispAt = at;
        const e = evaluate(t, at, dispFor(t));
        const prevScore = t.score;
        t.score = e.score; t.lane = e.lane; t.flags = e.flags; t.reasons = e.reasons;
        const shown = gate(t, at);
        if (viewCfg.enabled ? shown : e.score >= cfg().feedMinScore || S.trader?.byMint.has(t.mint)) maybeEmitToken(t, at, prevScore);
        if (t.chain !== "bsc" && !t.symbol && !t.seenFromCreate && (e.score >= cfg().feedMinScore || S.trader?.byMint.has(t.mint))) S.names?.enqueue(t.mint);
        if (e.score >= displayParams.watchScore) enrich(t, e);
        if (e.score >= cfg().narrateEyeScore && prevScore < cfg().narrateEyeScore && at - t.eyeAt > 300_000 && S.trader) {
          t.eyeAt = at;
          think("observe", `${sym(t)} caught my eye: ${e.reasons.slice(0, 3).join(", ")} (score ${Math.round(e.score)})`, [tokRef(t)], 0.45);
        }
      }
    },
    create(t, ev) {
      if (ev.k === "C" || ev.k === "P") S.meta?.enqueue(t.mint, t.uri);
      // A name that arrives after we bought replaces the mint prefix on the position.
      const pos = S.trader?.byMint.get(t.mint);
      if (pos && t.symbol && pos.symbol !== t.symbol) { pos.symbol = t.symbol; if (t.name) pos.name = t.name; }
    },
    drop(t, reason) { if (t._emitted) bus.emit("trench.drop", { mint: t.mint, reason }); },
    complete(t) { if (S.trader?.byMint.has(t.mint)) think("observe", `${sym(t)} completed its bonding curve`, [tokRef(t)], 0.6); },
    tick(at) { onTick(at); },
    amm(t, ev) {
      // migrated coins priced by the market data source feed: same gate, slower cadence
      if (ev.at - (t._dispAt || 0) < 2000) return;
      t._dispAt = ev.at;
      t.lane = "watch";
      if (gate(t, ev.at)) maybeEmitToken(t, ev.at, t.score);
    },
  };

  function maybeEmitToken(t, at, prevScore) {
    const last = t._emitAt || 0;
    if (at - last < cfg().tokenEventMs) return;
    const material = !t._emitted || Math.abs(t.score - (t._emitScore ?? -99)) >= 2 || t.lane !== t._emitLane || Math.abs(t.price / (t._emitPrice || t.price) - 1) >= 0.02 || at - last > 5000;
    if (!material) return;
    t._emitAt = at; t._emitted = true; t._emitScore = t.score; t._emitLane = t.lane; t._emitPrice = t.price;
    bus.emit("trench.token", tokenSnap(t, at, market.usdOf(t)));
  }

  /* narrative and enrichment: beside the scorer, never blocking it */
  function enrich(t, e) {
    const now = Date.now();
    const c = cfg();
    if (!t.llmTried && c.llmNarrative && avail.llm && ctx.services.llm?.json) {
      S.llmCalls = S.llmCalls.filter((x) => now - x < 60_000);
      if (S.llmCalls.length < c.llmPerMin) {
        t.llmTried = true; S.llmCalls.push(now);
        ctx.services.llm.json({ system: NARRATIVE_SYSTEM, user: JSON.stringify({ name: t.name, symbol: t.symbol, description: t.description || "", twitter: t.socials.twitter || "", website: t.socials.website || "" }), schema: NARRATIVE_SCHEMA, model: "fast", maxTokens: 200, timeoutMs: 8000 })
          .then((r) => {
            if (!r || !Array.isArray(r.segments)) return;
            const segs = r.segments.filter((s) => typeof s === "string").map((s) => s.toLowerCase().replace(/[^a-z0-9 -]/g, "").slice(0, 24)).filter(Boolean).slice(0, 3);
            if (segs.length) t.segments = segs;
            if (Number.isFinite(r.hype)) t.hype = Math.max(0, Math.min(100, r.hype));
            if (typeof r.story === "string") t.story = r.story.slice(0, 160);
            t.narrativeSource = "llm"; t._sigAt = -1;
          }).catch(() => {});
      }
    }
    if (!t.gmgnTried && t.chain !== "bsc" && c.gmgnEnrich && (feedOn() || avail.gmgn) && S.gmgnPending < 4) {
      t.gmgnTried = true; S.gmgnPending++;
      (feedOn() ? gmgnHttp.tokenRisk(t.mint) : gmgn.tokenRisk(t.mint)).then((g) => {
        if (!g) return;
        t.gmgn = { ...(t.gmgn || {}), ...Object.fromEntries(Object.entries(g).filter(([, v]) => v !== undefined)) };
        t.enriched.gmgn = true; t._holdAt = -1; t._sigAt = -1;
        if (g.twitter && !t.socials.twitter) t.socials = { ...t.socials, twitter: g.twitter };
        if (g.dexPaid !== undefined) t.dexPaid = g.dexPaid;
      }).catch(() => {}).finally(() => { S.gmgnPending--; });
    }
    const handle = twitterHandle(t.socials.twitter);
    if (!t.xTried && handle && avail.x && ctx.services.intel?.x?.account) {
      S.xCalls = S.xCalls.filter((x) => now - x < 60_000);
      if (S.xCalls.length < c.xPerMin) {
        t.xTried = true; S.xCalls.push(now);
        ctx.services.intel.x.account(handle).then((a) => {
          if (!a) return;
          t.x = { handle: a.handle, followers: a.followers, notableFollowers: (a.notableFollowers || []).slice(0, 10), score: a.score };
          t.enriched.x = true;
          if (Number.isFinite(a.score) && t.narrativeSource !== "llm") t.hype = Math.max(t.hype, Math.min(100, a.score));
        }).catch(() => {});
      }
    }
  }

  /**
   * the market data source's own "total fee" per coin replaces the tape's when the key is there.
   * NEVER EXERCISED (no key on this machine). Assumption: `total_fee` on trenches
   * items is USD, as the CLI's --total-fee filters on `market signal` are.
   */
  function pollGmgnTrenches() {
    gmgn.trenches().then((data) => {
      const lists = [data?.new_creation, data?.pump, data?.completed, data?.near_completion].filter(Array.isArray);
      for (const item of lists.flat()) {
        const t = item?.address && market.tokens.get(item.address);
        const fee = Number(item?.total_fee);
        if (!t || !Number.isFinite(fee) || fee < 0) continue;
        t.gmgn = { ...(t.gmgn || {}), totalFeeSol: fee / market.solUsd };
        t.enriched.gmgn = true;
      }
    }).catch(() => {});
  }

  /* ───────────── main trader ───────────── */
  const executor = createLiveExecutor({ gmgn, getMode: mode, getConfig: cfg, RpcError, log });

  // Recall touches SQLite, so it is cached per coin: a coin that keeps qualifying
  // (e.g. while the book is full) must not query on every one of its trades.
  const recallCache = new Map();
  function recallFor(token, lane) {
    const hit = recallCache.get(token.mint);
    if (hit && Date.now() - hit.at < 30_000) return hit.r;
    const r = recallFresh(token, lane);
    recallCache.set(token.mint, { at: Date.now(), r });
    if (recallCache.size > 2000) recallCache.delete(recallCache.keys().next().value);
    return r;
  }
  function recallFresh(token, lane) {
    const mem = ctx.services.memory;
    if (!mem) return null;
    let adj = 0;
    const reasons = [];
    const stats = mem.segmentStats();
    for (const seg of token.segments) {
      if (seg === "other") continue; // the catch-all bucket says nothing about this coin
      const s = stats.find((x) => x.segment === seg);
      if (s && s.trades >= 3) {
        const a = (s.winRate - 0.5) * 16;
        adj += a;
        reasons.push(`memory: ${seg} ${s.wins}/${s.trades} won`);
        break;
      }
    }
    const ms = mem.recall({ segments: token.segments.filter((s) => s !== "other"), mint: token.mint, limit: 3, by: "trench", kinds: ["trade", "lesson"] });
    const same = ms.filter((m) => m.mint === token.mint && m.kind === "trade");
    if (same.some((m) => (m.pnlPct ?? 0) < 0)) { adj -= 6; reasons.push("lost on this coin before"); }
    if (ms.length) think("recall", `Recalled ${ms.length} memor${ms.length === 1 ? "y" : "ies"} for ${sym(token)}: ${ms[0].title}`, [tokRef(token), ...ms.map((m) => ({ type: "memory", id: m.id, label: m.title.slice(0, 40) }))], 0.4);
    return { adj, reasons, ids: ms.map((m) => m.id) };
  }

  function persistPosition(p) {
    const pub = publicPosition(p);
    writes.push("INSERT INTO trench_positions (id, mode, status, mint, opened_at, closed_at, json, chain) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, closed_at = excluded.closed_at, json = excluded.json",
      p.id, p.mode, p.status, p.mint, p.openedAt, p.closedAt ?? null, JSON.stringify({ ...pub, _x: { cost: p.x.cost, entrySig: p.x.entrySig, reasons: p.x.reasons, lastScore: p.x.lastScore, entryVolPerMin: p.x.entryVolPerMin, manual: p.x.manual ? true : undefined, planned: p.x.planned, added: p.x.added, ms: p.x.ms, postMig: p.x.postMig } }), p.chain || "sol");
  }

  function saveState(tr) {
    const st = { pf: tr.pf, stats: { ...tr.stats, winPcts: tr.stats.winPcts.slice(-500), lossPcts: tr.stats.lossPcts.slice(-500) } };
    writes.push("INSERT INTO trench_state (key, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at", pfKey(tr.mode, tr.chain || "sol"), JSON.stringify(st), Date.now());
  }

  function fileTradeMemory(p, tr) {
    const mem = ctx.services.memory;
    if (!mem) return;
    try {
      const hold = Math.round(((p.closedAt || Date.now()) - p.openedAt) / 1000);
      const won = p.pnlSol > 0;
      const lesson = lessonFor(p, tr.p);
      const U = unitOf(p.chain || "sol");
      const fills = p.fills.map((f) => `| ${new Date(f.at).toISOString().slice(11, 19)} | ${f.side} | ${f.reason} | ${f.sol.toFixed(4)} | ${f.tokens.toFixed(0)} | ${f.priceSol.toExponential(3)} | ${f.feeSol.toFixed(5)} | ${f.slipPct}% | ${f.latencyMs} ms |`).join("\n");
      const sig = Object.entries(p.x.entrySig || {}).map(([k, v]) => `${k}=${v}`).join(", ");
      const body = [
        `# ${won ? "Won" : "Lost"} ${fmtPct(p.pnlPct)} on $${p.symbol}`,
        "",
        `**${p.chain === "bsc" ? "Token" : "Mint"}** \`${p.mint}\` · **chain** ${CHAINS[p.chain || "sol"].name} · **lane** ${p.lane} · **mode** ${p.mode} · **strategy** ${tr.strategyId} · **held** ${hold}s · **exit** ${p.exitReason}`,
        `**Size** ${p.sizeSol.toFixed(4)} ${U} · **PnL** ${p.pnlSol.toFixed(4)} ${U} (${fmtPct(p.pnlPct)}) · **peak** ${fmtPct(p.peakPct)} · **entry score** ${p.entryScore}`,
        `**Segments** ${p.segments.join(", ") || "other"}`,
        "",
        "## Why it entered",
        ...(p.x.reasons || []).map((r) => `- ${r}`),
        "",
        `Signals at entry: ${sig || "n/a"}`,
        "",
        "## Fills",
        `| time (UTC) | side | reason | ${U} | tokens | price | fees | slip | latency |`,
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        fills,
        "",
        "## How it ended",
        `${p.exitReason} at ${fmtPct(p.pnlPct)} after ${hold}s (peak ${fmtPct(p.peakPct)}).`,
        "",
        `**Lesson:** ${lesson}`,
        "",
        p.mode === "paper" ? "_Paper trade: fills are modelled, see the fill model's limits._" : "",
      ].join("\n");
      const m = mem.add({
        kind: "trade", title: `${won ? "Won" : "Lost"} ${fmtPct(p.pnlPct)} on $${p.symbol} (${p.exitReason})`, summary: `${p.lane} entry at score ${p.entryScore}, exited ${p.exitReason} at ${fmtPct(p.pnlPct)} after ${hold}s. ${lesson}`,
        body, segments: p.segments, tags: [p.lane, p.exitReason, p.mode, tr.strategyId, p.chain || "sol"], mint: p.mint, symbol: p.symbol, positionId: p.id, pnlSol: p.pnlSol, pnlPct: p.pnlPct, holdSec: hold,
        features: Object.fromEntries(Object.entries(p.x.entrySig || {}).filter(([k, v]) => typeof v === "number" && ["feeGrowth", "buyersM5", "volM1", "chgM1", "bondingPct", "hype", "buyRatioM1"].includes(k))),
        meta: { lane: p.lane, exitReason: p.exitReason, entryScore: p.entryScore, strategy: tr.strategyId, recalled: p.x.recallIds },
      });
      p.memoryId = m.id;
    } catch (e) { log.warn?.("trench: memory filing failed " + e.message); }
  }

  /**
   * Params for a strategy id. "auto" runs on the owner's strategy from before
   * Auto (config adapt.seedFrom) with the adapter's champion settings over it,
   * and always keeps that strategy's sizing (the owner's keys).
   */
  function paramsFor(strategyId) {
    if (strategyId !== "auto") return resolveParams(strategyId, cfg().strategies);
    const seed = config.get("adapt").seedFrom;
    const base = (seed && resolveParams(seed, cfg().strategies)) || resolveParams("auto", cfg().strategies);
    const owner = Object.fromEntries(OWNER_KEYS.map((k) => [k, base[k]]).filter(([, v]) => v !== undefined));
    return resolveParams(seed && resolveParams(seed, cfg().strategies) ? seed : "auto", cfg().strategies, owner);
  }

  function makeTrader(strategyId) {
    const params = paramsFor(strategyId);
    if (!params) throw new RpcError("E_BAD_REQUEST", "unknown strategy: " + strategyId);
    const m = mode();
    const tr = new Trader({
      id: "main", strategyId, params, mode: m, seed: cfg().seed, chain: tradeChain(), bnbPerSol: bnbPerSol(), solUsd: () => (tradeChain() === "bsc" ? market.bnbUsd : market.solUsd), newId: () => randomUUID(), keepClosed: 200,
      hooks: {
        decision(d) {
          bus.emit("trench.decision", d);
          writes.push("INSERT OR REPLACE INTO trench_decisions (id, at, mint, action, json) VALUES (?, ?, ?, ?, ?)", d.id, d.at, d.mint, d.action, JSON.stringify(d));
        },
        open(p) { persistPosition(p); bus.emit("trade.open", publicPosition(p)); ctx.mind?.setState?.("trading", `${tr.open.size} open`); },
        update(p, t, force) {
          const now = Date.now();
          if (!force && (now - p.x.lastEmitAt < cfg().tradeEventMs || Math.abs(p.pnlPct - p.x.lastEmitPct) < 0.5)) return;
          p.x.lastEmitAt = now; p.x.lastEmitPct = p.pnlPct;
          bus.emit("trade.update", publicPosition(p));
          if (force) persistPosition(p);
        },
        close(p) {
          fileTradeMemory(p, tr);
          persistPosition(p);
          bus.emit("trade.close", publicPosition(p));
          if (p.memoryId) ctx.act("brain", "open", `Filed: ${p.exitReason} ${fmtPct(p.pnlPct)} on $${p.symbol}`, { target: "memory:" + p.memoryId });
          writes.push("INSERT INTO trench_equity (at, mode, equity_sol, chain) VALUES (?, ?, ?, ?)", p.closedAt, tr.mode, tr.equitySol(), tr.chain || "sol");
          saveState(tr);
          bus.emit("portfolio.update", tr.portfolio(Date.now()));
          if (!tr.open.size) ctx.mind?.setState?.("watching", "no open positions");
        },
        think(kind, text, t, pos, intensity, token) { const refs = []; if (token) refs.push(tokRef(token)); if (pos) refs.push(posRef(pos)); if (!token && pos) refs.push({ type: "token", id: pos.mint, label: "$" + pos.symbol }); think(kind, text, refs, intensity); },
        act(verb, label, t, token, status, id, pos) { ctx.act("trenches", verb, label, { target: pos ? "position:" + pos.id : token ? "token:" + token.mint : undefined, status, id: id ? String(id) : undefined }); },
        recall: (token, lane) => recallFor(token, lane),
        bought: (mint, at) => tracker.noteBought(mint, at),
        portfolio(t, why) { saveState(t); bus.emit("portfolio.update", t.portfolio(Date.now())); },
      },
    });
    if (m === "live" && tr.chain === "sol") tr.executor = executor;
    // restore the portfolio and open positions for this mode and chain
    const st = db.get("SELECT json FROM trench_state WHERE key = ?", pfKey(m, tr.chain));
    if (st) { try { const s = JSON.parse(st.json); Object.assign(tr.pf, s.pf); Object.assign(tr.stats, s.stats || {}); } catch { /* fresh */ } }
    for (const row of db.all("SELECT json FROM trench_positions WHERE status = 'open' AND mode = ? AND chain = ?", m, tr.chain)) {
      try {
        const j = JSON.parse(row.json);
        const { _x, ...pub } = j;
        const pos = { ...pub, x: { cost: _x?.cost ?? pub.sizeSol, entrySig: _x?.entrySig || {}, reasons: _x?.reasons || [], lastScore: _x?.lastScore ?? pub.entryScore, entryVolPerMin: _x?.entryVolPerMin || 0, ...(_x?.manual ? { manual: true } : {}), planned: _x?.planned ?? pub.sizeSol, added: _x?.added ?? true, ms: _x?.ms || 0, postMig: _x?.postMig || 0, stallSince: 0, sellFails: 0, pendingSell: null, lastEmitAt: 0, lastEmitPct: 0, scoreAt: 0, ghost: !market.tokens.has(pub.mint), ghostSince: Date.now() } };
        if (pos.state === "exiting") pos.state = "running";
        tr.open.set(pos.id, pos); tr.byMint.set(pos.mint, pos);
      } catch { /* skip */ }
    }
    return tr;
  }

  function lessonFor(p, prm) {
    const s = p.x.entrySig || {};
    switch (p.exitReason) {
      case "stop": return `Hit the −${prm.stopPct}% stop; at entry fee growth was ${s.feeGrowth ?? "?"} with ${s.buyersM5 ?? "?"} new buyers in 5m. The read did not hold.`;
      case "fee_stall": return "Fees stopped growing while holding; left before the walk-up turned.";
      case "floor": return `Clipped on a volume spike, the runner fell back to the +${prm.floorPct}% floor (peak ${fmtPct(p.peakPct)}).`;
      case "runner_end": return `Runner rode the full ${prm.runnerMin} minutes after the clip; ended ${fmtPct(p.pnlPct)}.`;
      case "dev_dump": return "Dev sold a large part of their bag while we held; exited on it.";
      case "dead": return "The coin went quiet; dead coins are not worth holding.";
      case "rotate": return "Rotated out of a flat position into a stronger launch.";
      case "migrated": return "Held to migration and sold at the pool's opening price.";
      case "take_profit": return `Took the variant's fixed profit at ${fmtPct(p.pnlPct)}.`;
      case "timeout": return "Held to the time limit without a spike; flat coins tie up the 10% clip.";
      case "goal": return "Closed for the $100k goal reset.";
      default: return p.pnlSol > 0 ? "Closed green." : "Closed red.";
    }
  }

  /* ───────────── tape lifecycle ───────────── */
  function needTape() { return !!S.trader || S.recorders.size > 0 || [...S.simJobs.values()].some((j) => j.kind === "live"); }

  function startTape() {
    if (S.tape) return;
    const c = cfg();
    if (c.tapeSource === "none") {
      S.tape = { stats: () => ({ rpc: false, pumpportal: false, eventsPerSec: 0, lagMs: 0 }), stop() {}, offline: true };
      const iv = setInterval(() => market.advance(Date.now()), 250);
      iv.unref?.();
      S.timers.push(iv);
      refreshAvail();
      return;
    }
    S.meta = createMetaFetcher({ onMeta: (mint, m) => feed({ k: "U", at: Date.now(), mint, ...m }) });
    market.lagChain = tradeChain();
    const parts = {};
    if (watching("sol")) {
      // Coins first seen mid-life have no create event: read their name from the chain.
      S.names = createNameFetcher({ getRpcUrl: () => keys.getKey("rpc_url"), log, onName: (mint, m) => feed({ k: "P", at: Date.now(), mint, ...m, src: "chain" }) });
      parts.sol = createLiveTape({
        getRpcUrl: () => keys.getKey("rpc_url"),
        log, pumpportal: c.pumpportal, commitment: c.rpcCommitment,
        onEvent: (ev) => { if (ev.k !== "Q") feed(ev); },
        onState: () => emitStatus(true),
      });
      solPrice.start();
    }
    if (watching("bsc")) {
      const holder = bscRpcHolder;
      parts.bsc = createBscTape({
        rpc: { ethCall: (...a) => holder.rpc.ethCall(...a), getLogs: (f) => holder.rpc.getLogs(f), blockNumber: () => holder.rpc.blockNumber(), health: () => holder.rpc.health() },
        getWsUrl: async () => { try { const k = await keys.getKey("bsc_rpc_url"); if (k && /^wss:\/\//.test(k)) return k; } catch { /* none */ } return BSC_WS_URL; },
        log, onEvent: (ev) => feed(ev), onState: () => emitStatus(true),
      });
      bscPool().then((eps) => { holder.rpc = createEvmRpc({ endpoints: eps }); }).catch(() => {});
      bnbPrice.start();
    }
    // one handle for both chains' tapes
    S.tape = {
      sol: parts.sol || null, bsc: parts.bsc || null,
      start() { parts.sol?.start(); parts.bsc?.start(); },
      stop() { parts.sol?.stop(); parts.bsc?.stop(); },
      stats() {
        const a = parts.sol?.stats(), b = parts.bsc?.stats();
        const main = tradeChain() === "bsc" ? b || a : a || b;
        return { ...(main || {}), rpc: !!(a?.rpc || b?.rpc), pumpportal: !!a?.pumpportal, eventsPerSec: Math.round(((a?.eventsPerSec || 0) + (b?.eventsPerSec || 0)) * 10) / 10, lagMs: main?.lagMs || 0, sol: a, bsc: b };
      },
    };
    S.tape.start();
    const iv = setInterval(() => market.advance(Date.now()), 250);
    iv.unref?.();
    S.timers.push(iv);
    const kol = setInterval(intakeKol, 10 * 60_000); kol.unref?.(); S.timers.push(kol);
    const av = setInterval(refreshAvail, 30_000); av.unref?.(); S.timers.push(av);
    refreshAvail();
    intakeKol();
    log("trench: tape started");
  }

  function stopTapeIfIdle() {
    if (!S.tape || needTape()) return;
    S.tape.stop(); S.tape = null; S.meta = null; S.names?.stop(); S.names = null;
    S.gfeed.stop(); market.keepMigratedUsd = 0;
    solPrice.stop(); bnbPrice.stop();
    for (const t of S.timers) clearInterval(t);
    S.timers = [];
    emitStatus(true);
    log("trench: tape stopped");
  }

  function intakeKol() {
    const rows = (() => { try { return ctx.services.intel?.kol?.wallets?.() || []; } catch { return []; } })();
    const n = cfg().autoTrackKol;
    if (!Array.isArray(rows) || !n) return;
    for (const r of [...rows].sort((a, b) => (b.profitSol || 0) - (a.profitSol || 0)).slice(0, n)) {
      if (!r?.address || tracker.tracked.has(r.address)) continue;
      const wl = (r.wins || 0) + (r.losses || 0);
      try { tracker.track(r.address, { label: r.name, source: "kolscan", tags: ["kolscan", r.timeframe].filter(Boolean), confidence: Math.round(30 + (wl ? (30 * r.wins) / wl : 0)), at: Date.now(), note: r.twitter ? "@" + r.twitter : undefined }); } catch { /* bad address */ }
    }
  }

  /* ───────────── ticks: status, portfolio, persistence ───────────── */
  function decisionsPerMin() {
    const tr = S.trader;
    if (!tr) return 0;
    const since = Date.now() - 60_000;
    let n = 0;
    for (let i = tr.decisions.length - 1; i >= 0 && tr.decisions[i].at >= since; i--) n++;
    return n;
  }

  function status() {
    const st = S.tape?.stats();
    return {
      running: !!S.trader && !S.trader.halted,
      mode: mode(),
      strategy: S.trader?.strategyId || cfg().strategy,
      gmgnFeed: S.gfeed.running(),
      sources: { tape: S.tape && !S.tape.offline ? "live" : [...S.simJobs.values()].some((j) => j.kind === "replay") ? "replay" : "off", rpc: !!st?.rpc, pumpportal: !!st?.pumpportal, gmgn: avail.gmgn, x: avail.x },
      tracked: market.tokens.size,
      eventsPerSec: st?.eventsPerSec ?? 0,
      lagMs: st ? Math.max(0, st.lagMs) : 0,
      decisionsPerMin: decisionsPerMin(),
      ...(S.since ? { since: S.since } : {}),
      // beyond the contract: the chain layer
      chain: tradeChain(),
      unit: unitOf(tradeChain()),
      watchOther: !!chainCfg().watchOther,
      liveAllowed: !!CHAINS[tradeChain()].live,
      chains: {
        bsc: st?.bsc ? { on: true, rpc: !!st.bsc.rpc, source: st.bsc.source, eventsPerSec: st.bsc.eventsPerSec, lagMs: Math.max(0, st.bsc.lagMs || 0), lastBlock: st.bsc.lastBlock } : { on: false },
        sol: st?.sol ? { on: true, rpc: !!st.sol.rpc, eventsPerSec: st.sol.eventsPerSec, lagMs: Math.max(0, st.sol.lagMs || 0) } : { on: false },
      },
    };
  }
  function emitStatus(force = false) {
    const now = Date.now();
    if (!force && now - S.lastStatusAt < 5000) return;
    S.lastStatusAt = now;
    bus.emit("trench.status", status());
  }

  function onTick(at) {
    const now = Date.now();
    emitStatus();
    S.adapter?.tick(now);
    const tr = S.trader;
    if (!tr) return;
    if (now - S.lastPfAt >= 2000 && tr.open.size) { S.lastPfAt = now; bus.emit("portfolio.update", tr.portfolio(now)); }
    if (now - S.lastEquityAt >= 60_000) { S.lastEquityAt = now; writes.push("INSERT INTO trench_equity (at, mode, equity_sol, chain) VALUES (?, ?, ?, ?)", now, tr.mode, tr.equitySol(), tr.chain || "sol"); }
    if (now - S.lastStateSaveAt >= 10_000) { S.lastStateSaveAt = now; saveState(tr); }
    if (now - (S.lastPruneAt || 0) >= 3_600_000) {
      S.lastPruneAt = now;
      writes.push("DELETE FROM trench_decisions WHERE at < ?", now - 7 * 86_400_000);
      writes.push("DELETE FROM trench_wallet_signals WHERE at < ?", now - 30 * 86_400_000);
    }
    if (!feedOn() && watching("sol") && avail.gmgn && cfg().gmgnEnrich && now - (S.lastTrenchesAt || 0) >= 60_000) { S.lastTrenchesAt = now; pollGmgnTrenches(); }
    if (tr.halted && !tr.open.size && !tr.pending.length) { market.removeTrader(tr); S.trader = null; stopTapeIfIdle(); }
    for (const p of tr.open.values()) if (p.x.ghost && market.tokens.has(p.mint)) p.x.ghost = false;
  }

  /* ───────────── Auto: the adapter (adapt.js) ───────────── */
  config.define("adapt", { ...ADAPT_DEFAULTS, seedFrom: "", migratedAt: 0 });
  config.describe("adapt", {
    title: "Auto strategy", group: "Trading", order: 20,
    fields: [
      { key: "enabled", label: "Let the agent adjust its own settings", type: "bool", help: "Only while the Auto strategy runs. Paper shadows of other settings trade the same coins; the agent switches to one that clearly did better. Sizing is never changed." },
      { key: "evalEveryMin", label: "Check every", type: "number", min: 5, max: 240, step: 5, unit: "min" },
      { key: "minTrades", label: "Trades before a setting counts", type: "number", min: 5, max: 200, step: 1 },
      { key: "windowTrades", label: "Recent trades compared", type: "number", min: 10, max: 400, step: 5, advanced: true },
      { key: "marginPct", label: "Must beat the current settings by", type: "number", min: 0, max: 20, step: 0.5, unit: "% per SOL", advanced: true },
      { key: "sitOutBelowPct", label: "Sit out when everything loses more than", type: "number", min: -50, max: 0, step: 0.5, unit: "% per SOL", advanced: true },
      { key: "shadows", label: "Random variations tested", type: "number", min: 0, max: 12, step: 1, advanced: true },
      { key: "presets", label: "Strategies tested beside it", type: "text", advanced: true },
      { key: "adaptLive", label: "Also adjust in live mode", type: "bool", help: "Off: with real money the settings stay as they are; the shadows still run and report." },
    ],
  });
  // One time (2026-11-15 update): Auto becomes the strategy, starting from the owner's own one.
  {
    const a = config.get("adapt");
    const c = cfg();
    if (!a.migratedAt) {
      config.set("adapt", { migratedAt: Date.now(), seedFrom: c.strategy && c.strategy !== "auto" ? c.strategy : "" });
      if (c.strategy !== "auto") config.set("trench", { strategy: "auto" });
      log("trench: strategy is now Auto, starting from " + (c.strategy || "auto"));
    }
  }
  function stopAdapter() { if (S.adapter) { S.adapter.stop(); S.adapter = null; } }
  function syncAdapter() {
    const tr = S.trader;
    const want = tr && !tr.halted && tr.strategyId === "auto" && config.get("adapt").enabled;
    if (!want) { stopAdapter(); return; }
    if (S.adapter && S.adapter.main === tr) return;
    stopAdapter();
    let saved = null;
    try { const row = db.get("SELECT json FROM trench_state WHERE key = ?", "adapt"); saved = row ? JSON.parse(row.json) : null; } catch { saved = null; }
    const seed = config.get("adapt").seedFrom;
    S.adapter = new Adapter({
      market, main: tr, cfg: () => config.get("adapt"), userStrategies: () => cfg().strategies, seed: cfg().seed, state: saved,
      baseId: seed && resolveParams(seed, cfg().strategies) ? seed : "auto",
      hooks: {
        think: (kind, text, intensity) => think(kind, text, [], intensity, "adapt"),
        save: (st) => writes.push("INSERT INTO trench_state (key, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at", "adapt", JSON.stringify(st), Date.now()),
        switched: (r) => {
          displayParams = tr.p;
          bus.emit("trench.adapt", { kind: "switch", ...r });
          try { ctx.services.memory?.add?.({ kind: "lesson", title: `Auto switched to ${r.to}`, summary: r.why, body: r.why, segments: ["trading"], tags: ["adapt"], importance: 0.7, by: "trench" }); } catch { /* memory optional */ }
        },
        sitOut: (on, why) => bus.emit("trench.adapt", { kind: on ? "sit_out" : "resume", why, at: Date.now() }),
      },
    });
    S.adapter.start(Date.now());
    displayParams = tr.p;
  }
  bus?.on?.("config.changed", (e) => { if (e?.ns === "adapt") syncAdapter(); });

  /* ───────────── start / stop ───────────── */
  async function start({ strategy } = {}) {
    const id = strategy || cfg().strategy;
    if (!resolveParams(id, cfg().strategies)) bad("unknown strategy: " + id);
    if (S.trader && !S.trader.halted) {
      if (S.trader.strategyId !== id) { S.trader.p = paramsFor(id); S.trader.strategyId = id; S.trader.sitOut = false; think("decide", `Switched strategy to ${STRATEGIES[id]?.name || id}`, [], 0.6); }
    } else {
      if (S.trader) market.removeTrader(S.trader);
      S.trader = makeTrader(id);
      market.addTrader(S.trader);
      S.since = Date.now();
      think("think", `Watching the ${CHAINS[tradeChain()].name} trenches with ${STRATEGIES[id]?.name || id} (${mode()} mode, ${S.trader.equitySol().toFixed(3)} ${S.trader.unit} equity)`, [], 0.6);
      ctx.act("trenches", "open", "Trenches", { status: "done" });
    }
    config.set("trench", { running: true, strategy: id });
    syncAdapter();
    displayParams = S.trader.p;
    startTape();
    await refreshAvail();
    intakeKol();
    ctx.mind?.setState?.(S.trader.open.size ? "trading" : "watching", `${id}`);
    emitStatus(true);
    return status();
  }

  async function stop() {
    stopAdapter();
    if (S.trader) {
      S.trader.halted = true;
      saveState(S.trader);
      if (S.trader.open.size) think("warn", `Stopped looking for entries; still managing ${S.trader.open.size} open position(s) to their exits`, [], 0.6);
      else { market.removeTrader(S.trader); S.trader = null; }
    }
    S.since = undefined;
    config.set("trench", { running: false });
    stopTapeIfIdle();
    ctx.mind?.setState?.("idle", "");
    emitStatus(true);
    return status();
  }

  /* ───────────── chain switch ───────────── */
  function chainInfo() {
    const c = chainCfg();
    return {
      trade: tradeChain(), watchOther: !!c.watchOther, bnbPerSol: bnbPerSol(), migratedAt: c.migratedAt || 0,
      chains: Object.values(CHAINS).map((x) => ({ id: x.id, name: x.name, short: x.short, native: x.native, live: x.live, explorer: x.explorer, venues: x.venues })),
      bsc: { pool: bscRpcHolder.rpc.health() },
    };
  }
  /** Rebuild the trader and the tapes for the chain setting now in force. */
  async function applyChain(prev) {
    const was = !!S.trader && !S.trader.halted;
    const strategy = S.trader?.strategyId || cfg().strategy;
    if (S.trader) { saveState(S.trader); writes.flush(); market.removeTrader(S.trader); S.trader = null; stopAdapter(); }
    if (S.tape && !S.tape.offline) { S.tape.stop(); S.tape = null; S.names?.stop(); S.names = null; S.gfeed.stop(); solPrice.stop(); bnbPrice.stop(); for (const t of S.timers) clearInterval(t); S.timers = []; }
    // coins of a chain no longer watched leave the board
    for (const t of [...market.tokens.values()]) if (!watching(t.chain || "sol")) { market.tokens.delete(t.mint); if (t._emitted) bus.emit("trench.drop", { mint: t.mint, reason: "chain" }); }
    market.lagChain = tradeChain(); market.feedLagMs = 0;
    displayParams = resolveParams(strategy, cfg().strategies) || displayParams;
    if (was) await start({ strategy });
    else { if (needTape()) startTape(); emitStatus(true); }
    if (prev !== tradeChain()) think("decide", `Now trading on ${CHAINS[tradeChain()].name} (${unitOf(tradeChain())}).${CHAINS[tradeChain()].live ? "" : " Paper only on this chain for now."}`, [], 0.8, "system");
    bus.emit("chain.changed", chainInfo());
    return chainInfo();
  }
  rpc.handle("chain.get", () => chainInfo());
  rpc.handle("chain.set", async ({ trade, watchOther, bnbPerSol: ratio } = {}, meta = {}) => {
    if (!isMac(meta)) throw new RpcError("E_FORBIDDEN", "the chain can only be changed on the Mac (the Aether app or the terminal)");
    const patch = {};
    if (trade !== undefined) { if (!isChain(trade)) bad("trade must be bsc or sol"); patch.trade = trade; }
    if (watchOther !== undefined) patch.watchOther = !!watchOther;
    if (ratio !== undefined) { const r = Number(ratio); if (!(r >= 0.02 && r <= 2)) bad("bnbPerSol must be between 0.02 and 2"); patch.bnbPerSol = r; }
    const prev = tradeChain();
    if (patch.trade && patch.trade !== prev) {
      if (mode() === "live") throw new RpcError("E_BUSY", "live trading is armed. Disarm it (back to paper) before switching chains.");
      if (S.trader?.open.size || S.trader?.pending.length) throw new RpcError("E_BUSY", `${S.trader.open.size || S.trader.pending.length} position(s) are still open on ${CHAINS[prev].name}. Close them first; each chain keeps its own paper account.`);
    }
    config.set("chain", patch);
    return applyChain(prev);
  });
  // a change made straight through sys.config.set (Settings app) goes through the same rebuild
  let lastChainSeen = tradeChain(), lastWatch = !!chainCfg().watchOther;
  bus?.on?.("config.changed", (e) => {
    if (e?.ns !== "chain") return;
    const c = tradeChain(), w = !!chainCfg().watchOther;
    if (c === lastChainSeen && w === lastWatch) return;
    const prev = lastChainSeen;
    lastChainSeen = c; lastWatch = w;
    if (c !== prev && (S.trader?.open.size || mode() === "live")) {
      // not safe to move: put the setting back
      lastChainSeen = prev;
      config.set("chain", { trade: prev });
      think("warn", `Stayed on ${CHAINS[prev].name}: ${mode() === "live" ? "live trading is armed" : "positions are still open"}.`, [], 0.8, "system");
      return;
    }
    applyChain(prev).catch((err) => log.warn?.("trench: chain switch failed " + err.message));
  });

  /* ───────────── sims ───────────── */
  function simPublic(run) { const { _group, ...r } = run; return { ...r, params: { ...r.params }, result: r.result ? { ...r.result } : undefined }; }
  function saveSim(run) { writes.push("INSERT OR REPLACE INTO trench_sims (id, started_at, json) VALUES (?, ?, ?)", run.id, run.startedAt, JSON.stringify(simPublic(run))); }

  async function simRun(p = {}) {
    const ids = Array.isArray(p.strategies) && p.strategies.length ? p.strategies.map(String) : Object.keys(STRATEGIES);
    for (const id of ids) if (!resolveParams(id, cfg().strategies)) bad("unknown strategy: " + id);
    const source = p.source === "live" ? "live" : "replay";
    const params = p.params && typeof p.params === "object" ? p.params : {};
    const startSol = Number.isFinite(Number(p.startSol)) && Number(p.startSol) > 0 ? Number(p.startSol) : undefined;
    const group = randomUUID();
    const now = Date.now();
    let tapeName, events;
    if (source === "replay") {
      tapeName = p.tape ? safeTapeName(p.tape) : listTapes(paths.tapes)[0]?.name;
      if (!tapeName) throw new RpcError("E_NOT_FOUND", "no tapes recorded yet");
      events = await loadTape(tapePath(paths.tapes, tapeName)).catch(() => null);
      if (!events?.length) throw new RpcError("E_NOT_FOUND", "tape is empty or unreadable: " + tapeName);
    }
    const minutes = source === "live" ? Math.max(0.1, Math.min(240, Number(p.minutes) || 5)) : (events[events.length - 1].at - events[0].at) / 60000;
    const runs = ids.map((id) => {
      const rp = resolveParams(id, cfg().strategies, params);
      const { laneSet, lockRungs, milestoneRungs, ...flat } = rp;
      return { id: randomUUID(), name: `${STRATEGIES[id]?.name || id} · ${source === "live" ? "live" : tapeName}`, strategy: id, params: flat, source, ...(tapeName ? { tape: tapeName } : {}), startedAt: now, minutes: Math.round(minutes * 10) / 10, status: "running", progress: 0, _group: group };
    });
    for (const r of runs) { S.sims.set(r.id, r); saveSim(r); }
    while (S.sims.size > 200) S.sims.delete(S.sims.keys().next().value);
    const finish = (results, status) => {
      const end = Date.now();
      for (const r of runs) {
        if (r.status !== "running") continue;
        r.status = status; r.progress = 1; r.endedAt = end;
        if (results?.[r.strategy]) r.result = results[r.strategy];
        saveSim(r);
        bus.emit("sim.done", simPublic(r));
      }
      S.simJobs.delete(group);
      fileSimMemory(runs, source, tapeName);
      stopTapeIfIdle();
    };

    if (source === "replay") {
      const ac = new AbortController();
      S.simJobs.set(group, { kind: "replay", abort: () => ac.abort() });
      let lastEmit = 0;
      runReplay(events, {
        strategies: ids, seed: Number(params.seed ?? cfg().seed) || 1, startSol, params, userStrategies: cfg().strategies, yieldEvery: true, signal: ac.signal, solUsd: market.solUsd, bnbPerSol: bnbPerSol(),
        onProgress: (f) => {
          const t = Date.now();
          for (const r of runs) r.progress = Math.round(f * 1000) / 1000;
          if (t - lastEmit > 500) { lastEmit = t; for (const r of runs) bus.emit("sim.progress", simPublic(r)); }
        },
      }).then((out) => finish(out.results, ac.signal.aborted ? "stopped" : "done"))
        .catch((e) => { log.error?.("sim replay failed", e); finish(null, "failed"); });
    } else {
      startTape();
      const traders = ids.map((id) => {
        let n = 0;
        const tr = new Trader({ id: "sim-" + id, strategyId: id, params: resolveParams(id, cfg().strategies, params), seed: cfg().seed, startSol, chain: tradeChain(), bnbPerSol: bnbPerSol(), solUsd: () => (tradeChain() === "bsc" ? market.bnbUsd : market.solUsd), newId: (k) => `${group.slice(0, 8)}-${id}-${k}${++n}`, hooks: {} });
        market.addTrader(tr);
        return tr;
      });
      const t0 = Date.now();
      const end = () => {
        clearInterval(job.timer);
        for (const tr of traders) { tr.closeAll(Date.now(), market, "sim_end"); market.removeTrader(tr); }
        finish(Object.fromEntries(traders.map((tr) => [tr.strategyId, tr.result(Date.now())])), job.stopped ? "stopped" : "done");
      };
      const job = { kind: "live", traders, stopped: false, end, timer: setInterval(() => {
        const f = Math.min(1, (Date.now() - t0) / (minutes * 60_000));
        for (const r of runs) { r.progress = Math.round(f * 1000) / 1000; const tr = traders.find((x) => x.strategyId === r.strategy); r.result = tr.result(Date.now()); bus.emit("sim.progress", simPublic(r)); }
        if (f >= 1) end();
      }, 5000) };
      job.timer.unref?.();
      S.simJobs.set(group, job);
      think("think", `Running ${ids.length} strategies side by side on the live tape for ${minutes} min`, [], 0.5);
    }
    return runs.map(simPublic);
  }

  function fileSimMemory(runs, source, tapeName) {
    const mem = ctx.services.memory;
    const done = runs.filter((r) => r.result);
    if (!mem || !done.length) return;
    const lines = done.sort((a, b) => b.result.pnlPct - a.result.pnlPct).map((r) => `| ${r.strategy} | ${r.result.trades} | ${r.result.wins}/${r.result.losses} | ${r.result.pnlSol.toFixed(4)} | ${r.result.pnlPct.toFixed(1)}% | ${r.result.maxDrawdownPct.toFixed(1)}% |`);
    try {
      mem.add({
        kind: "sim", title: `Sim ${source === "live" ? "live" : tapeName}: best ${done[0].strategy} ${done[0].result.pnlPct.toFixed(1)}%`,
        summary: `${done.length} strategies over ${source === "live" ? "the live tape" : "tape " + tapeName}; best ${done[0].strategy} (${done[0].result.trades} trades).`,
        body: ["| strategy | trades | W/L | pnl SOL | pnl % | max DD |", "| --- | --- | --- | --- | --- | --- |", ...lines, "", "Paper estimate. Limits:", ...LIMITS.map((l) => "- " + l)].join("\n"),
        segments: [], tags: ["sim", source],
      });
    } catch { /* memory optional */ }
  }

  /* ───────────── recording ───────────── */
  function record({ minutes, name } = {}) {
    const m = Number(minutes);
    if (!(m > 0 && m <= 24 * 60)) bad("minutes must be between 0 and 1440");
    const n = safeTapeName(name || "tape-" + new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-"));
    if (S.recorders.has(n)) throw new RpcError("E_BUSY", "already recording " + n);
    const writer = createTapeWriter(paths.tapes, n, { source: "live" });
    writer.write({ k: "S", at: Date.now(), usd: solPrice.usd(), source: solPrice.get().source });
    const timer = setTimeout(async () => { S.recorders.delete(n); await writer.close(); think("think", `Finished recording tape ${n} (${writer.events} events)`, [], 0.4); stopTapeIfIdle(); }, m * 60_000);
    timer.unref?.();
    S.recorders.set(n, { writer, timer });
    startTape();
    think("think", `Recording the live tape for ${m} min as ${n}`, [], 0.4);
    return { name: n };
  }

  /* ───────────── RPC: trench ───────────── */
  rpc.handle("trench.status", () => status());
  rpc.handle("trench.start", (p = {}) => start(p));
  rpc.handle("trench.stop", () => stop());
  rpc.handle("trench.strategies", () => listStrategies(cfg().strategies));
  rpc.handle("trench.adapt.status", () => ({ enabled: config.get("adapt").enabled, seedFrom: config.get("adapt").seedFrom, ...(S.adapter ? S.adapter.status() : { running: false, history: (() => { try { return JSON.parse(db.get("SELECT json FROM trench_state WHERE key = ?", "adapt")?.json || "{}").history?.slice(-20) || []; } catch { return []; } })() }) }));
  rpc.handle("trench.adapt.reset", (_p, meta) => {
    // forget the learned settings and go back to the owner's strategy as the starting point
    writes.push("DELETE FROM trench_state WHERE key = ?", "adapt"); writes.flush();
    if (S.trader?.strategyId === "auto") { S.trader.p = paramsFor("auto"); S.trader.sitOut = false; displayParams = S.trader.p; }
    stopAdapter(); syncAdapter();
    return { ok: true };
  });
  rpc.handle("trench.gmgn.status", () => S.gfeed.status());
  rpc.handle("trench.feed", ({ lane = "all", limit = 50, sort = "score", stage = "all" } = {}) => {
    const at = Date.now();
    const lim = Math.max(1, Math.min(200, Number(limit) || 50));
    const minScore = cfg().feedMinScore;
    const key = sort === "age" ? (t) => -t.createdAt : sort === "vol" ? (t) => t.volSol : sort === "fees" ? (t) => t.feesSol : (t) => t.score;
    const list = [];
    for (const t of market.tokens.values()) {
      if (at - Math.max(t.lastTradeAt, t.ammPriceAt || 0) > 600_000) continue;
      if (lane !== "all" && t.lane !== lane) continue;
      if (viewCfg.enabled ? !gate(t, at) : sort === "score" && t.score < minScore && !S.trader?.byMint.has(t.mint)) continue;
      if (stage !== "all" && stageOf(t) !== stage) continue;
      list.push(t);
    }
    list.sort((a, b) => key(b) - key(a));
    return list.slice(0, lim).map((t) => tokenSnap(t, at, market.usdOf(t)));
  });
  rpc.handle("trench.token", ({ mint } = {}) => {
    if (!mint) bad("mint required");
    const t = market.tokens.get(String(mint)) || market.tokens.get(String(mint).toLowerCase()); // BSC addresses are kept lower case
    if (!t) return null;
    const decisions = (S.trader?.decisions || []).filter((d) => d.mint === t.mint).slice(-50).reverse();
    const fromDb = decisions.length ? [] : db.all("SELECT json FROM trench_decisions WHERE mint = ? ORDER BY at DESC LIMIT 50", t.mint).map((r) => JSON.parse(r.json));
    const live = S.trader?.byMint.get(t.mint);
    let position = live ? publicPosition(live) : undefined;
    if (!position) { const row = db.get("SELECT json FROM trench_positions WHERE mint = ? ORDER BY opened_at DESC LIMIT 1", t.mint); if (row) { const { _x, ...pub } = JSON.parse(row.json); position = pub; } }
    const memories = ctx.services.memory?.search({ mint: t.mint, limit: 20 }) || [];
    return { token: tokenSnap(t, Date.now(), market.usdOf(t)), decisions: decisions.length ? decisions : fromDb, ...(position ? { position } : {}), memories };
  });
  rpc.handle("trench.decisions", ({ limit = 100, mint } = {}) => {
    const lim = Math.max(1, Math.min(1000, Number(limit) || 100));
    // newest first: what is in memory (not yet flushed) plus older rows from the database
    const mem = (S.trader?.decisions || []).filter((d) => !mint || d.mint === mint).slice(-lim).reverse();
    if (mem.length >= lim) return mem;
    const have = new Set(mem.map((d) => d.id));
    const rows = mint ? db.all("SELECT json FROM trench_decisions WHERE mint = ? ORDER BY at DESC LIMIT ?", String(mint), lim) : db.all("SELECT json FROM trench_decisions ORDER BY at DESC LIMIT ?", lim);
    return [...mem, ...rows.map((r) => JSON.parse(r.json)).filter((d) => !have.has(d.id))].slice(0, lim);
  });

  /* ───────────── RPC: trade / portfolio ───────────── */
  const rowPos = (r) => { const { _x, ...pub } = JSON.parse(r.json); return pub; };
  // chain: the trading chain by default, "all" for every chain (positions carry `chain`; rows from before BSC are Solana's)
  rpc.handle("trade.positions", ({ status: st = "open", limit = 50, offset = 0, chain: ch } = {}) => {
    const lim = Math.max(1, Math.min(500, Number(limit) || 50)), off = Math.max(0, Number(offset) || 0);
    const live = new Map([...(S.trader?.open.values() || [])].map((p) => [p.id, publicPosition(p)]));
    const c = ch === "all" ? null : isChain(ch) ? ch : tradeChain();
    const cw = c ? " AND chain = ?" : "", ca = c ? [c] : [];
    let rows;
    if (st === "open") rows = db.all(`SELECT json FROM trench_positions WHERE status = 'open'${cw} ORDER BY opened_at DESC`, ...ca);
    else if (st === "closed") rows = db.all(`SELECT json FROM trench_positions WHERE status = 'closed'${cw} ORDER BY closed_at DESC LIMIT ? OFFSET ?`, ...ca, lim, off);
    else rows = db.all(`SELECT json FROM trench_positions WHERE 1 = 1${cw} ORDER BY opened_at DESC LIMIT ? OFFSET ?`, ...ca, lim, off);
    let out = rows.map(rowPos).map((p) => live.get(p.id) || p).filter((p) => !(st === "open" && S.trader?.closed.some((c) => c.id === p.id)));
    for (const [id, p] of live) if ((st === "open" || st === "all") && !out.some((x) => x.id === id)) out.unshift(p);
    if ((st === "closed" || st === "all") && !off) {
      // closed in the last second may not be flushed to the database yet
      const recent = (S.trader?.closed || []).filter((p) => !out.some((x) => x.id === p.id)).map(publicPosition);
      if (recent.length) out = [...recent.reverse(), ...out.map((p) => (S.trader?.closed.find((c) => c.id === p.id) ? publicPosition(S.trader.closed.find((c) => c.id === p.id)) : p))];
    }
    return st === "open" ? out.slice(off, off + lim) : out.slice(0, lim);
  });
  rpc.handle("trade.get", ({ id } = {}) => {
    if (!id) bad("id required");
    const live = S.trader?.open.get(String(id)) || S.trader?.closed.find((p) => p.id === String(id));
    if (live) return publicPosition(live);
    const row = db.get("SELECT json FROM trench_positions WHERE id = ?", String(id));
    return row ? rowPos(row) : null;
  });
  rpc.handle("trade.close", ({ id, pct = 100 } = {}) => {
    if (!id) bad("id required");
    const tr = S.trader;
    const pos = tr?.open.get(String(id));
    if (!pos) throw new RpcError("E_NOT_FOUND", "no open position with that id (the engine must be running)");
    const frac = Math.max(1, Math.min(100, Number(pct) || 100)) / 100;
    const token = market.tokens.get(pos.mint);
    if (!token) throw new RpcError("E_NO_MARKET", "no live market for this coin yet");
    if (pos.x.pendingSell) throw new RpcError("E_BUSY", "a sell is already in flight");
    think("decide", `Closing ${Math.round(frac * 100)}% of $${pos.symbol} on request`, [posRef(pos)], 0.7);
    tr.placeSell(pos, token, pos.tokens * frac, Date.now(), "manual", market);
    return publicPosition(pos);
  });
  /**
   * A manual buy by the owner. It goes through the trader's own order path
   * (placeBuy), so paper fills, the live executor with all of its checks
   * (armed, market data keys, wallet, liveMaxSol), the exit rules and the memory
   * filing are exactly those of an automatic entry. The position is marked
   * manual. No separate real-money code exists here.
   */
  rpc.handle("trade.buy", async ({ mint, sol } = {}, meta = {}) => {
    if (!(isMac(meta) || isRemote(meta))) throw new RpcError("E_FORBIDDEN", meta?.client === "agent" ? "the agent buys through its strategy, not through this call" : "a buy can only be placed from the Aether app, the terminal, or the paired phone");
    const ch = tradeChain(), U = unitOf(ch);
    if (typeof mint === "string" && ch === "bsc" && /^0x[0-9a-fA-F]{40}$/.test(mint)) mint = mint.toLowerCase();
    else if (typeof mint !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) bad(ch === "bsc" ? "that is not a BSC token address (0x…)" : "that is not a coin address");
    const amount = Number(sol);
    if (typeof sol === "string" || !Number.isFinite(amount) || amount <= 0) bad(`the amount must be a number above zero, in ${U}`);
    const tr = S.trader;
    if (!tr || tr.halted) throw new RpcError("E_NOT_RUNNING", "the trenches are not running. Start them first, then buy.");
    const m = mode();
    const prm = tr.p;
    const maxOne = ch === "bsc" ? +(cfg().liveMaxSol * bnbPerSol()).toFixed(4) : cfg().liveMaxSol;
    if (amount < prm.minOrderSol) throw new RpcError("E_LIMIT", `the smallest buy is ${+prm.minOrderSol.toFixed(4)} ${U}`);
    if (amount > maxOne) throw new RpcError("E_LIMIT", `the largest single buy is ${maxOne} ${U} (setting trench.liveMaxSol${ch === "bsc" ? " × chain.bnbPerSol" : ""})`);
    if (amount > tr.pf.cashSol) throw new RpcError("E_LIMIT", `not enough cash: ${tr.pf.cashSol.toFixed(3)} ${U} free`);
    if (tr.open.size >= prm.maxOpen) throw new RpcError("E_LIMIT", `already ${tr.open.size} open positions, the most allowed is ${prm.maxOpen}`);
    if (tr.byMint.has(mint) || tr.pendingMints.has(mint)) throw new RpcError("E_BUSY", "you already hold this coin or a buy for it is in flight");
    const token = market.tokens.get(mint);
    if (!token) throw new RpcError("E_NO_MARKET", "the trenches have not seen this coin yet, so there is no price to buy at");
    if (token.complete) throw new RpcError("E_NO_MARKET", "this coin has finished its curve and moved to the open market, which this call cannot buy on");
    if (!tr.trades(token)) throw new RpcError("E_BAD_REQUEST", `this coin is on ${CHAINS[token.chain || "sol"].name}; the trader is on ${CHAINS[ch].name}. Switch the chain first.`);
    if (m === "live" && !CHAINS[ch].live) throw new RpcError("E_FORBIDDEN", `paper only on ${CHAINS[ch].short} for now`);
    if (m === "live") {
      if (!tr.executor) throw new RpcError("E_DISARMED", "live trading is not armed");
      if (!(await gmgn.canTrade())) throw new RpcError("E_NO_KEY", "live buys need both Solana trading keys in the Keychain");
      if (!cfg().liveWallet) throw new RpcError("E_CONFIG", "set the trading wallet address first");
    }
    const at = Date.now();
    const ev = evaluate(token, at, prm);
    const q = quoteBuy(token, amount - networkFeeSol(prm), token.feeBps);
    if (!q) throw new RpcError("E_NO_MARKET", "the coin cannot be priced right now");
    const d = tr.decide("enter", token, ev.lane, ev.score, ["manual buy by the owner", ...ev.reasons.slice(0, 2)], decisionSignals(ev.sig, { impactPct: q.impactPct, sizeSol: amount }), 0, at);
    think("decide", `Manual buy of $${token.symbol || mint.slice(0, 4)} for ${amount} ${U} (${m})`, [{ type: "token", id: mint, label: "$" + (token.symbol || mint.slice(0, 4)) }], 0.7);
    tr.placeBuy(token, amount, q, ev.lane, ev.score, d, ev, at, market, null);
    const found = () => [...tr.open.values()].find((p) => p.decisionIds.includes(d.id));
    const done = (pos) => { pos.x.manual = true; persistPosition(pos); return publicPosition(pos); };
    // The fill lands on the trader's next ticks. Wait for the position (or the failure).
    const until = Date.now() + (m === "live" ? 60_000 : 8_000);
    while (Date.now() < until) {
      const pos = found();
      if (pos) return done(pos);
      if (!tr.pendingMints.has(mint)) break; // the order was settled without a position
      await new Promise((r) => setTimeout(r, 25));
    }
    const late = found();
    if (late) return done(late);
    if (tr.pendingMints.has(mint)) throw new RpcError("E_BUSY", "the buy is still being placed. Check your positions in a moment before trying again.");
    throw new RpcError("E_UPSTREAM", "the buy did not go through (the price moved too far or the coin stopped trading). No money was spent.");
  });
  rpc.handle("trade.arm", async ({ mode: want, confirm } = {}) => {
    if (want !== "paper" && want !== "live") bad("mode must be paper or live");
    const cur = mode();
    if (want === cur) return { mode: cur };
    if (want === "live") {
      if (confirm !== "ARM LIVE") throw new RpcError("E_FORBIDDEN", 'live trading needs confirm: "ARM LIVE"');
      // BSC: the feed and the paper trader work; live orders are not built yet (docs/TRADING.md).
      if (!CHAINS[tradeChain()].live) throw new RpcError("E_FORBIDDEN", `paper only on ${CHAINS[tradeChain()].short} for now: live trading works on Solana only. Switch the chain to Solana to arm it.`);
      if (!(await keys.hasKey("gmgn")) || !(await keys.hasKey("gmgn_private"))) throw new RpcError("E_NO_KEY", "live trading needs both Solana trading keys (gmgn, gmgn_private) in the Keychain");
      if (!cfg().liveWallet) throw new RpcError("E_CONFIG", "set trench.liveWallet (the wallet bound to the Solana data key) first");
    }
    if (S.trader && (S.trader.open.size || S.trader.pending.length)) throw new RpcError("E_BUSY", "close open positions before changing mode");
    config.set("app", { mode: want });
    if (S.trader) { const id = S.trader.strategyId; market.removeTrader(S.trader); S.trader = makeTrader(id); market.addTrader(S.trader); }
    think(want === "live" ? "warn" : "decide", want === "live" ? "LIVE trading armed: real orders through the trading terminal" : "Disarmed: back to paper", [], 1, "system");
    emitStatus(true);
    return { mode: want };
  });
  rpc.handle("portfolio.get", () => {
    if (S.trader) return S.trader.portfolio(Date.now());
    const tmp = makeTrader(cfg().strategy);
    return tmp.portfolio(Date.now());
  });
  rpc.handle("portfolio.equity", ({ sinceMs, points = 500 } = {}) => {
    const rows = db.all("SELECT at, equity_sol FROM trench_equity WHERE mode = ? AND chain = ? AND at >= ? ORDER BY at", mode(), tradeChain(), Number(sinceMs) || 0);
    let pts = rows.map((r) => ({ at: r.at, equitySol: r.equity_sol }));
    if (S.trader) pts.push({ at: Date.now(), equitySol: S.trader.equitySol() });
    const n = Math.max(2, Math.min(5000, Number(points) || 500));
    if (pts.length > n) { const step = pts.length / n; pts = Array.from({ length: n }, (_, i) => pts[Math.min(pts.length - 1, Math.round(i * step))]); }
    return pts;
  });
  // paper money: add to the running account without touching its history
  rpc.handle("portfolio.deposit", ({ sol } = {}) => {
    if (mode() !== "paper") throw new RpcError("E_FORBIDDEN", "paper money only: in live mode the balance is the wallet's");
    const n = Number(sol);
    if (!(n > 0) || n > 1e6) throw new RpcError("E_BAD_REQUEST", `sol (the amount in ${unitOf(tradeChain())}) must be a number above 0 (and at most 1,000,000)`);
    const tr = S.trader || makeTrader(cfg().strategy);
    const at = Date.now();
    tr.deposit(n, at);
    writes.push("INSERT INTO trench_equity (at, mode, equity_sol, chain) VALUES (?, ?, ?, ?)", at, "paper", tr.equitySol(), tr.chain || "sol");
    saveState(tr);
    if (!S.trader) writes.flush();
    const pf = tr.portfolio(at);
    bus.emit("portfolio.update", pf);
    think("observe", `Paper account: ${n} ${tr.unit} added, cash is now ${pf.cashSol.toFixed(3)} ${tr.unit}`, [], 1);
    return pf;
  });
  rpc.handle("portfolio.reset", ({ startSol } = {}) => {
    if (mode() !== "paper") throw new RpcError("E_FORBIDDEN", "reset is paper only");
    if (startSol !== undefined && startSol !== null && !(Number(startSol) > 0)) throw new RpcError("E_BAD_REQUEST", "startSol must be a number above 0");
    // no amount given: the start balance set on the strategy in use (Settings, Start equity)
    const ch = tradeChain();
    const dflt = Number(chainParams(paramsFor(S.trader?.strategyId || cfg().strategy), ch, bnbPerSol())?.startSol) || 1;
    const s = Math.min(1e6, Number(startSol) > 0 ? Number(startSol) : dflt);
    // only this chain's paper account: the other chain's history stays
    db.run("DELETE FROM trench_state WHERE key = ?", pfKey("paper", ch));
    db.run("UPDATE trench_positions SET status = 'closed', closed_at = ? WHERE status = 'open' AND mode = 'paper' AND chain = ?", Date.now(), ch);
    db.run("DELETE FROM trench_equity WHERE mode = 'paper' AND chain = ?", ch);
    if (S.trader) {
      S.trader.resetPortfolio(s, Date.now());
      S.trader.p = { ...S.trader.p, startSol: s };
      saveState(S.trader);
      const pf = S.trader.portfolio(Date.now());
      bus.emit("portfolio.update", pf);
      return pf;
    }
    const tmp = makeTrader(cfg().strategy);
    tmp.resetPortfolio(s, Date.now());
    saveState(tmp);
    writes.flush();
    return tmp.portfolio(Date.now());
  });

  /* ───────────── RPC: wallets ───────────── */
  const pubW = (w) => ({ ...w, tags: w.tags.slice() });
  rpc.handle("wallets.list", ({ status: st = "all" } = {}) => tracker.list(st).map(pubW));
  rpc.handle("wallets.get", ({ address } = {}) => {
    if (!address) bad("address required");
    const w = tracker.get(String(address));
    if (!w) return null;
    let signals = tracker.signalsFor(w.address, 50);
    if (!signals.length) signals = db.all("SELECT json FROM trench_wallet_signals WHERE address = ? ORDER BY at DESC LIMIT 50", w.address).map((r) => JSON.parse(r.json));
    return { wallet: pubW(w), signals, memories: ctx.services.memory?.search({ wallet: w.address, limit: 20 }) || [] };
  });
  rpc.handle("wallets.track", ({ address, label, source = "manual" } = {}) => {
    if (!["top_trader", "kolscan", "smart_money", "manual"].includes(source)) bad("bad source");
    try { return pubW(tracker.track(String(address || ""), { label, source, at: Date.now() })); } catch (e) { bad(e.message); }
  });
  rpc.handle("wallets.untrack", ({ address } = {}) => {
    if (!address) bad("address required");
    tracker.untrack(String(address));
    writes.push("DELETE FROM trench_wallets WHERE address = ?", String(address));
    return { ok: true };
  });
  rpc.handle("wallets.signals", ({ limit = 100 } = {}) => {
    const lim = Math.max(1, Math.min(1000, Number(limit) || 100));
    const mem = tracker.recentSignals(lim);
    if (mem.length >= lim) return mem;
    const key = (x) => `${x.at}:${x.address}:${x.mint}:${x.side}`;
    const have = new Set(mem.map(key));
    const rows = db.all("SELECT json FROM trench_wallet_signals ORDER BY at DESC LIMIT ?", lim).map((r) => JSON.parse(r.json)).filter((x) => !have.has(key(x)));
    return [...mem, ...rows].slice(0, lim);
  });

  /* ───────────── RPC: sims ───────────── */
  rpc.handle("sim.run", (p = {}) => simRun(p));
  rpc.handle("sim.list", ({ limit = 50 } = {}) => {
    const lim = Math.max(1, Math.min(500, Number(limit) || 50));
    const live = [...S.sims.values()].sort((a, b) => b.startedAt - a.startedAt).map(simPublic);
    const have = new Set(live.map((r) => r.id));
    const rows = db.all("SELECT json FROM trench_sims ORDER BY started_at DESC LIMIT ?", lim).map((r) => JSON.parse(r.json)).filter((r) => !have.has(r.id));
    return [...live, ...rows].slice(0, lim);
  });
  rpc.handle("sim.get", ({ id } = {}) => {
    if (!id) bad("id required");
    const r = S.sims.get(String(id));
    if (r) return simPublic(r);
    const row = db.get("SELECT json FROM trench_sims WHERE id = ?", String(id));
    return row ? JSON.parse(row.json) : null;
  });
  rpc.handle("sim.stop", ({ id } = {}) => {
    const groups = id ? [S.sims.get(String(id))?._group].filter(Boolean) : [...S.simJobs.keys()];
    for (const g of groups) { const j = S.simJobs.get(g); if (!j) continue; if (j.kind === "replay") j.abort(); else { j.stopped = true; j.end(); } }
    return { ok: true };
  });
  /* Measurements over recorded tapes. They finish in seconds and store nothing. */
  async function tapeEvents(name) {
    const tapeName = name ? safeTapeName(name) : listTapes(paths.tapes)[0]?.name;
    if (!tapeName) throw new RpcError("E_NOT_FOUND", "no tapes recorded yet");
    const events = await loadTape(tapePath(paths.tapes, tapeName)).catch(() => null);
    if (!events?.length) throw new RpcError("E_NOT_FOUND", "tape is empty or unreadable: " + tapeName);
    return { tapeName, events };
  }
  const strategyOf = (id) => { const s = String(id || "balanced"); if (!resolveParams(s, cfg().strategies)) bad("unknown strategy: " + s); return s; };
  const paramsOf = (o) => (o && typeof o === "object" && !Array.isArray(o) ? o : {});
  rpc.handle("sim.skips", async (p = {}) => {
    const { tapeName, events } = await tapeEvents(p.tape);
    const r = await skipOutcomes(events, { strategy: strategyOf(p.strategy), params: paramsOf(p.params), userStrategies: cfg().strategies, seed: Number(cfg().seed) || 1, horizonMin: Math.max(1, Math.min(60, Number(p.horizonMin) || 10)), yieldEvery: true });
    const g = p.group ? String(p.group) : "";
    const coins = g ? r.coins.filter((c) => c.key === g || (c.kind === "guard" && c.sole && "only_" + c.key === g)).slice(0, 80) : [];
    return { tape: tapeName, meta: r.meta, groups: r.groups, coins };
  });
  rpc.handle("sim.compare", async (p = {}) => {
    const names = (Array.isArray(p.tapes) && p.tapes.length ? p.tapes : [undefined]).slice(0, 4);
    const strategy = strategyOf(p.strategy);
    const variants = (Array.isArray(p.variants) && p.variants.length ? p.variants : GATE_VARIANTS).slice(0, 6).map((v, i) => ({ name: String(v?.name || "variant " + (i + 1)).slice(0, 40), params: paramsOf(v?.params) }));
    const seeds = (Array.isArray(p.seeds) && p.seeds.length ? p.seeds : [1, 2, 3]).map(Number).filter(Number.isFinite).slice(0, 5);
    if (!seeds.length) bad("seeds must be numbers");
    const startSol = Number(p.startSol) > 0 ? Number(p.startSol) : undefined;
    const tapes = [];
    for (const n of names) {
      const { tapeName, events } = await tapeEvents(n);
      const rows = await compareVariants(events, { strategy, variants, seeds, startSol, userStrategies: cfg().strategies, yieldEvery: true });
      tapes.push({ tape: tapeName, minutes: Math.round(((events[events.length - 1].at - events[0].at) / 60000) * 10) / 10, startedAt: events[0].at, variants: rows.map((v) => ({ name: v.name, params: v.params, ...v.mean })) });
    }
    return { strategy, seeds, tapes, limits: LIMITS };
  });
  rpc.handle("sim.tapes", () => listTapes(paths.tapes).map((t) => ({ name: t.name, minutes: t.minutes ?? 0, events: t.events ?? 0, sizeMb: t.sizeMb, recordedAt: t.recordedAt })));
  rpc.handle("sim.record", (p = {}) => record(p));

  /* ───────────── services ───────────── */
  ctx.services.trench = {
    status, start, stop,
    feed: (o) => rpcCall("trench.feed", o),
    strategies: () => listStrategies(cfg().strategies),
    portfolio: () => (S.trader ? S.trader.portfolio(Date.now()) : null),
    positions: () => [...(S.trader?.open.values() || [])].map(publicPosition),
    decisions: (n = 50) => (S.trader?.decisions || []).slice(-n).reverse(),
    token: (mint) => { const t = market.tokens.get(mint); return t ? tokenSnap(t, Date.now(), market.usdOf(t)) : null; },
    /** Coins likely to be talked about right now (held first, then trending, then the busiest on the board): [{ symbol, name, held }]. For voice recognition. */
    vocab: (n = 30) => {
      const out = [], seen = new Set(), at = Date.now();
      const add = (t, held = false) => { if (!t?.symbol || seen.has(t.mint)) return; seen.add(t.mint); out.push({ symbol: t.symbol, name: t.name || "", held }); };
      for (const p of S.trader?.open.values() || []) add(market.tokens.get(p.mint), true);
      const live = [...market.tokens.values()].filter((t) => at - t.lastTradeAt < 600_000);
      for (const t of live.filter((x) => x.trend).sort((a, b) => a.trend.rank - b.trend.rank)) { if (out.length >= n) break; add(t); }
      for (const t of live.sort((a, b) => b.score - a.score)) { if (out.length >= n) break; add(t); }
      return out.slice(0, n);
    },
    wallets: { list: (s) => tracker.list(s).map(pubW), track: (a, o) => pubW(tracker.track(a, { ...o, at: Date.now() })), untrack: (a) => tracker.untrack(a) },
    sim: { run: simRun, list: () => [...S.sims.values()].map(simPublic) },
    record,
    limits: LIMITS,
    // for tests and tools: feed a decoded event as if it came from the tape
    _feed: feed,
    _market: market,
  };
  const handlers = {};
  const rpcCall = (name, o) => handlers[name]?.(o || {});
  // keep a local reference to the feed handler for the service
  handlers["trench.feed"] = (o) => {
    const at = Date.now();
    const lim = Math.max(1, Math.min(200, Number(o.limit) || 50));
    return [...market.tokens.values()].filter((t) => at - t.lastTradeAt < 600_000 && (o.lane ? t.lane === o.lane : true)).sort((a, b) => b.score - a.score).slice(0, lim).map((t) => tokenSnap(t, at, market.usdOf(t)));
  };

  return {
    async start() {
      if (cfg().running) { try { await start({}); } catch (e) { log.error?.("trench: boot start failed", e); } }
    },
    async stop() {
      for (const j of S.simJobs.values()) { try { if (j.kind === "replay") j.abort(); else { j.stopped = true; j.end(); } } catch { /* */ } }
      for (const [, r] of S.recorders) { clearTimeout(r.timer); await r.writer.close().catch(() => {}); }
      S.recorders.clear();
      if (S.trader) saveState(S.trader);
      S.tape?.stop(); S.tape = null;
      solPrice.stop();
      for (const t of S.timers) clearInterval(t);
      S.timers = [];
      writes.stop();
    },
  };
}
