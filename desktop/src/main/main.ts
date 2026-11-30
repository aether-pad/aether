/**
 * main.ts — Aether main process.
 *
 * Security posture (this window holds trading controls):
 *  - UI only from the private trencher:// scheme (standard + secure), built files on disk.
 *  - No listening port: no dev server, no remote debugging, no inspector. Debug
 *    flags make the app refuse to start.
 *  - contextIsolation + sandbox, no nodeIntegration, strict CSP, a webRequest
 *    filter that cancels every request that is not trencher://, navigation /
 *    window.open / webviews / permissions denied, single-instance lock.
 *  - The renderer gets exactly window.aether.{call,on,status}; every IPC message
 *    is checked to come from our window's top frame on trencher://app/.
 */
import { app, BrowserWindow, ipcMain, protocol, session, shell, Menu, Tray, nativeImage, type IpcMainInvokeEvent, type WebContents } from "electron";
import { join, dirname, basename } from "node:path";
import { mkdirSync, writeFileSync, chmodSync, existsSync, cpSync, constants } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { makeHandler, CSP } from "./protocol.ts";
import { createLink, type Transport } from "./link.ts";
import { createDemo } from "./demo/index.ts";
import { LINK_EVENT, DESKTOP_NS, DESKTOP_PREFS, type BridgeEvent } from "../types/desktop.ts";

const here = dirname(fileURLToPath(import.meta.url));
const DIST = join(here, "..");
const ORIGIN = "trencher://app";

/* ── refuse anything that would open a debug port ───────────────────────── */
const DEBUG_FLAGS = /^--(inspect|inspect-brk|inspect-port|debug|debug-brk|remote-debugging-port|remote-debugging-pipe|remote-allow-origins|remote-debugging-address)\b/;
const badArg = [...process.argv, ...process.execArgv].find((a) => DEBUG_FLAGS.test(a));
if (badArg || app.commandLine.hasSwitch("remote-debugging-port") || app.commandLine.hasSwitch("inspect")) {
  console.error("Aether refuses to start with a debugging port (" + (badArg || "remote-debugging-port") + ").");
  app.exit(1);
}

const DEMO = process.env.AETHER_DEMO === "1";
const SHOT = process.env.AETHER_SHOT ? (JSON.parse(process.env.AETHER_SHOT) as ShotSpec) : null;
const DEVTOOLS = process.env.AETHER_DEVTOOLS === "1" && !SHOT;
// Same rule as core/src/paths.js: AETHER_HOME, then the variable names of earlier versions, then the default folder.
const HOME_OVERRIDE = process.env.AETHER_HOME || process.env.ATTENTION_HOME || process.env.TRENCHER_HOME;
const HOME = HOME_OVERRIDE || join(homedir(), "Library", "Application Support", "Aether");

interface ShotSpec {
  w: number; h: number; ui: string; scale: number; show?: boolean; noAgent?: boolean;
  /** A capture without `out` is a step: its scene or js runs at `at`, nothing is captured. */
  captures: { at: number; out?: string; crop?: [number, number, number, number]; scene?: string; js?: string; type?: string }[];
}

app.setName("Aether");
const ICON = join(DIST, "assets", "icon.png"); // copied from desktop/assets by scripts/build.mjs
const TRAY_ICON = join(DIST, "assets", "trayTemplate.png"); // the mark as a menu-bar template (with an @2x beside it)
// Chromium profile lives inside the Aether home (owner-only), separate per AETHER_HOME so tests stay scratch.
const userData = join(HOME, SHOT ? "desktop-shot" : "desktop");
// Carry window layouts and the Chromium profile over from an earlier version (default home only). The old
// folder is copied, never moved or changed; the core daemon copies the rest of it on its own start.
if (!HOME_OVERRIDE && !SHOT && !existsSync(userData)) {
  for (const name of ["Attention", "Trencher"]) {
    const oldDesktop = join(homedir(), "Library", "Application Support", name, "desktop");
    if (!existsSync(oldDesktop)) continue;
    try {
      mkdirSync(HOME, { recursive: true, mode: 0o700 });
      cpSync(oldDesktop, userData, { recursive: true, mode: constants.COPYFILE_FICLONE, verbatimSymlinks: true, filter: (src) => !/^Singleton(Lock|Socket|Cookie)$/.test(basename(src)) });
      console.log("copied the desktop profile into " + HOME);
    } catch (e) { console.error("could not copy the old desktop profile: " + (e as Error).message); }
    break;
  }
}
mkdirSync(userData, { recursive: true, mode: 0o700 });
try { chmodSync(userData, 0o700); } catch { /* */ }
app.setPath("userData", userData);
app.setPath("sessionData", userData);
app.commandLine.appendSwitch("disable-features", "HardwareMediaKeyHandling,MediaSessionService");

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

