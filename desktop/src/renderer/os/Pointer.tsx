/**
 * Pointer.tsx — the agent's own cursor. For each agent.action it opens or focuses
 * the app, flies to the element named by data-aether-target, labels what it is
 * doing, and clicks with a ripple. Buys and sells get a big callout and a
 * framed target so a trade can never be missed. Visibly not the owner's cursor:
 * signal yellow with ink, carrying a yellow sign of what it is doing, and it never takes the real mouse.
 *
 * Actions only ever change the agent's space (asAgent). While the person is in
 * their own space the actions still happen there, out of sight: no flight, no
 * ripple, no frame, no reveal, and the pointer is hidden.
 */
import { useEffect, useRef, useState } from "react";
import type { AgentAction } from "../../../../shared/contract.ts";
import { on } from "../lib/bridge.ts";
import { resolveOne, reveal, findElement } from "../lib/targets.ts";
import { spaces, spaceState, openAsAgent, shownSpace, touch } from "./wm.ts";
import { beforeAgentAction } from "./spaces.ts";
import { orbGoal } from "./Orb.tsx";

interface Ripple { id: number; x: number; y: number; big: boolean }
interface Frame { id: number; x: number; y: number; w: number; h: number; trade: boolean }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function Pointer() {
  const el = useRef<HTMLDivElement>(null);
  const [label, setLabel] = useState<{ text: string; verb: AgentAction["verb"]; status: AgentAction["status"] } | null>(null);
  const [idle, setIdle] = useState(true);
  const [ripples, setRipples] = useState<Ripple[]>([]);
  const [frame, setFrame] = useState<Frame | null>(null);
  const pos = useRef({ x: -100, y: -100 });
  const [flip, setFlip] = useState({ up: false, lft: false });

