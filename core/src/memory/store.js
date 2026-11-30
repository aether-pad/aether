/**
 * store.js — Aether's memory: SQLite rows + FTS5 index + automatic links, with a
 * markdown copy of every memory under <memoryDir>/YYYY-MM-DD/<id>.md.
 *
 * createMemoryStore({ db, bus, dir, log }) → the API published as ctx.services.memory.
 * Kept free of the daemon so tests can drive it directly.
 */
import { randomUUID } from "node:crypto";
import { mkdir, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";

export const MEMORY_KINDS = ["trade", "lesson", "token", "wallet", "segment", "note", "chat", "sim"];
const LINK_RELS = ["segment", "token", "wallet", "lesson", "follows", "similar"];

export const MIGRATIONS = [
  `CREATE TABLE memories (
     rid INTEGER PRIMARY KEY,
     id TEXT UNIQUE NOT NULL,
     kind TEXT NOT NULL,
     title TEXT NOT NULL,
     summary TEXT NOT NULL,
     body TEXT NOT NULL,
     segments TEXT NOT NULL DEFAULT '[]',
     tags TEXT NOT NULL DEFAULT '[]',
     importance REAL NOT NULL DEFAULT 0.5,
     valence REAL NOT NULL DEFAULT 0,
     mint TEXT, symbol TEXT, wallet TEXT, position_id TEXT,
     pnl_sol REAL, pnl_pct REAL, hold_sec REAL,
     meta TEXT,
     created_at INTEGER NOT NULL,
     recalls INTEGER NOT NULL DEFAULT 0,
     last_recall_at INTEGER,
     file TEXT
   )`,
  "CREATE INDEX memories_kind ON memories(kind, created_at)",
  "CREATE INDEX memories_mint ON memories(mint)",
  "CREATE INDEX memories_wallet ON memories(wallet)",
  "CREATE INDEX memories_created ON memories(created_at)",
  "CREATE TABLE memory_segments (segment TEXT NOT NULL, rid INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (segment, rid))",
  "CREATE INDEX memory_segments_rid ON memory_segments(rid)",
  "CREATE TABLE memory_links (a TEXT NOT NULL, b TEXT NOT NULL, rel TEXT NOT NULL, weight REAL NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, PRIMARY KEY (a, b, rel))",
  "CREATE INDEX memory_links_b ON memory_links(b)",
];
const FTS_SQL = "CREATE VIRTUAL TABLE memories_fts USING fts5(title, summary, body, segments, tags, tokenize='porter unicode61')";

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const strArr = (v, max = 12, len = 40) => (Array.isArray(v) ? [...new Set(v.filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim().toLowerCase().slice(0, len)))].slice(0, max) : []);
const parse = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };

/** Turn free text into a safe FTS5 query: quoted prefix terms joined by `op`. */
export function ftsQuery(q, op = "AND") {
  const terms = String(q || "").toLowerCase().match(/[\p{L}\p{N}_]+/gu) || [];
  const uniq = [...new Set(terms)].filter((t) => t.length > 1).slice(0, 12);
  if (!uniq.length) return null;
  return uniq.map((t) => `"${t}"*`).join(` ${op} `);
}

function rowToMemory(r) {
  if (!r) return null;
  const m = {
    id: r.id, kind: r.kind, title: r.title, summary: r.summary, body: r.body,
    segments: parse(r.segments, []), tags: parse(r.tags, []),
    importance: r.importance, valence: r.valence,
    createdAt: r.created_at, recalls: r.recalls,
  };
  if (r.mint) m.mint = r.mint;
  if (r.symbol) m.symbol = r.symbol;
  if (r.wallet) m.wallet = r.wallet;
  if (r.position_id) m.positionId = r.position_id;
  if (r.pnl_sol !== null && r.pnl_sol !== undefined) m.pnlSol = r.pnl_sol;
  if (r.pnl_pct !== null && r.pnl_pct !== undefined) m.pnlPct = r.pnl_pct;
  if (r.last_recall_at) m.lastRecallAt = r.last_recall_at;
  if (r.file) m.file = r.file;
  return m;
}