protocol.registerSchemesAsPrivileged([
  { scheme: "trencher", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, codeCache: true } },
]);

let win: BrowserWindow | null = null;
let transport: Transport;

/* ── events: batch to the renderer every 40 ms ──────────────────────────── */
let queue: BridgeEvent[] = [];
let flushTimer: NodeJS.Timeout | null = null;
function push(evt: BridgeEvent) {
  queue.push(evt);
  if (queue.length > 4000) queue.splice(0, queue.length - 4000);
  if (!flushTimer) flushTimer = setTimeout(flush, 40);
}
function flush() {
  flushTimer = null;
  if (!queue.length || !win || win.isDestroyed()) { queue = []; return; }
  const batch = queue; queue = [];
  win.webContents.send("aether:evts", batch);
}
let linkSeq = 0;
const pushStatus = () => push({ event: LINK_EVENT, data: transport.status(), ts: Date.now(), seq: --linkSeq });

/* ── sender validation ──────────────────────────────────────────────────── */
function trusted(e: IpcMainInvokeEvent): boolean {
  if (!win || win.isDestroyed() || e.sender !== win.webContents) return false;
  const f = e.senderFrame;
  if (!f || f !== win.webContents.mainFrame || f.parent) return false;
  return f.url.startsWith(ORIGIN + "/");
}

const METHOD = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9_]*){1,3}$/;
const PRIVATE = new Set(["hello", "sub", "unsub"]);

function hardenContents(wc: WebContents) {
  wc.on("will-navigate", (e) => e.preventDefault());
  wc.on("will-redirect", (e) => e.preventDefault());
  wc.on("will-attach-webview", (e) => e.preventDefault());
  wc.on("will-frame-navigate", (e) => { if (!e.isMainFrame || !e.url.startsWith(ORIGIN + "/")) e.preventDefault(); });
  wc.setWindowOpenHandler(() => ({ action: "deny" }));
  wc.on("devtools-opened", () => { if (!DEVTOOLS) wc.closeDevTools(); });
}

function setupSession() {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  ses.setPermissionCheckHandler(() => false);
  ses.setDevicePermissionHandler(() => false);
  ses.setDisplayMediaRequestHandler((_req, cb) => cb({}));
  ses.on("will-download", (e) => e.preventDefault());
  const allowed = (url: string) =>
    url.startsWith(ORIGIN + "/") || url.startsWith("data:") || url.startsWith("blob:" + ORIGIN) || (DEVTOOLS && url.startsWith("devtools://"));
  ses.webRequest.onBeforeRequest((d, cb) => cb({ cancel: !allowed(d.url) }));
  ses.webRequest.onHeadersReceived((d, cb) => cb({ responseHeaders: { ...d.responseHeaders, "Content-Security-Policy": [CSP] } }));
  protocol.handle("trencher", makeHandler(join(DIST, "renderer")));
}

function setupMenu() {
  const isMac = process.platform === "darwin";
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(isMac ? [{ role: "appMenu" as const }] : []),
    { role: "editMenu" },
    { label: "Window", submenu: [{ role: "minimize" }, { role: "togglefullscreen" }, ...(DEVTOOLS ? [{ role: "toggleDevTools" as const }] : []), { type: "separator" }, { role: "close" }] },
  ]));
}

function setupIpc() {
  ipcMain.handle("aether:call", async (e, method: unknown, params: unknown) => {
    if (!trusted(e)) return { ok: false, error: { code: "E_FORBIDDEN", message: "untrusted sender" } };
    if (typeof method !== "string" || !METHOD.test(method) || PRIVATE.has(method)) return { ok: false, error: { code: "E_BAD_REQUEST", message: "bad method" } };
    if (params !== undefined && (params === null || typeof params !== "object" || Array.isArray(params))) return { ok: false, error: { code: "E_BAD_REQUEST", message: "params must be an object" } };
    try {
      return { ok: true, result: await transport.call(method, params ?? {}) };
    } catch (err: any) {
      return { ok: false, error: { code: String(err?.code || "E_INTERNAL"), message: String(err?.message || err).slice(0, 500) } };
    }
  });
  ipcMain.handle("aether:status", (e) => (trusted(e) ? transport.status() : null));
  // The one way out to the browser: https links only, from our own window, nothing else reaches shell.openExternal.
  ipcMain.handle("aether:open-url", async (e, raw: unknown) => {
    if (!trusted(e) || typeof raw !== "string" || raw.length > 2000) return false;
    let u: URL;
    try { u = new URL(raw); } catch { return false; }
    if (u.protocol !== "https:" || u.username || u.password || !u.hostname) return false;
    try { await shell.openExternal(u.toString()); return true; } catch { return false; }
  });
}

