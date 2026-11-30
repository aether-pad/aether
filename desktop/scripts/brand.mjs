#!/usr/bin/env node
/**
 * brand.mjs — makes desktop/out/Aether.app, so the app is called Aether in the Dock,
 * the menu bar, Mission Control and Activity Monitor instead of "Electron".
 *
 * Electron run from node_modules is a bundle named Electron.app, and macOS takes the name
 * and icon from the bundle. This script makes a copy of that bundle (an APFS clone, so it
 * costs almost no disk), and changes only what names it:
 *   - Info.plist: name, identifier, version, icon; the microphone text says what Voice
 *     does, the unused camera and Bluetooth permission texts are removed
 *   - the executable is renamed to Aether
 *   - the icon is built from brand/icon-1024.png (the Aether tile, from the brand kit)
 *   - Electron's sample app (default_app.asar) is replaced by a small starter that opens
 *     the desktop built in this checkout (desktop/dist)
 *   - the runtime switches that let any process drive Electron as a plain Node or attach a
 *     debugger (ELECTRON_RUN_AS_NODE, NODE_OPTIONS, --inspect) are turned off in the copy
 *   - the copy gets a local ("ad-hoc") signature, which Apple-silicon Macs require
 *
 * The result can be double-clicked, kept in the Dock, or copied to /Applications. It stays
 * tied to this checkout: move the folder and you run this script again. It is not a
 * notarized download; it is your own build of the source next to it.
 *
 *   node scripts/brand.mjs            make it if missing or out of date, print the path
 *   node scripts/brand.mjs --force    make it again
 *   node scripts/brand.mjs --install  also copy it to ~/Applications
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, renameSync, openSync, readSync, writeSync, closeSync, statSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
export const NAME = "Aether";
export const BUNDLE_ID = "xyz.aether-app.agent";
const RECIPE = 7; // raise when this script changes what it makes
const OUT = join(root, "out", NAME + ".app");
const STAMP = join(OUT, "Contents", "Resources", "aether-brand.json");

export const run = (cmd, args) => execFileSync(cmd, args, { stdio: ["ignore", "pipe", "pipe"] }).toString();
const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 16);

/** The macOS app icon: brand/app-icon-1024.png (squircle already on Apple's grid, from the brand kit), else the full-bleed tile. */
export function iconSource() {
  for (const p of [join(root, "..", "brand", "app-icon-1024.png"), join(root, "assets", "app-icon-1024.png"), join(root, "..", "brand", "icon-1024.png")]) if (existsSync(p)) return p;
  return null;
}

function wanted() {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const icon = iconSource();
  return {
    recipe: RECIPE,
    electron: require("electron/package.json").version,
    version: pkg.version,
    root,
    node: process.execPath,
    icon: icon ? sha(icon) : null,
  };
}

/**
 * The .icns. The app-icon source already sits on Apple's grid (an 824 px body with its own shadow on a 1024
 * canvas), so it is used as is; a full-bleed tile is drawn at 824 of 1024 like the system's own.
 */
export function makeIcns(src, dest) {
  const work = mkdtempSync(join(tmpdir(), "aether-icon-"));
  const set = join(work, "icon.iconset");
  mkdirSync(set);
  const padded = join(work, "padded.png");
  if (/app-icon/.test(src)) run("/usr/bin/sips", ["-s", "format", "png", "-z", "1024", "1024", src, "--out", padded]);
  else { run("/usr/bin/sips", ["-s", "format", "png", "-z", "824", "824", src, "--out", padded]); run("/usr/bin/sips", ["-p", "1024", "1024", padded]); }
  for (const [size, name] of [[16, "16x16"], [32, "16x16@2x"], [32, "32x32"], [64, "32x32@2x"], [128, "128x128"], [256, "128x128@2x"], [256, "256x256"], [512, "256x256@2x"], [512, "512x512"], [1024, "512x512@2x"]]) {
    run("/usr/bin/sips", ["-z", String(size), String(size), padded, "--out", join(set, "icon_" + name + ".png")]);
  }
  run("/usr/bin/iconutil", ["-c", "icns", set, "-o", dest]);
  rmSync(work, { recursive: true, force: true });
}

