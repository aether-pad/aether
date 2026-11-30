/**
 * paths.js — where Aether keeps its state. Everything lives in one owner-only
 * directory; the daemon is reached through a Unix socket inside it. There is
 * no TCP listener anywhere in Aether.
 */
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync, chmodSync } from "node:fs";
import { createHash } from "node:crypto";

// AETHER_HOME, or the variable names the app read under its earlier names (a shell profile may still set one).
const OVERRIDE = process.env.AETHER_HOME || process.env.ATTENTION_HOME || process.env.TRENCHER_HOME;
export const HOME = OVERRIDE || join(homedir(), "Library", "Application Support", "Aether");
/**
 * Where the app kept its data under its earlier names, newest first. Only the default home is ever
 * filled from one of them (home-migrate.js); a scratch home has none unless AETHER_LEGACY_HOME names
 * one (tests). Each entry: the folder, and the database and socket file names used at the time.
 */
const support = (name) => join(homedir(), "Library", "Application Support", name);
const LEGACY_FILES = [{ db: "attention.db", sock: "attention.sock" }, { db: "trencher.db", sock: "trencher.sock" }];
export const LEGACY_HOMES = process.env.AETHER_LEGACY_HOME
  ? LEGACY_FILES.map((f) => ({ home: process.env.AETHER_LEGACY_HOME, ...f }))
  : OVERRIDE ? [] : [{ home: support("Attention"), ...LEGACY_FILES[0] }, { home: support("Trencher"), ...LEGACY_FILES[1] }];

// sun_path is 104 bytes on macOS. A long AETHER_HOME (tests in deep temp dirs)
// gets its socket in a short, hashed, owner-only temp directory instead.
function socketPath() {
  const direct = join(HOME, "aether.sock");
  if (Buffer.byteLength(direct) <= 100) return direct;
  const dir = join(tmpdir().length < 40 ? tmpdir() : "/tmp", "aether-" + createHash("sha256").update(HOME).digest("hex").slice(0, 12));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return join(dir, "s");
}

export const PATHS = {
  home: HOME,
  sock: socketPath(),
  token: join(HOME, "token"),
  db: join(HOME, "aether.db"),
  memory: join(HOME, "memory"),
  tapes: join(HOME, "tapes"),
  logs: join(HOME, "logs"),
  skills: join(HOME, "skills"),
  models: join(HOME, "models"),
  workspace: join(HOME, "workspace"),
};

export function ensureHome() {
  process.umask(0o077);
  for (const d of [PATHS.home, PATHS.memory, PATHS.tapes, PATHS.logs, PATHS.skills, PATHS.models, PATHS.workspace]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  chmodSync(PATHS.home, 0o700);
  return PATHS;
}
