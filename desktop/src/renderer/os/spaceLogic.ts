/**
 * spaceLogic.ts — the rule for the two workspaces, with no DOM and no clock of
 * its own (every call takes `now`), so it runs under `node --test`.
 *
 * There is one space while the agent and the person do not get in each other's
 * way. It splits into the agent's space and yours the moment they would:
 *
 *  - fork on your input: you click, press a key or scroll in a window, on the
 *    dock or on the top bar while the agent is working (it acted in the last
 *    `activeMs`, or its state is thinking, acting or trading). Your space starts
 *    as an exact copy of what is on screen, so nothing moves and the click lands.
 *  - fork on the agent's action: the agent acts while you were active in the last
 *    `idleMs`. Your space is the layout as it was just before the action, and the
 *    action happens in the agent's space, out of sight.
 *
 * While you are in your space, after `idleMs` without a click, key or scroll the
 * countdown runs for `countdownMs`, then the view goes back to the agent. The
 * countdown does not start (and stops) while `busy()` says you are mid-task.
 * Any click, key or scroll while you watch the agent takes you back to your
 * space ("wake": that input only wakes, it does not act on the agent's space).
 * When the agent has been quiet for `mergeMs` (no action, not thinking, acting
 * or trading) the two spaces merge into one and your layout wins.
 */
export type SpaceId = "agent" | "you";
/** Where an input happened: a window, the dock or the top bar ("desk"); the orb or the pill ("agent"); anything else. */
export type InputZone = "desk" | "agent" | "other";
export type SpaceEffect = "none" | "fork" | "wake" | "return" | "merge" | "show-agent" | "show-you";

export interface SpaceTimes { idleMs: number; countdownMs: number; activeMs: number; mergeMs: number }
export const DEFAULT_TIMES: SpaceTimes = { idleMs: 30_000, countdownMs: 5_000, activeMs: 8_000, mergeMs: 120_000 };

/** Agent states in which it is doing something right now (watching the tape is not one). */
export const BUSY_STATES: ReadonlySet<string> = new Set(["thinking", "acting", "trading"]);

export interface SpaceState {
  split: boolean;
  /** What is on screen. Always "agent" while there is one space. */
  view: SpaceId;
  lastInput: number;
  lastAction: number;
  agentState: string;
  /** When the countdown started, or null. */
  countdownAt: number | null;
}

export class SpaceMachine {
  t: SpaceTimes;
  s: SpaceState;

  constructor(times: Partial<SpaceTimes> = {}) {
    this.t = { ...DEFAULT_TIMES, ...times };
    this.s = { split: false, view: "agent", lastInput: -Infinity, lastAction: -Infinity, agentState: "idle", countdownAt: null };
  }

  /** The agent is doing something now. */
  working(now: number): boolean {
    return now - this.s.lastAction < this.t.activeMs || BUSY_STATES.has(this.s.agentState);
  }

  /** The agent has been quiet long enough for the spaces to merge. */
  quiet(now: number): boolean {
    return now - this.s.lastAction >= this.t.mergeMs && !BUSY_STATES.has(this.s.agentState);
  }

  /** A click, key press or scroll by the person. */
  input(now: number, zone: InputZone): SpaceEffect {
    const s = this.s;
    s.lastInput = now;
    s.countdownAt = null;
    if (zone !== "desk") return "none";
    if (!s.split) {
      if (!this.working(now)) return "none";
      s.split = true; s.view = "you";
      return "fork";
    }
    if (s.view === "agent") { s.view = "you"; return "wake"; }
    return "none";
  }

  /** The agent acted (call before the action touches any window). */
  action(now: number): SpaceEffect {
    const s = this.s;
    s.lastAction = now;
    if (!s.split && now - s.lastInput < this.t.idleMs) {
      s.split = true; s.view = "you"; s.countdownAt = null;
      return "fork";
    }
    return "none";
  }

  agentState(state: string): void {
    this.s.agentState = state;
  }

  /** Run about four times a second. `busy` is asked only when the countdown could start or run. */
  tick(now: number, busy: () => boolean): SpaceEffect {
    const s = this.s;
    if (!s.split) return "none";
    if (this.quiet(now)) {
      s.split = false; s.view = "agent"; s.countdownAt = null;
      return "merge";
    }
    if (s.view !== "you") return "none";
    if (now - s.lastInput < this.t.idleMs || busy()) { s.countdownAt = null; return "none"; }
    if (s.countdownAt === null) { s.countdownAt = now; return "none"; }
    if (now - s.countdownAt < this.t.countdownMs) return "none";
    s.view = "agent"; s.countdownAt = null;
    return "return";
  }

  /** Whole seconds left on the countdown (5, 4 … 1), or null when it is not running. */
  countdownLeft(now: number): number | null {
    const at = this.s.countdownAt;
    if (at === null) return null;
    return Math.max(1, Math.ceil((this.t.countdownMs - (now - at)) / 1000));
  }

  /** "Watch": show the agent's space now. */
  watch(): SpaceEffect {
    const s = this.s;
    if (!s.split || s.view === "agent") return "none";
    s.view = "agent"; s.countdownAt = null;
    return "show-agent";
  }

  /** "My workspace": back to your space. With one space there is nothing to switch to. */
  mine(now: number): SpaceEffect {
    const s = this.s;
    s.lastInput = now; s.countdownAt = null;
    if (!s.split || s.view === "you") return "none";
    s.view = "you";
    return "show-you";
  }

  toggle(now: number): SpaceEffect {
    return this.s.split && this.s.view === "you" ? this.watch() : this.mine(now);
  }
}
