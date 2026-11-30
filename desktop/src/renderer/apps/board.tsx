/**
 * board.tsx: the pieces the trading apps share (Feed, Positions, Launch, Wallets, the
 * relay board), in the manuscript look: live figures in tabular numerals that are gilded
 * underneath for a breath when they change, small engraved stage words, code labels and
 * the charter card (vellum, double frame, body and seal).
 *
 * Motion: one 700 ms gilding on a pseudo-element when a figure changes. The first render is
 * never lit, so a row that scrolls into a virtual list stays still; prefers-reduced-motion skips it.
 * (Component names are kept from an earlier design so every app keeps compiling.)
 */
import "./board.css";
import { useLayoutEffect, useRef, type ReactNode } from "react";
import type { ChainId } from "../../types/desktop.ts";
import { isMarketChain, marketInfo } from "../lib/market.ts";

/** A live figure (or a ticker with tone "sym"). When the text changes it is gilded for a moment. */
export function Flap({ text, min = 0, size, tone, title, className }: { text: string; min?: number; size?: "sm" | "lg" | "xl"; tone?: "pos" | "neg" | "signal" | "dim" | "sym"; title?: string; className?: string }) {
  const s = text.length < min ? text.padStart(min, " ") : text;
  const prev = useRef<string | null>(null);
  const litAt = useRef(0);
  if (prev.current !== null && prev.current !== s) litAt.current = performance.now();
  useLayoutEffect(() => { prev.current = s; });
  const lit = performance.now() - litAt.current < 700;
  return <span key={lit ? litAt.current : 0} className={"fl" + (lit ? " lit" : "") + (size ? " " + size : "") + (tone ? " " + tone : "") + (className ? " " + className : "")} title={title}>{s}</span>;
}

/** A stage word with a coloured point; it fades in when it changes. */
export function Status({ word, tone, title }: { word: string; tone?: Tone; title?: string }) {
  const st = useRef<{ w: string | null; g: number }>({ w: null, g: 0 });
  if (st.current.w !== null && st.current.w !== word) st.current.g++;
  st.current.w = word;
  return <span key={st.current.g} className={"st-w " + (tone ?? "") + (st.current.g ? " flip" : "")} title={title}>{word}</span>;
}

export type Tone = "board" | "final" | "gone" | "late" | "off" | "pos" | "neg";

/** A small engraved code label for launch types and kinds (chains use <Glass>). */
export function GateChip({ code, tone, title }: { code: string; tone?: "signal" | "dim" | "you"; title?: string }) {
  return <span className={"gc" + (tone ? " " + tone : "")} title={title}>{code}</span>;
}

/** A chain's short code (ELY, BSC, SOL…), from the one chain list. */
export const chainCode = (c: ChainId | string) => (isMarketChain(c) ? marketInfo(c).short : String(c).slice(0, 4).toUpperCase());

/** Where a coin is on its curve. */
export function stageOf(t: { stage?: string; bonded?: boolean; bondingPct: number }): "new" | "bonding" | "migrated" {
  return (t.stage as "new" | "bonding" | "migrated" | undefined) ?? (t.bonded ? "migrated" : t.bondingPct >= 50 ? "bonding" : "new");
}
export const STAGE_WORD: Record<"new" | "bonding" | "migrated", [string, Tone]> = {
  new: ["New", "board"], bonding: ["Rising", "final"], migrated: ["Ascended", "gone"],
};

/** A heading in Cinzel caps with a vermilion initial, an optional note and actions. */
export function BoardHead({ title, note, children }: { title: ReactNode; note?: ReactNode; children?: ReactNode }) {
  return (
    <div className="bh">
      <span className="bh-t">{title}</span>
      {note ? <span className="bh-n">{note}</span> : null}
      <span className="grow" />
      {children}
    </div>
  );
}

/** The charter card: the body on the left, a starred rule, the seal on the right. */
export function Pass({ route, stub, tone, className, onClick }: { route: ReactNode; stub: ReactNode; tone?: "pos" | "neg" | "signal"; className?: string; onClick?: () => void }) {
  return (
    <div className={"bp" + (tone ? " " + tone : "") + (onClick ? " click" : "") + (className ? " " + className : "")} onClick={onClick}>
      <div className="bp-route">{route}</div>
      <div className="bp-perf" aria-hidden />
      <div className="bp-stub">{stub}</div>
    </div>
  );
}

/** A labelled field on a charter: small label over a mono value. */
export function PassField({ k, children, tone }: { k: string; children: ReactNode; tone?: string }) {
  return <div className="bp-f"><span className="bp-k">{k}</span><span className={"bp-v " + (tone ?? "")}>{children}</span></div>;
}

/** An arrow for a button that goes somewhere. */
export function Arrow({ size = 14, dir = "ur" }: { size?: number; dir?: "ur" | "r" }) {
  return (
    <svg className="ar" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {dir === "ur" ? <><path d="M7 17 17 7" /><path d="M8 7h9v9" /></> : <><path d="M4 12h15" /><path d="m13 6 6 6-6 6" /></>}
    </svg>
  );
}
