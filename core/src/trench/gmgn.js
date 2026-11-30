/**
 * gmgn.js — run `gmgn-cli` the safe way.
 *
 *   - argv array to process.execPath (never a shell string); every argument is
 *     checked (strings only, no NUL/newline, bounded length, no "--raw" games);
 *   - a minimal environment: HOME and cwd are a private empty sandbox (so the
 *     CLI finds no ~/.config/gmgn/.env and no project .env), PATH is fixed,
 *     GMGN_API_KEY (and GMGN_PRIVATE_KEY only for trading commands) is read from
 *     the Keychain at call time and passed only in that child's environment;
 *   - one global queue with spacing between calls, a cooldown after a rate-limit
 *     answer (429 / RATE_LIMIT_*), and a hard timeout that kills the child;
 *   - errors come back as RpcError("E_GMGN" | "E_GMGN_RATE" | "E_GMGN_TIMEOUT" |
 *     "E_NO_KEY") with any key material scrubbed from the message.
 * Market data is optional enrichment: callers check available() and carry on without it.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { mkdirSync, chmodSync } from "node:fs";
import { createRequire } from "node:module";
import { join, dirname } from "node:path";

const require = createRequire(import.meta.url);

export function defaultBinPath() {
  try { return join(dirname(require.resolve("gmgn-cli/package.json")), "dist", "index.js"); } catch { return null; }
}

/** Commands that need the trading key (GMGN_PRIVATE_KEY). */
const TRADING = new Set(["swap", "multi-swap", "order", "cooking"]);
const MAX_ARG = 2000;
/**
 * Values that may be longer than MAX_ARG, by the flag in front of them (cooking create):
 * a coin picture as base64 (the launch skill: max 2 MB decoded; the macOS limit of
 * 1 MB for all arguments and the environment is the real ceiling) and the JSON lists.
 */
const LONG_ARGS = { "--image": { max: 700_000, re: /^[A-Za-z0-9+/]+={0,2}$/ }, "--buy-wallets": { max: 4000 }, "--snip-buy-wallets": { max: 4000 }, "--sell-configs": { max: 16_000 } };

export function checkArgs(args) {
  if (!Array.isArray(args) || !args.length || args.length > 60) throw new Error("args must be a non-empty array");
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (typeof a !== "string") throw new Error("args must be strings");
    const long = i > 0 ? LONG_ARGS[args[i - 1]] : null;
    if (/[\0\r\n]/.test(a)) throw new Error("bad argument");
    if (long ? a.length > long.max || (long.re && !long.re.test(a)) : a.length > MAX_ARG) throw new Error("bad argument");
  }
  if (!/^[a-z][a-z-]*$/.test(args[0])) throw new Error("bad command");
  return true;
}

function scrub(msg, secrets) {
  let s = String(msg || "").slice(0, 600);
  for (const k of secrets) if (k && k.length >= 6) s = s.split(k).join("[redacted]");
  return s.replace(/-----BEGIN[\s\S]*?-----END[^-]*-----/g, "[redacted]");
}

/**
 * createGmgn({ keys, RpcError, sandbox, binPath, spawn, log, minGapMs, cooldownMs })
 * → { available(), canTrade(), call(args, { timeoutMs }), status(), ...helpers }
 */
