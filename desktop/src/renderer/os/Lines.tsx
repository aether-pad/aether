/**
 * Lines.tsx — thought lines. When the agent thinks about something on screen, a
 * yellow line runs from the orb to it (and between the related things it
 * named, across windows), flows for a few seconds and fades. When you hover
 * a token, position or memory, blue lines join it to its relatives in other
 * windows (its position, its token, its memory). Canvas, drawn only while
 * something is alive. Thought lines are drawn only in the agent's space.
 */
import { useEffect, useRef } from "react";
import type { Ref, Thought } from "../../../../shared/contract.ts";
import { on } from "../lib/bridge.ts";
import { openPos, closedPos, tokens } from "../lib/live.ts";
import { resolveAll, refKey } from "../lib/targets.ts";
import { orbPos } from "./Orb.tsx";
import { shownSpace } from "./wm.ts";

/** `agent`: drawn by the agent's own thought (dropped in the person's space), not by the person hovering a thought. */
interface Burst { keys: { key: string; label?: string }[]; born: number; life: number; intensity: number; kind: Thought["kind"]; agent?: boolean }
const bursts: Burst[] = [];
let hoverKey: string | null = null;
let hoverRect: DOMRect | null = null;
let wake: () => void = () => {};

/** Draw lines to these refs now (used by the orb's thought list on hover). */
export function flashRefs(refs: Ref[], intensity = 0.7) {
  const keys = refs.filter((r) => r.type !== "app").slice(0, 6).map((r) => ({ key: refKey(r), label: r.label }));
  if (!keys.length) return;
  bursts.push({ keys, born: performance.now(), life: 2600, intensity, kind: "think" });
  if (bursts.length > 10) bursts.shift();
  wake();
}

function related(key: string): string[] {
  const [type, id] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
  const out: string[] = [];
  const all = [...openPos.get().values(), ...closedPos.get().slice(0, 100)];
  if (type === "token") {
    for (const p of all) if (p.mint === id) { out.push("position:" + p.id); if (p.memoryId) out.push("memory:" + p.memoryId); }
  } else if (type === "position") {
    const p = all.find((x) => x.id === id);
    if (p) { out.push("token:" + p.mint); if (p.memoryId) out.push("memory:" + p.memoryId); }
  } else if (type === "memory") {
    const p = all.find((x) => x.memoryId === id);
    if (p) { out.push("position:" + p.id, "token:" + p.mint); }
  } else if (type === "wallet") {
    for (const t of tokens.get().map.values()) if (t.smart.wallets.includes(id)) out.push("token:" + t.mint);
  }
  return out.slice(0, 8);
}

// rows: aim at the leading glyph; small things: their centre
const center = (r: DOMRect) => ({ x: r.left + (r.width > 80 ? Math.min(17, r.width / 2) : r.width / 2), y: r.top + r.height / 2 });
const winOf = (x: number, y: number) => (document.elementFromPoint(x, y) as HTMLElement | null)?.closest(".win");

