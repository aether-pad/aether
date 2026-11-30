/**
 * The OpenRouter capability router against a fake openrouter.ai: nothing happens while
 * the switch is off, free models come first, every call switches model on failure and
 * stops after three tries, and the request shapes match OpenRouter's docs.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOpenRouter, rank, priceOf, capabilitiesOf } from "../src/llm/openrouter.js";

/** Catalog entries shaped like GET /api/v1/models?output_modalities=all (trimmed). */
const M = (id, out, price, extra = {}) => ({
  id, name: id, created: 1790000000, context_length: 128000,
  architecture: { input_modalities: out === "transcription" ? ["audio"] : ["text"], output_modalities: out === "music" ? ["text", "audio"] : [out] },
  pricing: typeof price === "object" ? price : { prompt: String(price), completion: String(price) },
  endpoints: out === "speech" ? ["/api/v1/audio/speech"] : out === "transcription" ? ["/api/v1/audio/transcriptions"] : out === "image" ? ["/api/v1/images"] : ["/api/v1/chat/completions", "/api/v1/messages"],
  ...extra,
});
const CATALOG = [
  M("paid/cheap-chat", "text", 0.0000001),
  M("paid/dear-chat", "text", 0.00002),
  M("free/small-chat:free", "text", 0, { context_length: 32000 }),
  M("free/big-chat:free", "text", 0, { context_length: 256000 }),
  M("google/lyria-music", "music", 0), // zero token prices, but a music model: never a text pick
  M("openrouter/auto", "text", -1),
  M("old/expired:free", "text", 0, { expiration_date: "2020-01-01" }),
  M("heygen/heygen-voice-1-turbo:free", "speech", 0, { supported_voices: ["nadine", "tabitha"] }),
  M("hexgrad/kokoro-82m", "speech", { prompt: "0.00000062", completion: "0" }, { supported_voices: ["af_bella", "af_heart"] }),
  M("elevenlabs/eleven-flash-v2.5", "speech", { prompt: "0.00004", completion: "0" }, { supported_voices: ["george", "sarah"] }),
  M("openai/whisper-large-v3-turbo", "transcription", { prompt: "0.00000333", completion: "0" }),
  M("openai/whisper-1", "transcription", { prompt: "0.0001", completion: "0" }),
  M("recraft/recraft-v4.1-flash-v2:free", "image", { prompt: "0", completion: "0", image_output: "0" }),
  M("tencent/hy-image", "image", { prompt: "0", completion: "0", image_output: "0.0000032" }),
];

function rig({ enabled = true, key = "sk-or-test", config = {}, home = null } = {}) {
  const store = { openrouter: {} };
  const defaults = {};
  const cfg = {
    define(ns, d) { defaults[ns] = { ...(defaults[ns] || {}), ...d }; return cfg.get(ns); },
    get: (ns) => ({ ...(defaults[ns] || {}), ...(store[ns] || {}) }),
    set(ns, p) { store[ns] = { ...(store[ns] || {}), ...p }; return cfg.get(ns); },
  };
  const keys = { getKey: async (n) => (n === "openrouter" ? key : null), hasKey: async (n) => n === "openrouter" && !!key };
  const requests = [];
  let script = []; // per-request answers for POSTs, in order
  let catalogFetches = 0;
  async function fetchFn(url, init = {}) {
    assert.ok(url.startsWith("https://openrouter.ai/api/v1/"), "only openrouter.ai: " + url);
    if (url.endsWith("/models?output_modalities=all")) { catalogFetches++; return { ok: true, status: 200, json: async () => ({ data: CATALOG }) }; }
    const body = JSON.parse(init.body);
    requests.push({ path: url.slice("https://openrouter.ai/api/v1".length), body, headers: init.headers });
    const next = script.shift() || { status: 500 };
    if (next.status !== 200) return { ok: false, status: next.status, json: async () => ({ error: { code: next.status, message: next.message || "upstream error" } }) };
    return { ok: true, status: 200, headers: { get: (h) => (h === "content-type" ? next.type || "application/json" : null) }, json: async () => next.json, arrayBuffer: async () => { const b = next.bytes || Buffer.alloc(0); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length); } };
  }
  const log = { warn() {}, info() {} };
  const or = createOpenRouter({ config: cfg, keys, log, fetchFn, paths: home ? { home } : null });
  cfg.set("openrouter", { enabled, ...config });
  return { or, cfg, requests, setScript: (s) => { script = s; }, catalogFetches: () => catalogFetches };
}
const okText = (t) => ({ status: 200, json: { choices: [{ message: { role: "assistant", content: t } }], usage: { prompt_tokens: 3, completion_tokens: 1 } } });

