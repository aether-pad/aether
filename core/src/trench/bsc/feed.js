/**
 * bsc/feed.js — the BSC tape: Four.meme and Flap launches and trades, read
 * from public BSC nodes. Outbound only, read-only.
 *
 *   1. A websocket `eth_subscribe("logs")` on the two launchpad contracts
 *      (publicnode answers it; ~0.7 s behind the chain when checked).
 *   2. While the socket is down, or quiet for `quietMs`, eth_getLogs is polled
 *      over the HTTP pool (evm-rpc.js, with failover) every `pollMs`.
 *   3. After a reconnect the blocks missed in between are fetched once
 *      (at most `maxBackfill` blocks; older ones are skipped and counted).
 *
 * Logs are de-duplicated on (tx, log index), grouped per transaction in chain
 * order, decoded (decode.js) and turned into engine events (assemble.js).
 * Same stats shape as the Solana tape (live.js).
 */
import { decodeBscLog, WATCHED, FOUR_HELPER, FLAP_PORTAL, SEL, callData, parseFourInfo, parseFlapV5, abiString } from "./decode.js";
import { createAssembler } from "./assemble.js";
import { rateMeter } from "../live.js";
import { BSC_WS_URL } from "../../chain/evm-rpc.js";

export function createBscTape({ rpc, getWsUrl = async () => BSC_WS_URL, onEvent, onState = () => {}, log = () => {}, pollMs = 1500, quietMs = 15_000, maxBackfill = 600, WebSocketImpl = globalThis.WebSocket, now = Date.now }) {
  let running = false, ws = null, wsUp = false, backoff = 1000, retry = null, pollTimer = null, lastWsMsg = 0;
  let lastBlock = 0; // highest block whose logs are handled
  let polling = false;
  const evRate = rateMeter(10);
  let lagEma = 0, lagN = 0;
  const st = { events: 0, logs: 0, duplicates: 0, removed: 0, skippedBlocks: 0, reconnects: 0, polls: 0, pollErrors: 0, lastAt: 0, source: "off" };
  const seen = new Set(), ring = new Array(16384); let ri = 0;
  const first = (k) => { if (seen.has(k)) return false; const old = ring[ri]; if (old) seen.delete(old); ring[ri] = k; ri = (ri + 1) % ring.length; seen.add(k); return true; };

  const assembler = createAssembler({
    now,
    lookup: async (venue, token) => {
      const r = venue === "four" ? parseFourInfo(await rpc.ethCall(FOUR_HELPER, callData(SEL.fourInfo, token))) : parseFlapV5(await rpc.ethCall(FLAP_PORTAL, callData(SEL.flapV5, token)));
      if (r && r.quote === "0x0000000000000000000000000000000000000000") {
        // the coin's own name and symbol (ERC-20 name() / symbol()), display data only
        const [sym, name] = await Promise.all([rpc.ethCall(token, SEL.symbol).catch(() => ""), rpc.ethCall(token, SEL.name).catch(() => "")]);
        r.symbol = abiString(sym, 24); r.name = abiString(name, 64);
      }
      return r;
    },
    emit: (ev) => {
      if (ev.ts) { const lag = ev.at - ev.ts * 1000 - 250; lagEma = lagN++ ? lagEma * 0.98 + lag * 0.02 : lag; }
      evRate.add(1, ev.at); st.events++; st.lastAt = ev.at;
      try { onEvent(ev); } catch (e) { log.error?.("bsc tape onEvent", e); }
    },
  });

  let chain = Promise.resolve();
  /** Handle a batch of raw logs (any order); serialised so events stay in chain order. */
  function handleLogs(logs) {
    const fresh = [];
    for (const l of logs) {
      if (l.removed) { st.removed++; continue; }
      const k = l.transactionHash + ":" + l.logIndex;
      if (!first(k)) { st.duplicates++; continue; }
      fresh.push(l);
    }
    if (!fresh.length) return chain;
    st.logs += fresh.length;
    fresh.sort((a, b) => parseInt(a.blockNumber, 16) - parseInt(b.blockNumber, 16) || parseInt(a.logIndex, 16) - parseInt(b.logIndex, 16));
    const hi = parseInt(fresh[fresh.length - 1].blockNumber, 16);
    const raw = fresh.map(decodeBscLog).filter(Boolean);
    chain = chain.then(() => assembler.ingest(raw)).catch((e) => log.warn?.("bsc tape: batch failed " + (e?.message || e)));
    if (hi > lastBlock) lastBlock = hi;
    return chain;
  }

  /* websocket logs come one per message; collect for 100 ms so a transaction is handled whole */
  let buf = [], flushT = null;
  const queue = (l) => { buf.push(l); if (!flushT) flushT = setTimeout(() => { flushT = null; const b = buf; buf = []; handleLogs(b); }, 100); };

  async function catchUp() {
    if (polling || !running) return;
    polling = true;
    try {
      const head = await rpc.blockNumber();
      if (!lastBlock) lastBlock = head - 2;
      let from = lastBlock + 1;
      if (head - from > maxBackfill) { st.skippedBlocks += head - maxBackfill - from; from = head - maxBackfill; }
      if (from <= head) {
        st.polls++;
        const logs = await rpc.getLogs({ fromBlock: from, toBlock: head, address: WATCHED });
        await handleLogs(logs);
        if (head > lastBlock) lastBlock = head;
      }
    } catch (e) { st.pollErrors++; log.warn?.("bsc tape: poll failed " + String(e?.message || e).slice(0, 120)); }
    finally { polling = false; }
  }

  async function connect() {
    if (!running || !WebSocketImpl) return;
    let url = BSC_WS_URL;
    try { url = (await getWsUrl()) || BSC_WS_URL; } catch { /* default */ }
    let sock;
    try { sock = new WebSocketImpl(url); } catch { return schedule(); }
    ws = sock;
    sock.onopen = () => { lastWsMsg = now(); sock.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_subscribe", params: ["logs", { address: WATCHED }] })); };
    sock.onmessage = (m) => {
      lastWsMsg = now();
      let j; try { j = JSON.parse(m.data); } catch { return; }
      if (j.id === 1) {
        if (j.error || !j.result) { log.warn?.("bsc tape: subscribe refused"); try { sock.close(); } catch { /* */ } return; }
        wsUp = true; backoff = 1000; st.source = "ws"; onState({ rpc: true, source: "ws" });
        log("bsc tape: subscribed");
        catchUp(); // fill the gap since the last block we handled
        return;
      }
      const l = j.params?.result;
      if (l && l.topics) queue(l);
    };
    sock.onerror = () => {};
    sock.onclose = () => {
      if (ws === sock) { ws = null; if (wsUp) { wsUp = false; st.source = "poll"; onState({ rpc: false, source: "poll" }); } }
      schedule();
    };
  }
  function schedule() {
    if (!running || retry) return;
    st.reconnects++;
    const wait = Math.min(30_000, backoff) * (0.75 + Math.random() * 0.5);
    backoff = Math.min(30_000, backoff * 2);
    retry = setTimeout(() => { retry = null; connect(); }, wait);
  }

  return {
    start() {
      if (running) return;
      running = true; st.source = "poll";
      connect();
      pollTimer = setInterval(() => {
        // poll whenever the socket is not carrying the feed (down, or silent: a node can keep a dead subscription open)
        const quiet = !wsUp || now() - lastWsMsg > quietMs;
        if (quiet) { if (wsUp && ws) { log.warn?.("bsc tape: socket quiet, reconnecting"); try { ws.close(); } catch { /* */ } } catchUp(); }
      }, pollMs);
      pollTimer.unref?.();
      catchUp();
    },
    stop() {
      running = false;
      clearInterval(pollTimer); clearTimeout(retry); clearTimeout(flushT); retry = flushT = null; pollTimer = null;
      try { ws?.close(); } catch { /* */ }
      ws = null; wsUp = false; st.source = "off"; onState({ rpc: false, source: "off" });
    },
    stats() { return { rpc: wsUp || st.polls > st.pollErrors, eventsPerSec: Math.round(evRate.rate() * 10) / 10, lagMs: Math.round(lagEma), lastBlock, ...st, assembler: assembler.stats(), pool: rpc.health?.() }; },
    get running() { return running; },
    _handleLogs: handleLogs, // tests
  };
}