export function createGmgn({ keys, RpcError = Error, sandbox, binPath = defaultBinPath(), spawn = nodeSpawn, log = () => {}, minGapMs = 300, cooldownMs = 30_000, nodePath = process.execPath }) {
  const mkErr = (code, msg) => { const e = new RpcError(code, msg); if (!e.code) e.code = code; return e; };
  let tail = Promise.resolve();
  let lastAt = 0, cooldownUntil = 0, calls = 0, fails = 0, queued = 0, lastError = null;

  const ensureSandbox = () => {
    if (!sandbox) throw mkErr("E_GMGN", "no sandbox dir");
    mkdirSync(sandbox, { recursive: true, mode: 0o700 });
    chmodSync(sandbox, 0o700);
  };

  function runOnce(args, { timeoutMs, apiKey, privateKey }) {
    return new Promise((resolve, reject) => {
      const env = { HOME: sandbox, PATH: "/usr/bin:/bin", LANG: "C", NODE_NO_WARNINGS: "1", GMGN_API_KEY: apiKey };
      if (process.versions.electron && nodePath === process.execPath) env.ELECTRON_RUN_AS_NODE = "1"; // the downloaded app runs Node through its own executable
      if (privateKey) env.GMGN_PRIVATE_KEY = privateKey;
      let child;
      try {
        child = spawn(nodePath, [binPath, ...args], { cwd: sandbox, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      } catch (e) { return reject(mkErr("E_GMGN", "spawn failed")); }
      let out = "", err = "", done = false;
      const timer = setTimeout(() => { if (done) return; done = true; try { child.kill("SIGKILL"); } catch { /* */ } reject(mkErr("E_GMGN_TIMEOUT", `gmgn ${args[0]} ${args[1] || ""} timed out after ${timeoutMs} ms`)); }, timeoutMs);
      child.stdout?.on("data", (d) => { if (out.length < 8 * 2 ** 20) out += d; });
      child.stderr?.on("data", (d) => { if (err.length < 64 * 1024) err += d; });
      child.on("error", () => { if (done) return; done = true; clearTimeout(timer); reject(mkErr("E_GMGN", "gmgn-cli could not start")); });
      child.on("close", (code) => {
        if (done) return;
        done = true; clearTimeout(timer);
        const secrets = [apiKey, privateKey];
        if (code !== 0) {
          const m = scrub(err.trim() || `exit ${code}`, secrets);
          if (/\b429\b|RATE_LIMIT/i.test(m)) {
            const s = /~(\d+)s remaining/.exec(m);
            cooldownUntil = Date.now() + (s ? Math.min(300, Number(s[1]) + 1) * 1000 : cooldownMs);
            return reject(mkErr("E_GMGN_RATE", "Data rate limit; cooling down"));
          }
          return reject(mkErr("E_GMGN", m));
        }
        try { resolve(JSON.parse(out)); } catch { reject(mkErr("E_GMGN", "gmgn-cli returned non-JSON")); }
      });
    });
  }

  async function call(args, { timeoutMs = 15_000 } = {}) {
    try { checkArgs(args); } catch (e) { throw mkErr("E_BAD_REQUEST", e.message); }
    if (!binPath) throw mkErr("E_GMGN", "gmgn-cli not installed");
    const full = args.includes("--raw") ? args : [...args, "--raw"];
    const trading = TRADING.has(args[0]);
    queued++;
    const run = async () => {
      queued--;
      const wait = Math.max(0, cooldownUntil - Date.now());
      if (wait > 0) throw mkErr("E_GMGN_RATE", `Market data cooling down for ${Math.ceil(wait / 1000)} s`);
      const gap = lastAt + minGapMs - Date.now();
      if (gap > 0) await new Promise((r) => setTimeout(r, gap));
      // keys are read at call time and live only in this child's environment
      const apiKey = await keys.getKey("gmgn");
      if (!apiKey) throw mkErr("E_NO_KEY", "no Solana data key in the Keychain");
      const privateKey = trading ? await keys.getKey("gmgn_private") : null;
      if (trading && !privateKey) throw mkErr("E_NO_KEY", "no Solana trading key in the Keychain");
      ensureSandbox();
      lastAt = Date.now();
      calls++;
      try { return await runOnce(full, { timeoutMs, apiKey, privateKey }); } catch (e) { fails++; lastError = e.code; throw e; } finally { lastAt = Date.now(); }
    };
    const p = tail.then(run, run);
    tail = p.catch(() => {});
    return p;
  }

  const sol = (cmd) => [...cmd, "--chain", "sol"];
  const pct = (v) => (v === undefined || v === null || v === "" || !Number.isFinite(Number(v)) ? undefined : Number(v) * 100);
  const n = (v) => (v === undefined || v === null || v === "" || !Number.isFinite(Number(v)) ? undefined : Number(v));

  return {
    available: async () => !!binPath && (await keys.hasKey("gmgn")),
    canTrade: async () => !!binPath && (await keys.hasKey("gmgn")) && (await keys.hasKey("gmgn_private")),
    call,
    status: () => ({ calls, fails, queued, coolingDownMs: Math.max(0, cooldownUntil - Date.now()), lastError }),

    /** Token info + security folded into the TokenSnap holder fields (percent). */
    async tokenRisk(mint) {
      const [info, sec] = await Promise.all([
        call(sol(["token", "info", "--address", mint])).catch(() => null),
        call(sol(["token", "security", "--address", mint])).catch(() => null),
      ]);
      if (!info && !sec) return null;
      const st = info?.stat || {};
      const out = {
        top10Pct: pct(st.top_10_holder_rate ?? sec?.top_10_holder_rate),
        devPct: pct(st.creator_hold_rate ?? sec?.creator_balance_rate),
        insiderPct: pct(sec?.suspected_insider_hold_rate),
        freshWalletPct: pct(st.fresh_wallet_rate),
        bundleVolPct: pct(st.top_bundler_trader_percentage ?? sec?.bundler_trader_amount_rate),
        phishingPct: pct(st.top_entrapment_trader_percentage),
        sniperCount: n(sec?.sniper_count),
        holders: n(info?.holder_count),
        smartWallets: n(info?.wallet_tags_stat?.smart_wallets),
        kolWallets: n(info?.wallet_tags_stat?.renowned_wallets),
        devSold: info?.dev?.creator_token_status ? info.dev.creator_token_status === "sell" : undefined,
        devLaunched: n(info?.dev?.creator_open_count),
        twitter: info?.link?.twitter_username ? "https://x.com/" + String(info.link.twitter_username).replace(/[^A-Za-z0-9_]/g, "") : undefined,
        rugRatio: n(sec?.rug_ratio),
      };
      return out;
    },
    /** Top traders of a coin by profit (for the wallet tracker). */
    async topTraders(mint, limit = 20) {
      const r = await call(sol(["token", "traders", "--address", mint, "--order-by", "profit", "--limit", String(limit)]));
      return (r?.list || []).map((w) => ({ address: w.address, profitUsd: n(w.profit), realizedUsd: n(w.realized_profit), lastActive: n(w.last_active_timestamp), tags: Array.isArray(w.tags) ? w.tags : [], name: w.name || w.twitter_username }));
    },
    /** Wallet stats (7d) for several wallets at once. */
    async walletStats(wallets, period = "7d") {
      const args = ["portfolio", "stats", "--chain", "sol", "--period", period];
      for (const w of wallets.slice(0, 20)) args.push("--wallet", w);
      const r = await call(args);
      const list = Array.isArray(r) ? r : r ? [r] : [];
      return list.map((s) => ({ address: s.wallet || s.address, realizedUsd: n(s.realized_profit), winRate: n(s.winrate ?? s.pnl_stat?.winrate), buys: n(s.buy_count), sells: n(s.sell_count), pnl: n(s.pnl) }));
    },
    smartMoney: (limit = 100) => call(sol(["track", "smartmoney", "--limit", String(limit)])),
    kolTrades: (limit = 100) => call(sol(["track", "kol", "--limit", String(limit)])),
    // types are new_creation / near_completion / completed ("pump" was never a type; the near_completion list comes back under the key "pump")
    trenches: () => call(sol(["market", "trenches", "--type", "new_creation", "near_completion", "completed", "--launchpad-platform", "Pump.fun", "--limit", "50"])),
  };
}
