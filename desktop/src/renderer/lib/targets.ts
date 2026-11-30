/**
 * targets.ts — resolve a data-aether-target key ("token:<mint>", "position:<id>",
 * "memory:<id>", "wallet:<addr>", "btn:<name>") to a rectangle on screen.
 * DOM elements carry data-aether-target; canvases (the brain) register resolvers.
 */
type Resolver = (id: string) => DOMRect | null;
const resolvers = new Map<string, Set<Resolver>>(); // by prefix ("memory")

export function registerResolver(prefix: string, fn: Resolver) {
  if (!resolvers.has(prefix)) resolvers.set(prefix, new Set());
  resolvers.get(prefix)!.add(fn);
  return () => { resolvers.get(prefix)?.delete(fn); };
}

const visible = (r: DOMRect) => r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;

/** Is the point actually showing (not under another window)? */
function onTop(el: Element, r: DOMRect) {
  const x = Math.min(innerWidth - 1, Math.max(0, r.left + Math.min(r.width / 2, 40)));
  const y = Math.min(innerHeight - 1, Math.max(0, r.top + r.height / 2));
  const hit = document.elementFromPoint(x, y);
  return !!hit && (el === hit || el.contains(hit) || hit.closest?.("[data-overlay]") !== null);
}

/** All on-screen rects for a key (a token may show in the Feed and Positions at once). */
export function resolveAll(key: string, requireOnTop = true): DOMRect[] {
  const out: DOMRect[] = [];
  const i = key.indexOf(":");
  const prefix = i > 0 ? key.slice(0, i) : key;
  const id = i > 0 ? key.slice(i + 1) : "";
  for (const fn of resolvers.get(prefix) ?? []) { const r = fn(id); if (r && visible(r)) out.push(r); }
  const els = document.querySelectorAll(`[data-aether-target="${CSS.escape(key)}"]`);
  els.forEach((el) => {
    if (el.closest("[inert]")) return; // a window of the space that is not on screen
    const r = el.getBoundingClientRect();
    if (visible(r) && (!requireOnTop || onTop(el, r))) out.push(r);
  });
  return out;
}

export function resolveOne(key: string, requireOnTop = false): DOMRect | null {
  return resolveAll(key, requireOnTop)[0] ?? null;
}

export function findElement(key: string): HTMLElement | null {
  for (const el of document.querySelectorAll<HTMLElement>(`[data-aether-target="${CSS.escape(key)}"]`)) if (!el.closest("[inert]")) return el;
  return null;
}

export const refKey = (r: { type: string; id: string }) => (r.type === "app" ? "app:" + r.id : `${r.type}:${r.id}`);

import { Cell } from "./store.ts";
/**
 * Ask apps to bring a target into view (virtualised lists scroll to it, selections follow).
 * `space` is the workspace it is meant for: the agent's pointer only reveals in the agent's
 * space, so an app can compare it with useWin().space and leave the person's copy alone.
 */
export const reveal = new Cell<{ key: string; at: number; space?: "agent" | "you" } | null>(null);
