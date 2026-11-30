/**
 * The one-time copy from the app's earlier names: an Attention (or older) data folder is copied
 * into the Aether one, with the database renamed, the desktop profile kept, nothing overwritten
 * and the old folder left exactly as it was.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const root = mkdtempSync(join(tmpdir(), "at-mig-"));
const legacy = join(root, "Attention");
const home = join(root, "Aether");
process.env.AETHER_HOME = home;
process.env.AETHER_LEGACY_HOME = legacy;
process.env.AETHER_KEYCHAIN = "memory";

mkdirSync(join(legacy, "memory"), { recursive: true });
mkdirSync(join(legacy, "desktop"), { recursive: true });
writeFileSync(join(legacy, "memory", "note.md"), "kept");
writeFileSync(join(legacy, "desktop", "Preferences"), "{}");
writeFileSync(join(legacy, "token"), "old-token");
writeFileSync(join(legacy, "attention.sock"), "");
{
  const { openDb } = await import("../src/db.js");
  const { createConfig } = await import("../src/config.js");
  const { createBus } = await import("../src/rpc.js");
  const db = openDb(join(legacy, "attention.db"));
  createConfig(db, createBus());
  db.run("INSERT INTO config (key, json, updated_at) VALUES (?, ?, ?)", "telegram", JSON.stringify({ owner: "someone" }), 1);
  db.run("INSERT INTO config (key, json, updated_at) VALUES (?, ?, ?)", "app", JSON.stringify({ name: "Attention", onboarded: true, mode: "paper", attentionRenamed: 5 }), 1);
  db.close();
}

const { startDaemon } = await import("../src/daemon.js");

test("the earlier data folder is copied to Aether on first start, once; old names are renamed; the old folder is untouched", async () => {
  const d = await startDaemon({ quiet: true, modules: ["sys"] });
  try {
    assert.equal(existsSync(join(home, "aether.db")), true, "database renamed");
    assert.equal(existsSync(join(legacy, "attention.db")), true, "the old database is still there");
    assert.equal(readFileSync(join(legacy, "memory", "note.md"), "utf8"), "kept", "old files are still there");
    assert.equal(readFileSync(join(legacy, "token"), "utf8"), "old-token");
    assert.equal(existsSync(join(home, "attention.db")), false, "no database under the old name in the new folder");
    assert.equal(existsSync(join(home, "attention.sock")), false, "the old socket is not copied");
    assert.equal(readdirSync(home).some((n) => n.startsWith(".migrating-")), false, "no leftovers");
    { const old = new DatabaseSync(join(legacy, "attention.db")); assert.equal(JSON.parse(old.prepare("SELECT json FROM config WHERE key = ?").get("app").json).name, "Attention", "the old database is not rewritten"); old.close(); }
    assert.equal(readFileSync(join(home, "memory", "note.md"), "utf8"), "kept");
    assert.equal(existsSync(join(home, "desktop", "Preferences")), true, "desktop profile kept");
    assert.notEqual(readFileSync(join(home, "token"), "utf8").trim(), "old-token", "the token is per start");
    const row = d.ctx.db.get("SELECT json FROM config WHERE key = ?", "telegram");
    assert.deepEqual(JSON.parse(row.json), { owner: "someone" }, "saved settings came along");
    assert.equal(d.ctx.config.get("app").name, "Aether");
    assert.equal(d.ctx.config.get("app").onboarded, true);
  } finally { await d.stop(); }

  // A second start copies nothing again: what changed in the new folder stays.
  writeFileSync(join(legacy, "memory", "later.md"), "made by the old app afterwards");
  const { migrateOldHome } = await import("../src/home-migrate.js");
  assert.deepEqual(await migrateOldHome(), { migrated: false });
  assert.equal(existsSync(join(home, "memory", "later.md")), false);
  rmSync(root, { recursive: true, force: true });
});

test("a folder from before that (trencher.db) is found too", async () => {
  const { LEGACY_HOMES } = await import("../src/paths.js");
  assert.deepEqual(LEGACY_HOMES.map((l) => l.db), ["attention.db", "trencher.db"]);
});
