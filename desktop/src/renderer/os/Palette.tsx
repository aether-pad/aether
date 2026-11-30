/** Palette.tsx — ⌘K: open or switch to any app, run a layout, a few commands. */
import { useEffect, useMemo, useState } from "react";
import { Cell, useCell } from "../lib/store.ts";
import { call } from "../lib/bridge.ts";
import { has, trench, voiceState } from "../lib/live.ts";
import { APPS, DOCK_ORDER } from "./registry.ts";
import { open, wm, PRESETS, applyPreset, minimizeAll, snap } from "./wm.ts";
import { Icon, type IconName } from "../ui/icons.tsx";
import { orbOpen } from "./Orb.tsx";
import { spaceUi, watch, mine } from "./spaces.ts";

export const paletteOpen = new Cell(false);

interface Item { id: string; group: string; label: string; icon: IconName; hint?: string; run: () => void; words?: string }

function items(): Item[] {
  const s = wm.get();
  const out: Item[] = DOCK_ORDER.map((id) => ({
    id: "app:" + id, group: "Apps", label: APPS[id].title, icon: id, words: APPS[id].words,
    hint: s.wins[id] ? (s.wins[id]!.min ? "minimised" : "open") : "", run: () => open(id),
  }));
  for (const [k, p] of Object.entries(PRESETS)) out.push({ id: "preset:" + k, group: "Layouts", label: p.name, icon: "grid", hint: "⌥" + p.key, words: p.hint, run: () => applyPreset(k) });
  out.push({ id: "clear", group: "Layouts", label: "Clear desktop", icon: "min", hint: "⌥0", run: minimizeAll });
  if (s.focus) {
    const f = s.focus;
    out.push({ id: "snapL", group: "Window", label: `Snap ${APPS[f].title} left`, icon: "grid", hint: "⌥←", run: () => snap(f, "left") });
    out.push({ id: "snapR", group: "Window", label: `Snap ${APPS[f].title} right`, icon: "grid", hint: "⌥→", run: () => snap(f, "right") });
    out.push({ id: "max", group: "Window", label: `Maximise ${APPS[f].title}`, icon: "max", hint: "⌥↵", run: () => snap(f, "max") });
  }
  const sp = spaceUi.get();
  const one = !sp.split ? "one space now" : "";
  out.push({ id: "watch", group: "Agent", label: "Watch the agent", icon: "brain", hint: one || (sp.view === "agent" ? "showing" : "⌘⇧A"), words: "agent workspace space view live hands free", run: watch });
  out.push({ id: "mine", group: "Agent", label: "My workspace", icon: "grid", hint: one || (sp.view === "you" ? "showing" : "⌘⇧A"), words: "my workspace space own windows back", run: mine });
  out.push({ id: "orb", group: "Agent", label: "Talk to the agent", icon: "chat", hint: "⌘J", words: "orb ask message", run: () => orbOpen.set(true) });
  if (has("trench.start")) {
    const on = !!trench.get()?.running;
    out.push({ id: "trench", group: "Agent", label: on ? "Stop the engine" : "Start the engine", icon: on ? "stop" : "play", run: () => { call(on ? "trench.stop" : "trench.start", {}).then((t) => trench.set(t as never)).catch(() => {}); } });
  }
  if (has("voice.start")) {
    const on = voiceState.get().state !== "off";
    out.push({ id: "voice", group: "Agent", label: on ? "Stop voice" : "Start voice", icon: "voice", run: () => { call(on ? "voice.stop" : "voice.start", {}).catch(() => {}); } });
  }
  return out;
}

const score = (q: string, it: Item) => {
  if (!q) return 1;
  const hay = (it.label + " " + (it.words ?? "") + " " + it.group).toLowerCase();
  const ql = q.toLowerCase();
  if (it.label.toLowerCase().startsWith(ql)) return 3;
  if (hay.includes(ql)) return 2;
  let i = 0;
  for (const ch of hay) if (ch === ql[i]) i++;
  return i === ql.length ? 1 : 0;
};

export function Palette() {
  const isOpen = useCell(paletteOpen);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const list = useMemo(() => (isOpen ? items().map((it) => [score(q, it), it] as const).filter(([s]) => s > 0).sort((a, b) => b[0] - a[0]).map(([, it]) => it) : []), [q, isOpen]);
  useEffect(() => { setSel(0); }, [q]);
  useEffect(() => { if (isOpen) setQ(""); }, [isOpen]);
  if (!isOpen) return null;
  const go = (it?: Item) => { if (!it) return; paletteOpen.set(false); it.run(); };
  let group = "";
  return (
    <>
      <div className="scrim" onPointerDown={() => paletteOpen.set(false)} />
      <div className="palette" role="dialog" aria-label="Command palette">
        <div className="q">
          <Icon name="search" size={16} />
          <input autoFocus value={q} placeholder="Where to? An app, a layout, a command…" onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") { e.preventDefault(); setSel((s) => Math.min(list.length - 1, s + 1)); }
              else if (e.key === "ArrowUp") { e.preventDefault(); setSel((s) => Math.max(0, s - 1)); }
              else if (e.key === "Enter") { e.preventDefault(); go(list[sel]); }
              else if (e.key === "Escape") { e.preventDefault(); paletteOpen.set(false); }
            }} />
          <kbd>esc</kbd>
        </div>
        <div className="list">
          {list.map((it, i) => {
            const head = it.group !== group ? (group = it.group) : null;
            return (
              <div key={it.id}>
                {head ? <div className="grp cap sm">{head}</div> : null}
                <div className={"it" + (i === sel ? " on" : "")} onMouseEnter={() => setSel(i)} onClick={() => go(it)}>
                  <Icon name={it.icon} size={15} />
                  <span>{it.label}</span>
                  <span className="k">{it.hint}</span>
                </div>
              </div>
            );
          })}
          {!list.length ? <div className="empty" style={{ minHeight: 60 }}><span className="d">Nothing matches.</span></div> : null}
        </div>
      </div>
    </>
  );
}
