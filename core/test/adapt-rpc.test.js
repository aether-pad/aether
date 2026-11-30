// Auto through the daemon: the one-time switch to Auto keeps the owner's strategy
// as its base (sizing included), the adapter starts with Auto and stops without it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "aether-adapt-"));
process.env.AETHER_HOME = home;
process.env.AETHER_KEYCHAIN = "memory";
const { startDaemon } = await import("../src/daemon.js");
const { connect } = await import("../src/client.js");
let d, c;
before(async () => {
  d = await startDaemon({ quiet: true, modules: ["sys", "memory", "trench"] });
  c = await connect({ client: "test" });
});
after(async () => { c?.close(); await d?.stop(); rmSync(home, { recursive: true, force: true }); });

test("first start: Auto becomes the strategy, starting from the one used before", async () => {
  const t = await c.call("sys.config.get", { ns: "trench" });
  const a = await c.call("sys.config.get", { ns: "adapt" });
  assert.equal(t.strategy, "auto");
  assert.equal(a.seedFrom, "balanced");
  assert.ok(a.migratedAt > 0);
});

test("Auto runs on the owner's strategy and sizing; shadows start and stop with it", async () => {
  await c.call("sys.config.set", { ns: "trench", patch: { tapeSource: "none", strategies: { mine: { name: "Mine", params: { sizePct: 0.3, startSol: 128, maxOpen: 2, lanes: "bonding", entryBonding: 55 } } } } });
  await c.call("sys.config.set", { ns: "adapt", patch: { seedFrom: "mine", shadows: 2 } });
  await c.call("trench.start", { strategy: "auto" });
  const st = await c.call("trench.adapt.status", {});
  assert.equal(st.running, true);
  assert.ok(st.shadows.some((s) => s.name === "confirm_scalper"));
  assert.ok(st.shadows.some((s) => s.kind === "champion"));
  const pf = await c.call("portfolio.get", {});
  assert.ok(pf);
  const schema = await c.call("sys.settings.schema", {});
  for (const ns of ["adapt", "gmgnfeed", "feedview"]) assert.ok(schema.some((s) => s.ns === ns), ns + " is in Settings");
  await c.call("trench.start", { strategy: "balanced" });
  assert.equal((await c.call("trench.adapt.status", {})).running, false);
  await c.call("trench.stop", {});
});
