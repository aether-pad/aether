// The workspace rule: when the agent's space and yours split, when you are taken
// back to the agent, and when they merge. Pure logic, fake clock.
//   node --test desktop/test/spaces.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { SpaceMachine, DEFAULT_TIMES } from "../src/renderer/os/spaceLogic.ts";

const S = 1000;
const free = () => false;
const busy = () => true;

/** Tick every 250 ms from `from` to `to`; returns the effects that were not "none", with their times. */
function run(m, from, to, isBusy = free) {
  const out = [];
  for (let t = from; t <= to; t += 250) { const e = m.tick(t, isBusy); if (e !== "none") out.push([e, t]); }
  return out;
}

test("defaults: 30 s idle, 5 s countdown", () => {
  assert.equal(DEFAULT_TIMES.idleMs, 30 * S);
  assert.equal(DEFAULT_TIMES.countdownMs, 5 * S);
});

test("starts as one space, hands free", () => {
  const m = new SpaceMachine();
  assert.equal(m.s.split, false);
  assert.equal(m.s.view, "agent");
});

test("a click while the agent is idle does not split", () => {
  const m = new SpaceMachine();
  assert.equal(m.input(100 * S, "desk"), "none");
  assert.equal(m.s.split, false);
});

test("watching the tape alone is not working; thinking, acting and trading are", () => {
  const m = new SpaceMachine();
  m.agentState("watching");
  assert.equal(m.working(10 * S), false);
  for (const st of ["thinking", "acting", "trading"]) { m.agentState(st); assert.equal(m.working(10 * S), true, st); }
});

test("a click while the agent works splits, and you land in your own space", () => {
  const m = new SpaceMachine();
  m.action(10 * S);
  assert.equal(m.input(12 * S, "desk"), "fork");
  assert.deepEqual([m.s.split, m.s.view], [true, "you"]);
});

test("a click 8 s or more after the last action (state watching) does not split", () => {
  const m = new SpaceMachine();
  m.agentState("watching");
  m.action(10 * S);
  assert.equal(m.input(18 * S, "desk"), "none");
});

test("clicks on the orb or the pill never split", () => {
  const m = new SpaceMachine();
  m.action(10 * S);
  assert.equal(m.input(11 * S, "agent"), "none");
  assert.equal(m.input(11 * S, "other"), "none");
  assert.equal(m.s.split, false);
});

test("the agent acting while you were active in the last 30 s splits before the action lands", () => {
  const m = new SpaceMachine();
  m.input(100 * S, "desk"); // agent idle: no split
  assert.equal(m.action(120 * S), "fork");
  assert.equal(m.s.view, "you");
});

test("the agent acting when you have been away 30 s does not split (hands free)", () => {
  const m = new SpaceMachine();
  m.input(100 * S, "desk");
  assert.equal(m.action(130 * S), "none");
  assert.equal(m.s.split, false);
});

test("auto-return: 30 s without input, then a 5 s countdown, then the agent's view", () => {
  const m = new SpaceMachine();
  m.action(0);
  m.input(1 * S, "desk");
  const keep = setAgentBusy(m, 0, 60 * S); // the agent keeps acting every 4 s
  const ev = run(m, 1 * S, 40 * S);
  assert.deepEqual(ev, [["return", 36 * S]]);
  assert.equal(m.s.view, "agent");
  keep();
});

test("the countdown starts at 30 s and shows 5, 4, 3, 2, 1", () => {
  const m = new SpaceMachine();
  m.action(0); m.input(0, "desk");
  m.agentState("trading"); // working the whole time, never quiet
  run(m, 0, 29.75 * S);
  assert.equal(m.countdownLeft(29.75 * S), null);
  run(m, 30 * S, 30 * S);
  const seen = [];
  for (let t = 30 * S; t < 35 * S; t += 250) { m.tick(t, free); seen.push(m.countdownLeft(t)); }
  assert.deepEqual([...new Set(seen)], [5, 4, 3, 2, 1]);
  assert.equal(m.tick(35 * S, free), "return");
});

