/**
 * link.ts — the real transport. The main process owns the daemon socket:
 * connect, and if nothing answers start `aetherd` as a detached child with a
 * system Node 24+ (Electron's own Node may lack node:sqlite), then keep the
 * link up with backoff. Nothing here fabricates data: a call that cannot reach
 * the daemon rejects with E_OFFLINE.
 */
import { connect, type AetherClient } from "@aether/core/client";
import { PATHS } from "@aether/core/paths";
import { spawn, execFileSync } from "node:child_process";
import { existsSync, readdirSync, openSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BridgeEvent, DesktopStatus } from "../types/desktop.ts";

export interface Transport {
  call(method: string, params: unknown): Promise<unknown>;
  status(): DesktopStatus;
  stop(): void;
  /**
   * Stop the agent itself (a full Quit), within `maxMs`: ask the daemon to stop (sys.shutdown) and
   * wait for its socket to close. Never reconnects or starts a daemon again afterwards. Resolves
   * to how it went; never rejects and never takes longer than maxMs.
   */
  shutdown?(maxMs: number): Promise<"stopped" | "asked" | "offline" | "failed">;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** First Node >= 24 that has node:sqlite, or null. */
/**
 * The downloadable app (scripts/package.mjs) has no system Node to lean on: it runs its agent with its
 * own executable in Node mode. That executable is this process's, so it is recognised by path.
 */
const runsAsNode = (exe: string) => exe === process.execPath && !!process.versions.electron;
const nodeModeEnv = (exe: string): Record<string, string> => (runsAsNode(exe) ? { ELECTRON_RUN_AS_NODE: "1" } : {});

export function findSystemNode(): string | null {
  const cands: string[] = [];
  if (process.env.AETHER_NODE) cands.push(process.env.AETHER_NODE);
  for (const dir of (process.env.PATH || "").split(":")) if (dir) cands.push(join(dir, "node"));
  cands.push("/opt/homebrew/bin/node", "/usr/local/bin/node", "/opt/homebrew/opt/node@24/bin/node");
  const nvm = join(homedir(), ".nvm/versions/node");
  try {
    const vers = readdirSync(nvm).filter((v) => /^v\d+/.test(v)).sort((a, b) => Number(b.slice(1).split(".")[0]) - Number(a.slice(1).split(".")[0]));
    for (const v of vers) cands.push(join(nvm, v, "bin/node"));
  } catch { /* no nvm */ }
  cands.push(join(homedir(), ".volta/bin/node"));
  const seen = new Set<string>();
  for (const c of cands) {
    if (seen.has(c) || !existsSync(c)) continue;
    seen.add(c);
    try {
      const out = execFileSync(c, ["-e", "require('node:sqlite');process.stdout.write(process.versions.node)"], {
        timeout: 4000, env: { PATH: "/usr/bin:/bin", ...nodeModeEnv(c) }, stdio: ["ignore", "pipe", "ignore"],
      }).toString();
      if (Number(out.split(".")[0]) >= 24) return c;
    } catch { /* too old or no sqlite */ }
  }
  return null;
}

export function createLink(opts: { appPath: string; onEvent: (e: BridgeEvent) => void; onStatus: () => void; ownDaemon: boolean }): Transport {
  let client: AetherClient | null = null;
  let state: DesktopStatus["daemon"] = "starting";
  let note: string | undefined;
  let stopped = false;
  let spawnedAt = 0;
  let child: ReturnType<typeof spawn> | null = null;

  const set = (s: DesktopStatus["daemon"], n?: string) => {
    if (s === state && n === note) return;
    state = s; note = n; opts.onStatus();
  };

  function spawnDaemon(): boolean {
    if (Date.now() - spawnedAt < 20_000) return true; // one start in flight
    const node = findSystemNode();
    if (!node) { set("down", "no Node 24+ with node:sqlite found (set AETHER_NODE)"); return false; }
    const script = process.env.AETHER_DAEMON || join(opts.appPath, "..", "core", "src", "daemon.js");
    if (!existsSync(script)) { set("down", "agent not found at " + script); return false; }
    try { mkdirSync(PATHS.logs, { recursive: true, mode: 0o700 }); } catch { /* daemon creates it too */ }
    let errFd: number | "ignore" = "ignore";
    try { errFd = openSync(join(PATHS.logs, "desktop-spawn.log"), "a", 0o600); } catch { /* */ }
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.NODE_OPTIONS; // never pass --inspect or similar through
    Object.assign(env, nodeModeEnv(node));
    child = spawn(node, [script, "--quiet"], { env, detached: !opts.ownDaemon, stdio: ["ignore", "ignore", errFd] });
    child.on("exit", () => { child = null; });
    if (!opts.ownDaemon) child.unref();
    spawnedAt = Date.now();
    set("starting", "starting the agent with " + node);
    return true;
  }

  async function loop() {
    let attempt = 0;
    while (!stopped) {
      try {
        const c = await connect({ client: "desktop", onEvent: (evt) => opts.onEvent(evt) });
        client = c;
        attempt = 0;
        await c.subscribe(["*"]);
        set("running", undefined);
        await new Promise<void>((r) => c.on("close", () => r()));
        client = null;
        if (stopped) return;
        set("starting", "link dropped; reconnecting");
      } catch (e: any) {
        client = null;
        attempt++;
        const msg = String(e?.message || e);
        if (/bad token/.test(msg)) { set("down", "the agent rejected the session token"); await sleep(5000); continue; }
        // No socket or nobody answering: start one (once per 20 s), then retry.
        if (!spawnDaemon()) { await sleep(5000); continue; }
        if (attempt > 30) set("down", "the agent is not answering on " + PATHS.sock);
        await sleep(Math.min(3000, 250 * attempt));
      }
    }
  }
  loop();

  return {
    async call(method, params) {
      if (!client || !client.connected) throw Object.assign(new Error("daemon not connected"), { code: "E_OFFLINE" });
      // voice.install downloads a speech model (up to ~1.6 GB) and builds the helper: minutes, not seconds.
      const timeoutMs = method === "voice.install" ? 30 * 60_000 : method.startsWith("sim.") || method.startsWith("chat.") ? 120_000 : 30_000;
      return client.call(method, params ?? {}, { timeoutMs });
    },
    status: () => ({ connected: !!client?.connected, daemon: state, demo: false, note }),
    async shutdown(maxMs) {
      stopped = true; // from here on: no reconnect, no respawn
      const c = client;
      const t0 = Date.now();
      const left = () => Math.max(0, maxMs - (Date.now() - t0));
      if (!c || !c.connected) { if (opts.ownDaemon && child) child.kill("SIGTERM"); return "offline"; }
      const closed = new Promise<"stopped">((r) => c.on("close", () => r("stopped")));
      const timeout = (v: "asked" | "failed") => new Promise<typeof v>((r) => setTimeout(() => r(v), left()));
      const ask = async (): Promise<"asked" | "failed"> => {
        try { await c.call("sys.shutdown", {}, { timeoutMs: Math.max(200, left()) }); return "asked"; }
        catch (e: any) {
          // A daemon from before sys.shutdown: its SIGTERM handler is the same graceful stop.
          if (e?.code !== "E_NO_METHOD") return "failed";
          try {
            const st = (await c.call("sys.status", {}, { timeoutMs: Math.max(200, left()) })) as { pid?: number };
            if (st?.pid && st.pid !== process.pid) { process.kill(st.pid, "SIGTERM"); return "asked"; }
          } catch { /* fall through */ }
          return "failed";
        }
      };
      const r = await Promise.race([ask(), timeout("failed")]);
      if (r === "failed") { client?.close(); return r; }
      const done = await Promise.race([closed, timeout("asked")]);
      client?.close();
      return done;
    },
    stop() {
      stopped = true;
      client?.close();
      if (opts.ownDaemon && child) child.kill("SIGTERM");
    },
  };
}
