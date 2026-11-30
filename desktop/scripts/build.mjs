#!/usr/bin/env node
/**
 * build.mjs — builds the three parts of Aether with Vite (no dev server, ever):
 *   dist/renderer   the UI, served to the window from the private trencher:// scheme
 *   dist/main       Electron main process (ESM), with the daemon socket client bundled in
 *   dist/preload    the sandboxed preload bridge (CJS, as sandboxed preloads require)
 */
import { build } from "vite";
import { rmSync, mkdirSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { builtinModules } from "node:module";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// --dist <dir> builds elsewhere (parallel capture runs); the default is desktop/dist.
const di = process.argv.indexOf("--dist");
const dist = di > 0 ? process.argv[di + 1] : join(root, "dist");
const quiet = { logLevel: process.argv.includes("--verbose") ? "info" : "warn" };
const nodeExternal = ["electron", ...builtinModules, ...builtinModules.map((m) => "node:" + m)];

rmSync(dist, { recursive: true, force: true });

// Renderer: plain browser bundle, fonts as local files, no inline scripts (CSP: script-src 'self').
await build({
  ...quiet,
  configFile: false,
  root: join(root, "src/renderer"),
  base: "/",
  publicDir: false,
  build: {
    outDir: join(dist, "renderer"),
    emptyOutDir: true,
    target: "chrome140",
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    sourcemap: false,
    chunkSizeWarningLimit: 2000,
  },
  oxc: { jsx: { runtime: "automatic" } },
});

// Main process: Node ESM, electron + builtins external, everything else bundled.
await build({
  ...quiet,
  configFile: false,
  root,
  publicDir: false,
  build: {
    ssr: join(root, "src/main/main.ts"),
    outDir: join(dist, "main"),
    emptyOutDir: true,
    target: "node22",
    sourcemap: false,
    rollupOptions: { external: nodeExternal, output: { format: "es", entryFileNames: "main.mjs" } },
  },
  ssr: { noExternal: true, external: ["electron"], target: "node" },
});

// Preload: one CJS file; a sandboxed preload may only require("electron").
await build({
  ...quiet,
  configFile: false,
  root,
  publicDir: false,
  build: {
    ssr: join(root, "src/preload/preload.ts"),
    outDir: join(dist, "preload"),
    emptyOutDir: true,
    target: "node22",
    sourcemap: false,
    rollupOptions: { external: ["electron"], output: { format: "cjs", entryFileNames: "preload.cjs" } },
  },
  ssr: { noExternal: true, external: ["electron"], target: "node" },
});

// The icons for the main process: the app icon (window and dock) and the menu-bar template (black + alpha,
// macOS tints it); the renderer bundles its own brand images.
mkdirSync(join(dist, "assets"), { recursive: true });
copyFileSync(join(root, "assets/icon-512.png"), join(dist, "assets/icon.png"));
copyFileSync(join(root, "assets/trayTemplate.png"), join(dist, "assets/trayTemplate.png"));
copyFileSync(join(root, "assets/trayTemplate@2x.png"), join(dist, "assets/trayTemplate@2x.png"));

console.log("built", dist);
