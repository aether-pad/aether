/**
 * wm.ts — the window manager's state: one window per app, z-order, focus,
 * snapping to halves and quarters, maximise / minimise, presets, persistence,
 * and the os.report the agent uses to know what is on screen.
 *
 * Two workspaces (see spaceLogic.ts for when they split and merge):
 *   "agent"  the live view of the agent working. Agent actions only change this one.
 *   "you"    the person's own window set, z-order and focus. Exists only while split.
 * While there is one space it is the "agent" record and both of you use it.
 * `wm` is always the space on screen, so code that reads it keeps working.
 * Every call (open, focus, snap …) acts on the space on screen, except inside
 * asAgent(), which acts on the agent's space. Persistence and os.report follow
 * the person's layout: "you" while split, else the one shared space.
 *
 * Each window record carries `inst`, the identity of its mounted app. When the
 * spaces split, the person keeps the instances that are on screen (scroll,
 * typed text and focus stay put) and the agent's space gets new ones.
 */
import type { AppId } from "../../../../shared/contract.ts";
import { Cell } from "../lib/store.ts";
import { call } from "../lib/bridge.ts";
import { APPS } from "./registry.ts";

export type Zone = "left" | "right" | "top" | "bottom" | "tl" | "tr" | "bl" | "br" | "max" | "l3" | "c3" | "r3";
export interface Rect { x: number; y: number; w: number; h: number }
/**
 * A window. `f` is where a free (unsnapped) window sits as fractions of the desk (see toFrac), so a
 * resize or full screen re-lays it out instead of leaving it at stale pixel sizes. `auto` marks a
 * window the agent brought up on its own: "close" (it opened it) or "min" (it un-minimised it); the
 * window goes back that way when the agent is done with it (autoClose.ts) unless you touch it first.
 */
export interface Win extends Rect { id: AppId; min: boolean; zone?: Zone; prev?: Rect; f?: Rect; auto?: "close" | "min"; params: Record<string, any>; openedAt: number; inst?: number }
export interface WMState { wins: Partial<Record<AppId, Win>>; z: AppId[]; focus: AppId | null; area: { w: number; h: number } }
export type SpaceId = "agent" | "you";
export interface Spaces { split: boolean; view: SpaceId; agent: WMState; you: WMState | null }

const KEY = "trencher.wm.v2";
const GAP = 6;

let instSeq = 1;
const nextInst = () => instSeq++;
const EMPTY: WMState = { wins: {}, z: [], focus: null, area: { w: 1400, h: 860 } };

/** Both workspaces. Read with useCell(spaces); change only through the functions below. */
export const spaces = new Cell<Spaces>({ split: false, view: "agent", agent: EMPTY, you: null });
/** The space on screen (compatible with the single-space wm of before). */
export const wm = new Cell<WMState>(EMPTY);

/** The space on screen: "agent" while there is one space. */
export const shownSpace = (s: Spaces = spaces.get()): SpaceId => (s.split ? s.view : "agent");
/** A space's windows. "you" falls back to the shared space while there is one. */
export const spaceState = (sp: SpaceId, s: Spaces = spaces.get()): WMState => (sp === "you" && s.you ? s.you : s.agent);

function put(next: Spaces) {
  spaces.set(next);
  wm.set(spaceState(shownSpace(next), next));
}

let actor: SpaceId | null = null;
/** The space a wm call acts on now: the agent's inside asAgent(), else the one on screen. */
export function targetSpace(): SpaceId {
  const s = spaces.get();
  return !s.split || actor === "agent" ? "agent" : s.view;
}
/** Run wm calls on the agent's space (for agent actions). Nothing in the person's space changes. */
export function asAgent<T>(fn: () => T): T {
  const prev = actor;
  actor = "agent";
  try { return fn(); } finally { actor = prev; }
}
export const openAsAgent = (id: AppId, params?: Record<string, any>, opts: { focus?: boolean } = {}) => asAgent(() => open(id, params, opts));
export const focusAsAgent = (id: AppId) => asAgent(() => focus(id));
/** Is this the person's layout (the one persisted and reported)? */
const personal = (sp: SpaceId, s: Spaces) => !s.split || sp === "you";

/** Split: the person keeps what is on screen, window for window; the agent's space gets fresh instances of the same layout. */
export function fork() {
  const s = spaces.get();
  if (s.split) return;
  const wins: WMState["wins"] = {};
  for (const [k, w] of Object.entries(s.agent.wins) as [AppId, Win][]) wins[k] = { ...w, params: { ...w.params }, inst: nextInst() };
  put({ split: true, view: "you", you: s.agent, agent: { ...s.agent, wins, z: [...s.agent.z] } });
}

/** Back to one space; the person's layout wins. */
export function merge() {
  const s = spaces.get();
  if (!s.split) return;
  put({ split: false, view: "agent", agent: s.you ?? s.agent, you: null });
  save();
  report();
}

