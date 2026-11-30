/**
 * Desktop.tsx — the desk: windows in z-order, the snap preview, and the agent's layer on top.
 * With nothing open the desk is open sky: the mark, the name and the ways in.
 *
 * Both workspaces are rendered into one flat list of windows, keyed by the
 * window's `inst` (its mounted app), in creation order, so nothing remounts or
 * moves in the DOM when the spaces split, switch or merge. The space on screen
 * is shown; the other one is hidden and inert, and a switch is a cross-fade.
 * A fresh copy made for the agent's space while it is hidden is mounted a
 * moment later, when the renderer is idle, so the click that split the spaces
 * never waits for it.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AppId } from "../../../../shared/contract.ts";
import { useCell } from "../lib/store.ts";
import { spaces, shownSpace, setArea, type Win, type SpaceId } from "./wm.ts";
import { Window, SnapPreview } from "./Window.tsx";
import { AppBody } from "./appComponents.tsx";
import { PRESETS } from "./wm.ts";
import { Orb } from "./Orb.tsx";
import { Pointer } from "./Pointer.tsx";
import { Lines } from "./Lines.tsx";
import { restoreFocus } from "./spaces.ts";
import { markDay, markNight } from "./brand.ts";
import { StarRule } from "../ui/kit.tsx";
import { prefs } from "../lib/live.ts";

interface Item { space: SpaceId; win: Win; z: number; shown: boolean; key: number }

export function Desktop() {
  const ref = useRef<HTMLDivElement>(null);
  const s = useCell(spaces);
  const night = useCell(prefs).theme === "night";
  const view = shownSpace(s);
  useEffect(() => {
    const el = ref.current!;
    const ro = new ResizeObserver(() => setArea({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setArea({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  const items: Item[] = [];
  for (const sp of (s.split ? ["agent", "you"] : ["agent"]) as SpaceId[]) {
    const st = sp === "you" ? s.you! : s.agent;
    for (const id of Object.keys(st.wins) as AppId[]) {
      const win = st.wins[id] as Win;
      items.push({ space: sp, win, z: 10 + st.z.indexOf(id), shown: sp === view, key: win.inst ?? 0 });
    }
  }
  // Creation order: new instances always come last, so React never moves an existing window.
  items.sort((a, b) => a.key - b.key);

  // Mount hidden copies lazily, one per idle moment; anything ever shown stays mounted.
  const mounted = useRef(new Set<number>()).current;
  const [, warmed] = useState(0);
  for (const it of items) if (it.shown) mounted.add(it.key);
  const cold = items.filter((it) => !mounted.has(it.key)).map((it) => it.key);
  useEffect(() => {
    if (!cold.length) return;
    const id = requestIdleCallback(() => { mounted.add(cold[0]); warmed((n) => n + 1); }, { timeout: 1500 });
    return () => cancelIdleCallback(id);
  }, [cold.join(",")]);

  // After a switch, put the cursor back where it was in this space.
  useLayoutEffect(() => { restoreFocus(view); }, [view]);

  const st = view === "you" && s.you ? s.you : s.agent;
  const anyVisible = (Object.values(st.wins) as Win[]).some((w) => !w.min);
  return (
    <main className="desk" ref={ref} data-view={view}>
      {!anyVisible ? (
        <div className="desk-mark">
          <img className="word" src={night ? markNight : markDay} alt="" draggable={false} />
          <div className="name">AETHER</div>
          <div className="tag-line">Trade above the clouds.</div>
          <StarRule />
          <div className="ways">
            <span className="quiet sm"><kbd>⌘K</kbd> Open anything</span>
            {Object.values(PRESETS).map((p) => <span key={p.key} className="quiet sm"><kbd>⌥{p.key}</kbd> {p.name}</span>)}
          </div>
        </div>
      ) : null}
      {items.map((it) => (
        <Window key={it.key} win={it.win} z={it.z} space={it.space} shown={it.shown} body={mounted.has(it.key)}>
          <AppBody id={it.win.id} />
        </Window>
      ))}
      <SnapPreview />
    </main>
  );
}

/** The agent's own layer, over the whole OS (so the orb can berth in the dock): lines, pointer, orb. */
export function AgentLayer() {
  return (
    <div className="agent-layer">
      <Lines />
      <Pointer />
      <Orb />
    </div>
  );
}
