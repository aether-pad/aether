/**
 * live.ts — the desktop's live model. One set of subscriptions for the whole
 * OS; apps read cells instead of each opening their own streams. Every cell
 * starts empty and is filled only from the daemon (or the demo transport):
 * nothing is invented here.
 */
import type {
  AgentAction, AgentState, Approval, Decision, KeyStatus, MemoryGraph, MemoryLink, Memory, Portfolio, Position, SysStatus,
  Thought, TokenSnap, TrenchStatus, WalletSignal, Events, SecurityReport, VoiceStatus,
} from "../../../../shared/contract.ts";
import type { DesktopStatus, ChainState, CTokenSnap, CPosition, CPortfolio, CTrenchStatus } from "../../types/desktop.ts";
import { LINK_EVENT, DESKTOP_NS, DESKTOP_PREFS, type DesktopPrefs } from "../../types/desktop.ts";
import { call, on, status, isNoMethod } from "./bridge.ts";
import { Cell } from "./store.ts";

export const link = new Cell<DesktopStatus>({ connected: false, daemon: "starting", demo: false });
/** Methods the daemon actually has (from sys.methods). null until known. */
export const methods = new Cell<Set<string> | null>(null);
export const sys = new Cell<SysStatus | null>(null);
export const keys = new Cell<KeyStatus>({});
export const security = new Cell<SecurityReport | null>(null);
export const portfolio = new Cell<CPortfolio | null>(null);
export const trench = new Cell<CTrenchStatus | null>(null);
/** The trading chain and the chains the daemon knows (chain.get, chain.changed). null until known or on a daemon without chains. */
export const chain = new Cell<ChainState | null>(null);
export const agent = new Cell<{ state: AgentState; detail: string }>({ state: "idle", detail: "" });
export const thoughts = new Cell<Thought[]>([]);
export const lastAction = new Cell<AgentAction | null>(null);
export const actions = new Cell<AgentAction[]>([]);
export const tokens = new Cell<{ map: Map<string, CTokenSnap>; ver: number }>({ map: new Map(), ver: 0 }, 400);
export const decisions = new Cell<Decision[]>([], 250);
export const openPos = new Cell<Map<string, CPosition>>(new Map(), 200);
export const closedPos = new Cell<CPosition[]>([]);
export const approvals = new Cell<Approval[]>([]);
export const logs = new Cell<Events["log.line"][]>([], 300);
export const signals = new Cell<WalletSignal[]>([], 300);
export const voiceState = new Cell<{ state: VoiceStatus["state"]; level: number }>({ state: "off", level: 0 });
export const graph = new Cell<{ nodes: Map<string, MemoryGraph["nodes"][number] & { bornAt?: number }>; links: MemoryLink[]; ver: number; loaded: boolean }>({ nodes: new Map(), links: [], ver: 0, loaded: false }, 120);
export const recalls = new Cell<{ id: string; at: number }[]>([]);
/** The desktop app's own settings (config namespace "desktop"), defaults until the daemon answers. */
export const prefs = new Cell<DesktopPrefs>({ ...DESKTOP_PREFS });
const setPrefs = (v: unknown) => prefs.set({ ...DESKTOP_PREFS, ...((v && typeof v === "object" ? v : {}) as Partial<DesktopPrefs>) });
/** Events per second as seen by the desktop (all topics), for the strip. */
export const evRate = new Cell<number>(0, 500);

export const has = (m: string) => methods.get()?.has(m) ?? false;
const RING = (n: number) => <T,>(xs: T[], x: T) => { const out = xs.length >= n ? xs.slice(xs.length - n + 1) : xs.slice(); out.push(x); return out; };
const ring300 = RING(300), ring600 = RING(600), ring200 = RING(200);

async function safe<T>(m: string, p: object, fn: (r: T) => void) {
  if (methods.get() && !has(m)) return;
  try { fn((await call(m, p as Record<string, unknown>)) as T); } catch (e) { if (!isNoMethod(e)) console.warn(m, e); }
}

export async function loadGraph(force = false) {
  if (graph.get().loaded && !force) return;
  await safe<MemoryGraph>("memory.graph", { limit: 400 }, (g) => {
    const nodes = new Map(g.nodes.map((n) => [n.id, n]));
    graph.set({ nodes, links: g.links, ver: graph.get().ver + 1, loaded: true });
  });
}

/** Everything that belongs to the trading chain: loaded at boot and again after a chain switch. */
function loadTrading() {
  return Promise.all([
    safe<Portfolio>("portfolio.get", {}, (p) => portfolio.set(p)),
    safe<TrenchStatus>("trench.status", {}, (t) => trench.set(t)),
    safe<TokenSnap[]>("trench.feed", { lane: "all", limit: 300, sort: "score" }, (xs) => tokens.set({ map: new Map(xs.map((t) => [t.mint, t])), ver: tokens.get().ver + 1 })),
    safe<Decision[]>("trench.decisions", { limit: 200 }, (xs) => decisions.set(xs.slice().sort((a, b) => a.at - b.at))),
    safe<Position[]>("trade.positions", { status: "open" }, (xs) => openPos.set(new Map(xs.map((p) => [p.id, p])))),
    safe<Position[]>("trade.positions", { status: "closed", limit: 200 }, (xs) => closedPos.set(xs)),
  ]);
}