/** Show a space (only while split). */
export function setView(view: SpaceId) {
  const s = spaces.get();
  if (!s.split || s.view === view) return;
  put({ ...s, view });
}
export const snapPreview = new Cell<Rect | null>(null);
/** When the agent last worked in each app (dock dots, window badge). */
export const agentTouch = new Cell<Partial<Record<AppId, number>>>({});

/* ── geometry: everything is a fraction of the desk, turned into pixels for the size it has now ── */
type Area = { w: number; h: number };
/**
 * Pixels for a fractional rect. Each cell of the desk is (area - GAP) * fraction wide including one
 * gap; edges are rounded (not sizes), so neighbours share an edge exactly and every tiling leaves a
 * GAP-wide gutter between windows and at the desk's edges, at any size.
 */
export function fromFrac(f: Rect, a: Area): Rect {
  const ex = (t: number) => Math.round(GAP + (a.w - GAP) * t), ey = (t: number) => Math.round(GAP + (a.h - GAP) * t);
  const x = ex(f.x), y = ey(f.y);
  return { x, y, w: ex(f.x + f.w) - GAP - x, h: ey(f.y + f.h) - GAP - y };
}
/** The fractions of a pixel rect on a desk of this size (the inverse of fromFrac). */
export function toFrac(r: Rect, a: Area): Rect {
  const W = Math.max(1, a.w - GAP), H = Math.max(1, a.h - GAP);
  return { x: (r.x - GAP) / W, y: (r.y - GAP) / H, w: (r.w + GAP) / W, h: (r.h + GAP) / H };
}
const T = 1 / 3;
const ZONES: Record<Zone, Rect> = {
  max: { x: 0, y: 0, w: 1, h: 1 }, left: { x: 0, y: 0, w: 0.5, h: 1 }, right: { x: 0.5, y: 0, w: 0.5, h: 1 },
  top: { x: 0, y: 0, w: 1, h: 0.5 }, bottom: { x: 0, y: 0.5, w: 1, h: 0.5 },
  tl: { x: 0, y: 0, w: 0.5, h: 0.5 }, tr: { x: 0.5, y: 0, w: 0.5, h: 0.5 }, bl: { x: 0, y: 0.5, w: 0.5, h: 0.5 }, br: { x: 0.5, y: 0.5, w: 0.5, h: 0.5 },
  l3: { x: 0, y: 0, w: T, h: 1 }, c3: { x: T, y: 0, w: T, h: 1 }, r3: { x: 2 * T, y: 0, w: T, h: 1 },
};

export function zoneRect(zone: Zone, a: Area = wm.get().area): Rect {
  return fromFrac(ZONES[zone], a);
}

/**
 * Where a window goes on a desk of a new size: a snapped window fills its zone again, a free one
 * keeps its place and size as fractions of the desk, so a layout
 * that filled the desk still fills it after a resize or full screen, with the same gaps.
 */
export function refit(w: Win, from: Area, to: Area): Win {
  if (w.zone) return { ...w, ...zoneRect(w.zone, to) };
  const f = w.f ?? toFrac(w, from);
  // No app minimum here: the presets tile below some minimums too, and a tiling must stay a tiling.
  return { ...w, ...clamp(fromFrac(f, to), to), f };
}

function clamp(r: Rect, a: Area = wm.get().area): Rect {
  const w = Math.min(r.w, a.w), h = Math.min(r.h, a.h);
  return { w, h, x: Math.max(0, Math.min(r.x, a.w - Math.min(w, 120))), y: Math.max(0, Math.min(r.y, a.h - 28)) };
}

function commit(fn: (s: WMState) => WMState) {
  const all = spaces.get();
  const sp = targetSpace();
  const cur = spaceState(sp, all);
  const next = fn(cur);
  if (next === cur) return;
  put({ ...all, [sp]: next });
  if (personal(sp, all)) { save(); report(); }
}

export function open(id: AppId, params?: Record<string, any>, opts: { focus?: boolean } = {}) {
  const focus = opts.focus ?? true;
  const byAgent = actor === "agent";
  commit((s) => {
    const wins = { ...s.wins };
    let w = wins[id];
    if (!w) {
      const def = APPS[id];
      const n = Object.keys(wins).length;
      const base = clamp({ x: 40 + (n % 6) * 34, y: 24 + (n % 6) * 30, w: def.size[0], h: def.size[1] }, s.area);
      w = { id, ...base, f: toFrac(base, s.area), min: false, params: params || {}, openedAt: Date.now(), inst: nextInst(), ...(byAgent ? { auto: "close" as const } : {}) };
    } else {
      // The agent bringing back a window you had minimised puts it away again later; you opening it keeps it.
      const auto = byAgent ? (w.auto ?? (w.min ? "min" as const : undefined)) : undefined;
      w = { ...w, min: false, auto, params: params ? { ...w.params, ...params } : w.params };
    }
    wins[id] = w;
    const z = focus ? [...s.z.filter((x) => x !== id), id] : s.z.includes(id) ? s.z : [id, ...s.z];
    return { ...s, wins, z, focus: focus ? id : s.focus };
  });
}

