// The window manager with two workspaces: split, act as the agent, switch, merge.
// Runs the real wm.ts under node with the few browser globals it touches stubbed.
//   node --test desktop/test/wm.test.mjs
import { test, before } from "node:test";
import assert from "node:assert/strict";

let W;
before(async () => {
  globalThis.window = {};
  globalThis.document = { visibilityState: "hidden" };
  globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  W = await import("../src/renderer/os/wm.ts");
});

const reset = () => {
  // back to one empty space with a known desk size
  if (W.spaces.get().split) W.merge();
  for (const id of Object.keys(W.wm.get().wins)) W.close(id);
  W.setArea({ w: 1400, h: 860 });
};

test("one space: wm is the agent record, and calls act on it", () => {
  reset();
  W.open("trenches");
  assert.equal(W.spaces.get().split, false);
  assert.ok(W.spaces.get().agent.wins.trenches);
  assert.equal(W.wm.get(), W.spaces.get().agent);
});

test("fork: your space is the same layout with the same instances; the agent's gets new ones", () => {
  reset();
  W.applyPreset("deck");
  const before = W.wm.get();
  W.fork();
  const s = W.spaces.get();
  assert.deepEqual([s.split, s.view], [true, "you"]);
  assert.equal(s.you, before, "your space is exactly what was on screen");
  assert.equal(W.wm.get(), before, "nothing on screen changes");
  for (const id of Object.keys(before.wins)) {
    const a = s.agent.wins[id], y = s.you.wins[id];
    assert.deepEqual([a.x, a.y, a.w, a.h, a.min], [y.x, y.y, y.w, y.h, y.min], id + " same place");
    assert.notEqual(a.inst, y.inst, id + " separate instance");
  }
  assert.deepEqual(s.agent.z, s.you.z);
});

test("agent actions change only the agent's space", () => {
  reset();
  W.applyPreset("deck");
  W.fork();
  const mine = W.wm.get();
  W.openAsAgent("brain");
  W.focusAsAgent("positions");
  W.asAgent(() => W.minimize("x"));
  const s = W.spaces.get();
  assert.equal(W.wm.get(), mine, "your space did not change at all");
  assert.ok(s.agent.wins.brain && !s.agent.wins.brain.min);
  assert.equal(s.agent.focus, "positions");
  assert.equal(s.agent.wins.x.min, true);
  assert.equal(s.you.wins.brain, undefined);
});

test("your calls change only your space", () => {
  reset();
  W.applyPreset("deck");
  W.fork();
  const agentBefore = W.spaces.get().agent;
  W.open("settings");
  W.snap("settings", "max");
  W.close("x");
  const s = W.spaces.get();
  assert.equal(s.agent, agentBefore, "the agent's space did not change");
  assert.equal(s.you.wins.settings.zone, "max");
  assert.equal(s.you.wins.x, undefined);
});

test("watching the agent shows its space; your space is kept for later", () => {
  reset();
  W.applyPreset("deck");
  W.fork();
  W.open("settings");
  const mine = W.spaces.get().you;
  W.setView("agent");
  assert.equal(W.wm.get(), W.spaces.get().agent);
  assert.equal(W.targetSpace(), "agent");
  W.setView("you");
  assert.equal(W.wm.get(), mine, "your arrangement comes back as it was");
});

test("merge: one space again, your layout wins and keeps its instances", () => {
  reset();
  W.applyPreset("deck");
  W.fork();
  W.open("settings");
  W.openAsAgent("brain");
  const mine = W.spaces.get().you;
  W.merge();
  const s = W.spaces.get();
  assert.deepEqual([s.split, s.you], [false, null]);
  assert.equal(s.agent, mine);
  assert.equal(W.wm.get(), mine);
  assert.equal(s.agent.wins.brain, undefined);
});

test("a desk resize refits both spaces", () => {
  reset();
  W.applyPreset("deck");
  W.fork();
  W.setArea({ w: 1000, h: 600 });
  const s = W.spaces.get();
  assert.equal(s.agent.area.w, 1000);
  assert.equal(s.you.area.w, 1000);
  assert.ok(s.agent.wins.trenches.w <= 1000 && s.you.wins.trenches.w <= 1000);
});

test("every window has an instance id, including ones restored or laid out by a preset", () => {
  reset();
  W.applyPreset("research");
  for (const w of Object.values(W.wm.get().wins)) assert.equal(typeof w.inst, "number");
});