test("catalog reading: capabilities and prices", () => {
  assert.deepEqual(capabilitiesOf(CATALOG.find((m) => m.id === "google/lyria-music")), [], "music is not text");
  assert.deepEqual(capabilitiesOf(CATALOG[0]), ["text"]);
  assert.equal(priceOf(CATALOG.find((m) => m.id === "openrouter/auto")), null, "dynamic routers have no price");
  const text = rank(CATALOG, "text").map((m) => m.id);
  assert.deepEqual(text, ["free/big-chat:free", "free/small-chat:free", "paid/cheap-chat", "paid/dear-chat"], "free first (bigger context first), then cheapest; no expired, dynamic or music models");
  assert.deepEqual(rank(CATALOG, "text", { freeOnly: true }).map((m) => m.id), ["free/big-chat:free", "free/small-chat:free"]);
  assert.equal(rank(CATALOG, "text", { pinned: "paid/dear-chat" })[0].id, "paid/dear-chat", "a pinned model goes first");
  assert.deepEqual(rank(CATALOG, "speech").map((m) => m.id), ["heygen/heygen-voice-1-turbo:free", "hexgrad/kokoro-82m", "elevenlabs/eleven-flash-v2.5"]);
  assert.equal(rank(CATALOG, "transcription")[0].id, "openai/whisper-large-v3-turbo");
  assert.equal(rank(CATALOG, "image")[0].id, "recraft/recraft-v4.1-flash-v2:free");
});

test("switched off: no request of any kind, and calls say why", async () => {
  const r = rig({ enabled: false });
  assert.equal(r.or.enabled(), false);
  assert.equal(await r.or.pick("text"), null);
  assert.deepEqual((await r.or.catalog()).models, []);
  await assert.rejects(r.or.call("text", { user: "hi" }), { code: "E_OFF" });
  assert.equal(r.catalogFetches(), 0, "not even the free model list");
  assert.equal(r.requests.length, 0);
});

test("no key: a clear error, nothing sent", async () => {
  const r = rig({ key: null });
  await assert.rejects(r.or.call("text", { user: "hi" }), { code: "E_NO_KEY" });
  assert.equal(r.requests.length, 0);
});

test("text: the chat completions shape, free model first", async () => {
  const r = rig();
  r.setScript([okText("ready")]);
  const out = await r.or.call("text", { system: "Be brief.", user: "say ready", maxTokens: 20 });
  assert.equal(out.text, "ready");
  assert.equal(out.model, "free/big-chat:free");
  assert.equal(out.free, true);
  const q = r.requests[0];
  assert.equal(q.path, "/chat/completions");
  assert.deepEqual(q.body, { model: "free/big-chat:free", messages: [{ role: "system", content: "Be brief." }, { role: "user", content: "say ready" }], max_tokens: 20 });
  assert.equal(q.headers.authorization, "Bearer sk-or-test");
  assert.deepEqual((await r.or.pick("text")).model, "free/big-chat:free");
});

