/**
 * client.js — talk to the Aether daemon over its Unix socket. Used by the CLI,
 * the desktop app's main process, and tests.
 *
 *   const aether = await connect({ client: "cli" });
 *   const pf = await aether.call("portfolio.get");
 *   aether.subscribe(["trade.", "agent."], (evt) => …);
 */
import net from "node:net";
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { PATHS } from "./paths.js";

export async function connect({ sockPath = PATHS.sock, token, client = "client", reconnect = false, onEvent } = {}) {
  const em = new EventEmitter();
  let sock = null, buf = "", nextId = 1, closed = false, topics = null;
  const pending = new Map();
  const readToken = () => token || readFileSync(PATHS.token, "utf8").trim();

  const failAll = (err) => { for (const p of pending.values()) { clearTimeout(p.timer); p.reject(err); } pending.clear(); };

  const raw = (method, params, timeoutMs = 30_000) => new Promise((resolve, reject) => {
    if (!sock || sock.destroyed) return reject(new Error("not connected"));
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("timeout: " + method)); }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    sock.write(JSON.stringify({ id, method, params: params || {} }) + "\n");
  });

  const open = () => new Promise((resolve, reject) => {
    const s = net.createConnection(sockPath);
    s.setEncoding("utf8");
    s.once("error", reject);
    s.once("connect", async () => {
      sock = s; buf = "";
      s.off("error", reject);
      s.on("error", () => {});
      try {
        const hello = await raw("hello", { token: readToken(), client });
        if (topics) await raw("sub", { topics });
        em.emit("open", hello);
        resolve(hello);
      } catch (e) { s.destroy(); reject(e); }
    });
    s.on("data", (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line) continue;
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        if (msg.event) { em.emit("event", msg); onEvent?.(msg); continue; }
        const p = pending.get(msg.id);
        if (!p) continue;
        pending.delete(msg.id); clearTimeout(p.timer);
        if (msg.error) { const e = new Error(msg.error.message); e.code = msg.error.code; p.reject(e); } else p.resolve(msg.result);
      }
    });
    s.on("close", () => {
      failAll(new Error("connection closed"));
      em.emit("close");
      if (reconnect && !closed) setTimeout(() => { if (!closed) open().catch(() => {}); }, 1000);
    });
  });

  const hello = await open();

  return {
    hello,
    call: (method, params, opts = {}) => raw(method, params, opts.timeoutMs),
    /** subscribe(["trade.", "agent."] | ["*"], cb) — prefix match; replaces earlier topics. */
    async subscribe(t, cb) {
      topics = t;
      if (cb) em.on("event", cb);
      return raw("sub", { topics: t });
    },
    on: (name, fn) => { em.on(name, fn); return () => em.off(name, fn); },
    get connected() { return !!sock && !sock.destroyed; },
    close() { closed = true; sock?.destroy(); },
  };
}