/** A chain switch (from this Mac, the phone or the agent): take the new state and reload the board for it. */
let chainReload: ReturnType<typeof setTimeout> | null = null;
export function applyChain(c: ChainState) {
  const was = chain.get();
  chain.set(c);
  if (was && was.trade === c.trade && was.watchOther === c.watchOther) return;
  if (chainReload) clearTimeout(chainReload);
  // the engine restarts on the new chain by itself; give it a moment before reading the board again
  chainReload = setTimeout(() => { chainReload = null; void loadTrading(); }, 600);
}

let booted = false;
async function bootstrap() {
  try { methods.set(new Set((await call("sys.methods")) as string[])); } catch { methods.set(new Set()); }
  await Promise.all([
    safe<SysStatus>("sys.status", {}, (s) => { sys.set(s); keys.set(s.keys); }),
    safe<SecurityReport>("sys.security", {}, (s) => security.set(s)),
    safe<ChainState>("chain.get", {}, (c) => chain.set(c)),
    loadTrading(),
    safe<{ state: AgentState; detail: string; thoughts: Thought[] }>("agent.state", {}, (a) => { agent.set({ state: a.state, detail: a.detail }); thoughts.set(a.thoughts.slice(-300)); }),
    safe<Approval[]>("agent.approvals", {}, (xs) => approvals.set(xs.filter((a) => a.status === "pending"))),
    safe<WalletSignal[]>("wallets.signals", { limit: 100 }, (xs) => signals.set(xs.slice().reverse())),
    safe<VoiceStatus>("voice.status", {}, (v) => voiceState.set({ state: v.state, level: 0 })),
    safe<Record<string, unknown>>("sys.config.get", { ns: DESKTOP_NS }, setPrefs),
  ]);
  if (graph.get().loaded) loadGraph(true);
}

let evCount = 0;
export function startLive() {
  if (booted) return;
  booted = true;

  on("*", () => { evCount++; });
  setInterval(() => { evRate.set(evCount); evCount = 0; }, 1000);

  const onLink = (s: DesktopStatus) => {
    const was = link.get();
    link.set(s);
    if (s.connected && (!was.connected || !methods.get())) bootstrap();
    if (!s.connected) methods.set(null);
  };
  on(LINK_EVENT, onLink);
  const poll = async () => { try { onLink(await status()); } catch { /* */ } };
  poll();
  setInterval(poll, 2500);
  setInterval(() => { if (link.get().connected) { safe<SysStatus>("sys.status", {}, (s) => { sys.set(s); keys.set(s.keys); }); } }, 10_000);
  setInterval(() => { if (link.get().connected) safe<SecurityReport>("sys.security", {}, (s) => security.set(s)); }, 30_000);

  on("sys.ready", () => bootstrap());
  on("sys.keys", (k) => keys.set(k));
  on("config.changed", (c) => { if (c.ns === DESKTOP_NS) setPrefs(c.value); });
  on("config.changed", (c) => { if (c.ns === "app" && sys.get()) sys.set({ ...sys.get()!, mode: (c.value as { mode: SysStatus["mode"] }).mode ?? sys.get()!.mode }); });
  on("log.line", (l) => logs.update((xs) => ring600(xs, l)));

  on("agent.state", (s) => agent.set(s));
  on("agent.thought", (t) => thoughts.update((xs) => ring300(xs, t)));
  on("agent.action", (a) => { lastAction.set(a); actions.update((xs) => ring200(xs, a)); });
  on("agent.approval", (a) => approvals.update((xs) => (a.status === "pending" ? [...xs.filter((x) => x.id !== a.id), a] : xs.filter((x) => x.id !== a.id))));

  on("trench.status", (t) => trench.set(t));
  on("chain.changed", (c: ChainState) => { if (c && typeof c === "object") applyChain(c); });
  on("config.changed", (c) => { if (c.ns === "chain" && has("chain.get")) safe<ChainState>("chain.get", {}, applyChain); });
  on("trench.token", (t) => { const c = tokens.get(); c.map.set(t.mint, t); tokens.set({ map: c.map, ver: c.ver + 1 }); });
  on("trench.drop", (d) => { const c = tokens.get(); if (c.map.delete(d.mint)) tokens.set({ map: c.map, ver: c.ver + 1 }); });
  on("trench.decision", (d) => decisions.update((xs) => ring600(xs, d)));

  on("trade.open", (p) => openPos.update((m) => new Map(m).set(p.id, p)));
  on("trade.update", (p) => openPos.update((m) => (p.status === "open" ? new Map(m).set(p.id, p) : m)));
  on("trade.close", (p) => {
    openPos.update((m) => { const n = new Map(m); n.delete(p.id); return n; });
    closedPos.update((xs) => [p, ...xs.filter((x) => x.id !== p.id)].slice(0, 300));
  });
  on("portfolio.update", (p) => portfolio.set(p));
  on("wallet.signal", (s) => signals.update((xs) => ring300(xs, s)));

  on("memory.new", (m: Memory) => {
    const g = graph.get();
    const { id, kind, title, summary, segments, importance, valence, pnlPct, createdAt, recalls: r } = m;
    g.nodes.set(id, { id, kind, title, summary, segments, importance, valence, pnlPct, createdAt, recalls: r, bornAt: performance.now() });
    graph.set({ ...g, ver: g.ver + 1 });
  });
  on("memory.link", (l) => { const g = graph.get(); g.links.push(l); graph.set({ ...g, ver: g.ver + 1 }); });
  on("memory.recall", (r) => {
    recalls.update((xs) => [...xs.filter((x) => performance.now() - x.at < 4000), { id: r.id, at: performance.now() }]);
    const n = graph.get().nodes.get(r.id);
    if (n) n.recalls++;
  });
  on("voice.state", (v) => voiceState.set({ state: v.state, level: v.level ?? 0 }));
}
