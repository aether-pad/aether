/**
 * Brain.tsx — Aether's memory as living cells. Every filed memory is a cell:
 * size from importance, colour from outcome (loss red → neutral → win green),
 * kind from shape and nucleus. Cells cluster by segment and link by relation.
 * New memories sprout from their parent with a signal-yellow ring (Aether filed it);
 * recalled memories pulse orange. Hover to read, click to open.
 */
import "./systems.css";
import "./brain.css";
import { useEffect, useMemo, useRef, useState } from "react";
import type { SegmentStat } from "../../../../shared/contract.ts";
import { graph, loadGraph, recalls } from "../lib/live.ts";
import { useCell, useSel } from "../lib/store.ts";
import { useHas, useRpc } from "../lib/query.ts";
import { registerResolver, reveal } from "../lib/targets.ts";
import * as f from "../lib/fmt.ts";
import { open, spaces, spaceState } from "../os/wm.ts";
import { useWin, TitleSlot } from "../os/Window.tsx";
import { Gate, Seg, Empty } from "../ui/kit.tsx";
import { Icon } from "../ui/icons.tsx";
import { BrainSim, valRGB, matches, type Filter } from "./brainSim.ts";

const KINDS = ["trade", "lesson", "token", "wallet", "segment", "note", "chat", "sim"] as const;

export default function Brain() {
  const ok = useHas("memory.graph");
  return (
    <Gate ok={ok} module="Memory" methods={["memory.graph", "memory.stats"]}>
      <BrainView />
    </Gate>
  );
}

