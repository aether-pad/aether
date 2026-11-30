/**
 * brainSim.ts — the Brain's force layout and renderer (canvas, no deps).
 * World coordinates are centred on 0,0; the view maps world → screen.
 * Cells: radius from importance, fill from valence (red loss → grey → green
 * win), kind from shape and nucleus. Signal yellow is only for what Aether did
 * (a memory it just filed, a memory it recalled, a target it went to);
 * blue only for the owner (hover, the memory open in the Memory window).
 */
import type { MemoryGraph, MemoryLink } from "../../../../shared/contract.ts";

export type GNode = MemoryGraph["nodes"][number] & { bornAt?: number };
export interface SNode { id: string; x: number; y: number; vx: number; vy: number; pinned: boolean; d: GNode; seg: string; parent?: string; seenAt: number; r: number }
export interface SLink { a: SNode; b: SNode; rel: MemoryLink["rel"]; w: number }
export interface Filter { kinds: Set<string>; outcome: "all" | "wins" | "losses"; segment: string; q: string }

const NEUTRAL = [116, 122, 131], NEG = [255, 107, 91], POS = [61, 214, 140];
export function valRGB(v: number): [number, number, number] {
  const t = Math.sqrt(Math.min(1, Math.abs(v)));
  const to = v < 0 ? NEG : POS;
  return [0, 1, 2].map((i) => Math.round(NEUTRAL[i] + (to[i] - NEUTRAL[i]) * t)) as [number, number, number];
}
export const radius = (n: GNode) => 3.6 + Math.max(0, Math.min(1, n.importance)) * 9.5;
const easeOutBack = (t: number) => { const c = 1.6; return 1 + (c + 1) * (t - 1) ** 3 + c * (t - 1) ** 2; };

export function matches(n: GNode, f: Filter) {
  if (!f.kinds.has(n.kind)) return false;
  const out = n.pnlPct ?? (n.valence !== 0 ? n.valence : undefined);
  if (f.outcome === "wins" && !(out !== undefined && out > 0)) return false;
  if (f.outcome === "losses" && !(out !== undefined && out < 0)) return false;
  if (f.segment && !n.segments.includes(f.segment)) return false;
  if (f.q) {
    const q = f.q.toLowerCase();
    if (!(n.title + " " + n.summary + " " + n.segments.join(" ")).toLowerCase().includes(q)) return false;
  }
  return true;
}

export class BrainSim {
  nodes = new Map<string, SNode>();
  links: SLink[] = [];
  anchors = new Map<string, { x: number; y: number }>();
  alpha = 1;
  view = { k: 1, tx: 0, ty: 0 };
  autoFit = true;
  focus: { id: string; at: number } | null = null;
  hover: string | null = null;
  selected: string | null = null;
  pulses: { id: string; at: number }[] = [];
  filter: Filter = { kinds: new Set(["trade", "lesson", "token", "wallet", "segment", "note", "chat", "sim"]), outcome: "all", segment: "", q: "" };
  w = 300; h = 200;