export function close(id: AppId) {
  commit((s) => {
    const wins = { ...s.wins };
    delete wins[id];
    const z = s.z.filter((x) => x !== id);
    const vis = z.filter((x) => !wins[x]?.min);
    return { ...s, wins, z, focus: s.focus === id ? vis[vis.length - 1] ?? null : s.focus };
  });
}

export function focus(id: AppId) {
  const s = spaceState(targetSpace());
  if (!s.wins[id] || (s.focus === id && s.z[s.z.length - 1] === id && !s.wins[id]?.min)) return;
  commit((s) => ({ ...s, z: [...s.z.filter((x) => x !== id), id], focus: id, wins: s.wins[id]?.min ? { ...s.wins, [id]: { ...s.wins[id]!, min: false } } : s.wins }));
}

export function minimize(id: AppId) {
  commit((s) => {
    const w = s.wins[id];
    if (!w) return s;
    const wins = { ...s.wins, [id]: { ...w, min: true, auto: undefined } };
    const vis = s.z.filter((x) => x !== id && !wins[x]?.min);
    return { ...s, wins, focus: s.focus === id ? vis[vis.length - 1] ?? null : s.focus };
  });
}

export function setRect(id: AppId, r: Rect) {
  commit((s) => {
    const w = s.wins[id];
    if (!w) return s;
    const c = clamp(r, s.area);
    return { ...s, wins: { ...s.wins, [id]: { ...w, ...c, f: toFrac(c, s.area), zone: undefined, prev: undefined, auto: actor === "agent" ? w.auto : undefined } } };
  });
}

export function snap(id: AppId, zone: Zone | null) {
  commit((s) => {
    const w = s.wins[id];
    if (!w) return s;
    const auto = actor === "agent" ? w.auto : undefined;
    if (!zone) { const r = clamp(w.prev || w, s.area); return { ...s, wins: { ...s.wins, [id]: { ...w, ...r, f: toFrac(r, s.area), zone: undefined, prev: undefined, auto } } }; }
    const prev = w.zone ? w.prev : { x: w.x, y: w.y, w: w.w, h: w.h };
    return { ...s, wins: { ...s.wins, [id]: { ...w, ...zoneRect(zone, s.area), zone, prev, min: false, auto } }, z: [...s.z.filter((x) => x !== id), id], focus: id };
  });
}

export function toggleMax(id: AppId) {
  const w = spaceState(targetSpace()).wins[id];
  if (!w) return;
  snap(id, w.zone === "max" ? null : "max");
}

export function setArea(area: { w: number; h: number }) {
  const all = spaces.get();
  const s = all.agent;
  if (Math.abs(s.area.w - area.w) < 1 && Math.abs(s.area.h - area.h) < 1) return;
  const fit = (st: WMState): WMState => {
    const wins: WMState["wins"] = {};
    for (const [k, w] of Object.entries(st.wins) as [AppId, Win][]) wins[k] = refit(w, st.area, area);
    return { ...st, area, wins };
  };
  put({ ...all, agent: fit(all.agent), you: all.you ? fit(all.you) : null });
  save();
}

/** You touched this window (click, scroll, typing): it is yours now and never closes by itself. */
export function claim(id: AppId) {
  if (actor === "agent" || !spaceState(targetSpace()).wins[id]?.auto) return;
  commit((s) => { const w = s.wins[id]; return w?.auto ? { ...s, wins: { ...s.wins, [id]: { ...w, auto: undefined } } } : s; });
}

/** The agent is done with a window it brought up: close it, or minimise it again, in the agent's space. */
export function dismissAuto(id: AppId) {
  const w = spaceState("agent").wins[id];
  if (!w?.auto) return;
  asAgent(() => (w.auto === "close" ? close(id) : minimize(id)));
}

export function cycle(dir = 1) {
  const s = spaceState(targetSpace());
  const vis = s.z.filter((x) => !s.wins[x]?.min);
  if (vis.length < 2) return;
  if (dir > 0) focus(vis[0]);
  else { const top = vis[vis.length - 1]; commit((st) => ({ ...st, z: [top, ...st.z.filter((x) => x !== top)], focus: vis[vis.length - 2] })); }
}

/* ── presets ─────────────────────────────────────────────────────────── */
type Layout = [AppId, Zone | Rect][];
const frac = (x: number, y: number, w: number, h: number): Rect => ({ x, y, w, h });

