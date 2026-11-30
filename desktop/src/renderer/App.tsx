/** App.tsx — Aether: the departures strip, the desk, the dock, the palette, the two workspaces, first run, the boot screen. */
import { useEffect, useRef } from "react";
import { Strip } from "./os/Strip.tsx";
import { Desktop, AgentLayer } from "./os/Desktop.tsx";
import { Dock } from "./os/Dock.tsx";
import { Palette } from "./os/Palette.tsx";
import { installKeys } from "./os/keys.ts";
import { installSpaces, spaceUi } from "./os/spaces.ts";
import { installAutoClose } from "./os/autoClose.ts";
import { Boot } from "./os/Boot.tsx";
import { Welcome } from "./os/Welcome.tsx";
import { restore, applyPreset, open, wm, snap, type Zone } from "./os/wm.ts";
import { orbOpen } from "./os/Orb.tsx";
import type { AppId } from "../../../shared/contract.ts";
import { APPS } from "./os/registry.ts";

// Capture runs pass a layout in the URL hash: #layout=deck&apps=brain,memory&focus=brain&orb=open&params=memory:id=...
// (#welcome=1 shows the first-run screen even in demo mode; see os/Welcome.tsx)
// and may shorten the workspace timers: &idle=3&countdown=5&merge=60 (seconds; see os/spaces.ts).
const hash = new URLSearchParams(location.hash.slice(1));
let started = false;
function startLayout() {
  if (started) return;
  started = true;
  const shot = hash.has("layout") || hash.has("apps");
  const had = restore({ skip: shot });
  if (shot) {
    const layout = hash.get("layout");
    // let the desk measure itself before computing rects
    requestAnimationFrame(() => {
      if (layout && layout !== "none") applyPreset(layout);
      const apps = (hash.get("apps") || "").split(",").filter((x): x is AppId => !!x && x in APPS);
      const zones = (hash.get("zones") || "").split(",");
      apps.forEach((a, i) => { open(a); if (zones[i]) snap(a, zones[i] as Zone); });
      for (const p of hash.getAll("params")) { const [app, kv] = p.split(":"); const [k, v] = (kv || "").split("="); if (app in APPS) open(app as AppId, { [k]: v }); }
      const f = hash.get("focus") as AppId | null;
      if (f && wm.get().wins[f]) open(f);
      if (hash.get("orb") === "open") setTimeout(() => orbOpen.set(true), 300);
    });
  } else if (!had) {
    requestAnimationFrame(() => applyPreset("deck"));
  }
}

export function App() {
  // Spaces first: their key and click listeners must run before the shortcuts act.
  useEffect(() => { startLayout(); const a = installSpaces(); const b = installKeys(); const c = installAutoClose(); return () => { c(); b(); a(); }; }, []);
  // data-view ("one" | "agent" | "you") is written straight to the element, so the countdown never re-renders the OS.
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const put = () => { const u = spaceUi.get(); ref.current?.setAttribute("data-view", u.split ? u.view : "one"); };
    put();
    return spaceUi.subscribe(put);
  }, []);
  return (
    <div className="os" ref={ref} data-view="one">
      <Strip />
      <Desktop />
      <Dock />
      <AgentLayer />
      <Palette />
      <Welcome />
      <Boot />
    </div>
  );
}
