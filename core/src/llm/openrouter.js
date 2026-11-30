/**
 * openrouter.js — pick and call an OpenRouter model per capability:
 *
 *   text           POST /api/v1/chat/completions   { model, messages, max_tokens }      → choices[0].message.content
 *   speech         POST /api/v1/audio/speech        { model, input, voice?, instructions?, response_format: "mp3"|"pcm" } → raw audio bytes
 *   transcription  POST /api/v1/audio/transcriptions { model, input_audio: { data: base64, format }, language?, response_format?, provider.options? } → { text, confidence? }
 *
 * Voice extras (docs, 2026-11): speech takes `instructions` (tone and pacing; OpenAI, Gemini and Fish
 * Audio use it, others ignore it). Transcription has no top-level prompt; a vocabulary prompt goes in
 * provider.options.<provider>.prompt, and verbose_json adds a confidence. If a model answers 400 to
 * either extra, the same model is asked once more without it.
 *   image          POST /api/v1/images              { model, prompt, n?, aspect_ratio? }  → { data: [{ b64_json, media_type? }] }
 *
 * Shapes are from OpenRouter's docs (guides/overview/multimodal/tts, …/stt, api-reference images
 * and chat) as of 2026-11. The model catalog is the public GET /api/v1/models?output_modalities=all
 * (no key needed); each model lists its modalities, its endpoints and its pricing.
 *
 * Choice: the owner's pinned model for a capability first (unless "auto"), then free models
 * (all prices zero, usually ":free" ids), then paid ones from cheapest up, unless freeOnly.
 * Every call tries at most three models, then gives up with one clear error. Nothing here
 * runs, not even the catalog download, while openrouter.enabled is off (the default).
 *
 * The key is read from the Keychain per call ("openrouter") and only ever sent to openrouter.ai.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const OPENROUTER_API = "https://openrouter.ai/api/v1";
export const CAPABILITIES = ["text", "speech", "transcription", "image"];
export const OPENROUTER_DEFAULTS = {
  enabled: false,      // master switch: off means no OpenRouter request of any kind from this module
  freeOnly: false,     // never fall through to paid models
  text: "auto",        // a model id to pin, or "auto"
  speech: "auto",
  transcription: "auto",
  image: "auto",
  catalogHours: 6,     // refresh the public model list this often
};
const MAX_ATTEMPTS = 3;
const ENDPOINT = { text: "/chat/completions", speech: "/audio/speech", transcription: "/audio/transcriptions", image: "/images" };
const TIMEOUT = { text: 30_000, speech: 25_000, transcription: 60_000, image: 90_000 };
const LABEL = { text: "text", speech: "voice", transcription: "speech recognition", image: "image" };
// Pricing fields that do not describe the price of a plain call.
const PRICE_SKIP = new Set(["overrides", "input_cache_read", "input_cache_write", "input_cache_write_1h", "input_audio_cache", "web_search", "internal_reasoning"]);
// Speech models that only return pcm (OpenRouter TTS guide: "HeyGen Voice and Gemini TTS return only pcm").
const PCM_ONLY = /^heygen\/|^google\/gemini[^/]*tts/i;

export class OpenRouterError extends Error {
  constructor(code, message, extra = {}) { super(message); this.name = "OpenRouterError"; this.code = code; Object.assign(this, extra); }
}

/** Which of our capabilities a catalog entry serves. */
export function capabilitiesOf(m) {
  const out = m?.architecture?.output_modalities || [];
  const inp = m?.architecture?.input_modalities || [];
  const eps = Array.isArray(m?.endpoints) ? m.endpoints : null;
  const serves = (cap) => !eps || eps.includes("/api/v1" + ENDPOINT[cap]);
  const caps = [];
  // Text means text only out: music and audio-chat models list zero token prices but bill otherwise.
  if (out.length === 1 && out[0] === "text" && inp.includes("text") && serves("text")) caps.push("text");
  if (out.includes("speech") && serves("speech")) caps.push("speech");
  if (out.includes("transcription") && serves("transcription")) caps.push("transcription");
  // Image models also answer on chat completions with other shapes; only /api/v1/images is used here.
  if (out.includes("image") && eps?.includes("/api/v1" + ENDPOINT.image)) caps.push("image");
  return caps;
}

