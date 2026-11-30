/**
 * cook — launching coins (config namespace "cook").
 *
 *   Routes      none / gmgn   gmgn-cli cooking create from the trading wallet (trench.liveWallet),
 *                             extra trading wallets as --buy-wallets / --snip-buy-wallets
 *               seed          the vault's own wallets through PumpPortal + Jito (./seed, built
 *                             by another part of Aether and loaded lazily; optional)
 *   Safety      nothing real is sent unless the owner armed launching on the Mac
 *               (cook.arm, "ARM LAUNCH"). Otherwise every launch is a dry run that
 *               builds the exact command or plan and stores it as status "dry_run".
 *               Budgets apply to everyone and count the owner's and the agent's
 *               launches together. A launch that may have gone out is never sent again.
 *   The agent   may draft, check and launch only inside agentLaunch ("off" | "ask" | "auto"),
 *               with an exit plan and inside the budgets. It cannot arm, change the
 *               settings or answer its own proposals.
 *   Posts       are data. A post's words become a name, a ticker and a description only
 *               after strict cleaning (text.js); they never become a flag or an instruction.
 *
 * ctx.services.cook = { status, settings, onPost, tickExits, … } (other modules and tests).
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync, statSync, unlinkSync, existsSync, chmodSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { isMac, isAgent, isRemote } from "../policy.js";
import { COOK_DEFAULTS, DEXES, DEX_IDS, LIMITS, applyPatch, merged, macOnlyTouched, checkExit } from "./settings.js";
import { cleanName, cleanSymbol, cleanDescription, cleanUrl, validName, validSymbol, isAddress, looksLikeInstructions, linksFromPost, mediaUrl, postUrl, fallbackName, repairName, namePrompt, clean } from "./text.js";
import { fetchImage as realFetchImage, fromBase64, checkBytes, EXT, UPLOAD_MAX } from "./image.js";
import { createArgs, searchArgs, orderArgs, tokenInfoArgs, balanceArgs, sellArgs, previewOf, IMAGE_BYTES_MAX } from "./gmgn-args.js";
import { initExitState, dueRules, finished, describeRule } from "./exits.js";

/** Test hooks: the seed route loader, the image fetcher, the clock and the order polling pace. */
const hooks = {
  loadSeed: () => import("./seed/index.js"),
  fetchImage: realFetchImage,
  now: () => Date.now(),
  pollMs: 2000,
  pollFor: 30_000,
  exitEveryMs: 15_000,
  launchTimeoutMs: 90_000,
};
export function _setHooks(h) { Object.assign(hooks, h); }

/** Cost numbers and where they come from (also returned as CostPreview.notes). */
export const FEES = {
  rentSol: 0.02, // estimate: rent for the new mint and curve accounts of a Pump.fun coin (about 0.02 SOL); not read from the chain
  tradeFeePct: 1.25, // Pump.fun curve fee seen on live coins: 0.95% protocol + 0.30% creator (core/test/helpers.js)
};

const MIGRATIONS = [
  "CREATE TABLE cook_drafts (id TEXT PRIMARY KEY, at INTEGER NOT NULL, status TEXT NOT NULL, json TEXT NOT NULL)",
  "CREATE INDEX cook_drafts_at ON cook_drafts(at)",
  "CREATE TABLE cook_launches (id TEXT PRIMARY KEY, at INTEGER NOT NULL, dry INTEGER NOT NULL, status TEXT NOT NULL, json TEXT NOT NULL)",
  "CREATE INDEX cook_launches_at ON cook_launches(at)",
  "CREATE TABLE cook_proposals (id TEXT PRIMARY KEY, at INTEGER NOT NULL, status TEXT NOT NULL, expires_at INTEGER NOT NULL, json TEXT NOT NULL)",
  "CREATE TABLE cook_state (key TEXT PRIMARY KEY, json TEXT NOT NULL)",
];

const OWNER = new Set(["desktop", "cli", "remote"]);
const PANIC = new Set(["desktop", "cli", "remote", "telegram", "voice"]);
const VIA = { desktop: "desktop", cli: "cli", agent: "agent", remote: "remote", telegram: "telegram" };

/**
 * Pure: should the agent consider this post? → null (yes) or the reason it is skipped.
 * s = CookSettings, lastAgentAt = when the agent last drafted from a post.
 */
export function filterPost(post, s, { now = Date.now(), lastAgentAt = 0 } = {}) {
  const f = s.x || {};
  const handle = String(post?.handle || "").toLowerCase();
  const text = String(post?.text || "").toLowerCase();
  if (!post || !post.id || !handle) return "not a post";
  if (f.watches?.length && !f.watches.includes(handle)) return "not a watched account";
  if (f.minFollowers > 0 && !(Number(post.followers) >= f.minFollowers)) return "too few followers";
  if (f.minLikes > 0 && !(Number(post.likes) >= f.minLikes)) return "too few likes";
  if (f.requireImage && !mediaUrl(post)) return "no picture";
  if (f.keywords?.length && !f.keywords.some((k) => text.includes(k))) return "no keyword";
  if (f.blockWords?.some((k) => text.includes(k))) return "a blocked word";
  if (Number(post.at) > 0 && now - Number(post.at) > (f.maxAgeMin || 15) * 60_000) return "too old";
  if (lastAgentAt && now - lastAgentAt < (f.cooldownMin || 0) * 60_000) return "cooling down";
  return null;
}

