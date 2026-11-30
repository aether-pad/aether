/**
 * Window.tsx — one app window: title bar (drag, double-click to maximise,
 * drag to an edge to snap), eight resize handles, focus on press. Drag and
 * resize move the DOM directly and commit to the store once on release.
 * A window belongs to one workspace; when that space is not on screen the
 * window stays mounted but hidden and inert (cross-fade on switch).
 */
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { AppId } from "../../../../shared/contract.ts";
import { APPS } from "./registry.ts";
import { spaces, spaceState, focus, claim, close, minimize, toggleMax, setRect, snap, snapPreview, zoneRect, agentTouch, type Win, type Zone, type Rect, type SpaceId } from "./wm.ts";
import { useCell, useSel } from "../lib/store.ts";
import { Icon } from "../ui/icons.tsx";
import { Star } from "../ui/kit.tsx";

/** `space`: the workspace this copy of the app lives in ("agent" while there is one space). */
export interface WinCtxV { id: AppId; visible: boolean; focused: boolean; slot: HTMLElement | null; params: Record<string, any>; space: SpaceId }
export const WinCtx = createContext<WinCtxV>({ id: "trenches", visible: true, focused: false, slot: null, params: {}, space: "agent" });
export const useWin = () => useContext(WinCtx);

/** Put controls into the window's title bar. */
export function TitleSlot({ children }: { children: ReactNode }) {
  const { slot } = useWin();
  return slot ? createPortal(children, slot) : null;
}

function edgeZone(px: number, py: number, area: DOMRect): Zone | null {
  const x = px - area.left, y = py - area.top, E = 14, C = 90;
  const L = x < E, Rr = x > area.width - E, T = y < E, B = y > area.height - E;
  if ((L && y < C) || (T && x < C)) return "tl";
  if ((Rr && y < C) || (T && x > area.width - C)) return "tr";
  if ((L && y > area.height - C) || (B && x < C)) return "bl";
  if ((Rr && y > area.height - C) || (B && x > area.width - C)) return "br";
  if (T) return "max";
  if (L) return "left";
  if (Rr) return "right";
  return null;
}

