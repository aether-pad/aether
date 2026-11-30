/**
 * rpc.js — the only way into the daemon: newline-delimited JSON over a Unix
 * domain socket (mode 0600 in a 0700 directory). No TCP, no HTTP.
 *
 *   → {"id":1,"method":"hello","params":{"token":"…","client":"desktop"}}
 *   ← {"id":1,"result":{"ok":true,"version":"0.1.0"}}
 *   → {"id":2,"method":"sub","params":{"topics":["trade.","agent."]}}   (prefix match, "*" = all)
 *   → {"id":3,"method":"portfolio.get","params":{}}
 *   ← {"id":3,"result":{…}}            or  {"id":3,"error":{"code":"E_…","message":"…"}}
 *   ← {"event":"trade.open","data":{…},"ts":1731480000000,"seq":42}
 */
import net from "node:net";
import { existsSync, unlinkSync, chmodSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";

const MAX_LINE = 4 * 1024 * 1024;
const MAX_BACKLOG = 16 * 1024 * 1024;

export class RpcError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function loadOrCreateToken(path) {
  if (existsSync(path)) {
    const t = readFileSync(path, "utf8").trim();
    if (/^[0-9a-f]{64}$/.test(t)) return t;
  }
  const t = randomBytes(32).toString("hex");
  writeFileSync(path, t + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
  return t;
}

/** Is a live daemon already answering on this socket? */
export function probe(sockPath, timeoutMs = 600) {
  return new Promise((resolve) => {
    if (!existsSync(sockPath)) return resolve(false);
    const s = net.createConnection(sockPath);
    const done = (v) => { s.destroy(); resolve(v); };
    s.setTimeout(timeoutMs, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

export function createBus() {
  const em = new EventEmitter();
  em.setMaxListeners(200);
  let seq = 0;
  return {
    /** emit(topic, data): internal listeners and every subscribed RPC client. */
    emit(topic, data) {
      const evt = { event: topic, data, ts: Date.now(), seq: ++seq };
      em.emit("*", evt);
      em.emit(topic, evt);
      return evt;
    },
    /** on(topic | "*", (evt) => …) → unsubscribe() */
    on(topic, fn) { em.on(topic, fn); return () => em.off(topic, fn); },
  };
}

export function createRpcServer({ sockPath, token, bus, version = "0.1.0", log = () => {} }) {
  const handlers = new Map();
  const conns = new Set();
  const tokenBuf = Buffer.from(token);

  const server = net.createServer((sock) => {
    const conn = { sock, authed: false, topics: null, client: "?", buf: "" };
    conns.add(conn);
    sock.setEncoding("utf8");
    sock.setNoDelay?.(true);

    const sendLine = (line) => {
      if (sock.destroyed) return;
      if (sock.writableLength > MAX_BACKLOG) { log("rpc: dropping slow client", conn.client); sock.destroy(); return; }
      sock.write(line);
    };
    const send = (obj) => sendLine(JSON.stringify(obj) + "\n");
    conn.sendLine = sendLine;

    const handle = async (msg) => {
      const { id, method, params = {} } = msg || {};
      if (typeof method !== "string") return send({ id, error: { code: "E_BAD_REQUEST", message: "method required" } });
      try {
        if (method === "hello") {
          const got = Buffer.from(String(params.token || ""));
          if (got.length !== tokenBuf.length || !timingSafeEqual(got, tokenBuf)) throw new RpcError("E_AUTH", "bad token");
          conn.authed = true;
          conn.client = String(params.client || "?").slice(0, 40);
          return send({ id, result: { ok: true, version, pid: process.pid } });
        }
        if (!conn.authed) throw new RpcError("E_AUTH", "hello first");
        if (method === "sub") {
          const topics = Array.isArray(params.topics) ? params.topics.map(String).slice(0, 64) : ["*"];
          conn.topics = topics.includes("*") ? ["*"] : topics;
          return send({ id, result: { ok: true, topics: conn.topics } });
        }
        if (method === "unsub") { conn.topics = null; return send({ id, result: { ok: true } }); }
        const fn = handlers.get(method);
        if (!fn) throw new RpcError("E_NO_METHOD", "unknown method: " + method);
        const result = await fn(params || {}, { client: conn.client });
        send({ id, result: result === undefined ? null : result });
      } catch (e) {
        if (!(e instanceof RpcError)) log("rpc error in", method, e?.stack || e);
        send({ id, error: { code: e?.code || "E_INTERNAL", message: String(e?.message || e) } });
        if (e?.code === "E_AUTH") sock.destroy();
      }
    };

    sock.on("data", (chunk) => {
      conn.buf += chunk;
      if (conn.buf.length > MAX_LINE) { sock.destroy(); return; }
      let i;
      while ((i = conn.buf.indexOf("\n")) >= 0) {
        const line = conn.buf.slice(0, i); conn.buf = conn.buf.slice(i + 1);
        if (!line.trim()) continue;
        let msg; try { msg = JSON.parse(line); } catch { send({ error: { code: "E_BAD_JSON", message: "bad json" } }); continue; }
        handle(msg);
      }
    });
    sock.on("error", () => {});
    sock.on("close", () => conns.delete(conn));
  });

  const off = bus.on("*", (evt) => {
    let line = null;
    for (const c of conns) {
      if (!c.authed || !c.topics) continue;
      if (c.topics[0] !== "*" && !c.topics.some((t) => evt.event.startsWith(t))) continue;
      if (line === null) line = JSON.stringify(evt) + "\n";
      c.sendLine(line);
    }
  });

  return {
    /** handle("ns.method", async (params, meta) => result) */
    handle(method, fn) {
      if (handlers.has(method)) throw new Error("duplicate rpc method: " + method);
      handlers.set(method, fn);
    },
    methods: () => [...handlers.keys()].sort(),
    has: (method) => handlers.has(method),
    /** In-process call: modules reach each other's RPC methods without a socket. */
    async call(method, params = {}, meta = { client: "internal" }) {
      const fn = handlers.get(method);
      if (!fn) throw new RpcError("E_NO_METHOD", "unknown method: " + method);
      const r = await fn(params || {}, meta);
      return r === undefined ? null : r;
    },
    clients: () => [...conns].filter((c) => c.authed).map((c) => c.client),
    async listen() {
      if (await probe(sockPath)) throw new Error("Aether daemon already running on " + sockPath);
      if (existsSync(sockPath)) unlinkSync(sockPath);
      await new Promise((resolve, reject) => { server.once("error", reject); server.listen(sockPath, resolve); });
      chmodSync(sockPath, 0o600);
    },
    async close() {
      off();
      for (const c of conns) c.sock.destroy();
      await new Promise((r) => server.close(() => r()));
      try { if (existsSync(sockPath)) unlinkSync(sockPath); } catch { /* */ }
    },
  };
}
