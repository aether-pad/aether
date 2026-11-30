/**
 * The app is Aether. Its name wakes it, a passing mention ("into the ether") does not,
 * and saved names from earlier versions are renamed once.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.js";
import { createConfig } from "../src/config.js";
import { wake } from "../src/voice/turn.js";
import { renameToAether } from "../src/rename.js";

test("wake: the name opens or closes the sentence; the ordinary word does not wake it", () => {
  assert.deepEqual(wake("Hey Aether, what's the balance?"), { woke: true, rest: "What's the balance?" });
  assert.equal(wake("what's the balance, aether").woke, true);
  assert.equal(wake("aether").woke, true);
  assert.equal(wake("Ether, how are we doing").woke, true, "what the recogniser often writes");
  assert.equal(wake("it vanished into the ether").woke, false);
  assert.equal(wake("either way we should wait").woke, false);
  assert.equal(wake("I told aether yesterday that it was fine").woke, false);
  assert.equal(wake("hey aether, status", "attention").woke, true, "a wake word saved under the earlier name answers to the new one");
  assert.equal(wake("Hey ether open the feed").woke, true); // how the recogniser writes it sometimes
});

test("rename: saved Attention/V/Trencher/Trench names become Aether once; names the owner picked stay", () => {
  for (const old of ["Attention", "V", "Trencher", "Trench"]) {
    const config = createConfig(openDb(":memory:"));
    config.define("app", { mode: "paper", name: "Aether", onboarded: false });
    config.set("app", { name: old, onboarded: true });
    config.set("remote", { name: old + " on the Mac" });
    config.set("voice", { wakeWord: old.toLowerCase() });
    assert.equal(renameToAether(config), true);
    assert.equal(config.get("app").name, "Aether");
    assert.equal(config.get("app").onboarded, true);
    assert.equal(config.get("remote").name, "Aether on the Mac");
    assert.equal(config.get("voice").wakeWord, "aether");
    config.set("app", { name: old }); // chosen again after the rename: kept
    assert.equal(renameToAether(config), false);
    assert.equal(config.get("app").name, old);
  }
  const c2 = createConfig(openDb(":memory:"));
  c2.set("app", { name: "Rocky" });
  c2.set("voice", { wakeWord: "computer" });
  renameToAether(c2);
  assert.equal(c2.get("app").name, "Rocky");
  assert.equal(c2.get("voice").wakeWord, "computer");
});
