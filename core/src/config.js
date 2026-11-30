/**
 * config.js — settings in SQLite (table config: key → JSON). Modules declare
 * defaults with config.define(ns, defaults); get(ns) returns defaults merged
 * with what the user changed; set(ns, patch) shallow-merges and notifies.
 *
 * describe(ns, {title, group, fields}) registers how a namespace is shown in the
 * desktop Settings app (sys.settings.schema), so a module that adds a setting
 * also adds its control without touching the desktop:
 *   fields: [{ key, label, type: "bool"|"number"|"text"|"select"|"secret-ref",
 *              help?, options?: [{value,label}], min?, max?, step?, unit?, advanced? }]
 */
export function createConfig(db, bus) {
  db.migrate("config", ["CREATE TABLE config (key TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at INTEGER NOT NULL)"]);
  const defaults = new Map();
  const cache = new Map();
  const schemas = new Map();
  const load = (ns) => {
    if (cache.has(ns)) return cache.get(ns);
    const row = db.get("SELECT json FROM config WHERE key = ?", ns);
    let v = {};
    try { v = row ? JSON.parse(row.json) : {}; } catch { v = {}; }
    cache.set(ns, v);
    return v;
  };
  const api = {
    define(ns, def) { defaults.set(ns, { ...(defaults.get(ns) || {}), ...def }); return api.get(ns); },
    get(ns) { return { ...(defaults.get(ns) || {}), ...load(ns) }; },
    set(ns, patch) {
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("config patch must be an object");
      const next = { ...load(ns), ...patch };
      db.run("INSERT INTO config (key, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at", ns, JSON.stringify(next), Date.now());
      cache.set(ns, next);
      const merged = api.get(ns);
      bus?.emit("config.changed", { ns, value: merged });
      return merged;
    },
    reset(ns) { db.run("DELETE FROM config WHERE key = ?", ns); cache.delete(ns); bus?.emit("config.changed", { ns, value: api.get(ns) }); return api.get(ns); },
    describe(ns, schema) {
      if (!schema || !Array.isArray(schema.fields)) throw new Error("schema.fields must be an array");
      const prev = schemas.get(ns);
      const fields = [...(prev?.fields || []).filter((f) => !schema.fields.some((g) => g.key === f.key)), ...schema.fields];
      schemas.set(ns, { ns, title: schema.title || prev?.title || ns, group: schema.group || prev?.group || "Other", order: schema.order ?? prev?.order ?? 50, fields });
      return api;
    },
    schema: () => [...schemas.values()].sort((a, b) => a.order - b.order || a.title.localeCompare(b.title)).map((s) => ({ ...s, value: api.get(s.ns) })),
    namespaces: () => [...new Set([...defaults.keys(), ...db.all("SELECT key FROM config").map((r) => r.key)])].sort(),
  };
  return api;
}
