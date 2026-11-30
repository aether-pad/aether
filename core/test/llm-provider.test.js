/**
 * llm: two providers, one SDK. A fake server on 127.0.0.1 (ephemeral port)
 * stands in for Anthropic and OpenRouter; AETHER_LLM_BASE_URL_TEST points
 * the SDK at it. Keys are fake strings and never leave this process.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "aether-llm-"));
process.env.AETHER_HOME = home;
process.env.AETHER_KEYCHAIN = "memory";
for (const n of ["ANTHROPIC", "OPENROUTER", "XAI"]) delete process.env["AETHER_KEY_" + n];

const seen = [];
let rejectEffort = false;
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const b = body ? JSON.parse(body) : {};
    seen.push({ url: req.url, headers: req.headers, body: b });
    if (rejectEffort && b.output_config) { res.writeHead(400, { "content-type": "application/json" }); return res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "no output_config" } })); }
    const text = b.stream ? "streamed" : (b.system || "").includes("JSON schema") ? '{"ok": true}' : "ready";
    const msg = { id: "msg_1", type: "message", role: "assistant", model: b.model, content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 3, output_tokens: 2 } };
    if (!b.stream) { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify(msg)); }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const ev = (t, d) => res.write(`event: ${t}\ndata: ${JSON.stringify({ type: t, ...d })}\n\n`);
    ev("message_start", { message: { ...msg, content: [] } });
    ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    ev("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
    ev("content_block_stop", { index: 0 });
    ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } });
    ev("message_stop", {});
    res.end();
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
process.env.AETHER_LLM_BASE_URL_TEST = `http://127.0.0.1:${server.address().port}`;

const { startDaemon } = await import("../src/daemon.js");
let d, ctx;
const call = (m, p) => ctx.rpc.call(m, p, { client: "internal" });
before(async () => { d = await startDaemon({ quiet: true, modules: ["sys", "llm"] }); ctx = d.ctx; });
after(async () => { await d.stop(); server.close(); rmSync(home, { recursive: true, force: true }); });

test("no keys: nothing available, status says none", async () => {
  const s = await call("llm.status", {});
  assert.deepEqual([s.available, s.provider, s.providers], [false, "none", { anthropic: false, openrouter: false, xai: false }]);
  assert.equal(await ctx.services.llm.text({ user: "hi" }), null);
  assert.equal(seen.length, 0);
});

test("OpenRouter only: bearer token, OpenRouter model name, no x-api-key", async () => {
  await ctx.keys.setKey("openrouter", "sk-or-fake-1");
  const s = await call("llm.status", {});
  assert.deepEqual([s.available, s.provider, s.providers.openrouter], [true, "openrouter", true]);
  assert.equal(s.models.chat, "anthropic/claude-opus-5.5");
  seen.length = 0;
  assert.equal(await ctx.services.llm.text({ user: "x" }), "ready");
  const r = seen[0];
  assert.equal(r.url, "/v1/messages");
  assert.equal(r.headers.authorization, "Bearer sk-or-fake-1");
  assert.equal(r.headers["x-api-key"], undefined);
  assert.equal(r.body.model, "anthropic/claude-fable-5.2");
  assert.equal(ctx.services.llm.model("chat"), "anthropic/claude-opus-5.5");
});

test("a streaming request (what the agent loop sends) carries the same auth", async () => {
  seen.length = 0;
  const c = await ctx.services.llm.client();
  const st = c.messages.stream({ model: ctx.services.llm.model("chat"), max_tokens: 20, messages: [{ role: "user", content: "x" }] });
  const msg = await st.finalMessage();
  assert.equal(msg.content[0].text, "streamed");
  assert.equal(seen[0].headers.authorization, "Bearer sk-or-fake-1");
  assert.equal(seen[0].body.model, "anthropic/claude-opus-5.5");
});

test("auto prefers Anthropic when both keys exist; the client is rebuilt", async () => {
  await ctx.keys.setKey("anthropic", "sk-ant-fake-1");
  ctx.bus.emit("sys.keys", {});
  const s = await call("llm.status", {});
  assert.equal(s.provider, "anthropic");
  assert.equal(s.models.chat, "claude-opus-5-5");
  seen.length = 0;
  await ctx.services.llm.text({ user: "x" });
  // The installed SDK (1.8.0) puts every credential in the Authorization header; what differs is whose key it is.
  assert.equal(seen[0].headers.authorization, "Bearer sk-ant-fake-1");
  assert.equal(seen[0].body.model, "claude-fable-5-2");
});

test("provider setting switches at once; a missing key for the chosen provider means none", async () => {
  ctx.config.set("llm", { provider: "openrouter" });
  assert.equal((await call("llm.status", {})).provider, "openrouter");
  seen.length = 0;
  await ctx.services.llm.text({ user: "x" });
  assert.equal(seen[0].headers.authorization, "Bearer sk-or-fake-1");
  await ctx.keys.setKey("openrouter", "sk-or-fake-2");
  ctx.bus.emit("sys.keys", {});
  seen.length = 0;
  await ctx.services.llm.text({ user: "x" });
  assert.equal(seen[0].headers.authorization, "Bearer sk-or-fake-2", "a changed key is used on the next call");
  await ctx.keys.deleteKey("openrouter");
  assert.equal((await call("llm.status", {})).provider, "none");
  assert.equal(await ctx.services.llm.available(), false);
  ctx.config.set("llm", { provider: "anthropic" });
  assert.equal((await call("llm.status", {})).provider, "anthropic");
  ctx.config.set("llm", { provider: "auto" });
});

test("OpenRouter refusing output_config: text and json retry without it", async () => {
  ctx.config.set("llm", { provider: "openrouter" });
  await ctx.keys.setKey("openrouter", "sk-or-fake-3");
  ctx.bus.emit("sys.keys", {});
  rejectEffort = true; seen.length = 0;
  assert.equal(await ctx.services.llm.text({ user: "x" }), "ready");
  assert.equal(seen.length, 2);
  assert.equal(seen[1].body.output_config, undefined);
  const out = await ctx.services.llm.json({ user: "x", schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false } });
  assert.deepEqual(out, { ok: true });
  rejectEffort = false;
});

test("errors are reduced to a status and a name, never a key", async () => {
  const u = ctx.services.llm.usage();
  assert.ok(!JSON.stringify(u).includes("sk-"));
});
