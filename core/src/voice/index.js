/**
 * voice — talk to Aether out loud.
 *
 *   microphone → Whisper (on this Mac) → the same agent as chat → spoken reply
 *
 * Two modes. "background": hands-free; say the wake word ("Aether, …") and keep
 * talking without it for a little while after each answer. "push": hold a key
 * in the app, speak, release.
 *
 * Nothing here listens on the network. Audio never leaves the Mac for
 * speech-to-text; only the recognised text goes to the agent (and so to the
 * Anthropic API), exactly like a typed message. Voice is off until the owner
 * turns it on, and a spoken "yes" cannot approve risky actions unless the
 * owner enables that in Settings.
 */
import { spawn, execFile } from "node:child_process";
import { existsSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { createStt, createSttRouter, readWav, MODELS } from "./stt.js";
import { buildPrompt, keyTerms, correct } from "./hints.js";
import { FILLERS } from "./pipeline.js";
import { createTts } from "./tts.js";
import { createEars, plainAudioError } from "./ears.js";
import { decodeToPcm16k, encodeVoiceNote, ffmpegPath } from "./audio.js";
import { createPipeline } from "./pipeline.js";
import { frames, FRAME, FRAME_MS } from "./vad.js";

export const VOICE_DEFAULTS = {
  enabled: false,        // start listening when Aether starts
  mode: "background",    // background | push
  wakeWord: "aether",
  followUpSec: 25,       // after an answer, keep listening without the wake word this long
  model: "base.en",      // whisper.cpp model: tiny.en, base.en, small.en, …
  language: "en",
  whisperBin: "",
  stt: "local",          // local (whisper on this Mac) | openrouter | auto
  tts: "say",            // say (macOS voice) | openrouter | elevenlabs | auto
  sayVoice: "",          // macOS voice name; empty = the system voice
  openrouterVoice: "",   // voice id for OpenRouter speech models; empty = the model's first voice
  rate: 190,             // words per minute
  volume: 1,             // 0..1, Aether's speaking volume
  elevenVoiceId: "",
  elevenModel: "",
  echoCancel: true,      // macOS voice processing: echo cancellation + noise suppression
  bargeIn: true,         // talking over Aether is heard
  bargeInMode: "polite", // polite: keep talking (quieter), then finish the sentence and follow up · instant: pause at once
  endSilenceMs: 700,     // pause that ends a finished-sounding sentence
  maxWaitMs: 2200,       // longest pause allowed when the sentence trails off
  thinkWaitMs: 3500,     // pause allowed after "um…", "let me think"
  adaptivePauses: true,  // learn how long this speaker pauses mid-sentence
  noiseMarginDb: 9,
  smartEndOfTurn: true,  // ask the fast model when the words alone can't tell
  canApprove: false,     // may a spoken "yes" approve risky actions
  // hearing
  warmModel: true,       // keep the Whisper model loaded between utterances (aether-whisper, pipes only)
  cleanAudio: true,      // remove rumble and raise quiet speech before recognition
  correctWords: true,    // fix trading words the recogniser mishears (soul → SOL, live tickers by sound)
  askAgain: true,        // when the recogniser is unsure, ask "say that again?" instead of guessing
  // speaking
  fillers: true,         // "One sec." when an answer takes a moment, instead of silence
  fillerAfterMs: 1300,
  prosody: true,         // per-sentence pauses, pitch and pace
  matchPace: true,       // lean the speaking speed towards the owner's own
  style: "",             // how cloud voices should speak (empty = relaxed and conversational, "off" = none)
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const exec = (cmd, args, opts = {}) => new Promise((resolve, reject) => execFile(cmd, args, { timeout: 60_000, ...opts }, (e, out) => (e ? reject(e) : resolve(out))));

/** Plays clips with afplay when the microphone helper is not running (voice.say with voice off). */
function createAfplay(onEnd) {
  let queue = [], current = null;
  const next = () => {
    if (current || !queue.length) return;
    const job = queue.shift();
    const child = spawn("/usr/bin/afplay", [job.file], { stdio: "ignore" });
    current = { ...job, child };
    const done = () => { if (current?.child !== child) return; current = null; onEnd(job.id); next(); };
    child.on("close", done); child.on("error", done);
  };
  return {
    play(id, file) { queue.push({ id, file }); next(); },
    stop() { queue = []; const c = current; current = null; try { c?.child.kill("SIGKILL"); } catch {} },
    pause() { try { current?.child.kill("SIGSTOP"); } catch {} },
    resume() { try { current?.child.kill("SIGCONT"); } catch {} },
  };
}

export async function register(ctx) {
  const { rpc, RpcError, config, bus, keys, paths } = ctx;
  const log = ctx.log.child("voice");
  config.define("voice", VOICE_DEFAULTS);

  const openrouter = () => ctx.services.openrouter || null;
  const stt = createSttRouter({ local: createStt({ paths, config, log }), config, keys, log, openrouter });
  /** Coins and words likely to be said now, for the recogniser (hints.js). */
  const vocab = () => { try { return ctx.services.trench?.vocab?.(30) || []; } catch { return []; } };
  const tts = createTts({ paths, config, keys, log, openrouter });
  const ears = createEars({ paths, log });
  tts.sweep();
  describeVoice(config);

  const agent = () => ctx.services.agent;
  const sessionId = () => { const d = new Date(); return `voice-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

  let live = null;        // { pipeline, helper, mode, echoCancel, wanted, restarts }
  let idle = null;        // { pipeline, helper, timer } speaker used for voice.say while voice is off
  let idleOpening = null;
  let micPermission = "unknown", permissionAt = 0, lastError = null, lastWarning = null, installing = null;

  const fail = (msg, code = "E_VOICE") => { throw new RpcError(code, msg); };

  async function refreshPermission(force = false) {
    if (!ears.built()) return micPermission;
    if (!force && Date.now() - permissionAt < 20_000) return micPermission;
    micPermission = await ears.permission(); permissionAt = Date.now();
    return micPermission;
  }

  async function missing() {
    await stt.refresh();
    const m = stt.missing();
    if (!ears.canBuild()) m.push("Xcode Command Line Tools (xcode-select --install)");
    const p = await refreshPermission();
    if (p === "denied" || p === "restricted") m.push("microphone permission (System Settings → Privacy & Security → Microphone)");
    return m;
  }

  async function status() {
    const m = await missing();
    return {
      state: live ? live.pipeline.state : "off",
      mode: live ? live.mode : config.get("voice").mode,
      ready: m.length === 0, missing: m,
      stt: stt.label(), tts: await tts.label(), sttOrder: stt.order(), modelLoaded: !!stt.local.warmRunning?.(),
      sttProvider: stt.provider(), ttsProvider: config.get("voice").tts || "say", ffmpeg: !!ffmpegPath(),
      echoCancel: live ? live.echoCancel : !!config.get("voice").echoCancel,
      wakeWord: config.get("voice").wakeWord, microphone: micPermission,
      ...(live ? { stats: live.pipeline.stats() } : {}),
      ...(lastError ? { lastError } : {}),
      ...(lastWarning ? { lastWarning } : {}),
    };
  }

  const pipelineEnv = (player, emit) => ({
    stt, tts, player, config, log, sessionId, emit,
    hints: () => ({ terms: vocab() }),
    llm: ctx.services.llm,
    agent: { ask: (a) => { if (!agent()) throw new Error("the agent is not loaded"); return agent().ask(a); }, stop: (id) => agent()?.stop(id) },
    approvals: { resolve: (...a) => agent()?.approvals.resolve(...a) },
  });

  const volumeOf = () => { const v = Number(config.get("voice").volume); return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1; };
  /** The audio helper as a pipeline speaker. `get` returns the current helper (it can restart). */
  const helperPlayer = (get) => ({
    speak: (id, text, pro = {}) => get()?.speak(id, text, { ...tts.native(pro.rate || 1), pitch: pro.pitch || 1, pauseMs: pro.pauseMs || 0 }),
    play: (id, f) => get()?.play(id, f),
    stop: () => get()?.stop(), pause: () => get()?.pause(), resume: () => get()?.resume(),
    /** Quieter while the owner talks over Aether, back to normal after. */
    duck: (on) => get()?.volume(on ? Math.round(volumeOf() * 0.3 * 100) / 100 : volumeOf()),
    /** Finish the sentence that is playing, drop the rest (the helper answers cut_done). */
    cut: () => { const h = get(); if (h?.cut) h.cut(); else h?.stop(); },
  });

  /* ───────────── live microphone ───────────── */

  async function openHelper(session) {
    const helper = await ears.open({
      mic: true, echoCancel: !!config.get("voice").echoCancel,
      onFrame: (f) => session.pipeline.push(f),
      onEvent: (ev) => {
        if (ev.ev === "play_end") session.pipeline.played(ev.id);
        else if (ev.ev === "cut_done") session.pipeline.cutDone();
        else if (ev.ev === "reconfig") { session.echoCancel = !!ev.echoCancel; log.info(`audio devices changed, engine rebuilt${ev.echoCancel ? " (echo cancellation on)" : ""}`); bus.emit("voice.state", { state: session.pipeline.state, echoCancel: session.echoCancel }); }
        else if (ev.ev === "warn") { lastWarning = ev.msg; bus.emit("voice.warning", { message: ev.msg }); }
      },
      onExit: (code) => {
        if (live !== session || !session.wanted) return;
        session.pipeline.interrupt();
        // 3 = audio device changed (headphones in/out): come straight back.
        const recent = (session.restarts = session.restarts.filter((t) => Date.now() - t < 60_000));
        if (recent.length >= 4) { lastError = `the audio helper keeps stopping (${code})`; log.warn(lastError); bus.emit("voice.error", { stage: "audio", message: `Something is wrong with voice right now (${lastError})`, at: Date.now() }); stop(); return; }
        recent.push(Date.now());
        setTimeout(() => { if (live === session && session.wanted) openHelper(session).catch((e) => { lastError = e.message; stop(); }); }, code === 3 ? 250 : 1000);
      },
    });
    session.helper = helper;
    const ready = await Promise.race([helper.ready, sleep(10_000).then(() => { throw new Error("the audio helper did not start"); })]);
    session.echoCancel = !!ready.echoCancel;
    helper.volume(volumeOf());
    return helper;
  }

  async function start({ mode } = {}) {
    mode = mode === "push" || mode === "background" ? mode : config.get("voice").mode;
    if (live) { if (live.mode === mode) return status(); await stop(); }
    lastError = null;
    await stt.refresh();
    const sm = stt.missing();
    if (sm.length) fail(`Voice needs ${sm.join(" and ")}. Run: aether voice install`, "E_NOT_READY");
    if (!ears.canBuild()) fail("Voice needs the Xcode Command Line Tools (xcode-select --install).", "E_NOT_READY");
    try { await ears.build(); } catch (e) { fail(e.message); }
    let p = await refreshPermission(true);
    if (p === "notDetermined") { micPermission = p = await ears.permission({ request: true }); permissionAt = Date.now(); } // macOS asks once
    if (p !== "authorized") fail("Aether is not allowed to use the microphone. Turn it on in System Settings → Privacy & Security → Microphone for the app Aether runs in, then start voice again.", "E_PERMISSION");

    const session = { mode, helper: null, pipeline: null, echoCancel: false, wanted: true, restarts: [] };
    const player = helperPlayer(() => session.helper);
    session.pipeline = createPipeline({ mode, ...pipelineEnv(player, (topic, data) => bus.emit(topic, data)) });
    live = session;
    try { await openHelper(session); }
    catch (e) {
      session.wanted = false; live = null; session.helper?.close(); session.pipeline.close();
      lastError = plainAudioError(e.message);
      fail(lastError, e.code === "mic_permission" ? "E_PERMISSION" : "E_VOICE");
    }
    closeIdle();
    warmUp();
    bus.emit("voice.state", { state: session.pipeline.state });
    ctx.mind?.think?.("act", mode === "push" ? "Voice on — hold to talk." : `Voice on — listening for "${config.get("voice").wakeWord}".`, { source: "voice", refs: [{ type: "app", id: "voice" }], intensity: 0.5 });
    log.info(`listening (${mode}${session.echoCancel ? ", echo cancellation on" : ""})`);
    return status();
  }

  /**
   * Get ready to answer fast: load the Whisper model now (not on the first word), and make the
   * filler lines ("One sec.") once for a cloud voice so they play without waiting.
   */
  function warmUp() {
    stt.local.preload?.().catch(() => {});
    (async () => {
      if (config.get("voice").fillers === false || !(await tts.wantsCloud())) return;
      for (const line of Object.values(FILLERS).flat()) { if (!live) return; await tts.cached(line).catch(() => null); }
    })().catch(() => {});
  }

  async function stop() {
    const s = live;
    if (!s) return status();
    s.wanted = false; live = null;
    s.pipeline.close();
    s.helper?.close();
    bus.emit("voice.state", { state: "off" });
    log.info("stopped");
    return status();
  }

  function closeIdle() {
    const s = idle; idle = null;
    if (!s) return;
    clearTimeout(s.timer); s.pipeline.close(); s.helper?.close();
  }

  /** A speaker for when voice is off: the helper without the microphone, or afplay if it cannot be built. */
  function idleSpeaker() {
    if (idle) return Promise.resolve(idle);
    if (idleOpening) return idleOpening;
    idleOpening = (async () => {
      const s = { pipeline: null, helper: null, timer: null };
      let player = null;
      if (ears.canBuild()) {
        try {
          s.helper = await ears.open({
            mic: false,
            onEvent: (ev) => { if (ev.ev === "play_end") s.pipeline?.played(ev.id); else if (ev.ev === "cut_done") s.pipeline?.cutDone(); },
            onExit: () => { s.helper = null; if (idle === s) closeIdle(); },
          });
          await Promise.race([s.helper.ready, sleep(8000).then(() => { throw new Error("the audio helper did not start"); })]);
          s.helper.volume(volumeOf());
          player = helperPlayer(() => s.helper);
        } catch (e) { log.warn("speaker:", e.message); s.helper?.close(); s.helper = null; }
      }
      if (!player) player = createAfplay((id) => s.pipeline?.played(id));
      s.pipeline = createPipeline({ mode: "push", ...pipelineEnv(player, () => {}) });
      if (live) { s.pipeline.close(); s.helper?.close(); return null; } // voice came on meanwhile
      idle = s;
      return s;
    })().finally(() => { idleOpening = null; });
    return idleOpening;
  }

  /** Speak a line. Uses the live speaker (so it is echo-cancelled) or a speaker-only helper when voice is off. */
  async function say(text) {
    text = String(text || "").trim().slice(0, 4000);
    if (!text) fail("Nothing to say.", "E_BAD_REQUEST");
    if (live) { live.pipeline.say(text); return { ok: true }; }
    const s = await idleSpeaker();
    if (!s) { live?.pipeline.say(text); return { ok: true }; }
    clearTimeout(s.timer);
    // Keep the speaker for a minute after the last line, then let it go.
    s.pipeline.say(text).then(() => { if (idle !== s || s.pipeline.busy) return; clearTimeout(s.timer); s.timer = setTimeout(() => { if (idle === s && !s.pipeline.busy) closeIdle(); }, 60_000); s.timer.unref?.(); });
    return { ok: true };
  }

  /* ───────────── files (tests, dictation of a recording) ───────────── */

  async function loadAudio(path) {
    if (typeof path !== "string" || !isAbsolute(path) || !existsSync(path)) fail("Give the full path of an audio file.", "E_BAD_REQUEST");
    const tmp = join(paths.home, "tmp"); mkdirSync(tmp, { recursive: true, mode: 0o700 });
    const out = join(tmp, `in-${randomUUID()}.wav`);
    try { await exec("/usr/bin/afconvert", ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", path, out]); return readWav(readFileSync(out)); }
    catch (e) { fail("That file could not be read as audio: " + e.message.split("\n")[0], "E_BAD_REQUEST"); }
    finally { rmSync(out, { force: true }); }
  }

  async function transcribe({ path }) {
    await stt.refresh();
    const sm = stt.missing(); if (sm.length) fail(`Voice needs ${sm.join(" and ")}.`, "E_NOT_READY");
    const pcm = await loadAudio(path);
    const r = await stt.transcribe(pcm, { fast: false });
    return { text: r.text, ms: r.ms, seconds: Math.round((pcm.length / 16000) * 10) / 10 };
  }

  /**
   * Run a recording through the whole conversation loop as if it came from the
   * microphone, without touching the microphone or the speaker.
   *   { path, mode?, agent?: false (skip the agent, reply "ok"), keepAudio?: false }
   */
  async function simulate({ path, mode = "push", agent: useAgent = true, speed = 1 }) {
    const sm = stt.missing(); if (sm.length) fail(`Voice needs ${sm.join(" and ")}.`, "E_NOT_READY");
    const pcm = await loadAudio(path);
    const events = [], spokenClips = [], t0 = Date.now();
    let pipe;
    const said = [];
    const heardClip = (id) => { spokenClips.push(id); setTimeout(() => pipe.played(id), 40); };
    const player = { speak: (id, text) => { said.push(text); heardClip(id); }, play: heardClip, stop() {}, pause() {}, resume() {} };
    const env = pipelineEnv(player, (topic, data) => { if (topic === "voice.state" && data.level !== undefined) return; events.push({ t: Date.now() - t0, topic, ...data }); });
    if (!useAgent) env.agent = { ask: async ({ onText }) => { onText?.("Okay."); return { text: "Okay." }; }, stop() {} };
    const realSynth = tts.synth;
    env.tts = { ...tts, synth: async (s) => { said.push(s); return realSynth(s); } };
    env.sessionId = () => `voice-sim-${randomUUID().slice(0, 8)}`;
    pipe = createPipeline({ mode: mode === "background" ? "background" : "push", ...env });

    const [fs] = frames(pcm);
    const silence = new Int16Array(FRAME);
    const feed = async (list) => { for (const f of list) { pipe.push(f); await sleep(FRAME_MS / Math.max(0.25, Math.min(8, speed))); } };
    await feed(Array(25).fill(silence));          // let the noise floor settle
    if (pipe.mode === "push") pipe.ptt(true);
    await feed(fs);
    if (pipe.mode === "push") pipe.ptt(false);
    // Trailing room tone until the turn has been heard, answered and spoken (or nothing happens).
    const deadline = Date.now() + 90_000;
    let quiet = 0;
    while (Date.now() < deadline) {
      await feed([silence]);
      quiet = pipe.busy ? 0 : quiet + 1;
      if (quiet > (pipe.mode === "push" ? 25 : 200)) break;
    }
    const final = events.filter((e) => e.topic === "voice.transcript" && e.final).map((e) => e.text);
    const firstSpeak = events.find((e) => e.topic === "voice.state" && e.state === "speaking");
    const heardAt = events.find((e) => e.topic === "voice.transcript" && e.final);
    const stats = pipe.stats();
    pipe.close();
    return {
      seconds: Math.round((pcm.length / 16000) * 10) / 10, mode: pipe.mode,
      heard: final, said, clips: spokenClips.length, stats,
      ms: { stt: stats.lastSttMs, heard: heardAt?.t ?? null, firstAudio: firstSpeak?.t ?? null, total: Date.now() - t0 },
      states: events.filter((e) => e.topic === "voice.state").map((e) => e.state),
    };
  }

  /** Download the speech model and build the audio helper. Progress on `voice.install`. */
  function install({ model } = {}) {
    if (installing) return installing;
    const name = model || config.get("voice").model;
    if (!MODELS[name]) fail(`Unknown model. Choose one of: ${Object.keys(MODELS).join(", ")}`, "E_BAD_REQUEST");
    installing = (async () => {
      const steps = [];
      if (!stt.bin()) steps.push({ step: "whisper-cli", ok: false, detail: "install it with: brew install whisper-cpp" });
      else steps.push({ step: "whisper-cli", ok: true, detail: stt.bin() });
      try {
        bus.emit("voice.install", { stage: "model", pct: 0, name });
        const r = await stt.download(name, (p) => bus.emit("voice.install", { stage: "model", pct: p.pct, name }));
        steps.push({ step: "model", ok: true, detail: `${name} (${Math.round(r.bytes / 1e6)} MB)${r.cached ? ", already here" : ""}` });
        if (model && model !== config.get("voice").model) config.set("voice", { model });
      } catch (e) { steps.push({ step: "model", ok: false, detail: e.message }); }
      try { bus.emit("voice.install", { stage: "helper", pct: 0 }); await ears.build(); steps.push({ step: "audio helper", ok: true, detail: "built" }); }
      catch (e) { steps.push({ step: "audio helper", ok: false, detail: e.message }); }
      await refreshPermission(true);
      steps.push({ step: "microphone", ok: micPermission === "authorized" || micPermission === "notDetermined", detail: micPermission === "notDetermined" ? "macOS will ask the first time voice starts" : micPermission });
      bus.emit("voice.install", { stage: "done", pct: 100 });
      return { ok: steps.every((s) => s.ok), steps };
    })().finally(() => { installing = null; });
    return installing;
  }

  /* ───────────── wiring ───────────── */

  const offConfig = bus.on("config.changed", ({ data }) => { if (data?.ns === "voice" || data?.namespace === "voice") { live?.helper?.volume(volumeOf()); idle?.helper?.volume(volumeOf()); } });
  const offApproval = bus.on("agent.approval", ({ data }) => { if (live && data?.via === "voice") live.pipeline.approval(data); });

  /* ───────────── voice notes (Telegram) ───────────── */

  /** Can a voice note be understood right now? → [] when yes, else what is missing. */
  async function canHear() { await stt.refresh(); return stt.missing(); }

  /**
   * A voice note (any audio file) → { text, ms, provider }. Decoded with ffmpeg or afconvert,
   * transcribed like the microphone (whisper, or OpenRouter when chosen and switched on).
   */
  async function transcribeNote(file) {
    const sm = await canHear();
    if (sm.length) throw Object.assign(new Error(`voice needs ${sm.join(" and ")}`), { code: "E_NOT_READY" });
    const pcm = await decodeToPcm16k(file, tts.dir);
    if (pcm.length < 16000 * 0.3) return { text: "", ms: 0, provider: null, seconds: pcm.length / 16000 };
    const terms = vocab();
    const r = await stt.transcribe(pcm, { fast: false, prompt: buildPrompt({ terms, wakeWord: config.get("voice").wakeWord }), terms: keyTerms(terms) });
    const text = config.get("voice").correctWords === false ? r.text : correct(r.text, terms).text;
    return { text, ms: r.ms, provider: r.provider || "local", seconds: Math.round((pcm.length / 16000) * 10) / 10, ...(Number.isFinite(r.conf) ? { conf: r.conf } : {}) };
  }

  /**
   * Text → a voice note Telegram plays (OGG/Opus with ffmpeg, MP3 from OpenRouter, else M4A).
   * → { file, mime, name, format, provider, cleanup() }
   */
  async function voiceNote(text, { voice } = {}) {
    const r = await tts.speakToFile(text, { voice });
    if (!r) throw new Error("nothing to say");
    try {
      const note = await encodeVoiceNote(r.file, tts.dir, { kind: r.kind });
      const files = [r.file, note.file];
      return { ...note, provider: r.provider, cleanup: () => { for (const f of files) tts.discard(f); } };
    } catch (e) { tts.discard(r.file); throw e; }
  }

  ctx.services.voice = { status, start, stop, say, transcribe, simulate, install, active: () => !!live, canHear, transcribeNote, voiceNote };

  rpc.handle("voice.status", () => status());
  rpc.handle("voice.start", (p) => start(p || {}));
  rpc.handle("voice.stop", () => stop());
  rpc.handle("voice.say", (p) => say(p?.text));
  rpc.handle("voice.ptt", (p) => { if (!live) fail("Voice is off.", "E_NOT_READY"); if (live.mode !== "push") fail("Push-to-talk is for push mode.", "E_BAD_REQUEST"); live.pipeline.ptt(!!p?.down); return { ok: true }; });
  rpc.handle("voice.interrupt", () => { live?.pipeline.interrupt(); idle?.pipeline.interrupt(); return { ok: true }; });
  rpc.handle("voice.voices", () => voiceList());
  rpc.handle("voice.probe", async () => { try { return await ears.probe({ echoCancel: !!config.get("voice").echoCancel }); } catch (e) { return { ok: false, error: plainAudioError(e.message) }; } });
  rpc.handle("voice.transcribe", (p) => transcribe(p || {}));
  rpc.handle("voice.simulate", (p) => simulate(p || {}));
  rpc.handle("voice.install", (p) => install(p || {}));
  rpc.handle("voice.models", () => Object.entries(MODELS).map(([name, bytes]) => ({ name, mb: Math.round(bytes / 1e6), installed: stt.hasModel(name), current: name === config.get("voice").model })));

  /**
   * Installed macOS voices, the better ones first, with how to get more. Premium and Enhanced
   * voices are downloaded in System Settings → Accessibility → Spoken Content → System voice →
   * Manage Voices; Siri voices are not offered to apps by macOS and never appear here.
   */
  async function voiceList() {
    const r = await ears.voices();
    const rank = { premium: 0, enhanced: 1, default: 2 };
    const lang = String(config.get("voice").language || "en").slice(0, 2);
    const voices = (r.voices || []).slice().sort((a, b) => (a.lang.startsWith(lang) ? 0 : 1) - (b.lang.startsWith(lang) ? 0 : 1) || rank[a.quality] - rank[b.quality] || a.name.localeCompare(b.name));
    return {
      ...r, voices,
      better: voices.filter((v) => v.quality !== "default").length,
      hint: "Better macOS voices: System Settings → Accessibility → Spoken Content → System voice → Manage Voices, then download a Premium or Enhanced voice (for example Zoe, Ava or Evan). Siri voices cannot be used by apps.",
    };
  }

  /** Once the helper exists, the voice field becomes a list of the installed voices. */
  async function describeVoices() {
    if (!ears.built()) return;
    const r = await voiceList();
    const lang = String(config.get("voice").language || "en").slice(0, 2);
    const mine = r.voices.filter((v) => v.lang.startsWith(lang) && !/^com\.apple\.speech\.synthesis\.voice\.(?!Fred|Kathy|Ralph|Albert|Junior)/.test(v.id));
    if (!mine.length) return;
    const seen = new Set();
    const options = [{ value: "", label: `System voice (${r.default || "default"})` }];
    for (const v of mine) {
      const key = v.quality === "default" ? v.name : v.id;
      if (seen.has(key)) continue; seen.add(key);
      options.push({ value: v.quality === "default" ? v.name : v.id, label: `${v.name} · ${v.lang}${v.quality !== "default" ? " · " + v.quality : ""}` });
    }
    describeVoice(config, { sayVoiceOptions: options });
  }

  async function autoStart() {
    // Auto-start only when it cannot prompt or fail noisily.
    await stt.refresh();
    if (stt.missing().length || !ears.built()) return;
    if ((await refreshPermission(true)) !== "authorized") return;
    start({}).catch((e) => log.warn("not started:", e.message));
  }

  return {
    async start() {
      // A helper built from older source is rebuilt now, in the background, so a fix in
      // helper/main.swift reaches the owner on the next daemon start without any steps.
      if (ears.stale()) {
        ears.build().then(() => { log.info("audio helper rebuilt"); describeVoices().catch(() => {}); if (config.get("voice").enabled && !live) autoStart(); })
          .catch((e) => { lastError = e.message; log.warn(e.message); });
      } else describeVoices().catch(() => {});
      if (!config.get("voice").enabled) return;
      await autoStart();
    },
    async stop() { offApproval(); offConfig(); closeIdle(); await stop(); stt.local.unload?.(); tts.sweep(); },
  };
}

/** The Voice settings as the desktop Settings app shows them. */
function describeVoice(config, { sayVoiceOptions } = {}) {
  config.describe?.("voice", {
    title: "Voice", group: "Voice", order: 30,
    fields: [
      { key: "enabled", label: "Listen when Aether starts", type: "bool" },
      { key: "mode", label: "Mode", type: "select", options: [{ value: "background", label: "Hands-free (wake word)" }, { value: "push", label: "Hold to talk" }] },
      { key: "wakeWord", label: "Wake word", type: "text" },
      { key: "stt", label: "Speech recognition", type: "select", help: "Whisper runs on this Mac and audio never leaves it. OpenRouter needs Settings → OpenRouter switched on.", options: [{ value: "local", label: "Whisper on this Mac" }, { value: "openrouter", label: "OpenRouter" }, { value: "auto", label: "Auto (Whisper, OpenRouter if it fails)" }] },
      { key: "tts", label: "Speaking voice", type: "select", help: "The macOS voice is instant and offline. OpenRouter and ElevenLabs sound more natural; if they fail, Aether falls back to the Mac voice.", options: [{ value: "say", label: "macOS voice" }, { value: "openrouter", label: "OpenRouter (free voices first)" }, { value: "elevenlabs", label: "ElevenLabs (needs its key)" }, { value: "auto", label: "Auto (best available)" }] },
      sayVoiceOptions
        ? { key: "sayVoice", label: "macOS voice", type: "select", options: sayVoiceOptions, help: "Premium and Enhanced voices sound far better: System Settings → Accessibility → Spoken Content → System voice → Manage Voices. Siri voices are not available to apps." }
        : { key: "sayVoice", label: "macOS voice", type: "text", help: "A voice name such as Samantha; empty uses the system voice. Download Premium or Enhanced voices in System Settings → Accessibility → Spoken Content → Manage Voices." },
      { key: "openrouterVoice", label: "OpenRouter voice", type: "text", help: "A voice id of the chosen speech model (see the model on openrouter.ai); empty picks one.", advanced: true },
      { key: "rate", label: "Speaking speed", type: "number", min: 120, max: 320, unit: "words/min" },
      { key: "volume", label: "Volume", type: "number", min: 0, max: 1, step: 0.05 },
      { key: "echoCancel", label: "Echo cancellation", type: "bool", help: "macOS voice processing. If your headset or speaker cannot use it, Aether listens without it and says so." },
      { key: "bargeIn", label: "Hear me while Aether talks", type: "bool" },
      { key: "bargeInMode", label: "When I talk over it", type: "select", options: [{ value: "polite", label: "Finish the sentence, then answer me (ignores 'yeah', 'mhm')" }, { value: "instant", label: "Pause straight away" }] },
      { key: "endSilenceMs", label: "Pause that ends a sentence", type: "number", min: 300, max: 2000, unit: "ms", advanced: true },
      { key: "maxWaitMs", label: "Longest pause mid-sentence", type: "number", min: 800, max: 5000, unit: "ms", advanced: true },
      { key: "thinkWaitMs", label: "Pause allowed after 'um…'", type: "number", min: 1000, max: 8000, unit: "ms", advanced: true },
      { key: "adaptivePauses", label: "Learn how long I pause", type: "bool", advanced: true },
      { key: "smartEndOfTurn", label: "Ask the fast model when unsure if I am done", type: "bool", advanced: true },
      { key: "followUpSec", label: "Follow-up window", type: "number", min: 0, max: 120, unit: "s", advanced: true },
      { key: "model", label: "Whisper model", type: "select", options: Object.keys(MODELS).map((m) => ({ value: m, label: m })), advanced: true },
      { key: "canApprove", label: "A spoken yes may approve risky actions", type: "bool", advanced: true },
      { key: "fillers", label: "Say \"one sec\" while working on an answer", type: "bool", help: "A short, varied filler when an answer takes more than a moment, instead of silence." },
      { key: "matchPace", label: "Match my speaking pace", type: "bool", help: "Talks a little quicker with a fast talker and a little slower with a slow one." },
      { key: "prosody", label: "Natural pacing between sentences", type: "bool", help: "A breath after each sentence, a longer one between paragraphs, a lift on questions.", advanced: true },
      { key: "style", label: "How cloud voices speak", type: "text", help: "Tone and pacing for OpenRouter voices that take instructions (OpenAI, Gemini, Fish Audio). Empty: relaxed and conversational. \"off\": none.", advanced: true },
      { key: "correctWords", label: "Fix misheard trading words", type: "bool", help: "\"soul\" → SOL, \"pump fun\" → pump.fun, and tickers of coins held or on the board by sound (\"bunk\" → BONK)." },
      { key: "askAgain", label: "Ask me to repeat when unsure", type: "bool", help: "When the recogniser is not confident, Aether asks instead of guessing." },
      { key: "warmModel", label: "Keep the speech model loaded", type: "bool", help: "Whisper stays in memory between sentences (faster). It talks over pipes only and unloads after 10 idle minutes.", advanced: true },
      { key: "cleanAudio", label: "Clean up the microphone signal", type: "bool", help: "Removes rumble and raises quiet speech before recognition.", advanced: true },
    ],
  });
}