function BrainView() {
  const { visible, space } = useWin();
  const g = useCell(graph);
  const wrap = useRef<HTMLDivElement>(null);
  const cv = useRef<HTMLCanvasElement>(null);
  const simRef = useRef<BrainSim | null>(null);
  if (!simRef.current) simRef.current = new BrainSim();
  const sim = simRef.current;
  const kickRef = useRef<() => void>(() => {});
  const [tip, setTip] = useState<{ id: string; x: number; y: number } | null>(null);
  const [kinds, setKinds] = useState<Set<string>>(() => new Set(KINDS));
  const [outcome, setOutcome] = useState<Filter["outcome"]>("all");
  const [segment, setSegment] = useState("");
  const [q, setQ] = useState("");
  const [wide, setWide] = useState(true);
  const selected = useSel(spaces, (s) => { const st = spaceState(space, s); return st.wins.memory && !st.wins.memory.min ? (st.wins.memory.params?.id as string | undefined) ?? null : null; });
  const stats = useRpc<{ total: number; byKind: Record<string, number>; segments: SegmentStat[]; lastAt?: number }>("memory.stats", {}, { refreshMs: 12_000 });

  useEffect(() => { loadGraph(); }, []);

  // graph → simulation
  useEffect(() => { sim.sync(g.nodes, g.links, performance.now()); kickRef.current(); }, [g, sim]);
  useEffect(() => { sim.filter = { kinds, outcome, segment, q: q.trim() }; kickRef.current(); }, [kinds, outcome, segment, q, sim]);
  useEffect(() => { sim.selected = selected; kickRef.current(); }, [selected, sim]);

  // recalls and reveals from Aether
  useEffect(() => recalls.subscribe(() => {
    const xs = recalls.get();
    const seen = new Set(sim.pulses.map((p) => p.id + p.at));
    for (const r of xs) if (!seen.has(r.id + r.at)) sim.pulses.push(r);
    sim.pulses = sim.pulses.filter((p) => performance.now() - p.at < 2000);
    kickRef.current();
  }), [sim]);
  useEffect(() => {
    let resume: ReturnType<typeof setTimeout> | null = null;
    const off = reveal.subscribe(() => {
      const r = reveal.get();
      if (!r || !r.key.startsWith("memory:")) return;
      if (r.space && r.space !== space) return;
      const id = r.key.slice(7);
      if (!sim.nodes.has(id)) return;
      sim.focus = { id, at: performance.now() };
      sim.autoFit = false;
      if (resume) clearTimeout(resume);
      resume = setTimeout(() => { if (!userMoved.current) sim.autoFit = true; kickRef.current(); }, 6000);
      kickRef.current();
    });
    return () => { off(); if (resume) clearTimeout(resume); };
  }, [sim, space]);
  const userMoved = useRef(false);

  // size
  useEffect(() => {
    const el = wrap.current!;
    const ro = new ResizeObserver(() => {
      const w = el.clientWidth, h = el.clientHeight;
      // pixel budget: big canvases draw at ≤1.25× so software raster stays smooth
      const dpr = Math.min(devicePixelRatio || 1, w * h > 500_000 ? 1.25 : 2);
      const c = cv.current!;
      c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
      c.style.width = w + "px"; c.style.height = h + "px";
      sim.w = w; sim.h = h;
      kickRef.current();
    });
    ro.observe(el);
    const outer = el.parentElement!;
    const ro2 = new ResizeObserver(() => setWide(outer.clientWidth > 860));
    ro2.observe(outer);
    return () => { ro.disconnect(); ro2.disconnect(); };
  }, [sim]);

  // render loop: ≤ 30 fps, only while something moves; paused when minimised
  useEffect(() => {
    if (!visible) { kickRef.current = () => {}; return; }
    const c = cv.current!;
    const ctx = c.getContext("2d")!;
    let raf = 0, running = false, last = 0;
    const frame = (now: number) => {
      // ~30 fps while the layout moves, ~20 fps for pulses and sprouts only
      if (now - last < (sim.alpha > 0.05 ? 32 : 48)) { raf = requestAnimationFrame(frame); return; }
      last = now;
      const dpr = c.width / Math.max(1, sim.w);
      let moving = sim.tick();
      if (sim.alpha > 0.3) moving = sim.tick() || moving;
      const viewMoving = sim.stepView(now);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      sim.draw(ctx, now);
      if (moving || viewMoving || sim.animating(now)) raf = requestAnimationFrame(frame);
      else running = false;
    };
    kickRef.current = () => { if (!running) { running = true; raf = requestAnimationFrame(frame); } };
    kickRef.current();
    return () => { cancelAnimationFrame(raf); running = false; kickRef.current = () => {}; };
  }, [visible, sim]);

  // let the pointer and thought lines reach cells
  useEffect(() => registerResolver("memory", (id) => {
    const p = sim.nodes.get(id);
    const c = cv.current;
    if (!p || !c || !visible) return null;
    const b = c.getBoundingClientRect();
    const s = sim.toScreen(p);
    if (s.x < 0 || s.y < 0 || s.x > b.width || s.y > b.height) return null;
    const hit = document.elementFromPoint(b.left + s.x, b.top + s.y);
    if (hit !== c) return null;
    const r = Math.max(4, p.r * sim.view.k);
    return new DOMRect(b.left + s.x - r, b.top + s.y - r, r * 2, r * 2);
  }), [sim, visible]);

  // pointer: hover, click, drag a cell, pan, zoom
  const drag = useRef<{ kind: "node" | "pan"; id?: string; sx: number; sy: number; tx: number; ty: number; moved: boolean } | null>(null);
  const local = (e: { clientX: number; clientY: number }) => { const b = cv.current!.getBoundingClientRect(); return { x: e.clientX - b.left, y: e.clientY - b.top }; };
  const onMove = (e: React.PointerEvent) => {
    const p = local(e);
    const d = drag.current;
    if (d) {
      if (!d.moved && Math.hypot(e.clientX - d.sx, e.clientY - d.sy) > 3) d.moved = true;
      if (!d.moved) return;
      if (d.kind === "pan") { sim.view = { ...sim.view, tx: d.tx + (e.clientX - d.sx), ty: d.ty + (e.clientY - d.sy) }; }
      else if (d.id) { const n = sim.nodes.get(d.id); if (n) { const w = sim.toWorld(p.x, p.y); n.x = w.x; n.y = w.y; n.pinned = true; sim.alpha = Math.max(sim.alpha, 0.12); } }
      setTip(null);
      kickRef.current();
      return;
    }
    const hit = sim.hit(p.x, p.y);
    const id = hit?.id ?? null;
    if (id !== sim.hover) { sim.hover = id; kickRef.current(); }
    setTip(id ? { id, x: p.x, y: p.y } : null);
  };
  const onDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const p = local(e);
    const hit = sim.hit(p.x, p.y);
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    drag.current = { kind: hit ? "node" : "pan", id: hit?.id, sx: e.clientX, sy: e.clientY, tx: sim.view.tx, ty: sim.view.ty, moved: false };
  };
  const onUp = () => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    if (d.moved) { if (d.kind === "pan") { userMoved.current = true; sim.autoFit = false; } else if (d.id) { const n = sim.nodes.get(d.id); if (n) n.pinned = false; } return; }
    if (d.kind === "node" && d.id) open("memory", { id: d.id });
  };
  const onWheel = (e: React.WheelEvent) => {
    const p = local(e);
    const k0 = sim.view.k;
    const k = Math.max(0.25, Math.min(5, k0 * Math.exp(-e.deltaY * 0.0015)));
    const w = sim.toWorld(p.x, p.y);
    sim.view = { k, tx: p.x - w.x * k, ty: p.y - w.y * k };
    sim.autoFit = false; userMoved.current = true;
    kickRef.current();
  };
  const fit = () => { sim.autoFit = true; userMoved.current = false; sim.focus = null; kickRef.current(); };

  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const n of g.nodes.values()) c[n.kind] = (c[n.kind] ?? 0) + 1;
    return c;
  }, [g]);
  const segments = useMemo(() => {
    const c = new Map<string, number>();
    for (const n of g.nodes.values()) for (const s of n.segments) c.set(s, (c.get(s) ?? 0) + 1);
    return [...c.entries()].sort((a, b) => b[1] - a[1]);
  }, [g]);
  const shown = useMemo(() => [...g.nodes.values()].filter((n) => matches(n, { kinds, outcome, segment, q: q.trim() })).length, [g, kinds, outcome, segment, q]);
  const tipNode = tip ? sim.nodes.get(tip.id)?.d : undefined;

  return (
    <div className="brn">
      <TitleSlot>
        <span className="sx-gate"><span className="num">{g.nodes.size}</span>&nbsp;CELLS</span>
        <span className="sx-gate off"><span className="num">{g.links.length}</span>&nbsp;LINKS</span>
        {shown !== g.nodes.size ? <span className="sx-gate signal"><span className="num">{shown}</span>&nbsp;SHOWN</span> : null}
      </TitleSlot>
      <div className="bar">
        <div className="brn-kinds">
          {KINDS.map((k) => (
            <button key={k} className={"brn-kind" + (kinds.has(k) ? " on" : "")} title={`${k}: ${counts[k] ?? 0}`}
              onClick={(e) => setKinds((s) => { if (e.altKey) return new Set([k]); const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n.size ? n : new Set(KINDS); })}>
              <KindGlyph kind={k} /><span className="lbl">{k}</span><span className="n">{counts[k] ?? 0}</span>
            </button>
          ))}
        </div>
        <span className="grow" />
        <Seg value={outcome} options={[["all", "All"], ["wins", "Wins"], ["losses", "Losses"]]} onChange={setOutcome} />
        <select className="input" value={segment} onChange={(e) => setSegment(e.target.value)} style={{ width: 112, flex: "none" }}>
          <option value="">all segments</option>
          {segments.map(([s, n]) => <option key={s} value={s}>{s} ({n})</option>)}
        </select>
        <div className="brn-search">
          <Icon name="search" size={12} />
          <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search memories" spellCheck={false} />
        </div>
        <button className="btn icon" title="Fit all cells (double-click the canvas)" onClick={fit}><Icon name="max" size={12} /></button>
      </div>
      <div className="split">
        <div className="brn-stage" ref={wrap}>
          <canvas ref={cv} className="brn-canvas" onPointerMove={onMove} onPointerDown={onDown} onPointerUp={onUp} onPointerCancel={onUp}
            onPointerLeave={() => { if (!drag.current) { sim.hover = null; setTip(null); kickRef.current(); } }} onWheel={onWheel} onDoubleClick={fit}
            style={{ cursor: tip ? "pointer" : drag.current?.kind === "pan" ? "grabbing" : "grab" }} />
          {!g.loaded ? <div className="brn-over"><span className="cap">Loading memory…</span></div> : null}
          {g.loaded && !g.nodes.size ? <div className="brn-over"><Empty title="No memories yet" icon="brain">Cells appear here as Aether files trades, lessons and notes.</Empty></div> : null}
          <Legend />
          {tip && tipNode ? <Tip n={tipNode} x={tip.x} y={tip.y} w={sim.w} h={sim.h} /> : null}
        </div>
        {wide ? <Side stats={stats.data} offline={stats.offline} onSegment={(s) => setSegment((cur) => (cur === s ? "" : s))} segment={segment} /> : null}
      </div>
    </div>
  );
}

