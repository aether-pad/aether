/**
 * Who may change the Telegram owner username: the owner on the Mac (desktop
 * app, CLI). Not the agent, not a Telegram chat, not a voice command, and not
 * the generic settings call. No bot token is set here, so nothing is polled.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "aether-tgo-"));
process.env.AETHER_HOME = home;
process.env.AETHER_KEYCHAIN = "memory";
delete process.env.AETHER_KEY_TELEGRAM;

const { startDaemon } = await import("../src/daemon.js");

let d, rpc;
before(async () => { d = await startDaemon({ quiet: true, modules: ["sys", "telegram"] }); rpc = d.ctx.rpc; });
after(async () => { await d.stop(); rmSync(home, { recursive: true, force: true }); });

test("the bot starts locked: no owner, no pairing code", async () => {
  const s = await rpc.call("telegram.status", {}, { client: "cli" });
  assert.equal(s.owner, undefined);
  assert.equal(s.pairCode, undefined);
  assert.equal(d.ctx.config.get("telegram").owner, "");
});

test("the desktop app and the CLI set the owner username", async () => {
  const s = await rpc.call("telegram.owner", { username: "@My_Handle" }, { client: "cli" });
  assert.equal(s.owner, "my_handle");
  assert.equal((await rpc.call("telegram.owner", { username: "https://t.me/Other_Name" }, { client: "desktop" })).owner, "other_name");
  await assert.rejects(rpc.call("telegram.owner", { username: "no spaces allowed" }, { client: "cli" }), (e) => e.code === "E_TELEGRAM" && /not a Telegram username/.test(e.message));
  await assert.rejects(rpc.call("telegram.owner", {}, { client: "cli" }), (e) => e.code === "E_BAD_REQUEST");
  assert.equal((await rpc.call("telegram.status", {}, { client: "cli" })).owner, "other_name", "a refused name changes nothing");
});

test("the agent, a Telegram chat and voice cannot change it", async () => {
  for (const client of ["agent", "telegram", "voice"]) {
    await assert.rejects(rpc.call("telegram.owner", { username: "attacker_1" }, { client }), (e) => e.code === "E_FORBIDDEN", client);
    await assert.rejects(rpc.call("telegram.owner", { username: "" }, { client }), (e) => e.code === "E_FORBIDDEN", client);
  }
  assert.equal(d.ctx.config.get("telegram").owner, "other_name");
});

test("the generic settings call cannot change it either, but still changes the rest", async () => {
  for (const client of ["agent", "desktop", "cli"]) await assert.rejects(rpc.call("sys.config.set", { ns: "telegram", patch: { owner: "attacker_1" } }, { client }), (e) => e.code === "E_FORBIDDEN", client);
  await assert.rejects(rpc.call("sys.config.set", { ns: "telegram", patch: { notifyTrades: false, owner: "attacker_1" } }, { client: "desktop" }), (e) => e.code === "E_FORBIDDEN");
  const c = await rpc.call("sys.config.set", { ns: "telegram", patch: { notifyTrades: false } }, { client: "desktop" });
  assert.equal(c.notifyTrades, false);
  assert.equal(c.owner, "other_name");
});

test("resetting the Telegram settings clears the owner, which locks the bot", async () => {
  await rpc.call("sys.config.reset", { ns: "telegram" }, { client: "desktop" });
  const s = await rpc.call("telegram.status", {}, { client: "cli" });
  assert.equal(s.owner, undefined);
  assert.equal(s.pairCode, undefined);
});
