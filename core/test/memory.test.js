// Memory store: add, files, search (FTS), automatic links, graph, recall, segment stats, delete.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { createMemoryStore, ftsQuery } from "../src/memory/store.js";

const dir = mkdtempSync(join(tmpdir(), "aether-mem-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function store() {
  const db = openDb(":memory:");
  const events = [];
  const bus = { emit: (topic, data) => events.push({ topic, data }) };
  let t = 1_794_000_000_000;
  const s = createMemoryStore({ db, bus, dir: join(dir, String(Math.random()).slice(2)), now: () => (t += 1000) });
  return { s, events, db };
}

const trade = (o) => ({ kind: "trade", title: "Trade", body: "body", segments: ["animal"], pnlSol: 0.01, pnlPct: 10, holdSec: 60, ...o });

test("add fills defaults, emits memory.new and writes a markdown copy", async () => {
  const { s, events } = store();
  const m = s.add(trade({ title: "Won +12% on $CAT (floor)", body: "# Won\n\nFees grew 2.1 SOL; clipped on volume.", mint: "CatMint111", symbol: "CAT", pnlPct: 12, pnlSol: 0.012 }));
  assert.equal(m.kind, "trade");
  assert.equal(m.summary, "Fees grew 2.1 SOL; clipped on volume.");
  assert.ok(m.importance > 0.3 && m.importance <= 1);
  assert.ok(Math.abs(m.valence - 12 / 50) < 1e-9);
  assert.equal(events[0].topic, "memory.new");
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(existsSync(m.file));
  const md = readFileSync(m.file, "utf8");
  assert.match(md, /^---\nid: "/);
  assert.match(md, /kind: "trade"/);
  assert.match(md, /mint: "CatMint111"/);
  assert.match(md, /Fees grew 2.1 SOL/);
  assert.throws(() => s.add({ kind: "bogus", title: "x", body: "" }), /kind/);
  assert.throws(() => s.add({ kind: "note", title: "", body: "" }), /title/);
});

test("search: full text, kind, segment, mint, wallet, paging", () => {
  const { s } = store();
  s.add(trade({ title: "Stopped out of $FROG", body: "fees stalled while the price ran", segments: ["animal"], mint: "M1" }));
  s.add(trade({ title: "Won on $GPT", body: "agent narrative, fees growing", segments: ["ai"], mint: "M2", wallet: "W1" }));
  s.add({ kind: "note", title: "Owner note", body: "fresh coins: be fast in the first minutes" });
  assert.equal(s.hasFts(), true);
  assert.deepEqual(s.search({ q: "stall" }).map((m) => m.mint), ["M1"]);
  assert.equal(s.search({ q: "fees" }).length, 2);
  assert.equal(s.search({ kind: "note" }).length, 1);
  assert.equal(s.search({ segment: "ai" })[0].mint, "M2");
  assert.equal(s.search({ wallet: "W1" }).length, 1);
  assert.equal(s.search({ mint: "M1" }).length, 1);
  assert.equal(s.search({ limit: 1, offset: 1 }).length, 1);
  assert.deepEqual(s.search({ q: '"); DROP TABLE memories; --' }), []);
  assert.equal(ftsQuery("a b"), null);
  assert.equal(ftsQuery("fee stall"), '"fee"* AND "stall"*');
});

test("links are created automatically: token, wallet, follows, segment, lesson, similar", () => {
  const { s, events } = store();
  const a = s.add(trade({ title: "A", mint: "MX", wallet: "WX", features: { feeGrowth: 1.5, buyersM5: 30, volM1: 4 } }));
  const b = s.add(trade({ title: "B", mint: "MX", features: { feeGrowth: 1.52, buyersM5: 31, volM1: 4.1 } }));
  const c = s.add(trade({ title: "C", wallet: "WX", segments: ["animal", "ai"] }));
  const d = s.add({ kind: "lesson", title: "Lesson on MX", body: "Don't chase", mint: "MX" });
  const rels = (id) => s.links(id).map((l) => `${l.rel}:${l.other.title}`).sort();
  assert.ok(rels(b.id).includes("token:A"));
  assert.ok(rels(b.id).includes("follows:A"));
  assert.ok(rels(b.id).includes("similar:A"));
  assert.ok(rels(c.id).includes("wallet:A"));
  assert.ok(rels(c.id).includes("follows:B"));
  assert.ok(rels(d.id).some((r) => r.startsWith("lesson:")));
  s.link(a.id, d.id, "lesson", 2);
  assert.ok(events.some((e) => e.topic === "memory.link"));
  assert.throws(() => s.link(a.id, b.id, "nonsense"), /rel/);
});

test("graph is bounded and only links nodes it returns", () => {
  const { s } = store();
  for (let i = 0; i < 30; i++) s.add(trade({ title: "T" + i, segments: [i % 2 ? "ai" : "animal"], mint: "M" + (i % 5) }));
  const g = s.graph({ limit: 10 });
  assert.equal(g.nodes.length, 10);
  const ids = new Set(g.nodes.map((n) => n.id));
  assert.ok(g.links.length > 0);
  for (const l of g.links) { assert.ok(ids.has(l.a) && ids.has(l.b)); }
  for (const k of ["id", "kind", "title", "summary", "segments", "importance", "valence", "createdAt", "recalls"]) assert.ok(k in g.nodes[0], k);
  const since = s.graph({ sinceMs: g.nodes[4].createdAt });
  assert.equal(since.nodes.length, 5);
});

test("recall ranks same-coin and same-segment memories, bumps counters, emits memory.recall", () => {
  const { s, events } = store();
  s.add(trade({ title: "Other segment", segments: ["sports"] }));
  const seg = s.add(trade({ title: "Animal loss", segments: ["animal"], pnlPct: -12, pnlSol: -0.012 }));
  const coin = s.add(trade({ title: "Same coin", segments: ["food"], mint: "MZ", pnlPct: -30 }));
  const t0 = performance.now();
  const r = s.recall({ segments: ["animal"], mint: "MZ", limit: 2, by: "trench" });
  const ms = performance.now() - t0;
  assert.deepEqual(r.map((m) => m.id), [coin.id, seg.id]);
  assert.equal(r[0].recalls, 1);
  assert.equal(s.get(coin.id).recalls, 1);
  assert.ok(s.get(coin.id).lastRecallAt > 0);
  const rec = events.filter((e) => e.topic === "memory.recall");
  assert.equal(rec.length, 2);
  assert.deepEqual(rec[0].data, { id: coin.id, by: "trench" });
  assert.ok(ms < 20, `recall took ${ms} ms`);
  assert.deepEqual(s.recall({ segments: ["nothing"] }), []);
  assert.equal(s.recall({ q: "loss" })[0].id, seg.id);
});

test("segment stats: trades, wins, PnL, hold time", () => {
  const { s } = store();
  s.add(trade({ segments: ["ai"], pnlSol: 0.02, pnlPct: 20, holdSec: 100 }));
  s.add(trade({ segments: ["ai", "animal"], pnlSol: -0.01, pnlPct: -10, holdSec: 50 }));
  s.add({ kind: "note", title: "n", body: "", segments: ["ai"] });
  const st = s.segmentStats();
  const ai = st.find((x) => x.segment === "ai");
  assert.equal(ai.trades, 2);
  assert.equal(ai.wins, 1);
  assert.equal(ai.winRate, 0.5);
  assert.ok(Math.abs(ai.pnlSol - 0.01) < 1e-12);
  assert.equal(ai.avgPct, 5);
  assert.equal(ai.avgHoldSec, 75);
  assert.equal(st.find((x) => x.segment === "animal").trades, 1);
  const stats = s.stats();
  assert.equal(stats.total, 3);
  assert.equal(stats.byKind.trade, 2);
});

test("delete removes the row, links, index entry and file", async () => {
  const { s } = store();
  const a = s.add(trade({ title: "Gone soon", mint: "MD" }));
  const b = s.add(trade({ title: "Stays", mint: "MD" }));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(s.delete(a.id), true);
  assert.equal(s.get(a.id), null);
  assert.deepEqual(s.links(b.id), []);
  assert.deepEqual(s.search({ q: "gone" }), []);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(existsSync(a.file), false);
  assert.equal(s.delete("nope"), false);
});
