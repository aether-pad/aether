/**
 * SpacePill.tsx — the small pill in the dock, beside the orb, while there are
 * two workspaces.
 *   In your space: a live miniature of the agent's space, what the agent is
 *   doing in a few words, and Watch. After 30 quiet seconds it counts down
 *   ("Back to the agent in 5…") with Stay and Watch now.
 *   In the agent's space: "Watching the agent", and the way back.
 */
import { useCell, useSel } from "../lib/store.ts";
import { agent, lastAction, thoughts } from "../lib/live.ts";
import { useNow, Tally } from "../ui/kit.tsx";
import { spaces, agentTouch, type Win } from "./wm.ts";
import { spaceUi, machine, watch, mine } from "./spaces.ts";

const KEY = "⌘⇧A";

/** What the agent is doing, in a few words. */
function useDoing(now: number): string {
  const a = useCell(lastAction);
  const st = useCell(agent);
  const last = useSel(thoughts, (t) => t[t.length - 1]?.text ?? "");
  if (a && now - machine.s.lastAction < 15_000) return a.label;
  return st.detail || last || (st.state === "idle" ? "Waiting" : st.state);
}

/** The agent's space, drawn small: its windows, the one it works in now, and a pulse where it is. */
function MiniMap({ now }: { now: number }) {
  const st = useSel(spaces, (s) => s.agent);
  const touch = useCell(agentTouch);
  const W = 58, H = 34;
  const sx = W / Math.max(1, st.area.w), sy = H / Math.max(1, st.area.h);
  const vis = st.z.filter((id) => st.wins[id] && !st.wins[id]!.min);
  let hot: Win | null = null;
  let hotAt = 0;
  for (const id of vis) { const t = touch[id] ?? 0; if (t > hotAt) { hotAt = t; hot = st.wins[id]!; } }
  const live = hot && now - hotAt < 8000;
  return (
    <svg className="sp-map" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden>
      <rect x="0.5" y="0.5" width={W - 1} height={H - 1} rx="2" className="sp-map-desk" />
      {vis.map((id) => {
        const w = st.wins[id]!;
        const on = live && hot?.id === id;
        return <rect key={id} x={Math.max(1, w.x * sx)} y={Math.max(1, w.y * sy)} width={Math.max(3, w.w * sx - 1)} height={Math.max(3, w.h * sy - 1)} rx="1" className={"sp-map-win" + (on ? " on" : st.focus === id ? " focus" : "")} />;
      })}
      {live && hot ? <circle cx={(hot.x + hot.w / 2) * sx} cy={(hot.y + Math.min(hot.h / 2, 120)) * sy} r="2.2" className="sp-map-dot" /> : null}
    </svg>
  );
}

export function SpacePill() {
  const u = useCell(spaceUi);
  const now = useNow(500);
  const doing = useDoing(now);
  if (!u.split) return null;
  if (u.view === "agent") {
    return (
      <div className="space-pill watching" role="status">
        <span className="sp-live" />
        <span className="sp-txt" title="A click, key or scroll anywhere takes you back to your workspace. It only takes you back; it does not act on the agent's windows."><b>Watching the agent.</b> Click anywhere to go back.</span>
        <button className="sp-btn" onClick={mine} title={"Back to your workspace  " + KEY}>My workspace</button>
      </div>
    );
  }
  if (u.countdown !== null) {
    return (
      <div className="space-pill counting" role="status" aria-live="polite">
        <MiniMap now={now} />
        <span className="sp-txt"><b>Back to the agent in</b> <Tally value={String(u.countdown).padStart(2, " ")} /></span>
        <button className="sp-btn" onClick={mine} title="Stay in your workspace">Stay</button>
        <button className="sp-btn hot" onClick={watch} title={"Watch the agent now  " + KEY}>Watch now</button>
      </div>
    );
  }
  return (
    <div className="space-pill" role="status" title="Your workspace. The agent keeps working in its own space; nothing it does moves your windows.">
      <MiniMap now={now} />
      <span className="sp-txt"><span className="sp-who">Agent</span><span className="sp-what">{doing}</span></span>
      <button className="sp-btn hot" onClick={watch} title={"Watch the agent  " + KEY}>Watch <kbd>{KEY}</kbd></button>
    </div>
  );
}