/** Sum of the per-call prices (USD per unit, as strings in the catalog). null for dynamic or unknown prices. */
export function priceOf(m) {
  let sum = 0, seen = false;
  for (const [k, v] of Object.entries(m?.pricing || {})) {
    if (PRICE_SKIP.has(k)) continue;
    const n = Number(v);
    if (!Number.isFinite(n)) continue;
    if (n < 0) return null; // "-1" marks dynamic routers
    sum += n; seen = true;
  }
  return seen ? sum : null;
}
export const isFree = (m) => priceOf(m) === 0;

/**
 * Candidates for a capability, best first: free (bigger context, then newer), then paid by price.
 * `pinned` goes first when set. Models that expired are left out.
 */
export function rank(models, cap, { pinned = "auto", freeOnly = false, now = Date.now(), demoted = new Map(), prefer = [] } = {}) {
  const live = (m) => !m.expiration_date || Date.parse(m.expiration_date) > now;
  const list = models.filter((m) => m?.id && live(m) && capabilitiesOf(m).includes(cap) && priceOf(m) !== null);
  // `prefer`: known-good models first among those at the same price (free, or the same paid price).
  const pref = (m) => { const i = prefer.indexOf(m.id); return i < 0 ? prefer.length : i; };
  const free = list.filter((m) => priceOf(m) === 0).sort((a, b) => pref(a) - pref(b) || (b.context_length || 0) - (a.context_length || 0) || (b.created || 0) - (a.created || 0));
  const tier = (m) => Number(priceOf(m).toPrecision(2)); // prices that differ only past two digits count as the same
  const paid = freeOnly ? [] : list.filter((m) => priceOf(m) > 0).sort((a, b) => tier(a) - tier(b) || pref(a) - pref(b) || priceOf(a) - priceOf(b) || (b.created || 0) - (a.created || 0));
  let ordered = [...free, ...paid];
  // A model that failed in the last few minutes goes to the back, so one dead model does not eat every call.
  const bad = (m) => (demoted.get(m.id) || 0) > now;
  ordered = [...ordered.filter((m) => !bad(m)), ...ordered.filter(bad)];
  if (pinned && pinned !== "auto") {
    const hit = models.find((m) => m.id === pinned);
    ordered = [hit || { id: pinned, pricing: {}, pinnedOnly: true }, ...ordered.filter((m) => m.id !== pinned)];
  }
  return ordered;
}

const short = (s, n = 160) => String(s || "").replace(/\s+/g, " ").trim().slice(0, n);

