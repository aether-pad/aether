/**
 * cost.js — what a chat costs and which model answers.
 *
 *   priceOf(model)              → $ per million tokens { in, out, read, write }
 *   usdFor(model, usage)        → dollars for one API response's usage
 *   routeTurn({ text, via, … }) → { role: "fast" | "chat", why }
 *   escalates(name, input)      → true when a tool call should be decided by the chat model
 *   createSpend({ db, config }) → per-call ledger and today's total, for the daily cap
 *
 * Prices are Anthropic first-party list prices (OpenRouter passes them through).
 * Cache writes are the 5-minute kind (1.25 × input).
 */

/** $ per million tokens. Matched by substring on a normalised model id; the first hit wins. */
const PRICES = [
  ["haiku-5-5", { in: 0.10, out: 0.50, read: 0.01 }],
  ["sonnet-5-5", { in: 2, out: 10, read: 0.10 }],
  ["opus-5-5", { in: 4, out: 20, read: 0.20 }],
  ["fable-5-2", { in: 8, out: 40, read: 0.20 }],
  ["mythos-5-2", { in: 8, out: 40, read: 0.20 }],
  ["fable-5", { in: 10, out: 50, read: 1.00 }],
  ["opus-5", { in: 5, out: 25, read: 0.50 }],
  ["opus-4", { in: 5, out: 25, read: 0.50 }],
  ["sonnet-5", { in: 2, out: 10, read: 0.20 }],
  ["sonnet-4", { in: 3, out: 15, read: 0.30 }],
  ["haiku-4", { in: 1, out: 5, read: 0.10 }],
];
const UNKNOWN = { in: 4, out: 20, read: 0.20 }; // priced like the default chat model

