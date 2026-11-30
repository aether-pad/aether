/**
 * spaces.ts — puts the workspace rule (spaceLogic.ts) on screen: listens for
 * the person's clicks, keys and scrolls, hears the agent's actions and state,
 * runs the idle timer and countdown, and switches the view.
 *
 * Mid-task (the countdown waits): a dialog or sheet is open ([role="dialog"],
 * [data-aether-busy], a strip pop-up), a text field you typed into still
 * holds unsent text (a field inside a <form>, or marked data-aether-draft),
 * a drag or a held mouse button, or the agent's window is in the background
 * and you left it with the cursor in a text field.
 *
 * Times can be shortened for tests in the UI's hash or query string:
 *   idle=<s>  countdown=<s>  merge=<s>   (for example #layout=deck&idle=3)
 */
import { Cell } from "../lib/store.ts";
import { agent } from "../lib/live.ts";
import { SpaceMachine, type InputZone, type SpaceEffect, type SpaceId } from "./spaceLogic.ts";
import { fork, merge, setView, shownSpace, spaces } from "./wm.ts";

const q = new URLSearchParams(location.hash.slice(1) + "&" + location.search.slice(1));
const secs = (k: string) => { const v = Number(q.get(k)); return Number.isFinite(v) && v > 0 ? v * 1000 : undefined; };
const times = Object.fromEntries(Object.entries({ idleMs: secs("idle"), countdownMs: secs("countdown"), mergeMs: secs("merge") }).filter(([, v]) => v !== undefined));
export const machine = new SpaceMachine(times);

/** What the pill shows. `countdown` is whole seconds left, or null. */
export const spaceUi = new Cell<{ split: boolean; view: SpaceId; countdown: number | null }>({ split: false, view: "agent", countdown: null });

function sync() {
  const s = machine.s;
  const cd = machine.countdownLeft(Date.now());
  const u = spaceUi.get();
  if (u.split !== s.split || u.view !== s.view || u.countdown !== cd) spaceUi.set({ split: s.split, view: s.view, countdown: cd });
}

/* ── focus: each space remembers where the cursor was ─────────────────── */
const focusMemo: Partial<Record<SpaceId, HTMLElement>> = {};
function leave(from: SpaceId) {
  const ae = document.activeElement as HTMLElement | null;
  if (ae && ae !== document.body && ae.closest(`.win[data-space="${from}"]`)) { focusMemo[from] = ae; ae.blur(); }
}
/** Called by the desk once the space on screen has rendered. */
export function restoreFocus(view: SpaceId) {
  const el = focusMemo[view];
  delete focusMemo[view];
  if (el?.isConnected && !el.closest("[inert]") && (document.activeElement === document.body || !document.activeElement)) el.focus({ preventScroll: true });
}

function apply(e: SpaceEffect) {
  if (e === "none") return sync();
  const before = shownSpace();
  if (e === "fork") fork();
  else if (e === "merge") { if (spaces.get().split) { leave(before); merge(); } }
  else { const to: SpaceId = e === "return" || e === "show-agent" ? "agent" : "you"; leave(before); setView(to); }
  sync();
}

/* ── mid-task ─────────────────────────────────────────────────────────── */
const typed = new Set<HTMLInputElement | HTMLTextAreaElement>();
const TEXT = /^(text|search|url|email|password|tel|number|)$/;
const isText = (el: EventTarget | null): el is HTMLInputElement | HTMLTextAreaElement =>
  el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && TEXT.test(el.type));
const inPerson = (el: Element) => !el.closest("[inert]");
let held = false;
let blurMidTask = false;

function draft(): boolean {
  for (const el of typed) {
    if (!el.isConnected) { typed.delete(el); continue; }
    if (!el.value.trim()) continue;
    if (el.hasAttribute("data-aether-nodraft")) continue;
    if (!(el.closest("form") || el.hasAttribute("data-aether-draft"))) continue;
    if (inPerson(el)) return true;
  }
  return false;
}
function dialog(): boolean {
  for (const el of document.querySelectorAll('[role="dialog"], [data-aether-busy], .strip .pop')) if (inPerson(el)) return true;
  return false;
}
const dragging = () => held || document.body.classList.contains("dragging") || !!document.querySelector(".orb.drag");
const textFocus = () => { const ae = document.activeElement; return !!ae && (isText(ae) || ae instanceof HTMLSelectElement || (ae as HTMLElement).isContentEditable) && inPerson(ae); };
/** The person is in the middle of something: no automatic return. */
export function midTask(): boolean {
  return dialog() || draft() || dragging() || (!document.hasFocus() && blurMidTask);
}

