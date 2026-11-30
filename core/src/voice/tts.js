/**
 * tts.js — text to speech. Whisper only listens; speaking is the macOS voice
 * (offline, the default), OpenRouter (voice.tts "openrouter": free speech models
 * first, see llm/openrouter.js) or ElevenLabs when the owner adds a key and picks it.
 * "auto" uses the best one available: ElevenLabs, then OpenRouter, then the Mac.
 * A cloud voice that fails is skipped for a minute; the macOS voice is always last.
 *
 * The macOS voice is normally synthesised inside the audio helper, sentence by
 * sentence, which starts within about a tenth of a second. This file is the
 * other road: clips written as mono float 22.05 kHz WAV (the one format the
 * helper plays) for ElevenLabs, and `say` as the fallback when the helper is
 * not available. Clips are deleted after they have been spoken.
 */
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync, statSync } from "node:fs";
import { toHelperWav, pcmToWavFile } from "./audio.js";
import { join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { existsSync, renameSync, readdirSync } from "node:fs";

const unit = (n, one, many) => `${n} ${Number(String(n).replace(/,/g, "")) === 1 ? one : many}`;

/** A number as people say it: no long tails of decimals. "0.0673412" → "0.067", "129.5149" → "129.51". */
export function roundSpoken(str) {
  const n = Number(String(str).replace(/,/g, ""));
  if (!Number.isFinite(n)) return str;
  const dec = (String(str).split(".")[1] || "").length;
  if (dec <= 3) return str;
  if (Math.abs(n) >= 1) return String(Math.round(n * 100) / 100);
  return String(Number(n.toPrecision(2)));
}

const ABBREV = [
  [/\b(\d+)\s?W\s?\/\s?(\d+)\s?L\b/g, (_, w, l) => `${unit(w, "win", "wins")}, ${unit(l, "loss", "losses")}`],
  [/\b(?:mcap|mkt cap|MC)\b/g, "market cap"],
  [/\bATH\b/g, "all-time high"], [/\bATL\b/g, "all-time low"],
  [/\bTP\b/g, "take profit"], [/\bSL\b/g, "stop loss"], [/\bCA\b/g, "contract address"],
  [/\bw\/o\b/gi, "without"], [/\bw\/(?=\s)/gi, "with"],
  [/\bvs\.?(?=\s)/gi, "versus"], [/\be\.g\.,?/gi, "for example"], [/\bi\.e\.,?/gi, "that is"], [/\bapprox\.?(?=\s)/gi, "about"],
  [/\bimo\b/gi, "in my opinion"], [/\btbh\b/gi, "to be honest"], [/\brn\b/g, "right now"], [/\bngl\b/gi, "not gonna lie"],
  [/\bgm\b/g, "good morning"], [/\btxs\b/gi, "transactions"], [/\btx\b/gi, "transaction"], [/\bavg\b/gi, "average"],
  [/\bPnL\b/gi, "P and L"], [/\bSOL\b/g, "sol"], [/\bUSD\b/g, "dollars"], [/\bUSDC\b/g, "U S D C"],
];

/** Make chat text sound right when read aloud: no markdown, no addresses, numbers and shorthand as people say them. */
export function cleanForSpeech(text) {
  let s = String(text || "")
    .replace(/```[\s\S]*?(```|$)/g, " I put the code on screen. ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/[^\s)\]]+/g, "a link")
    // Solana addresses and signatures: nobody wants 44 characters read out.
    .replace(/\b[1-9A-HJ-NP-Za-km-z]{32,88}\b/g, (m) => (m.toLowerCase().endsWith("pump") ? "the mint ending in pump" : `the address ending in ${m.slice(-4).split("").join(" ")}`))
    .replace(/\b0x[a-fA-F0-9]{40,64}\b/g, (m) => `the address ending in ${m.slice(-4).split("").join(" ")}`)
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*[-*•]\s+/gm, "")
    .replace(/^\s*\d+[.)]\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    // A line that ends without punctuation (list items, headings) still ends a sentence.
    .replace(/([A-Za-z0-9%)])[ \t]*\n+/g, "$1. ")
    .replace(/\*\*|__|~~|\*/g, "")
    .replace(/\|/g, ", ")
    // Tickers written as $BONK are read as the ticker.
    .replace(/\$([A-Za-z][A-Za-z0-9]{1,11})\b/g, "$1")
    .replace(/(^|\s)[~≈]\s?(?=[$\d+\-−])/g, "$1about ")
    // Money and counts with k / M / B.
    .replace(/\$(\d[\d,.]*)\s?([kKmMbB])\b/g, (_, n, u) => `${roundSpoken(n)} ${{ k: "thousand", m: "million", b: "billion" }[u.toLowerCase()]} dollars`)
    .replace(/(\d[\d,.]*)\s?[kK]\b/g, (_, n) => `${roundSpoken(n)} thousand`)
    .replace(/(\d[\d,.]*)\s?(?:M|mm)\b/g, (_, n) => `${roundSpoken(n)} million`)
    .replace(/(\d[\d,.]*)\s?[bB]\b/g, (_, n) => `${roundSpoken(n)} billion`)
    // Durations: 30s, 5m, 2h, 3d.
    .replace(/\b(\d+)\s?(?:s|sec|secs)\b/g, (_, n) => unit(n, "second", "seconds"))
    .replace(/\b(\d+)\s?(?:m|min|mins)\b/g, (_, n) => unit(n, "minute", "minutes"))
    .replace(/\b(\d+)\s?(?:h|hr|hrs)\b/g, (_, n) => unit(n, "hour", "hours"))
    .replace(/\b(\d+)\s?d\b/g, (_, n) => unit(n, "day", "days"));
  for (const [re, to] of ABBREV) s = s.replace(re, to);
  s = s
    // "up +35%" is said "up 35 percent".
    .replace(/\b(up|down|gained|lost|fell|rose|dropped|jumped)\s+[+\-−](?=\d)/gi, "$1 ")
    // Percentages: whole numbers from ten up, one decimal below.
    .replace(/([+\-−]?)(\d[\d,]*(?:\.\d+)?)\s?%/g, (_, sign, n) => {
      const v = Number(n.replace(/,/g, ""));
      const r = Math.abs(v) >= 10 ? String(Math.round(v)) : String(Math.round(v * 10) / 10);
      return `${sign === "+" ? "plus " : sign ? "minus " : ""}${r} percent`;
    })
    .replace(/\+(\d)/g, "plus $1")
    .replace(/(\d)x\b/g, "$1 times")
    .replace(/\b\d+\.\d{4,}\b/g, (m) => roundSpoken(m))
    // Slashes between words are "or"; between numbers "out of" would be wrong as often as right.
    .replace(/\b([A-Za-z]{2,})\s?\/\s?([A-Za-z]{2,})\b/g, "$1 or $2")
    .replace(/\s&\s/g, " and ")
    // Asides become pauses, the way people say them.
    .replace(/\s?[—–]\s?/g, ", ")
    .replace(/\s\(([^)]{1,80})\)/g, ", $1,")
    .replace(/[→⇒➜]/g, " to ")
    .replace(/[•·●○◆▲▼✓✗✔✘⚠️]/g, " ")
    .replace(/\p{Extended_Pictographic}/gu, " ")
    .replace(/,\s*([.!?])/g, "$1")
    .replace(/,\s*,/g, ",")
    .replace(/\s+([,.!?])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return s;
}

