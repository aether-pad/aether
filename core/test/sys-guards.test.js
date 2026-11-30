/**
 * The generic settings calls and the money settings: the trading wallet address
 * is set at the Mac only, and the launch, vault and phone-link settings never
 * go through the generic calls at all.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "aether-sysg-"));
process.env.AETHER_HOME = home;
process.env.AETHER_KEYCHAIN = "memory";

const { startDaemon } = await import("../src/daemon.js");

const A = "So11111111111111111111111111111111111111112";
const B = "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R";

let d, rpc;
before(async () => { d = await startDaemon({ quiet: true, modules: ["sys", "trench"] }); rpc = d.ctx.rpc; });
after(async () => { await d.stop(); rmSync(home, { recursive: true, force: true }); });

test("the owner sets the trading wallet address at the Mac", async () => {
  const c = await rpc.call("sys.config.set", { ns: "trench", patch: { liveWallet: A } }, { client: "desktop" });
  assert.equal(c.liveWallet, A);
});

test("the agent, a phone, a Telegram chat, voice and other modules cannot change it", async () => {
  for (const client of ["agent", "remote", "telegram", "voice", "internal"]) {
    await assert.rejects(rpc.call("sys.config.set", { ns: "trench", patch: { liveWallet: B } }, { client }), (e) => e.code === "E_FORBIDDEN", client);
    await assert.rejects(rpc.call("sys.config.set", { ns: "trench", patch: { liveWallet: "" } }, { client }), (e) => e.code === "E_FORBIDDEN", client);
    await assert.rejects(rpc.call("sys.config.reset", { ns: "trench" }, { client }), (e) => e.code === "E_FORBIDDEN", client);
  }
  assert.equal(d.ctx.config.get("trench").liveWallet, A);
});

test("the agent can still change the other trading settings", async () => {
  const before = d.ctx.config.get("trench");
  const key = Object.keys(before).find((k) => typeof before[k] === "boolean");
  assert.ok(key, "a boolean trading setting exists");
  const c = await rpc.call("sys.config.set", { ns: "trench", patch: { [key]: !before[key] } }, { client: "agent" });
  assert.equal(c[key], !before[key]);
  assert.equal(c.liveWallet, A);
  await rpc.call("sys.config.set", { ns: "trench", patch: { [key]: before[key] } }, { client: "agent" });
});

test("launch, vault and phone-link settings never go through the generic calls", async () => {
  for (const ns of ["cook", "vault", "remote"]) {
    for (const client of ["desktop", "cli", "agent", "remote"]) {
      await assert.rejects(rpc.call("sys.config.set", { ns, patch: { armed: true } }, { client }), (e) => e.code === "E_FORBIDDEN", ns + " set " + client);
      await assert.rejects(rpc.call("sys.config.reset", { ns }, { client }), (e) => e.code === "E_FORBIDDEN", ns + " reset " + client);
    }
  }
});
