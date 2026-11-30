#!/usr/bin/env node
/**
 * run.mjs — start Aether. `--demo` sets AETHER_DEMO=1 (scripted data, no agent needed).
 *
 * On a Mac it starts desktop/out/Aether.app, a copy of the local Electron under Aether's
 * own name and icon (scripts/brand.mjs makes it on first run). `--plain`, or any other
 * system, starts the Electron from node_modules as it is.
 */
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const env = { ...process.env };
if (process.argv.includes("--demo")) env.AETHER_DEMO = "1";
delete env.ELECTRON_RUN_AS_NODE;

let exe = null;
if (process.platform === "darwin" && !process.argv.includes("--plain")) {
  try { exe = (await import("./brand.mjs")).ensureBrand({ log: (m) => console.log(m) }); }
  catch (e) { console.error("Could not make Aether.app (" + (e.message || e) + "); starting plain Electron."); }
}
const child = exe
  ? spawn(exe, [], { env, stdio: "inherit" })
  : spawn(createRequire(import.meta.url)("electron"), [root], { env, stdio: "inherit" });
child.on("exit", (code) => process.exit(code ?? 0));