export const PRESETS: Record<string, { name: string; short: string; key: string; layout: Layout; hint: string }> = {
  deck: { name: "Trading deck", short: "Deck", key: "1", hint: "Feed, Positions, Wallets, X", layout: [["trenches", frac(0, 0, 0.56, 1)], ["positions", frac(0.56, 0, 0.44, 0.58)], ["wallets", frac(0.56, 0.58, 0.22, 0.42)], ["x", frac(0.78, 0.58, 0.22, 0.42)]] },
  brain: { name: "Brain view", short: "Brain", key: "2", hint: "Brain, Memory, Positions", layout: [["brain", frac(0, 0, 0.64, 1)], ["memory", frac(0.64, 0, 0.36, 0.6)], ["recorder", frac(0.64, 0.6, 0.36, 0.4)]] },
  research: { name: "Research", short: "Research", key: "3", hint: "X, KOLscan, Wallets, Chat", layout: [["x", frac(0, 0, 0.32, 1)], ["kolscan", frac(0.32, 0, 0.36, 0.55)], ["wallets", frac(0.32, 0.55, 0.36, 0.45)], ["chat", frac(0.68, 0, 0.32, 1)]] },
  lab: { name: "Sim lab", short: "Lab", key: "4", hint: "Sim Lab, Settings, Recorder", layout: [["simlab", frac(0, 0, 0.66, 1)], ["settings", frac(0.66, 0, 0.34, 0.6)], ["recorder", frac(0.66, 0.6, 0.34, 0.4)]] },
};

export function applyPreset(name: keyof typeof PRESETS | string) {
  const p = PRESETS[name];
  if (!p) return;
  commit((s) => {
    const wins: WMState["wins"] = {};
    // Everything else is minimised rather than closed, so its state survives.
    for (const [k, w] of Object.entries(s.wins) as [AppId, Win][]) wins[k] = { ...w, min: true };
    const order: AppId[] = [];
    for (const [id, z] of p.layout) {
      const f = typeof z === "string" ? undefined : z;
      const r = f ? fromFrac(f, s.area) : zoneRect(z as Zone, s.area);
      const old = s.wins[id];
      wins[id] = { id, ...r, f, min: false, zone: f ? undefined : (z as Zone), params: old?.params || {}, openedAt: old?.openedAt || Date.now(), inst: old?.inst ?? nextInst() };
      order.push(id);
    }
    const z = [...s.z.filter((x) => !order.includes(x)), ...order];
    return { ...s, wins, z, focus: order[0] };
  });
}

export function minimizeAll() {
  commit((s) => {
    const wins: WMState["wins"] = {};
    for (const [k, w] of Object.entries(s.wins) as [AppId, Win][]) wins[k] = { ...w, min: true };
    return { ...s, wins, focus: null };
  });
}

/* ── persistence + os.report ───────────────────────────────────────── */
let saveT: ReturnType<typeof setTimeout> | null = null;
let noSave = false;
/** The person's layout: their space while split, else the one shared space. */
const mine = () => { const s = spaces.get(); return s.split && s.you ? s.you : s.agent; };
function save() {
  if (noSave) return;
  if (saveT) clearTimeout(saveT);
  saveT = setTimeout(() => {
    const s = mine();
    try { localStorage.setItem(KEY, JSON.stringify({ wins: s.wins, z: s.z, focus: s.focus, area: s.area })); } catch { /* storage unavailable */ }
  }, 400);
}

export function restore(opts: { skip?: boolean } = {}) {
  if (opts.skip) { noSave = true; return false; }
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return false;
    const v = JSON.parse(raw) as WMState;
    const wins: WMState["wins"] = {};
    for (const [k, w] of Object.entries(v.wins || {}) as [AppId, Win][]) if (APPS[k]) wins[k] = { ...w, params: w.params || {}, inst: nextInst() };
    const st: WMState = { wins, z: (v.z || []).filter((x) => wins[x]), focus: v.focus && wins[v.focus] ? v.focus : null, area: v.area || spaces.get().agent.area };
    put({ split: false, view: "agent", agent: st, you: null });
    return Object.keys(wins).length > 0;
  } catch { return false; }
}

let lastReport = "";
let reportT: ReturnType<typeof setTimeout> | null = null;
export function report() {
  if (reportT) clearTimeout(reportT);
  reportT = setTimeout(() => {
    const s = mine();
    const openIds = s.z.filter((x) => !s.wins[x]?.min);
    const msg = { open: openIds, focused: s.focus ?? undefined };
    const key = JSON.stringify(msg);
    if (key === lastReport) return;
    call("os.report", msg).then(() => { lastReport = key; }).catch(() => { /* E_NO_METHOD until the agent module lands */ });
  }, 800);
}

export function touch(app: AppId) {
  agentTouch.update((t) => ({ ...t, [app]: Date.now() }));
}
