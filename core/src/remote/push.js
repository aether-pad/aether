/**
 * push.js — notifications to the owner's phones (docs/REMOTE.md section 6).
 *
 * The text of a push passes through the relay and the browser vendor's push
 * service, so it is not end-to-end encrypted: short lines, no addresses, and
 * with notify.level "private" only "Aether has an update".
 *
 * Pushes with the same tag inside a short window collapse into the last one,
 * and at most 10 go out a minute; the rest are counted and summed up in one
 * line when there is room again.
 */
export const PUSH_LIMIT = { perMinute: 10, collapseMs: 3000, maxChars: 300 };

/** Which notify switch a kind belongs to. */
const SWITCH = { trade: "trades", vault: "trades", approval: "approvals", launch: "launches", error: "errors", refused: "errors" };
const KINDS = new Set(Object.keys(SWITCH));

// base58 runs that look like Solana addresses or signatures, and long hex or base64 runs
const ADDRESSY = /[1-9A-HJ-NP-Za-km-z]{32,90}|[0-9a-fA-F]{40,}|[A-Za-z0-9+/_-]{48,}/g;
export function cleanText(s, max) {
  s = String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, " ").replace(ADDRESSY, "").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, Math.max(0, max - 1)) + "…" : s;
}

const sol = (n) => (typeof n === "number" && Number.isFinite(n) ? (Math.round(n * 1000) / 1000).toString() : "?");
const signed = (n) => (typeof n === "number" && Number.isFinite(n) ? (n > 0 ? "+" : "") + sol(n) : "?");
const sym = (s) => cleanText(s, 16) || "a coin";

/** Bus event → { kind, title, body, tag } or null. */
export function fromEvent(evt) {
  const d = evt?.data || {};
  switch (evt?.event) {
    case "trade.open": return { kind: "trade", title: `Bought ${sym(d.symbol)}`, body: `${sol(d.sizeSol)} SOL${d.mode === "live" ? " (live)" : " (paper)"}`, tag: "trade:" + (d.id || "") };
    case "trade.close": return { kind: "trade", title: `Sold ${sym(d.symbol)}`, body: `${signed(d.pnlSol)} SOL (${signed(typeof d.pnlPct === "number" ? Math.round(d.pnlPct * 10) / 10 : NaN)}%)${d.mode === "live" ? " live" : " paper"}`, tag: "trade:" + (d.id || "") };
    case "agent.approval": return d.status === "pending" ? { kind: "approval", title: "The agent is waiting for a yes", body: cleanText(d.title, 120) || "Open Aether to answer.", tag: "approval:" + (d.id || "") } : null;
    case "cook.proposal": return d.status === "pending" ? { kind: "launch", title: "Launch idea waiting", body: `${cleanText(d.draft?.name, 32) || "A new coin"} (${sym(d.draft?.symbol)}). Open Aether to answer.`, tag: "proposal:" + (d.id || "") } : null;
    case "cook.launch":
      if (d.status === "live" || d.status === "sent") return { kind: "launch", title: `Launched ${sym(d.symbol)}`, body: `${cleanText(d.name, 32)} is out.`, tag: "launch:" + (d.id || "") };
      if (d.status === "failed") return { kind: "launch", title: `Launch failed: ${sym(d.symbol)}`, body: "Nothing was sent, or it did not go through. Check the Mac.", tag: "launch:" + (d.id || "") };
      if (d.status === "dry_run") return { kind: "launch", title: `Dry run: ${sym(d.symbol)}`, body: "Nothing was sent. Cooking is not armed.", tag: "launch:" + (d.id || "") };
      return null;
    case "vault.transfer":
      if (d.status === "confirmed" || d.status === "sent") return { kind: "vault", title: "Vault move", body: `${sol(d.sol)} SOL moved (${cleanText(d.kind, 16)}).`, tag: "vault:" + (d.id || "") };
      if (d.status === "failed") return { kind: "vault", title: "Vault move failed", body: `${sol(d.sol)} SOL did not move. Check the Mac.`, tag: "vault:" + (d.id || "") };
      return null;
    case "log.line": // the trader stopping on an error; the message itself is never sent
      return d.level === "error" && /(^|\/)trench\b/.test(String(d.scope || "")) ? { kind: "error", title: "The trader hit an error", body: "Check Aether on the Mac.", tag: "error:trench" } : null;
    default: return null;
  }
}

/**
 * createPush({ settings(), send(frame) → bool, ready() → bool, now, log })
 * → { notify(n) → bool queued, test() → { ok, sent }, stop() }
 */
export function createPush(o) {
  const now = o.now || Date.now;
  const L = { ...PUSH_LIMIT, ...(o.limits || {}) };
  const queue = new Map(); // tag → payload, flushed after collapseMs
  let timer = null, sentAt = [], dropped = 0;

  function shape(n) {
    const set = o.settings();
    const level = set.level;
    if (level === "private") return { title: "Aether", body: "Aether has an update", tag: n.kind };
    const title = cleanText(n.title, 80) || "Aether";
    const body = cleanText(n.body, Math.max(0, L.maxChars - title.length)) || " ";
    const out = { title, body };
    const tag = cleanText(n.tag, 64).replace(/[^\w:.-]/g, "");
    if (tag) out.tag = tag;
    if (typeof n.url === "string" && /^\/[\w\-./?=&%#]{0,199}$/.test(n.url)) out.url = n.url;
    return out;
  }

  function allowed(kind) {
    const set = o.settings();
    if (!KINDS.has(kind) || set.level === "off") return false;
    return set[SWITCH[kind]] !== false;
  }

  function emit(p) {
    const t = now();
    sentAt = sentAt.filter((x) => t - x < 60_000);
    if (sentAt.length >= L.perMinute) { dropped++; return false; }
    if (dropped && sentAt.length < L.perMinute - 1) {
      const n = dropped; dropped = 0;
      sentAt.push(t);
      o.send({ t: "push", ...(o.settings().level === "private" ? { title: "Aether", body: "Aether has an update" } : { title: "Aether", body: `${n} more update${n === 1 ? "" : "s"} on the Mac.` }), tag: "more" });
    }
    sentAt.push(t);
    return o.send({ t: "push", ...p });
  }

  function flush() {
    timer = null;
    const items = [...queue.values()]; queue.clear();
    if (!o.ready()) return;
    for (const p of items) emit(p);
  }

  return {
    /** { kind, title, body, tag?, url? } → queued or not. Subject to the owner's notify settings. */
    notify(n) {
      if (!n || !allowed(n.kind) || !o.ready()) return false;
      const p = shape(n);
      const key = p.tag || "_" + Math.random();
      queue.delete(key); // re-insert so the newest wins and keeps its order
      queue.set(key, p);
      if (!timer) { timer = setTimeout(flush, L.collapseMs); timer.unref?.(); }
      return true;
    },
    /** remote.notify.test: one push now, past the collapse window but not past the rate limit. */
    test() {
      if (!o.ready()) return { ok: false, sent: 0 };
      const ok = emit(shape({ kind: "trade", title: "Aether", body: "Notifications from this Mac work.", tag: "test" }));
      return { ok, sent: ok ? 1 : 0 };
    },
    stop() { clearTimeout(timer); timer = null; queue.clear(); },
  };
}