  /** Merge the graph cell into the simulation. New cells sprout at a linked parent. */
  sync(nodes: Map<string, GNode>, links: MemoryLink[], now: number) {
    let added = 0;
    for (const id of [...this.nodes.keys()]) if (!nodes.has(id)) this.nodes.delete(id);
    const segCount = new Map<string, number>();
    for (const n of nodes.values()) { const s = n.segments[0] ?? "—"; segCount.set(s, (segCount.get(s) ?? 0) + 1); }
    this.layoutAnchors(segCount);
    const byId = this.nodes;
    // index links per node so a newborn can find its parent
    const partner = new Map<string, string>();
    for (const l of links) { if (!partner.has(l.a)) partner.set(l.a, l.b); if (!partner.has(l.b)) partner.set(l.b, l.a); }
    for (const n of nodes.values()) {
      const ex = byId.get(n.id);
      if (ex) {
        ex.d = n; ex.r = radius(n);
        // a newborn whose links arrived after it: move it to its parent while still tiny
        if (n.bornAt && now - n.bornAt < 400 && !ex.parent) {
          const p = partner.get(n.id); const pn = p ? byId.get(p) : undefined;
          if (pn) { ex.parent = pn.id; ex.x = pn.x + (Math.random() - 0.5) * 4; ex.y = pn.y + (Math.random() - 0.5) * 4; }
        }
        continue;
      }
      const seg = n.segments[0] ?? "—";
      const a = this.anchors.get(seg) ?? { x: 0, y: 0 };
      const p = partner.get(n.id); const pn = p ? byId.get(p) : undefined;
      const fresh = !!n.bornAt && now - n.bornAt < 3000;
      const sn: SNode = {
        id: n.id, d: n, seg, r: radius(n), vx: 0, vy: 0, pinned: false, seenAt: now,
        x: pn && fresh ? pn.x + (Math.random() - 0.5) * 4 : a.x + (Math.random() - 0.5) * 60,
        y: pn && fresh ? pn.y + (Math.random() - 0.5) * 4 : a.y + (Math.random() - 0.5) * 60,
        parent: pn && fresh ? pn.id : undefined,
      };
      byId.set(n.id, sn);
      added++;
    }
    this.links = [];
    for (const l of links) {
      const a = byId.get(l.a), b = byId.get(l.b);
      if (a && b) this.links.push({ a, b, rel: l.rel, w: l.weight });
    }
    if (added) this.alpha = Math.max(this.alpha, added > 20 ? 1 : 0.35);
  }

  private layoutAnchors(segCount: Map<string, number>) {
    const segs = [...segCount.entries()].sort((a, b) => b[1] - a[1]).map(([s]) => s);
    const total = [...segCount.values()].reduce((a, b) => a + b, 0) || 1;
    const R = 80 + Math.sqrt(total) * 25;
    this.anchors.clear();
    segs.forEach((s, i) => {
      const ang = (i / Math.max(1, segs.length)) * Math.PI * 2 - Math.PI / 2;
      this.anchors.set(s, { x: Math.cos(ang) * R * 1.25, y: Math.sin(ang) * R * 0.85 });
    });
  }

