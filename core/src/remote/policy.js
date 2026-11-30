/**
 * policy.js — what a paired phone may call (docs/REMOTE.md section 4).
 *
 * An allow-list. A method that is not in RULES is refused with the same error
 * whether it exists or not, so a phone cannot probe what is installed. The
 * NEVER list below is documentation and a test fixture: none of those names is
 * in RULES, and ruleFor() refuses them by name as a second lock.
 *
 * Each rule:
 *   read     a plain read: allowed results are not written to the action log
 *   perms    (params, look) → names of remote.perms switches that must be on
 *   otp      async (params, look) → true when an authenticator code must be in force
 *   check    (params, look) → throws for parameters a phone may never send
 *   prep     (params) → the params actually passed on (for example chat.send via "remote")
 *   say      (params) → one line for the action log, no secrets, no codes
 *
 * `look` = { mode(), cookArmed(), forLive(), get(method, params) } gives the
 * current Mac state and lets a rule read a draft or a launch.
 */
import { RpcError } from "../rpc.js";

export const NOT_ALLOWED = "Your phone cannot do that. Use the Mac for it.";

/** Never from a phone, whatever the switches say. Prefixes end with a dot. */
export const NEVER = [
  "sys.keys.", "sys.config.", "trade.arm", "cook.arm", "vault.arm", "vault.authority", "vault.gmgn.set", "vault.withdraw",
  "vault.seed.", "totp.enroll.", "totp.disable", "telegram.", "voice.", "skills.", "files.", "memory.add", "memory.delete",
  "sim.", "x.watch.", "wallets.track", "wallets.untrack", "portfolio.reset",
  "remote.enable", "remote.pair.", "remote.device.", "remote.unpair", "remote.perms", "remote.settings", "remote.notify.",
];
const neverMatch = (m) => NEVER.some((p) => (p.endsWith(".") ? m.startsWith(p) : m === p));

/** Events a phone may subscribe to: prefixes end with a dot, the rest are exact names. */
export const EVENT_ALLOW = ["agent.", "trench.", "trade.", "portfolio.", "chat.", "cook.", "vault.", "wallet.signal", "x.post", "remote.action"];
export const EVENT_NEVER = ["log.line", "sys.keys", "config.changed", "remote.status", "remote.otp.needed", "voice.", "telegram."];
export function eventAllowed(name) {
  if (typeof name !== "string") return false;
  if (EVENT_NEVER.some((p) => (p.endsWith(".") ? name.startsWith(p) : name === p))) return false;
  return EVENT_ALLOW.some((p) => (p.endsWith(".") ? name.startsWith(p) : name === p));
}
/** Clean the topic list a phone sends with `sub`. "*" means every allowed topic. */
export function cleanTopics(topics) {
  if (!Array.isArray(topics)) return ["*"];
  const out = [];
  for (const t of topics.slice(0, 32)) {
    if (t === "*") return ["*"];
    if (typeof t === "string" && t.length <= 64 && /^[a-z][a-z0-9._]*$/i.test(t)) out.push(t);
  }
  return out; // every event is still checked against eventAllowed() before it is sent
}
export function topicMatch(topics, name) {
  if (!eventAllowed(name) || !topics?.length) return false;
  return topics[0] === "*" || topics.some((t) => name.startsWith(t));
}

/* ── the one-line summaries for the action log ── */

