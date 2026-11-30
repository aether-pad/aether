/**
 * keys.ts — keyboard control of the desktop.
 *   ⌘K palette · ⌘J talk to the agent · ⌘W close · ⌘M minimise · ⌃Tab / ⌃⇧Tab cycle
 *   ⌥← ⌥→ ⌥↑ ⌥↓ snap halves · ⌥U ⌥I ⌥J ⌥K quarters · ⌥↵ maximise · ⌥1–4 layouts · ⌥0 clear
 *   ⌘⇧A watch the agent / back to my workspace (handled in spaces.ts, which sees keys first)
 */
import { wm, close, minimize, cycle, snap, toggleMax, applyPreset, minimizeAll, PRESETS } from "./wm.ts";
import { paletteOpen } from "./Palette.tsx";
import { orbOpen } from "./Orb.tsx";

export function installKeys() {
  const onKey = (e: KeyboardEvent) => {
    const f = wm.get().focus;
    const mod = e.metaKey || e.ctrlKey;
    if (e.metaKey && e.key.toLowerCase() === "k") { e.preventDefault(); paletteOpen.set(!paletteOpen.get()); return; }
    if (e.metaKey && e.key.toLowerCase() === "j") { e.preventDefault(); orbOpen.set(!orbOpen.get()); return; }
    if (e.key === "Escape") { if (paletteOpen.get()) paletteOpen.set(false); else if (orbOpen.get()) orbOpen.set(false); return; }
    if (e.ctrlKey && e.key === "Tab") { e.preventDefault(); cycle(e.shiftKey ? -1 : 1); return; }
    if (e.metaKey && e.key === "`") { e.preventDefault(); cycle(1); return; }
    if (e.metaKey && e.key.toLowerCase() === "w" && f) { e.preventDefault(); close(f); return; }
    if (e.metaKey && e.key.toLowerCase() === "m" && f) { e.preventDefault(); minimize(f); return; }
    if (!e.altKey || mod) return;
    const code = e.code;
    const preset = Object.entries(PRESETS).find(([, p]) => code === "Digit" + p.key);
    if (preset) { e.preventDefault(); applyPreset(preset[0]); return; }
    if (code === "Digit0") { e.preventDefault(); minimizeAll(); return; }
    if (!f) return;
    const zones: Record<string, Parameters<typeof snap>[1]> = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "top", ArrowDown: "bottom", KeyU: "tl", KeyI: "tr", KeyJ: "bl", KeyK: "br" };
    if (code in zones) { e.preventDefault(); snap(f, zones[code]); return; }
    if (code === "Enter") { e.preventDefault(); toggleMax(f); }
  };
  window.addEventListener("keydown", onKey, true);
  return () => window.removeEventListener("keydown", onKey, true);
}
