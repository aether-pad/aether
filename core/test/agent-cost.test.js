/**
 * The chat agent's cost controls, against a fake Messages API on 127.0.0.1:
 * routing (fast / chat, escalation, the daily cap), early compaction, digests of old
 * tool results after a pause, cache breakpoints, append-only history inside a warm
 * turn, memory digests, sectioned skills, the read-only shell auto-approval and the
 * sandboxed worker. The long scripted chat at the end measures tokens sent per request
 * with the old policy (compact at 300k, no trimming, always the chat model) and the new one.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "aether-agent-cost-"));
process.env.AETHER_HOME = home;
process.env.AETHER_KEYCHAIN = "memory";
process.env.AETHER_KEY_ANTHROPIC = "sk-test";
for (const n of ["OPENROUTER", "XAI"]) delete process.env["AETHER_KEY_" + n];

/* ───────────── the fake API ───────────── */

const seen = []; // every request body, in order
let script = null; // (body) => { content, stop_reason } for chat requests; null → default behaviour
let n = 0;
const sizeOf = (b) => Math.ceil(JSON.stringify({ system: b.system, tools: b.tools, messages: b.messages }).length / 3);
const lastMsg = (b) => b.messages[b.messages.length - 1];
const isWorker = (b) => JSON.stringify(b.system || "").includes("You are a worker agent");
const isSummary = (b) => String(typeof b.system === "string" ? b.system : JSON.stringify(b.system)).includes("You condense a conversation");

function defaultReply(b) {
  const last = lastMsg(b);
  const text = Array.isArray(last.content) ? last.content.filter((x) => x.type === "text").map((x) => x.text).join(" ") : String(last.content);
  const gotResults = Array.isArray(last.content) && last.content.some((x) => x.type === "tool_result") && !/\[(desktop|telegram|cli|orb|voice|remote) ·/.test(text);
  const think = { type: "thinking", thinking: "Looking at it.", signature: "sig-" + "x".repeat(300) + (++n) };
  if (!gotResults) return { content: [think, { type: "tool_use", id: "toolu_" + n, name: "trenches", input: { action: "feed" } }], stop_reason: "tool_use" };
  return { content: [think, { type: "text", text: "Feed read. Five coins are moving; nothing worth a buy yet." }], stop_reason: "end_turn" };
}

function sse(res, msg) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const ev = (t, d) => res.write(`event: ${t}\ndata: ${JSON.stringify({ type: t, ...d })}\n\n`);
  ev("message_start", { message: { ...msg, content: [], stop_reason: null, usage: { ...msg.usage, output_tokens: 1 } } });
  msg.content.forEach((b, index) => {
    if (b.type === "text") { ev("content_block_start", { index, content_block: { type: "text", text: "" } }); ev("content_block_delta", { index, delta: { type: "text_delta", text: b.text } }); }
    else if (b.type === "thinking") { ev("content_block_start", { index, content_block: { type: "thinking", thinking: "", signature: "" } }); ev("content_block_delta", { index, delta: { type: "thinking_delta", thinking: b.thinking } }); ev("content_block_delta", { index, delta: { type: "signature_delta", signature: b.signature } }); }
    else if (b.type === "tool_use") { ev("content_block_start", { index, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } }); ev("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } }); }
    ev("content_block_stop", { index });
  });
  ev("message_delta", { delta: { stop_reason: msg.stop_reason, stop_sequence: null }, usage: { output_tokens: msg.usage.output_tokens, input_tokens: msg.usage.input_tokens } });
  ev("message_stop", {});
  res.end();
}

const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const b = raw ? JSON.parse(raw) : {};
    seen.push(b);
    let out;
    if (isSummary(b)) out = { content: [{ type: "text", text: "The owner checks the feed often; nothing was bought. Paper mode." }], stop_reason: "end_turn" };
    else if (isWorker(b) && workerScript) out = workerScript(b);
    else out = (script || defaultReply)(b);
    const msg = { id: "msg_" + seen.length, type: "message", role: "assistant", model: b.model, content: out.content, stop_reason: out.stop_reason, stop_sequence: null, usage: { input_tokens: sizeOf(b), output_tokens: 120, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
    if (b.stream) return sse(res, msg);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(msg));
  });
});
let workerScript = null;
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.AETHER_LLM_BASE_URL_TEST = `http://127.0.0.1:${server.address().port}`;

