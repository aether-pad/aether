#!/usr/bin/env node
/**
 * package.mjs — makes the downloadable Aether.app: one self-contained bundle per Mac
 * architecture, zipped for the docs page.
 *
 *   node scripts/package.mjs                 both arm64 (Apple silicon) and x64 (Intel)
 *   node scripts/package.mjs --arch x64      one of them
 *   node scripts/package.mjs --out <dir>     zips somewhere else (default desktop/release)
 *   node scripts/package.mjs --keep          keep the unzipped .app next to each zip
 *
 * Unlike brand.mjs (which points a bundle at this checkout), everything the app needs is
 * inside it, in Contents/Resources/app:
 *   main.mjs          a small starter (below)
 *   desktop/dist      the built desktop (built into a scratch folder, never desktop/dist)
 *   core/src, skills  the agent
 *   node_modules      the agent's production packages only (plain JavaScript, no native code)
 *
 * No system Node is needed. The agent wants Node 24 with node:sqlite; Electron 45 ships
 * Node 24, so the starter tells the desktop to run the agent with the app's own executable
 * in Node mode (ELECTRON_RUN_AS_NODE=1). That means the RunAsNode switch stays ON in this
 * build. Trade-off: any local process can start this executable as a plain Node. It cannot
 * do more than a Node the user installs could, and the switches that matter more stay off
 * (NODE_OPTIONS / NODE_EXTRA_CA_CERTS, --inspect). The checkout build (brand.mjs) keeps all
 * three off.
 *
 * Electron for the other architecture is downloaded with @electron/get (checksum-verified,
 * cached in the usual Electron cache). The bundle gets an ad-hoc signature, not a Developer
 * ID one, and it is not notarized: the first open needs right-click → Open (see README).
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { NAME, nameBundle } from "./brand.mjs";

const desktop = join(dirname(fileURLToPath(import.meta.url)), "..");
const repo = join(desktop, "..");
const requireHere = createRequire(import.meta.url);
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: ["ignore", "pipe", "pipe"], ...opts }).toString();
const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };

const ARCHES = arg("--arch") ? [arg("--arch")] : ["arm64", "x64"];
for (const a of ARCHES) if (!["arm64", "x64"].includes(a)) throw new Error("--arch is arm64 or x64");
const OUT_DIR = arg("--out") || join(desktop, "release");
const KEEP = process.argv.includes("--keep");
const VERSION = JSON.parse(readFileSync(join(desktop, "package.json"), "utf8")).version;
const ELECTRON = requireHere("electron/package.json").version;

const STARTER = `// Written by desktop/scripts/package.mjs. Starts the Aether desktop shipped inside this app.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { app } from "electron";

const here = app.getAppPath();
app.setName(${JSON.stringify(NAME)});
// The agent runs on this app's own Node (see package.mjs); AETHER_NODE/AETHER_DAEMON set by hand still win.
if (!process.env.AETHER_NODE) process.env.AETHER_NODE = process.execPath;
if (!process.env.AETHER_DAEMON) process.env.AETHER_DAEMON = join(here, "core", "src", "daemon.js");
await import(pathToFileURL(join(here, "desktop", "dist", "main", "main.mjs")).href);
`;

/** The agent's production packages, as installed in this checkout (exact lockfile versions). */
function coreProdPackages() {
  const out = run("npm", ["ls", "-w", "core", "--omit=dev", "--all", "--parseable"], { cwd: repo }).split("\n").map((s) => s.trim()).filter(Boolean);
  const dirs = out.map((p) => relative(repo, p)).filter((p) => p.startsWith("node_modules/") && !p.startsWith("node_modules/@aether/"));
  return [...new Set(dirs)];
}

function walk(dir, fn) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, fn); else fn(p);
  }
}

async function electronZip(arch) {
  const { downloadArtifact } = await import("@electron/get");
  const checksums = requireHere("electron/checksums.json");
  return downloadArtifact({ version: ELECTRON, artifactName: "electron", platform: "darwin", arch, checksums });
}