/** The id of a post from an x.com / twitter.com status link, or "". */
export function postIdFromUrl(u) {
  const m = /^https:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/[A-Za-z0-9_]{1,15}\/status\/(\d{1,25})(?:[/?#]|$)/.exec(String(u || "").trim());
  return m ? m[1] : "";
}

export async function register(ctx) {
  const { rpc, RpcError, db, bus, config, keys, paths } = ctx;
  const log = ctx.log.child ? ctx.log.child("cook") : ctx.log;
  config.define("cook", COOK_DEFAULTS);
  db.migrate("cook", MIGRATIONS);
  const imgDir = join(paths.home, "cook");
  const err = (code, m) => new RpcError(code, m);
  const now = () => hooks.now();

  /* ───────────── who is asking ───────────── */

  const client = (meta) => meta?.client || "internal";
  function owner(meta, what) {
    const c = client(meta);
    if (OWNER.has(c)) return;
    if (c === "agent") throw err("E_FORBIDDEN", `the agent cannot ${what}`);
    if (c === "telegram" || c === "voice") throw err("E_FORBIDDEN", `You cannot ${what} from Telegram or by voice. Use the Aether app on the Mac or your phone.`);
    throw err("E_FORBIDDEN", `${what} needs the owner`);
  }
  function ownerOrAgent(meta, what) { if (isAgent(meta)) return; owner(meta, what); }
  function macOnly(meta, what) {
    if (isMac(meta)) return;
    if (isAgent(meta)) throw err("E_FORBIDDEN", `the agent cannot ${what}`);
    throw err("E_FORBIDDEN", `You can only ${what} on the Mac (the Aether app or the terminal).`);
  }
  /** Defence in depth: the remote module already checks codes; a phone still needs one here. */
  function needOtp(meta) {
    if (isRemote(meta) && meta?.otp !== true) throw err("E_OTP_REQUIRED", "Enter an authenticator code on your phone first.");
  }
  const otpForLive = () => { const r = config.get("remote") || {}; return (r.otp?.forLive ?? r.otpForLive ?? true) !== false; };

  /* ───────────── state ───────────── */

  const settings = () => merged(config.get("cook"));
  const saveSettings = (next) => config.set("cook", next);
  const stateGet = (k, d) => { const r = db.get("SELECT json FROM cook_state WHERE key = ?", k); try { return r ? JSON.parse(r.json) : d; } catch { return d; } };
  const stateSet = (k, v) => db.run("INSERT INTO cook_state (key, json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json", k, JSON.stringify(v));
  const exercised = () => ({ gmgn: !!stateGet("exercised.gmgn", false), seedBundle: !!stateGet("exercised.seed", false) });

  function gmgnWallet() {
    let v = "";
    try { v = ctx.services.vault?.gmgnAddress?.() || ""; } catch { v = ""; }
    if (isAddress(v)) return v;
    const t = config.get("trench")?.liveWallet;
    return isAddress(t) ? t : "";
  }
  const gmgn = () => ctx.services.gmgn || null;
  const gmgnReady = async () => { try { return !!(await gmgn()?.available?.()); } catch { return false; } };
  const llmReady = async () => { try { return !!(await ctx.services.llm?.available?.()); } catch { return false; } };

  let seedMod = undefined;
  async function seedRoute() {
    if (seedMod === undefined) {
      try { const m = await hooks.loadSeed(); seedMod = m?.createSeedRoute ? m.createSeedRoute(ctx) : null; } catch { seedMod = null; }
    }
    return seedMod;
  }

  // Posts as they arrive (they carry media and links), so a draft can be made from one.
  const posts = new Map();
  const offPost = bus.on("x.post", (e) => {
    const p = e?.data;
    if (!p?.id) return;
    posts.set(String(p.id), p);
    if (posts.size > 500) posts.delete(posts.keys().next().value);
    queuePost(p);
  });
  async function findPost(id) {
    if (posts.has(id)) return posts.get(id);
    const x = ctx.services.intel?.x;
    try { const p = await x?.get?.(id); if (p) return p; } catch { /* */ }
    try { const rows = await x?.feed?.({ limit: 300 }); const p = (rows || []).find((r) => String(r.id) === id); if (p) return p; } catch { /* */ }
    return null;
  }

  /* ───────────── storage ───────────── */

  const getDraft = (id) => { const r = db.get("SELECT json FROM cook_drafts WHERE id = ?", String(id || "")); return r ? JSON.parse(r.json) : null; };
  const saveDraft = (d) => { db.run("INSERT INTO cook_drafts (id, at, status, json) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, json = excluded.json", d.id, d.at, d.status, JSON.stringify(d)); bus.emit("cook.draft", d); return d; };
  const getLaunchRaw = (id) => { const r = db.get("SELECT json FROM cook_launches WHERE id = ?", String(id || "")); return r ? JSON.parse(r.json) : null; };
  const saveLaunch = (l) => { db.run("INSERT INTO cook_launches (id, at, dry, status, json) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, json = excluded.json", l.id, l.at, l.dryRun ? 1 : 0, l.status, JSON.stringify(l)); bus.emit("cook.launch", pub(l)); return l; };
  /** The public Launch: internal fields dropped, the exit plan's progress as `exits`. */
  function pub(l) {
    if (!l) return null;
    const { _x, ...out } = l;
    if (_x?.exit) out.exits = _x.exit.rules.map((r) => ({ rule: describeRule(r), done: r.done, ...(r.result ? { result: r.result } : {}) }));
    return out;
  }
  const getProposal = (id) => { const r = db.get("SELECT json FROM cook_proposals WHERE id = ?", String(id || "")); return r ? JSON.parse(r.json) : null; };
  const saveProposal = (p) => { db.run("INSERT INTO cook_proposals (id, at, status, expires_at, json) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, json = excluded.json", p.id, p.at, p.status, p.expiresAt, JSON.stringify(p)); bus.emit("cook.proposal", p); return p; };

  function dayStart(t = now()) { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); }
  /** Today's launches in the mode in force (real while armed, dry runs otherwise): both owner and agent count. */
  function usage(s = settings()) {
    const rows = db.all("SELECT json FROM cook_launches WHERE at >= ? AND dry = ?", dayStart(), s.armed ? 0 : 1).map((r) => JSON.parse(r.json));
    const sol = rows.reduce((a, l) => a + (Number(l.cost?.totalSol) || 0), 0);
    return { launches: rows.length, sol: round(sol), launchesLeft: Math.max(0, s.budgets.launchesPerDay - rows.length), solLeft: round(Math.max(0, s.budgets.solPerDay - sol)) };
  }
  const round = (x, d = 6) => Math.round(x * 10 ** d) / 10 ** d;

  /* ───────────── status ───────────── */

  async function status() {
    const s = settings();
    const wallet = gmgnWallet();
    const [k1, k2] = await Promise.all([keys.hasKey("gmgn"), keys.hasKey("gmgn_private")]);
    const model = await llmReady();
    const missing = [];
    if (!s.enabled) missing.push("Cooking is off. Turn it on to launch coins.");
    if (!k1 || !k2) missing.push("Add both Solana trading keys in the Keys app: the API key and the trading key.");
    if (!wallet) missing.push("Set your trading wallet address on the Mac (Vault app, or attention vault gmgn <address>).");
    if (!s.exit.length) missing.push("Add an exit plan in the launch settings. The agent cannot launch without one.");
    if (!model) missing.push("Add a model key so names and tickers can be suggested. You can still type them yourself.");
    const pending = db.get("SELECT COUNT(*) AS n FROM cook_proposals WHERE status = 'pending'").n;
    return {
      enabled: s.enabled, armed: s.armed, agentLaunch: s.agentLaunch, dexes: DEXES, wallet,
      ready: { gmgnKeys: k1 && k2, wallet: !!wallet, exitPlan: s.exit.length > 0, model, missing },
      today: usage(s), proposals: pending, exercised: exercised(),
    };
  }
  const emitStatus = async () => { try { bus.emit("cook.status", await status()); } catch (e) { log.warn("status:", e.message); } };

  /* ───────────── drafts ───────────── */

  async function activeVaultWallets() {
    try { return (ctx.services.vault?.activeWallets?.() || []).filter((w) => w && isAddress(w.address) && w.role !== "vault" && w.role !== "gmgn").map((w) => w.address); } catch { return []; }
  }
  async function defaultBundle(s) {
    const route = s.bundle.route;
    const wallets = route === "gmgn" ? s.bundle.gmgnWallets.slice(0, LIMITS.gmgnBuyWallets) : route === "seed" ? await activeVaultWallets() : [];
    return { route, wallets, buySolEach: s.bundle.buySolEach, snipe: s.bundle.snipe };
  }

  function storeImage(draftId, bytes, mime) {
    mkdirSync(imgDir, { recursive: true, mode: 0o700 });
    const file = join(imgDir, `${draftId}.${EXT[mime]}`);
    for (const e of Object.values(EXT)) { const f = join(imgDir, `${draftId}.${e}`); if (f !== file && existsSync(f)) try { unlinkSync(f); } catch { /* */ } }
    writeFileSync(file, bytes, { mode: 0o600 });
    chmodSync(file, 0o600);
    return file;
  }
  function dropImage(d) { if (d?.image?.path && d.image.path.startsWith(imgDir)) try { unlinkSync(d.image.path); } catch { /* */ } }

  /** Name, ticker, reason (and a description when asked) from the model, repaired; or the rule without a model. */
  async function nameFor(post, s, answer) {
    let a = answer;
    if (!a && post && clean(post.text)) {
      const llm = ctx.services.llm;
      if (await llmReady()) { try { a = await llm.json({ ...namePrompt(post, { wantDescription: s.description === "model" }), model: "fast", maxTokens: 400, timeoutMs: 25_000 }); } catch { a = null; } }
    }
    if (a) return { ...repairName(a, post), source: "model" };
    return { ...fallbackName(post), description: "", source: "rule" };
  }

  /**
   * Make a draft. post: an XPost (or a pseudo post from free text). answer: a model answer already in hand.
   */
  async function makeDraft({ post = null, by = "owner", answer = null, twitterOnly = "" } = {}) {
    const s = settings();
    const d = {
      id: randomUUID(), at: now(), by, name: "", symbol: "", description: "", dex: s.dex,
      buySol: s.buySol, exit: structuredClone(s.exit), bundle: await defaultBundle(s), status: "draft",
    };
    const notes = [];
    if (post) {
      const url = postUrl(post);
      if (url) d.post = { id: String(post.id), handle: String(post.handle || "").slice(0, 15), url, text: String(post.text || "").slice(0, 2000) };
      const n = await nameFor(post, s, answer);
      d.name = n.name; d.symbol = n.symbol;
      if (n.why) d.why = n.why;
      if (!n.name || !n.symbol) notes.push("No name or ticker could be found in the post. Type them in.");
      if (s.description === "post") d.description = cleanDescription(String(post.text || "").replace(/https?:\/\/t\.co\/\S+/g, " "));
      else if (s.description === "model") d.description = n.description || "";
      const links = linksFromPost(post);
      if (links.twitter) d.twitter = links.twitter;
      d.website = links.website || s.defaults.website || undefined;
      d.telegram = links.telegram || s.defaults.telegram || undefined;
      const pic = mediaUrl(post);
      if (pic) {
        try {
          const img = await hooks.fetchImage(pic);
          d.image = { url: pic, path: storeImage(d.id, img.bytes, img.mime), mime: img.mime, bytes: img.bytes.length };
        } catch (e) { notes.push(`The post's picture could not be used: ${String(e.message || e).slice(0, 160)} Add one yourself.`); }
      } else notes.push(post.id ? "The post has no picture. Add one." : "No picture yet. Add one.");
    } else {
      if (twitterOnly) d.twitter = twitterOnly;
      if (s.defaults.website) d.website = s.defaults.website;
      if (s.defaults.telegram) d.telegram = s.defaults.telegram;
    }
    for (const k of ["website", "telegram", "twitter"]) if (!d[k]) delete d[k];
    if (d.symbol || d.name) { try { d.copies = await copyCheck({ symbol: d.symbol, name: d.name, url: d.twitter }); } catch { /* best effort */ } }
    if (notes.length) d.notes = notes;
    return saveDraft(d);
  }

  function editableDraft(id, meta) {
    const d = getDraft(id);
    if (!d) throw err("E_NOT_FOUND", "There is no launch draft with that id.");
    if (isAgent(meta) && d.by !== "agent") throw err("E_FORBIDDEN", "the agent can only change drafts it made itself");
    if (d.status !== "draft") throw err("E_BUSY", d.status === "launched" ? "This draft was already launched." : d.status === "proposed" ? "This draft is waiting for the owner's answer." : "This draft was discarded.");
    return d;
  }

  function checkBundle(patch, d, s) {
    const b = patch;
    if (!b || typeof b !== "object" || Array.isArray(b)) throw err("E_BAD_REQUEST", "bundle must be an object");
    const next = { ...d.bundle };
    if ("route" in b) { if (!["none", "gmgn", "seed"].includes(b.route)) throw err("E_BAD_REQUEST", "bundle.route must be none, gmgn or seed"); next.route = b.route; }
    if ("buySolEach" in b) { if (typeof b.buySolEach !== "number" || !Number.isFinite(b.buySolEach) || b.buySolEach < 0.001 || b.buySolEach > LIMITS.buySol) throw err("E_BAD_REQUEST", `bundle.buySolEach must be from 0.001 to ${LIMITS.buySol} SOL`); next.buySolEach = b.buySolEach; }
    if ("snipe" in b) { if (typeof b.snipe !== "boolean") throw err("E_BAD_REQUEST", "bundle.snipe must be true or false"); next.snipe = b.snipe; }
    if ("wallets" in b) {
      if (!Array.isArray(b.wallets) || b.wallets.length > 20) throw err("E_BAD_REQUEST", "bundle.wallets must be a list of at most 20 addresses");
      for (const w of b.wallets) if (!isAddress(w)) throw err("E_BAD_REQUEST", "every bundle wallet must be a Solana address");
      next.wallets = [...new Set(b.wallets)];
    }
    if (next.route === "none") next.wallets = [];
    if (next.route === "gmgn") { const ok = new Set(s.bundle.gmgnWallets); if (next.wallets.some((w) => !ok.has(w))) throw err("E_FORBIDDEN", "Only the trading-terminal bundle wallets set on the Mac can be used."); }
    return next;
  }

  /* ───────────── copy check ───────────── */

  const copyCache = new Map();
  const ts = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? (n < 1e12 ? n * 1000 : n) : undefined; };
  async function copyCheck({ symbol, name, url } = {}) {
    const sym = symbol ? cleanSymbol(symbol) : "";
    const nm = name ? cleanName(name) : "";
    const link = url ? cleanUrl(url) : "";
    if (!sym && !nm && !link) throw err("E_BAD_REQUEST", "Give a ticker, a name or a post link to check.");
    const key = `${sym}|${nm.toLowerCase()}|${link}`;
    const hit = copyCache.get(key);
    if (hit && now() - hit.checkedAt < 60_000) return hit;
    const found = new Map();
    const sources = [];
    const push = (c) => { if (c.mint && !found.has(c.mint)) found.set(c.mint, c); };
    if (await gmgnReady()) {
      for (const q of [sym, nm].filter(Boolean)) {
        try {
          const r = await gmgn().call(searchArgs(q), { timeoutMs: 15_000 });
          const coins = r?.coins || r?.data?.coins || [];
          for (const c of Array.isArray(coins) ? coins : []) {
            if (c?.chain && c.chain !== "sol") continue;
            const same = (sym && cleanSymbol(c?.symbol) === sym) || (nm && clean(c?.name).toLowerCase() === nm.toLowerCase());
            if (!same || !isAddress(c?.address)) continue;
            push({ mint: c.address, symbol: cleanSymbol(c.symbol).slice(0, 10), name: cleanName(c.name), createdAt: ts(c.creation_timestamp ?? c.open_timestamp ?? c.created_timestamp ?? c.created_at) || 0, ...(Number.isFinite(Number(c.mcp)) ? { mcapUsd: Number(c.mcp) } : {}) });
          }
          if (!sources.includes("Solana search")) sources.push("Solana search");
        } catch (e) { log.warn("copy check search failed:", e.code || e.message); }
      }
    }
    // Coins on Aether's own tape whose X link is this post, or with this ticker.
    try {
      const feed = (await ctx.services.trench?.feed?.({ limit: 200 })) || [];
      const pid = postIdFromUrl(link);
      for (const t of feed) {
        const tw = String(t?.socials?.twitter || "");
        if ((pid && tw.includes(pid)) || (sym && cleanSymbol(t?.symbol) === sym)) push({ mint: t.mint, symbol: cleanSymbol(t.symbol), name: cleanName(t.name), createdAt: t.createdAt || 0, ...(t.mcapUsd ? { mcapUsd: t.mcapUsd } : {}) });
      }
      if (ctx.services.trench) sources.push("the coins Aether is watching");
    } catch { /* */ }
    const ex = [...found.values()].sort((a, b) => (a.createdAt || Infinity) - (b.createdAt || Infinity));
    const first = ex.find((c) => c.createdAt) || ex[0];
    const out = { count: ex.length, ...(first?.createdAt ? { firstAt: first.createdAt } : {}), ...(first ? { firstMint: first.mint } : {}), examples: ex.slice(0, 8), checkedAt: now(), source: sources.join(" + ") || "none: no Solana data key, so only a guess could be made" };
    copyCache.set(key, out);
    if (copyCache.size > 200) copyCache.delete(copyCache.keys().next().value);
    return out;
  }

  /* ───────────── cost ───────────── */

  function seedPlan(d, s, img) {
    return {
      dex: d.dex, name: d.name, symbol: d.symbol, description: d.description || "",
      image: img?.bytes ? { bytes: new Uint8Array(img.bytes), mime: img.mime } : { url: d.image?.url },
      ...(d.twitter ? { twitter: d.twitter } : {}), ...(d.telegram ? { telegram: d.telegram } : {}), ...(d.website ? { website: d.website } : {}),
      buySol: d.buySol, wallets: d.bundle.wallets.map((address) => ({ address, sol: d.bundle.buySolEach })),
      slippagePct: s.slippagePct || 30, priorityFeeSol: s.priorityFeeSol, tipSol: Math.max(0.000001, Number(s.tipSol) || 0), // Jito takes no bundle under 1000 lamports of tip
    };
  }

  async function cost(d, s = settings()) {
    const route = d.bundle?.route || "none";
    if (route === "seed") {
      const r = await seedRoute();
      if (r && r.available?.().ok) {
        try {
          const q = await r.quote(seedPlan(d, s, null));
          const walletSol = (q.perWallet || []).reduce((a, w) => a + (Number(w.has) || 0), 0);
          return { buySol: q.buySol, bundleSol: q.bundleSol, feesSol: q.feesSol, totalSol: q.totalSol, walletSol: round(walletSol), enough: (q.perWallet || []).every((w) => w.enough), notes: ["Numbers from the vault bundle route's own quote.", ...(q.warnings || [])] };
        } catch (e) { log.warn("seed quote failed:", e.message); }
      }
    }
    const n = route === "none" ? 0 : (d.bundle.wallets || []).length;
    const buySol = Number(d.buySol) || 0;
    const bundleSol = round(n * (Number(d.bundle?.buySolEach) || 0));
    const txs = 1 + (route === "gmgn" ? n : route === "seed" ? Math.ceil(n / 4) : 0);
    const feesSol = round(FEES.rentSol + (s.priorityFeeSol + s.tipSol) * txs + (FEES.tradeFeePct / 100) * (buySol + bundleSol));
    const totalSol = round(buySol + bundleSol + feesSol);
    const notes = [
      `Fees are an estimate: about ${FEES.rentSol} SOL of account rent for a new coin, ${s.priorityFeeSol} SOL priority fee and ${s.tipSol} SOL tip per transaction (${txs}), and the launchpad's ${FEES.tradeFeePct}% trading fee on the buys. the market data source's own fee, if any, is not included.`,
    ];
    let walletSol, enough;
    const w = route === "seed" ? (() => { try { return ctx.services.vault?.vaultAddress?.() || ""; } catch { return ""; } })() : gmgnWallet();
    if (w && ctx.services.vault?.solana?.balance) {
      try { walletSol = round(Number(await ctx.services.vault.solana.balance(w))); enough = walletSol >= buySol + feesSol + (route === "seed" ? bundleSol : 0); } catch { walletSol = undefined; }
    }
    if (route === "gmgn" && n) notes.push("The trading-terminal bundle wallets pay for their own buys.");
    return { buySol, bundleSol, feesSol, totalSol, ...(walletSol !== undefined && Number.isFinite(walletSol) ? { walletSol, enough } : {}), notes };
  }

  /* ───────────── requirements, in one place ───────────── */

  /**
   * Everything that must hold before a launch, each with a plain message.
   * → [{ code, message }] (empty when the draft can launch).
   */
  async function problems(d, s, { by, c }) {
    const out = [];
    const add = (code, message) => out.push({ code, message });
    if (!s.enabled) add("E_DISARMED", "Cooking is off. Turn it on first.");
    if (!validName(d.name)) add("E_CONFIG", "The coin needs a name.");
    if (!validSymbol(d.symbol)) add("E_CONFIG", "The coin needs a ticker: 1 to 10 letters or digits.");
    if (!d.image?.path && !d.image?.url) add("E_CONFIG", "The coin needs a picture.");
    if (!DEX_IDS.includes(d.dex)) add("E_CONFIG", "Pick a launchpad: Pump.fun, Bonk or BAGS.");
    const route = d.bundle?.route || "none";
    if (route === "none" || route === "gmgn") {
      if (!gmgnWallet()) add("E_CONFIG", "Set your trading wallet address on the Mac first (Vault app, or attention vault gmgn <address>).");
      if (s.armed && !(await keys.hasKey("gmgn") && await keys.hasKey("gmgn_private"))) add("E_NO_KEY", "Add both Solana trading keys in the Keys app.");
      if (d.image?.path && !d.image?.url && (d.image.bytes || 0) > IMAGE_BYTES_MAX) add("E_CONFIG", `The picture is too large to send to the launch service. Use one under ${Math.floor(IMAGE_BYTES_MAX / 1024)} KB.`);
    }
    if (route === "gmgn") {
      if (!d.bundle.wallets?.length) add("E_CONFIG", "Pick at least one trading-terminal bundle wallet, or launch without a bundle.");
      const ok = new Set(s.bundle.gmgnWallets);
      if ((d.bundle.wallets || []).some((w) => !ok.has(w))) add("E_FORBIDDEN", "Only the trading-terminal bundle wallets set on the Mac can be used.");
    }
    if (route === "seed") {
      const r = await seedRoute();
      if (!r) add("E_NOT_READY", "Launching from the vault wallets is not available in this build.");
      else {
        const a = r.available?.() || { ok: false };
        if (!a.ok) add("E_NOT_READY", a.reason || "The vault bundle route is not ready.");
        if (!r.supports?.(d.dex)) add("E_CONFIG", "Vault bundles launch on Pump.fun only for now.");
      }
      if (!d.bundle.wallets?.length) add("E_CONFIG", "Switch on at least one bundle wallet in the vault, or launch without a bundle.");
    }
    const maxBuy = s.budgets.maxBuySol;
    if (!(d.buySol > 0)) add("E_CONFIG", "Set the first buy.");
    if (d.buySol > maxBuy) add("E_LIMIT", `The first buy of ${d.buySol} SOL is over the limit of ${maxBuy} SOL set on the Mac.`);
    if (route !== "none" && d.bundle.buySolEach > maxBuy) add("E_LIMIT", `The bundle buy of ${d.bundle.buySolEach} SOL per wallet is over the limit of ${maxBuy} SOL.`);
    const u = usage(s);
    if (u.launches + 1 > s.budgets.launchesPerDay) add("E_LIMIT", `Today's limit of ${s.budgets.launchesPerDay} launch${s.budgets.launchesPerDay === 1 ? "" : "es"} is reached${s.armed ? "" : " (dry runs count while launching is not armed)"}.`);
    if (c && u.sol + c.totalSol > s.budgets.solPerDay + 1e-9) add("E_LIMIT", `This launch costs about ${c.totalSol} SOL and only ${u.solLeft} SOL of today's ${s.budgets.solPerDay} SOL is left.`);
    if (by === "agent") {
      if (!d.exit?.length) add("E_CONFIG", "The agent needs an exit plan before it can launch. Add one in the launch settings.");
      if (s.copyCheck.enabled && s.copyCheck.blockAbove > 0 && (d.copies?.count || 0) >= s.copyCheck.blockAbove) add("E_LIMIT", `${d.copies.count} coins already use this post or ticker, which is over the agent's limit of ${s.copyCheck.blockAbove - 1}.`);
    }
    return out;
  }
  function throwFirst(list) { if (list.length) { const e = err(list[0].code, list[0].message); e.problems = list; throw e; } }

  /* ───────────── launching ───────────── */

  let chain = Promise.resolve();
  const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };
  const busy = new Set();

  function imagePayload(d) {
    if (d.image?.path && existsSync(d.image.path) && (d.image.bytes || statSync(d.image.path).size) <= IMAGE_BYTES_MAX) {
      const bytes = readFileSync(d.image.path);
      const { mime } = checkBytes(bytes, d.image.mime, { max: UPLOAD_MAX * 3 });
      return { base64: bytes.toString("base64"), bytes, mime };
    }
    if (d.image?.url) return { url: d.image.url };
    throw err("E_CONFIG", "The coin needs a picture.");
  }

  function notify(kind, title, body) { try { ctx.services.remote?.notify?.({ kind, title, body, tag: "cook" }); } catch { /* */ } }
  function remoteGate(meta, d, s) {
    if (!isRemote(meta)) return;
    if (s.armed && otpForLive()) needOtp(meta);
    if ((d.bundle?.route || "none") !== "none" && d.bundle.wallets?.length) needOtp(meta);
  }

  /**
   * Launch a draft. by: who wanted it ("owner" | "agent"); via: the channel; meta: the caller (rules).
   * Agent: off refuses, ask makes a proposal, auto launches. proposal: set when the owner approved one.
   */
  async function launch(id, meta, { proposal = null } = {}) {
    const d0 = getDraft(id);
    if (!d0) throw err("E_NOT_FOUND", "There is no launch draft with that id.");
    if (isAgent(meta) && d0.by !== "agent") throw err("E_FORBIDDEN", "the agent can only launch drafts it made itself");
    const s0 = settings();
    if (isAgent(meta) && s0.agentLaunch === "off") throw err("E_FORBIDDEN", "The owner has not let the agent launch coins. Agent launching is off.");
    if (busy.has(d0.id)) throw err("E_BUSY", "This draft is being launched right now.");
    busy.add(d0.id);
    try {
      const by = proposal || isAgent(meta) ? "agent" : d0.by === "agent" && client(meta) === "internal" ? "agent" : "owner";
      const via = VIA[client(meta)] || "agent";
      // Checks and the pending ledger row happen in one queue, so two launches cannot both pass the budget.
      const prepared = await serial(async () => {
        const d = getDraft(id);
        const okStatus = proposal ? d.status === "proposed" : d.status === "draft";
        if (!okStatus) throw err("E_BUSY", d.status === "launched" ? "This draft was already launched." : d.status === "proposed" ? "This draft is waiting for the owner's answer." : "This draft cannot be launched now.");
        const s = settings();
        remoteGate(meta, d, s);
        if (by === "agent" && !d.copies && s.copyCheck.enabled) { try { d.copies = await copyCheck({ symbol: d.symbol, name: d.name, url: d.twitter }); } catch { /* */ } }
        const c = await cost(d, s);
        throwFirst(await problems(d, s, { by, c }));
        if (isAgent(meta) && s.agentLaunch === "ask") return { ask: true, d, c };
        const route = d.bundle?.route || "none";
        let wallet = route === "seed" ? (ctx.services.vault?.vaultAddress?.() || "") : gmgnWallet();
        const l = {
          id: randomUUID(), at: now(), by, via, dryRun: !s.armed, status: "pending", dex: d.dex, name: d.name, symbol: d.symbol,
          ...(d.post ? { post: d.post } : {}), ...(d.image ? { image: d.image.url || "picture added by the owner" } : {}),
          wallet, bundle: { route, wallets: route === "none" ? [] : [...d.bundle.wallets], buySolEach: d.bundle.buySolEach },
          exit: structuredClone(d.exit || []), cost: c,
          ledger: { spentSol: 0, soldSol: 0, creatorFeesSol: 0, unclaimedFeesSol: 0, heldSol: 0, pnlSol: 0, updatedAt: now() },
          _x: { draftId: d.id, ...(proposal ? { proposalId: proposal.id } : {}) },
        };
        saveLaunch(l);
        d.status = "launched";
        saveDraft(d);
        return { l, d, s, c };
      });
      if (prepared.ask) return propose(prepared.d, prepared.c);
      return await execute(prepared);
    } finally { busy.delete(d0.id); }
  }

  async function execute({ l, d, s }) {
    const route = l.bundle.route;
    const dry = l.dryRun;
    const sym = "$" + l.symbol;
    const a = ctx.act("launch", "click", `${dry ? "Dry run" : "Launch"} ${sym}`, { target: `launch:${l.id}`, status: "start" });
    try {
      if (route === "seed") await viaSeed(l, d, s);
      else await viaGmgn(l, d, s);
    } catch (e) {
      // Anything that escapes here happened before a send, or the send's outcome is recorded already.
      l.status = l.status === "pending" ? "failed" : l.status;
      l.error = l.error || String(e?.message || e).slice(0, 300);
    }
    // An owner's dry run leaves the draft open, so it can be launched for real once armed.
    if (dry && l.by === "owner") { const dd = getDraft(l._x.draftId); if (dd && dd.status === "launched") { dd.status = "draft"; saveDraft(dd); } }
    if (l.status === "failed" && l._x.notSent && !dry) { const dd = getDraft(l._x.draftId); if (dd && dd.status === "launched") { dd.status = "draft"; saveDraft(dd); } }
    l._x.exit = initExitState(l.exit, l.at);
    if (route !== "seed") for (const r of l._x.exit.rules) if (r.type === "delay" && !dry && l.status !== "failed") { r.done = true; r.result = "placed with the market data source at launch"; }
    if (dry) for (const r of l._x.exit.rules) if (r.type !== "delay") { r.done = true; r.result = "dry run: no market for a coin that was not launched"; }
    if (!dry && l.status !== "failed") l.ledger.spentSol = l.cost.totalSol;
    finishLedger(l);
    saveLaunch(l);
    ctx.act("launch", "click", `${dry ? "Dry run" : "Launch"} ${sym}`, { id: a.id, target: `launch:${l.id}`, status: l.status === "failed" ? "fail" : "done" });
    const what = dry ? `Dry run of ${sym} on ${l.dex}: nothing was sent` : l.status === "live" ? `Launched ${sym} on ${l.dex}` : l.status === "sent" ? `Sent ${sym} to ${l.dex}; waiting to see it land` : `Launch of ${sym} failed: ${l.error || "unknown"}`;
    ctx.think(l.status === "failed" ? "warn" : "act", what, { source: l.by === "agent" ? "trench" : "system", refs: [{ type: "app", id: "launch", label: sym }, ...(l.mint ? [{ type: "token", id: l.mint, label: sym }] : [])], intensity: dry ? 0.4 : 0.9 });
    if (!dry) notify("launch", l.status === "failed" ? "Launch failed" : "Coin launched", l.status === "failed" ? `${sym} did not launch.` : `${sym} ${l.status === "live" ? "is live" : "was sent"}.`);
    await emitStatus();
    return pub(l);
  }

  async function viaGmgn(l, d, s) {
    const img = imagePayload(d);
    const args = createArgs({ draft: d, settings: s, wallet: l.wallet, image: img.base64 ? { base64: img.base64 } : { url: img.url } });
    if (l.dryRun) {
      const missing = [];
      if (!(await keys.hasKey("gmgn")) || !(await keys.hasKey("gmgn_private"))) missing.push("both Solana trading keys");
      l.status = "dry_run";
      l.preview = previewOf(args) + (missing.length ? `\nMissing for a real launch: ${missing.join(", ")}.` : "") + "\nLaunching is not armed, so nothing was sent.";
      return;
    }
    let r;
    try { r = await gmgn().call(args, { timeoutMs: hooks.launchTimeoutMs }); } catch (e) {
      if (e?.code === "E_GMGN_TIMEOUT") { l.status = "sent"; l.error = "The launch service did not answer in time. The launch may have gone out. Check your trading wallet before trying again."; return; }
      l.status = "failed"; l.error = String(e?.message || e).slice(0, 300);
      if (e?.code === "E_NO_KEY" || e?.code === "E_BAD_REQUEST" || /cooling down/.test(l.error)) l._x.notSent = true;
      return;
    }
    if (r?.status === "failed") { l.status = "failed"; l.error = clean(r.error_status || r.error_code || "The launch service refused the launch").slice(0, 300); return; }
    l.status = "sent";
    if (r?.hash) l.sig = String(r.hash).slice(0, 120);
    if (r?.order_id) l._x.orderId = String(r.order_id).slice(0, 100);
    if (r?.report?.output_token && isAddress(r.report.output_token)) { l.mint = r.report.output_token; l.status = "live"; }
    else if (l._x.orderId) await pollOrder(l);
    if (l.status === "live") stateSet("exercised.gmgn", true);
  }

  /** Read the create order until it settles (2 s apart, up to 30 s). Never sends anything. */
  async function pollOrder(l) {
    const until = now() + hooks.pollFor;
    while (now() < until) {
      let o = null;
      try { o = await gmgn().call(orderArgs(l._x.orderId), { timeoutMs: 10_000 }); } catch { o = null; }
      const st = o?.status;
      if (o?.hash && !l.sig) l.sig = String(o.hash).slice(0, 120);
      if ((st === "confirmed" || st === "successful") && isAddress(o?.report?.output_token)) { l.mint = o.report.output_token; l.status = "live"; delete l.error; return; }
      if (st === "failed" || st === "expired") { l.status = "failed"; l.error = clean(`The launch service says the launch ${st}: ${o.error_status || o.error_code || ""}`).slice(0, 300); return; }
      await new Promise((res) => setTimeout(res, hooks.pollMs));
    }
    l.error = "The launch service has not confirmed the launch yet. Refresh it in a minute; it will not be sent again.";
  }

  async function viaSeed(l, d, s) {
    const r = await seedRoute();
    let img = null;
    if (d.image?.path && existsSync(d.image.path)) { const bytes = readFileSync(d.image.path); img = checkBytes(bytes, d.image.mime, { max: UPLOAD_MAX * 3 }); }
    const plan = seedPlan(d, s, img);
    let out;
    try { out = await r.launch(plan, { dryRun: l.dryRun }); } catch (e) { out = { ok: false, error: String(e?.message || e) }; }
    if (l.dryRun) {
      l.status = out?.ok === false && out?.error ? "failed" : "dry_run";
      if (out?.error) l.error = String(out.error).slice(0, 300);
      l.preview = (typeof out?.preview === "string" ? out.preview.slice(0, 8000) : `Vault bundle on ${d.dex}: ${plan.wallets.length} wallet(s), first buy ${plan.buySol} SOL.`) + "\nLaunching is not armed, so nothing was sent.";
      return;
    }
    const sigs = Array.isArray(out?.signatures) ? out.signatures.filter((x) => typeof x === "string") : [];
    // The route reports each wallet as landed, sent, failed or not_sent; the coin exists once the first bundle landed.
    const landed = Array.isArray(out?.wallets) && out.wallets.some((w) => w?.status === "landed");
    if (sigs.length) {
      l.status = landed || out?.confirmed === true ? "live" : "sent";
      if (isAddress(out?.mint)) l.mint = out.mint;
      if (isAddress(out?.creator)) l.wallet = out.creator;
      l.sig = sigs[0];
      l._x.bundleIds = (out.bundleIds || []).slice(0, 10);
      if (Array.isArray(out.wallets)) l.bundle.wallets = out.wallets.filter((w) => w?.status === "landed" || w?.status === "sent").map((w) => w.address).filter((a) => isAddress(a) && a !== l.wallet);
      if (out?.error || !out?.ok) l.error = String(out?.error || "Part of the launch may not have gone through.").slice(0, 300) + " It will not be sent again. Check the vault wallets.";
      // "Used with real money" only once something is known to have landed, not merely been sent.
      if (landed || r.exercised?.() === true) stateSet("exercised.seed", true);
    } else if (out?.ok) {
      l.status = "sent";
      if (isAddress(out.mint)) l.mint = out.mint;
      l.error = "The vault route reported no signatures. Check the vault wallets; it will not be sent again.";
    } else {
      l.status = "failed";
      l.error = String(out?.error || "The vault bundle route did not launch.").slice(0, 300);
    }
  }

  function finishLedger(l) {
    const g = l.ledger;
    g.pnlSol = round(g.soldSol + g.creatorFeesSol + g.heldSol - g.spentSol);
    g.updatedAt = now();
  }

  /* ───────────── ask first ───────────── */

  function pendingLaunch(p) {
    const d = p.draft;
    return {
      id: p.id, at: p.at, by: "agent", via: "agent", dryRun: !settings().armed, status: "pending", dex: d.dex, name: d.name, symbol: d.symbol,
      ...(d.post ? { post: d.post } : {}), wallet: d.bundle.route === "seed" ? "" : gmgnWallet(), bundle: { route: d.bundle.route, wallets: d.bundle.wallets, buySolEach: d.bundle.buySolEach },
      exit: d.exit, cost: p.cost, ledger: { spentSol: 0, soldSol: 0, creatorFeesSol: 0, unclaimedFeesSol: 0, heldSol: 0, pnlSol: 0, updatedAt: p.at },
      proposalId: p.id, preview: "Waiting for the owner to approve or skip this launch.",
    };
  }
  function propose(d, c, reason) {
    const s = settings();
    d.status = "proposed";
    saveDraft(d);
    const { notes, ...cleanCost } = c;
    const p = { id: randomUUID(), at: now(), draft: d, cost: cleanCost, reason: clean(reason || d.why || `A coin from @${d.post?.handle || "a post"}`).slice(0, 200), expiresAt: now() + s.proposalMin * 60_000, status: "pending" };
    saveProposal(p);
    notify("approval", "Launch waiting", `The agent wants to launch $${d.symbol}.`);
    ctx.think("decide", `Asking the owner before launching $${d.symbol}`, { source: "trench", refs: [{ type: "app", id: "launch", label: "$" + d.symbol }], intensity: 0.7 });
    ctx.act("launch", "open", `Proposal: $${d.symbol}`, { target: `proposal:${p.id}` });
    emitStatus();
    return pendingLaunch(p);
  }
  function expireProposals(all = false) {
    const rows = db.all("SELECT json FROM cook_proposals WHERE status = 'pending'").map((r) => JSON.parse(r.json));
    let n = 0;
    for (const p of rows) {
      if (!all && p.expiresAt > now()) continue;
      p.status = "expired"; saveProposal(p); n++;
      const d = getDraft(p.draft.id); if (d && d.status === "proposed") { d.status = "discarded"; saveDraft(d); dropImage(d); }
    }
    if (n) emitStatus();
    return n;
  }

  /* ───────────── the agent watching posts ───────────── */

  let postChain = Promise.resolve();
  const seenPosts = new Set();
  function queuePost(p) { postChain = postChain.then(() => onPost(p)).catch((e) => log.warn("post:", e.message)); return postChain; }
  async function onPost(post) {
    const s = settings();
    if (!s.enabled || s.agentLaunch === "off") return null;
    const id = String(post?.id || "");
    if (!id || seenPosts.has(id)) return null;
    const skip = filterPost(post, s, { now: now(), lastAgentAt: stateGet("agent.lastAt", 0) });
    if (skip) return null;
    seenPosts.add(id); if (seenPosts.size > 2000) seenPosts.delete(seenPosts.values().next().value);
    const sym = "@" + String(post.handle).slice(0, 15);
    const ref = { type: "post", id, label: sym };
    if (!(await llmReady())) { ctx.think("warn", `${sym}'s post passed the launch filters, but there is no model to judge it`, { source: "intel", refs: [ref], intensity: 0.4 }); return null; }
    ctx.think("observe", `${sym}'s post passed the launch filters; asking whether it is worth a coin`, { source: "intel", refs: [ref], intensity: 0.5 });
    let ans = null;
    try { ans = await ctx.services.llm.json({ ...namePrompt(post, { judge: true, wantDescription: s.description === "model" }), model: "fast", maxTokens: 400, timeoutMs: 25_000 }); } catch { ans = null; }
    if (!ans || ans.worth !== true) { ctx.think("think", `Not launching from ${sym}: ${clean(ans?.reason || "the model said no").slice(0, 140)}`, { source: "intel", refs: [ref], intensity: 0.3 }); return null; }
    stateSet("agent.lastAt", now());
    const d = await makeDraft({ post, by: "agent", answer: ans });
    ctx.act("launch", "open", `Draft $${d.symbol || "?"} from ${sym}`, { target: `post:${id}` });
    try {
      return await launch(d.id, { client: "agent" });
    } catch (e) {
      ctx.think("warn", `Did not launch $${d.symbol || "?"}: ${String(e.message).slice(0, 160)}`, { source: "trench", refs: [ref], intensity: 0.5 });
      return null;
    }
  }

  /* ───────────── exit plans, ledger, selling ───────────── */

  async function priceOf(mint) {
    if (!(await gmgnReady())) return null;
    try { const r = await gmgn().call(tokenInfoArgs(mint), { timeoutMs: 15_000 }); const p = Number(r?.price?.price ?? r?.price); return Number.isFinite(p) && p > 0 ? p : null; } catch { return null; }
  }
  const solUsd = () => { const v = Number(ctx.services.trench?._market?.solUsd); return Number.isFinite(v) && v > 0 ? v : null; };

  /** Sell pct% of what this launch holds. → { ok, soldSol, error } */
  async function sellLaunch(l, pct, s = settings()) {
    if (l.dryRun) return { ok: true, soldSol: 0, note: "dry run: nothing is held" };
    if (!s.armed) return { ok: false, error: "launching is not armed, so nothing was sold" };
    if (!l.mint) return { ok: false, error: "the coin's address is not known yet" };
    if (l.bundle.route === "seed") {
      const r = await seedRoute();
      if (!r) return { ok: false, error: "the vault bundle route is not available" };
      let out;
      try { out = await r.sell({ mint: l.mint, wallets: [l.wallet, ...l.bundle.wallets], pct, dryRun: false }); } catch (e) { return { ok: false, error: String(e?.message || e).slice(0, 200) }; }
      const sold = (out?.results || []).reduce((a, x) => a + (Number(x.soldSol) || 0), 0);
      const errs = (out?.results || []).filter((x) => x.error).map((x) => x.error);
      return { ok: !!out?.ok, soldSol: sold, error: errs[0] };
    }
    try {
      const r = await gmgn().call(sellArgs({ wallet: l.wallet, mint: l.mint, pct, settings: s }), { timeoutMs: 30_000 });
      let rep = r?.report;
      if (!rep && r?.order_id) {
        for (let i = 0; i < 10 && !rep; i++) {
          await new Promise((res) => setTimeout(res, hooks.pollMs));
          const o = await gmgn().call(orderArgs(r.order_id), { timeoutMs: 10_000 }).catch(() => null);
          if (o?.status === "failed" || o?.status === "expired") return { ok: false, error: `the sell ${o.status}` };
          rep = o?.report;
        }
      }
      return { ok: true, soldSol: rep ? Number(rep.output_amount) / 1e9 || 0 : 0 };
    } catch (e) { return { ok: false, error: String(e.message || e).slice(0, 200) }; }
  }

  let exitRunning = false;
  async function tickExits() {
    if (exitRunning) return 0;
    exitRunning = true;
    let fired = 0;
    try {
      const s = settings();
      const rows = db.all("SELECT json FROM cook_launches WHERE at >= ? AND status IN ('live','sent','dry_run')", now() - 30 * 86_400_000).map((r) => JSON.parse(r.json));
      for (const l of rows) {
        const st = l._x?.exit;
        if (!st || finished(st)) continue;
        let price = null;
        if (!l.dryRun && l.mint && st.rules.some((r) => !r.done && r.type !== "delay")) {
          price = await priceOf(l.mint);
          if (price && !st.entry) st.entry = price;
        }
        const due = dueRules(st, { now: now(), price });
        let changed = !!price && st.entry === price;
        for (const i of due) {
          const r = st.rules[i];
          if (l.dryRun) { r.done = true; r.firedAt = now(); r.result = `dry run: would have sold ${r.sellPct}%`; changed = true; fired++; continue; }
          if (!l.mint) continue;
          const out = await sellLaunch(l, r.sellPct, s);
          if (out.ok) { r.done = true; r.firedAt = now(); r.result = `sold ${r.sellPct}%`; l.ledger.soldSol = round(l.ledger.soldSol + (out.soldSol || 0)); fired++; changed = true; ctx.think("act", `Exit plan: sold ${r.sellPct}% of $${l.symbol} (${describeRule(r)})`, { source: "trench", refs: [{ type: "token", id: l.mint, label: "$" + l.symbol }], intensity: 0.7 }); }
          else if (r.result !== `not sold: ${out.error}`) { r.result = `not sold: ${out.error}`; changed = true; ctx.think("warn", `Exit plan for $${l.symbol}: ${out.error}`, { source: "trench", refs: [{ type: "token", id: l.mint, label: "$" + l.symbol }], intensity: 0.6 }); }
        }
        if (changed) { finishLedger(l); saveLaunch(l); }
      }
    } finally { exitRunning = false; }
    return fired;
  }

  async function refreshOne(l) {
    if (l.dryRun) return l;
    if (l.status === "sent" && l._x?.orderId && !l.mint && (await gmgnReady())) { await pollOrder(l); if (l.status === "live") stateSet("exercised.gmgn", true); }
    if (!l.mint) { finishLedger(l); return saveLaunch(l); }
    const price = await priceOf(l.mint);
    const sUsd = solUsd();
    let tokens = null;
    if (l.bundle.route === "seed") {
      const r = await seedRoute();
      try { const h = await r?.holdings?.({ mint: l.mint, wallets: [l.wallet, ...l.bundle.wallets] }); if (Array.isArray(h)) tokens = h.reduce((a, x) => a + (Number(x.tokens) || 0), 0); } catch { /* */ }
    } else if (await gmgnReady()) {
      try { const b = await gmgn().call(balanceArgs(l.wallet, l.mint), { timeoutMs: 15_000 }); const v = Number(b?.balance ?? b?.amount ?? b?.ui_amount ?? b?.token_amount); if (Number.isFinite(v)) tokens = v; } catch { /* */ }
    }
    if (tokens !== null && price && sUsd) l.ledger.heldSol = round((tokens * price) / sUsd);
    else if (tokens === 0) l.ledger.heldSol = 0;
    finishLedger(l);
    return saveLaunch(l);
  }

  /* ───────────── panic ───────────── */

  async function panic(meta) {
    const errors = [];
    let stopped = false, closed = 0, sold = 0;
    const s = settings();
    saveSettings({ ...s, enabled: false, agentLaunch: "off" });
    expireProposals(true);
    ctx.think("warn", "Panic: cooking off, agent launching off, the trader stopping and everything being sold", { source: "system", intensity: 1 });
    try { if (rpc.has("trench.stop")) { await rpc.call("trench.stop", {}, meta); stopped = true; } } catch (e) { errors.push(`The trader did not stop: ${String(e.message).slice(0, 120)}`); }
    try {
      if (rpc.has("trade.positions")) {
        const open = (await rpc.call("trade.positions", { status: "open", limit: 500 }, meta)) || [];
        for (const p of open) {
          try { await rpc.call("trade.close", { id: p.id, pct: 100 }, meta); closed++; } catch (e) { errors.push(`$${clean(p.symbol).slice(0, 12) || "?"} was not closed: ${String(e.message).slice(0, 120)}`); }
        }
      }
    } catch (e) { errors.push(`Open positions could not be read: ${String(e.message).slice(0, 120)}`); }
    const held = db.all("SELECT json FROM cook_launches WHERE status IN ('live','sent','dry_run') AND at >= ?", now() - 30 * 86_400_000).map((r) => JSON.parse(r.json));
    for (const l of held) {
      const st = l._x?.exit;
      if (l.dryRun) { if (st && !finished(st)) { for (const r of st.rules) if (!r.done) { r.done = true; r.result = "dry run: closed by panic"; } saveLaunch(l); } continue; }
      if (!l.mint || l._x?.panicSold) continue;
      const out = await sellLaunch(l, 100, settings());
      if (out.ok) { sold++; l.ledger.soldSol = round(l.ledger.soldSol + (out.soldSol || 0)); l._x.panicSold = true; if (st) for (const r of st.rules) if (!r.done) { r.done = true; r.result = "sold by panic"; } finishLedger(l); saveLaunch(l); }
      else errors.push(`$${l.symbol} was not sold: ${out.error}`);
    }
    await emitStatus();
    notify("error", "Panic", `Stopped. ${closed} position(s) closed, ${sold} coin(s) sold${errors.length ? `, ${errors.length} problem(s)` : ""}.`);
    return { stopped, closed, sold, errors };
  }

  /* ───────────── RPC ───────────── */

  const P = (p) => (p && typeof p === "object" ? p : {});
  const idOf = (p) => { const id = P(p).id ?? P(p).draftId; if (typeof id !== "string" || !id || id.length > 80) throw err("E_BAD_REQUEST", "id required"); return id; };

  rpc.handle("cook.status", () => status());
  rpc.handle("cook.settings.get", () => settings());
  rpc.handle("cook.settings.set", async (p, meta) => {
    const c = client(meta);
    if (c === "agent") throw err("E_FORBIDDEN", "the agent cannot change the launch settings");
    if (!OWNER.has(c)) throw err("E_FORBIDDEN", c === "telegram" || c === "voice" ? "Launch settings cannot be changed from Telegram or by voice. Use panic to stop everything." : "launch settings need the owner");
    const patch = P(p).patch;
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw err("E_BAD_REQUEST", "patch must be an object");
    if ("armed" in patch) throw err("E_FORBIDDEN", "Real launches are switched on with cook.arm on the Mac, not in settings.");
    if (!isMac(meta)) {
      const mac = macOnlyTouched(patch);
      if (mac.length) throw err("E_FORBIDDEN", `${mac.join(", ")} can only be changed on the Mac.`);
      if ("bundle" in patch) needOtp(meta);
    }
    const next = applyPatch(RpcError, settings(), patch);
    saveSettings(next);
    if (patch.agentLaunch === "off") ctx.think("decide", "Agent launching is off", { source: "system", intensity: 0.4 });
    await emitStatus();
    return settings();
  });
  rpc.handle("cook.arm", async (p, meta) => {
    macOnly(meta, "switch real launches on or off");
    const on = P(p).on;
    if (typeof on !== "boolean") throw err("E_BAD_REQUEST", "on must be true or false");
    const s = settings();
    if (on && !s.armed) {
      if (P(p).confirm !== "ARM LAUNCH") throw err("E_FORBIDDEN", 'Real launches need you to type the phrase "ARM LAUNCH".');
      if (!(await keys.hasKey("gmgn")) || !(await keys.hasKey("gmgn_private"))) throw err("E_NO_KEY", "Real launches need both Solana trading keys in the Keys app.");
      if (!gmgnWallet()) throw err("E_CONFIG", "Set your trading wallet address on the Mac first.");
    }
    if (on !== s.armed) {
      saveSettings({ ...s, armed: on });
      ctx.think(on ? "warn" : "decide", on ? "Launching armed: launches now spend real SOL" : "Launching disarmed: every launch is a dry run", { source: "system", intensity: on ? 1 : 0.5 });
    }
    await emitStatus();
    return status();
  });

  rpc.handle("cook.draft", async (p, meta) => {
    ownerOrAgent(meta, "make a launch draft");
    p = P(p);
    const by = isAgent(meta) ? "agent" : "owner";
    let postId = p.postId !== undefined ? String(p.postId) : "";
    if (postId && !/^\d{1,25}$/.test(postId)) throw err("E_BAD_REQUEST", "postId must be the post's number");
    let twitterOnly = "";
    if (p.url !== undefined) {
      const id = postIdFromUrl(p.url);
      if (!id) throw err("E_BAD_REQUEST", "That is not a link to a post on X.");
      postId = postId || id;
      twitterOnly = cleanUrl(String(p.url).split("?")[0]).replace("://twitter.com/", "://x.com/");
    }
    if (postId) {
      const post = await findPost(postId);
      if (post) return makeDraft({ post, by });
      if (!twitterOnly) throw err("E_NOT_FOUND", "That post is not in Aether's X feed. Open it from the X app, or paste its text.");
      return makeDraft({ by, twitterOnly });
    }
    if (p.text !== undefined) {
      if (typeof p.text !== "string" || p.text.length > 4000) throw err("E_BAD_REQUEST", "text must be at most 4000 characters");
      if (!clean(p.text)) return makeDraft({ by });
      return makeDraft({ post: { id: "", handle: "", text: p.text, links: [], media: [] }, by });
    }
    return makeDraft({ by });
  });
  rpc.handle("cook.draft.get", (p) => getDraft(idOf(p)));
  rpc.handle("cook.drafts", (p) => {
    const lim = Math.max(1, Math.min(200, Number(P(p).limit) || 30));
    return db.all("SELECT json FROM cook_drafts WHERE status IN ('draft','proposed') ORDER BY at DESC LIMIT ?", lim).map((r) => JSON.parse(r.json));
  });
  rpc.handle("cook.draft.update", async (p, meta) => {
    ownerOrAgent(meta, "change a launch draft");
    const d = editableDraft(idOf(p), meta);
    const patch = P(p).patch;
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw err("E_BAD_REQUEST", "patch must be an object");
    const s = settings();
    for (const [k, v] of Object.entries(patch)) {
      switch (k) {
        case "name": { const n = cleanName(v); if (typeof v !== "string" || !n) throw err("E_BAD_REQUEST", "The name must be 1 to 32 plain characters."); if (looksLikeInstructions(v)) throw err("E_BAD_REQUEST", "The name reads like instructions to a program. Pick another."); d.name = n; break; }
        case "symbol": { const t = cleanSymbol(v); if (typeof v !== "string" || !t || String(v).replace(/^\$/, "").trim().length > 10) throw err("E_BAD_REQUEST", "The ticker must be 1 to 10 letters A to Z or digits."); d.symbol = t; break; }
        case "description": { if (typeof v !== "string" || v.length > 2000) throw err("E_BAD_REQUEST", "The description must be text."); if (looksLikeInstructions(v)) throw err("E_BAD_REQUEST", "The description reads like instructions to a program. Reword it."); d.description = cleanDescription(v); break; }
        case "twitter": case "website": case "telegram": {
          if (typeof v !== "string") throw err("E_BAD_REQUEST", `${k} must be a link or empty`);
          if (!v) { delete d[k]; break; }
          const u = cleanUrl(v);
          if (!u) throw err("E_BAD_REQUEST", `The ${k} link must be an https link of at most 300 characters.`);
          if (k === "twitter" && !/^https:\/\/(www\.)?(x|twitter)\.com\//.test(u)) throw err("E_BAD_REQUEST", "The X link must be on x.com.");
          if (k === "telegram" && !/^https:\/\/(t\.me|telegram\.me)\//.test(u)) throw err("E_BAD_REQUEST", "The Telegram link must be a t.me link.");
          d[k] = u; break;
        }
        case "dex": if (!DEX_IDS.includes(v)) throw err("E_BAD_REQUEST", "The launchpad must be pump, bonk or bags."); d.dex = v; break;
        case "buySol": if (typeof v !== "number" || !Number.isFinite(v) || v < 0.001 || v > LIMITS.buySol) throw err("E_BAD_REQUEST", `The first buy must be from 0.001 to ${LIMITS.buySol} SOL.`); d.buySol = v; break;
        case "exit": d.exit = checkExit(RpcError, v); break;
        case "bundle":
          if (isAgent(meta)) throw err("E_FORBIDDEN", "the agent cannot choose bundle wallets; the owner sets them");
          needOtp(meta);
          d.bundle = checkBundle(v, d, s); break;
        default: throw err("E_BAD_REQUEST", `${String(k).slice(0, 30)} cannot be changed on a draft`);
      }
    }
    if ("name" in patch || "symbol" in patch || "twitter" in patch) { try { d.copies = await copyCheck({ symbol: d.symbol, name: d.name, url: d.twitter }); } catch { /* */ } }
    return saveDraft(d);
  });
  rpc.handle("cook.draft.image", async (p, meta) => {
    ownerOrAgent(meta, "change a coin's picture");
    const d = editableDraft(idOf(p), meta);
    p = P(p);
    if (isAgent(meta) && (p.base64 !== undefined || p.path !== undefined)) throw err("E_FORBIDDEN", "the agent can only give a picture as an https link");
    let img = null, url;
    try {
      if (p.path !== undefined) {
        macOnly(meta, "use a picture file from the Mac");
        const file = resolvePath(String(p.path));
        let st; try { st = statSync(file); } catch { throw err("E_NOT_FOUND", "That file was not found."); }
        if (!st.isFile()) throw err("E_BAD_REQUEST", "That is not a file.");
        if (st.size > UPLOAD_MAX) throw err("E_BAD_REQUEST", "The picture is too large. Use one under 2 MB.");
        img = checkBytes(readFileSync(file), null);
      } else if (p.base64 !== undefined) img = fromBase64(p.base64, p.mime);
      else if (p.url !== undefined) { url = cleanUrl(p.url); if (!url) throw err("E_BAD_REQUEST", "The picture link must be an https link."); img = await hooks.fetchImage(url); }
    } catch (e) { if (e instanceof RpcError) throw e; throw err("E_BAD_REQUEST", String(e.message || e)); }
    dropImage(d);
    if (img) d.image = { ...(url ? { url } : {}), path: storeImage(d.id, img.bytes, img.mime), mime: img.mime, bytes: img.bytes.length };
    else delete d.image;
    if (d.notes) { d.notes = d.notes.filter((n) => !/picture/i.test(n)); if (!d.notes.length) delete d.notes; }
    return saveDraft(d);
  });
  rpc.handle("cook.draft.discard", (p, meta) => {
    ownerOrAgent(meta, "discard a launch draft");
    const d = editableDraft(idOf(p), meta);
    d.status = "discarded"; dropImage(d); delete d.image;
    saveDraft(d);
    return { ok: true };
  });
  rpc.handle("cook.check", (p) => {
    p = P(p);
    for (const k of ["symbol", "name", "url"]) if (p[k] !== undefined && (typeof p[k] !== "string" || p[k].length > 300)) throw err("E_BAD_REQUEST", `${k} must be short text`);
    return copyCheck(p);
  });
  rpc.handle("cook.cost", async (p) => { const d = getDraft(idOf(p)); if (!d) throw err("E_NOT_FOUND", "There is no launch draft with that id."); return cost(d); });
  rpc.handle("cook.launch", async (p, meta) => {
    const c = client(meta);
    if (c === "telegram" || c === "voice") throw err("E_FORBIDDEN", "Coins cannot be launched from Telegram or by voice. Use the Aether app on the Mac or your phone.");
    if (c !== "agent" && !OWNER.has(c)) throw err("E_FORBIDDEN", "launching needs the owner or the agent");
    return launch(idOf(p), meta);
  });
  rpc.handle("cook.launches", (p) => {
    const lim = Math.max(1, Math.min(200, Number(P(p).limit) || 50)), off = Math.max(0, Number(P(p).offset) || 0);
    return db.all("SELECT json FROM cook_launches ORDER BY at DESC LIMIT ? OFFSET ?", lim, off).map((r) => pub(JSON.parse(r.json)));
  });
  rpc.handle("cook.get", (p) => pub(getLaunchRaw(idOf(p))));
  rpc.handle("cook.refresh", async (p) => {
    const id = P(p).id;
    const rows = id ? [getLaunchRaw(String(id))].filter(Boolean) : db.all("SELECT json FROM cook_launches WHERE at >= ? AND dry = 0 ORDER BY at DESC LIMIT 20", now() - 7 * 86_400_000).map((r) => JSON.parse(r.json));
    if (id && !rows.length) throw err("E_NOT_FOUND", "There is no launch with that id.");
    const out = [];
    for (const l of rows) out.push(pub(await refreshOne(l)));
    return out;
  });
  rpc.handle("cook.claim", async (p, meta) => {
    owner(meta, "collect creator fees");
    const l = getLaunchRaw(idOf(p));
    if (!l) throw err("E_NOT_FOUND", "There is no launch with that id.");
    if (l.dryRun) throw err("E_BAD_REQUEST", "This was a dry run. There are no fees to collect.");
    const s = settings();
    if (isRemote(meta) && s.armed && otpForLive()) needOtp(meta);
    if (l.bundle.route !== "seed") throw err("E_UPSTREAM", "The launch service has no command to collect creator fees. Collect them on the launchpad's site with your trading wallet.");
    const r = await seedRoute();
    if (!r) throw err("E_NOT_READY", "The vault bundle route is not available in this build.");
    let out;
    try { out = await r.claimFees({ dryRun: !s.armed }); } catch (e) { throw err("E_UPSTREAM", String(e?.message || e).slice(0, 200)); }
    if (!out?.ok) throw err("E_UPSTREAM", String(out?.error || "The creator fees could not be collected.").slice(0, 200));
    if (!out.dryRun && Number(out.sol) > 0) l.ledger.creatorFeesSol = round(l.ledger.creatorFeesSol + Number(out.sol));
    l._x.lastClaim = { at: now(), dryRun: !!out.dryRun, ...(out.signature ? { sig: String(out.signature).slice(0, 120) } : {}) };
    finishLedger(l);
    return pub(saveLaunch(l));
  });
  rpc.handle("cook.sweep", async (p, meta) => {
    owner(meta, "sweep bundle wallets");
    needOtp(meta);
    const l = getLaunchRaw(idOf(p));
    if (!l) throw err("E_NOT_FOUND", "There is no launch with that id.");
    if (l.bundle.route !== "seed") throw err("E_BAD_REQUEST", "Only coins launched from the vault wallets can be swept. trading-terminal bundle wallets are sold in your trading terminal.");
    const s = settings();
    const r = await seedRoute();
    if (!r) throw err("E_NOT_READY", "The vault bundle route is not available in this build.");
    const wallets = l.bundle.wallets.filter((w) => w !== l.wallet);
    let soldSol = 0; const errors = [];
    if (l.mint && !l.dryRun) {
      let out = null;
      try { out = await r.sell({ mint: l.mint, wallets, pct: 100, dryRun: !s.armed }); } catch (e) { errors.push(`The bundle wallets did not sell: ${String(e?.message || e).slice(0, 160)}`); }
      for (const x of out?.results || []) { soldSol += Number(x.soldSol) || 0; if (x.error) errors.push(x.error); }
    }
    if (!l.dryRun && s.armed) l.ledger.soldSol = round(l.ledger.soldSol + soldSol);
    let moved = null;
    try { moved = await rpc.call("vault.sweep", { wallets }, meta); } catch (e) { errors.push(`The SOL was not swept back: ${String(e.message).slice(0, 160)}`); }
    l._x.lastSweep = { at: now(), dryRun: !s.armed || l.dryRun, moved: Array.isArray(moved) ? moved.length : 0, errors };
    finishLedger(l);
    saveLaunch(l);
    return { ...pub(l), ...(errors.length ? { error: errors.join(" ") } : {}) };
  });
  rpc.handle("cook.proposals", (p) => {
    expireProposals();
    const st = P(p).status || "pending";
    const rows = st === "all" ? db.all("SELECT json FROM cook_proposals ORDER BY at DESC LIMIT 100") : db.all("SELECT json FROM cook_proposals WHERE status = ? ORDER BY at DESC LIMIT 100", String(st));
    return rows.map((r) => JSON.parse(r.json));
  });
  rpc.handle("cook.decide", async (p, meta) => {
    if (isAgent(meta)) throw err("E_FORBIDDEN", "the agent cannot answer its own launch proposals");
    owner(meta, "answer a launch proposal");
    p = P(p);
    if (typeof p.approve !== "boolean") throw err("E_BAD_REQUEST", "approve must be true or false");
    expireProposals();
    const pr = getProposal(idOf(p));
    if (!pr) throw err("E_NOT_FOUND", "There is no launch proposal with that id.");
    if (pr.status !== "pending") throw err("E_BUSY", `This proposal was already ${pr.status}.`);
    if (!p.approve) {
      pr.status = "skipped"; saveProposal(pr);
      const d = getDraft(pr.draft.id); if (d) { d.status = "discarded"; saveDraft(d); dropImage(d); }
      ctx.think("decide", `The owner skipped $${pr.draft.symbol}`, { source: "system", intensity: 0.4 });
      await emitStatus();
      return pr;
    }
    const d = getDraft(pr.draft.id);
    if (isRemote(meta) && d?.bundle?.route !== "none" && d?.bundle?.wallets?.length) needOtp(meta);
    pr.status = "approved"; saveProposal(pr);
    try {
      const l = await launch(pr.draft.id, meta, { proposal: pr });
      pr.launchId = l.id;
    } catch (e) {
      pr.error = String(e.message || e).slice(0, 300);
      const dd = getDraft(pr.draft.id); if (dd && dd.status === "proposed") { dd.status = "discarded"; saveDraft(dd); }
    }
    saveProposal(pr);
    await emitStatus();
    return pr;
  });
  rpc.handle("cook.panic", async (p, meta) => {
    const c = client(meta);
    if (!PANIC.has(c)) throw err("E_FORBIDDEN", c === "agent" ? "the agent cannot press panic; the owner can, from anywhere" : "panic needs the owner");
    return panic(meta);
  });

  ctx.services.cook = {
    status, settings, onPost: (p) => queuePost(p), tickExits, expireProposals, copyCheck,
    draft: (o) => makeDraft(o), launches: () => db.all("SELECT json FROM cook_launches ORDER BY at DESC LIMIT 50").map((r) => pub(JSON.parse(r.json))),
  };

  let exitTimer = null, propTimer = null;
  return {
    start() {
      exitTimer = setInterval(() => { tickExits().catch((e) => log.warn("exits:", e.message)); }, hooks.exitEveryMs); exitTimer.unref?.();
      propTimer = setInterval(() => { try { expireProposals(); } catch (e) { log.warn("proposals:", e.message); } }, 30_000); propTimer.unref?.();
    },
    async stop() { clearInterval(exitTimer); clearInterval(propTimer); offPost(); try { await postChain; } catch { /* */ } },
  };
}
