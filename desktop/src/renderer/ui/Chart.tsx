/**
 * Chart.tsx — canvas line chart for equity curves (one or many series),
 * with a baseline, sparse axis labels and a hover crosshair readout.
 * Redraws only when data or size changes, or the pointer moves.
 */
import { useEffect, useRef, useState } from "react";

/** A brand colour read off the document, so the chart follows the day / night theme. */
const tk = (name: string, fallback: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
const UI = "Inter, system-ui, sans-serif", NUM = "'JetBrains Mono', ui-monospace, monospace";

export interface Series { id: string; label: string; color: string; points: { at: number; v: number }[]; width?: number; fill?: boolean }

export function Chart({ series, baseline, height, fmt = (v) => v.toFixed(3), className, yLabel }: { series: Series[]; baseline?: number; height?: number; fmt?: (v: number) => string; className?: string; yLabel?: string }) {
  const wrap = useRef<HTMLDivElement>(null);
  const cv = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ w: 300, h: height ?? 160 });
  const [hover, setHover] = useState<number | null>(null);

  useEffect(() => {
    const el = wrap.current!;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: height ?? el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [height]);

  useEffect(() => {
    const c = cv.current!;
    const { w, h } = size;
    if (w < 10 || h < 10) return;
    const dpr = devicePixelRatio || 1;
    c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
    const g = c.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const MUTE = tk("--ae-ink-3", "#5e6b80"), RULE = tk("--ae-rule-2", "rgba(27,36,51,0.16)"), INK = tk("--ae-ink", "#1b2433"), INK2 = tk("--ae-ink-2", "#44526a"), PANEL = tk("--ae-cloud", "#ffffff"), EDGE = tk("--ae-rule-3", "rgba(27,36,51,0.26)"), AZ = tk("--ae-azure", "#4f7fd9");
    const all = series.flatMap((s) => s.points);
    if (all.length < 2) {
      g.fillStyle = MUTE; g.font = "600 10px " + UI; g.textAlign = "center";
      g.fillText("NO DATA YET", w / 2, h / 2);
      return;
    }
    const PADL = 46, PADR = 8, PADT = 8, PADB = 16;
    let t0 = Infinity, t1 = -Infinity, lo = Infinity, hi = -Infinity;
    for (const p of all) { t0 = Math.min(t0, p.at); t1 = Math.max(t1, p.at); lo = Math.min(lo, p.v); hi = Math.max(hi, p.v); }
    if (baseline !== undefined) { lo = Math.min(lo, baseline); hi = Math.max(hi, baseline); }
    const pad = (hi - lo) * 0.08 || Math.abs(hi) * 0.05 || 1;
    lo -= pad; hi += pad;
    const X = (t: number) => PADL + ((t - t0) / (t1 - t0 || 1)) * (w - PADL - PADR);
    const Y = (v: number) => PADT + (1 - (v - lo) / (hi - lo)) * (h - PADT - PADB);
    // grid
    g.font = "400 9.5px " + NUM; g.textAlign = "right"; g.textBaseline = "middle";
    for (let i = 0; i <= 4; i++) {
      const v = lo + ((hi - lo) * i) / 4, y = Math.round(Y(v)) + 0.5;
      g.strokeStyle = RULE; g.lineWidth = 1; g.beginPath(); g.moveTo(PADL, y); g.lineTo(w - PADR, y); g.stroke();
      g.fillStyle = MUTE; g.fillText(fmt(v), PADL - 5, y);
    }
    g.textAlign = "center"; g.textBaseline = "alphabetic";
    const span = t1 - t0;
    for (let i = 0; i <= 3; i++) {
      const t = t0 + (span * i) / 3;
      const d = new Date(t);
      const lab = span > 2 * 86400_000 ? d.toLocaleDateString("en-GB", { day: "2-digit", month: "short" }) : d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
      g.fillStyle = MUTE; g.fillText(lab, Math.min(w - 24, Math.max(PADL + 18, X(t))), h - 3);
    }
    if (baseline !== undefined) {
      const y = Math.round(Y(baseline)) + 0.5;
      g.setLineDash([3, 3]); g.strokeStyle = MUTE; g.beginPath(); g.moveTo(PADL, y); g.lineTo(w - PADR, y); g.stroke(); g.setLineDash([]);
    }
    for (const s of series) {
      if (s.points.length < 2) continue;
      g.beginPath();
      s.points.forEach((p, i) => (i ? g.lineTo(X(p.at), Y(p.v)) : g.moveTo(X(p.at), Y(p.v))));
      g.strokeStyle = s.color; g.lineWidth = s.width ?? 1.4; g.lineJoin = "round"; g.stroke();
      if (s.fill) {
        g.lineTo(X(s.points[s.points.length - 1].at), h - PADB); g.lineTo(X(s.points[0].at), h - PADB); g.closePath();
        const gr = g.createLinearGradient(0, PADT, 0, h - PADB); gr.addColorStop(0, s.color + "30"); gr.addColorStop(1, s.color + "00");
        g.fillStyle = gr; g.fill();
      }
      const lp = s.points[s.points.length - 1];
      g.fillStyle = s.color; g.beginPath(); g.arc(X(lp.at), Y(lp.v), 2.2, 0, Math.PI * 2); g.fill();
    }
    if (hover !== null && hover >= PADL) {
      const t = t0 + ((hover - PADL) / (w - PADL - PADR)) * (t1 - t0);
      g.strokeStyle = AZ; g.beginPath(); g.moveTo(hover + 0.5, PADT); g.lineTo(hover + 0.5, h - PADB); g.stroke();
      const rows: [string, string, string][] = [];
      for (const s of series) {
        if (!s.points.length) continue;
        let best = s.points[0];
        for (const p of s.points) if (Math.abs(p.at - t) < Math.abs(best.at - t)) best = p;
        rows.push([s.label, fmt(best.v), s.color]);
        g.fillStyle = s.color; g.beginPath(); g.arc(X(best.at), Y(best.v), 3, 0, Math.PI * 2); g.fill();
      }
      const tl = new Date(t).toLocaleString("en-GB", { hour12: false, day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
      const bw = 150, bh = 16 + rows.length * 13;
      const bx = hover + 10 + bw > w ? hover - bw - 10 : hover + 10;
      g.fillStyle = PANEL; g.strokeStyle = EDGE; g.fillRect(bx, PADT, bw, bh); g.strokeRect(bx + 0.5, PADT + 0.5, bw, bh);
      g.textAlign = "left"; g.fillStyle = MUTE; g.font = "400 9.5px " + NUM; g.fillText(tl, bx + 6, PADT + 12);
      rows.forEach(([l, v, c], i) => { g.fillStyle = c; g.fillRect(bx + 6, PADT + 19 + i * 13, 6, 2); g.fillStyle = INK2; g.fillText(l.slice(0, 14), bx + 16, PADT + 24 + i * 13); g.textAlign = "right"; g.fillStyle = INK; g.fillText(v, bx + bw - 6, PADT + 24 + i * 13); g.textAlign = "left"; });
    }
    if (yLabel) { g.fillStyle = MUTE; g.font = "600 9.5px " + UI; g.textAlign = "left"; g.fillText(yLabel, PADL + 4, PADT + 9); }
  }, [series, size, hover, baseline, fmt, yLabel]);

  return (
    <div ref={wrap} className={className} style={{ position: "relative", height: height ?? "100%", minHeight: 0 }}
      onPointerMove={(e) => setHover(e.clientX - (e.currentTarget as HTMLDivElement).getBoundingClientRect().left)} onPointerLeave={() => setHover(null)}>
      <canvas ref={cv} style={{ width: size.w, height: size.h, display: "block", position: "absolute", inset: 0 }} />
    </div>
  );
}
