/**
 * llm — the one place Aether talks to a Claude model.
 *
 *   ctx.services.llm.available()                 → is there a key for the provider in use
 *   ctx.services.llm.provider()                  → "anthropic" | "openrouter" | "none"
 *   ctx.services.llm.json({system, user, schema}) → parsed object | null   (fast path, never throws)
 *   ctx.services.llm.text({system, user})         → string | null          (never throws)
 *   ctx.services.llm.client()                     → Anthropic SDK client | null (the chat agent drives its own loop)
 *   ctx.services.llm.model("chat" | "fast")       → model id for the provider in use
 *
 *   ctx.services.openrouter  (openrouter.js) — per-capability router over OpenRouter's catalog,
 *   off until Settings → OpenRouter is switched on:
 *     enabled() · pick(cap) · call(cap, input) · catalog() · candidates(cap) · status()
 *   cap ∈ text | speech | transcription | image
 *
 * Two providers, one SDK. OpenRouter documents an Anthropic Messages compatible
 * endpoint (base https://openrouter.ai/api, the SDK adds /v1/messages), signed
 * with "Authorization: Bearer <key>" instead of "x-api-key". Config llm.provider:
 *   auto        Anthropic when its key is set, else OpenRouter
 *   anthropic   only Anthropic
 *   openrouter  only OpenRouter
 * Keys are read from the Keychain per call and never leave this module except
 * inside the SDK client. Provider errors are reduced to a status and a name.
 */
import Anthropic from "@anthropic-ai/sdk";
import { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";
import { createOpenRouter, CAPABILITIES } from "./openrouter.js";

export const OPENROUTER_BASE = "https://openrouter.ai/api";
export const LLM_DEFAULTS = {
  provider: "auto",
  // OpenRouter names Claude models "anthropic/claude-<name>-<version with dots>". The role names match config "models".
  openrouterModels: { chat: "anthropic/claude-opus-5.5", fast: "anthropic/claude-fable-5.2" },
};

/** Tests only: AETHER_LLM_BASE_URL_TEST points the SDK at a fake server, and only a loopback address is accepted. */
function testBase() {
  const raw = process.env.AETHER_LLM_BASE_URL_TEST;
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) && u.protocol === "http:" ? raw.replace(/\/$/, "") : null;
  } catch { return null; }
}