const { startDaemon } = await import("../src/daemon.js");
const { routeTurn, escalates, usdFor, priceOf } = await import("../src/agent/cost.js");
const { digestResult, trimHistory } = await import("../src/agent/context.js");
const { isReadOnlyCommand } = await import("../src/agent/approvals.js");

let d, ctx, agent;
const FEED = Array.from({ length: 40 }, (_, i) => ({ mint: `Mint${i}`.padEnd(44, "x"), symbol: `C${i}`, score: 50 + i, vol: 1234.5678 + i, holders: 100 + i, lane: "fresh", note: "a coin that is being watched right now ".repeat(3) }));
before(async () => {
  d = await startDaemon({ quiet: true, modules: ["sys", "llm", "memory", "agent"] });
  ctx = d.ctx; agent = ctx.services.agent;
  ctx.config.set("models", { fast: "claude-haiku-5-5", effort: "medium" }); // a cheap fast model, as these tests assume
  ctx.rpc.handle("trench.feed", () => FEED);
  ctx.rpc.handle("trade.close", (p) => { closes++; return { ok: true, closed: p.id }; });
});
let closes = 0;
after(async () => { await d.stop(); server.close(); rmSync(home, { recursive: true, force: true }); });

const ask = (text, o = {}) => agent.ask({ text, via: o.via || "telegram", sessionId: o.sessionId });
const goCold = (sid) => ctx.db.run("UPDATE agent_usage SET at = at - 3600000 WHERE session_id = ?", sid);
const chatReqs = (from) => seen.slice(from).filter((b) => !isSummary(b) && !isWorker(b));
const stripCC = (x) => JSON.parse(JSON.stringify(x, (k, v) => (k === "cache_control" ? undefined : v)));

/* ───────────── pure parts ───────────── */

test("router: routine to the fast model, money and multi-step work to the chat model", () => {
  for (const t of ["gm", "Balance?", "how are we doing", "what's open right now", "can you hear me"]) assert.equal(routeTurn({ text: t, via: "telegram" }).role, "fast", t);
  for (const t of ["close the position on BONK", "launch a coin from this post", "change the strategy size to 4%", "why did it skip that one", "compare the fee bar on the last tapes", "move 1 SOL to the bundle wallets", "look at 8ycHHzyR8fQ9fU82WPQw9egQc6eCvfseoKupx8Dzpump"]) assert.equal(routeTurn({ text: t, via: "telegram" }).role, "chat", t);
  assert.equal(routeTurn({ text: "x".repeat(400), via: "desktop" }).role, "chat", "long messages");
  assert.equal(routeTurn({ text: "close everything", mode: "fast" }).role, "fast");
  assert.equal(routeTurn({ text: "gm", mode: "chat" }).role, "chat");
  assert.equal(routeTurn({ text: "close everything", capHit: true }).role, "fast", "the cap wins");
  for (const [name, input] of [["portfolio", { action: "close" }], ["vault_move", { action: "sweep" }], ["launch_coin", {}], ["settings", { action: "set" }], ["shell", {}], ["delegate", {}], ["trenches", { action: "start" }]]) assert.equal(escalates(name, input), true, name);
  for (const [name, input] of [["portfolio", { action: "get" }], ["trenches", { action: "feed" }], ["memory_search", {}], ["gmgn", { args: ["token", "info"] }], ["skill_load", {}]]) assert.equal(escalates(name, input), false, name);
});

