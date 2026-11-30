#!/usr/bin/env node
/**
 * shot.mjs — launch Aether, arrange it, capture PNGs with webContents.capturePage.
 *
 *   npm run shot -w desktop -- --demo --layout deck --out shots/deck.png
 *   npm run shot -w desktop -- --demo --apps brain,memory --focus brain --at 6000 --out shots/brain.png
 *   npm run shot -w desktop -- --demo --layout deck --scene trade --out shots/trade.png
 *   npm run shot -w desktop -- --demo --layout deck --orb open --out shots/orb.png
 *   npm run shot -w desktop -- --home /tmp/x --apps keys,security --out shots/real.png    (real daemon, scratch home)
 *
 * Options: --demo  --layout <deck|brain|research|lab|none>  --apps a,b  --zones left,right  --focus app
 *          --params app:key=value (repeatable)  --orb open  --welcome 1 (first-run screen)  --scene trade|think|approval  --js "<code>"
 *          --idle <s> --countdown <s> --merge <s> (shorter workspace timers, see src/renderer/os/spaces.ts)
 *          --at <ms> (capture time, default 5000)  --size 1600x1000  --scale 1  --crop x,y,w,h
 *          --home <dir> (AETHER_HOME; default: a fresh scratch dir)  --no-build
 *          --no-agent (demo: drop agent.action so the pointer never opens windows)
 *          --show (visible window: needed for true frame timing)  --also <ms>:<file> (extra capture, repeatable)  --dist <dir> (build + run from another dist dir)
 *          --step <ms>=<js code> (run code in the page at that time, repeatable)  --step-scene <ms>=<scene> (demo scene at that time, repeatable)
 *          --step-type <ms>=<text> (type text into the focused field at that time, repeatable)
 *
 * On a Mac the capture runs in a copy of Electron marked as a background app, so nothing appears in
 * the Dock or the app switcher while it works. --show uses the normal Electron with a visible window.
 */
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf("--" + k); return i >= 0 ? args[i + 1] : d; };
const all = (k) => args.flatMap((a, i) => (a === "--" + k ? [args[i + 1]] : []));
const flag = (k) => args.includes("--" + k);

const dist = opt("dist") ? resolve(opt("dist")) : null;
if (!flag("no-build")) execFileSync(process.execPath, [join(root, "scripts/build.mjs"), ...(dist ? ["--dist", dist] : [])], { stdio: "inherit" });

const [w, h] = (opt("size", "1600x1000")).split("x").map(Number);
const out = resolve(opt("out", join(root, "shots", "shot.png")));
const at = Number(opt("at", "5000"));
const ui = new URLSearchParams();
for (const k of ["layout", "apps", "zones", "focus", "orb", "idle", "countdown", "merge", "welcome"]) if (opt(k)) ui.set(k, opt(k));
for (const p of all("params")) ui.append("params", p);
const crop = opt("crop") ? opt("crop").split(",").map(Number) : undefined;
const captures = [{ at, out, crop, scene: opt("scene"), js: opt("js") }];
for (const a of all("also")) { const [ms, file] = a.split(":"); captures.push({ at: Number(ms), out: resolve(file) }); }
const split = (a) => { const i = a.indexOf("="); return [Number(a.slice(0, i)), a.slice(i + 1)]; };
for (const a of all("step")) { const [ms, js] = split(a); captures.push({ at: ms, js }); }
for (const a of all("step-scene")) { const [ms, scene] = split(a); captures.push({ at: ms, scene }); }
for (const a of all("step-type")) { const [ms, type] = split(a); captures.push({ at: ms, type }); }
mkdirSync(dirname(out), { recursive: true });

const home = opt("home") || mkdtempSync(join(tmpdir(), "aether-shot-"));
const env = { ...process.env, AETHER_HOME: home, AETHER_KEYCHAIN: process.env.AETHER_KEYCHAIN || "memory", AETHER_SHOT: JSON.stringify({ w, h, ui: ui.toString(), scale: Number(opt("scale", "1")), show: flag("show"), noAgent: flag("no-agent"), captures }) };
if (flag("demo")) env.AETHER_DEMO = "1"; else delete env.AETHER_DEMO;
const require = createRequire(import.meta.url);

/**
 * A capture starts and quits Electron once per run. With the stock bundle every run puts an icon
 * in the Dock for a few seconds. This makes out/capture/Electron.app once: the same bundle (an APFS
 * clone) with LSUIElement set, which macOS never shows in the Dock.
 */
function backgroundElectron(stock) {
  const source = join(stock, "..", "..", "..");
  const dir = join(root, "out", "capture");
  const copy = join(dir, "Electron.app");
  const exe = join(copy, "Contents", "MacOS", "Electron");
  const stamp = join(dir, "stamp.json");
  const want = JSON.stringify({ recipe: 1, electron: require("electron/package.json").version });
  if (existsSync(exe) && existsSync(stamp) && readFileSync(stamp, "utf8") === want) return exe;
  const run = (cmd, a) => execFileSync(cmd, a, { stdio: ["ignore", "pipe", "pipe"] });
  mkdirSync(dir, { recursive: true });
  rmSync(copy, { recursive: true, force: true });
  try { run("/bin/cp", ["-c", "-R", source, copy]); } catch { rmSync(copy, { recursive: true, force: true }); run("/bin/cp", ["-R", source, copy]); }
  run("/usr/bin/plutil", ["-replace", "LSUIElement", "-bool", "YES", join(copy, "Contents", "Info.plist")]);
  run("/usr/bin/plutil", ["-replace", "CFBundleIdentifier", "-string", "xyz.aether-app.agent.capture", join(copy, "Contents", "Info.plist")]);
  run("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", copy]);
  writeFileSync(stamp, want);
  return exe;
}

let electron = require("electron");
if (process.platform === "darwin" && !flag("show")) {
  try { electron = backgroundElectron(electron); } catch (e) { console.error("shot: background copy not made (" + String(e.message || e).split("\n")[0] + "); the Dock will show Electron while this runs"); }
}
if (dist) env.AETHER_DAEMON = env.AETHER_DAEMON || join(root, "..", "core", "src", "daemon.js");
const child = spawn(electron, [dist ? join(dist, "main", "main.mjs") : root], { env, stdio: "inherit" });
const kill = setTimeout(() => { console.error("shot: timed out"); child.kill("SIGKILL"); process.exit(1); }, Math.max(...captures.map((c) => c.at)) + 40_000);
child.on("exit", (code) => { clearTimeout(kill); process.exit(code ?? 0); });