export async function register(ctx) {
  const { keys, config, rpc, bus } = ctx;
  const log = ctx.log.child("llm");
  config.define("llm", LLM_DEFAULTS);
  let cached = { id: null, client: null };
  const usage = { calls: 0, failed: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, lastError: null, lastAt: 0 };

  // A changed key or provider setting drops the client; the next call builds a fresh one.
  bus?.on?.("sys.keys", () => { cached = { id: null, client: null }; });
  bus?.on?.("config.changed", (e) => { if ((e?.data?.ns ?? e?.ns) === "llm") cached = { id: null, client: null }; });

  /** Which provider is in use right now: "anthropic" | "openrouter" | "none". */
  async function provider() {
    const want = config.get("llm").provider;
    const [a, o] = await Promise.all([keys.hasKey("anthropic"), keys.hasKey("openrouter")]);
    if (want === "anthropic") return a ? "anthropic" : "none";
    if (want === "openrouter") return o ? "openrouter" : "none";
    return a ? "anthropic" : o ? "openrouter" : "none";
  }

  async function client() {
    const p = await provider();
    if (p === "none") return null;
    const key = await keys.getKey(p);
    if (!key) return null;
    const base = testBase();
    const id = `${p}\n${key}\n${base || ""}`;
    if (cached.id !== id) {
      const opts = p === "openrouter"
        ? { apiKey: null, authToken: key, baseURL: base || OPENROUTER_BASE, maxRetries: 2 } // Authorization: Bearer
        : { apiKey: key, maxRetries: 2, ...(base ? { baseURL: base } : {}) };
      cached = { id, client: new Anthropic(opts) };
    }
    return cached.client;
  }

  /** Model id for a role ("chat", "fast") or a literal id, for the provider in use. */
  function model(which = "fast", p) {
    const prov = p || cachedProvider;
    const m = prov === "openrouter" ? { ...config.get("models"), ...(config.get("llm").openrouterModels || {}) } : config.get("models");
    return which === "chat" ? m.chat : which === "fast" ? m.fast : which;
  }
  // Roles are resolved against the provider chosen by the last client() call, kept in step by provider().
  let cachedProvider = "anthropic";
  const resolve = async () => { cachedProvider = (await provider()) === "openrouter" ? "openrouter" : "anthropic"; return cachedProvider; };

  function track(u) {
    usage.calls++; usage.lastAt = Date.now();
    if (!u) return;
    usage.inputTokens += u.input_tokens || 0;
    usage.outputTokens += u.output_tokens || 0;
    usage.cacheReadTokens += u.cache_read_input_tokens || 0;
  }
  function failed(e) {
    usage.failed++;
    // Typed SDK errors only; the message never contains a key or a request header.
    usage.lastError = e instanceof Anthropic.APIError ? `${e.status || "net"} ${e.name}` : String(e?.name || "error");
    log.warn("call failed:", usage.lastError);
  }

  const tryJson = (t) => {
    const m = String(t || "").match(/\{[\s\S]*\}/);
    if (!m) return null;
    try { return JSON.parse(m[0]); } catch { return null; }
  };

  /** Structured output. Returns the parsed object, or null (no key, refusal, timeout, error). */
  async function json({ system, user, schema, model: which = "fast", maxTokens = 1024, timeoutMs = 20000 }) {
    const c = await client();
    if (!c) return null;
    const prov = await resolve();
    try {
      const res = await c.messages.parse({
        model: model(which, prov), max_tokens: maxTokens,
        ...(system ? { system } : {}),
        messages: [{ role: "user", content: user }],
        output_config: { format: jsonSchemaOutputFormat(schema), effort: "low" },
      }, { timeout: timeoutMs, maxRetries: 1 });
      track(res.usage);
      if (res.stop_reason === "refusal" || res.stop_reason === "max_tokens") return null;
      return res.parsed_output ?? null;
    } catch (e) {
      // OpenRouter's page does not list output_config. If it refuses it, ask for JSON in words and parse that.
      if (prov === "openrouter" && e instanceof Anthropic.BadRequestError) {
        try {
          const res = await c.messages.create({
            model: model(which, prov), max_tokens: maxTokens,
            system: `${system ? system + "\n\n" : ""}Answer with one JSON object only, matching this JSON schema. No other text.\n${JSON.stringify(schema)}`,
            messages: [{ role: "user", content: user }],
          }, { timeout: timeoutMs, maxRetries: 1 });
          track(res.usage);
          if (res.stop_reason === "refusal" || res.stop_reason === "max_tokens") return null;
          return tryJson(res.content.filter((b) => b.type === "text").map((b) => b.text).join(""));
        } catch (e2) { failed(e2); return null; }
      }
      failed(e); return null;
    }
  }

  /** Plain text. Returns the text, or null. */
  async function text({ system, user, model: which = "fast", maxTokens = 1024, timeoutMs = 20000, effort = "low" }) {
    const c = await client();
    if (!c) return null;
    const prov = await resolve();
    const send = (withEffort) => c.messages.create({
      model: model(which, prov), max_tokens: maxTokens,
      ...(system ? { system } : {}),
      messages: [{ role: "user", content: user }],
      ...(withEffort ? { output_config: { effort } } : {}),
    }, { timeout: timeoutMs, maxRetries: 1 });
    try {
      let res;
      try { res = await send(true); } catch (e) { if (prov === "openrouter" && e instanceof Anthropic.BadRequestError) res = await send(false); else throw e; }
      track(res.usage);
      if (res.stop_reason === "refusal") return null;
      return res.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim() || null;
    } catch (e) { failed(e); return null; }
  }

  ctx.services.llm = {
    available: async () => (await provider()) !== "none",
    provider,
    json, text,
    client: async () => { const c = await client(); if (c) await resolve(); return c; },
    model: (which) => model(which),
    track, failed, usage: () => ({ ...usage }), APIError: Anthropic.APIError, BadRequestError: Anthropic.BadRequestError,
  };

  /* ───────────── OpenRouter capability router ───────────── */

  const openrouter = createOpenRouter({ config, keys, log: log.child ? log.child("openrouter") : log, paths: ctx.paths });
  ctx.services.openrouter = openrouter;
  const CAP_LABEL = { text: "Text model", speech: "Voice (text to speech) model", transcription: "Speech recognition model", image: "Image model" };
  const describeOpenRouter = (options = {}) => config.describe?.("openrouter", {
    title: "OpenRouter", group: "AI", order: 40,
    fields: [
      { key: "enabled", label: "Use OpenRouter models", type: "bool", help: "Off by default. Lets voice, Telegram voice notes and skills use OpenRouter (needs the OpenRouter key in Keys). Free models are tried first; each request tries at most three models." },
      { key: "freeOnly", label: "Free models only", type: "bool", help: "Never use a paid model, even when every free one fails." },
      ...CAPABILITIES.map((cap) => ({
        key: cap, label: CAP_LABEL[cap], help: "Auto picks a free model first, then the cheapest paid one.",
        ...(options[cap]?.length ? { type: "select", options: options[cap] } : { type: "text", help: "auto, or a model id such as openai/whisper-large-v3-turbo. Turn OpenRouter on to get a list." }),
      })),
      { key: "catalogHours", label: "Refresh the model list every", type: "number", min: 1, max: 72, unit: "hours", advanced: true },
    ],
  });
  describeOpenRouter();
  /** Once the catalog is in, the model fields become drop-downs of the best choices. */
  async function refreshChoices() {
    if (!openrouter.enabled()) return describeOpenRouter();
    const opts = {};
    for (const cap of CAPABILITIES) {
      const list = await openrouter.choices(cap, 25);
      if (!list.length) continue;
      const pinned = config.get("openrouter")[cap];
      opts[cap] = [{ value: "auto", label: "Auto (free first, then cheapest)" },
        ...list.map((m) => ({ value: m.id, label: `${m.name}${m.free ? " · free" : ""}` })),
        ...(pinned && pinned !== "auto" && !list.some((m) => m.id === pinned) ? [{ value: pinned, label: pinned }] : [])];
    }
    describeOpenRouter(opts);
  }
  bus?.on?.("config.changed", (e) => { if (e?.data?.ns === "openrouter" || e?.ns === "openrouter") refreshChoices().catch(() => {}); });
  const orGuard = (fn) => async (p) => { try { return await fn(p || {}); } catch (e) { throw new ctx.RpcError(e.code || "E_OPENROUTER", e.message); } };
  rpc.handle("openrouter.status", orGuard(() => openrouter.status()));
  rpc.handle("openrouter.models", orGuard(({ capability }) => openrouter.choices(String(capability || "text"), 50)));
  rpc.handle("openrouter.refresh", orGuard(async () => { const c = await openrouter.catalog({ refresh: true }); await refreshChoices(); return { models: c.models.length, fetchedAt: c.fetchedAt, off: !!c.off }; }));

  rpc.handle("llm.status", async () => {
    const [a, o, x] = await Promise.all([keys.hasKey("anthropic"), keys.hasKey("openrouter"), keys.hasKey("xai")]);
    const p = await provider();
    const models = p === "openrouter" ? { ...config.get("models"), ...(config.get("llm").openrouterModels || {}) } : config.get("models");
    return { available: p !== "none", provider: p, providers: { anthropic: a, openrouter: o, xai: x }, models, usage: { ...usage } };
  });
  /** One real round trip, so the Keys app can show the key works. */
  rpc.handle("llm.test", async () => {
    const t0 = Date.now();
    const out = await text({ user: "Reply with the single word: ready", maxTokens: 64, timeoutMs: 15000 });
    return { ok: !!out, ms: Date.now() - t0, reply: out, error: out ? undefined : usage.lastError || "no key" };
  });

  // The model list is fetched only when OpenRouter is switched on, in the background.
  return { start() { if (openrouter.enabled()) refreshChoices().catch((e) => log.warn("openrouter:", e.message)); } };
}