function createWindow() {
  const w = SHOT?.w || 1600, h = SHOT?.h || 1000;
  win = new BrowserWindow({
    width: w, height: h, minWidth: 1100, minHeight: 680,
    useContentSize: true,
    show: false,
    backgroundColor: "#0F1115",
    title: "Aether",
    ...(existsSync(ICON) ? { icon: ICON } : {}),
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 12, y: 12 },
    webPreferences: {
      preload: join(DIST, "preload", "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      spellcheck: false,
      navigateOnDragDrop: false,
      devTools: DEVTOOLS,
      backgroundThrottling: !SHOT,
      enableWebSQL: false,
      safeDialogs: true,
    },
  });
  const hash = SHOT?.ui ? "#" + SHOT.ui : "";
  win.loadURL(ORIGIN + "/index.html" + hash);
  if (!SHOT) win.once("ready-to-show", () => win?.show());
  else if (SHOT.show) win.once("ready-to-show", () => win?.showInactive()); // real frame timing needs a visible window
  win.on("closed", () => { win = null; });
  if (SHOT) runShots(win, SHOT);
}

async function runShots(w: BrowserWindow, spec: ShotSpec) {
  // Surface renderer errors (exceptions, CSP violations) in the capture log.
  w.webContents.on("console-message", (e) => { if (e.level === "error" || e.level === "warning") console.log(`renderer ${e.level}: ${e.message}`.slice(0, 400)); });
  await new Promise<void>((r) => w.webContents.once("did-finish-load", () => r()));
  const t0 = Date.now();
  // One timeline: a capture's scene runs 1.5 s and its js 0.9 s before it; a step (no `out`) runs at its own time.
  type Ev = { at: number; kind: "scene" | "js" | "type" | "cap"; c: ShotSpec["captures"][number] };
  const evs: Ev[] = [];
  for (const c of spec.captures) {
    const step = !c.out;
    if (c.scene) evs.push({ at: step ? c.at : c.at - 1500, kind: "scene", c });
    if (c.js) evs.push({ at: step ? c.at : c.at - 900, kind: "js", c });
    if (c.type) evs.push({ at: c.at, kind: "type", c });
    if (!step) evs.push({ at: c.at, kind: "cap", c });
  }
  evs.sort((a, b) => a.at - b.at);
  for (const ev of evs) {
    await new Promise((r) => setTimeout(r, Math.max(0, ev.at - (Date.now() - t0))));
    const c = ev.c;
    if (ev.kind === "scene") { (transport as any).scene?.(c.scene); continue; }
    // Real typing into the focused field (trusted input events), for the workspace tests.
    if (ev.kind === "type") { w.webContents.insertText(c.type!); continue; }
    if (ev.kind === "js") {
      // Shot-only UI steering (hover the orb, type in a field, click). Never available outside AETHER_SHOT.
      const r = await w.webContents.executeJavaScript(c.js!).catch((e) => "error: " + String(e?.message || e));
      if (r !== undefined) console.log(`shot js @${Date.now() - t0}ms →`, typeof r === "string" ? r : JSON.stringify(r));
      continue;
    }
    let img = await w.webContents.capturePage(c.crop ? { x: c.crop[0], y: c.crop[1], width: c.crop[2], height: c.crop[3] } : undefined);
    const size = img.getSize();
    const targetW = Math.round((c.crop ? c.crop[2] : spec.w) * (spec.scale || 1));
    if (size.width !== targetW) img = img.resize({ width: targetW, quality: "best" });
    mkdirSync(dirname(c.out!), { recursive: true });
    writeFileSync(c.out!, img.toPNG());
    console.log("shot", c.out, img.getSize().width + "x" + img.getSize().height, `@${Date.now() - t0}ms`);
  }
  transport.stop();
  app.quit();
}