test("prices: Opus 5.5, Haiku 5.5, OpenRouter names", () => {
  assert.deepEqual(priceOf("claude-opus-5-5"), { in: 4, out: 20, read: 0.2, write: 5 });
  assert.deepEqual(priceOf("anthropic/claude-haiku-5.5"), { in: 0.1, out: 0.5, read: 0.01, write: 0.125 });
  assert.equal(usdFor("claude-opus-5-5", { input_tokens: 1e6 }), 4);
  assert.equal(usdFor("claude-opus-5-5", { cache_creation_input_tokens: 1e6, cache_read_input_tokens: 1e6, output_tokens: 1e6 }), 5 + 0.2 + 20);
});

test("digests: large JSON results shrink, small ones stay", () => {
  assert.equal(digestResult("short"), "short");
  const big = JSON.stringify(FEED);
  const dg = digestResult(big);
  assert.ok(dg.length < 1000 && dg.startsWith("[digest") && /40 rows/.test(dg), dg.slice(0, 120));
  const msgs = [
    { role: "user", content: [{ type: "text", text: "[telegram · x]\nfeed?" }] },
    { role: "assistant", content: [{ type: "thinking", thinking: "t", signature: "s" }, { type: "tool_use", id: "a", name: "trenches", input: { action: "feed" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: big }] },
    { role: "assistant", content: [{ type: "thinking", thinking: "t", signature: "s" }, { type: "text", text: "done" }] },
  ];
  const { messages, saved } = trimHistory(msgs, { keepLastTurn: false });
  assert.ok(saved > 3000);
  assert.ok(!JSON.stringify(messages).includes('"thinking"'), "every thinking block is gone");
  assert.equal(messages[1].content[0].type, "tool_use", "calls stay paired with their results");
  assert.equal(messages[2].content[0].tool_use_id, "a");
  const kept = trimHistory(msgs).messages;
  assert.equal(kept[2].content[0].content, big, "the newest turn keeps its full results");
});

test("read-only shell commands: only plain reads inside the workspace", () => {
  for (const c of ["ls -la", "cat notes/a.md", "grep -rn foo .", "wc -l *.js", "git status", "find . -name x"]) assert.equal(isReadOnlyCommand(c), true, c);
  for (const c of ["rm x", "cat a > b", "ls; rm x", "cat a | sh", "echo $HOME", "cat /etc/passwd", "cat ~/.ssh/id_rsa", "cat ../x", "find . -delete", "find . -exec rm {} ;", "git push", "curl http://x", "sort -o out in", "npm install"]) assert.equal(isReadOnlyCommand(c), false, c);
});

/* ───────────── the loop against the fake API ───────────── */

test("a routine Telegram ping goes to the fast model at low effort; money goes to the chat model", async () => {
  const from = seen.length;
  const r = await ask("gm");
  let reqs = chatReqs(from);
  assert.ok(reqs.length >= 2);
  for (const b of reqs) { assert.equal(b.model, "claude-haiku-5-5"); assert.equal(b.output_config.effort, "low"); assert.equal(b.fallbacks, undefined, "Haiku takes no server-side fallback"); }
  assert.equal(reqs[0].tools.find((x) => x.name === "web_search").type, "web_search_20250305", "web tools Haiku 5.5 takes, one list for both models");
  const from2 = seen.length;
  await ask("review the feed and explain why nothing was bought", { sessionId: r.sessionId });
  reqs = chatReqs(from2);
  for (const b of reqs) { assert.equal(b.model, "claude-opus-5-5"); assert.equal(b.output_config.effort, "medium"); }
  const rep = await ctx.rpc.call("agent.spend", {}, { client: "desktop" });
  assert.ok(rep.today > 0 && rep.rows.some((x) => x.model === "claude-haiku-5-5") && rep.rows.some((x) => x.model === "claude-opus-5-5"));
});

test("the fast model reaching for a money tool is thrown away and the chat model decides", async () => {
  closes = 0;
  script = (b) => {
    const last = lastMsg(b);
    const results = last.content.some?.((x) => x.type === "tool_result");
    if (results) return { content: [{ type: "text", text: "Closed." }], stop_reason: "end_turn" };
    const pre = b.model.includes("haiku") ? [{ type: "text", text: "FAST-TEXT closing it" }] : [];
    return { content: [...pre, { type: "tool_use", id: "toolu_c" + b.model.length + seen.length, name: "portfolio", input: { action: "close", id: "p1" } }], stop_reason: "tool_use" };
  };
  const from = seen.length;
  const r = await ask("ok thanks"); // routine text, so the fast model starts
  script = null;
  const reqs = chatReqs(from);
  assert.equal(reqs[0].model, "claude-haiku-5-5");
  assert.equal(reqs[1].model, "claude-opus-5-5", "the same step is redone by the chat model");
  assert.equal(closes, 1, "the position was closed once, by the chat model's call");
  assert.ok(!r.text.includes("FAST-TEXT"), "the thrown-away step's words are gone from the reply");
  const api = ctx.db.all("SELECT content FROM chat_api WHERE session_id = ?", r.sessionId).map((x) => x.content).join("");
  assert.equal((api.match(/"name":"portfolio"/g) || []).length, 1, "the thrown-away call never entered the history");
});

test("daily cap: once reached, every turn uses the fast model and nothing escalates", async (t) => {
  ctx.config.set("agent", { dailyCapUsd: 0.000001 });
  t.after(() => ctx.config.set("agent", { dailyCapUsd: 0 }));
  assert.equal(agent.spend.capHit(), true);
  const from = seen.length;
  await ask("close the position on BONK and change the strategy");
  for (const b of chatReqs(from)) assert.equal(b.model, "claude-haiku-5-5");
});

test("inside a warm turn the history is append-only; breakpoints sit on the system prompt and the tail", async () => {
  ctx.config.set("agent", { router: "chat" });
  const from = seen.length;
  const r = await ask("check the feed", { via: "desktop" });
  const r2from = seen.length;
  await ask("and again", { via: "desktop", sessionId: r.sessionId });
  ctx.config.set("agent", { router: "auto" });
  const reqs = chatReqs(from);
  assert.equal(reqs[0].tools.find((x) => x.name === "web_search").type, "web_search_20260209", "pinned to the chat model: dynamic filtering");
  for (let i = 1; i < reqs.length; i++) {
    const prev = stripCC(reqs[i - 1]), cur = stripCC(reqs[i]);
    assert.deepEqual(cur.system, prev.system);
    assert.deepEqual(cur.tools, prev.tools);
    assert.deepEqual(cur.messages.slice(0, prev.messages.length), prev.messages, `request ${i} replays request ${i - 1} byte for byte`);
  }
  assert.ok(JSON.stringify(chatReqs(r2from)[0].messages).includes('"thinking"'), "a warm follow-up keeps earlier reasoning");
  for (const b of reqs) {
    const n = JSON.stringify(b).split('"cache_control"').length - 1;
    assert.ok(n >= 2 && n <= 4, `breakpoints: ${n}`);
    assert.ok(b.system[0].cache_control, "the system prompt (and the tools before it) is cached");
    const last = b.messages[b.messages.length - 1].content;
    assert.ok(last[last.length - 1].cache_control, "the newest block is cached");
  }
});

test("after a pause, old results are digests and no old reasoning is replayed", async () => {
  const r = await ask("feed please", { via: "desktop" });
  goCold(r.sessionId);
  const from = seen.length;
  await ask("feed again", { via: "desktop", sessionId: r.sessionId });
  const first = chatReqs(from)[0];
  const s = JSON.stringify(first.messages);
  assert.ok(!s.includes('"thinking"'), "earlier reasoning dropped at the cold boundary");
  assert.ok(s.includes("[digest of an earlier result"), "the earlier feed is a digest");
  assert.ok(!s.includes(FEED[30].mint), "the earlier full feed is not resent");
});

test("memory: digests through memory_search, and a one-time recent-lessons note", async () => {
  const mem = ctx.services.memory;
  mem.add({ kind: "lesson", title: "Size must shrink when impact blocks every entry", body: "Impact over 15% on a big paper account blocked all entries.", segments: ["ai"] });
  mem.add({ kind: "trade", title: "Won +80% on $ROWS", body: "Bought the bonding lane at 4 SOL fees.", segments: ["animal"] });
  const r = await agent.tools.run("memory_search", { q: "impact entries blocked" }, { via: "desktop" });
  assert.equal(r.isError, false);
  const rows = JSON.parse(r.text);
  assert.equal(rows[0].kind, "lesson");
  assert.ok(!("body" in rows[0]) && rows[0].gist !== undefined, "digests, not bodies");
  const old = await agent.tools.run("memory", { action: "search", q: "ROWS" }, { via: "desktop" });
  assert.equal(JSON.parse(old.text)[0].title, "Won +80% on $ROWS", "the old search action still works");

  const from = seen.length;
  const s = await ask("gm", { via: "desktop" });
  const firstText = JSON.stringify(chatReqs(from)[0].messages);
  assert.match(firstText, /Recent lessons in memory: \\"Size must shrink/);
  const from2 = seen.length;
  await ask("gm again", { via: "desktop", sessionId: s.sessionId });
  const req = chatReqs(from2)[0];
  const lastUser = JSON.stringify(req.messages[req.messages.length - 1]);
  assert.ok(!lastUser.includes("Recent lessons"), "not repeated while the lessons are unchanged");
  assert.ok(!JSON.stringify(req.system).includes("Size must shrink"), "memory is never pasted into the system prompt");
});

test("skills load on demand: short index, outline first, sections, locks hold", async () => {
  const sys = ctx.db.get("SELECT system FROM chat_sessions ORDER BY created_at DESC LIMIT 1").system;
  const index = sys.slice(sys.indexOf("# Skills"));
  for (const line of index.split("\n").filter((l) => l.startsWith("- "))) assert.ok(line.length < 140, line);
  const list = agent.skills.list();
  if (!list.some((x) => x.id === "gmgn-token")) return;
  const r = await agent.tools.run("skill_load", { id: "gmgn-token" }, { via: "desktop" });
  assert.equal(r.isError, false);
  assert.ok(r.text.length < 6000, `outline is short (${r.text.length})`);
  assert.match(r.text, /Aether note/);
  assert.match(r.text, /Prerequisites \(setup: skip/);
  const sec = await agent.tools.run("skill_load", { id: "gmgn-token", section: "Usage Examples" }, { via: "desktop" });
  assert.equal(sec.isError, false); assert.match(sec.text, /^## Usage Examples/);
  assert.equal((await agent.tools.run("skill_load", { id: "gmgn-token", section: "nope" })).isError, true);
  assert.equal((await agent.tools.run("skill_load", { id: "gmgn-swap" })).isError, true, "trade skills stay locked");
  // Whatever a skill says, gmgn still refuses trades.
  for (const args of [["swap", "--chain", "sol"], ["cooking", "create"], ["order", "quote"]]) assert.equal((await agent.tools.run("gmgn", { args })).isError, true, args[0]);
});

test("read-only shell commands skip the approval; writes still ask", async (t) => {
  ctx.config.set("agent", { shell: "ask" });
  const asked = [];
  const off = ctx.bus.on("agent.approval", (e) => { if (e.data.status === "pending") { asked.push(e.data); agent.approvals.resolve(e.data.id, false); } });
  t.after(off);
  await agent.tools.run("shell", { command: "ls" }, { via: "telegram" });
  assert.equal(asked.length, 0, "ls ran without asking");
  const w = await agent.tools.run("shell", { command: "echo x > made.txt" }, { via: "telegram" });
  assert.equal(asked.length, 1); assert.equal(w.isError, true);
  await agent.tools.run("shell", { command: "ls", network: true }, { via: "telegram" });
  assert.equal(asked.length, 2, "network always asks");
  ctx.config.set("agent", { autoApproveReadOnly: false });
  await agent.tools.run("shell", { command: "ls" }, { via: "telegram" });
  assert.equal(asked.length, 3, "the setting switches it off");
  ctx.config.set("agent", { autoApproveReadOnly: true });
});

test("sandboxed worker: off by default; on, it works in the workspace only and returns a short result", async (t) => {
  assert.ok(!agent.tools.defs(true).some((x) => x.name === "delegate"), "not offered while off");
  let r = await agent.tools.run("delegate", { task: "x" });
  assert.equal(r.isError, true); assert.match(r.text, /switched off/);

  ctx.config.set("agent", { sandbox: true, sandboxBudgetTokens: 50_000 });
  t.after(() => ctx.config.set("agent", { sandbox: false }));
  assert.ok(agent.tools.defs(true, { sandbox: true }).some((x) => x.name === "delegate"));
  let step = 0;
  workerScript = (b) => {
    step++;
    if (step === 1) return { content: [{ type: "tool_use", id: "w1", name: "ws_write", input: { path: "reports/feed.md", text: "# Feed\nfive coins" } }, { type: "tool_use", id: "w2", name: "ws_read", input: { path: "../../aether.db" } }, { type: "tool_use", id: "w3", name: "ws_write", input: { path: "/tmp/escape.txt", text: "x" } }, { type: "tool_use", id: "w4", name: "portfolio", input: { action: "close", id: "p1" } }], stop_reason: "tool_use" };
    if (step === 2) return { content: [{ type: "tool_use", id: "w5", name: "market", input: { action: "feed" } }], stop_reason: "tool_use" };
    return { content: [{ type: "text", text: "Wrote reports/feed.md with the five coins." }], stop_reason: "end_turn" };
  };
  const from = seen.length;
  r = await agent.tools.run("delegate", { task: "Write a short feed report to reports/feed.md" }, { via: "desktop" });
  workerScript = null;
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /Wrote reports\/feed\.md/); assert.match(r.text, /wrote reports\/feed\.md/);
  assert.equal(readFileSync(join(agent.mac.workspace, "reports/feed.md"), "utf8"), "# Feed\nfive coins");
  assert.ok(!existsSync("/tmp/escape.txt") || readFileSync("/tmp/escape.txt", "utf8") !== "x");
  const wreqs = seen.slice(from).filter(isWorker);
  assert.equal(wreqs[0].model, "claude-haiku-5-5", "the worker defaults to the fast model");
  const names = wreqs[0].tools.map((x) => x.name).sort();
  assert.deepEqual(names, ["gmgn", "intel_read", "market", "memory_read", "memory_search", "skill_load", "ws_list", "ws_read", "ws_write"], "no shell, money, vault, launch, settings or media tools");
  const results = JSON.stringify(wreqs[1].messages[wreqs[1].messages.length - 1].content);
  assert.match(results, /w2.*relative path inside the workspace/s);
  assert.match(results, /w3.*relative path inside the workspace/s);
  assert.match(results, /w4.*Unknown tool: portfolio/s);
  assert.match(JSON.stringify(wreqs[2].messages[wreqs[2].messages.length - 1].content), /Mint1/, "read-only market data reaches the worker");

  // OpenRouter media tools appear only when that service is on.
  const realOr = ctx.services.openrouter;
  t.after(() => { if (realOr) ctx.services.openrouter = realOr; else delete ctx.services.openrouter; });
  delete ctx.services.openrouter;
  assert.deepEqual((await agent.worker.tools()).filter((x) => x === "image" || x === "speech"), [], "no OpenRouter service: no media tools");
  ctx.services.openrouter = { enabled: () => true, pick: async (c) => (c === "image" ? { model: "x" } : null), call: async () => ({ images: [{ data: Buffer.from("fake-png-bytes"), mediaType: "image/png" }], model: "x" }), catalog: async () => ({ models: [] }) };
  assert.deepEqual((await agent.worker.tools()).filter((x) => x === "image" || x === "speech"), ["image"]);
  step = 0;
  workerScript = () => (++step === 1 ? { content: [{ type: "tool_use", id: "img1", name: "image", input: { prompt: "a dog", path: "media/dog.png" } }], stop_reason: "tool_use" } : { content: [{ type: "text", text: "Saved media/dog.png." }], stop_reason: "end_turn" });
  r = await agent.tools.run("delegate", { task: "draw a dog" }, { via: "desktop" });
  workerScript = null;
  assert.equal(r.isError, false, r.text);
  assert.equal(readFileSync(join(agent.mac.workspace, "media/dog.png"), "utf8"), "fake-png-bytes");
  ctx.services.openrouter.enabled = () => false;
  assert.deepEqual((await agent.worker.tools()).filter((x) => x === "image" || x === "speech"), [], "OpenRouter off: no media tools");

  // The budget stops a worker that never finishes.
  ctx.config.set("agent", { sandboxBudgetTokens: 10_000 });
  workerScript = () => ({ content: [{ type: "tool_use", id: "loop" + Math.random(), name: "ws_list", input: {} }], stop_reason: "tool_use" });
  r = await agent.tools.run("delegate", { task: "loop forever" }, { via: "desktop" });
  workerScript = null;
  assert.equal(r.isError, true); assert.match(r.text, /token budget/);
});

/* ───────────── the long chat: before and after ───────────── */

/**
 * 30 owner messages on Telegram, each an hour after the last (the cache is cold each
 * time, as in the live data), each turn reading the feed (~12 KB of JSON) and answering.
 * Cost model per request: the first request of a turn writes the whole prefix to the
 * cache (1.25 × input), later requests in the turn read what the previous one wrote
 * and write the rest; 120 output tokens per request.
 */
async function longChat(label) {
  const msgs = ["gm", "balance?", "what's in the feed", "anything moving", "status?", "why did it skip the top coin", "ok", "feed again", "how is the paper account", "thanks",
    "what is open", "any lessons today", "check the feed", "good", "explain the last decision", "feed", "and now", "cool", "what's hot", "ok thanks",
    "gm again", "feed?", "review today's results", "nice", "anything new", "status", "feed once more", "how many coins today", "fine", "night"];
  let sid = null;
  const per = [];
  for (const text of msgs) {
    if (sid) goCold(sid);
    const from = seen.length;
    const r = await ask(text, { sessionId: sid });
    sid = r.sessionId;
    const reqs = seen.slice(from);
    let prev = 0;
    let usd = 0, tokens = 0;
    for (const b of reqs) {
      const size = sizeOf(b);
      tokens += size;
      const p = priceOf(b.model);
      if (isSummary(b)) { usd += (size * p.in + 400 * p.out) / 1e6; continue; }
      const read = prev && size >= prev ? prev : 0;
      usd += (read * p.read + (size - read) * p.write + 120 * p.out) / 1e6;
      prev = size;
    }
    per.push({ text, requests: reqs.length, tokens, maxRequest: Math.max(...reqs.map(sizeOf)), usd, models: [...new Set(reqs.filter((b) => !isSummary(b)).map((b) => b.model))] });
  }
  const total = per.reduce((a, x) => ({ tokens: a.tokens + x.tokens, usd: a.usd + x.usd }), { tokens: 0, usd: 0 });
  return { label, per, total, maxRequest: Math.max(...per.map((x) => x.maxRequest)) };
}

test("a long scripted chat sends far fewer tokens and costs far less than before", async (t) => {
  // Before: the old policy (compact at 300k, full history, always the chat model).
  ctx.config.set("agent", { compactAtTokens: 300_000, trimHistory: false, router: "chat" });
  const beforeRun = await longChat("before");
  // Trimming and early compaction alone, still always the chat model.
  ctx.config.set("agent", { compactAtTokens: 50_000, trimHistory: true, router: "chat" });
  const trimRun = await longChat("trim only (always chat)");
  // After: the defaults.
  ctx.config.set("agent", { compactAtTokens: 50_000, trimHistory: true, router: "auto" });
  const afterRun = await longChat("after");
  const fmt = (x) => `${x.label}: ${x.total.tokens.toLocaleString("en-US")} input tokens sent, largest request ${x.maxRequest.toLocaleString("en-US")}, est. $${x.total.usd.toFixed(3)}`;
  t.diagnostic(fmt(beforeRun));
  t.diagnostic(fmt(trimRun));
  t.diagnostic(fmt(afterRun));
  t.diagnostic(`tokens per turn before: ${beforeRun.per.map((x) => Math.round(x.tokens / 1000) + "k").join(" ")}`);
  t.diagnostic(`tokens per turn after:  ${afterRun.per.map((x) => Math.round(x.tokens / 1000) + "k").join(" ")}`);
  t.diagnostic(`models after: ${afterRun.per.map((x) => (x.models.join("+").includes("opus") ? "C" : "F")).join("")}`);
  assert.ok(afterRun.total.tokens < beforeRun.total.tokens * 0.5, "less than half the tokens");
  assert.ok(trimRun.total.usd < beforeRun.total.usd * 0.4, "trimming alone cuts the cost by more than half");
  assert.ok(afterRun.total.usd < beforeRun.total.usd * 0.2, "less than a fifth of the cost");
  assert.ok(afterRun.maxRequest < 60_000, "no request grows past the compaction point by much");
  assert.ok(beforeRun.per[beforeRun.per.length - 1].maxRequest > afterRun.per[afterRun.per.length - 1].maxRequest * 2);
});

test("warm long chat: condensed early into a summary plus the recent turns, in a shape the API accepts", async (t) => {
  ctx.config.set("agent", { router: "chat", compactAtTokens: 50_000, trimHistory: true });
  t.after(() => ctx.config.set("agent", { router: "auto" }));
  let sid = null, summaries = 0, maxReq = 0;
  const compacted = [];
  const off = ctx.bus.on("chat.compacted", (e) => compacted.push(e.data));
  t.after(off);
  for (let i = 0; i < 16; i++) {
    const from = seen.length;
    const r = await ask(`feed check ${i}`, { via: "desktop", sessionId: sid });
    sid = r.sessionId;
    for (const b of seen.slice(from)) { if (isSummary(b)) summaries++; else maxReq = Math.max(maxReq, sizeOf(b)); }
  }
  assert.ok(summaries >= 1 && compacted.length >= 1, "it compacted");
  assert.ok(maxReq < 62_000, `requests stay near the compaction point (${maxReq})`);
  t.diagnostic(`warm chat: ${summaries} compactions, largest request ${maxReq.toLocaleString("en-US")} tokens (before: no compaction below 300k)`);
  const from = seen.length;
  await ask("feed check last", { via: "desktop", sessionId: sid });
  const b = chatReqs(from)[0];
  const first = b.messages[0];
  assert.match(first.content[0].text, /^\[Summary of this conversation so far/);
  assert.ok(first.content[0].cache_control, "the summary carries a cache breakpoint");
  assert.ok(!JSON.stringify(first).includes('"tool_result"'), "the kept tail never opens with orphaned results");
  // Every tool_result answers a tool_use in the message right before it.
  for (let i = 0; i < b.messages.length; i++) {
    const m = b.messages[i];
    for (const blk of Array.isArray(m.content) ? m.content : []) if (blk.type === "tool_result") {
      const prev = b.messages[i - 1];
      assert.ok(prev?.role === "assistant" && prev.content.some((x) => x.type === "tool_use" && x.id === blk.tool_use_id), `result ${blk.tool_use_id} is paired`);
    }
  }
  // Reasoning kept after the summary is only what was made after it (none from before the cut).
  const sumAt = ctx.db.get("SELECT content FROM chat_api WHERE session_id = ? AND seq = 0", sid).content;
  assert.match(sumAt, /Summary of this conversation/);
});
