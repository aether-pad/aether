/**
 * home-migrate.js — one-time copy of the data folder from the app's earlier names.
 *
 * Before it was Aether the app kept everything in ~/Library/Application Support/Attention
 * (database attention.db), and before that in …/Trencher (trencher.db). The first daemon to
 * start on the default home copies the newest of those folders across, so settings, memory,
 * history and the desktop profile carry over:
 *
 *   - only when an old database exists and the new one does not;
 *   - a daemon of the old app still answering on the old socket is asked to exit first
 *     (SIGTERM to the pid it reports); if it will not go, nothing is copied and the error
 *     says to quit the old app;
 *   - the old folder is read, never changed: nothing in it is moved, renamed or deleted, so
 *     the earlier app still finds its data if it is opened again. Files are cloned where the
 *     disk allows it (APFS), so the copy takes almost no extra space;
 *   - nothing in the new folder is overwritten; the socket, the per-start token and
 *     Chromium's instance locks are left out (all are made again on start);
 *   - the database is copied last, under a temporary name, and renamed into place: it is the
 *     marker that the copy finished. A copy that was cut short runs again on the next start.
 *
 * Keychain items are copied lazily by keychain.js the first time each key is read.
 */
import { existsSync, readdirSync, renameSync, mkdirSync, readFileSync, cpSync, rmSync, constants } from "node:fs";
import { join, basename } from "node:path";
import { PATHS, LEGACY_HOMES } from "./paths.js";
import { connect } from "./client.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NEW_DB = basename(PATHS.db);
const skip = (name) => /^Singleton(Lock|Socket|Cookie)$/.test(name) || /\.sock$/.test(name);
const clone = (from, to) => cpSync(from, to, { recursive: true, mode: constants.COPYFILE_FICLONE, errorOnExist: false, force: false, verbatimSymlinks: true, filter: (src) => !skip(basename(src)) });

function legacy() {
  for (const L of LEGACY_HOMES) {
    if (L.home !== PATHS.home && existsSync(join(L.home, L.db))) return { ...L, dbPath: join(L.home, L.db), sockPath: join(L.home, L.sock), token: join(L.home, "token") };
  }
  return null;
}

async function stopOldDaemon(L) {
  if (!existsSync(L.sockPath) || !existsSync(L.token)) return true;
  let old;
  try { old = await connect({ sockPath: L.sockPath, token: readFileSync(L.token, "utf8").trim(), client: "cli" }); } catch { return true; } // stale socket
  let pid = 0;
  try { pid = (await old.call("sys.status")).pid; } catch { /* */ }
  old.close();
  if (!pid || pid === process.pid) return false;
  try { process.kill(pid, "SIGTERM"); } catch { return true; }
  for (let i = 0; i < 80; i++) { await sleep(150); try { process.kill(pid, 0); } catch { return true; } }
  return false;
}

/** → { migrated, copied?: string[], from?: string } ; throws when the old daemon will not stop. */
export async function migrateOldHome({ log = () => {} } = {}) {
  if (existsSync(PATHS.db)) return { migrated: false };
  const L = legacy();
  if (!L) return { migrated: false };
  if (!(await stopOldDaemon(L))) throw new Error("the previous version's agent is still running: quit the old app, then start Aether again");
  mkdirSync(PATHS.home, { recursive: true, mode: 0o700 });
  const dbFiles = new Map([[L.db, NEW_DB], [L.db + "-wal", NEW_DB + "-wal"], [L.db + "-shm", NEW_DB + "-shm"]]);
  const copied = [];
  for (const name of readdirSync(L.home)) {
    if (name === "token" || skip(name) || dbFiles.has(name)) continue;
    const to = join(PATHS.home, name);
    if (existsSync(to)) continue; // e.g. the desktop profile the app already copied
    try { clone(join(L.home, name), to); copied.push(name); } catch (e) { log(`migrate: could not copy ${name}: ${e.message}`); }
  }
  // The database: side files first, the main file last. Leftovers of a copy that was cut short are ours and are replaced.
  const tmp = (n) => join(PATHS.home, ".migrating-" + n);
  for (const [old, now] of dbFiles) {
    if (!existsSync(join(L.home, old))) { if (now !== NEW_DB) rmSync(join(PATHS.home, now), { force: true }); continue; }
    rmSync(tmp(now), { force: true });
    cpSync(join(L.home, old), tmp(now), { mode: constants.COPYFILE_FICLONE });
  }
  for (const now of [NEW_DB + "-wal", NEW_DB + "-shm", NEW_DB]) if (existsSync(tmp(now))) { renameSync(tmp(now), join(PATHS.home, now)); copied.push(now); }
  log(`migrate: copied ${copied.length} item(s) from the previous data folder (${L.home}); the old folder is left as it was`);
  return { migrated: true, copied, from: L.home };
}