app.on("web-contents-created", (_e, wc) => hardenContents(wc));
app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.on("window-all-closed", () => { if (process.platform !== "darwin" || SHOT) app.quit(); });
app.on("activate", () => { if (!win && app.isReady()) createWindow(); });
/*
 * Quit. Closing the window (red button) keeps the app and the agent running, as on any Mac. A full
 * Quit (⌘Q, Dock → Quit, the app menu, logout) also stops the agent, unless Settings → Desktop →
 * "Keep the agent running after Quit" is on. The stop is graceful (sys.shutdown: the daemon closes
 * its modules and exits) and the quit never waits more than QUIT_WAIT_MS for it.
 */
const QUIT_WAIT_MS = 3000;
let keepAgentOnQuit = DESKTOP_PREFS.keepAgentOnQuit;
let quitPhase: "running" | "stopping" | "done" = "running";
function readPrefs(v: unknown) {
  if (v && typeof v === "object" && "keepAgentOnQuit" in v) keepAgentOnQuit = (v as { keepAgentOnQuit: unknown }).keepAgentOnQuit === true;
  else if (v && typeof v === "object") keepAgentOnQuit = DESKTOP_PREFS.keepAgentOnQuit;
}
/** The setting is read once per connection and then followed through config.changed. */
let prefsFor = false;
function followPrefs(evt?: BridgeEvent) {
  if (evt) { if (evt.event === "config.changed" && (evt.data as { ns?: string })?.ns === DESKTOP_NS) readPrefs((evt.data as { value?: unknown }).value); return; }
  const up = transport?.status().connected === true;
  if (up && !prefsFor) transport.call("sys.config.get", { ns: DESKTOP_NS }).then(readPrefs, () => { prefsFor = false; });
  prefsFor = up;
}

app.on("before-quit", (e) => {
  if (quitPhase === "done" || SHOT || DEMO || !transport?.shutdown) { transport?.stop(); return; }
  e.preventDefault();
  if (quitPhase === "stopping") return;
  quitPhase = "stopping";
  const finish = () => { if (quitPhase === "done") return; quitPhase = "done"; transport?.stop(); app.quit(); };
  if (keepAgentOnQuit) return finish();
  const guard = setTimeout(finish, QUIT_WAIT_MS + 500); // belt and braces: the quit never hangs
  transport.shutdown(QUIT_WAIT_MS).catch(() => "failed").then((how) => { clearTimeout(guard); console.log("quit: agent " + how); finish(); });
});

function setupBrand() {
  app.setAboutPanelOptions({
    applicationName: "Aether",
    applicationVersion: app.getVersion(),
    copyright: "Aether runs on this Mac. Paper money unless you arm live trading.",
    credits: "Trade above the clouds.\nAn agent on your Mac that watches new coins on Elysium and 14 more chains and trades them on paper money until you arm it.\naether-app.xyz",
    ...(existsSync(ICON) ? { iconPath: ICON } : {}),
  });
  // A packaged app takes its icon from the bundle; in development the dock shows Electron's unless we set it.
  if (process.platform === "darwin" && !app.isPackaged && existsSync(ICON)) {
    try { app.dock?.setIcon(ICON); } catch { /* keep the default icon */ }
  }
}

/** The mark in the menu bar: click to bring Aether forward; a short menu to open or quit. Not in capture runs. */
let tray: Tray | null = null;
function setupTray() {
  if (tray || SHOT || process.platform !== "darwin" || !existsSync(TRAY_ICON)) return;
  try {
    const img = nativeImage.createFromPath(TRAY_ICON);
    img.setTemplateImage(true);
    tray = new Tray(img);
    tray.setToolTip("Aether");
    const show = () => { if (!win) createWindow(); else { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } };
    tray.on("click", show);
    tray.setContextMenu(Menu.buildFromTemplate([{ label: "Open Aether", click: show }, { type: "separator" }, { label: "Quit Aether", role: "quit" }]));
  } catch { tray = null; /* the menu-bar icon is optional */ }
}

app.whenReady().then(() => {
  setupBrand();
  setupTray();
  setupSession();
  setupMenu();
  setupIpc();
  transport = DEMO
    ? createDemo({ onEvent: SHOT?.noAgent ? (e) => { if (e.event !== "agent.action") push(e); } : push })
    : createLink({ appPath: app.getAppPath(), onEvent: (e) => { followPrefs(e); push(e); }, onStatus: () => { pushStatus(); followPrefs(); }, ownDaemon: !!SHOT || process.env.AETHER_OWN_DAEMON === "1" });
  createWindow();
});
