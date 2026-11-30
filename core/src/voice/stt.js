/**
 * stt.js — speech to text with whisper.cpp, entirely on this Mac. The model is
 * kept loaded in aether-whisper (whisperd.js) when that can be built, so an
 * utterance skips the model load; otherwise one whisper-cli process per
 * utterance. Either way: no server, no port, nothing kept on disk (the
 * temporary WAV for whisper-cli is deleted as soon as it has been read).
 *
 * Every clip is cleaned first (vad.condition: rumble out, quiet voices raised),
 * and the caller can pass a prompt of likely words (hints.js).
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync, rmSync, statSync, createWriteStream, renameSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { cpus } from "node:os";
import { RATE, condition } from "./vad.js";
import { createWhisperd } from "./whisperd.js";

const BINS = ["/opt/homebrew/bin/whisper-cli", "/usr/local/bin/whisper-cli", "/opt/homebrew/bin/whisper-cpp", "/usr/local/bin/whisper-cpp"];
export const MODELS = {
  "tiny.en": 78e6, "base.en": 148e6, "small.en": 488e6, "medium.en": 1.53e9,
  "tiny": 78e6, "base": 148e6, "small": 488e6, "medium": 1.53e9, "large-v3-turbo": 1.62e9, "large-v3-turbo-q5_0": 574e6,
};
const MODEL_URL = (name) => `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-${name}.bin`;

/** 16 kHz mono 16-bit PCM → WAV file bytes. */
export function wavBytes(pcm, rate = RATE) {
  const data = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + data.length, 4); h.write("WAVE", 8); h.write("fmt ", 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/** Read a 16 kHz mono 16-bit WAV → Int16Array (throws on any other format). */
export function readWav(buf) {
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") throw new Error("not a WAV file");
  let off = 12, fmt = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4), size = buf.readUInt32LE(off + 4);
    if (id === "fmt ") fmt = { format: buf.readUInt16LE(off + 8), channels: buf.readUInt16LE(off + 10), rate: buf.readUInt32LE(off + 12), bits: buf.readUInt16LE(off + 22) };
    if (id === "data") {
      if (!fmt || fmt.format !== 1 || fmt.channels !== 1 || fmt.rate !== RATE || fmt.bits !== 16) throw new Error("WAV must be 16 kHz mono 16-bit");
      const end = Math.min(buf.length, off + 8 + size);
      const copy = Buffer.from(buf.subarray(off + 8, end - ((end - off - 8) % 2)));
      return new Int16Array(copy.buffer, copy.byteOffset, copy.length / 2);
    }
    off += 8 + size + (size % 2);
  }
  throw new Error("WAV has no audio");
}