  useEffect(() => {
    const queue: AgentAction[] = [];
    const statusById = new Map<string, AgentAction["status"]>();
    let busy = false, n = 0, idleT: ReturnType<typeof setTimeout> | null = null;

    const flyTo = async (x: number, y: number) => {
      const p = el.current; if (!p) return;
      const d = Math.hypot(x - pos.current.x, y - pos.current.y);
      const ms = pos.current.x < 0 ? 0 : Math.max(220, Math.min(720, d * 0.9));
      p.style.transition = ms ? `transform ${ms}ms cubic-bezier(.45,.05,.2,1)` : "none";
      p.style.transform = `translate(${x}px, ${y}px)`;
      // near the dock or the right edge the label flips so it stays on screen
      setFlip({ up: y > innerHeight - 90, lft: x > innerWidth - 300 });
      pos.current = { x, y };
      await sleep(ms + 30);
    };

    const step = async () => {
      if (busy) return;
      const a = queue.shift();
      if (!a) { idleT = setTimeout(() => setIdle(true), 2600); return; }
      busy = true;
      if (idleT) clearTimeout(idleT);
      setIdle(false);
      const trade = a.verb === "buy" || a.verb === "sell";
      const desk = el.current?.parentElement?.getBoundingClientRect();
      try {
        touch(a.app);
        const all = spaces.get();
        const s = spaceState("agent", all);
        const w = s.wins[a.app];
        // While there is one space the person may be typing in it: do not take their focus.
        const typing = !all.split && (document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement);
        // Actions that change something open or raise their app; routine looks (scan, read, focus)
        // never rearrange the desk: they point at what is visible, or at the app's dock icon.
        const forceful = trade || a.verb === "open" || a.verb === "click" || a.verb === "type";
        if (forceful) {
          if (!w || w.min) openAsAgent(a.app, undefined, { focus: !typing || trade });
          else if (s.focus !== a.app && (trade || !typing)) openAsAgent(a.app);
        }
        if (shownSpace() !== "agent") {
          // The person is in their own space: the action happened in the agent's space, unseen.
          setLabel({ text: a.label, verb: a.verb, status: statusById.get(a.id) ?? a.status });
          await sleep(trade ? 1200 : queue.length > 2 ? 300 : 600);
          return;
        }
        if (a.target) reveal.set({ key: a.target, at: Date.now(), space: "agent" });
        // wait for the window and the target to render (virtual lists scroll to it via `reveal`)
        let r: DOMRect | null = null;
        const shown = forceful || (!!w && !w.min);
        for (let i = 0; i < 12 && !r && shown; i++) { await sleep(i ? 60 : 30); r = a.target ? resolveOne(a.target, !forceful) : null; }
        if (!r && shown) {
          const winEl = document.querySelector(`.win[data-app="${a.app}"]:not([inert]) .win-title`);
          const wr = winEl?.getBoundingClientRect();
          if (wr && (forceful || document.elementFromPoint(wr.left + 40, wr.top + 10)?.closest(".win") === winEl!.closest(".win"))) r = wr;
        }
        if (!r) r = resolveOne("app:" + a.app);
        setLabel({ text: a.label, verb: a.verb, status: statusById.get(a.id) ?? a.status });
        if (r && desk) {
          const x = r.left - desk.left + Math.min(r.width * 0.5, 60), y = r.top - desk.top + r.height * 0.55;
          orbGoal.x = Math.max(8, Math.min(desk.width - 72, x - 110)); orbGoal.y = Math.max(8, Math.min(desk.height - 72, y - 90)); orbGoal.until = Date.now() + 4500;
          await flyTo(x, y);
          if (a.verb !== "read" && a.verb !== "focus" && a.verb !== "open") {
            const id = ++n;
            setRipples((rs) => [...rs, { id, x, y, big: trade }]);
            setTimeout(() => setRipples((rs) => rs.filter((q) => q.id !== id)), 1100);
            if (trade) { const id2 = ++n; setTimeout(() => { setRipples((rs) => [...rs, { id: id2, x, y, big: true }]); setTimeout(() => setRipples((rs) => rs.filter((q) => q.id !== id2)), 1100); }, 220); }
          }
          if (a.target && (trade || a.verb === "click" || a.verb === "scan" || a.verb === "read")) {
            const fr = resolveOne(a.target) ?? r;
            const fid = ++n;
            setFrame({ id: fid, x: fr.left - desk.left - 2, y: fr.top - desk.top - 1, w: fr.width + 4, h: fr.height + 2, trade });
            setTimeout(() => setFrame((f) => (f?.id === fid ? null : f)), trade ? 2200 : 1100);
          }
        }
        await sleep(trade ? 1900 : queue.length > 2 ? 500 : 950);
      } catch (e) {
        console.warn("pointer", e);
      } finally {
        busy = false;
        step();
      }
    };

    const off = on("agent.action", (a: AgentAction) => {
      // Split the spaces first if the person is using the screen, so nothing below moves their windows.
      beforeAgentAction();
      if (a.status !== "start") {
        statusById.set(a.id, a.status);
        if (a.status === "fail") setLabel((l) => (l ? { ...l, status: "fail" } : l));
        // a done/fail for something we never saw start still deserves a visit
        if (queue.some((q) => q.id === a.id) || statusById.size > 200) return;
        if (!a.target && a.verb !== "open" && a.verb !== "focus") return;
      }
      queue.push(a);
      // keep up: drop the oldest non-trades when the agent outruns the pointer
      while (queue.length > 5) {
        const i = queue.findIndex((q) => q.verb !== "buy" && q.verb !== "sell");
        if (i < 0) break;
        queue.splice(i, 1);
      }
      step();
    });
    return () => { off(); if (idleT) clearTimeout(idleT); };
  }, []);

  const trade = label?.verb === "buy" || label?.verb === "sell";
  return (
    <>
      {frame ? <div className={"tgt" + (frame.trade ? " trade" : "")} style={{ left: frame.x, top: frame.y, width: frame.w, height: frame.h }} /> : null}
      {ripples.map((r) => <div key={r.id} className={"ripple" + (r.big ? " big" : "")} style={{ left: r.x, top: r.y }} />)}
      <div ref={el} className={"ptr" + (idle ? " idle" : "") + (trade ? " trade" : "") + (flip.up ? " up" : "") + (flip.lft ? " lft" : "")} aria-hidden>
        <svg width="22" height="26" viewBox="0 0 22 26">
          <path d="M2 2 L2 21 L7.2 16.4 L10.6 24 L14 22.5 L10.7 15 L18 15 Z" fill="#E6C767" stroke="#1B2433" strokeWidth="1.3" strokeLinejoin="round" />
          <path transform="translate(17 6) scale(0.42)" d="M0 -10C1.2 -3 3 -1.2 10 0C3 1.2 1.2 3 0 10C-1.2 3 -3 1.2 -10 0C-3 -1.2 -1.2 -3 0 -10Z" fill="#C9A227" stroke="#1B2433" strokeWidth="1.6" />
        </svg>
        {label ? (
          <div className="pl">
            <span className="who">Agent</span>
            {trade ? (label.verb === "buy" ? "▲ " : "▼ ") : ""}{label.text}
            {label.status === "fail" ? <span style={{ color: "#8A2E1C", marginLeft: 6 }}>failed</span> : null}
          </div>
        ) : null}
      </div>
    </>
  );
}

export { findElement };
