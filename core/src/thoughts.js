/**
 * thoughts.js — the agent's visible stream of consciousness. Any module calls
 * ctx.think(...) when it notices, weighs or decides something and ctx.act(...)
 * when it does something the desktop should show (pointer moves there).
 * Both are cheap: one bus event, kept in a small ring for late joiners.
 */
import { randomUUID } from "node:crypto";

const RING = 400;

export function createThoughts(bus) {
  const ring = [];
  let state = { state: "idle", detail: "" };

  /** think("decide", "Entering $CAT: fees 2.1 SOL and rising", { source: "trench", refs: [{type:"token", id: mint, label:"$CAT"}], intensity: 0.8 }) */
  function think(kind, text, { source = "system", refs = [], intensity = 0.4 } = {}) {
    const t = { id: randomUUID(), at: Date.now(), kind, text: String(text).slice(0, 400), source, refs: refs.slice(0, 8), intensity: Math.max(0, Math.min(1, intensity)) };
    ring.push(t); if (ring.length > RING) ring.shift();
    bus.emit("agent.thought", t);
    return t;
  }

  /** act("trenches", "buy", "Buy 0.1 SOL of $CAT", { target: "token:" + mint, status: "start" }) → the action (pass its id back with status "done"/"fail") */
  function act(app, verb, label, { target, params, status = "done", id } = {}) {
    const a = { id: id || randomUUID(), at: Date.now(), app, verb, label: String(label).slice(0, 160), target, params, status };
    bus.emit("agent.action", a);
    return a;
  }

  /** setState("trading", "3 open") — idle | watching | thinking | acting | trading | listening | speaking | error */
  function setState(s, detail = "") {
    if (state.state === s && state.detail === detail) return;
    state = { state: s, detail };
    bus.emit("agent.state", state);
  }

  return { think, act, setState, recent: (n = 60) => ring.slice(-n), state: () => state };
}
