/**
 * Boot.tsx — the opening: the Aether mark over the sky, the name under it and one quiet
 * line while the link to the agent comes up. It fades out as soon as the link is up, and after 2.5 s
 * at most, so it never stands between the person and the desk.
 */
import { useEffect, useState } from "react";
import { useCell } from "../lib/store.ts";
import { link } from "../lib/live.ts";
import { markDay, markNight } from "./brand.ts";

export function Boot() {
  const lk = useCell(link);
  const [phase, setPhase] = useState<"on" | "fading" | "gone">("on");
  const [late, setLate] = useState(false);
  useEffect(() => {
    const t1 = setTimeout(() => setLate(true), 2500);
    return () => clearTimeout(t1);
  }, []);
  const done = lk.connected || late;
  useEffect(() => {
    if (!done || phase !== "on") return;
    // a moment on screen even when the link is instant, so it reads as a start, not a flicker
    const t = setTimeout(() => setPhase("fading"), 450);
    return () => clearTimeout(t);
  }, [done, phase]);
  useEffect(() => {
    if (phase !== "fading") return;
    const t = setTimeout(() => setPhase("gone"), 420);
    return () => clearTimeout(t);
  }, [phase]);
  if (phase === "gone") return null;
  return (
    <div className={"boot" + (phase === "fading" ? " out" : "")} aria-hidden>
      <img src={document.documentElement.dataset.theme === "dark" ? markNight : markDay} alt="" draggable={false} />
      <div className="name">AETHER</div>
      <div className="boot-line">{lk.connected ? "Above the clouds." : "Rising through the clouds…"}</div>
    </div>
  );
}
