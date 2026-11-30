/** kit.tsx — the small parts every app is built from, in the Aether look (see styles.css and the brand kit). */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useCell } from "../lib/store.ts";
import { link } from "../lib/live.ts";
import { Icon } from "./icons.tsx";

/** Honest empty state. */
export function Empty({ title, children, icon }: { title: string; children?: ReactNode; icon?: Parameters<typeof Icon>[0]["name"] }) {
  return (
    <div className="empty">
      {icon ? <Icon name={icon} size={20} className="mute" /> : null}
      <div className="t">{title}</div>
      {children ? <div className="d">{children}</div> : null}
    </div>
  );
}

/** The daemon has no such module yet (E_NO_METHOD) or the link is down. Never a fake. */
export function Offline({ module, methods }: { module: string; methods?: string[] }) {
  const lk = useCell(link);
  if (!lk.connected) {
    return (
      <div className="empty">
        <span className="offline-badge">Agent {lk.daemon === "starting" ? "starting" : "not running"}</span>
        <div className="d">{lk.note || "Reconnecting to the agent. Nothing is shown until it answers."}</div>
      </div>
    );
  }
  return (
    <div className="empty">
      <span className="offline-badge">{module} offline</span>
      <div className="d">The daemon is running but has no {module.toLowerCase()} module yet, so there is nothing real to show here.</div>
      {methods?.length ? <div className="mono">{methods.join("  ")}</div> : null}
    </div>
  );
}

export function Gate({ ok, module, methods, children }: { ok: boolean | null; module: string; methods?: string[]; children: ReactNode }) {
  const lk = useCell(link);
  if (!lk.connected || ok === false) return <Offline module={module} methods={methods} />;
  if (ok === null) return <div className="empty"><span className="cap">Linking…</span></div>;
  return <>{children}</>;
}

export function Switch({ on, onChange, label, agent, disabled, title }: { on: boolean; onChange: (v: boolean) => void; label?: string; agent?: boolean; disabled?: boolean; title?: string }) {
  return (
    <button className={"sw" + (on ? " on" : "") + (agent ? " agentc" : "")} onClick={() => onChange(!on)} disabled={disabled} title={title} role="switch" aria-checked={on}>
      <span className="track"><span className="knob" /></span>
      {label ? <span className="cap">{label}</span> : null}
    </button>
  );
}

/** A switch that hands the agent more authority: amber, and plainly worded about what turning it on allows. */
export function CautionSwitch({ on, onChange, label, hint, disabled }: { on: boolean; onChange: (v: boolean) => void; label: string; hint?: ReactNode; disabled?: boolean }) {
  return (
    <div className={"caution" + (on ? " on" : "")}>
      <Icon name="warn" size={13} />
      <div className="grow">
        <div className="caution-l">{label}</div>
        {hint ? <div className="caution-h">{hint}</div> : null}
      </div>
      <span className={"chip" + (on ? " cau" : "")}>{on ? "allowed" : "off"}</span>
      <Switch on={on} onChange={onChange} disabled={disabled} />
    </div>
  );
}