function KindGlyph({ kind, size = 11 }: { kind: string; size?: number }) {
  const c = "currentColor";
  const s = size, m = s / 2, r = s / 2 - 1.2;
  let body;
  if (kind === "wallet") body = <polygon points={Array.from({ length: 6 }, (_, i) => { const a = (i / 6) * Math.PI * 2 + Math.PI / 6; return `${m + Math.cos(a) * r},${m + Math.sin(a) * r}`; }).join(" ")} fill="none" stroke={c} />;
  else if (kind === "token") body = <polygon points={`${m},${m - r} ${m + r},${m} ${m},${m + r} ${m - r},${m}`} fill="none" stroke={c} />;
  else if (kind === "segment") body = <rect x={1.2} y={1.2} width={s - 2.4} height={s - 2.4} rx={2.4} fill="none" stroke={c} />;
  else body = <circle cx={m} cy={m} r={r} fill="none" stroke={c} />;
  const nuc = kind === "trade" ? <circle cx={m} cy={m} r={r * 0.38} fill={c} />
    : kind === "lesson" ? <><circle cx={m} cy={m} r={r * 0.55} fill="none" stroke={c} /><circle cx={m} cy={m} r={0.9} fill={c} /></>
    : kind === "wallet" || kind === "token" ? <circle cx={m} cy={m} r={r * 0.28} fill={c} />
    : kind === "segment" ? <><circle cx={m - 1.6} cy={m - 1.2} r={0.8} fill={c} /><circle cx={m + 1.6} cy={m - 1.2} r={0.8} fill={c} /><circle cx={m} cy={m + 1.6} r={0.8} fill={c} /></>
    : kind === "sim" ? <line x1={m - r * 0.5} y1={m} x2={m + r * 0.5} y2={m} stroke={c} />
    : kind === "chat" ? <><circle cx={m - 1.3} cy={m - 0.8} r={0.8} fill={c} /><circle cx={m + 1.3} cy={m - 0.8} r={0.8} fill={c} /></>
    : null;
  return <svg className="brn-glyph" width={s} height={s} viewBox={`0 0 ${s} ${s}`} strokeWidth={1}>{body}{nuc}</svg>;
}

