/**
 * memory — the agent's long-term memory: trades, lessons, tokens, wallets,
 * notes. SQLite + FTS5, automatic links, markdown copies on disk.
 * Publishes ctx.services.memory (see docs/CONTRACT.md "Memory").
 */
import { createMemoryStore, MEMORY_KINDS } from "./store.js";

export async function register(ctx) {
  const { rpc, RpcError, db, bus, paths, log } = ctx;
  const store = createMemoryStore({ db, bus, dir: paths.memory, log: log.child?.("memory") || log });

  ctx.services.memory = {
    add: store.add,
    get: store.get,
    search: store.search,
    recall: store.recall,
    link: (a, b, rel, weight = 1) => { store.link(a, b, rel, weight); },
    graph: store.graph,
    segmentStats: store.segmentStats,
    // extras beyond the contract (listed in the builder report)
    stats: store.stats,
    digest: store.digest,
    recentLessons: store.recentLessons,
    links: store.links,
    delete: store.delete,
  };

  const bad = (m) => { throw new RpcError("E_BAD_REQUEST", m); };

  rpc.handle("memory.search", (p) => store.search(p || {}));
  rpc.handle("memory.digest", (p) => store.digest(p || {}));
  rpc.handle("memory.get", ({ id }) => {
    if (!id) bad("id required");
    const memory = store.get(String(id));
    return memory ? { memory, links: store.links(memory.id) } : null;
  });
  rpc.handle("memory.graph", (p) => store.graph(p || {}));
  rpc.handle("memory.stats", () => store.stats());
  rpc.handle("memory.add", (p = {}) => {
    if (!MEMORY_KINDS.includes(p.kind)) bad("kind must be one of " + MEMORY_KINDS.join(", "));
    if (!p.title || typeof p.title !== "string") bad("title required");
    if (typeof p.body !== "string") bad("body required");
    return store.add({ kind: p.kind, title: p.title, body: p.body, summary: p.summary, segments: p.segments, tags: p.tags, importance: p.importance });
  });
  rpc.handle("memory.delete", ({ id }) => {
    if (!id) bad("id required");
    if (!store.delete(String(id))) throw new RpcError("E_NOT_FOUND", "no such memory");
    return { ok: true };
  });

  return {};
}