export function Window({ win, z, space = "agent", shown = true, body = true, children }: { win: Win; z: number; space?: SpaceId; shown?: boolean; body?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const focused = useSel(spaces, (s) => shown && spaceState(space, s).focus === win.id);
  const touched = useSel(agentTouch, (t) => t[win.id] ?? 0);
  const [, tick] = useState(0);
  // The Agent badge marks the agent's own windows only, never the person's copy.
  const agentOn = space === "agent" && Date.now() - touched < 6000;
  useEffect(() => {
    if (!agentOn) return;
    const t = setTimeout(() => tick((n) => n + 1), 6000 - (Date.now() - touched) + 50);
    return () => clearTimeout(t);
  }, [touched, agentOn]);
  const meta = APPS[win.id];

  const startDrag = (e: React.PointerEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button, input, select, .win-slot > *")) return;
    e.preventDefault();
    const el = ref.current!;
    const area = el.parentElement!.getBoundingClientRect();
    const sx = e.clientX, sy = e.clientY;
    let start: Rect = { x: win.x, y: win.y, w: win.w, h: win.h };
    let moved = false;
    let zone: Zone | null = null;
    try { el.setPointerCapture(e.pointerId); } catch { /* synthetic or lost pointer */ }
    const mv = (ev: PointerEvent) => {
      const dx = ev.clientX - sx, dy = ev.clientY - sy;
      if (!moved && Math.abs(dx) + Math.abs(dy) < 4) return;
      if (!moved) {
        moved = true;
        document.body.classList.add("dragging");
        // Dragging a snapped window restores its free size under the cursor.
        if (win.zone && win.prev) {
          const fx = (sx - area.left - win.x) / win.w;
          start = { ...win.prev, x: sx - area.left - fx * win.prev.w, y: win.y };
          el.style.width = win.prev.w + "px"; el.style.height = win.prev.h + "px";
        }
      }
      const nx = Math.max(-start.w + 120, Math.min(area.width - 60, start.x + dx));
      const ny = Math.max(0, Math.min(area.height - 26, start.y + dy));
      el.style.transform = `translate(${nx}px, ${ny}px)`;
      zone = edgeZone(ev.clientX, ev.clientY, area);
      snapPreview.set(zone ? zoneRect(zone) : null);
    };
    const up = (ev: PointerEvent) => {
      el.removeEventListener("pointermove", mv);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      document.body.classList.remove("dragging");
      snapPreview.set(null);
      if (!moved) return;
      if (zone) snap(win.id, zone);
      else {
        const dx = ev.clientX - sx, dy = ev.clientY - sy;
        setRect(win.id, { x: Math.max(-start.w + 120, Math.min(area.width - 60, start.x + dx)), y: Math.max(0, start.y + dy), w: start.w, h: start.h });
      }
    };
    el.addEventListener("pointermove", mv);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };

  const startResize = (dir: string) => (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    focus(win.id);
    const el = ref.current!;
    const sx = e.clientX, sy = e.clientY;
    const s = { x: win.x, y: win.y, w: win.w, h: win.h };
    const [mw, mh] = meta.min;
    let r = s;
    try { (e.target as HTMLElement).setPointerCapture(e.pointerId); } catch { /* synthetic or lost pointer */ }
    document.body.classList.add("dragging");
    const mv = (ev: PointerEvent) => {
      const dx = ev.clientX - sx, dy = ev.clientY - sy;
      r = { ...s };
      if (dir.includes("e")) r.w = Math.max(mw, s.w + dx);
      if (dir.includes("s")) r.h = Math.max(mh, s.h + dy);
      if (dir.includes("w")) { r.w = Math.max(mw, s.w - dx); r.x = s.x + s.w - r.w; }
      if (dir.includes("n")) { r.h = Math.max(mh, s.h - dy); r.y = Math.max(0, s.y + s.h - r.h); }
      el.style.transform = `translate(${r.x}px, ${r.y}px)`;
      el.style.width = r.w + "px"; el.style.height = r.h + "px";
    };
    const up = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      document.body.classList.remove("dragging");
      setRect(win.id, r);
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
  };

  const visible = !win.min && shown;
  return (
    <div
      ref={ref}
      className={"win" + (focused ? " focused" : "") + (win.min ? " min" : "") + (agentOn ? " agent-on" : "") + (shown ? "" : " off")}
      style={{ transform: `translate(${win.x}px, ${win.y}px)`, transformOrigin: `${win.x + win.w / 2}px ${win.y + win.h / 2}px`, width: win.w, height: win.h, zIndex: z }}
      data-app={win.id}
      data-space={space}
      inert={!shown}
      aria-hidden={shown ? undefined : true}
      onPointerDownCapture={() => { claim(win.id); focus(win.id); }}
      onWheelCapture={win.auto ? () => claim(win.id) : undefined}
      onKeyDownCapture={win.auto ? () => claim(win.id) : undefined}
    >
      <div className="win-title" onPointerDown={startDrag} onDoubleClick={(e) => { if (!(e.target as HTMLElement).closest("button, input, select")) toggleMax(win.id); }}>
        <Icon name={win.id} size={14} />
        <span className="win-name">{meta.title}</span>
        {agentOn ? <span className="win-agent" title="The agent is working here"><Star size={8} />Agent</span> : null}
        <div className="win-slot" ref={setSlot} />
        <div className="win-ctl">
          {win.auto && space === "agent" ? <button className="pin" title="Keep open: the agent opened this and closes it when it is done" onClick={() => claim(win.id)}><Icon name="pin" size={11} /></button> : null}
          <button title="Minimise (⌘M)" onClick={() => minimize(win.id)}><Icon name="min" size={12} /></button>
          <button title="Maximise (⌥↵)" onClick={() => toggleMax(win.id)}><Icon name={win.zone === "max" ? "restore" : "max"} size={11} /></button>
          <button className="x" title="Close (⌘W)" onClick={() => close(win.id)}><Icon name="close" size={12} /></button>
        </div>
      </div>
      <div className="win-body">
        {body ? <WinCtx.Provider value={{ id: win.id, visible, focused, slot, params: win.params, space }}>{children}</WinCtx.Provider> : null}
      </div>
      {!win.zone || win.zone !== "max" ? ["n", "s", "e", "w", "ne", "nw", "se", "sw"].map((d) => <div key={d} className={"rz " + d} onPointerDown={startResize(d)} />) : null}
    </div>
  );
}

export function SnapPreview() {
  const r = useCell(snapPreview);
  return r ? <div className="snap-preview" style={{ left: r.x, top: r.y, width: r.w, height: r.h }} /> : null;
}