/** "anthropic/claude-opus-5.5" and "claude-opus-5-5" both → "claude-opus-5-5". */
export const normModel = (m) => String(m || "").toLowerCase().replace(/^[a-z0-9-]+\//, "").replace(/\./g, "-");

export function priceOf(model) {
  const id = normModel(model);
  const hit = PRICES.find(([k]) => id.includes(k));
  const p = hit ? hit[1] : UNKNOWN;
  return { ...p, write: p.in * 1.25 };
}

/** Dollars for one response. usage is the API's usage object. */
export function usdFor(model, u = {}) {
  const p = priceOf(model);
  const input = u.input_tokens || 0, read = u.cache_read_input_tokens || 0, write = u.cache_creation_input_tokens || 0, out = u.output_tokens || 0;
  // Haiku 5.5 charges more for long prompts (over 100K tokens).
  const long = normModel(model).includes("haiku-5-5") && input + read + write > 100_000 ? 5 : 1;
  return ((input * p.in + write * p.write + read * p.read) * long + out * p.out * long) / 1e6;
}

/* ───────────── routing ───────────── */

/**
 * Words that mean money, settings, research or multi-step work. Any of them sends the
 * turn to the chat model; so does a long message or an address.
 */
const HEAVY = new RegExp([
  "\\b(buy|sell|close|exit|swap|trade|trading|launch|cook|deploy|vault|transfer|move|send|sweep|distribute|withdraw|fund|arm|live)\\b",
  "\\b(strategy|strategies|settings?|tune|tuning|change|set|reset|adjust|config|budget|risk|size|sizing|stop.?loss|take.?profit)\\b",
  "\\b(sim|simulate|simulation|backtest|compare|replay|tape|analy[sz]e|analysis|review|research|investigate|dig|why|explain|plan|strategy)\\b",
  "\\b(build|write|code|script|fix|debug|install|run|shell|file|files|delegate|worker|automate|schedule)\\b",
  "\\b(dev|holders?|wallets?|kol|smart.?money|narrative|due.?diligence|dd|rug|safe)\\b",
].join("|"), "i");
const ADDRESS = /[1-9A-HJ-NP-Za-km-z]{32,44}/;

/**
 * Which model answers this owner turn.
 *   mode: "auto" | "fast" | "chat" (setting agent.router)
 *   capHit: today's spend reached the daily cap → always fast
 */
export function routeTurn({ text = "", via = "desktop", mode = "auto", capHit = false }) {
  if (capHit) return { role: "fast", why: "daily cap reached" };
  if (mode === "fast") return { role: "fast", why: "setting: always fast" };
  if (mode !== "auto") return { role: "chat", why: "setting: always chat" };
  const t = String(text).trim();
  if (ADDRESS.test(t)) return { role: "chat", why: "mentions an address" };
  if (HEAVY.test(t)) return { role: "chat", why: "money, settings or multi-step work" };
  // Short, plain messages: greetings, status checks, quick questions. Telegram, orb and voice are usually these.
  const limit = via === "telegram" || via === "orb" || via === "voice" ? 280 : 160;
  if (t.length <= limit && t.split(/\n/).length <= 3) return { role: "fast", why: "short routine message" };
  return { role: "chat", why: "long message" };
}

/**
 * Tool calls the fast model may not decide on its own: money, launches, the vault,
 * the engine, settings, the shell and AppleScript, and delegation. When the fast
 * model asks for one, the step is thrown away and redone by the chat model.
 */
export function escalates(name, i = {}) {
  switch (name) {
    case "portfolio": return ["close", "add_paper", "reset_paper"].includes(i.action);
    case "trenches": return i.action === "start" || i.action === "stop";
    case "settings": return i.action === "set";
    case "sim": return ["run", "compare", "skips", "record"].includes(i.action);
    case "wallets": return i.action === "track" || i.action === "untrack";
    case "intel": return i.action === "x_watch_add" || i.action === "x_watch_remove";
    case "mac": return i.action === "type" || i.action === "applescript";
    case "launch_draft": case "launch_check": case "launch_coin": case "vault_move": case "shell": case "delegate": return true;
    case "files": return i.action === "write" || i.action === "edit";
    default: return false;
  }
}

/* ───────────── the ledger ───────────── */

const dayOf = (t = Date.now()) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

export function createSpend({ db, config }) {
  db.migrate("agent_usage", [
    "CREATE TABLE agent_usage (at INTEGER NOT NULL, day TEXT NOT NULL, session_id TEXT, model TEXT NOT NULL, kind TEXT NOT NULL, input INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, output INTEGER NOT NULL, usd REAL NOT NULL)",
    "CREATE INDEX agent_usage_day ON agent_usage (day)",
    "CREATE INDEX agent_usage_session ON agent_usage (session_id, at)",
  ]);
  return {
    /** Record one response. kind: chat | compact | worker. Returns its dollars. */
    record({ sessionId = null, model, kind = "chat", usage }) {
      const u = usage || {};
      const usd = usdFor(model, u);
      db.run("INSERT INTO agent_usage (at, day, session_id, model, kind, input, cache_read, cache_write, output, usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        Date.now(), dayOf(), sessionId, String(model || "?"), kind, u.input_tokens || 0, u.cache_read_input_tokens || 0, u.cache_creation_input_tokens || 0, u.output_tokens || 0, usd);
      return usd;
    },
    today: () => db.get("SELECT COALESCE(SUM(usd), 0) AS usd FROM agent_usage WHERE day = ?", dayOf())?.usd || 0,
    cap: () => Math.max(0, Number(config.get("agent").dailyCapUsd) || 0),
    capHit() { const c = this.cap(); return c > 0 && this.today() >= c; },
    /** Summary for the Settings / Brain apps: today, the cap, and the last days by model. */
    report(days = 7) {
      const since = dayOf(Date.now() - (Math.max(1, Math.min(90, days)) - 1) * 86_400_000);
      const rows = db.all("SELECT day, model, kind, COUNT(*) AS calls, SUM(input) AS input, SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite, SUM(output) AS output, SUM(usd) AS usd FROM agent_usage WHERE day >= ? GROUP BY day, model, kind ORDER BY day DESC, usd DESC", since);
      return { today: this.today(), cap: this.cap(), capHit: this.capHit(), rows };
    },
    /** When this chat last called this model (ms), or null. */
    lastCall: (sid, model) => db.get("SELECT MAX(at) AS at FROM agent_usage WHERE session_id = ? AND model = ? AND kind = 'chat'", sid, String(model))?.at ?? null,
    session: (sid) => db.get("SELECT COUNT(*) AS calls, COALESCE(SUM(usd), 0) AS usd, MAX(at) AS lastAt FROM agent_usage WHERE session_id = ?", sid),
  };
}
