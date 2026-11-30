// Fonts (Cinzel, Inter, JetBrains Mono, EB Garamond, UnifrakturMaguntia; all OFL) are local woff2 files in ./fonts.
import "./styles.css";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { startLive } from "./lib/live.ts";
import { startTheme } from "./lib/theme.ts";

startTheme();
startLive();
createRoot(document.getElementById("root")!).render(<App />);