const num = (n) => (typeof n === "number" && Number.isFinite(n) ? String(Math.round(n * 1e4) / 1e4) : "?");
const txt = (s, n = 24) => { s = String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
const short = (a) => { a = txt(a, 64); return a.length > 12 ? a.slice(0, 4) + "…" + a.slice(-4) : a || "?"; };
const keysOf = (o) => (o && typeof o === "object" && !Array.isArray(o) ? Object.keys(o).slice(0, 8).map((k) => txt(k, 20)).join(", ") : "");
export const safeMethod = (m) => (typeof m === "string" && /^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/.test(m) ? m : "(not a method)");

/* ── rule helpers ── */

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const READ = { read: true };
const forbid = (msg) => { throw new RpcError("E_FORBIDDEN", msg); };
const ONLY_MAC = "That setting can only be changed on the Mac.";

/** Trading: the trade switch, plus liveTrade and (with otp.forLive) a code while the Mac is in live mode. */
const trade = (say) => ({
  perms: (_p, look) => (look.mode() === "live" ? ["trade", "liveTrade"] : ["trade"]),
  otp: async (_p, look) => look.mode() === "live" && look.forLive(),
  say,
});
/** Does a draft or launch use bundle wallets? Unknown counts as yes, so a failed lookup asks for a code. */
const usesBundle = (x) => !x || !isObj(x.bundle) || (x.bundle.route && x.bundle.route !== "none");
const lookup = async (look, method, params) => { try { return await look.get(method, params); } catch { return null; } };

const cookLive = (method, getter) => ({
  perms: () => ["cook"],
  otp: async (p, look) => (look.cookArmed() && look.forLive()) || usesBundle(await lookup(look, getter, { id: p.id })),
  say: (p) => `${method === "cook.launch" ? "Launch draft" : method === "cook.claim" ? "Collect creator fees of launch" : "Sell bundle holdings of launch"} ${short(p.id)}`,
});

const vault = (say) => ({ perms: () => ["vault"], otp: async () => true, say });

export const RULES = {
  // always readable once paired
  "sys.status": READ, "sys.ping": READ, "remote.status": READ, "remote.log": READ, "totp.status": READ,
  "remote.otp": { say: () => "Entered an authenticator code" },
  "trench.status": READ, "trench.feed": READ, "trench.token": READ, "trench.decisions": READ, "trench.strategies": READ,
  "trench.adapt.status": READ, "trench.gmgn.status": READ, "agent.spend": READ, "memory.digest": READ,
  "trade.positions": READ, "trade.get": READ, "portfolio.get": READ, "portfolio.equity": READ,
  "wallets.list": READ, "wallets.signals": READ, "kol.leaderboard": READ, "x.feed": READ, "x.status": READ, "x.watches": READ,
  "memory.search": READ, "memory.get": READ, "memory.stats": READ, "agent.state": READ, "agent.thoughts": READ, "agent.approvals": READ,
  "llm.status": READ,
  "cook.status": READ, "cook.settings.get": READ, "cook.drafts": READ, "cook.draft.get": READ, "cook.launches": READ, "cook.get": READ,
  "cook.proposals": READ, "cook.check": READ, "cook.cost": READ,
  "vault.status": READ, "vault.transfers": READ,

  // chat
  "chat.send": {
    perms: () => ["chat"],
    check: (p) => { if (typeof p.text !== "string" || !p.text.trim()) throw new RpcError("E_BAD_REQUEST", "Type a message first."); if (p.text.length > 16_000) throw new RpcError("E_BAD_REQUEST", "That message is too long."); },
    prep: (p) => ({ ...p, via: "remote" }), // a phone is always "remote", whatever it says
    say: (p) => `Sent a chat message (${String(p.text || "").length} characters)`,
  },
  "chat.stop": { perms: () => ["chat"], say: () => "Stopped the agent's reply" },
  "chat.sessions": { read: true, perms: () => ["chat"] },
  "chat.history": { read: true, perms: () => ["chat"] },

  // trading
  "trench.start": trade((p) => `Start the trader${p.strategy ? " (" + txt(p.strategy, 24) + ")" : ""}`),
  "trench.stop": trade(() => "Stop the trader"),
  "trade.buy": trade((p) => `Buy ${num(p.sol)} SOL of ${short(p.mint)}`),
  "trade.close": trade((p) => `Sell ${p.pct === undefined ? "all" : num(p.pct) + "%"} of position ${short(p.id)}`),
  "portfolio.deposit": trade((p) => `Add ${num(p.sol)} SOL of paper money`),

  // the agent's approval requests
  "agent.approve": {
    perms: () => ["approve"], otp: async () => true,
    check: (p) => { if (p.always) forbid("Your phone can answer this once. To always allow it, use the Mac."); },
    say: (p) => `${p.allow ? "Allowed" : "Refused"} the agent's request ${short(p.id)}`,
  },

  // cooking
  "cook.draft": { perms: () => ["cook"], prep: (p) => ({ ...p, by: "owner" }), say: (p) => (p.postId ? `New launch form from post ${short(p.postId)}` : p.url ? "New launch form from a link" : "New launch form") },
  "cook.draft.update": {
    perms: () => ["cook"],
    otp: async (p) => isObj(p.patch) && "bundle" in p.patch,
    say: (p) => `Changed launch form ${short(p.id)}: ${keysOf(p.patch)}`,
  },
  "cook.draft.image": { perms: () => ["cook"], say: (p) => `Changed the picture of launch form ${short(p.id)}` },
  "cook.draft.discard": { perms: () => ["cook"], say: (p) => `Discarded launch form ${short(p.id)}` },
  "cook.refresh": { perms: () => ["cook"], say: () => "Refreshed launches" },
  "cook.decide": {
    perms: () => ["cook"],
    // approving a proposal launches it: the same code rule as cook.launch
    otp: async (p, look) => {
      if (!p.approve) return false;
      if (look.cookArmed() && look.forLive()) return true;
      const all = await lookup(look, "cook.proposals", { status: "all" });
      const prop = Array.isArray(all) ? all.find((x) => x?.id === p.id) : null;
      return usesBundle(prop?.draft);
    },
    say: (p) => `${p.approve ? "Approved" : "Skipped"} launch idea ${short(p.id)}`,
  },
  "cook.settings.set": {
    // Turning cooking off is always allowed. Everything else needs the cook switch.
    perms: (p) => (isObj(p.patch) && Object.keys(p.patch).length === 1 && p.patch.enabled === false ? [] : ["cook"]),
    check: (p) => {
      if (!isObj(p.patch)) throw new RpcError("E_BAD_REQUEST", "Nothing to change.");
      const k = p.patch;
      if ("armed" in k) forbid("Real launches can only be turned on at the Mac.");
      if ("budgets" in k) forbid(ONLY_MAC);
      if (k.agentLaunch === "auto") forbid(ONLY_MAC);
      if (isObj(k.bundle) && "gmgnWallets" in k.bundle) forbid(ONLY_MAC);
    },
    otp: async (p) => isObj(p.patch) && "bundle" in p.patch,
    say: (p) => (isObj(p.patch) && Object.keys(p.patch).length === 1 && p.patch.enabled === false ? "Turned cooking off" : `Changed launch settings: ${keysOf(p.patch)}`),
  },
  "cook.launch": cookLive("cook.launch", "cook.draft.get"),
  "cook.claim": cookLive("cook.claim", "cook.get"),
  "cook.sweep": cookLive("cook.sweep", "cook.get"),
  "cook.panic": { say: () => "Panic: stop everything" }, // stopping is always allowed

  // vault: always behind the authenticator
  "vault.wallet.create": vault((p) => `Make ${Number.isInteger(p.count) ? p.count : 1} bundle wallet(s)`),
  "vault.wallet.set": vault((p) => `Changed bundle wallet ${short(p.address)}${p.active === undefined ? "" : p.active ? " (on)" : " (off)"}`),
  "vault.transfer": vault((p) => `Move ${p.sol === "all" ? "all" : num(p.sol)} SOL from ${short(p.from)} to ${short(p.to)}`),
  "vault.distribute": vault((p) => `Send ${num(p.solEach)} SOL to each bundle wallet`),
  "vault.sweep": vault(() => "Sweep bundle wallets back to the vault"),
};

/** The rule for a method, or null (refuse with NOT_ALLOWED). */
export function ruleFor(method) {
  if (typeof method !== "string" || neverMatch(method)) return null;
  return Object.hasOwn(RULES, method) ? RULES[method] : null;
}

export function summary(method, params) {
  const r = ruleFor(method);
  try { if (r?.say) return txt(r.say(isObj(params) ? params : {}), 140); } catch { /* fall through */ }
  return `Asked for ${safeMethod(method)}`;
}

/* ── trimming what goes to a phone ── */

/** Keys removed at any depth from results and events sent to a phone. */
const DROP = new Set(["secret", "seed", "mnemonic", "words", "privateKey", "private_key", "signJwk", "dhJwk", "jwk", "pairing", "pairCode", "relayUrl", "host", "pid", "clients", "otpauth", "uri_totp"]);

export function scrub(v, depth = 0) {
  if (depth > 32) return null;
  if (Array.isArray(v)) return v.map((x) => scrub(x, depth + 1));
  if (v && typeof v === "object") {
    const out = {};
    for (const [k, x] of Object.entries(v)) if (!DROP.has(k)) out[k] = scrub(x, depth + 1);
    return out;
  }
  return v;
}

/** Method-specific trims, then the deep scrub. */
export function trimResult(method, result) {
  let r = result;
  if (method === "sys.status" && isObj(r)) { const { host, pid, clients, ...rest } = r; r = rest; }
  if (method === "remote.status" && isObj(r)) { const { pairing, relayUrl, lastError, ...rest } = r; r = rest; }
  return scrub(r);
}