/* ── geometry: a layout that fills the desk keeps filling it at any size ── */
const GAP = 6;
const visible = () => Object.values(W.wm.get().wins).filter((w) => !w.min);
/** Every visible window inside the desk with a GAP margin, the layout touching all four margins. */
function fills(area) {
  const ws = visible();
  for (const w of ws) {
    assert.ok(w.x >= GAP && w.y >= GAP && w.x + w.w <= area.w - GAP && w.y + w.h <= area.h - GAP, `${w.id} inside ${JSON.stringify(area)}: ${JSON.stringify([w.x, w.y, w.w, w.h])}`);
  }
  assert.equal(Math.min(...ws.map((w) => w.x)), GAP);
  assert.equal(Math.min(...ws.map((w) => w.y)), GAP);
  assert.equal(Math.max(...ws.map((w) => w.x + w.w)), area.w - GAP, "reaches the right edge");
  assert.equal(Math.max(...ws.map((w) => w.y + w.h)), area.h - GAP, "reaches the bottom");
  // exact GAP-wide gutters between neighbours that share an edge
  for (const a of ws) for (const b of ws) {
    if (a === b) continue;
    const overlapY = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) > 0;
    if (overlapY && b.x > a.x + a.w - 1 && b.x - (a.x + a.w) < 40) assert.equal(b.x - (a.x + a.w), GAP, `${a.id}|${b.id} gutter`);
  }
}

test("fromFrac and toFrac are inverses, and zones tile with exact gaps", () => {
  const a = { w: 1517, h: 943 };
  for (const r of [{ x: 6, y: 6, w: 700, h: 400 }, { x: 300, y: 120, w: 520, h: 610 }]) assert.deepEqual(W.fromFrac(W.toFrac(r, a), a), r);
  const l = W.zoneRect("left", a), r = W.zoneRect("right", a);
  assert.equal(r.x - (l.x + l.w), GAP);
  assert.equal(r.x + r.w, a.w - GAP);
  const t = ["l3", "c3", "r3"].map((z) => W.zoneRect(z, a));
  assert.equal(t[1].x - (t[0].x + t[0].w), GAP);
  assert.equal(t[2].x - (t[1].x + t[1].w), GAP);
  assert.equal(t[2].x + t[2].w, a.w - GAP);
  assert.deepEqual(W.zoneRect("max", a), { x: GAP, y: GAP, w: a.w - 2 * GAP, h: a.h - 2 * GAP });
});

test("full screen and back: the default layout fills the desk, no gaps, then returns exactly", () => {
  reset();
  W.setArea({ w: 1400, h: 860 });
  W.applyPreset("deck");
  fills({ w: 1400, h: 860 });
  const before = visible().map((w) => [w.id, w.x, w.y, w.w, w.h]);
  for (const area of [{ w: 1512, h: 945 }, { w: 1728, h: 1079 }, { w: 2560, h: 1410 }, { w: 1180, h: 700 }]) {
    W.setArea(area);
    fills(area);
  }
  W.setArea({ w: 1400, h: 860 });
  assert.deepEqual(visible().map((w) => [w.id, w.x, w.y, w.w, w.h]), before, "no drift after many resizes");
});

test("snapped and moved windows refit too", () => {
  reset();
  W.setArea({ w: 1400, h: 860 });
  W.open("trenches"); W.snap("trenches", "left");
  W.open("positions"); W.snap("positions", "right");
  W.setArea({ w: 1920, h: 1080 });
  fills({ w: 1920, h: 1080 });
  // a free window keeps its share of the desk
  W.open("brain");
  W.setRect("brain", { x: 706, y: 6, w: 688, h: 424 });
  W.setArea({ w: 1400, h: 860 });
  W.setArea({ w: 2800, h: 1720 });
  const b = W.wm.get().wins.brain;
  assert.ok(Math.abs(b.x - (6 + 2794 * (700 / 1914))) <= 1 && Math.abs(b.w - (2794 * (694 / 1914) - 6)) <= 1, JSON.stringify(b));
});

test("presets laid out before the desk was measured still fill it", () => {
  reset();
  W.setArea({ w: 1400, h: 860 });
  W.applyPreset("research");
  W.setArea({ w: 1873, h: 1011 });
  fills({ w: 1873, h: 1011 });
});

/* ── windows the agent opened by itself ── */
test("the agent's own windows are marked; yours and the layout's are not", () => {
  reset();
  W.applyPreset("deck");
  W.minimize("x");
  W.openAsAgent("brain");
  W.openAsAgent("x");
  W.openAsAgent("trenches");
  const s = W.spaces.get().agent;
  assert.equal(s.wins.brain.auto, "close");
  assert.equal(s.wins.x.auto, "min", "un-minimised layout window goes back to the dock");
  assert.equal(s.wins.trenches.auto, undefined, "layout window that was open stays");
  W.open("memory");
  assert.equal(W.wm.get().wins.memory.auto, undefined);
  W.dismissAuto("brain");
  W.dismissAuto("x");
  assert.equal(W.wm.get().wins.brain, undefined);
  assert.equal(W.wm.get().wins.x.min, true);
});

test("touching an agent window keeps it", () => {
  reset();
  W.openAsAgent("brain");
  W.claim("brain");
  assert.equal(W.wm.get().wins.brain.auto, undefined);
  W.dismissAuto("brain");
  assert.ok(W.wm.get().wins.brain, "still open");
  W.openAsAgent("memory");
  W.open("memory"); // you open it from the dock
  assert.equal(W.wm.get().wins.memory.auto, undefined);
  W.openAsAgent("kolscan");
  W.snap("kolscan", "left"); // you snap it
  assert.equal(W.wm.get().wins.kolscan.auto, undefined);
});
