/**
 * settings.js — CookSettings (config namespace "cook"): defaults and the one
 * place a change is checked. ◆ fields are Mac only. `armed` is never set here
 * (cook.arm). Every value is validated: types, ranges, list sizes, lengths.
 */
import { isAddress, cleanUrl, clean } from "./text.js";

export const DEXES = [
  { id: "pump", name: "Pump.fun" },
  { id: "bonk", name: "Bonk" },
  { id: "bags", name: "BAGS" },
];
export const DEX_IDS = DEXES.map((d) => d.id);

export const LIMITS = {
  buySol: 50, // hard ceiling on any single amount, whatever the budgets say
  feeSol: 0.1,
  launchesPerDay: 100,
  solPerDay: 500,
  exitRules: 8,
  listItems: 50,
  wordLen: 40,
  gmgnBuyWallets: 12, // Pump.fun bundle wallets in one create call (the launch skill capability matrix)
  gmgnSnipeWallets: 10, // sniper wallets on pump, bonk and bags
};

export const COOK_DEFAULTS = {
  enabled: false,
  armed: false,
  agentLaunch: "off",
  dex: "pump",
  buySol: 0.1,
  slippagePct: 0,
  priorityFeeSol: 0.0005,
  tipSol: 0.0005,
  antiMev: true,
  description: "post",
  defaults: { website: "", telegram: "" },
  exit: [],
  budgets: { launchesPerDay: 3, solPerDay: 0.5, maxBuySol: 0.2 },
  x: { watches: [], minFollowers: 0, minLikes: 0, requireImage: true, keywords: [], blockWords: [], cooldownMin: 30, maxAgeMin: 15 },
  bundle: { route: "none", buySolEach: 0.05, snipe: false, gmgnWallets: [] },
  copyCheck: { enabled: true, blockAbove: 3 },
  /** Not in CookSettings: how long an ask-first proposal waits for the owner, in minutes. */
  proposalMin: 15,
};

/** Fields only the Mac may change (◆ in the contract), as paths. */
export const MAC_ONLY = ["budgets", "bundle.gmgnWallets"];

const bad = (RpcError, m) => { throw new RpcError("E_BAD_REQUEST", m); };
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const num = (RpcError, v, what, lo, hi) => {
  if (typeof v !== "number" || !Number.isFinite(v) || v < lo || v > hi) bad(RpcError, `${what} must be a number from ${lo} to ${hi}`);
  return v;
};
const int = (RpcError, v, what, lo, hi) => Math.round(num(RpcError, v, what, lo, hi));
const bool = (RpcError, v, what) => { if (typeof v !== "boolean") bad(RpcError, `${what} must be on or off (true or false)`); return v; };
const words = (RpcError, v, what) => {
  if (!Array.isArray(v) || v.length > LIMITS.listItems) bad(RpcError, `${what} must be a list of at most ${LIMITS.listItems} words`);
  const out = [];
  for (const w of v) {
    const t = clean(w).toLowerCase();
    if (typeof w !== "string" || !t || t.length > LIMITS.wordLen) bad(RpcError, `each entry in ${what} must be a word or phrase of at most ${LIMITS.wordLen} characters`);
    if (!out.includes(t)) out.push(t);
  }
  return out;
};

/** Validate one exit rule list. Exported: drafts carry their own. */
export function checkExit(RpcError, v, what = "exit") {
  if (!Array.isArray(v) || v.length > LIMITS.exitRules) bad(RpcError, `${what} must be a list of at most ${LIMITS.exitRules} rules`);
  return v.map((r, i) => {
    if (!isObj(r)) bad(RpcError, `${what} rule ${i + 1} must be an object`);
    const type = r.type;
    if (!["delay", "take_profit", "stop"].includes(type)) bad(RpcError, `${what} rule ${i + 1}: type must be delay, take_profit or stop`);
    const sellPct = num(RpcError, r.sellPct, `${what} rule ${i + 1}: sellPct`, 1, 100);
    if (type === "delay") return { type, delaySec: int(RpcError, r.delaySec, `${what} rule ${i + 1}: delaySec`, 1, 30 * 86400), sellPct };
    if (type === "take_profit") return { type, pct: num(RpcError, r.pct, `${what} rule ${i + 1}: pct`, 1, 100_000), sellPct };
    return { type, pct: num(RpcError, r.pct, `${what} rule ${i + 1}: pct`, 1, 99), sellPct };
  });
}