function stageApp(appDir, dist) {
  mkdirSync(appDir, { recursive: true });
  writeFileSync(join(appDir, "package.json"), JSON.stringify({ name: "aether", productName: NAME, version: VERSION, private: true, type: "module", main: "main.mjs" }, null, 2) + "\n");
  writeFileSync(join(appDir, "main.mjs"), STARTER);
  cpSync(dist, join(appDir, "desktop", "dist"), { recursive: true });
  const core = join(appDir, "core");
  mkdirSync(core, { recursive: true });
  cpSync(join(repo, "core", "src"), join(core, "src"), { recursive: true, filter: (p) => !p.startsWith(join(repo, "core", "src", "local")) }); // local/: this checkout's own hooks
  cpSync(join(repo, "core", "skills"), join(core, "skills"), { recursive: true });
  const pkg = JSON.parse(readFileSync(join(repo, "core", "package.json"), "utf8"));
  delete pkg.devDependencies; delete pkg.scripts;
  writeFileSync(join(core, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  for (const d of coreProdPackages()) cpSync(join(repo, d), join(appDir, d), { recursive: true, dereference: true });
  // Nothing native may come along: the agent's packages must work on both architectures as they are.
  const native = [];
  walk(appDir, (p) => {
    if (/\.(map|tsbuildinfo)$/.test(p) || /\/(test|tests|__tests__)\/.*\.test\.[cm]?js$/.test(p)) rmSync(p, { force: true });
    else if (/\.node$/.test(p)) native.push(relative(appDir, p));
  });
  if (native.length) throw new Error("native modules in the agent's packages, not portable across architectures: " + native.join(", "));
}

const dirSize = (p) => Number(run("/usr/bin/du", ["-sk", p]).split(/\s/)[0]) * 1024;

async function main() {
  if (process.platform !== "darwin") throw new Error("the Mac app is packaged on macOS only");
  mkdirSync(OUT_DIR, { recursive: true });
  const work = mkdtempSync(join(tmpdir(), "aether-release-"));
  try {
    const dist = join(work, "dist");
    console.log("Building the desktop into " + dist);
    execFileSync(process.execPath, [join(desktop, "scripts", "build.mjs"), "--dist", dist], { cwd: desktop, stdio: ["ignore", "inherit", "inherit"] });

    for (const arch of ARCHES) {
      console.log(`\n${arch}: Electron ${ELECTRON}`);
      const zip = await electronZip(arch);
      const unpack = join(work, "electron-" + arch);
      mkdirSync(unpack, { recursive: true });
      run("/usr/bin/ditto", ["-x", "-k", zip, unpack]);
      const app = join(work, arch, NAME + ".app");
      mkdirSync(dirname(app), { recursive: true });
      run("/bin/mv", [join(unpack, "Electron.app"), app]);

      const { res, exe } = nameBundle(app, { version: VERSION, log: (m) => console.log("  " + m), keepRunAsNode: true });
      rmSync(join(res, "default_app.asar"), { force: true });
      stageApp(join(res, "app"), dist);
      const archs = run("/usr/bin/lipo", ["-archs", exe]).trim();
      if (archs !== (arch === "x64" ? "x86_64" : arch)) throw new Error(`${exe} is ${archs}, wanted ${arch}`);

      // Electron's release zip stores every file dated 1 Jan 1980, so Finder showed the app as "modified 1980".
      // Date the whole bundle to this build before signing (dates are not part of the signature).
      run("/usr/bin/find", [app, "-exec", "/usr/bin/touch", "-h", "{}", "+"]);
      // Remove quarantine/Finder attributes before sealing, then an ad-hoc signature (Apple silicon needs one).
      try { run("/usr/bin/xattr", ["-cr", app]); } catch { /* none */ }
      run("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", app]);
      run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);

      const zipOut = join(OUT_DIR, `${NAME}-mac-${arch}.zip`);
      rmSync(zipOut, { force: true });
      run("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", app, zipOut]);
      console.log(`  app ${(dirSize(app) / 2 ** 20).toFixed(0)} MB → ${zipOut} (${(statSync(zipOut).size / 2 ** 20).toFixed(1)} MB)`);
      if (KEEP) {
        const kept = join(OUT_DIR, arch, NAME + ".app");
        rmSync(kept, { recursive: true, force: true });
        mkdirSync(dirname(kept), { recursive: true });
        run("/usr/bin/ditto", [app, kept]);
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error("package: " + (e.stderr ? String(e.stderr).trim() : e.message || e)); process.exit(1); });
