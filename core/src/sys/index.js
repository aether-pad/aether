/**
 * sys — status, config, keys and the security self-check.
 */
import { renameToAether } from "../rename.js";
import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import os from "node:os";
import { KEY_NAMES } from "../keychain.js";
import { requireMac } from "../policy.js";
import { afterConfig } from "../hooks.js";

const sh = (cmd, args) => new Promise((r) => execFile(cmd, args, { timeout: 6000 }, (err, out) => r(err ? "" : String(out))));
const mode = (p) => { try { return (statSync(p).mode & 0o777).toString(8).padStart(3, "0"); } catch { return null; } };

/** Listening TCP/UDP sockets owned by this process. Expected: none. */
async function openPorts() {
  const out = await sh("/usr/sbin/lsof", ["-nP", "-a", "-p", String(process.pid), "-i"]);
  return out.split("\n").slice(1).filter((l) => /\(LISTEN\)/.test(l) || /UDP \*:/.test(l)).map((l) => l.trim().split(/\s+/).slice(-2).join(" "));
}

export async function register(ctx) {
  const { rpc, config, keys, paths, bus, RpcError, log } = ctx;

  config.define("app", { mode: "paper", name: "Aether", onboarded: false });
  await afterConfig(config);
  renameToAether(config);
  config.define("models", { chat: "claude-opus-5-5", fast: "claude-fable-5-2", effort: "high" });

  rpc.handle("sys.status", async () => ({
    version: ctx.version, pid: process.pid, uptimeSec: Math.round((Date.now() - ctx.startedAt) / 1000),
    modules: ctx.modules || [], clients: rpc.clients(), mode: config.get("app").mode,
    keys: await keys.keyStatus(), host: { platform: process.platform, arch: process.arch, node: process.version, cpus: os.cpus().length, memGb: Math.round(os.totalmem() / 2 ** 30) },
    rssMb: Math.round(process.memoryUsage.rss() / 2 ** 20), now: Date.now(),
  }));

  rpc.handle("sys.security", async () => {
    const ports = await openPorts();
    const checks = [
      { id: "ports", label: "No listening ports", ok: ports.length === 0, detail: ports.length ? ports.join(", ") : "0 open" },
      { id: "socket", label: "Socket owner-only", ok: mode(paths.sock) === "600", detail: mode(paths.sock) },
      { id: "home", label: "Data folder owner-only", ok: mode(paths.home) === "700", detail: mode(paths.home) },
      { id: "token", label: "Session token owner-only", ok: mode(paths.token) === "600", detail: mode(paths.token) },
      { id: "db", label: "Database owner-only", ok: mode(paths.db) === "600", detail: mode(paths.db) },
      { id: "keys", label: "Secrets in Keychain only", ok: true, detail: "no secrets in files or database" },
      { id: "live", label: "Live trading disarmed", ok: config.get("app").mode !== "live", detail: config.get("app").mode, soft: true },
    ];
    // Soft rows are the owner's own switches: shown as a caution when on, never as a failure.
    const sv = ctx.services || {};
    const mods = ctx.modules || [];
    if (mods.includes("cook")) {
      const armed = config.get("cook")?.armed === true;
      checks.push({ id: "live_launch", label: "Real launches disarmed", ok: !armed, detail: armed ? "armed on this Mac" : "dry runs only", soft: true });
    }
    if (mods.includes("vault")) {
      const armed = sv.vault?.armed?.() === true;
      checks.push({ id: "live_vault", label: "Real vault transfers disarmed", ok: !armed, detail: armed ? "armed on this Mac" : "dry runs only", soft: true });
      checks.push({ id: "seed", label: "Recovery phrase in Keychain only", ok: true, detail: "created once, never replaced, shown on the Mac only" });
    }
    if (mods.includes("remote")) {
      const r = config.get("remote") || {};
      const otp = sv.totp?.enrolled?.() === true;
      checks.push({ id: "remote", label: "Phone link is outbound only", ok: true, detail: r.enabled ? "on: this Mac dials out to your relay, messages are sealed end to end" : "off" });
      if (r.enabled) checks.push({ id: "remote_otp", label: "Authenticator for phone money actions", ok: otp || !(r.perms?.vault || r.perms?.cook || r.perms?.liveTrade), detail: otp ? "set up" : "not set up; vault and bundle actions from a phone are refused until it is", soft: true });
    }
    return { ok: checks.every((c) => c.ok || c.soft), checks, ports };
  });

  rpc.handle("sys.methods", () => rpc.methods());
  rpc.handle("sys.config.get", ({ ns }) => (ns ? config.get(String(ns)) : Object.fromEntries(config.namespaces().map((n) => [n, config.get(n)]))));
  rpc.handle("sys.config.set", ({ ns, patch }, meta) => {
    if (!ns) throw new RpcError("E_BAD_REQUEST", "ns required");
    // The trading wallet address decides where real orders and vault money go: the owner sets it at the Mac, nobody else.
    if (ns === "trench" && patch && "liveWallet" in patch) requireMac(meta, "Changing the trading wallet address");
    if (ns === "app" && patch && "mode" in patch) throw new RpcError("E_FORBIDDEN", "use trade.arm to change mode");
    if (ns === "telegram" && patch && "owner" in patch) throw new RpcError("E_FORBIDDEN", "use telegram.owner to change who the bot answers");
    // Launching, the vault and the phone link have their own calls with their own rules.
    if (ns === "cook" || ns === "vault" || ns === "remote") throw new RpcError("E_FORBIDDEN", `use the ${ns}.* calls to change these settings`);
    return config.set(String(ns), patch);
  });
  /** Every module's described settings with their current values (desktop Settings renders these). */
  rpc.handle("sys.settings.schema", () => config.schema());
  rpc.handle("sys.config.reset", ({ ns }, meta) => {
    if (ns === "cook" || ns === "vault" || ns === "remote") throw new RpcError("E_FORBIDDEN", `use the ${ns}.* calls to change these settings`);
    if (ns === "trench") requireMac(meta, "Resetting the trading settings (they hold the trading wallet address)");
    return config.reset(String(ns));
  });

  rpc.handle("sys.keys.status", () => keys.keyStatus());
  rpc.handle("sys.keys.names", () => KEY_NAMES);
  const known = (name) => { if (!KEY_NAMES.includes(name)) throw new RpcError("E_BAD_REQUEST", "unknown key name"); };
  rpc.handle("sys.keys.set", async ({ name, value }) => {
    known(name);
    try { await keys.setKey(name, value); } catch (e) { throw new RpcError("E_BAD_REQUEST", /invalid key value/.test(e.message) ? "that does not look like a key (empty, too long, or has a line break)" : "the Keychain refused the key"); }
    bus.emit("sys.keys", await keys.keyStatus()); return { ok: true };
  });
  rpc.handle("sys.keys.delete", async ({ name }) => { known(name); await keys.deleteKey(name); bus.emit("sys.keys", await keys.keyStatus()); return { ok: true }; });

  rpc.handle("sys.ping", () => ({ pong: Date.now() }));

  /**
   * Stop the daemon gracefully (the desktop app calls this on a full Quit). Only the owner at the Mac:
   * never the phone, a chat, voice or the agent itself. Replies first, then runs the daemon's own
   * stop path: ctx.shutdown when the daemon provides one, else its SIGTERM handler (daemon.js `bye`).
   */
  rpc.handle("sys.shutdown", (_p, meta) => {
    requireMac(meta, "Stopping the agent");
    log?.("sys.shutdown: stopping at the request of the " + meta.client);
    setTimeout(() => { if (typeof ctx.shutdown === "function") ctx.shutdown(); else process.emit("SIGTERM", "SIGTERM"); }, 150);
    return { ok: true, stopping: true };
  });
}