function Legend() {
  return (
    <div className="brn-legend">
      <div className="brn-scale">
        <span className="cap sm">Loss</span>
        <i />
        <span className="cap sm">Win</span>
      </div>
      <div className="row" style={{ gap: 8 }}>
        <span className="cap sm"><span className="brn-dot agent" /> filed or recalled by Aether</span>
        <span className="cap sm"><span className="brn-dot you" /> yours</span>
        <span className="cap sm mute">size = importance</span>
      </div>
    </div>
  );
}

function Tip({ n, x, y, w, h }: { n: NonNullable<ReturnType<BrainSim["nodes"]["get"]>>["d"]; x: number; y: number; w: number; h: number }) {
  const [r, g, b] = valRGB(n.valence);
  const W = 280;
  const left = x + 16 + W > w ? x - W - 14 : x + 16;
  const top = Math.max(6, Math.min(h - 170, y - 20));
  return (
    <div className="brn-tip" style={{ left, top, width: W }}>
      <div className="row" style={{ gap: 6, marginBottom: 5 }}>
        <span className="brn-vdot" style={{ background: `rgb(${r},${g},${b})` }} />
        <span className="sx-gate"><KindGlyph kind={n.kind} size={9} />&nbsp;{n.kind.toUpperCase()}</span>
        <span className="grow" />
        <span className="num dim" style={{ fontSize: 10.5 }}>{f.date(n.createdAt)} {f.hhmm(n.createdAt)}</span>
      </div>
      <div className="brn-tip-t">{n.title}</div>
      <div className="brn-tip-s">{n.summary}</div>
      <div className="kv" style={{ marginTop: 6 }}>
        <span className="k">PnL</span><span className={"v " + f.tone(n.pnlPct)}>{f.spct(n.pnlPct)}</span>
        <span className="k">Importance</span><span className="v">{f.pct(n.importance * 100, 0)}</span>
        <span className="k">Recalled</span><span className="v">{n.recalls}×</span>
      </div>
      {n.segments.length ? <div className="row" style={{ gap: 4, marginTop: 6, flexWrap: "wrap" }}>{n.segments.map((s) => <span key={s} className="sx-gate off">{s}</span>)}</div> : null}
      <div className="cap sm mute" style={{ marginTop: 7 }}>Click to open · drag to move</div>
    </div>
  );
}

