/**
 * theme.ts — day (the default) or night. The choice is a desktop setting (Settings → Desktop →
 * Theme, kept in the agent's config like the others); a copy in localStorage lets the window
 * paint in the right theme before the agent answers. The brand tokens switch on
 * <html data-theme="dark"> (tokens.css).
 */
import { prefs } from "./live.ts";

const KEY = "aether.theme";
export type Theme = "day" | "night";
const apply = (t: Theme) => { document.documentElement.dataset.theme = t === "night" ? "dark" : "light"; };

export function startTheme() {
  let t: Theme = "day";
  try { if (localStorage.getItem(KEY) === "night") t = "night"; } catch { /* storage unavailable */ }
  const asked = new URLSearchParams(location.hash.slice(1)).get("theme"); // capture runs: #theme=night
  if (asked === "night" || asked === "day") { apply(asked); return; }
  apply(t);
  let known = false;
  prefs.subscribe(() => {
    const next: Theme = prefs.get().theme === "night" ? "night" : "day";
    // the first value is the built-in default until the agent answers: do not let it undo a saved night
    if (!known && next === "day" && t === "night") { known = true; return; }
    known = true;
    apply(next);
    try { localStorage.setItem(KEY, next); } catch { /* */ }
  });
}