export function createStt({ paths, config, log, whisperd = null }) {
  const tmp = join(paths.home, "tmp");
  const bin = () => { const c = config.get("voice").whisperBin; return (c && existsSync(c) && c) || BINS.find((b) => existsSync(b)) || null; };
  const modelName = () => config.get("voice").model || "base.en";
  const modelPath = (name = modelName()) => join(paths.models, `ggml-${name}.bin`);
  const hasModel = (name = modelName()) => { try { return statSync(modelPath(name)).size > 1e6; } catch { return false; } };
  const threads = Math.max(2, Math.min(8, cpus().length - 2));
  let active = null; // one transcription at a time; a newer partial replaces an older one
  const warm = whisperd || createWhisperd({ paths, log });
  let warmDownUntil = 0;
  const useWarm = () => config.get("voice").warmModel !== false && Date.now() > warmDownUntil && warm.possible();

  function missing() {
    const m = [];
    if (!bin() && !warm.possible()) m.push("whisper-cli (brew install whisper-cpp)");
    if (!hasModel()) m.push(`speech model ${modelName()}`);
    return m;
  }

  /**
   * Transcribe PCM. → { text, ms, conf?, nsp?, engine } ; text is "" when nothing was recognised.
   * `fast` trades a little accuracy for speed (used for the while-you-pause check).
   * conf (0..1, mean token probability) and nsp (no-speech probability) come from the warm helper only.
   */
  async function transcribe(pcm, opts = {}) {
    if (!bin() && !useWarm()) throw new Error("whisper-cli is not installed");
    if (!hasModel()) throw new Error(`speech model ${modelName()} is not downloaded`);
    const audio = padded(config.get("voice").cleanAudio === false ? pcm : condition(pcm));
    if (useWarm()) {
      try {
        const r = await warm.transcribe(audio, { model: modelPath(), threads, beam: !opts.fast, language: config.get("voice").language || "en", prompt: opts.prompt, signal: opts.signal });
        return { ...r, engine: "warm" };
      } catch (e) {
        if (e.code === "ABORTED") throw e;
        warmDownUntil = Date.now() + 5 * 60_000;
        log?.warn?.("fast speech helper failed, using whisper-cli for a while:", e.message);
        if (!bin()) throw e;
      }
    }
    return { ...(await cliTranscribe(audio, opts)), engine: "cli" };
  }

  function cliTranscribe(pcm, { fast = false, prompt = "", signal } = {}) {
    return new Promise((resolve, reject) => {
      const exe = bin();
      if (!exe) return reject(new Error("whisper-cli is not installed"));
      if (!hasModel()) return reject(new Error(`speech model ${modelName()} is not downloaded`));
      // Whisper wants at least a second of audio; pad short clips with silence.
      const minLen = Math.ceil(RATE * 1.1);
      let audio = pcm;
      if (pcm.length < minLen) { audio = new Int16Array(minLen); audio.set(pcm); }
      const sec = audio.length / RATE;
      mkdirSync(tmp, { recursive: true, mode: 0o700 });
      const file = join(tmp, `u-${randomUUID()}.wav`);
      writeFileSync(file, wavBytes(audio), { mode: 0o600 });
      // The encoder normally works on a fixed 30 s window; shrinking it to the clip is most of the speed.
      const ctx = Math.min(1500, Math.max(384, Math.ceil(sec * 50) + 160));
      const args = ["-m", modelPath(), "-f", file, "-l", config.get("voice").language || "en", "-nt", "-np", "-t", String(threads), "-sns", "-ac", String(ctx)];
      if (fast) args.push("-bs", "1", "-bo", "1", "-nf");
      else args.push("-bs", "2", "-bo", "2");
      if (prompt) args.push("--prompt", prompt);
      const t0 = Date.now();
      const child = spawn(exe, args, { stdio: ["ignore", "pipe", "ignore"] });
      let out = "", settled = false;
      const finish = (err, text) => {
        if (settled) return; settled = true;
        clearTimeout(timer); signal?.removeEventListener("abort", onAbort);
        try { rmSync(file, { force: true }); } catch {}
        if (active === child) active = null;
        if (err) reject(err); else resolve({ text, ms: Date.now() - t0 });
      };
      const onAbort = () => { child.kill("SIGKILL"); finish(Object.assign(new Error("aborted"), { code: "ABORTED" })); };
      const timer = setTimeout(() => { child.kill("SIGKILL"); finish(new Error("transcription timed out")); }, Math.max(20_000, sec * 4000));
      signal?.addEventListener("abort", onAbort, { once: true });
      active = child;
      child.stdout.on("data", (d) => { out += d; });
      child.on("error", (e) => finish(e));
      child.on("close", (code) => {
        if (code !== 0) return finish(new Error(`whisper-cli exited ${code}`));
        const text = out.split("\n").filter((l) => !/^(load_backend|whisper_|ggml_|system_info)/.test(l.trim())).join(" ").replace(/\s+/g, " ").trim();
        finish(null, text);
      });
    });
  }

  /** Download a model into the models folder (outbound HTTPS only). */
  async function download(name = modelName(), onProgress) {
    if (!MODELS[name]) throw new Error(`unknown model ${name}; choose one of ${Object.keys(MODELS).join(", ")}`);
    if (hasModel(name)) return { name, path: modelPath(name), bytes: statSync(modelPath(name)).size, cached: true };
    mkdirSync(paths.models, { recursive: true, mode: 0o700 });
    const part = modelPath(name) + ".part";
    const res = await fetch(MODEL_URL(name), { redirect: "follow" });
    if (!res.ok || !res.body) throw new Error(`model download failed (${res.status})`);
    const total = Number(res.headers.get("content-length")) || MODELS[name];
    const out = createWriteStream(part, { mode: 0o600 });
    let got = 0, lastPct = -1;
    try {
      for await (const chunk of res.body) {
        got += chunk.length;
        if (!out.write(chunk)) await new Promise((r) => out.once("drain", r));
        const pct = Math.floor((got / total) * 100);
        if (pct !== lastPct) { lastPct = pct; onProgress?.({ name, pct, bytes: got, total }); }
      }
      await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
      if (got < 1e6) throw new Error("model download was empty");
      renameSync(part, modelPath(name));
    } catch (e) { out.destroy(); try { rmSync(part, { force: true }); } catch {} throw e; }
    log?.info?.(`model ${name} downloaded (${Math.round(got / 1e6)} MB)`);
    return { name, path: modelPath(name), bytes: got, cached: false };
  }

  /** Load the model ahead of the first utterance (voice start). */
  const preload = () => (useWarm() && hasModel() ? warm.warm(modelPath(), threads) : Promise.resolve(false));

  return {
    missing, transcribe, download, hasModel, modelName, modelPath, bin, preload,
    cancel: () => active?.kill("SIGKILL"),
    unload: () => warm.stop(),
    warmRunning: () => warm.running(),
    label: () => `whisper.cpp ${modelName()}${useWarm() ? " (kept loaded)" : ""}`,
  };
}

