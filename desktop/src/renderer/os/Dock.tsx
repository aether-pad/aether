/** Dock.tsx — launch and switch apps, see where the agent is working, one-key layouts, and (while there are two workspaces) the pill beside the orb. */
import { useState } from "react";
import type { AppId } from "../../../../shared/contract.ts";
import { useCell, useSel } from "../lib/store.ts";
import { approvals, thoughts, agent } from "../lib/live.ts";
import { APPS, DOCK_ORDER } from "./registry.ts";
import { wm, open, focus, minimize, agentTouch, PRESETS, applyPreset } from "./wm.ts";
import { Icon } from "../ui/icons.tsx";
import { useNow, Star } from "../ui/kit.tsx";
import { paletteOpen } from "./Palette.tsx";
import { SpacePill } from "./SpacePill.tsx";
import { spaceUi } from "./spaces.ts";

export function Dock() {
  const s = useCell(wm);
  const touch = useCell(agentTouch);
  const ap = useCell(approvals);
  const th = useCell(thoughts);
  const ag = useCell(agent);
  const now = useNow(1000);
  const split = useSel(spaceUi, (u) => u.split);
  const [tip, setTip] = useState<{ x: number; text: string } | null>(null);
  const perMin = th.filter((t) => now - t.at < 60_000).length;

  const click = (id: AppId) => {
    const w = s.wins[id];
    if (!w) open(id);
    else if (w.min) focus(id);
    else if (s.focus === id) minimize(id);
    else focus(id);
  };

  let lastGroup = "";
  return (
    <footer className="dock">
      <button className="dk" onClick={() => paletteOpen.set(true)} onMouseEnter={(e) => setTip({ x: e.currentTarget.getBoundingClientRect().left, text: "Command palette  ⌘K" })} onMouseLeave={() => setTip(null)}>
        <Icon name="search" size={15} /><span className="lbl">⌘K</span>
      </button>
      <span className="sep" />
      {DOCK_ORDER.map((id) => {
        const meta = APPS[id];
        const w = s.wins[id];
        const sep = lastGroup && lastGroup !== meta.group;
        lastGroup = meta.group;
        const cls = "dk" + (w ? " open" : "") + (s.focus === id && w && !w.min ? " focused" : "");
        const agentHere = now - (touch[id] ?? 0) < 8000;
        const badge = id === "chat" && ap.length ? ap.length : 0;
        return (
          <span key={id} style={{ display: "contents" }}>
            {sep ? <span className="sep" /> : null}
            <button className={cls} onClick={() => click(id)} data-aether-target={"app:" + id}
              onMouseEnter={(e) => setTip({ x: e.currentTarget.getBoundingClientRect().left, text: meta.title + (w?.min ? "  (minimised)" : "") })} onMouseLeave={() => setTip(null)}>
              <Icon name={id} size={16} />
              {s.focus === id && w && !w.min ? <span className="lbl">{meta.title}</span> : null}
              {agentHere ? <span className="agentdot" /> : null}
              {badge ? <span className="badge">{badge}</span> : null}
            </button>
          </span>
        );
      })}
      <span className="grow" />
      {split ? <div className="dock-pill"><SpacePill /></div> : (
        <span className="pulse w-md" title="The agent's state, and its thoughts in the last minute">
          <span className="chip agent"><Star size={8} />{ag.state}</span><span className="num">{perMin}</span> thoughts/min
        </span>
      )}
      <div className="presets">
        {Object.entries(PRESETS).map(([k, p]) => (
          <button key={k} className="pre" onClick={() => applyPreset(k)} onMouseEnter={(e) => setTip({ x: e.currentTarget.getBoundingClientRect().left - 60, text: p.name + ": " + p.hint })} onMouseLeave={() => setTip(null)}>
            <kbd>⌥{p.key}</kbd><span className="w-sm">{p.short}</span>
          </button>
        ))}
      </div>
      {tip ? <div className="tip" style={{ left: Math.max(4, Math.min(window.innerWidth - 260, tip.x)), bottom: 50 }}>{tip.text}</div> : null}
    </footer>
  );
}