export function createOpenRouter({ config, keys, log, paths, fetchFn = globalThis.fetch, now = () => Date.now() }) {
  config.define("openrouter", OPENROUTER_DEFAULTS);
  const cfg = () => config.get("openrouter");
  const cacheFile = paths?.home ? join(paths.home, "cache", "openrouter-models.json") : null;
  let cat = null;          // { models, fetchedAt }
  let loading = null;
  const demoted = new Map(); // model id → until
  const usage = { calls: 0, attempts: 0, failed: 0, lastError: null, lastModel: null, lastAt: 0 };

  const enabled = () => !!cfg().enabled;

  function readCache() {
    if (!cacheFile || !existsSync(cacheFile)) return null;
    try { const j = JSON.parse(readFileSync(cacheFile, "utf8")); return Array.isArray(j?.models) ? j : null; } catch { return null; }
  }

  /** The public model list, cached for `catalogHours`. → { models, fetchedAt, stale? } */
  async function catalog({ refresh = false } = {}) {
    if (!enabled()) return { models: [], fetchedAt: 0, off: true };
    const maxAge = Math.max(1, Number(cfg().catalogHours) || 6) * 3600_000;
    if (!cat) cat = readCache();
    if (cat && !refresh && now() - cat.fetchedAt < maxAge) return cat;
    if (loading) return loading;
    loading = (async () => {
      try {
        const res = await fetchFn(`${OPENROUTER_API}/models?output_modalities=all`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const j = await res.json();
        if (!Array.isArray(j?.data)) throw new Error("unexpected answer");
        // Only what ranking and calling need; the full entries are large.
        const models = j.data.map((m) => ({
          id: m.id, name: m.name, created: m.created, context_length: m.context_length, expiration_date: m.expiration_date || null,
          architecture: { input_modalities: m.architecture?.input_modalities || [], output_modalities: m.architecture?.output_modalities || [] },
          pricing: m.pricing || {}, endpoints: Array.isArray(m.endpoints) ? m.endpoints : undefined,
          supported_voices: Array.isArray(m.supported_voices) ? m.supported_voices : [],
        }));
        cat = { models, fetchedAt: now() };
        if (cacheFile) { try { mkdirSync(join(paths.home, "cache"), { recursive: true, mode: 0o700 }); writeFileSync(cacheFile, JSON.stringify(cat), { mode: 0o600 }); } catch {} }
        return cat;
      } catch (e) {
        log?.warn?.("model list:", e.message);
        if (cat) return { ...cat, stale: true };
        throw new OpenRouterError("E_CATALOG", `could not load the OpenRouter model list (${short(e.message, 80)})`);
      } finally { loading = null; }
    })();
    return loading;
  }

  async function candidates(cap, { model, prefer = [] } = {}) {
    if (!CAPABILITIES.includes(cap)) throw new OpenRouterError("E_BAD_REQUEST", `unknown capability ${cap}; one of ${CAPABILITIES.join(", ")}`);
    const c = cfg();
    let models = [];
    try { models = (await catalog()).models; } catch (e) { if (!model && (!c[cap] || c[cap] === "auto")) throw e; }
    const list = rank(models, cap, { pinned: model || c[cap], freeOnly: !!c.freeOnly, now: now(), demoted, prefer });
    // A forced model and the pin are both tried before the automatic order.
    if (model && c[cap] && c[cap] !== "auto" && model !== c[cap]) {
      const pin = models.find((m) => m.id === c[cap]) || { id: c[cap], pricing: {}, pinnedOnly: true };
      return [list[0], pin, ...list.slice(1).filter((m) => m.id !== c[cap])];
    }
    return list;
  }

  /** The model a capability would use now. → { model, free, price, fallbacks } | null */
  async function pick(cap, { prefer } = {}) {
    if (!enabled()) return null;
    const list = await candidates(cap, { prefer });
    if (!list.length) return null;
    const [m, ...rest] = list;
    return { model: m.id, free: priceOf(m) === 0, price: priceOf(m), fallbacks: rest.slice(0, MAX_ATTEMPTS - 1).map((x) => x.id) };
  }

  async function post(path, key, body, { timeoutMs, signal }) {
    const ctl = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
    let res;
    try {
      res = await fetchFn(OPENROUTER_API + path, {
        method: "POST", signal: ctl,
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "x-openrouter-title": "Aether", "x-title": "Aether" },
        body: JSON.stringify(body),
      });
    } catch (e) {
      if (signal?.aborted) throw new OpenRouterError("E_ABORTED", "stopped");
      throw new OpenRouterError("E_NET", e?.name === "TimeoutError" ? "timed out" : "could not reach openrouter.ai");
    }
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try { const j = await res.json(); if (j?.error?.message) msg = `${res.status} ${short(j.error.message, 120)}`; } catch {}
      throw new OpenRouterError("E_HTTP", msg, { status: res.status });
    }
    return res;
  }

  /** One attempt with one model. */
  async function once(cap, m, input, key, signal) {
    const timeoutMs = input.timeoutMs || TIMEOUT[cap];
    if (cap === "text") {
      const messages = input.messages || [...(input.system ? [{ role: "system", content: input.system }] : []), { role: "user", content: String(input.user ?? input.text ?? "") }];
      const res = await post(ENDPOINT.text, key, { model: m.id, messages, max_tokens: input.maxTokens || 1024 }, { timeoutMs, signal });
      const j = await res.json();
      const choice = j?.choices?.[0];
      if (choice?.error) throw new OpenRouterError("E_MODEL", short(choice.error.message || "model error"));
      const text = typeof choice?.message?.content === "string" ? choice.message.content.trim() : "";
      if (!text) throw new OpenRouterError("E_EMPTY", "empty answer");
      return { text, usage: j.usage || null };
    }
    if (cap === "speech") {
      const text = String(input.text || "").trim();
      if (!text) throw new OpenRouterError("E_BAD_REQUEST", "nothing to say");
      const voices = m.supported_voices || [];
      let voice = input.voice || "";
      if (voices.length && !voices.includes(voice)) voice = voices.find((v) => /^en|_en|-en|english/i.test(v)) || voices[0];
      const format = PCM_ONLY.test(m.id) ? "pcm" : (input.format === "pcm" ? "pcm" : "mp3");
      const body = { model: m.id, input: text, response_format: format, ...(voice ? { voice } : {}), ...(input.speed && input.speed !== 1 ? { speed: input.speed } : {}), ...(input.instructions ? { instructions: String(input.instructions).slice(0, 600) } : {}) };
      let res;
      try { res = await post(ENDPOINT.speech, key, body, { timeoutMs, signal }); }
      catch (e) { if (e.status !== 400 || !body.instructions) throw e; delete body.instructions; res = await post(ENDPOINT.speech, key, body, { timeoutMs, signal }); }
      const type = String(res.headers?.get?.("content-type") || "");
      const audio = Buffer.from(await res.arrayBuffer());
      if (audio.length < 64) throw new OpenRouterError("E_EMPTY", "no audio came back");
      if (/json/.test(type)) throw new OpenRouterError("E_MODEL", short(audio.toString("utf8"), 120));
      const pcm = format === "pcm" || /audio\/pcm|audio\/l16/i.test(type);
      // The docs give pcm as 16-bit little-endian; the rate is only documented per model (24 kHz mono for the
      // ones that state it), so a rate in the content type wins and 24 kHz is the fallback.
      const rate = Number(/rate=(\d+)/i.exec(type)?.[1]) || 24000;
      return { audio, format: pcm ? "pcm" : "mp3", contentType: type || (pcm ? "audio/pcm" : "audio/mpeg"), ...(pcm ? { sampleRate: rate, channels: 1 } : {}), voice: voice || null };
    }
    if (cap === "transcription") {
      const audio = Buffer.isBuffer(input.audio) ? input.audio : Buffer.from(input.audio || []);
      if (!audio.length) throw new OpenRouterError("E_BAD_REQUEST", "no audio");
      const plain = { model: m.id, input_audio: { data: audio.toString("base64"), format: input.format || "wav" }, ...(input.language ? { language: input.language } : {}) };
      // Extras: a confidence back, and the vocabulary prompt for the Whisper-style providers.
      const prompt = input.prompt ? String(input.prompt).slice(0, 800) : "";
      const options = prompt ? Object.fromEntries(["openai", "groq", "fireworks", "deepinfra", "together"].map((p) => [p, { prompt }])) : null;
      const extra = { ...plain, response_format: "verbose_json", ...(options ? { provider: { options } } : {}) };
      let res;
      try { res = await post(ENDPOINT.transcription, key, extra, { timeoutMs, signal }); }
      catch (e) { if (e.status !== 400) throw e; res = await post(ENDPOINT.transcription, key, plain, { timeoutMs, signal }); }
      const j = await res.json();
      if (typeof j?.text !== "string") throw new OpenRouterError("E_MODEL", "no transcript came back");
      let confidence = Number(j.confidence);
      if (!Number.isFinite(confidence) && Array.isArray(j.words) && j.words.length) {
        const cs = j.words.map((w) => Number(w?.confidence)).filter(Number.isFinite);
        if (cs.length) confidence = cs.reduce((a, b) => a + b, 0) / cs.length;
      }
      return { text: j.text.trim(), usage: j.usage || null, ...(Number.isFinite(confidence) && confidence >= 0 && confidence <= 1 ? { confidence } : {}) };
    }
    // image
    const prompt = String(input.prompt || "").trim();
    if (!prompt) throw new OpenRouterError("E_BAD_REQUEST", "no prompt");
    const body = { model: m.id, prompt, ...(input.n ? { n: input.n } : {}), ...(input.aspectRatio ? { aspect_ratio: input.aspectRatio } : {}), ...(input.size ? { size: input.size } : {}) };
    const res = await post(ENDPOINT.image, key, body, { timeoutMs, signal });
    const j = await res.json();
    const images = (j?.data || []).filter((d) => typeof d?.b64_json === "string").map((d) => ({ data: Buffer.from(d.b64_json, "base64"), mediaType: d.media_type || "image/png" }));
    if (!images.length) throw new OpenRouterError("E_EMPTY", "no image came back");
    return { images, usage: j.usage || null };
  }

  /**
   * Run a capability, switching model on failure, at most 3 attempts in all.
   *   text          { system?, user | messages, maxTokens? }        → { text, model }
   *   speech        { text, voice?, format?: "mp3" | "pcm", speed?, instructions? } → { audio: Buffer, format, contentType, sampleRate?, model }
   *   transcription { audio: Buffer, format: "wav" | "ogg" | "mp3" | …, language?, prompt? } → { text, confidence?, model }
   *   image         { prompt, aspectRatio?, size?, n? }             → { images: [{ data: Buffer, mediaType }], model }
   * options: { model?: try this id first, prefer?: ids to put first among equal prices, signal?, maxAttempts? (≤ 3) }
   * Throws OpenRouterError: E_OFF (switch off), E_NO_KEY, E_NO_MODEL, E_FAILED (with .attempts), E_ABORTED.
   */
  async function call(cap, input = {}, opts = {}) {
    if (!enabled()) throw new OpenRouterError("E_OFF", "OpenRouter is off (turn it on in Settings → OpenRouter)");
    const key = await keys.getKey("openrouter");
    if (!key) throw new OpenRouterError("E_NO_KEY", "there is no OpenRouter key (add one in Keys)");
    let list = await candidates(cap, { model: opts.model, prefer: opts.prefer || [] });
    if (!list.length) throw new OpenRouterError("E_NO_MODEL", `no ${LABEL[cap]} model is available on OpenRouter${cfg().freeOnly ? " for free" : ""}`);
    const max = Math.max(1, Math.min(MAX_ATTEMPTS, opts.maxAttempts || MAX_ATTEMPTS));
    const attempts = [];
    usage.calls++; usage.lastAt = now();
    for (let i = 0; i < list.length && attempts.length < max; i++) {
      const m = list[i];
      usage.attempts++;
      try {
        const r = await once(cap, m, input, key, opts.signal);
        usage.lastModel = m.id;
        demoted.delete(m.id);
        return { ...r, model: m.id, free: priceOf(m) === 0, tries: attempts.length + 1 };
      } catch (e) {
        if (e.code === "E_ABORTED") throw e;
        attempts.push({ model: m.id, error: short(e.message, 120) });
        demoted.set(m.id, now() + 10 * 60_000);
        log?.warn?.(`${cap} via ${m.id} failed: ${short(e.message, 120)}`);
        if (e.code === "E_BAD_REQUEST") break; // our input, not the model: another model will not help
        if (e.status === 401) break;           // the key is wrong: no model will work
        if (e.status === 402) list = [...list.slice(0, i + 1), ...list.slice(i + 1).filter((x) => priceOf(x) === 0)]; // no credit: free ones only
      }
    }
    usage.failed++;
    const why = attempts.map((a) => `${a.model}: ${a.error}`).join("; ");
    usage.lastError = short(why, 300);
    throw new OpenRouterError("E_FAILED", `OpenRouter ${LABEL[cap]} failed after ${attempts.length} ${attempts.length === 1 ? "try" : "tries"} (${short(why, 300)})`, { attempts });
  }

  async function status() {
    const c = cfg();
    const hasKey = await keys.hasKey("openrouter");
    const out = { enabled: !!c.enabled, hasKey, freeOnly: !!c.freeOnly, usage: { ...usage } };
    if (!c.enabled) return out;
    try {
      const k = await catalog();
      out.catalog = { models: k.models.length, fetchedAt: k.fetchedAt, ...(k.stale ? { stale: true } : {}) };
      out.picks = {};
      for (const cap of CAPABILITIES) out.picks[cap] = await pick(cap).catch(() => null);
    } catch (e) { out.catalogError = e.message; }
    return out;
  }

  /** Top choices per capability, for the Settings drop-downs. */
  async function choices(cap, limit = 30) {
    const list = await candidates(cap).catch(() => []);
    return list.slice(0, limit).map((m) => ({ id: m.id, name: m.name || m.id, free: priceOf(m) === 0, price: priceOf(m), voices: (m.supported_voices || []).slice(0, 50) }));
  }

  return { enabled, catalog, candidates, pick, call, status, choices, usage: () => ({ ...usage }) };
}