/** Which ◆ fields a patch touches (also counts agentLaunch: "auto"). */
export function macOnlyTouched(patch) {
  const out = [];
  if ("armed" in patch) out.push("armed");
  if ("budgets" in patch) out.push("budgets");
  if (isObj(patch.bundle) && "gmgnWallets" in patch.bundle) out.push("bundle.gmgnWallets");
  if (patch.agentLaunch === "auto") out.push('agentLaunch "auto"');
  return out;
}

/**
 * Check a patch and merge it with the current settings. Nested objects are
 * merged one level deep (so { budgets: { solPerDay: 1 } } keeps the other two).
 * → the full next settings object.
 */
export function applyPatch(RpcError, cur, patch) {
  if (!isObj(patch)) bad(RpcError, "patch must be an object");
  const known = new Set(Object.keys(COOK_DEFAULTS));
  for (const k of Object.keys(patch)) if (!known.has(k)) bad(RpcError, `unknown launch setting: ${String(k).slice(0, 40)}`);
  const next = structuredClone(cur);
  for (const [k, v] of Object.entries(patch)) {
    switch (k) {
      case "armed": throw new RpcError("E_FORBIDDEN", "real launches are switched on with cook.arm on the Mac, not in settings");
      case "enabled": next.enabled = bool(RpcError, v, "enabled"); break;
      case "agentLaunch": if (!["off", "ask", "auto"].includes(v)) bad(RpcError, "agentLaunch must be off, ask or auto"); next.agentLaunch = v; break;
      case "dex": if (!DEX_IDS.includes(v)) bad(RpcError, "dex must be pump, bonk or bags"); next.dex = v; break;
      case "buySol": next.buySol = num(RpcError, v, "buySol", 0.001, LIMITS.buySol); break;
      case "slippagePct": next.slippagePct = int(RpcError, v, "slippagePct", 0, 100); break;
      case "priorityFeeSol": next.priorityFeeSol = num(RpcError, v, "priorityFeeSol", 0, LIMITS.feeSol); break;
      case "tipSol": next.tipSol = num(RpcError, v, "tipSol", 0, LIMITS.feeSol); break;
      case "antiMev": next.antiMev = bool(RpcError, v, "antiMev"); break;
      case "description": if (!["post", "model", "none"].includes(v)) bad(RpcError, "description must be post, model or none"); next.description = v; break;
      case "proposalMin": next.proposalMin = int(RpcError, v, "proposalMin", 1, 24 * 60); break;
      case "exit": next.exit = checkExit(RpcError, v); break;
      case "defaults": {
        if (!isObj(v)) bad(RpcError, "defaults must be an object");
        for (const f of Object.keys(v)) if (!["website", "telegram"].includes(f)) bad(RpcError, `unknown default: ${String(f).slice(0, 40)}`);
        for (const f of ["website", "telegram"]) {
          if (!(f in v)) continue;
          if (typeof v[f] !== "string") bad(RpcError, `defaults.${f} must be text`);
          const u = v[f] === "" ? "" : cleanUrl(v[f]);
          if (v[f] !== "" && !u) bad(RpcError, `defaults.${f} must be an https link of at most 300 characters`);
          if (f === "telegram" && u && !/^https:\/\/(t\.me|telegram\.me)\//.test(u)) bad(RpcError, "defaults.telegram must be a t.me link");
          next.defaults[f] = u;
        }
        break;
      }
      case "budgets": {
        if (!isObj(v)) bad(RpcError, "budgets must be an object");
        for (const f of Object.keys(v)) if (!["launchesPerDay", "solPerDay", "maxBuySol"].includes(f)) bad(RpcError, `unknown budget: ${String(f).slice(0, 40)}`);
        if ("launchesPerDay" in v) next.budgets.launchesPerDay = int(RpcError, v.launchesPerDay, "budgets.launchesPerDay", 0, LIMITS.launchesPerDay);
        if ("solPerDay" in v) next.budgets.solPerDay = num(RpcError, v.solPerDay, "budgets.solPerDay", 0, LIMITS.solPerDay);
        if ("maxBuySol" in v) next.budgets.maxBuySol = num(RpcError, v.maxBuySol, "budgets.maxBuySol", 0, LIMITS.buySol);
        break;
      }
      case "x": {
        if (!isObj(v)) bad(RpcError, "x must be an object");
        const allowed = ["watches", "minFollowers", "minLikes", "requireImage", "keywords", "blockWords", "cooldownMin", "maxAgeMin"];
        for (const f of Object.keys(v)) if (!allowed.includes(f)) bad(RpcError, `unknown post filter: ${String(f).slice(0, 40)}`);
        if ("watches" in v) {
          if (!Array.isArray(v.watches) || v.watches.length > LIMITS.listItems) bad(RpcError, `x.watches must be a list of at most ${LIMITS.listItems} X handles`);
          next.x.watches = [...new Set(v.watches.map((h) => { const t = String(h ?? "").trim().replace(/^@/, ""); if (!/^[A-Za-z0-9_]{1,15}$/.test(t)) bad(RpcError, `"${String(h).slice(0, 20)}" is not an X handle`); return t.toLowerCase(); }))];
        }
        if ("minFollowers" in v) next.x.minFollowers = int(RpcError, v.minFollowers, "x.minFollowers", 0, 1e9);
        if ("minLikes" in v) next.x.minLikes = int(RpcError, v.minLikes, "x.minLikes", 0, 1e9);
        if ("requireImage" in v) next.x.requireImage = bool(RpcError, v.requireImage, "x.requireImage");
        if ("keywords" in v) next.x.keywords = words(RpcError, v.keywords, "x.keywords");
        if ("blockWords" in v) next.x.blockWords = words(RpcError, v.blockWords, "x.blockWords");
        if ("cooldownMin" in v) next.x.cooldownMin = int(RpcError, v.cooldownMin, "x.cooldownMin", 0, 7 * 24 * 60);
        if ("maxAgeMin" in v) next.x.maxAgeMin = int(RpcError, v.maxAgeMin, "x.maxAgeMin", 1, 7 * 24 * 60);
        break;
      }
      case "bundle": {
        if (!isObj(v)) bad(RpcError, "bundle must be an object");
        for (const f of Object.keys(v)) if (!["route", "buySolEach", "snipe", "gmgnWallets"].includes(f)) bad(RpcError, `unknown bundle setting: ${String(f).slice(0, 40)}`);
        if ("route" in v) { if (!["none", "gmgn", "seed"].includes(v.route)) bad(RpcError, "bundle.route must be none, gmgn or seed"); next.bundle.route = v.route; }
        if ("buySolEach" in v) next.bundle.buySolEach = num(RpcError, v.buySolEach, "bundle.buySolEach", 0.001, LIMITS.buySol);
        if ("snipe" in v) next.bundle.snipe = bool(RpcError, v.snipe, "bundle.snipe");
        if ("gmgnWallets" in v) {
          if (!Array.isArray(v.gmgnWallets) || v.gmgnWallets.length > LIMITS.gmgnBuyWallets) bad(RpcError, `bundle.gmgnWallets must be a list of at most ${LIMITS.gmgnBuyWallets} wallet addresses`);
          for (const a of v.gmgnWallets) if (!isAddress(a)) bad(RpcError, "every bundle.gmgnWallets entry must be a Solana wallet address");
          next.bundle.gmgnWallets = [...new Set(v.gmgnWallets)];
        }
        break;
      }
      case "copyCheck": {
        if (!isObj(v)) bad(RpcError, "copyCheck must be an object");
        for (const f of Object.keys(v)) if (!["enabled", "blockAbove"].includes(f)) bad(RpcError, `unknown copy check setting: ${String(f).slice(0, 40)}`);
        if ("enabled" in v) next.copyCheck.enabled = bool(RpcError, v.enabled, "copyCheck.enabled");
        if ("blockAbove" in v) next.copyCheck.blockAbove = int(RpcError, v.blockAbove, "copyCheck.blockAbove", 0, 1000);
        break;
      }
    }
  }
  return next;
}

/** The full settings object: defaults merged with what is stored, nested objects one level deep. */
export function merged(stored) {
  const s = { ...structuredClone(COOK_DEFAULTS), ...(stored || {}) };
  for (const k of ["defaults", "budgets", "x", "bundle", "copyCheck"]) s[k] = { ...COOK_DEFAULTS[k], ...(isObj(stored?.[k]) ? stored[k] : {}) };
  return s;
}