function Side({ stats, offline, onSegment, segment }: { stats?: { total: number; byKind: Record<string, number>; segments: SegmentStat[]; lastAt?: number }; offline: boolean; onSegment: (s: string) => void; segment: string }) {
  const g = useCell(graph);
  const recent = useMemo(() => [...g.nodes.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, 40), [g]);
  const trades = useMemo(() => { let n = 0, w = 0; for (const x of g.nodes.values()) if (x.kind === "trade" && x.pnlPct !== undefined) { n++; if (x.pnlPct > 0) w++; } return { n, w }; }, [g]);
  const segs = (stats?.segments ?? []).slice().sort((a, b) => b.trades - a.trades);
  const now = performance.now();
  return (
    <div className="pane brn-side">
      <div className="tiles" style={{ gridTemplateColumns: "1fr 1fr" }}>
        <div className="tile"><span className="cap sm">Memories</span><div className="v">{stats ? f.int(stats.total) : g.nodes.size}</div><div className="s">{stats?.lastAt ? "last " + f.ago(stats.lastAt) + " ago" : f.DASH}</div></div>
        <div className="tile"><span className="cap sm">Trade cells</span><div className="v">{trades.n}</div><div className="s">{trades.n ? <><span className="pos">{trades.w}</span> won · {f.pct((trades.w / trades.n) * 100, 0)}</> : f.DASH}</div></div>
      </div>
      <div className="thead" style={{ gap: 4 }}>
        <div style={{ flex: 1 }}>Segment</div><div className="right" style={{ width: 26 }}>N</div><div className="right" style={{ width: 34 }}>Win</div><div className="right" style={{ width: 44 }}>Avg</div><div className="right" style={{ width: 50 }}>PnL</div>
      </div>
      <div className="brn-segs">
        {offline ? <div className="empty" style={{ minHeight: 60 }}><span className="d">memory.stats not available</span></div> : null}
        {segs.map((s) => (
          <div key={s.segment} className={"trow click" + (segment === s.segment ? " sel" : "")} style={{ gap: 4, height: 24 }} onClick={() => onSegment(s.segment)} title={`avg hold ${f.age(s.avgHoldSec)} · last ${f.ago(s.lastAt)} ago`}>
            <div style={{ flex: 1 }} className="ellipsis">{s.segment}</div>
            <div className="right num dim" style={{ width: 26 }}>{s.trades}</div>
            <div className="right num" style={{ width: 34 }}>{f.pct(s.winRate * 100, 0)}</div>
            <div className={"right num " + f.tone(s.avgPct)} style={{ width: 44 }}>{f.spct(s.avgPct, 0)}</div>
            <div className={"right num " + f.tone(s.pnlSol)} style={{ width: 50 }}>{f.ssol(s.pnlSol, 2)}</div>
          </div>
        ))}
        {stats && !segs.length ? <div className="empty" style={{ minHeight: 60 }}><span className="d">No trade memories yet.</span></div> : null}
      </div>
      <div className="thead"><div style={{ flex: 1 }}>Latest filed</div></div>
      <div className="scroll">
        {recent.map((n) => {
          const [r, gg, b] = valRGB(n.valence);
          const fresh = n.bornAt !== undefined && now - n.bornAt < 120_000;
          return (
            <div key={n.id} className="trow click" style={{ height: 24, gap: 6 }} data-aether-target={"memory:" + n.id} onClick={() => open("memory", { id: n.id })}>
              <span className="brn-vdot" style={{ background: `rgb(${r},${gg},${b})` }} />
              <div className="grow ellipsis" style={{ fontSize: 11.5 }}>{n.title}</div>
              {fresh ? <span className="brn-dot agent" title="Filed by Aether just now" /> : null}
              <div className="num mute" style={{ fontSize: 10 }}>{f.ago(n.createdAt)}</div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
