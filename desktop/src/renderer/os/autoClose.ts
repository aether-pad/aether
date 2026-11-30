/**
 * autoClose.ts — windows the agent brought up by itself go away again when it is done with them,
 * so the agent's view does not fill up with pages it looked at once.
 *
 * Which windows: the ones wm.ts marks `auto` when the agent opens them (asAgent): "close" when it
 * opened a closed app, "min" when it un-minimised one. The default layout's windows were open
 * before, so they are never marked. Clicking, scrolling or typing in a window, opening it yourself,
 * moving or snapping it, or its pin button clears the mark for good (wm.claim).
 *
 * When: once no action of the agent's on that app is still running (a start without its done or
 * fail) and nothing happened there for the delay in Settings (desktop.agentAutoCloseSec, default
 * 8 s), or not while the cursor rests on it. Off when desktop.agentAutoClose is false.
 */
import type { AgentAction, AppId } from "../../../../shared/contract.ts";
import { on } from "../lib/bridge.ts";
import { prefs } from "../lib/live.ts";
import { agentTouch, dismissAuto, spaceState, type Win } from "./wm.ts";

/** An action that never reports done or fail stops holding its window open after this long. */
export const STALE_MS = 60_000;

/** The timing rule, with no DOM and no clock of its own (every call takes `now`). */
export class AutoCloser {
  private last = new Map<AppId, number>();
  private seen = new Map<number | string, number>();
  private pending = new Map<string, { app: AppId; at: number }>();

  /** An agent.action arrived. */
  action(a: Pick<AgentAction, "id" | "app" | "status">, now: number) {
    this.last.set(a.app, now);
    if (a.status === "start") this.pending.set(a.id, { app: a.app, at: now });
    else this.pending.delete(a.id);
    if (this.pending.size > 500) for (const [id, p] of this.pending) if (now - p.at > STALE_MS) this.pending.delete(id);
  }

  busy(app: AppId, now: number): boolean {
    for (const p of this.pending.values()) if (p.app === app && now - p.at < STALE_MS) return true;
    return false;
  }

  /** The marked windows whose time is up. `touched`: when the agent's pointer last worked in each app. */
  due(wins: Win[], now: number, delayMs: number, touched: Partial<Record<AppId, number>> = {}): AppId[] {
    const out: AppId[] = [];
    const live = new Set<number | string>();
    for (const w of wins) {
      if (!w.auto) continue;
      const key = w.inst ?? w.id;
      live.add(key);
      if (!this.seen.has(key)) this.seen.set(key, now);
      if (this.busy(w.id, now)) continue;
      const lastAt = Math.max(this.seen.get(key)!, this.last.get(w.id) ?? 0, touched[w.id] ?? 0);
      if (now - lastAt >= delayMs) out.push(w.id);
    }
    for (const k of this.seen.keys()) if (!live.has(k)) this.seen.delete(k);
    return out;
  }
}

let installed = false;
export function installAutoClose() {
  if (installed) return () => {};
  installed = true;
  const rule = new AutoCloser();
  const off = on("agent.action", (a: AgentAction) => rule.action(a, Date.now()));
  const tick = setInterval(() => {
    const p = prefs.get();
    if (!p.agentAutoClose) return;
    const delay = Math.max(1, Number(p.agentAutoCloseSec) || 8) * 1000;
    const now = Date.now();
    const wins = Object.values(spaceState("agent").wins) as Win[];
    for (const id of rule.due(wins, now, delay, agentTouch.get())) {
      // never pull a window out from under the cursor
      if (document.querySelector(`.win[data-app="${id}"][data-space="agent"]:not([inert]):hover`)) continue;
      dismissAuto(id);
    }
  }, 1000);
  return () => { installed = false; off(); clearInterval(tick); };
}