export function Lines() {
  const cv = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const off = on("agent.thought", (t: Thought) => {
      // In the person's own space the agent draws nothing over their windows.
      if (shownSpace() !== "agent") return;
      const keys = (t.refs || []).filter((r) => r.type !== "app").slice(0, 6).map((r) => ({ key: refKey(r), label: r.label }));
      if (!keys.length) return;
      bursts.push({ keys, born: performance.now(), life: 2800 + t.intensity * 2200, intensity: Math.max(0.35, t.intensity), kind: t.kind, agent: true });
      if (bursts.length > 8) bursts.shift();
      wake();
    });
    // Hover relatives: any element carrying data-aether-target.
    let hoverT: ReturnType<typeof setTimeout> | null = null;
    const over = (e: PointerEvent) => {
      const el = (e.target as HTMLElement | null)?.closest?.("[data-aether-target]") as HTMLElement | null;
      const key = el?.dataset.aetherTarget ?? null;
      if (key === hoverKey) return;
      if (hoverT) clearTimeout(hoverT);
      hoverT = setTimeout(() => {
        hoverKey = key && /^(token|position|memory|wallet):/.test(key) ? key : null;
        hoverRect = hoverKey && el ? el.getBoundingClientRect() : null;
        wake();
      }, 90);
    };
    document.addEventListener("pointerover", over);
    return () => { off(); document.removeEventListener("pointerover", over); };
  }, []);

  useEffect(() => {
    const c = cv.current!;
    const g = c.getContext("2d")!;
    let raf = 0, running = false;
    let cache = new Map<string, { at: number; rects: DOMRect[] }>();
    const rectsFor = (key: string, now: number) => {
      const hit = cache.get(key);
      if (hit && now - hit.at < 250) return hit.rects;
      const rects = resolveAll(key);
      cache.set(key, { at: now, rects });
      return rects;
    };
    const resize = () => {
      const dpr = 1; // thin lines over the whole desk: 1× keeps the overlay cheap to raster and composite
      c.width = innerWidth * dpr; c.height = innerHeight * dpr;
      c.style.width = innerWidth + "px"; c.style.height = innerHeight + "px";
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    addEventListener("resize", resize);

    const curve = (x1: number, y1: number, x2: number, y2: number, bend: number) => {
      const mx = (x1 + x2) / 2, my = (y1 + y2) / 2, dx = x2 - x1, dy = y2 - y1;
      const cx = mx - dy * bend, cy = my + dx * bend;
      g.beginPath(); g.moveTo(x1, y1); g.quadraticCurveTo(cx, cy, x2, y2);
    };

    const frame = (now: number) => {
      const bounds = c.getBoundingClientRect();
      g.clearRect(0, 0, c.width, c.height);
      g.save();
      g.translate(-bounds.left, -bounds.top);
      let alive = false;
      const yours = shownSpace() !== "agent";
      // Agent's thought bursts (orange).
      for (let i = bursts.length - 1; i >= 0; i--) {
        const b = bursts[i];
        const age = now - b.born;
        if (age > b.life || (yours && b.agent)) { bursts.splice(i, 1); continue; }
        alive = true;
        const fadeIn = Math.min(1, age / 220), fadeOut = Math.min(1, (b.life - age) / 900);
        const a = fadeIn * fadeOut * (0.45 + b.intensity * 0.55);
        const grow = Math.min(1, age / 420);
        const pts: { x: number; y: number; label?: string; win?: Element | null }[] = [];
        for (const k of b.keys) for (const r of rectsFor(k.key, now).slice(0, 2)) { const p = center(r); pts.push({ ...p, label: k.label, win: winOf(p.x, p.y) }); }
        const ox = orbPos.x, oy = orbPos.y;
        pts.forEach((p, j) => {
          const warn = b.kind === "warn";
          const col = warn ? "214,150,20" : "201,162,39";
          // partial reveal: the line grows from the orb
          const ex = ox + (p.x - ox) * grow, ey = oy + (p.y - oy) * grow;
          curve(ox, oy, ex, ey, 0.16 * (j % 2 ? -1 : 1));
          g.strokeStyle = `rgba(255,255,255,${a * 0.7})`; g.lineWidth = 4; g.stroke();
          g.setLineDash([2, 7]); g.lineDashOffset = -now / 28;
          g.strokeStyle = `rgba(${col},${a})`; g.lineWidth = 1.4; g.stroke();
          g.setLineDash([]);
          if (grow >= 1) {
            g.strokeStyle = `rgba(${col},${a})`; g.lineWidth = 1.2;
            g.beginPath(); g.arc(p.x, p.y, 5.5, 0, Math.PI * 2); g.stroke();
            g.fillStyle = `rgba(${col},${a})`; g.beginPath(); g.arc(p.x, p.y, 2, 0, Math.PI * 2); g.fill();
            if (p.label && age < 1800 && j < 3) {
              // a brief tag above-left of the end point, clear of the row's own text
              g.font = "700 11px Inter"; g.textBaseline = "middle";
              const w = g.measureText(p.label).width + 10, la = a * Math.min(1, (1800 - age) / 400);
              const lx = p.x + 8, ly = p.y - 16;
              g.fillStyle = `rgba(${col},${la})`; g.beginPath(); g.roundRect(lx, ly - 8, w, 16, 8); g.fill();
              g.fillStyle = `rgba(27,36,51,${la})`; g.fillText(p.label, lx + 5, ly + 0.5);
            }
          }
        });
        // connective lines between the things it named, when they sit in different windows
        if (grow >= 1) {
          for (let x = 0; x < pts.length; x++) for (let y = x + 1; y < pts.length; y++) {
            if (pts[x].win && pts[x].win === pts[y].win) continue;
            curve(pts[x].x, pts[x].y, pts[y].x, pts[y].y, 0.22);
            g.setLineDash([1, 4]); g.lineDashOffset = now / 40;
            g.strokeStyle = `rgba(168,133,26,${a * 0.7})`; g.lineWidth = 1; g.stroke(); g.setLineDash([]);
          }
        }
      }
      // Owner's hover relatives (azure).
      if (hoverKey && hoverRect) {
        const from = center(hoverRect);
        const fromWin = winOf(from.x, from.y);
        for (const k of related(hoverKey)) {
          for (const r of rectsFor(k, now).slice(0, 2)) {
            const p = center(r);
            if (winOf(p.x, p.y) === fromWin) continue;
            alive = true;
            curve(from.x, from.y, p.x, p.y, 0.18);
            g.strokeStyle = "rgba(255,255,255,0.7)"; g.lineWidth = 4; g.stroke();
            g.strokeStyle = "rgba(79,127,217,0.9)"; g.lineWidth = 1.2; g.stroke();
            g.strokeStyle = "rgba(79,127,217,0.9)"; g.strokeRect(r.left + 0.5, r.top + 0.5, r.width - 1, r.height - 1);
          }
        }
      }
      g.restore();
      if (alive) raf = requestAnimationFrame(frame);
      else { running = false; cache = new Map(); c.style.visibility = "hidden"; }
    };
    wake = () => { if (!running) { running = true; c.style.visibility = "visible"; raf = requestAnimationFrame(frame); } };
    return () => { cancelAnimationFrame(raf); removeEventListener("resize", resize); wake = () => {}; };
  }, []);

  return <canvas ref={cv} className="lines" style={{ position: "fixed", left: 0, top: 0, visibility: "hidden" }} />;
}