test("failures switch model, three tries at most, then one clear error", async () => {
  const r = rig();
  r.setScript([{ status: 503 }, { status: 429, message: "rate limited" }, okText("third time")]);
  const out = await r.or.call("text", { user: "x" });
  assert.equal(out.text, "third time");
  assert.equal(out.tries, 3);
  assert.deepEqual(r.requests.map((q) => q.body.model), ["free/big-chat:free", "free/small-chat:free", "paid/cheap-chat"]);

  const r2 = rig();
  r2.setScript([{ status: 500 }, { status: 500 }, { status: 500 }, okText("never asked")]);
  const err = await r2.or.call("text", { user: "x" }).catch((e) => e);
  assert.equal(err.code, "E_FAILED");
  assert.equal(err.attempts.length, 3);
  assert.equal(r2.requests.length, 3, "a fourth model is never tried");
  assert.match(err.message, /^OpenRouter text failed after 3 tries \(free\/big-chat:free: 500 upstream error; /);
});

test("a bad key stops at once; no credit leaves only free models", async () => {
  const r = rig();
  r.setScript([{ status: 401, message: "No auth credentials found" }]);
  await assert.rejects(r.or.call("text", { user: "x" }), { code: "E_FAILED" });
  assert.equal(r.requests.length, 1);

  const r2 = rig({ config: { text: "paid/dear-chat" } });
  r2.setScript([{ status: 402, message: "Insufficient credits" }, okText("free answer")]);
  const out = await r2.or.call("text", { user: "x" });
  assert.equal(out.model, "free/big-chat:free", "after a 402 the next try is a free model");
});

test("a model that just failed goes to the back for the next call", async () => {
  const r = rig();
  r.setScript([{ status: 500 }, okText("ok")]);
  await r.or.call("text", { user: "x" });
  r.setScript([okText("ok")]);
  const out = await r.or.call("text", { user: "y" });
  assert.equal(out.model, "free/small-chat:free");
});

test("speech: the documented body, a valid voice, mp3 back (pcm for pcm-only models)", async () => {
  const r = rig({ config: { speech: "hexgrad/kokoro-82m" } });
  const mp3 = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(200, 1)]);
  r.setScript([{ status: 200, type: "audio/mpeg", bytes: mp3 }]);
  const out = await r.or.call("speech", { text: "Hello there.", voice: "not-a-kokoro-voice" });
  assert.equal(r.requests[0].path, "/audio/speech");
  assert.deepEqual(r.requests[0].body, { model: "hexgrad/kokoro-82m", input: "Hello there.", response_format: "mp3", voice: "af_bella" });
  assert.equal(out.format, "mp3");
  assert.equal(out.audio.length, mp3.length);

  const r2 = rig();
  r2.setScript([{ status: 200, type: "audio/pcm", bytes: Buffer.alloc(4800) }]);
  const pcm = await r2.or.call("speech", { text: "Hi.", voice: "tabitha" });
  assert.equal(r2.requests[0].body.model, "heygen/heygen-voice-1-turbo:free");
  assert.equal(r2.requests[0].body.response_format, "pcm", "HeyGen only returns pcm");
  assert.equal(r2.requests[0].body.voice, "tabitha");
  assert.equal(pcm.format, "pcm");
  assert.equal(pcm.sampleRate, 24000);
});

test("transcription: base64 audio in input_audio, text back", async () => {
  const r = rig();
  r.setScript([{ status: 200, json: { text: " hello world ", usage: { seconds: 1 } } }]);
  const wav = Buffer.from("RIFF....WAVEfmt fake");
  const out = await r.or.call("transcription", { audio: wav, format: "wav", language: "en" });
  assert.equal(out.text, "hello world");
  assert.deepEqual(r.requests[0].body, { model: "openai/whisper-large-v3-turbo", input_audio: { data: wav.toString("base64"), format: "wav" }, language: "en", response_format: "verbose_json" });
  assert.equal(r.requests[0].path, "/audio/transcriptions");
});

test("transcription: a vocabulary prompt goes in provider options, confidence comes back, a 400 to the extras retries plain", async () => {
  const r = rig();
  r.setScript([{ status: 200, json: { text: "buy BONK", confidence: 0.91 } }]);
  const wav = Buffer.from("RIFF....WAVEfmt fake");
  const out = await r.or.call("transcription", { audio: wav, format: "wav", prompt: "V, SOL, BONK." });
  assert.equal(out.confidence, 0.91);
  assert.equal(r.requests[0].body.provider.options.groq.prompt, "V, SOL, BONK.");
  assert.equal(r.requests[0].body.prompt, undefined, "no top-level prompt: the API has none");
  r.setScript([{ status: 400, message: "unknown field" }, { status: 200, json: { text: "ok" } }]);
  const n = r.requests.length;
  const out2 = await r.or.call("transcription", { audio: wav, format: "wav", prompt: "x" });
  assert.equal(out2.text, "ok");
  assert.equal(r.requests.length - n, 2);
  assert.equal(r.requests[n + 1].body.model, r.requests[n].body.model, "the same model, asked plainly");
  assert.equal(r.requests[n + 1].body.response_format, undefined);
});