/**
 * How a sentence should be said, so a reply does not come out in one flat line:
 *   pauseMs  the breath after it: longer at the end of a paragraph or after a question
 *   pitch    a touch higher for questions and exclamations, a touch lower for asides
 *   rate     multiplier on the speaking speed: short reactions quicker, long dense ones slower
 */
export function prosody(sentence, { last = false, paragraph = false } = {}) {
  const s = String(sentence || "").trim();
  const words = s.split(/\s+/).filter(Boolean).length;
  const q = /\?\s*$/.test(s), ex = /!\s*$/.test(s);
  const numbers = (s.match(/\d/g) || []).length;
  let rate = 1;
  if (words <= 4) rate = 1.05;
  else if (numbers >= 6 || words >= 28) rate = 0.95;
  return {
    pauseMs: last ? 0 : paragraph ? 380 : q ? 260 : 160,
    pitch: q ? 1.04 : ex ? 1.05 : /^(so|anyway|by the way|also|oh)\b/i.test(s) ? 0.98 : 1,
    rate,
  };
}

/**
 * Streaming sentence splitter: feed it reply text as it arrives and it calls
 * `emit` with one speakable sentence at a time, so Aether starts talking before
 * the whole answer is written.
 */
export function createSplitter(emit, { minChars = 24, maxChars = 220 } = {}) {
  let buf = "", inFence = false;
  // The second argument tells the speaker the sentence closes a paragraph (a longer breath after it).
  const flush = (s, paragraph = false) => { const t = cleanForSpeech(s); if (/[a-z0-9]/i.test(t)) emit(t, { paragraph }); };
  function drain(final) {
    for (;;) {
      // A sentence end is . ! ? (or a line break) followed by space — but not "1." or "e.g." or "3.5".
      let cut = -1, para = false;
      const re = /([.!?]["')\]]?)(\s+)|\n+/g;
      let m;
      while ((m = re.exec(buf))) {
        const end = m.index + (m[1] ? m[1].length : 0);
        const head = buf.slice(0, end);
        if (m[1] && /(^|\s)(\d+|[a-z]|e\.g|i\.e|vs|mr|mrs|dr|approx|etc)\.$/i.test(head)) continue;
        if (head.trim().length < minChars && !final && m[1]) continue;
        cut = m.index + m[0].length; para = /\n[^\S\n]*\n/.test(m[0]); break;
      }
      if (cut < 0 && buf.length > maxChars) { const c = buf.lastIndexOf(", ", maxChars); cut = c > 60 ? c + 2 : buf.lastIndexOf(" ", maxChars) + 1 || maxChars; }
      if (cut < 0) break;
      flush(buf.slice(0, cut), para); buf = buf.slice(cut);
    }
    if (final && buf.trim()) { flush(buf); buf = ""; }
  }
  return {
    feed(delta) {
      // Code blocks are shown, not spoken.
      for (const part of String(delta).split(/(```)/)) {
        if (part === "```") { if (!inFence) { drain(true); emit("I put the code on screen."); } inFence = !inFence; continue; }
        if (!inFence) buf += part;
      }
      drain(false);
    },
    end() { drain(true); },
  };
}

const run = (cmd, args, { input, timeoutMs = 30_000 } = {}) => new Promise((resolve, reject) => {
  const child = spawn(cmd, args, { stdio: [input == null ? "ignore" : "pipe", "ignore", "pipe"] });
  let err = "";
  const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`${cmd} timed out`)); }, timeoutMs);
  child.stderr.on("data", (d) => { err += d; });
  child.on("error", (e) => { clearTimeout(timer); reject(e); });
  child.on("close", (code) => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}: ${err.trim().slice(0, 200)}`)); });
  if (input != null) child.stdin.end(input);
});

export const TTS_PROVIDERS = ["say", "openrouter", "elevenlabs", "auto"];

/** How cloud voices are asked to speak (voice.style overrides it; models without style support ignore it). */
export const DEFAULT_STYLE = "Talk like a relaxed, friendly person on a phone call with a friend: natural pace, warm, a little upbeat, real pauses between thoughts. Never sound like you are reading.";

/** Natural-sounding OpenRouter voices first among those at the same price (free, then cheapest still decides). */
export const TTS_PREFER = ["fish-audio/s2.1-pro-free:free", "hexgrad/kokoro-82m", "sesame/csm-1b", "canopylabs/orpheus-3b-0.1-ft", "elevenlabs/eleven-flash-v2.5", "elevenlabs/eleven-v3-conversational", "deepgram/aura-2", "x-ai/grok-voice-tts-1.0"];

export function createTts({ paths, config, keys, log, fetchFn = fetch, openrouter = () => null }) {
  const dir = join(paths.home, "tmp");
  const cacheDir = join(paths.home, "cache", "voice");
  const newFile = (ext) => { mkdirSync(dir, { recursive: true, mode: 0o700 }); return join(dir, `s-${randomUUID()}.${ext}`); };
  const down = { openrouter: 0 };
  let elevenDownUntil = 0;

  async function viaSay(text, { voice, rate = 1 } = {}) {
    const v = config.get("voice");
    const out = newFile("wav");
    const args = ["-o", out, "--data-format=LEF32@22050", "-r", String(Math.round(Math.max(120, Math.min(320, (v.rate || 190) * rate))))];
    // The helper takes voice ids; `say` takes names, and better voices carry their quality: "Zoe (Premium)".
    const raw = voice ?? v.sayVoice;
    const m = /^com\.apple\.voice\.(premium|enhanced|compact|super-compact)\.[^.]+\.(.+)$/.exec(raw || "");
    const name = m ? (m[1] === "premium" || m[1] === "enhanced" ? `${m[2]} (${m[1][0].toUpperCase()}${m[1].slice(1)})` : m[2]) : raw;
    // Text goes in on stdin, never on the command line: no quoting games, nothing in `ps`.
    try { await run("/usr/bin/say", name ? ["-v", name, ...args] : args, { input: text }); }
    catch (e) { if (!name) throw e; await run("/usr/bin/say", args, { input: text }); } // a voice that is not installed
    return out;
  }

  /** OpenRouter speech → { file, kind: "mp3" | "wav", model } */
  async function viaOpenRouter(text, { voice } = {}) {
    const or = openrouter();
    if (!or?.enabled?.()) throw new Error("OpenRouter is off");
    const v = config.get("voice");
    const style = v.style === undefined || v.style === null || v.style === "" ? DEFAULT_STYLE : String(v.style);
    const r = await or.call("speech", { text, voice: voice || v.openrouterVoice || "", format: "mp3", ...(style && style !== "off" ? { instructions: style } : {}) }, { prefer: TTS_PREFER });
    if (r.format === "pcm") return { file: pcmToWavFile(r.audio, r.sampleRate || 24000, dir), kind: "wav", model: r.model };
    const mp3 = newFile("mp3");
    writeFileSync(mp3, r.audio, { mode: 0o600 });
    return { file: mp3, kind: "mp3", model: r.model };
  }

  /** The voices to try, best first; "say" (the Mac) always closes the list. */
  async function chain() {
    const want = config.get("voice").tts || "say";
    const [el, orKey] = await Promise.all([keys.hasKey("elevenlabs"), keys.hasKey("openrouter")]);
    const orOn = !!openrouter()?.enabled?.() && orKey;
    const list = want === "elevenlabs" ? ["elevenlabs"] : want === "openrouter" ? ["openrouter"] : want === "auto" ? ["elevenlabs", "openrouter"] : [];
    return [...list.filter((p) => (p === "elevenlabs" ? el && Date.now() > elevenDownUntil : orOn && Date.now() > down.openrouter)), "say"];
  }

  async function viaEleven(text, key, { voice, previous = "", next = "" } = {}) {
    const v = config.get("voice");
    const id = (voice && /^[A-Za-z0-9]{16,32}$/.test(voice) ? voice : "") || v.elevenVoiceId || "21m00Tcm4TlvDq8ikWAM";
    // previous_text / next_text keep the intonation flowing across sentences spoken as separate clips;
    // a lower stability lets the voice move more, like speech rather than narration.
    const body = {
      text, model_id: v.elevenModel || "eleven_flash_v2_5",
      voice_settings: { stability: 0.38, similarity_boost: 0.75, style: 0.2, use_speaker_boost: true },
      ...(previous ? { previous_text: String(previous).slice(-300) } : {}), ...(next ? { next_text: String(next).slice(0, 300) } : {}),
    };
    const res = await fetchFn(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(id)}?output_format=mp3_22050_32`, {
      method: "POST", headers: { "xi-api-key": key, "content-type": "application/json", accept: "audio/mpeg" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) throw new Error(`ElevenLabs answered ${res.status}`);
    const mp3 = newFile("mp3"), out = newFile("wav");
    writeFileSync(mp3, Buffer.from(await res.arrayBuffer()), { mode: 0o600 });
    try { await run("/usr/bin/afconvert", ["-f", "WAVE", "-d", "LEF32@22050", "-c", "1", mp3, out]); } finally { rmSync(mp3, { force: true }); }
    return out;
  }

  /**
   * Text → an audio file from the first voice that works. → { file, kind: "wav" | "mp3", provider, model? }
   * `voice` overrides the configured voice name for this call (Telegram has its own).
   */
  async function speakToFile(text, { voice, previous, rate } = {}) {
    const clean = cleanForSpeech(text);
    if (!clean) return null;
    const errors = [];
    for (const p of await chain()) {
      try {
        if (p === "elevenlabs") {
          const key = await keys.getKey("elevenlabs");
          if (!key) continue;
          return { file: await viaEleven(clean, key, { voice, previous }), kind: "wav", provider: p };
        }
        if (p === "openrouter") return { ...(await viaOpenRouter(clean, { voice })), provider: p };
        const file = await viaSay(clean, { voice: voice && !/[/:]/.test(voice) ? voice : undefined, rate });
        try { if (statSync(file).size < 100) throw new Error("empty"); } catch { rmSync(file, { force: true }); throw new Error("the macOS voice made no sound"); }
        return { file, kind: "wav", provider: p };
      } catch (e) {
        errors.push(`${p}: ${e.message}`);
        if (p === "elevenlabs") { elevenDownUntil = Date.now() + 60_000; log.warn("ElevenLabs failed, using the next voice for a minute:", e.message); }
        else if (p === "openrouter") { down.openrouter = Date.now() + 60_000; log.warn("OpenRouter voice failed, using the next voice for a minute:", e.message); }
      }
    }
    throw new Error("no voice worked (" + errors.join("; ").slice(0, 300) + ")");
  }

  /** Text → path of a mono float 22.05 kHz WAV clip for the audio helper (caller deletes it with `discard`). */
  async function synth(text, opts = {}) {
    let r;
    try { r = await speakToFile(text, opts); } catch (e) { log.warn("speech failed:", e.message); return null; }
    if (!r) return null;
    if (r.kind === "wav" && r.provider !== "openrouter") return r.file; // say and ElevenLabs already write the helper's format
    try { return await toHelperWav(r.file, dir); } finally { rmSync(r.file, { force: true }); }
  }

  /** Should this sentence go to a cloud voice rather than the built-in one? */
  const wantsCloud = async () => (await chain())[0] !== "say";
  /** Voice and speed for the helper's built-in voice (its rate runs 0..1, 0.5 = normal). */
  /** `mul` scales the configured speed for one sentence (prosody, matching the owner's pace). */
  const native = (mul = 1) => { const v = config.get("voice"); const wpm = (v.rate || 180) * (Number.isFinite(mul) ? mul : 1); return { voice: String(v.sayVoice || "").replace(/[\t\r\n]/g, " "), rate: Math.max(0.35, Math.min(0.65, 0.5 + (wpm - 180) / 600)) }; };

  const discard = (file) => { if (file && file.startsWith(dir)) try { rmSync(file, { force: true }); } catch {} };

  /**
   * A short line ("One sec.") as a clip that is kept, so it plays at once the next time.
   * Keyed by the voice that would say it; never deleted by `discard`. → path | null
   */
  async function cached(text) {
    const first = (await chain())[0];
    const v = config.get("voice");
    const key = createHash("sha256").update(JSON.stringify([first, v.openrouterVoice, v.elevenVoiceId, v.elevenModel, v.sayVoice, v.rate, v.style, text])).digest("hex").slice(0, 24);
    const file = join(cacheDir, `${key}.wav`);
    if (existsSync(file)) return file;
    const tmp = await synth(text);
    if (!tmp) return null;
    try {
      mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      // Keep the cache small: a few dozen short clips at most.
      try { const all = readdirSync(cacheDir); if (all.length > 80) for (const f of all.slice(0, 40)) rmSync(join(cacheDir, f), { force: true }); } catch {}
      renameSync(tmp, file);
      return file;
    } catch { return tmp; }
  }
  const label = async () => {
    const v = config.get("voice"), first = (await chain())[0];
    if (first === "elevenlabs") return "ElevenLabs";
    if (first === "openrouter") { const pk = await openrouter()?.pick?.("speech").catch(() => null); return `OpenRouter${pk?.model ? " " + pk.model : ""}`; }
    return `macOS voice${v.sayVoice ? " " + v.sayVoice : ""}`;
  };
  /** Leftovers from a crash are removed at start. */
  const sweep = () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} };
  return { synth, speakToFile, discard, label, sweep, dir, wantsCloud, native, chain, cached };
}