/* ── where an input happened ──────────────────────────────────────────── */
function zoneOf(t: EventTarget | null): InputZone {
  const el = t instanceof Element ? t : document.activeElement;
  if (!el || el === document.body || el === document.documentElement) return "desk";
  if (el.closest(".space-pill, .agent-layer")) return "agent";
  if (el.closest(".desk, .dock, .strip")) return "desk";
  return "other";
}

const MODS = new Set(["Shift", "Meta", "Control", "Alt", "CapsLock", "Fn", "OS", "Dead"]);
/** ⌘⇧A toggles between the agent's space and yours. */
export const isToggleKey = (e: KeyboardEvent) => e.metaKey && e.shiftKey && !e.altKey && !e.ctrlKey && e.code === "KeyA";

export function watch() { apply(machine.watch()); }
export function mine() { apply(machine.mine(Date.now())); }
export function toggleSpace() { apply(machine.toggle(Date.now())); }

/** Call when an agent.action arrives, before anything acts on it. */
export function beforeAgentAction() { apply(machine.action(Date.now())); }

let installed = false;
export function installSpaces() {
  if (installed) return () => {};
  installed = true;
  let swallow = false;
  const stop = (e: Event) => { e.preventDefault(); e.stopImmediatePropagation(); };

  const down = (e: PointerEvent) => {
    held = true;
    swallow = false;
    const fx = machine.input(Date.now(), zoneOf(e.target));
    // A click that wakes you from watching the agent only wakes: it must not land in the agent's space.
    if (fx === "wake") { stop(e); swallow = true; }
    apply(fx);
  };
  const up = (e: Event) => { if (e.type === "pointerup" || e.type === "pointercancel") held = false; if (swallow) { stop(e); if (e.type === "click") swallow = false; } };
  const key = (e: KeyboardEvent) => {
    if (MODS.has(e.key)) return;
    if (isToggleKey(e)) { stop(e); toggleSpace(); return; }
    const fx = machine.input(Date.now(), zoneOf(document.activeElement));
    // Plain keys only wake; shortcuts (⌘K …) go on to act in your space.
    if (fx === "wake" && !e.metaKey && !e.ctrlKey) stop(e);
    apply(fx);
  };
  const wheel = (e: WheelEvent) => apply(machine.input(Date.now(), zoneOf(e.target)));
  // a button released outside the window never sends pointerup here
  const move = (e: PointerEvent) => { if (held && e.buttons === 0) held = false; };
  const input = (e: Event) => { if (e.isTrusted && isText(e.target)) typed.add(e.target); };
  const submit = (e: Event) => { const f = e.target as HTMLFormElement; for (const el of typed) if (f.contains(el)) typed.delete(el); };
  const blur = () => { held = false; blurMidTask = textFocus() || dialog() || draft(); };
  const focusWin = () => { blurMidTask = false; };

  window.addEventListener("pointerdown", down, true);
  for (const t of ["pointerup", "pointercancel", "mousedown", "mouseup", "click", "dblclick", "auxclick", "contextmenu"]) window.addEventListener(t, up, true);
  window.addEventListener("keydown", key, true);
  window.addEventListener("wheel", wheel, { capture: true, passive: true });
  window.addEventListener("pointermove", move, { capture: true, passive: true });
  document.addEventListener("input", input, true);
  document.addEventListener("submit", submit, true);
  window.addEventListener("blur", blur);
  window.addEventListener("focus", focusWin);

  machine.agentState(agent.get().state);
  const offAgent = agent.subscribe(() => machine.agentState(agent.get().state));
  const tick = setInterval(() => apply(machine.tick(Date.now(), midTask)), 250);

  return () => {
    installed = false;
    window.removeEventListener("pointerdown", down, true);
    for (const t of ["pointerup", "pointercancel", "mousedown", "mouseup", "click", "dblclick", "auxclick", "contextmenu"]) window.removeEventListener(t, up, true);
    window.removeEventListener("keydown", key, true);
    window.removeEventListener("wheel", wheel, true);
    window.removeEventListener("pointermove", move, true);
    document.removeEventListener("input", input, true);
    document.removeEventListener("submit", submit, true);
    window.removeEventListener("blur", blur);
    window.removeEventListener("focus", focusWin);
    offAgent();
    clearInterval(tick);
  };
}