  /** One physics tick. Returns true while still moving. */
  tick(): boolean {
    if (this.alpha < 0.008) return false;
    const ns = [...this.nodes.values()];
    const A = this.alpha;
    for (let i = 0; i < ns.length; i++) {
      const p = ns[i];
      for (let j = i + 1; j < ns.length; j++) {
        const q = ns[j];
        let dx = q.x - p.x, dy = q.y - p.y;
        let d2 = dx * dx + dy * dy;
        if (d2 > 14400) continue;
        if (d2 < 0.01) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d2 = 0.25; }
        const d = Math.sqrt(d2);
        let f = ((p.seg === q.seg ? 200 : 320) * A) / d2;
        const min = p.r + q.r + 3;
        if (d < min) f += ((min - d) / d) * 0.5;
        const fx = dx * f, fy = dy * f;
        p.vx -= fx; p.vy -= fy; q.vx += fx; q.vy += fy;
      }
    }
    for (const l of this.links) {
      const dx = l.b.x - l.a.x, dy = l.b.y - l.a.y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const rest = 18 + l.a.r + l.b.r + (l.rel === "segment" || l.rel === "follows" ? 6 : 0);
      const f = ((d - rest) / d) * 0.035 * A * (0.5 + l.w * 0.5) * (l.a.seg === l.b.seg ? 1 : 0.08);
      l.a.vx += dx * f; l.a.vy += dy * f; l.b.vx -= dx * f; l.b.vy -= dy * f;
    }
    for (const p of ns) {
      const a = this.anchors.get(p.seg) ?? { x: 0, y: 0 };
      p.vx += (a.x - p.x) * 0.028 * A;
      p.vy += (a.y - p.y) * 0.028 * A;
      if (p.pinned) { p.vx = 0; p.vy = 0; continue; }
      p.vx *= 0.62; p.vy *= 0.62;
      p.x += p.vx; p.y += p.vy;
    }
    this.alpha *= 0.982;
    return true;
  }

  fitView(): { k: number; tx: number; ty: number } {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of this.nodes.values()) { x0 = Math.min(x0, p.x - p.r); y0 = Math.min(y0, p.y - p.r); x1 = Math.max(x1, p.x + p.r); y1 = Math.max(y1, p.y + p.r); }
    if (!Number.isFinite(x0)) return { k: 1, tx: this.w / 2, ty: this.h / 2 };
    const pad = 46;
    const k = Math.max(0.35, Math.min(2.4, Math.min((this.w - pad * 2) / (x1 - x0 || 1), (this.h - pad * 2) / (y1 - y0 || 1))));
    return { k, tx: this.w / 2 - ((x0 + x1) / 2) * k, ty: this.h / 2 - ((y0 + y1) / 2) * k };
  }

  /** Ease the view toward its goal. Returns true while still moving. */
  stepView(now: number): boolean {
    let goal: { k: number; tx: number; ty: number } | null = null;
    if (this.focus && now - this.focus.at < 1400) {
      const p = this.nodes.get(this.focus.id);
      if (p) { const k = Math.max(this.view.k, 1.3); goal = { k, tx: this.w / 2 - p.x * k, ty: this.h / 2 - p.y * k }; }
    } else if (this.autoFit) goal = this.fitView();
    if (!goal) return false;
    const v = this.view, e = 0.18;
    const dk = goal.k - v.k, dx = goal.tx - v.tx, dy = goal.ty - v.ty;
    if (Math.abs(dk) < 0.002 && Math.abs(dx) < 0.4 && Math.abs(dy) < 0.4) { this.view = goal; return false; }
    this.view = { k: v.k + dk * e, tx: v.tx + dx * e, ty: v.ty + dy * e };
    return true;
  }

  toScreen(p: { x: number; y: number }) { return { x: p.x * this.view.k + this.view.tx, y: p.y * this.view.k + this.view.ty }; }
  toWorld(x: number, y: number) { return { x: (x - this.view.tx) / this.view.k, y: (y - this.view.ty) / this.view.k }; }

  hit(sx: number, sy: number): SNode | null {
    const w = this.toWorld(sx, sy);
    let best: SNode | null = null, bd = Infinity;
    for (const p of this.nodes.values()) {
      if (!matches(p.d, this.filter)) continue;
      const d = Math.hypot(p.x - w.x, p.y - w.y);
      const reach = p.r + 4 / this.view.k;
      if (d < reach && d < bd) { bd = d; best = p; }
    }
    return best;
  }

  /** Anything still animating (sprouts, recall pulses, a reveal)? */
  animating(now: number) {
    if (this.focus && now - this.focus.at < 2600) return true;
    if (this.pulses.some((p) => now - p.at < 1700)) return true;
    for (const p of this.nodes.values()) if (p.d.bornAt && now - p.d.bornAt < 2600) return true;
    return false;
  }

  draw(g: CanvasRenderingContext2D, now: number) {
    const { k } = this.view;
    g.clearRect(0, 0, this.w, this.h);
    g.save();
    g.translate(this.view.tx, this.view.ty);
    g.scale(k, k);
    const f = this.filter;
    const filtering = f.kinds.size < 8 || f.outcome !== "all" || !!f.segment || !!f.q;
    const vis = new Map<string, boolean>();
    for (const p of this.nodes.values()) vis.set(p.id, matches(p.d, f));
    const hov = this.hover;

    // segment labels at cluster centroids
    const seg = new Map<string, { x: number; y: number; n: number; top: number }>();
    for (const p of this.nodes.values()) {
      const s = seg.get(p.seg) ?? { x: 0, y: 0, n: 0, top: Infinity };
      s.x += p.x; s.y += p.y; s.n++; s.top = Math.min(s.top, p.y - p.r);
      seg.set(p.seg, s);
    }
    g.textAlign = "center"; g.textBaseline = "alphabetic";
    g.font = `700 ${Math.max(10, 12 / Math.sqrt(k)) / k}px Inter, system-ui, sans-serif`;
    for (const [name, s] of seg) {
      if (s.n < 2) continue;
      const on = !f.segment || f.segment === name;
      g.fillStyle = on ? "rgba(238,240,236,0.6)" : "rgba(155,161,169,0.2)";
      const label = name.toUpperCase().split("").join(" ");
      g.fillText(label, s.x / s.n, s.top - 8 / k);
    }

    // dendrites: highlighted ones stroked singly, the rest batched into a few paths by style
    const buckets = new Map<string, { style: string; width: number; ls: SLink[] }>();
    for (const l of this.links) {
      const va = vis.get(l.a.id) && vis.get(l.b.id);
      const ga = this.growth(l.a, now), gb = this.growth(l.b, now);
      if (ga < 0.05 || gb < 0.05) continue;
      const lit = hov && (l.a.id === hov || l.b.id === hov);
      const newborn = (l.a.d.bornAt && now - l.a.d.bornAt < 1800) || (l.b.d.bornAt && now - l.b.d.bornAt < 1800);
      let style: string, width: number;
      if (lit) { style = "rgba(110,168,255,0.75)"; width = 1.2 / k; }
      else if (newborn) { style = "rgba(255, 204, 0,0.7)"; width = 1.3 / k; }
      else {
        const base = l.rel === "lesson" ? 0.26 : l.rel === "token" ? 0.24 : l.rel === "similar" ? 0.1 : 0.14;
        const wq = Math.round(l.w * 2) / 2; // quantise weight so links share buckets
        style = `rgba(150,165,182,${((filtering && !va ? 0.03 : base) * (0.6 + wq * 0.4)).toFixed(3)})`;
        width = (0.6 + wq * 0.5) / k;
      }
      const key = style + "|" + width.toFixed(3);
      let b = buckets.get(key);
      if (!b) { b = { style, width, ls: [] }; buckets.set(key, b); }
      b.ls.push(l);
    }
    for (const b of buckets.values()) {
      g.beginPath();
      for (const l of b.ls) {
        const mx = (l.a.x + l.b.x) / 2, my = (l.a.y + l.b.y) / 2, dx = l.b.x - l.a.x, dy = l.b.y - l.a.y;
        g.moveTo(l.a.x, l.a.y);
        g.quadraticCurveTo(mx - dy * 0.12, my + dx * 0.12, l.b.x, l.b.y);
      }
      g.strokeStyle = b.style; g.lineWidth = b.width; g.stroke();
    }

    // cells
    for (const p of this.nodes.values()) {
      const on = vis.get(p.id)!;
      const gr = this.growth(p, now);
      if (gr <= 0.01) continue;
      const r = p.r * gr;
      const [cr, cg, cb] = valRGB(p.d.valence);
      g.globalAlpha = on ? 1 : 0.1;
      // outer aura for the important ones
      if (p.d.importance > 0.6 && on) { g.fillStyle = `rgba(${cr},${cg},${cb},0.07)`; g.beginPath(); g.arc(p.x, p.y, r + 4, 0, Math.PI * 2); g.fill(); }
      this.shape(g, p.d.kind, p.x, p.y, r);
      g.fillStyle = `rgba(${cr},${cg},${cb},0.24)`; g.fill();
      g.strokeStyle = `rgba(${cr},${cg},${cb},0.92)`; g.lineWidth = Math.max(0.8, r * 0.13); g.stroke();
      this.nucleus(g, p.d.kind, p.x, p.y, r, `rgb(${cr},${cg},${cb})`);
      g.globalAlpha = 1;
      // Aether filed it: signal ring while it sprouts
      if (p.d.bornAt && now - p.d.bornAt < 2600) {
        const a = 1 - (now - p.d.bornAt) / 2600;
        g.strokeStyle = `rgba(255, 204, 0,${a})`; g.lineWidth = 2 / k;
        g.beginPath(); g.arc(p.x, p.y, r + 3 + (1 - a) * 10, 0, Math.PI * 2); g.stroke();
        g.fillStyle = `rgba(255, 204, 0,${a * 0.18})`; g.beginPath(); g.arc(p.x, p.y, r + 6, 0, Math.PI * 2); g.fill();
      }
    }
    // Aether recalled it: signal pulse
    for (const pu of this.pulses) {
      const age = now - pu.at;
      if (age > 1700) continue;
      const p = this.nodes.get(pu.id);
      if (!p) continue;
      const a = 1 - age / 1700;
      g.strokeStyle = `rgba(255, 204, 0,${a})`; g.lineWidth = 1.6 / k;
      g.beginPath(); g.arc(p.x, p.y, p.r + 2 + (age / 1700) * 16, 0, Math.PI * 2); g.stroke();
    }
    // Aether went to it (reveal)
    if (this.focus && now - this.focus.at < 2600) {
      const p = this.nodes.get(this.focus.id);
      if (p) {
        const a = Math.min(1, (2600 - (now - this.focus.at)) / 800);
        g.strokeStyle = `rgba(255, 204, 0,${a})`; g.lineWidth = 1.8 / k; g.setLineDash([3 / k, 3 / k]);
        g.beginPath(); g.arc(p.x, p.y, p.r + 6 + Math.sin(now / 140) * 1.5, 0, Math.PI * 2); g.stroke(); g.setLineDash([]);
      }
    }
    // owner: the memory open in the Memory window, and the hovered one
    for (const id of [this.selected, hov]) {
      const p = id ? this.nodes.get(id) : undefined;
      if (!p) continue;
      g.strokeStyle = id === hov ? "rgba(110,168,255,0.95)" : "rgba(110,168,255,0.7)"; g.lineWidth = 1.4 / k;
      g.beginPath(); g.arc(p.x, p.y, p.r + 3.5, 0, Math.PI * 2); g.stroke();
    }
    g.restore();
  }

  growth(p: SNode, now: number) {
    if (!p.d.bornAt) return 1;
    const age = now - p.d.bornAt;
    if (age >= 900) return 1;
    return Math.max(0, easeOutBack(Math.max(0, age) / 900));
  }

  shape(g: CanvasRenderingContext2D, kind: string, x: number, y: number, r: number) {
    g.beginPath();
    if (kind === "wallet") {
      for (let i = 0; i < 6; i++) { const a = (i / 6) * Math.PI * 2 + Math.PI / 6; const px = x + Math.cos(a) * r, py = y + Math.sin(a) * r; i ? g.lineTo(px, py) : g.moveTo(px, py); }
      g.closePath();
    } else if (kind === "token") {
      g.moveTo(x, y - r * 1.1); g.lineTo(x + r * 1.1, y); g.lineTo(x, y + r * 1.1); g.lineTo(x - r * 1.1, y); g.closePath();
    } else if (kind === "segment") {
      const s = r * 0.92; g.roundRect(x - s, y - s, s * 2, s * 2, r * 0.45);
    } else g.arc(x, y, r, 0, Math.PI * 2);
  }

  nucleus(g: CanvasRenderingContext2D, kind: string, x: number, y: number, r: number, col: string) {
    g.fillStyle = col; g.strokeStyle = col;
    if (kind === "trade") { g.beginPath(); g.arc(x, y, Math.max(1, r * 0.34), 0, Math.PI * 2); g.fill(); }
    else if (kind === "lesson") { g.lineWidth = Math.max(0.7, r * 0.1); g.beginPath(); g.arc(x, y, r * 0.55, 0, Math.PI * 2); g.stroke(); g.beginPath(); g.arc(x, y, Math.max(0.8, r * 0.18), 0, Math.PI * 2); g.fill(); }
    else if (kind === "wallet" || kind === "token") { g.beginPath(); g.arc(x, y, Math.max(0.9, r * 0.24), 0, Math.PI * 2); g.fill(); }
    else if (kind === "segment") { for (const [ox, oy] of [[-0.35, -0.3], [0.35, -0.3], [0, 0.35]]) { g.beginPath(); g.arc(x + ox * r, y + oy * r, Math.max(0.7, r * 0.15), 0, Math.PI * 2); g.fill(); } }
    else if (kind === "sim") { g.lineWidth = Math.max(0.7, r * 0.12); g.beginPath(); g.moveTo(x - r * 0.5, y); g.lineTo(x + r * 0.5, y); g.stroke(); }
    else if (kind === "chat") { g.beginPath(); g.arc(x + r * 0.3, y - r * 0.25, Math.max(0.7, r * 0.17), 0, Math.PI * 2); g.fill(); g.beginPath(); g.arc(x - r * 0.3, y - r * 0.25, Math.max(0.7, r * 0.17), 0, Math.PI * 2); g.fill(); }
    // note: hollow membrane only
  }
}
