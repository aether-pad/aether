/**
 * sx.tsx — small pieces shared by the system apps (Keys, Telegram, Voice,
 * Security, Skills, Files, Recorder, Brain, Memory): the arrow, section names,
 * the step rail and the charter card. Styles in systems.css.
 */
import type { ReactNode } from "react";
import { Icon } from "../ui/icons.tsx";
import "./systems.css";

/** An arrow for an action that goes somewhere. */
export function Arrow({ dir = "right", size = 14, className }: { dir?: "right" | "left" | "up" | "down" | "upright"; size?: number; className?: string }) {
  const rot = { right: 0, down: 90, left: 180, up: -90, upright: -45 }[dir];
  return (
    <svg className={"sx-arrow " + (className ?? "")} width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden style={{ transform: `rotate(${rot}deg)` }}>
      <path d="M2.5 8h10M8.5 3.5 13 8l-4.5 4.5" />
    </svg>
  );
}

/** A section name: the star, the name in caps, an optional count and a quiet hint on the right. */
export function Way({ children, count, hint, tone, id }: { children: ReactNode; count?: ReactNode; hint?: ReactNode; tone?: "signal" | "plain"; id?: string }) {
  return (
    <div className={"sx-way" + (tone === "signal" ? " signal" : "")} id={id}>
      <span className="sx-way-a"><Arrow size={11} /></span>
      <span className="sx-way-t">{children}</span>
      {count !== undefined ? <span className="sx-gate">{count}</span> : null}
      <span className="grow" />
      {hint ? <span className="sx-way-h">{hint}</span> : null}
    </div>
  );
}

/** Step rail: done steps get a check, the current one is gilded, the rest are quiet. */
export function Steps({ steps, current }: { steps: { label: string; done?: boolean }[]; current: number }) {
  return (
    <ol className="sx-steps" aria-label="Steps">
      {steps.map((s, i) => (
        <li key={s.label} className={"sx-step" + (i === current ? " now" : s.done ? " done" : "")} aria-current={i === current ? "step" : undefined}>
          <span className="sx-step-n">{s.done && i !== current ? <Icon name="check" size={11} /> : i + 1}</span>
          <span className="sx-step-l">{s.label}</span>
          {i < steps.length - 1 ? <Arrow size={12} className="sx-step-to" /> : null}
        </li>
      ))}
    </ol>
  );
}

/** Charter card: the body on the left, a starred rule, the seal on the right. */
export function Pass({ route, stub, className }: { route: ReactNode; stub: ReactNode; className?: string }) {
  return (
    <div className={"sx-pass " + (className ?? "")}>
      <div className="sx-pass-route">{route}</div>
      <div className="sx-pass-perf" aria-hidden />
      <div className="sx-pass-stub">{stub}</div>
    </div>
  );
}
