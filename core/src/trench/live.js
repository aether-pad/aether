/**
 * live.js — the live tape: one Solana RPC websocket with one `logsSubscribe`
 * on the pump program, plus PumpPortal's `subscribeNewToken` as a second
 * source of create metadata. Outbound only.
 *
 * Emits decoded events (decode.js) stamped with `at` (receive time, ms),
 * `slot` and `sig`. Reconnects with jittered exponential backoff; a socket
 * that goes quiet for `staleMs` is treated as dead. Exposes events/sec and
 * lag (receive time minus the event's on-chain timestamp; 1 s resolution).
 */
import { decodeLogs, PUMP_PROGRAM } from "./decode.js";

export const DEFAULT_RPC_WS = "wss://api.mainnet-beta.solana.com";
export const PUMPPORTAL_WS = "wss://pumpportal.fun/api/data";

/** Turn an http(s) RPC URL into its websocket form; leave ws(s) alone. */
export function wsUrlOf(url) {
  if (!url) return DEFAULT_RPC_WS;
  const u = String(url).trim();
  if (u.startsWith("ws://") || u.startsWith("wss://")) return u;
  if (u.startsWith("https://")) return "wss://" + u.slice(8);
  if (u.startsWith("http://")) return "ws://" + u.slice(7);
  return DEFAULT_RPC_WS;
}

/** Rolling rate meter: counts per second over the last `win` seconds. */
export function rateMeter(win = 10) {
  const buckets = new Float64Array(win);
  let sec = 0;
  const roll = (now) => {
    const s = Math.floor(now / 1000);
    if (s === sec) return;
    const gap = Math.min(win, s - sec);
    for (let i = 1; i <= gap; i++) buckets[(sec + i) % win] = 0;
    sec = s;
  };
  return {
    add(n = 1, now = Date.now()) { roll(now); buckets[sec % win] += n; },
    rate(now = Date.now()) { roll(now); let t = 0; for (let i = 0; i < win; i++) if (i !== sec % win) t += buckets[i]; return t / (win - 1); },
  };
}

/**
 * createLiveTape({ getRpcUrl, onEvent, onState, log, pumpportal = true })
 *   start(), stop(), stats() → { rpc, pumpportal, eventsPerSec, txPerSec, lagMs, reconnects, truncated, foreign, failedTx, lastAt }
 */