function frontMatter(m, extra) {
  const lines = ["---"];
  const put = (k, v) => { if (v !== undefined && v !== null) lines.push(`${k}: ${JSON.stringify(v)}`); };
  put("id", m.id); put("kind", m.kind); put("title", m.title); put("created", new Date(m.createdAt).toISOString());
  put("summary", m.summary); put("segments", m.segments); put("tags", m.tags);
  put("importance", Math.round(m.importance * 1000) / 1000); put("valence", Math.round(m.valence * 1000) / 1000);
  put("mint", m.mint); put("symbol", m.symbol); put("wallet", m.wallet); put("positionId", m.positionId);
  put("pnlSol", m.pnlSol); put("pnlPct", m.pnlPct); put("holdSec", extra?.holdSec);
  lines.push("---", "");
  return lines.join("\n");
}

export function createMemoryStore({ db, bus = { emit() {} }, dir, log = () => {}, now = () => Date.now() }) {
  db.migrate("memory", MIGRATIONS);
  let fts = true;
  try { db.migrate("memory_fts", [FTS_SQL]); } catch (e) { fts = false; log.warn?.("memory: FTS5 unavailable, using LIKE search"); }

  // Small in-memory caches for the hot recall path.
  let segCache = null; // SegmentStat[]
  const features = new Map(); // id -> { kind, vec:number[], keys:string[], at }

  const getRow = (id) => db.get("SELECT * FROM memories WHERE id = ?", String(id));

  function emitLink(l) { bus.emit("memory.link", l); }

  function link(a, b, rel, weight = 1) {
    if (!a || !b || a === b) return false;
    if (!LINK_RELS.includes(rel)) throw new Error("bad link rel: " + rel);
    const w = clamp(Number(weight) || 1, 0, 10);
    const r = db.run("INSERT INTO memory_links (a, b, rel, weight, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(a, b, rel) DO UPDATE SET weight = excluded.weight", String(a), String(b), rel, w, now());
    if (r.changes) emitLink({ a: String(a), b: String(b), rel, weight: w });
    return true;
  }

  function cosine(a, b) {
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
    return na && nb ? dot / Math.sqrt(na * nb) : 0;
  }

  /** Links a new memory gets on its own: token, wallet, follows, segment, lesson, similar. */
  function autoLink(m, rid, opts) {
    const made = [];
    const L = (b, rel, w) => { if (link(m.id, b, rel, w)) made.push(b); };
    if (m.mint) for (const r of db.all("SELECT id FROM memories WHERE mint = ? AND rid != ? ORDER BY created_at DESC LIMIT 5", m.mint, rid)) L(r.id, "token", 1);
    if (m.wallet) for (const r of db.all("SELECT id FROM memories WHERE wallet = ? AND rid != ? ORDER BY created_at DESC LIMIT 5", m.wallet, rid)) L(r.id, "wallet", 1);
    for (const seg of m.segments) {
      if (seg === "other") continue;
      const prev = db.all(
        "SELECT m.id, m.importance FROM memory_segments s JOIN memories m ON m.rid = s.rid WHERE s.segment = ? AND s.rid != ? ORDER BY s.created_at DESC LIMIT 40",
        seg, rid,
      );
      if (!prev.length) continue;
      L(prev[0].id, "follows", 1);
      prev.slice(1).sort((x, y) => y.importance - x.importance).slice(0, 2).forEach((r) => L(r.id, "segment", 0.5));
    }
    if (m.kind === "lesson") {
      if (opts.of) L(String(opts.of), "lesson", 1);
      else if (m.mint) for (const r of db.all("SELECT id FROM memories WHERE mint = ? AND kind = 'trade' AND rid != ? ORDER BY created_at DESC LIMIT 3", m.mint, rid)) L(r.id, "lesson", 1);
    }
    // similar: trades with nearly the same entry signal vector
    const f = opts.features;
    if (f && typeof f === "object") {
      const keys = Object.keys(f).filter((k) => typeof f[k] === "number" && Number.isFinite(f[k])).sort();
      const vec = keys.map((k) => f[k]);
      let best = [];
      for (const [id, other] of features) {
        if (other.kind !== m.kind || other.keys.join() !== keys.join()) continue;
        const s = cosine(vec, other.vec);
        if (s >= 0.97) best.push([id, s]);
      }
      best.sort((a, b) => b[1] - a[1]).slice(0, 2).forEach(([id, s]) => L(id, "similar", Math.round(s * 100) / 100));
      features.set(m.id, { kind: m.kind, keys, vec, at: m.createdAt });
      if (features.size > 600) features.delete(features.keys().next().value);
    }
    return made;
  }

  async function writeFileCopy(m, extra) {
    if (!dir || !m.file) return;
    try {
      await mkdir(join(dir, new Date(m.createdAt).toISOString().slice(0, 10)), { recursive: true, mode: 0o700 });
      await writeFile(m.file, frontMatter(m, extra) + m.body + "\n", { mode: 0o600 });
    } catch (e) { log.warn?.("memory: file write failed " + (e?.code || "")); }
  }

  function add(input = {}) {
    const kind = MEMORY_KINDS.includes(input.kind) ? input.kind : null;
    if (!kind) throw new Error("bad memory kind");
    const title = String(input.title || "").trim().slice(0, 200);
    if (!title) throw new Error("title required");
    const body = String(input.body ?? "").slice(0, 64_000);
    const summary = String(input.summary || body.split("\n").find((l) => l.trim() && !l.startsWith("#")) || title).trim().slice(0, 300);
    const pnlPct = num(input.pnlPct), pnlSol = num(input.pnlSol);
    const importance = clamp(num(input.importance) ?? (kind === "trade" ? 0.3 + Math.min(0.6, Math.abs(pnlPct ?? 0) / 100) : 0.5), 0, 1);
    const valence = clamp(num(input.valence) ?? (pnlPct !== undefined ? pnlPct / 50 : 0), -1, 1);
    const createdAt = num(input.createdAt) ?? now();
    const id = randomUUID();
    const segments = strArr(input.segments, 6);
    const tags = strArr(input.tags, 16);
    const file = dir ? join(dir, new Date(createdAt).toISOString().slice(0, 10), id + ".md") : null;
    const m = {
      id, kind, title, summary, body, segments, tags, importance, valence, createdAt, recalls: 0,
      ...(input.mint ? { mint: String(input.mint).slice(0, 64) } : {}),
      ...(input.symbol ? { symbol: String(input.symbol).slice(0, 24) } : {}),
      ...(input.wallet ? { wallet: String(input.wallet).slice(0, 64) } : {}),
      ...(input.positionId ? { positionId: String(input.positionId).slice(0, 64) } : {}),
      ...(pnlSol !== undefined ? { pnlSol } : {}),
      ...(pnlPct !== undefined ? { pnlPct } : {}),
      ...(file ? { file } : {}),
    };
    const holdSec = num(input.holdSec);
    let rid;
    db.tx(() => {
      const r = db.run(
        `INSERT INTO memories (id, kind, title, summary, body, segments, tags, importance, valence, mint, symbol, wallet, position_id, pnl_sol, pnl_pct, hold_sec, meta, created_at, file)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, kind, title, summary, body, JSON.stringify(segments), JSON.stringify(tags), importance, valence,
        m.mint ?? null, m.symbol ?? null, m.wallet ?? null, m.positionId ?? null, pnlSol ?? null, pnlPct ?? null, holdSec ?? null,
        input.meta ? JSON.stringify(input.meta).slice(0, 16_000) : null, createdAt, file,
      );
      rid = Number(r.lastInsertRowid);
      for (const s of segments) db.run("INSERT OR IGNORE INTO memory_segments (segment, rid, created_at) VALUES (?, ?, ?)", s, rid, createdAt);
      if (fts) db.run("INSERT INTO memories_fts (rowid, title, summary, body, segments, tags) VALUES (?, ?, ?, ?, ?, ?)", rid, title, summary, body, segments.join(" "), tags.join(" "));
    });
    if (kind === "trade") segCache = null;
    bus.emit("memory.new", m);
    try { autoLink(m, rid, { of: input.of, features: input.features }); } catch (e) { log.warn?.("memory: autolink failed " + e.message); }
    writeFileCopy(m, { holdSec });
    return m;
  }

  function get(id) { return rowToMemory(getRow(id)); }

  function linksOf(id) {
    const rows = db.all(
      `SELECT l.a, l.b, l.rel, l.weight, m.id AS oid, m.kind AS okind, m.title AS otitle, m.valence AS ovalence
         FROM memory_links l JOIN memories m ON m.id = CASE WHEN l.a = ? THEN l.b ELSE l.a END
        WHERE l.a = ? OR l.b = ? ORDER BY l.created_at DESC LIMIT 200`,
      id, id, id,
    );
    return rows.map((r) => ({ a: r.a, b: r.b, rel: r.rel, weight: r.weight, other: { id: r.oid, kind: r.okind, title: r.otitle, valence: r.ovalence } }));
  }

  function search({ q, kind, segment, mint, wallet, limit = 50, offset = 0 } = {}) {
    const where = [], params = [];
    let from = "memories m";
    let order = "m.created_at DESC";
    if (q) {
      const fq = fts ? ftsQuery(q, "AND") : null;
      if (fq) { from = "memories_fts f JOIN memories m ON m.rid = f.rowid"; where.push("memories_fts MATCH ?"); params.push(fq); order = "bm25(memories_fts), m.created_at DESC"; }
      else if (String(q).trim()) { where.push("(m.title LIKE ? OR m.body LIKE ? OR m.summary LIKE ?)"); const like = "%" + String(q).trim().slice(0, 80) + "%"; params.push(like, like, like); }
    }
    if (kind) { where.push("m.kind = ?"); params.push(String(kind)); }
    if (mint) { where.push("m.mint = ?"); params.push(String(mint)); }
    if (wallet) { where.push("m.wallet = ?"); params.push(String(wallet)); }
    if (segment) { where.push("m.rid IN (SELECT rid FROM memory_segments WHERE segment = ?)"); params.push(String(segment).toLowerCase()); }
    const lim = clamp(Math.floor(Number(limit) || 50), 1, 500), off = Math.max(0, Math.floor(Number(offset) || 0));
    const sql = `SELECT m.* FROM ${from} ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY ${order} LIMIT ? OFFSET ?`;
    try { return db.all(sql, ...params, lim, off).map(rowToMemory); } catch (e) { if (/fts5|MATCH/i.test(String(e.message))) return []; throw e; }
  }

  /**
   * recall: memories most relevant to what the agent is looking at, best first.
   * Bumps recall counters and emits memory.recall for each one returned.
   */
  function recall({ segments, mint, wallet, q, limit = 5, by = "trench", kinds } = {}) {
    const t = now();
    const cand = new Map(); // rid -> { row, s }
    const bump = (rows, w) => { for (const r of rows) { const c = cand.get(r.rid) || { row: r, s: 0 }; c.s += w; cand.set(r.rid, c); } };
    if (mint) bump(db.all("SELECT * FROM memories WHERE mint = ? ORDER BY created_at DESC LIMIT 20", String(mint)), 3);
    if (wallet) bump(db.all("SELECT * FROM memories WHERE wallet = ? ORDER BY created_at DESC LIMIT 20", String(wallet)), 2);
    for (const seg of strArr(segments, 6)) {
      if (seg === "other") continue;
      bump(db.all("SELECT m.* FROM memory_segments s JOIN memories m ON m.rid = s.rid WHERE s.segment = ? ORDER BY s.created_at DESC LIMIT 30", seg), 1);
    }
    if (q && fts) {
      const fq = ftsQuery(q, "OR");
      if (fq) { try { bump(db.all("SELECT m.* FROM memories_fts f JOIN memories m ON m.rid = f.rowid WHERE memories_fts MATCH ? ORDER BY bm25(memories_fts) LIMIT 20", fq), 1.5); } catch { /* bad query */ } }
    }
    const ranked = [...cand.values()]
      .filter((c) => !kinds || kinds.includes(c.row.kind))
      .map((c) => {
        const ageH = (t - c.row.created_at) / 3.6e6;
        const recency = 1 / (1 + ageH / 24);
        return { row: c.row, score: c.s + c.row.importance + recency + Math.abs(c.row.valence) * 0.3 };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, clamp(Math.floor(Number(limit) || 5), 1, 50));
    if (!ranked.length) return [];
    db.tx(() => { for (const r of ranked) db.run("UPDATE memories SET recalls = recalls + 1, last_recall_at = ? WHERE rid = ?", t, r.row.rid); });
    const src = ["trench", "chat", "wallets", "intel", "voice", "system"].includes(by) ? by : "system";
    return ranked.map((r) => {
      const m = rowToMemory({ ...r.row, recalls: r.row.recalls + 1, last_recall_at: t });
      bus.emit("memory.recall", { id: m.id, by: src });
      return m;
    });
  }

  /**
   * digest: top-k memories for the chat agent, as short rows (no bodies). Free text is
   * matched with OR over FTS5 and ranked by bm25, so a loose question still finds
   * something; filters narrow it. Without q, the newest matching rows come first.
   */
  function digest({ q, kind, segment, mint, wallet, limit = 6 } = {}) {
    const where = [], params = [];
    let from = "memories m", order = "m.importance DESC, m.created_at DESC";
    if (q && String(q).trim()) {
      const fq = fts ? ftsQuery(q, "OR") : null;
      if (fq) { from = "memories_fts f JOIN memories m ON m.rid = f.rowid"; where.push("memories_fts MATCH ?"); params.push(fq); order = "bm25(memories_fts, 4.0, 2.0, 1.0, 2.0, 1.0) - m.importance, m.created_at DESC"; }
      else { where.push("(m.title LIKE ? OR m.summary LIKE ? OR m.body LIKE ?)"); const like = "%" + String(q).trim().slice(0, 80) + "%"; params.push(like, like, like); }
    }
    if (kind) { where.push("m.kind = ?"); params.push(String(kind)); }
    if (mint) { where.push("m.mint = ?"); params.push(String(mint)); }
    if (wallet) { where.push("m.wallet = ?"); params.push(String(wallet)); }
    if (segment) { where.push("m.rid IN (SELECT rid FROM memory_segments WHERE segment = ?)"); params.push(String(segment).toLowerCase()); }
    const lim = clamp(Math.floor(Number(limit) || 6), 1, 20);
    const sql = `SELECT m.id, m.kind, m.title, m.summary, m.segments, m.symbol, m.mint, m.pnl_sol, m.pnl_pct, m.created_at FROM ${from} ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY ${order} LIMIT ?`;
    let rows;
    try { rows = db.all(sql, ...params, lim); } catch (e) { if (/fts5|MATCH|bm25/i.test(String(e.message))) return []; throw e; }
    return rows.map((r) => {
      const d = { id: r.id, kind: r.kind, title: String(r.title).slice(0, 120), gist: String(r.summary || "").replace(/\s+/g, " ").slice(0, 200), at: new Date(r.created_at).toISOString().slice(0, 10) };
      const segs = parse(r.segments, []); if (segs.length) d.segments = segs.slice(0, 4);
      if (r.symbol) d.symbol = r.symbol;
      if (r.pnl_pct !== null && r.pnl_pct !== undefined) d.pnlPct = Math.round(r.pnl_pct * 10) / 10;
      if (r.pnl_sol !== null && r.pnl_sol !== undefined) d.pnlSol = Math.round(r.pnl_sol * 1e4) / 1e4;
      return d;
    });
  }

  /** The newest lessons as one-line titles, for the chat's small "recent lessons" note. */
  function recentLessons(n = 3) {
    return db.all("SELECT id, title FROM memories WHERE kind = 'lesson' ORDER BY created_at DESC LIMIT ?", clamp(Math.floor(Number(n) || 3), 1, 10))
      .map((r) => ({ id: r.id, title: String(r.title).replace(/\s+/g, " ").slice(0, 140) }));
  }

  function segmentStats() {
    if (segCache) return segCache;
    const rows = db.all(
      `SELECT s.segment AS segment, COUNT(*) AS trades, SUM(CASE WHEN m.pnl_sol > 0 THEN 1 ELSE 0 END) AS wins,
              COALESCE(SUM(m.pnl_sol), 0) AS pnlSol, COALESCE(AVG(m.pnl_pct), 0) AS avgPct, COALESCE(AVG(m.hold_sec), 0) AS avgHoldSec, MAX(m.created_at) AS lastAt
         FROM memory_segments s JOIN memories m ON m.rid = s.rid
        WHERE m.kind = 'trade' GROUP BY s.segment ORDER BY trades DESC`,
    );
    segCache = rows.map((r) => ({ segment: r.segment, trades: r.trades, wins: r.wins, winRate: r.trades ? r.wins / r.trades : 0, pnlSol: r.pnlSol, avgPct: r.avgPct, avgHoldSec: r.avgHoldSec, lastAt: r.lastAt }));
    return segCache;
  }

  function graph({ limit = 400, sinceMs } = {}) {
    const lim = clamp(Math.floor(Number(limit) || 400), 1, 2000);
    const rows = sinceMs
      ? db.all("SELECT id, kind, title, summary, segments, importance, valence, pnl_pct, created_at, recalls FROM memories WHERE created_at >= ? ORDER BY created_at DESC LIMIT ?", Number(sinceMs), lim)
      : db.all("SELECT id, kind, title, summary, segments, importance, valence, pnl_pct, created_at, recalls FROM memories ORDER BY created_at DESC LIMIT ?", lim);
    const nodes = rows.map((r) => {
      const n = { id: r.id, kind: r.kind, title: r.title, summary: r.summary, segments: parse(r.segments, []), importance: r.importance, valence: r.valence, createdAt: r.created_at, recalls: r.recalls };
      if (r.pnl_pct !== null) n.pnlPct = r.pnl_pct;
      return n;
    });
    const ids = new Set(nodes.map((n) => n.id));
    const links = [];
    if (ids.size) {
      // Links among the node set only; scan the newest links, bounded.
      for (const l of db.all("SELECT a, b, rel, weight FROM memory_links ORDER BY created_at DESC LIMIT ?", lim * 8)) {
        if (ids.has(l.a) && ids.has(l.b)) links.push({ a: l.a, b: l.b, rel: l.rel, weight: l.weight });
      }
    }
    return { nodes, links };
  }

  function stats() {
    const total = db.get("SELECT COUNT(*) AS n, MAX(created_at) AS last FROM memories");
    const byKind = {};
    for (const r of db.all("SELECT kind, COUNT(*) AS n FROM memories GROUP BY kind")) byKind[r.kind] = r.n;
    const out = { total: total.n, byKind, segments: segmentStats() };
    if (total.last) out.lastAt = total.last;
    return out;
  }

  function remove(id) {
    const r = getRow(id);
    if (!r) return false;
    db.tx(() => {
      db.run("DELETE FROM memory_links WHERE a = ? OR b = ?", r.id, r.id);
      db.run("DELETE FROM memory_segments WHERE rid = ?", r.rid);
      if (fts) db.run("DELETE FROM memories_fts WHERE rowid = ?", r.rid);
      db.run("DELETE FROM memories WHERE rid = ?", r.rid);
    });
    features.delete(r.id);
    if (r.kind === "trade") segCache = null;
    if (r.file && dir && r.file.startsWith(dir)) unlink(r.file).catch(() => {});
    return true;
  }

  return { add, get, links: linksOf, search, digest, recentLessons, recall, link, graph, segmentStats, stats, delete: remove, hasFts: () => fts };
}
