/**
 * store.ts — a tiny reactive cell. Writes are cheap; React is told at most
 * once per animation frame (or per `minMs`) so a busy tape cannot flood renders.
 */
import { useSyncExternalStore, useRef } from "react";

const raf = (fn: () => void) => {
  if (document.visibilityState === "visible") requestAnimationFrame(fn);
  else setTimeout(fn, 100);
};

export class Cell<T> {
  private v: T;
  private subs = new Set<() => void>();
  private pending = false;
  private lastNotify = 0;
  private minMs: number;
  // (no parameter properties: the desktop tests load these files with node's type stripping)
  constructor(v: T, minMs = 0) { this.v = v; this.minMs = minMs; }
  get = () => this.v;
  set(v: T) { this.v = v; this.schedule(); }
  update(fn: (v: T) => T) { this.set(fn(this.v)); }
  subscribe = (fn: () => void) => { this.subs.add(fn); return () => { this.subs.delete(fn); }; };
  private schedule() {
    if (this.pending) return;
    this.pending = true;
    const wait = Math.max(0, this.minMs - (performance.now() - this.lastNotify));
    const go = () => raf(() => { this.pending = false; this.lastNotify = performance.now(); for (const s of [...this.subs]) s(); });
    if (wait > 0) setTimeout(go, wait); else go();
  }
}

export function useCell<T>(c: Cell<T>): T {
  return useSyncExternalStore(c.subscribe, c.get);
}

/**
 * Select from a cell; re-render only when the selection changes (Object.is or shallow array).
 * The cache is keyed by the cell value and the selector, so a selector that reads props
 * (a window's space, say) is re-run when the props change, not only when the cell does.
 */
export function useSel<T, S>(c: Cell<T>, sel: (v: T) => S): S {
  const last = useRef<{ v: T; f: (v: T) => S; s: S } | null>(null);
  const get = () => {
    const v = c.get();
    if (last.current && last.current.v === v && last.current.f === sel) return last.current.s;
    const s = sel(v);
    if (last.current && same(last.current.s, s)) { last.current = { v, f: sel, s: last.current.s }; return last.current.s; }
    last.current = { v, f: sel, s };
    return s;
  };
  return useSyncExternalStore(c.subscribe, get);
}

function same(a: unknown, b: unknown) {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
  return false;
}
