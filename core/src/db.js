/**
 * db.js — one SQLite file (node:sqlite, WAL). Each module owns its tables and
 * registers them with migrate(module, steps): steps are append-only SQL strings,
 * applied once each, in order.
 */
import { DatabaseSync } from "node:sqlite";
import { chmodSync } from "node:fs";

export function openDb(path) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 4000;");
  if (path !== ":memory:") { try { chmodSync(path, 0o600); } catch { /* */ } }
  db.exec("CREATE TABLE IF NOT EXISTS _migrations (module TEXT NOT NULL, step INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (module, step))");

  const stmts = new Map();
  const prep = (sql) => {
    let s = stmts.get(sql);
    if (!s) { s = db.prepare(sql); stmts.set(sql, s); }
    return s;
  };

  const api = {
    raw: db,
    exec: (sql) => db.exec(sql),
    /** run(sql, ...params) → { changes, lastInsertRowid } */
    run: (sql, ...p) => prep(sql).run(...p),
    get: (sql, ...p) => prep(sql).get(...p),
    all: (sql, ...p) => prep(sql).all(...p),
    tx(fn) {
      db.exec("BEGIN IMMEDIATE");
      try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; }
    },
    migrate(module, steps) {
      const done = new Set(api.all("SELECT step FROM _migrations WHERE module = ?", module).map((r) => r.step));
      steps.forEach((sql, i) => {
        if (done.has(i)) return;
        api.tx(() => { db.exec(sql); api.run("INSERT INTO _migrations (module, step, at) VALUES (?, ?, ?)", module, i, Date.now()); });
      });
    },
    close: () => { stmts.clear(); db.close(); },
  };
  return api;
}
