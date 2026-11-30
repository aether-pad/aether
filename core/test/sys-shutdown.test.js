/**
 * sys.shutdown: the desktop app stops the daemon on a full Quit. Only the owner at the Mac may;
 * the phone, chats, voice, the agent and other modules are refused and nothing is scheduled.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "aether-shut-"));
process.env.AETHER_HOME = home;
process.env.AETHER_KEYCHAIN = "memory";

const { startDaemon } = await import("../src/daemon.js");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let d, rpc, stops = 0;
before(async () => {
  d = await startDaemon({ quiet: true, modules: ["sys"] });
  rpc = d.ctx.rpc;
  d.ctx.shutdown = () => { stops++; }; // stands in for the daemon's real stop path
});
after(async () => { await d.stop(); rmSync(home, { recursive: true, force: true }); });

test("the phone, chats, voice, the agent and other modules cannot stop the daemon", async () => {
  for (const client of ["remote", "telegram", "voice", "agent", "internal", "?"]) {
    await assert.rejects(rpc.call("sys.shutdown", {}, { client }), (e) => e.code === "E_FORBIDDEN", client);
  }
  await sleep(300);
  assert.equal(stops, 0, "nothing scheduled");
});

test("the desktop app stops it: replies first, then runs the stop path once", async () => {
  const r = await rpc.call("sys.shutdown", {}, { client: "desktop" });
  assert.deepEqual(r, { ok: true, stopping: true });
  assert.equal(stops, 0, "the reply goes out before the stop");
  await sleep(300);
  assert.equal(stops, 1);
});