export function Seg<T extends string>({ value, options, onChange, counts }: { value: T; options: (T | [T, string])[]; onChange: (v: T) => void; counts?: Partial<Record<T, number>> }) {
  return (
    <div className="seg">
      {options.map((o) => {
        const [v, l] = Array.isArray(o) ? o : [o, o];
        return (
          <button key={v} className={v === value ? "on" : ""} onClick={() => onChange(v)}>
            {l}{counts && counts[v] !== undefined ? <span className="n">{counts[v]}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

export function Gauge({ value, max = 100, tone, marks }: { value?: number; max?: number; tone?: "pos" | "cau" | "neg" | "you"; marks?: number[] }) {
  const p = value === undefined ? 0 : Math.max(0, Math.min(1, value / max)) * 100;
  return (
    <div className="gauge">
      <i className={tone} style={{ width: p + "%" }} />
      {marks?.map((m) => <b key={m} style={{ left: (m / max) * 100 + "%" }} />)}
    </div>
  );
}

export function Tile({ label, children, sub, className }: { label: string; children: ReactNode; sub?: ReactNode; className?: string }) {
  return (
    <div className={"tile " + (className ?? "")}>
      <span className="cap sm">{label}</span>
      <div className="v">{children}</div>
      {sub !== undefined ? <div className="s">{sub}</div> : null}
    </div>
  );
}

/** A deterministic glyph per token: symmetric 5×5 pattern from the mint, in neutral greys (colour is reserved for meaning).
 *  Drawn once per mint into a cached data: URL, so a long feed costs one <img> per row, not 25 SVG rects. */
const glyphCache = new Map<string, string>();
function glyphUrl(mint: string): string {
  let url = glyphCache.get(mint);
  if (url) return url;
  let h = 2166136261;
  for (let i = 0; i < mint.length; i++) { h ^= mint.charCodeAt(i); h = Math.imul(h, 16777619); }
  let rects = "";
  for (let y = 0; y < 5; y++) for (let x = 0; x < 3; x++) {
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    if ((h >>> 0) % 100 < 46) {
      const sh = 96 + ((h >>> 8) % 70), fill = `rgb(${sh},${sh + 12},${sh + 30})`;
      rects += `<rect x="${x + 1}" y="${y + 1}" width="1" height="1" fill="${fill}"/>`;
      if (x < 2) rects += `<rect x="${5 - x}" y="${y + 1}" width="1" height="1" fill="${fill}"/>`;
    }
  }
  url = "data:image/svg+xml;utf8," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 7 7" shape-rendering="crispEdges"><rect width="7" height="7" fill="#eef3fa"/>${rects}</svg>`);
  if (glyphCache.size > 2000) glyphCache.clear();
  glyphCache.set(mint, url);
  return url;
}

export function TokenGlyph({ mint, symbol, size = 18, image }: { mint: string; symbol?: string; size?: number; image?: string }) {
  const [imgOk, setImgOk] = useState(true);
  if (image && imgOk && image.startsWith("https://")) {
    return <img className="glyph" width={size} height={size} src={"trencher://app/img?u=" + encodeURIComponent(image)} onError={() => setImgOk(false)} alt="" style={{ width: size, height: size }} />;
  }
  return <img className="glyph" width={size} height={size} src={glyphUrl(mint)} alt={symbol ?? ""} style={{ width: size, height: size }} draggable={false} />;
}

/** Live clock-driven re-render (for ages, countdowns). */
export function useNow(ms = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(t); }, [ms]);
  return now;
}

/** Fixed-row virtual list: renders only what is visible. */
export interface VListApi { scrollToIndex(i: number, align?: "start" | "center" | "end" | "nearest"): void; scrollToBottom(): void; el(): HTMLDivElement | null }
export function VList<T>({ items, rowH = 26, render, overscan = 4, className, onScrollTop, onScrollBottom, api }: { items: T[]; rowH?: number; render: (item: T, i: number) => ReactNode; overscan?: number; className?: string; onScrollTop?: (atTop: boolean) => void; onScrollBottom?: (atBottom: boolean) => void; api?: React.RefObject<VListApi | null> }) {
  const ref = useRef<HTMLDivElement>(null);
  if (api) api.current = {
    el: () => ref.current,
    scrollToBottom: () => { const el = ref.current; if (el) el.scrollTop = el.scrollHeight; },
    scrollToIndex: (i, align = "nearest") => {
      const el = ref.current; if (!el) return;
      const top = i * rowH, vis = el.clientHeight;
      let to = el.scrollTop;
      if (align === "start") to = top;
      else if (align === "center") to = top - vis / 2 + rowH / 2;
      else if (align === "end") to = top - vis + rowH;
      else if (top < el.scrollTop) to = top; else if (top + rowH > el.scrollTop + vis) to = top - vis + rowH;
      el.scrollTo({ top: Math.max(0, to), behavior: "smooth" });
    },
  };
  const [st, setSt] = useState(0);
  const [h, setH] = useState(400);
  useEffect(() => {
    const el = ref.current!;
    const ro = new ResizeObserver(() => setH(el.clientHeight));
    ro.observe(el);
    setH(el.clientHeight);
    return () => ro.disconnect();
  }, []);
  const first = Math.max(0, Math.floor(st / rowH) - overscan);
  const last = Math.min(items.length, Math.ceil((st + h) / rowH) + overscan);
  return (
    <div ref={ref} className={"scroll " + (className ?? "")} onScroll={(e) => { const el = e.target as HTMLDivElement, t = el.scrollTop; setSt(t); onScrollTop?.(t < 4); onScrollBottom?.(el.scrollHeight - t - el.clientHeight < 4); }}>
      <div style={{ height: items.length * rowH, position: "relative" }}>
        <div style={{ position: "absolute", top: first * rowH, left: 0, right: 0 }}>
          {items.slice(first, last).map((it, i) => render(it, first + i))}
        </div>
      </div>
    </div>
  );
}

/** Small inline sparkline on canvas. */
export function Spark({ data, w = 80, h = 18, tone }: { data: number[]; w?: number; h?: number; tone?: "pos" | "neg" | "auto" | "agent" }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const dpr = devicePixelRatio || 1;
    c.width = w * dpr; c.height = h * dpr;
    const g = c.getContext("2d")!;
    g.scale(dpr, dpr);
    g.clearRect(0, 0, w, h);
    if (data.length < 2) return;
    const lo = Math.min(...data), hi = Math.max(...data), span = hi - lo || 1;
    const col = token(tone === "agent" ? "--ae-gold" : tone === "neg" || (tone === "auto" && data[data.length - 1] < data[0]) ? "--ae-vermilion" : tone === "pos" || tone === "auto" ? "--ae-verdigris" : "--ae-silver-deep");
    g.beginPath();
    data.forEach((v, i) => { const x = (i / (data.length - 1)) * (w - 2) + 1, y = h - 2 - ((v - lo) / span) * (h - 4); i ? g.lineTo(x, y) : g.moveTo(x, y); });
    g.strokeStyle = col; g.lineWidth = 1.2; g.stroke();
    g.lineTo(w - 1, h); g.lineTo(1, h); g.closePath();
    const grad = g.createLinearGradient(0, 0, 0, h); grad.addColorStop(0, col + "2e"); grad.addColorStop(1, col + "00");
    g.fillStyle = grad; g.fill();
  }, [data, w, h, tone]);
  return <canvas ref={ref} style={{ width: w, height: h, display: "block" }} />;
}

/** Click-to-copy text (addresses, mints). */
export function Copy({ text, children }: { text: string; children: ReactNode }) {
  const [ok, setOk] = useState(false);
  return (
    <span className="sel" style={{ cursor: "copy" }} title="Copy" onClick={(e) => { e.stopPropagation(); if (copyText(text)) { setOk(true); setTimeout(() => setOk(false), 900); } }}>
      {children}{ok ? <span className="pos" style={{ marginLeft: 4, fontSize: 10 }}>copied</span> : null}
    </span>
  );
}

/** Copy without the clipboard permission (all permissions are denied in this app). */
export function copyText(text: string) {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed"; ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch { ok = false; }
  ta.remove();
  return ok;
}

/* ── Aether parts: the mark and its star, gilt and quiet buttons, tags, tallies, the charter ── */

/** The four-point star from the mark's counter: the brand's small sign (live markers, bullets, dividers). */
export function Star({ size = 10, className, title }: { size?: number; className?: string; title?: string }) {
  return (
    <svg className={"star" + (className ? " " + className : "")} width={size} height={size} viewBox="-10 -10 20 20" fill="currentColor" aria-hidden={title ? undefined : true} role={title ? "img" : undefined}>
      {title ? <title>{title}</title> : null}
      <path d="M0 -10C1.2 -3 3 -1.2 10 0C3 1.2 1.2 3 0 10C-1.2 3 -3 1.2 -10 0C-3 -1.2 -1.2 -3 0 -10Z" />
    </svg>
  );
}

/** The Aether mark as a flat one-colour trace (currentColor). Under 40 px this is the form to use. */
export function Mark({ size = 24, className }: { size?: number; className?: string }) {
  return <svg className={className} width={size} height={size} viewBox="0 0 1000 1000" fill="currentColor" aria-hidden><path fillRule="evenodd" d={MARK_PATH} /></svg>;
}

/** A hairline with the star at its centre. */
export const StarRule = ({ className }: { className?: string }) => <div className={"star-rule" + (className ? " " + className : "")} aria-hidden />;

/** An arrow for a button that takes you somewhere. */
export function Arrow({ size = 16 }: { size?: number }) {
  return (
    <svg className="arr" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M4 12h15M13 6l6 6-6 6" />
    </svg>
  );
}

type BtnProps = Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "className"> & { size?: "sm" | "lg"; arrow?: boolean; className?: string };

/** Gilt: the primary action, gold leaf with ink text. One per view. */
export function Gilt({ size, arrow, className, children, ...rest }: BtnProps) {
  return <button className={"gilt" + (size ? " " + size : "") + (className ? " " + className : "")} {...rest}>{children}{arrow ? <Arrow size={size === "lg" ? 19 : size === "sm" ? 13 : 15} /> : null}</button>;
}

/** Quiet: every other action, a cloud button with an engraved edge. */
export function Quiet({ size, arrow, className, children, ...rest }: BtnProps) {
  return <button className={"quiet" + (size ? " " + size : "") + (className ? " " + className : "")} {...rest}>{children}{arrow ? <Arrow size={size === "lg" ? 19 : size === "sm" ? 13 : 15} /> : null}</button>;
}

/** Tag: a small engraved label for a kind or a state. Chains use <Glass> (ui/ChainTag.tsx), never this. */
export function Tag({ children, on, size, title, className }: { children: ReactNode; on?: boolean; size?: "sm" | "lg"; title?: string; className?: string }) {
  return <span className={"tag" + (on ? " on" : "") + (size ? " " + size : "") + (className ? " " + className : "")} title={title}>{children}</span>;
}

/**
 * Tally: a live figure in tabular numerals. When the value changes it is gilded underneath for a
 * moment (one opacity/transform animation on a pseudo-element); the first render is never lit, and
 * prefers-reduced-motion skips it (styles.css).
 */
export function Tally({ value, pad = 0, className, title }: { value: string; pad?: number; className?: string; title?: string }) {
  const text = value.padStart(pad, " ");
  const prev = useRef<string | null>(null);
  const litAt = useRef(0);
  if (prev.current !== null && prev.current !== text) litAt.current = performance.now();
  useLayoutEffect(() => { prev.current = text; });
  const lit = performance.now() - litAt.current < 700;
  return <span key={lit ? litAt.current : 0} className={"tally" + (lit ? " lit" : "") + (className ? " " + className : "")} title={title}>{text}</span>;
}

/** Charter: a vellum sheet with a double engraved frame. The body on the left, the seal (what it comes to) on the right, or below with `vertical`. */
export function Charter({ body, seal, vertical, className }: { body: ReactNode; seal?: ReactNode; vertical?: boolean; className?: string }) {
  return (
    <div className={"charter" + (vertical ? " v" : "") + (className ? " " + className : "")}>
      <div className="charter-body">{body}</div>
      {seal ? <div className="charter-seal">{seal}</div> : null}
    </div>
  );
}

/** Reads a colour token off the document, for canvas drawing (follows the day / night theme). */
export function token(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

const MARK_PATH = "M92.3 839.1C87.2 838.9 86.1 838.5 86.1 836.4C86.1 835.2 86.0 835.1 81.9 835.1C73.8 835.1 72.9 831.5 80.3 829.1C119.7 816.1 148.7 794.3 172.4 760.0C174.5 757.1 176.8 753.4 177.6 751.7C178.5 750.0 179.9 747.6 180.7 746.4C181.6 745.1 182.9 742.9 183.7 741.5C184.5 740.1 185.8 737.7 186.6 736.2C187.4 734.8 189.6 730.6 191.5 726.9C193.4 723.2 197.1 716.1 199.8 711.1C206.1 699.4 214.0 684.3 218.5 675.7C221.8 669.4 223.9 665.6 226.6 660.7C227.3 659.5 229.9 654.5 232.4 649.6C235.0 644.7 237.2 640.4 237.4 640.1C237.7 639.8 239.8 635.8 242.1 631.2C244.4 626.7 247.5 620.8 248.9 618.2C250.3 615.6 253.6 609.3 256.2 604.3C258.8 599.2 262.2 592.8 263.7 589.9C265.1 587.1 267.6 582.5 269.1 579.6C270.6 576.8 274.6 569.0 278.0 562.3C281.5 555.5 284.9 548.9 285.7 547.5C286.5 546.1 289.7 540.0 292.8 533.9C296.0 527.8 300.0 520.1 301.7 516.9C303.5 513.7 305.4 510.1 306.0 508.9C307.5 505.6 309.7 501.4 314.2 493.0C316.4 488.9 318.9 484.0 319.8 482.2C320.7 480.3 322.0 477.8 322.6 476.6C323.3 475.4 325.0 472.0 326.6 469.1C328.1 466.2 331.6 459.5 334.2 454.3C336.9 449.1 340.4 442.3 342.1 439.0C343.8 435.8 346.4 430.8 347.9 427.9C349.3 425.0 351.0 422.0 351.5 421.2C352.0 420.5 354.8 415.2 357.6 409.6C360.5 403.9 364.2 396.6 365.9 393.4C367.7 390.2 371.8 382.3 375.1 375.9C381.1 364.3 383.1 360.4 386.4 354.5C387.3 352.8 391.5 344.8 395.7 336.7C399.9 328.6 404.4 319.9 405.7 317.5C407.0 315.1 409.8 309.8 411.8 305.8C413.9 301.8 417.2 295.5 419.2 291.6C421.2 287.8 424.6 281.2 426.8 276.9C432.4 266.2 437.2 257.1 443.7 244.6C451.3 230.1 458.8 215.6 463.9 205.7C476.1 181.7 479.6 175.0 480.0 174.5C480.2 174.2 483.2 168.5 486.6 161.7C500.0 135.2 500.7 134.3 503.4 136.1C504.3 136.7 507.0 141.4 510.9 149.1C514.3 155.7 518.9 164.7 521.1 169.0C523.4 173.3 526.2 178.8 527.4 181.2C528.5 183.7 529.8 186.2 530.2 186.8C530.9 188.0 539.9 205.6 553.4 232.4C558.5 242.5 563.2 251.8 563.9 253.0C564.6 254.2 566.1 257.2 567.2 259.6C568.4 262.1 571.9 269.0 574.9 274.9C578.0 280.9 587.7 299.9 596.4 317.2C611.5 347.1 619.9 363.8 632.1 387.6C635.1 393.4 640.9 404.8 645.1 412.9C658.2 438.6 662.8 447.6 664.7 451.0C665.7 452.8 669.1 459.5 672.3 465.7C678.9 478.6 684.6 489.6 688.7 497.5C690.3 500.4 694.1 507.8 697.3 514.1C700.5 520.3 703.3 525.7 703.5 526.1C703.8 526.4 707.0 532.5 710.7 539.7C714.4 546.9 718.7 555.3 720.3 558.4C723.4 564.4 726.2 569.7 732.4 581.5C734.5 585.6 738.0 592.1 740.1 595.9C742.1 599.7 745.2 605.6 747.0 609.0C748.7 612.4 751.9 618.4 754.0 622.3C756.0 626.3 759.1 632.3 760.9 635.7C769.3 652.1 776.0 665.0 780.8 674.1C783.7 679.6 786.9 685.9 787.9 688.1C788.9 690.4 790.3 692.9 790.9 693.8C791.5 694.6 794.3 699.8 797.1 705.3C799.9 710.8 803.4 717.4 804.8 720.0C808.0 725.6 811.6 732.4 815.0 738.9C823.3 754.9 837.7 774.5 850.4 787.3C859.6 796.4 874.6 807.9 882.7 812.0C884.4 812.8 887.8 814.6 890.2 815.9C896.8 819.5 903.0 822.1 913.6 825.8C923.7 829.3 924.8 829.9 924.2 831.7C923.8 833.0 923.1 833.2 917.6 833.7C914.5 834.0 913.9 834.3 913.9 835.1C913.9 838.2 924.3 838.0 776.9 837.9C702.8 837.9 636.8 837.9 630.3 837.9C619.2 837.9 618.4 837.8 617.4 836.8C615.9 835.3 616.0 834.7 617.9 833.6C619.1 832.9 619.6 832.2 619.6 831.1C619.6 830.1 620.0 829.5 621.1 829.1C623.3 828.3 640.4 822.9 640.9 822.9C641.3 822.9 645.1 821.2 651.8 818.1C674.0 807.6 684.5 795.1 685.6 777.5C686.1 768.8 685.2 764.3 679.9 749.7C678.9 747.1 661.2 711.5 658.5 706.9C657.8 705.7 655.4 701.2 653.2 696.9C651.0 692.6 647.9 686.7 646.4 683.8C644.8 680.9 642.2 675.9 640.5 672.7C637.7 667.1 629.1 650.9 621.6 637.1C619.6 633.6 616.9 628.4 615.4 625.7C611.8 618.9 610.3 616.1 606.7 609.5C605.0 606.5 603.0 602.9 602.3 601.5C601.0 599.2 600.7 599.0 599.0 599.1C595.1 599.3 581.9 600.4 577.7 601.0C560.1 603.1 557.3 603.6 548.7 605.7C531.0 610.1 521.0 614.7 514.6 621.5C501.8 634.9 495.5 657.3 492.2 701.3C491.9 705.6 491.4 712.1 491.1 715.8C490.8 719.5 490.2 727.8 489.8 734.3C489.0 746.0 488.7 747.6 487.8 746.2C487.4 745.5 487.2 744.2 486.1 729.1C485.8 725.2 485.3 718.9 484.9 715.2C484.6 711.6 484.2 705.4 483.9 701.4C481.7 671.4 476.8 648.0 470.1 634.5C458.9 612.3 437.9 604.7 373.2 599.8C361.4 598.9 359.3 598.7 359.3 598.1C359.3 597.3 360.9 597.1 370.4 596.2C375.4 595.7 381.9 595.1 384.9 594.8C387.8 594.4 392.2 594.0 394.7 593.7C399.6 593.3 400.8 592.8 398.7 592.3C396.9 591.9 376.2 589.9 366.5 589.2C349.7 588.0 351.4 587.1 373.7 585.1C388.4 583.8 407.1 581.5 410.7 580.6C412.6 580.2 415.3 579.7 416.8 579.5C421.2 578.9 435.4 575.6 438.8 574.3C461.9 565.9 471.4 552.5 477.7 520.0C480.4 505.9 482.0 495.9 482.8 487.7C483.1 484.4 483.5 481.2 483.6 480.8C483.7 480.3 484.2 475.1 484.7 469.1C485.5 459.2 485.9 455.2 487.0 444.7C487.3 441.8 488.3 439.8 488.3 442.0C488.3 442.4 488.7 446.3 489.2 450.7C489.6 455.2 490.3 461.9 490.6 465.7C494.0 510.4 500.1 539.9 508.5 552.4C518.4 567.0 526.8 572.4 548.1 577.9C561.4 581.4 592.9 586.1 592.9 584.7C592.9 584.2 582.5 564.3 580.3 560.6C579.4 559.1 578.2 556.7 577.7 555.3C577.1 553.9 576.1 551.9 575.3 550.7C574.6 549.6 572.8 546.4 571.3 543.5C569.8 540.7 566.5 534.5 564.0 529.8C561.6 525.2 559.5 521.2 559.5 521.0C559.5 520.9 559.0 520.0 558.5 519.2C557.9 518.4 555.5 514.0 553.1 509.4C550.7 504.8 547.0 497.8 544.9 493.8C542.7 489.9 539.3 483.2 537.1 479.1C535.0 475.0 533.1 471.4 532.9 471.0C532.6 470.7 530.7 467.2 528.6 463.2C526.6 459.3 523.4 453.4 521.7 450.2C519.9 447.0 517.3 442.0 515.8 439.0C514.4 436.1 511.7 431.3 510.0 428.2C508.2 425.1 505.0 419.1 502.8 414.8C500.5 410.6 497.5 404.9 496.1 402.3C494.6 399.7 491.9 394.4 490.0 390.7C488.1 386.9 486.0 382.8 485.3 381.5C483.7 378.8 481.3 374.4 477.3 367.0C473.7 360.4 473.5 360.1 472.5 361.2C471.6 362.1 467.8 368.9 462.6 378.9C460.8 382.4 458.9 385.9 458.3 386.7C457.8 387.5 455.1 392.4 452.4 397.6C449.7 402.8 446.5 408.8 445.2 411.0C443.9 413.1 441.4 417.7 439.6 421.2C437.8 424.8 434.4 431.3 432.0 435.7C429.5 440.1 425.6 447.4 423.3 451.8C421.0 456.3 418.7 460.5 418.2 461.3C417.7 462.1 415.8 465.4 414.1 468.8C412.4 472.2 410.2 476.3 409.3 478.0C408.3 479.7 406.3 483.2 404.9 485.8C403.4 488.4 401.4 492.3 400.3 494.4C399.3 496.5 396.6 501.7 394.3 505.8C392.1 509.9 388.3 517.1 386.0 521.7C383.6 526.2 380.8 531.6 379.6 533.6C378.5 535.6 376.6 539.4 375.3 542.0C374.0 544.6 371.7 548.9 370.1 551.7C368.5 554.4 364.7 561.5 361.6 567.3C358.6 573.1 355.5 578.8 354.8 580.1C354.1 581.3 351.7 585.9 349.4 590.4C347.1 594.8 344.7 599.3 344.0 600.4C342.1 603.5 340.0 607.5 336.4 614.5C334.5 618.2 331.9 622.9 330.6 625.1C329.3 627.2 326.2 632.9 323.8 637.7C318.5 647.8 317.2 650.2 315.8 652.2C315.2 653.0 313.9 655.6 312.8 657.9C311.1 661.7 308.9 665.8 304.5 673.2C303.7 674.6 301.6 678.6 299.9 682.1C298.2 685.7 296.4 689.2 295.9 689.9C294.7 691.7 292.5 695.5 286.4 707.2C283.7 712.2 280.3 718.5 278.9 721.1C277.4 723.7 274.8 728.6 273.2 731.9C271.5 735.3 269.7 738.7 269.1 739.5C268.0 741.0 263.2 751.5 261.5 755.8C249.6 787.4 260.9 810.8 293.9 822.8C301.6 825.6 308.1 827.7 312.0 828.8C316.3 830.0 318.1 831.1 318.1 832.4C318.1 833.1 318.8 833.7 320.3 834.3C322.9 835.4 323.5 837.6 321.3 838.4C320.2 838.8 103.5 839.5 92.3 839.1ZM599.0 596.0C599.0 595.8 598.2 594.1 597.3 592.4C595.3 588.8 596.2 588.9 585.9 590.1C582.0 590.5 577.2 591.0 575.4 591.2C564.3 592.3 565.6 592.9 584.3 594.9C587.3 595.2 591.5 595.7 593.5 595.9C598.6 596.5 599.0 596.5 599.0 596.0Z";
