// When the agent's own windows close: after its action on that app is done and the app has been
// quiet for the delay. Runs the real autoClose.ts rule under node.
//   node --test desktop/test/autoclose.test.mjs
import { test, before } from "node:test";
import assert from "node:assert/strict";

let A;
before(async () => {
  globalThis.window = {};
  globalThis.document = { visibilityState: "hidden" };
  globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  A = await import("../src/renderer/os/autoClose.ts");
});

const win = (id, auto, inst = 1) => ({ id, auto, inst, x: 0, y: 0, w: 1, h: 1, min: false, params: {}, openedAt: 0 });

test("closes after the action is done and the delay has passed", () => {
  const r = new A.AutoCloser();
  const w = [win("brain", "close")];
  r.action({ id: "a1", app: "brain", status: "start" }, 1000);
  assert.deepEqual(r.due(w, 1000, 8000), []);
  assert.deepEqual(r.due(w, 30_000, 8000), [], "still running: never closes under a running action");
  r.action({ id: "a1", app: "brain", status: "done" }, 31_000);
  assert.deepEqual(r.due(w, 38_000, 8000), []);
  assert.deepEqual(r.due(w, 39_000, 8000), ["brain"]);
});

test("a failed action also ends it; new activity pushes the time back", () => {
  const r = new A.AutoCloser();
  const w = [win("x", "min")];
  r.action({ id: "b", app: "x", status: "start" }, 0);
  assert.deepEqual(r.due(w, 100, 8000), []);
  r.action({ id: "b", app: "x", status: "fail" }, 500);
  assert.deepEqual(r.due(w, 8400, 8000), []);
  assert.deepEqual(r.due(w, 8600, 8000, { x: 8000 }), [], "the pointer just worked there");
  assert.deepEqual(r.due(w, 16_000, 8000, { x: 8000 }), ["x"]);
});

test("unmarked windows never close; a lost done stops holding after a minute", () => {
  const r = new A.AutoCloser();
  r.action({ id: "c", app: "memory", status: "start" }, 0);
  assert.deepEqual(r.due([win("memory", undefined), win("chat", undefined, 2)], 100_000, 8000), []);
  assert.deepEqual(r.due([win("memory", "close")], A.STALE_MS - 1, 8000), []);
  assert.deepEqual(r.due([win("memory", "close")], A.STALE_MS + 8001, 8000), ["memory"]);
});

test("a marked window with no action seen (restored after a restart) waits the delay from first sight", () => {
  const r = new A.AutoCloser();
  const w = [win("kolscan", "close", 7)];
  assert.deepEqual(r.due(w, 50_000, 8000), []);
  assert.deepEqual(r.due(w, 58_000, 8000), ["kolscan"]);
});
