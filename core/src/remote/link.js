/**
 * link.js — the one outbound WebSocket from the Mac to the relay
 * (docs/REMOTE.md section 2.1). Nothing here listens: the daemon dials out,
 * signs the relay's challenge with its identity key, then carries frames.
 *
 *   challenge → auth → ready      ping every 25 s, reconnect after 60 s of silence
 *   backoff 1 s … 60 s with jitter, reset after a successful sign-in
 *
 * Every frame from the relay is untrusted: size-checked, parsed in a try,
 * shape-checked, and anything unexpected is dropped.
 */
import { signChallenge } from "./e2e.js";

export const DEFAULT_RELAY_URL = ""; // not known until the owner publishes the relay
export const MAX_RELAY_FRAME = 8 * 1024 * 1024; // above this a frame is dropped unread; below it, sessions.js applies the 1 MB sealed-frame limit

const B64U = /^[A-Za-z0-9_-]+$/;
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * The relay address the owner typed → "wss://host[:port][/path]" (no trailing slash), or throws
 * an Error with a plain message. https:// is read as wss://. ws:// is accepted only for
 * 127.0.0.1 and localhost, and only with AETHER_REMOTE_INSECURE=1 (tests).
 */
export function normalizeRelayUrl(input, env = process.env) {
  let s = String(input ?? "").trim();
  if (!s) throw new Error("Add the relay address first, for example wss://your-relay.example.");
  if (s.length > 300) throw new Error("That relay address is too long.");
  if (!/^[a-z]+:\/\//i.test(s)) s = "wss://" + s;
  let u;
  try { u = new URL(s); } catch { throw new Error("That is not a relay address. It should look like wss://your-relay.example."); }
  if (u.protocol === "https:") u.protocol = "wss:";
  if (u.protocol === "http:") u.protocol = "ws:";
  if (u.username || u.password) throw new Error("A relay address cannot contain a name or password.");
  if (u.search || u.hash) throw new Error("A relay address cannot contain ? or #.");
  const local = u.hostname === "127.0.0.1" || u.hostname === "localhost";
  if (u.protocol === "ws:") {
    if (!(local && env.AETHER_REMOTE_INSECURE === "1")) throw new Error("The relay address must start with wss:// so the link is encrypted.");
  } else if (u.protocol !== "wss:") throw new Error("The relay address must start with wss://.");
  const path = u.pathname.replace(/\/+$/, "").replace(/\/api\/agent$/, "");
  return `${u.protocol}//${u.host}${path}`;
}

/**
 * createLink({ url(), identity(), name(), version, WebSocket, now, onReady, onFrame, onState, log, timers })
 *   identity()  → loaded identity { agentId, signPub, signKey } (private key cannot be exported)
 *   onReady(frame), onFrame(frame) after sign-in; onState({ state, lastError? })
 * → { start, stop, send, state, connected }
 */
export function createLink(o) {
  const WS = o.WebSocket || globalThis.WebSocket;
  const now = o.now || Date.now;
  const t = { pingMs: 25_000, silenceMs: 60_000, authTimeoutMs: 15_000, minBackoffMs: 1000, maxBackoffMs: 60_000, ...(o.timers || {}) };
  let ws = null, stopped = true, authed = false, sentAuth = false, attempt = 0, lastHeard = 0;
  let retryTimer = null, pingTimer = null, authTimer = null;
  let state = "off", lastError, fatal = false;

  const setState = (s, err) => { state = s; if (err !== undefined) lastError = err || undefined; o.onState?.({ state, lastError }); };
  const clearTimers = () => { clearTimeout(retryTimer); clearInterval(pingTimer); clearTimeout(authTimer); retryTimer = pingTimer = authTimer = null; };
  const raw = (sock, obj) => { try { if (sock && sock.readyState === 1) { sock.send(JSON.stringify(obj)); return true; } } catch { /* closed */ } return false; };

  function drop(sock, why, isFatal = false) {
    if (why) lastError = why;
    fatal = isFatal;
    try { sock?.close(1000); } catch { /* */ }
    if (sock === ws) onClose(sock);
  }

  function connect() {
    clearTimers();
    if (stopped) return;
    let url;
    try { url = o.url() + "/api/agent"; } catch (e) { setState("error", e.message); return; }
    setState("connecting");
    let sock;
    try { sock = new WS(url); } catch { setState("error", "Could not reach the relay. Check the address."); schedule(); return; }
    fatal = false;
    ws = sock; authed = false; sentAuth = false; lastHeard = now();
    authTimer = setTimeout(() => { if (!authed) drop(sock, "The relay did not answer in time."); }, t.authTimeoutMs);
    sock.addEventListener("message", (ev) => { onMessage(sock, ev).catch((e) => o.log?.warn?.("relay frame:", e?.message || e)); });
    sock.addEventListener("close", () => onClose(sock));
    sock.addEventListener("error", () => { if (!authed) lastError = "Could not reach the relay."; });
  }

  async function onMessage(sock, ev) {
    if (sock !== ws) return;
    lastHeard = now();
    const data = ev?.data;
    if (typeof data !== "string" || data.length > MAX_RELAY_FRAME) return; // binary or oversized: dropped unread
    let f;
    try { f = JSON.parse(data); } catch { return; }
    if (!isObj(f) || typeof f.t !== "string") return;

    if (!authed) {
      if (f.t === "challenge" && !sentAuth) {
        if (typeof f.nonce !== "string" || f.nonce.length < 16 || f.nonce.length > 128 || !B64U.test(f.nonce)) return drop(sock, "The relay sent a bad sign-in request.");
        const id = o.identity();
        if (!id) return drop(sock, "This Mac has no remote identity yet.");
        sentAuth = true;
        const sig = await signChallenge(id.signKey, f.nonce);
        raw(sock, { t: "auth", agentId: id.agentId, signPub: id.signPub, sig, name: String(o.name?.() || "Aether").slice(0, 40), version: String(o.version || "") });
        return;
      }
      if (f.t === "ready" && sentAuth) {
        authed = true; attempt = 0; lastError = undefined;
        clearTimeout(authTimer); authTimer = null;
        pingTimer = setInterval(() => {
          if (now() - lastHeard > t.silenceMs) return drop(sock, "The relay went quiet. Reconnecting.");
          raw(sock, { t: "ping" });
        }, t.pingMs);
        pingTimer.unref?.();
        setState("online", "");
        o.onReady?.(f);
        return;
      }
      if (f.t === "error") {
        const code = typeof f.code === "string" ? f.code.slice(0, 32) : "";
        return drop(sock, code === "E_AUTH" ? "The relay refused this Mac's sign-in." : "The relay refused the connection" + (code ? ` (${code.replace(/[^A-Z_]/g, "")}).` : "."), true);
      }
      return; // nothing else counts before sign-in
    }
    if (f.t === "ping") { raw(sock, { t: "pong" }); return; }
    if (f.t === "pong") return;
    o.onFrame?.(f);
  }

  function onClose(sock) {
    if (sock !== ws) return;
    ws = null;
    const was = authed;
    authed = false;
    clearTimers();
    if (was) o.onDown?.();
    if (stopped) return;
    setState(fatal ? "error" : "offline");
    fatal = false;
    schedule();
  }

  function schedule() {
    if (stopped) return;
    const base = Math.min(t.maxBackoffMs, t.minBackoffMs * 2 ** Math.min(attempt, 10));
    attempt++;
    const delay = Math.max(t.minBackoffMs, Math.round(base / 2 + Math.random() * (base / 2))); // jitter: half to all of the step
    retryTimer = setTimeout(connect, delay);
    retryTimer.unref?.();
  }

  return {
    start() { if (!stopped) return; stopped = false; attempt = 0; lastError = undefined; connect(); },
    /** Reconnect now with fresh settings (new URL or name). */
    restart() { if (stopped) return; const s = ws; ws = null; authed = false; clearTimers(); try { s?.close(1000); } catch { /* */ } attempt = 0; connect(); },
    stop() {
      stopped = true; clearTimers();
      const s = ws; ws = null;
      const was = authed; authed = false;
      try { s?.close(1000); } catch { /* */ }
      if (was) o.onDown?.();
      lastError = undefined;
      setState("off");
    },
    /** Send a frame to the relay after sign-in. → false when not connected. */
    send: (obj) => (authed ? raw(ws, obj) : false),
    get state() { return state; },
    get lastError() { return lastError; },
    get connected() { return authed; },
  };
}
