#!/usr/bin/env node
/**
 * daemon.js — aetherd. One local process that owns the agent, the trench trader,
 * memory, intel and voice. Reached only through a Unix socket.
 *
 * Modules live in src/<name>/index.js and export `async function register(ctx)`
 * (optionally returning { start(), stop() }). ctx is described in docs/CONTRACT.md.
 */
import { ensureHome, PATHS } from "./paths.js";
import * as hooks from "./hooks.js";
import { migrateOldHome } from "./home-migrate.js";
import { openDb } from "./db.js";
import { createBus, createRpcServer, loadOrCreateToken, RpcError } from "./rpc.js";
import { createConfig } from "./config.js";
import { createLog } from "./log.js";
import * as keys from "./keychain.js";
import { createThoughts } from "./thoughts.js";

export const VERSION = "0.1.0";
// Order matters: later modules may use services earlier ones put on ctx.services.
const MODULES = ["sys", "llm", "memory", "intel", "trench", "market", "vault", "cook", "agent", "telegram", "voice", "remote"];

export async function startDaemon({ quiet = false, modules = MODULES } = {}) {
  const early = [];
  await migrateOldHome({ log: (m) => early.push(m) });
  await hooks.beforeStart({ log: (m) => early.push(m) });
  ensureHome();
  const bus = createBus();
  const log = createLog(PATHS.logs, bus, { quiet });
  for (const m of early) log(m);
  const db = openDb(PATHS.db);
  const config = createConfig(db, bus);
  const token = loadOrCreateToken(PATHS.token);
  const rpc = createRpcServer({ sockPath: PATHS.sock, token, bus, version: VERSION, log });

  const mind = createThoughts(bus);
  const ctx = {
    version: VERSION, paths: PATHS, bus, db, config, keys, log, RpcError,
    think: mind.think, act: mind.act, mind, // visible reasoning + UI actions (thoughts.js)
    rpc: { handle: rpc.handle, methods: rpc.methods, clients: rpc.clients, call: rpc.call, has: rpc.has },
    services: {}, // modules publish their public API here: ctx.services.memory, .trench, .llm …
    startedAt: Date.now(),
  };

  const loaded = [];
  for (const name of modules) {
    try {
      const mod = await import(`./${name}/index.js`);
      const life = (await mod.register(ctx)) || {};
      loaded.push({ name, ...life });
    } catch (e) {
      if (e?.code === "ERR_MODULE_NOT_FOUND" && String(e.message).includes(`/${name}/index.js`)) { log.warn(`module ${name}: not built yet`); continue; }
      log.error(`module ${name} failed to load:`, e);
    }
  }
  ctx.modules = loaded.map((m) => m.name);

  await rpc.listen();
  for (const m of loaded) {
    try { await m.start?.(); } catch (e) { log.error(`module ${m.name} failed to start:`, e); }
  }
  log(`aetherd ${VERSION} up — socket ${PATHS.sock} — modules: ${ctx.modules.join(", ")}`);
  bus.emit("sys.ready", { version: VERSION, modules: ctx.modules });

  let stopping = false;
  const stop = async () => {
    if (stopping) return; stopping = true;
    for (const m of [...loaded].reverse()) { try { await m.stop?.(); } catch (e) { log.error(`module ${m.name} stop:`, e); } }
    await rpc.close();
    try { db.close(); } catch { /* */ }
  };
  return { ctx, stop };
}

if (import.meta.main) {
  const { stop } = await startDaemon({ quiet: process.argv.includes("--quiet") }).catch((e) => { console.error(String(e?.message || e)); process.exit(1); });
  const bye = async () => { await stop(); process.exit(0); };
  process.on("SIGINT", bye);
  process.on("SIGTERM", bye);
  process.on("uncaughtException", (e) => console.error("uncaught:", e));
  process.on("unhandledRejection", (e) => console.error("unhandled:", e));
}