/**
 * Silence around a clip. Whisper drops the first word of a clip that starts on speech (checked: without
 * a lead-in, "Aether, what did…" came back as "What did…", which loses the wake word), so every clip
 * gets a third of a second in front and a little behind.
 */
export function padded(pcm, leadSec = 0.35, tailSec = 0.25) {
  const lead = Math.round(RATE * leadSec), tail = Math.round(RATE * tailSec);
  const out = new Int16Array(lead + pcm.length + tail);
  out.set(pcm, lead);
  return out;
}

export const STT_PROVIDERS = ["local", "openrouter", "auto"];

/**
 * Among OpenRouter transcription models at the same price, these go first: they are the most
 * accurate of their tier and take a vocabulary prompt. Price order (free, then cheapest) still wins.
 */
export const STT_PREFER = ["openai/whisper-large-v3-turbo", "openai/gpt-4o-mini-transcribe", "nvidia/parakeet-tdt-0.6b-v3", "qwen/qwen3-asr-1.7b", "deepgram/nova-3", "elevenlabs/scribe-v2", "openai/whisper-large-v3"];

/**
 * Which recogniser hears the owner (voice.stt):
 *   local       whisper.cpp on this Mac only; audio never leaves it (the default)
 *   openrouter  OpenRouter transcription models (free first, at most three tries), then whisper if installed
 *   auto        whisper when it is installed, OpenRouter when it is not or whisper fails
 * OpenRouter is used only while its own switch (Settings → OpenRouter) is on and its key is set.
 * Same interface as createStt, so the pipeline does not care.
 */
export function createSttRouter({ local, config, keys, log, openrouter = () => null }) {
  let orReady = false;
  const want = () => { const p = config.get("voice").stt; return STT_PROVIDERS.includes(p) ? p : "local"; };
  const localOk = () => local.missing().length === 0;
  /** Re-read whether OpenRouter can be used (its switch and its key). */
  async function refresh() { orReady = !!openrouter()?.enabled?.() && !!(await keys.hasKey("openrouter")); return orReady; }

  function order() {
    const w = want();
    if (w === "local") return ["local"];
    if (w === "openrouter") return [...(orReady ? ["openrouter"] : []), ...(localOk() ? ["local"] : [])];
    return [...(localOk() ? ["local"] : []), ...(orReady ? ["openrouter"] : [])];
  }

  /** What is still needed before anything can be heard (empty when ready). */
  function missing() {
    if (want() === "local") return local.missing();
    if (order().length) return [];
    return want() === "openrouter" ? ["OpenRouter (turn it on in Settings → OpenRouter and add its key)"] : local.missing();
  }

  /**
   * opts: { fast, prompt, terms, partial, signal }. A partial (the "are they done?" check while the
   * owner pauses) goes to Whisper on this Mac whenever it is installed, even when OpenRouter does the
   * final transcript: it is quicker, free, and only has to judge whether the sentence is finished.
   */
  async function transcribe(pcm, opts = {}) {
    let list = order();
    if (opts.partial && list[0] === "openrouter" && localOk()) list = ["local", "openrouter"];
    if (!list.length) throw new Error(missing().join(" and ") || "no speech recogniser is set up");
    let last;
    for (const p of list) {
      const t0 = Date.now();
      try {
        if (p === "local") return { ...(await local.transcribe(pcm, opts)), provider: "local" };
        const v = config.get("voice"), lang = v.language;
        const audio = padded(v.cleanAudio === false ? pcm : condition(pcm));
        const r = await openrouter().call("transcription", { audio: wavBytes(audio), format: "wav", ...(lang && lang !== "auto" ? { language: lang } : {}), ...(opts.prompt ? { prompt: opts.prompt } : {}), ...(opts.terms?.length ? { keyterms: opts.terms } : {}) }, { signal: opts.signal, prefer: STT_PREFER });
        return { text: r.text, ms: Date.now() - t0, provider: "openrouter", model: r.model, ...(Number.isFinite(r.confidence) ? { conf: r.confidence } : {}) };
      } catch (e) {
        if (e.code === "ABORTED" || e.code === "E_ABORTED") throw Object.assign(new Error("aborted"), { code: "ABORTED" });
        last = e;
        if (list.length > 1) log?.warn?.(`${p === "local" ? "whisper" : "OpenRouter"} could not transcribe, trying the next:`, e.message);
      }
    }
    throw last;
  }

  function label() {
    const first = order()[0];
    return first === "openrouter" ? "OpenRouter speech recognition" : local.label();
  }

  return { ...local, transcribe, missing, refresh, label, provider: want, order, local };
}