test("speech: style instructions are sent, and dropped for a model that refuses them", async () => {
  const r = rig();
  const mp3 = Buffer.alloc(200, 1);
  r.setScript([{ status: 400, message: "instructions not supported" }, { status: 200, bytes: mp3, type: "audio/mpeg" }]);
  const out = await r.or.call("speech", { text: "hi there", instructions: "warm and relaxed" });
  assert.equal(out.audio.length, 200);
  const bodies = r.requests.filter((q) => q.path === "/audio/speech").map((q) => q.body);
  assert.equal(bodies[0].instructions, "warm and relaxed");
  assert.equal(bodies[1]?.instructions, undefined);
});

test("rank: preferred models go first only among the same price", async () => {
  const { rank } = await import("../src/llm/openrouter.js");
  const m = (id, p) => ({ id, architecture: { input_modalities: ["audio"], output_modalities: ["transcription"] }, pricing: { prompt: String(p) } });
  const list = [m("a/cheap", 0.000003), m("b/good", 0.0000033), m("c/best", 0.0000033), m("d/pricey", 0.0001)];
  const ids = rank(list, "transcription", { prefer: ["d/pricey", "c/best"] }).map((x) => x.id);
  assert.deepEqual(ids, ["a/cheap", "c/best", "b/good", "d/pricey"], "price first; preference breaks ties within a price");
});

test("image: b64_json back as bytes", async () => {
  const r = rig();
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  r.setScript([{ status: 200, json: { created: 1, data: [{ b64_json: png.toString("base64"), media_type: "image/png" }] } }]);
  const out = await r.or.call("image", { prompt: "a poodle astronaut", aspectRatio: "1:1" });
  assert.deepEqual(r.requests[0].body, { model: "recraft/recraft-v4.1-flash-v2:free", prompt: "a poodle astronaut", aspect_ratio: "1:1" });
  assert.deepEqual(out.images[0].data, png);
  assert.equal(out.images[0].mediaType, "image/png");
});

test("bad input is not retried on other models", async () => {
  const r = rig();
  await assert.rejects(r.or.call("speech", { text: "  " }), { code: "E_FAILED" });
  assert.equal(r.requests.length, 0);
  await assert.rejects(r.or.call("nonsense", {}), { code: "E_BAD_REQUEST" });
});

test("the model list is cached in memory and on disk", async () => {
  const home = mkdtempSync(join(tmpdir(), "aether-or-"));
  try {
    const r = rig({ home });
    await r.or.catalog(); await r.or.catalog(); await r.or.pick("speech");
    assert.equal(r.catalogFetches(), 1);
    assert.ok(existsSync(join(home, "cache", "openrouter-models.json")));
    const again = rig({ home });
    await again.or.pick("image");
    assert.equal(again.catalogFetches(), 0, "a fresh start reads the cache");
    await again.or.catalog({ refresh: true });
    assert.equal(again.catalogFetches(), 1);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("the daemon publishes ctx.services.openrouter, off by default, with its settings", async () => {
  const home = mkdtempSync(join(tmpdir(), "aether-ord-"));
  process.env.AETHER_HOME = home;
  process.env.AETHER_KEYCHAIN = "memory";
  try {
    const { startDaemon } = await import("../src/daemon.js");
    const d = await startDaemon({ quiet: true, modules: ["sys", "llm"] });
    try {
      const s = d.ctx.services.openrouter;
      for (const f of ["enabled", "pick", "call", "catalog"]) assert.equal(typeof s[f], "function", f);
      assert.equal(s.enabled(), false);
      assert.equal(d.ctx.config.get("openrouter").enabled, false);
      if (typeof d.ctx.config.schema === "function") {
        const sch = d.ctx.config.schema().find((x) => x.ns === "openrouter");
        assert.ok(sch, "described for Settings");
        assert.deepEqual(sch.fields.map((f) => f.key), ["enabled", "freeOnly", "text", "speech", "transcription", "image", "catalogHours"]);
      }
      const st = await d.ctx.rpc.call("openrouter.status", {}, { client: "desktop" });
      assert.equal(st.enabled, false);
      assert.equal(st.catalog, undefined, "no model list while off");
    } finally { await d.stop(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
});
