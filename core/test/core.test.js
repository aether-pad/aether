import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "aether-test-"));
process.env.AETHER_HOME = home;
process.env.AETHER_KEYCHAIN = "memory";
process.env.AETHER_KEY_ANTHROPIC = "sk-test";

const { startDaemon } = await import("../src/daemon.js");
const { connect } = await import("../src/client.js");
const { PATHS } = await import("../src/paths.js");

let d, c;
before(async () => { d = await startDaemon({ quiet: true, modules: ["sys"] }); c = await connect({ client: "test" }); });
after(async () => { c.close(); await d.stop(); rmSync(home, { recursive: true, force: true }); });

test("socket and token are owner-only", () => {
  assert.equal(statSync(PATHS.sock).mode & 0o777, 0o600);
  assert.equal(statSync(PATHS.token).mode & 0o777, 0o600);
});

test("bad token is rejected", async () => {
  await assert.rejects(connect({ token: "0".repeat(64), client: "evil" }), /bad token/);
});

test("status, keys never leak values", async () => {
  const s = await c.call("sys.status");
  assert.equal(s.mode, "paper");
  assert.equal(s.keys.anthropic, true);
  assert.equal(JSON.stringify(s).includes("sk-test"), false);
  await c.call("sys.keys.set", { name: "gmgn", value: "abc123" });
  assert.equal((await c.call("sys.keys.status")).gmgn, true);
  await assert.rejects(c.call("sys.keys.set", { name: "nope", value: "x" }), /unknown key/);
});

test("no listening ports", async () => {
  const sec = await c.call("sys.security");
  assert.deepEqual(sec.ports, []);
  assert.equal(sec.checks.find((x) => x.id === "socket").ok, true);
});

test("config set/get and events; mode is guarded", async () => {
  const seen = [];
  await c.subscribe(["config."], (e) => seen.push(e));
  const v = await c.call("sys.config.set", { ns: "models", patch: { effort: "high" } });
  assert.equal(v.effort, "high");
  assert.equal(v.chat, "claude-opus-5-5");
  await assert.rejects(c.call("sys.config.set", { ns: "app", patch: { mode: "live" } }), /trade\.arm/);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(seen[0].event, "config.changed");
});

test("unknown method errors cleanly", async () => {
  await assert.rejects(c.call("nope.nope"), (e) => e.code === "E_NO_METHOD");
});