/**
 * Electron fuses: one marker in the framework binary, followed by a version byte, a count
 * byte and one character per switch ("1" on, "0" off, "r" removed). Documented at
 * https://www.electronjs.org/docs/latest/tutorial/fuses. Turned off here:
 *   0 RunAsNode   2 NODE_OPTIONS / NODE_EXTRA_CA_CERTS   3 --inspect arguments
 */
export function setFuses(framework, { keepRunAsNode = false } = {}) {
  const marker = Buffer.from("dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX");
  const size = statSync(framework).size;
  const fd = openSync(framework, "r+");
  let done = 0;
  try {
    const chunk = Buffer.alloc(8 * 1024 * 1024 + marker.length + 16);
    for (let pos = 0; pos < size; pos += 8 * 1024 * 1024) {
      const n = readSync(fd, chunk, 0, chunk.length, pos);
      let at = -1;
      while ((at = chunk.subarray(0, n).indexOf(marker, at + 1)) >= 0) {
        if (at >= 8 * 1024 * 1024) break; // the next chunk starts before it and sees it whole
        const head = at + marker.length;
        if (head + 2 > n) continue;
        const version = chunk[head], count = chunk[head + 1];
        if (version !== 1 || count < 4 || head + 2 + count > n) continue;
        for (const i of keepRunAsNode ? [2, 3] : [0, 2, 3]) {
          const c = chunk[head + 2 + i];
          if (c === 0x31) writeSync(fd, Buffer.from("0"), 0, 1, pos + head + 2 + i);
          else if (c !== 0x30 && c !== 0x72) throw new Error("unknown fuse state");
        }
        done++;
      }
    }
  } finally { closeSync(fd); }
  return done;
}

/**
 * Turns a copied Electron.app into Aether: renames the executable, rewrites the Info.plist
 * (name, identifier, version, device texts), makes the icon and sets the runtime switches.
 * Shared by this script (the checkout build) and package.mjs (the download).
 * `keepRunAsNode`: the download runs its agent with its own executable as Node
 * (ELECTRON_RUN_AS_NODE), so that one switch stays on there; see package.mjs.
 */
export function nameBundle(appPath, { version, log = () => {}, keepRunAsNode = false }) {
  const contents = join(appPath, "Contents");
  const res = join(contents, "Resources");
  const exe = join(contents, "MacOS", NAME);
  renameSync(join(contents, "MacOS", "Electron"), exe);

  const plist = join(contents, "Info.plist");
  const set = (key, value) => run("/usr/bin/plutil", ["-replace", key, "-string", value, plist]);
  const drop = (key) => { try { run("/usr/bin/plutil", ["-remove", key, plist]); } catch { /* not there */ } };
  set("CFBundleName", NAME);
  set("CFBundleDisplayName", NAME);
  set("CFBundleExecutable", NAME);
  set("CFBundleIdentifier", BUNDLE_ID);
  set("CFBundleShortVersionString", version);
  set("CFBundleVersion", version);
  set("NSHumanReadableCopyright", "Aether runs on this Mac. Paper money unless you arm live trading.");
  set("LSApplicationCategoryType", "public.app-category.finance");
  // The window itself never asks for a device. The agent started by this app does: its audio helper
  // listens when Voice is on, and its Mac skills send Apple events after an approval. macOS shows these
  // texts when it asks, and refuses the request outright when the text is missing.
  set("NSMicrophoneUsageDescription", "Aether listens only while Voice is turned on. Speech is turned into text on this Mac.");
  set("NSAppleEventsUsageDescription", "The Aether agent controls another app only after you approve that request.");
  for (const k of ["NSCameraUsageDescription", "NSAudioCaptureUsageDescription", "NSBluetoothAlwaysUsageDescription", "NSBluetoothPeripheralUsageDescription", "ElectronAsarIntegrity"]) drop(k);

  const icon = iconSource();
  if (icon) {
    try {
      makeIcns(icon, join(res, "aether.icns"));
      set("CFBundleIconFile", "aether.icns");
      rmSync(join(res, "electron.icns"), { force: true });
    } catch (e) { log("icon not made (" + String(e.message || e).split("\n")[0] + "); keeping the default"); }
  }

  try {
    const n = setFuses(join(contents, "Frameworks", "Electron Framework.framework", "Versions", "A", "Electron Framework"), { keepRunAsNode });
    if (!n) log("runtime switches not found in this Electron; left as they are");
  } catch (e) { log("runtime switches left as they are (" + (e.message || e) + ")"); }
  return { contents, res, exe };
}