export function createLiveTape({ getRpcUrl = async () => null, onEvent, onState = () => {}, log = () => {}, pumpportal = true, staleMs = 20_000, commitment = "confirmed", lagReconnectMs = 15_000 }) {
  let running = false;
  let ws = null, pp = null;
  let rpcUp = false, ppUp = false;
  let backoff = 1000, ppBackoff = 2000;
  let lastMsg = 0, staleTimer = null, retryTimer = null, ppRetry = null;
  const evRate = rateMeter(10), txRate = rateMeter(10);
  let lagEma = 0, lagN = 0, lagSince = 0, lagKickAt = 0;
  const st = { truncated: 0, foreign: 0, failedTx: 0, duplicates: 0, reconnects: 0, lagReconnects: 0, events: 0, lastAt: 0 };
  // The public endpoint can deliver one signature twice (seen at "processed": ~48% repeats). Keep a small ring.
  const seen = new Set(), seenRing = new Array(8192); let seenIdx = 0;
  const firstTime = (sig) => {
    if (!sig) return true;
    if (seen.has(sig)) return false;
    const old = seenRing[seenIdx]; if (old) seen.delete(old);
    seenRing[seenIdx] = sig; seenIdx = (seenIdx + 1) % seenRing.length; seen.add(sig);
    return true;
  };

  const setState = () => onState({ rpc: rpcUp, pumpportal: ppUp });

  async function connectRpc() {
    if (!running) return;
    let url;
    try { url = wsUrlOf(await getRpcUrl()); } catch { url = DEFAULT_RPC_WS; }
    let sock;
    try { sock = new WebSocket(url); } catch (e) { log.warn?.("rpc ws construct failed"); return scheduleRpc(); }
    ws = sock;
    sock.onopen = () => {
      sock.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "logsSubscribe", params: [{ mentions: [PUMP_PROGRAM] }, { commitment }] }));
      lastMsg = Date.now();
    };
    sock.onmessage = (m) => {
      lastMsg = Date.now();
      let j;
      try { j = JSON.parse(m.data); } catch { return; }
      if (j.id === 1) {
        if (j.error) { log.warn?.("logsSubscribe refused: " + (j.error.message || "error")); sock.close(); return; }
        rpcUp = true; backoff = 1000; setState();
        log("tape: rpc subscribed");
        return;
      }
      const res = j.params?.result;
      if (!res?.value) return;
      const v = res.value;
      txRate.add();
      if (v.err) { st.failedTx++; return; }
      if (!firstTime(v.signature)) { st.duplicates++; return; }
      const evs = decodeLogs(v.logs || [], st);
      if (!evs.length) return;
      const at = Date.now();
      for (const ev of evs) {
        ev.at = at; ev.slot = res.context?.slot; ev.sig = v.signature;
        // Block time has 1 s resolution: centre it, then smooth.
        if (ev.ts) { const lag = at - ev.ts * 1000 - 500; lagEma = lagN++ ? lagEma * 0.98 + lag * 0.02 : lag; }
        evRate.add(1, at);
        st.events++; st.lastAt = at;
        try { onEvent(ev); } catch (e) { log.error?.("tape onEvent", e); }
      }
    };
    sock.onerror = () => {};
    sock.onclose = () => {
      if (ws === sock) { ws = null; if (rpcUp) { rpcUp = false; setState(); } }
      scheduleRpc();
    };
  }

  function scheduleRpc() {
    if (!running || retryTimer) return;
    st.reconnects++;
    const wait = Math.min(30_000, backoff) * (0.75 + Math.random() * 0.5);
    backoff = Math.min(30_000, backoff * 2);
    retryTimer = setTimeout(() => { retryTimer = null; connectRpc(); }, wait);
  }

  function connectPumpPortal() {
    if (!running || !pumpportal) return;
    let sock;
    try { sock = new WebSocket(PUMPPORTAL_WS); } catch { return schedulePp(); }
    pp = sock;
    sock.onopen = () => { sock.send(JSON.stringify({ method: "subscribeNewToken" })); ppUp = true; ppBackoff = 2000; setState(); };
    sock.onmessage = (m) => {
      let j;
      try { j = JSON.parse(m.data); } catch { return; }
      if (!j || j.txType !== "create" || typeof j.mint !== "string") return;
      const ev = {
        k: "P", mint: j.mint, name: str(j.name, 64), symbol: str(j.symbol, 24), uri: str(j.uri, 300),
        creator: str(j.traderPublicKey, 64), initialBuy: num(j.initialBuy), solAmount: num(j.solAmount),
        mcapSol: num(j.marketCapSol), pool: str(j.pool, 16), mayhem: j.is_mayhem_mode ? 1 : 0, at: Date.now(), sig: str(j.signature, 100),
      };
      try { onEvent(ev); } catch (e) { log.error?.("tape onEvent", e); }
    };
    sock.onerror = () => {};
    sock.onclose = () => { if (pp === sock) { pp = null; if (ppUp) { ppUp = false; setState(); } } schedulePp(); };
  }
  function schedulePp() {
    if (!running || !pumpportal || ppRetry) return;
    const wait = Math.min(60_000, ppBackoff) * (0.75 + Math.random() * 0.5);
    ppBackoff = Math.min(60_000, ppBackoff * 2);
    ppRetry = setTimeout(() => { ppRetry = null; connectPumpPortal(); }, wait);
  }

  return {
    start() {
      if (running) return;
      running = true;
      connectRpc();
      connectPumpPortal();
      staleTimer = setInterval(() => {
        if (ws && lastMsg && Date.now() - lastMsg > staleMs) { log.warn?.("tape: rpc socket quiet, reconnecting"); try { ws.close(); } catch { /* */ } }
        // A node that has fallen behind keeps sending, only late. The public
        // endpoint spreads connections over several nodes, so a new socket
        // often lands on a fresher one. At most once a minute.
        const now = Date.now();
        if (ws && rpcUp && lagReconnectMs > 0 && lagEma > lagReconnectMs) {
          lagSince ||= now;
          if (now - lagSince > 20_000 && now - lagKickAt > 60_000) {
            lagKickAt = now; lagSince = 0; st.lagReconnects++;
            log.warn?.(`tape: rpc feed ${Math.round(lagEma / 1000)} s behind, reconnecting`);
            lagEma = 0; lagN = 0; backoff = 250;
            try { ws.close(); } catch { /* */ }
          }
        } else lagSince = 0;
      }, 5000);
      staleTimer.unref?.();
    },
    stop() {
      running = false;
      clearInterval(staleTimer); clearTimeout(retryTimer); clearTimeout(ppRetry); retryTimer = ppRetry = null;
      try { ws?.close(); } catch { /* */ }
      try { pp?.close(); } catch { /* */ }
      ws = pp = null; rpcUp = ppUp = false; setState();
    },
    stats() {
      return { rpc: rpcUp, pumpportal: ppUp, eventsPerSec: round1(evRate.rate()), txPerSec: round1(txRate.rate()), lagMs: Math.round(lagEma), ...st };
    },
    get running() { return running; },
  };
}

const str = (v, n) => (typeof v === "string" ? v.slice(0, n) : undefined);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const round1 = (x) => Math.round(x * 10) / 10;