test("any click, key or scroll during the countdown cancels it and restarts the 30 s", () => {
  const m = new SpaceMachine();
  m.action(0); m.input(0, "desk"); m.agentState("trading");
  run(m, 0, 32 * S);
  assert.notEqual(m.countdownLeft(32 * S), null);
  m.input(32 * S, "desk");
  assert.equal(m.countdownLeft(32 * S), null);
  assert.deepEqual(run(m, 32.25 * S, 61.75 * S), []);
  assert.deepEqual(run(m, 62 * S, 67 * S), [["return", 67 * S]]);
});

test("a click on the pill (Stay) also cancels the countdown", () => {
  const m = new SpaceMachine();
  m.action(0); m.input(0, "desk"); m.agentState("trading");
  run(m, 0, 31 * S);
  m.input(31 * S, "agent");
  assert.equal(m.countdownLeft(31 * S), null);
  assert.equal(m.s.view, "you");
});

test("no return while you are mid-task, and the countdown starts fresh once you are not", () => {
  const m = new SpaceMachine();
  m.action(0); m.input(0, "desk"); m.agentState("trading");
  assert.deepEqual(run(m, 0, 120 * S, busy), []);
  assert.equal(m.s.view, "you");
  // mid-task ends at 120 s: a full 5 s countdown, then back
  assert.deepEqual(run(m, 120.25 * S, 126 * S), [["return", 125.25 * S]]);
});

test("becoming busy during the countdown stops it", () => {
  const m = new SpaceMachine();
  m.action(0); m.input(0, "desk"); m.agentState("trading");
  run(m, 0, 32 * S);
  assert.notEqual(m.countdownLeft(32 * S), null);
  m.tick(32.25 * S, busy);
  assert.equal(m.countdownLeft(32.25 * S), null);
});

test("watching the agent: any input in the desk takes you back to your space (wake)", () => {
  const m = new SpaceMachine();
  m.action(0); m.input(0, "desk"); m.agentState("trading");
  assert.equal(m.watch(), "show-agent");
  assert.equal(m.input(5 * S, "desk"), "wake");
  assert.equal(m.s.view, "you");
});

test("watching the agent: the orb and the pill do not wake you", () => {
  const m = new SpaceMachine();
  m.action(0); m.input(0, "desk"); m.watch();
  assert.equal(m.input(1 * S, "agent"), "none");
  assert.equal(m.s.view, "agent");
});

test("toggle switches both ways while split, and does nothing with one space", () => {
  const m = new SpaceMachine();
  assert.equal(m.toggle(0), "none");
  m.action(0); m.input(0, "desk");
  assert.equal(m.toggle(1 * S), "show-agent");
  assert.equal(m.toggle(2 * S), "show-you");
});

test("the spaces stay split while the agent keeps working, and merge when it has been quiet for 2 minutes", () => {
  const m = new SpaceMachine();
  m.action(0); m.input(0, "desk");
  m.agentState("watching");
  const ev = run(m, 0, 125 * S, busy); // busy: you stay in your space the whole time
  assert.deepEqual(ev, [["merge", 120 * S]]);
  assert.deepEqual([m.s.split, m.s.view], [false, "agent"]);
});

test("no merge while the agent is thinking, acting or trading", () => {
  const m = new SpaceMachine();
  m.action(0); m.input(0, "desk");
  m.agentState("thinking");
  assert.deepEqual(run(m, 0, 200 * S, busy), []);
  assert.equal(m.s.split, true);
});

test("after a merge, a click with the agent idle stays in the one space", () => {
  const m = new SpaceMachine();
  m.action(0); m.input(0, "desk");
  run(m, 0, 121 * S, busy);
  assert.equal(m.input(122 * S, "desk"), "none");
  assert.equal(m.s.split, false);
});

test("timers can be shortened (the ?idle=3 test switch)", () => {
  const m = new SpaceMachine({ idleMs: 3 * S });
  m.action(0); m.input(0, "desk"); m.agentState("trading");
  assert.deepEqual(run(m, 0, 9 * S), [["return", 8 * S]]);
});

/** Make the agent act every 4 s between from and to (without the clock running for real). */
function setAgentBusy(m, from, to) {
  const orig = m.tick.bind(m);
  let next = from;
  m.tick = (t, b) => { while (next <= Math.min(t, to)) { m.action(next); next += 4 * S; } return orig(t, b); };
  return () => { m.tick = orig; };
}