const STARTER = (w) => `// Written by desktop/scripts/brand.mjs. Opens the Aether desktop built in this checkout.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { app, dialog } from "electron";

const ROOT = ${JSON.stringify(w.root)};
const NODE = ${JSON.stringify(w.node)};
const main = join(ROOT, "dist", "main", "main.mjs");
app.setName("Aether");
if (!existsSync(main)) {
  app.whenReady().then(() => {
    dialog.showErrorBox("Aether is not built here", "This app starts Aether from\\n" + join(ROOT, "..") + "\\n\\nThat folder was moved, removed, or not built. Open it in Terminal and run:\\n\\n  npm install\\n  npm run app");
    app.exit(1);
  });
} else {
  // Opened from Finder there is no shell PATH, so point at the Node and the agent this app was made with.
  if (!process.env.AETHER_NODE && existsSync(NODE)) process.env.AETHER_NODE = NODE;
  if (!process.env.AETHER_DAEMON) process.env.AETHER_DAEMON = join(ROOT, "..", "core", "src", "daemon.js");
  await import(pathToFileURL(main).href);
}
`;

/** Returns the path of the Aether executable, making the bundle first when needed. */
export function ensureBrand({ force = false, log = () => {} } = {}) {
  if (process.platform !== "darwin") throw new Error("the Aether.app bundle is made on macOS only");
  const exe = join(OUT, "Contents", "MacOS", NAME);
  const want = wanted();
  if (!force && existsSync(exe) && existsSync(STAMP)) {
    try { if (JSON.stringify(JSON.parse(readFileSync(STAMP, "utf8"))) === JSON.stringify(want)) return exe; } catch { /* make it again */ }
  }
  const electronExe = require("electron"); // …/Electron.app/Contents/MacOS/Electron
  const source = join(electronExe, "..", "..", "..");
  if (!source.endsWith(".app") || !existsSync(join(source, "Contents", "Info.plist"))) throw new Error("Electron.app not found at " + source);

  log("Making " + OUT);
  mkdirSync(dirname(OUT), { recursive: true });
  rmSync(OUT, { recursive: true, force: true });
  try { run("/bin/cp", ["-c", "-R", source, OUT]); }           // APFS clone: instant, shares disk blocks
  catch { rmSync(OUT, { recursive: true, force: true }); run("/bin/cp", ["-R", source, OUT]); }

  const { res } = nameBundle(OUT, { version: want.version, log });
  rmSync(join(res, "default_app.asar"), { force: true });
  const appDir = join(res, "app");
  mkdirSync(appDir, { recursive: true });
  writeFileSync(join(appDir, "package.json"), JSON.stringify({ name: "aether", productName: NAME, version: want.version, private: true, type: "module", main: "main.mjs" }, null, 2) + "\n");
  writeFileSync(join(appDir, "main.mjs"), STARTER(want));

  writeFileSync(STAMP, JSON.stringify(want, null, 2) + "\n"); // before signing: the signature seals every file

  // Apple-silicon Macs refuse to start changed code without a signature; a local one is enough.
  try { run("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", OUT]); }
  catch (e) { log("could not sign the copy: " + String(e.stderr || e.message || e).trim().split("\n").pop()); }

  return exe;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    ensureBrand({ force: process.argv.includes("--force"), log: (m) => console.log(m) });
    console.log(OUT);
    if (process.argv.includes("--install")) {
      const dir = join(homedir(), "Applications");
      const dest = join(dir, NAME + ".app");
      mkdirSync(dir, { recursive: true });
      rmSync(dest, { recursive: true, force: true });
      try { run("/bin/cp", ["-c", "-R", OUT, dest]); } catch { rmSync(dest, { recursive: true, force: true }); run("/bin/cp", ["-R", OUT, dest]); }
      console.log("Copied to " + dest);
    }
  } catch (e) {
    console.error("brand: " + (e.message || e));
    process.exit(1);
  }
}
