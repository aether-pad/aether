/**
 * tape.js — record the decoded tape to `<tapes>/<name>.jsonl.gz` and read it
 * back for replay. One JSON object per line, in receive order. The first line
 * is a header {k:"H", name, startedAt, version}. A sidecar `<name>.json` holds
 * {name, startedAt, endedAt, events, minutes, sizeMb} for listings.
 *
 * Event kinds on a tape: T trade, C create, X complete, M migrate, Q non-SOL
 * quote (dropped by the recorder), P PumpPortal create, U token metadata
 * (socials fetched from the URI), S SOL/USD price. Everything the engine
 * reacts to is on the tape, so a replay with the same seed is repeatable.
 */
import { createGzip, createGunzip } from "node:zlib";
import { createWriteStream, createReadStream, existsSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { join, basename } from "node:path";
import { createInterface } from "node:readline";

export const TAPE_VERSION = 1;
const NAME_RE = /^[A-Za-z0-9._-]{1,80}$/;

export function safeTapeName(name) {
  const n = String(name || "").replace(/\.jsonl(\.gz)?$/, "");
  if (!NAME_RE.test(n) || n.startsWith(".")) throw new Error("bad tape name");
  return n;
}

export function tapePath(dir, name) {
  const n = safeTapeName(name);
  const gz = join(dir, n + ".jsonl.gz");
  if (existsSync(gz)) return gz;
  const plain = join(dir, n + ".jsonl");
  if (existsSync(plain)) return plain;
  return gz;
}

/** Fields worth keeping per kind (drops transient ones such as feeRecipient). */
function slim(ev) {
  if (ev.k === "T") {
    return { k: "T", at: ev.at, slot: ev.slot, sig: ev.sig, ts: ev.ts, mint: ev.mint, user: ev.user, buy: ev.buy, sol: ev.sol, tok: ev.tok, vs: ev.vs, vt: ev.vt, rs: ev.rs, rt: ev.rt, fbps: ev.fbps, fee: ev.fee, cbps: ev.cbps, cfee: ev.cfee, xfee: ev.xfee, creator: ev.creator, ix: ev.ix, mayhem: ev.mayhem };
  }
  return ev;
}

/**
 * createTapeWriter(dir, name, { minutes }) → { write(ev), close(), name, path, events }
 * Lines are buffered and handed to gzip once a second; nothing blocks the caller.
 */
export function createTapeWriter(dir, name, { source = "live", note } = {}) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const n = safeTapeName(name);
  const path = join(dir, n + ".jsonl.gz");
  const metaPath = join(dir, n + ".json");
  const gz = createGzip({ level: 6 });
  const out = createWriteStream(path, { mode: 0o600 });
  gz.pipe(out);
  const startedAt = Date.now();
  let buf = [];
  let events = 0, closed = false;
  const header = { k: "H", name: n, startedAt, version: TAPE_VERSION, source, note };
  gz.write(JSON.stringify(header) + "\n");
  const flush = () => { if (!buf.length) return; gz.write(buf.join("")); buf = []; };
  const timer = setInterval(flush, 1000);
  timer.unref?.();
  const writeMeta = (endedAt) => {
    let sizeMb = 0;
    try { sizeMb = statSync(path).size / 2 ** 20; } catch { /* */ }
    writeFileSync(metaPath, JSON.stringify({ name: n, startedAt, endedAt, events, minutes: ((endedAt || Date.now()) - startedAt) / 60000, sizeMb: Math.round(sizeMb * 100) / 100, version: TAPE_VERSION, source }), { mode: 0o600 });
  };
  return {
    name: n, path,
    get events() { return events; },
    write(ev) {
      if (closed || ev.k === "Q") return;
      buf.push(JSON.stringify(slim(ev)) + "\n");
      events++;
    },
    close() {
      if (closed) return Promise.resolve();
      closed = true;
      clearInterval(timer);
      flush();
      return new Promise((resolve) => {
        out.once("close", () => { writeMeta(Date.now()); resolve(); });
        gz.end();
      });
    },
    meta: () => ({ name: n, startedAt, events, minutes: (Date.now() - startedAt) / 60000 }),
  };
}

/** Async iterator over a tape's events (header skipped). */
export async function* readTape(path) {
  const src = createReadStream(path);
  const input = path.endsWith(".gz") ? src.pipe(createGunzip()) : src;
  const rl = createInterface({ input, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.k === "H") continue;
    yield ev;
  }
}

/** Load a whole tape into memory (replays of a 20-minute tape fit easily). */
export async function loadTape(path) {
  const out = [];
  for await (const ev of readTape(path)) out.push(ev);
  return out;
}

export function listTapes(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const f of readdirSync(dir)) {
    if (!/\.jsonl(\.gz)?$/.test(f)) continue;
    const name = basename(f).replace(/\.jsonl(\.gz)?$/, "");
    let meta = null;
    try { meta = JSON.parse(readFileSync(join(dir, name + ".json"), "utf8")); } catch { /* still recording or no sidecar */ }
    let st = null;
    try { st = statSync(join(dir, f)); } catch { continue; }
    out.push({
      name,
      minutes: meta ? Math.round(meta.minutes * 10) / 10 : undefined,
      events: meta ? meta.events : undefined,
      sizeMb: Math.round((st.size / 2 ** 20) * 100) / 100,
      recordedAt: meta ? meta.startedAt : st.mtimeMs,
    });
  }
  return out.sort((a, b) => b.recordedAt - a.recordedAt);
}
