/**
 * pipeline.js — one voice conversation: frames in, speech out.
 *
 *   microphone frames → VAD → utterance → Whisper → "was that for me, and are
 *   they done?" → agent → sentences → TTS → speaker
 *
 * It has no idea where frames come from or where audio goes, so the same code
 * runs on the live microphone and on a WAV file in tests (voice.simulate).
 *
 * Three layers keep Aether from answering itself: the audio helper cancels its
 * own voice out of the microphone, the VAD raises its bar while Aether speaks,
 * and whatever still gets transcribed is compared with what Aether just said.
 *
 * Privacy: in background mode, speech that was not addressed to Aether is
 * dropped right after transcription. It is not shown, logged or stored.
 *
 * Talking over each other (bargeInMode "polite", the default) works like a phone call:
 * when the owner starts talking while Aether speaks, Aether turns itself down and
 * keeps going. What they said decides what happens next: its own voice coming back or
 * a backchannel ("yeah", "mhm") changes nothing; "stop" stops at once; anything else
 * lets Aether finish the sentence it is on, drop the rest, and answer what was said.
 * "instant" is the old behaviour: pause the moment a voice is heard.
 *
 * End of turn: a pause ends the turn after a time that depends on the words so far
 * (turn.completeness: finished, trailing, "um…") and on how this speaker usually
 * pauses mid-sentence (turn.createPauseModel). Only VAD-detected speech is ever
 * transcribed; silence and noise never reach Whisper.
 *
 * Hearing well: every transcription gets a prompt of the words likely to come up
 * (hints.js: the app's vocabulary, the coins live right now, the last thing Aether
 * said) and the transcript is corrected against them ("bunk" → BONK). When the
 * recogniser is unsure (low confidence) and the owner was clearly talking to
 * Aether, it asks again instead of guessing. With OpenRouter doing the final
 * transcript, the pause checks run on local Whisper and the cloud call starts as
 * soon as the sentence sounds finished, so its answer is usually back by the end
 * of the pause.
 *
 * Sounding like a person: a reply that takes a moment opens with a short filler
 * ("One sec.") instead of dead air; each sentence gets its own pacing (a breath
 * after it, a lift on questions, quicker short reactions); the speaking speed
 * leans towards the owner's own pace; and the agent hears how the owner said it
 * (hesitant, rushed, cut Aether off) along with what they said.
 */
import { createVad, FRAME, RATE } from "./vad.js";
import { cleanTranscript, isPhantom, wake, completeness, waitFor, isEcho, isInterrupt, yesNo, createPauseModel, overlapKind } from "./turn.js";
import { createSplitter, cleanForSpeech, prosody } from "./tts.js";
import { buildPrompt, keyTerms, correct } from "./hints.js";

const MAX_UTTERANCE_MS = 45_000;

/** Short things people say while they look something up. Picked by what was asked, never twice in a row. */
export const FILLERS = {
  check: ["Let me check.", "One sec, pulling that up.", "Okay, let me look.", "Hang on, checking."],
  act: ["On it.", "Okay, doing that now.", "Sure, one sec."],
  think: ["Hmm, one sec.", "Okay, let me think.", "Good question, one sec."],
  long: ["Still on it.", "Almost there.", "Bear with me, nearly done."],
};
export const AGAIN = ["Sorry, I didn't catch that. Say it again?", "Sorry, say that again?", "I missed that, one more time?"];

/** Which kind of filler fits a request. */
export function fillerKind(text) {
  const t = String(text || "").toLowerCase();
  if (/^(buy|sell|open|close|start|stop|turn|switch|set|send|launch|make|move|pause|resume|cancel)\b/.test(t)) return "act";
  if (/\b(how much|balance|price|position|positions|portfolio|wallet|pnl|p and l|profit|doing|trending|chart|market|check|status|holders|volume)\b/.test(t)) return "check";
  return "think";
}

export function createPipeline({ mode = "background", stt, tts, player, agent, llm, config, emit, log, sessionId, approvals, hints = () => ({}) }) {
  const cfg = () => config.get("voice");
  const vad = createVad({ marginDb: cfg().noiseMarginDb });
  const pauses = createPauseModel();
  const polite = () => cfg().bargeInMode !== "instant";
  let cutWait = null, cutRelease = null, lastFailNoticeAt = 0;
  let state = mode === "push" ? "idle" : "listening";
  let utt = null, turn = null, turnSeq = 0, clipSeq = 0, uttSeq = 0;
  let finalizing = 0, followUntil = 0, lastSpokeAt = 0, lastMeterAt = 0, pttDown = false, closed = false, pendingApproval = null;
  const clips = new Map();   // id → { file, turn }
  let spoken = [];           // [{ text, at }] what Aether said recently, for the echo check
  const stats = { utterances: 0, accepted: 0, noise: 0, echo: 0, unaddressed: 0, backchannel: 0, yielded: 0, sttFailed: 0, lastSttMs: 0, unclear: 0, corrected: 0, fillers: 0 };
  let lastFiller = "", ownerWps = 0, lastAgainAt = 0;

  /** What the recogniser should expect right now. */
  function hint() {
    let h = {};
    try { h = hints() || {}; } catch {}
    const terms = h.terms || [];
    const said = spoken.length ? spoken[spoken.length - 1].text : "";
    return { terms, prompt: buildPrompt({ terms, said, wakeWord: cfg().wakeWord }), keys: keyTerms(terms) };
  }
  function fix(text, h) {
    if (cfg().correctWords === false) return text;
    const r = correct(text, h.terms);
    if (r.fixes.length) { stats.corrected++; log.info?.(`heard ${r.fixes.map((f) => `"${f.from}" as ${f.to}`).join(", ")}`); }
    return r.text;
  }
  /** Which recogniser writes the final transcript (the pause checks may use another). */
  const finalVia = () => (typeof stt.order === "function" ? stt.order()[0] : "local") || "local";

  const rest = () => (mode === "push" ? "idle" : "listening");
  function setState(s, extra) { if (closed) return; if (s === state && !extra) return; state = s; emit("voice.state", { state: s, ...extra }); }
  const settle = () => setState(turn ? (turn.playing > 0 ? "speaking" : "thinking") : rest());
  const recentSpoken = () => { const cut = Date.now() - 20_000; spoken = spoken.filter((s) => s.at > cut); return spoken.map((s) => s.text); };
  const windowOpen = () => mode === "push" || Date.now() < followUntil || !!turn;

  /* ───────────── listening ───────────── */

  function pcmOf(u, uptoSamples) {
    const n = Math.min(u.samples, uptoSamples ?? u.samples);
    const out = new Int16Array(n);
    let o = 0;
    for (const f of u.frames) { if (o >= n) break; const take = Math.min(f.length, n - o); out.set(take === f.length ? f : f.subarray(0, take), o); o += take; }
    return out;
  }
  // Up to the last loud frame plus a short tail: trailing silence only slows Whisper down.
  const speechOf = (u) => pcmOf(u, u.lastLoud + RATE * 0.3);

  function beginUtterance(preroll, bargeIn) {
    utt = { id: ++uttSeq, frames: [...preroll], pre: preroll.length * FRAME, samples: preroll.length * FRAME, lastLoud: preroll.length * FRAME, voicedMs: 0, bargeIn, partial: null, partialRunning: false, gaps: [], yielded: false, ducked: false, paused: false, abort: new AbortController() };
    stats.utterances++;
    pauses.reset();
    if (bargeIn && cfg().bargeIn) {
      // Polite: keep talking, quieter, until we know what they said. Instant: stop and listen.
      if (polite() && player.duck) { player.duck(true); utt.ducked = true; }
      else { player.pause(); utt.paused = true; }
    }
    setState("hearing");
  }

  /** Undo what the start of an overlapping utterance did to Aether's voice. */
  function release(u) {
    if (u.ducked) { u.ducked = false; player.duck?.(false); }
    if (u.paused) { u.paused = false; if (turn) player.resume(); }
  }

  function dropUtterance(u, why) {
    if (utt === u) utt = null;
    u.abort.abort();
    vad.end();
    if (why) stats[why]++;
    release(u);
    settle();
  }

  /** The words so far, judged: how long may the pause last before the turn is over. */
  const waitOf = (u, verdict) => waitFor(verdict, cfg(), cfg().adaptivePauses === false ? null : { typicalGapMs: pauses.typical(), gaps: u.gaps });

  /** Transcription failed for good (every provider tried). Say so, at most once a minute. */
  function sttFailed(u, e) {
    stats.sttFailed++;
    const msg = String(e?.message || e || "transcription failed");
    log.warn("transcription failed:", msg);
    emit("voice.error", { stage: "stt", message: `Something is wrong with voice right now (${msg.slice(0, 160)})`, at: Date.now() });
    // Spoken only when the owner is clearly talking to Aether (push mode, or the follow-up window).
    if (Date.now() - lastFailNoticeAt > 60_000 && (mode === "push" || windowOpen())) {
      lastFailNoticeAt = Date.now();
      if (!turn) say("Sorry, something is wrong with my hearing right now.");
    }
  }

  async function partial(u) {
    u.partialRunning = true;
    const loudAt = u.lastLoud;
    const h = u.hint || (u.hint = hint());
    let r;
    try { r = await stt.transcribe(speechOf(u), { fast: true, partial: true, prompt: h.prompt, terms: h.keys, signal: u.abort.signal }); }
    catch (e) { u.partialRunning = false; if (e.code !== "ABORTED" && e.code !== "E_ABORTED") { u.failed = e.message; sttFailed(u, e); } return; }
    u.partialRunning = false;
    if (utt !== u) return;
    stats.lastSttMs = r.ms;
    const text = fix(cleanTranscript(r.text), h);
    // Whisper's own "that was not speech" (no-speech probability high, confidence low).
    const noSpeech = r.nsp > 0.6 && !(r.conf > 0.6);
    if (isPhantom(text, u.voicedMs) || noSpeech) { if (u.lastLoud === loudAt) dropUtterance(u, "noise"); return; }
    const verdict = completeness(text);
    u.partial = { text, loudAt, verdict, waitMs: waitOf(u, verdict), provider: r.provider || "local", conf: r.conf };
    // The final transcript comes from another recogniser (OpenRouter): start it now, while the pause runs.
    if (u.partial.provider !== finalVia() && (verdict === "complete" || verdict === "likely") && !u.spec) {
      const spec = { loudAt, promise: stt.transcribe(speechOf(u), { fast: false, prompt: h.prompt, terms: h.keys, signal: u.abort.signal }) };
      spec.promise.catch(() => {});
      u.spec = spec;
    }
    if (windowOpen() || wake(text, cfg().wakeWord).woke) emit("voice.transcript", { text, final: false, at: Date.now() });
    // They are really talking over Aether (not its echo, not "mhm"): finish this sentence, then listen.
    if (u.bargeIn && u.ducked && !u.yielded && turn && overlapKind(text, recentSpoken(), { askedQuestion: askedQuestion() }) === "speech") yieldTurn(u);
    // Words alone can't always tell "done" from "thinking"; ask the fast model while the pause lasts.
    if (verdict === "unsure" && cfg().smartEndOfTurn && llm && (await llm.available())) {
      const p = u.partial;
      const a = await llm.text({
        system: "You decide whether a person talking to a voice assistant has finished their turn. Reply with one word: DONE if the utterance is a complete request or answer, MORE if they are clearly mid-sentence.",
        user: text, maxTokens: 16, timeoutMs: 1500,
      });
      if (utt === u && u.partial === p && a) p.waitMs = /more/i.test(a) ? Math.max(cfg().maxWaitMs, p.waitMs) : waitOf(u, "complete");
    }
  }

  async function finalize(u) {
    if (utt !== u) return;
    utt = null; vad.end();
    let text, conf;
    const h = u.hint || hint();
    const fresh = u.partial && u.partial.loudAt === u.lastLoud;
    if (fresh && u.partial.provider === finalVia()) { text = u.partial.text; conf = u.partial.conf; } // nothing new since the pause check
    else {
      setState("thinking");
      finalizing++;
      try {
        let r = null;
        if (u.spec && u.spec.loudAt === u.lastLoud) r = await u.spec.promise.catch(() => null);
        if (!r) { u.abort.abort(); r = await stt.transcribe(speechOf(u), { fast: !fresh, prompt: h.prompt, terms: h.keys }); }
        text = fix(cleanTranscript(r.text), h); conf = r.conf; stats.lastSttMs = r.ms;
      } catch (e) {
        if (fresh) { text = u.partial.text; conf = u.partial.conf; } // the cloud failed: the local words will do
        else { finalizing--; sttFailed(u, e); return dropUtterance(u, null); }
      }
      finalizing--;
      u.abort.abort();
    }
    if (closed) return;
    handle(u, text, conf);
  }

  /** Did the recogniser have too little to go on? Short utterances need more certainty. */
  function unclear(text, conf) {
    if (!Number.isFinite(conf) || cfg().askAgain === false) return false;
    const n = text.split(/\s+/).filter(Boolean).length;
    return conf < (n <= 3 ? 0.55 : 0.45);
  }

  function handle(u, text, conf) {
    if (isPhantom(text, u.voicedMs)) return dropUtterance(u, "noise");
    // A yes or no to a question Aether has finished asking is an answer, even though the question contained the word.
    const answering = !!pendingApproval && cfg().canApprove && !u.bargeIn && yesNo(text) !== null;
    if (!answering && (u.bargeIn || Date.now() - lastSpokeAt < 1500) && isEcho(text, recentSpoken())) return dropUtterance(u, "echo");
    // "yeah", "mhm" while Aether talks: it is listening, not asking for anything.
    if (u.bargeIn && !answering && !u.yielded && overlapKind(text, [], { askedQuestion: askedQuestion() }) === "backchannel") return dropUtterance(u, "backchannel");

    if (pendingApproval && cfg().canApprove) {
      const yn = yesNo(text);
      if (yn !== null) {
        const a = pendingApproval; pendingApproval = null;
        emit("voice.transcript", { text, final: true, at: Date.now() });
        try { approvals?.resolve(a.id, yn, false); } catch (e) { log.warn("approval:", e.message); }
        release(u);
        return settle();
      }
    }

    let ask = text;
    if (mode !== "push") {
      const w = wake(text, cfg().wakeWord);
      if (!w.woke && !windowOpen()) return dropUtterance(u, "unaddressed");
      if (w.woke) ask = w.rest;
    }
    // Clearly meant for Aether but too unclear to act on: ask, the way a person would (not twice in a row).
    if (unclear(text, conf) && !u.bargeIn && Date.now() - lastAgainAt > 15_000) {
      stats.unclear++;
      lastAgainAt = Date.now();
      emit("voice.transcript", { text, final: true, unclear: true, at: Date.now() });
      followUntil = Date.now() + cfg().followUpSec * 1000;
      release(u);
      say(AGAIN[Math.floor(Math.random() * AGAIN.length)]);
      return;
    }
    stats.accepted++;
    followUntil = Date.now() + cfg().followUpSec * 1000;
    emit("voice.transcript", { text, final: true, at: Date.now() });
    if (isInterrupt(text)) { release(u); interrupt(); return settle(); }
    // Talking over an answer: let the sentence on the speaker finish, then answer this.
    const over = u.bargeIn && turn ? turn : null;
    if (over && !u.yielded && polite()) yieldTurn(u);
    if (u.ducked) { u.ducked = false; player.duck?.(false); }
    u.paused = false;
    const cues = cuesOf(u, ask, conf);
    // "Um, what's…": the filler at the start is how they began, not part of the request.
    const bare = ask.replace(/^(?:u+h*m+|u+h+|a+h+|e+r+m*|hmm+|mm+)\b[,.…\s]*/i, "").trim();
    if (bare !== ask) ask = bare ? bare[0].toUpperCase() + bare.slice(1) : "";
    if (!ask) { say("Yes?"); return; } // just the name
    startTurn(ask, { ...(u.interrupted ? { interrupted: u.interrupted } : {}), cues });
  }

  /** How the owner said it, for the agent: pace, hesitation, a short reaction. Also tracks their pace. */
  function cuesOf(u, text, conf) {
    const words = text.split(/\s+/).filter(Boolean).length;
    const sec = Math.max(0.3, u.voicedMs / 1000);
    const wps = words / sec;
    if (words >= 4) ownerWps = ownerWps ? ownerWps * 0.7 + wps * 0.3 : wps;
    const fillers = (text.match(/\b(um+|uh+|ah+|er+|erm|hmm+|like|you know|i mean)\b/gi) || []).length;
    const c = {};
    if (words >= 4 && wps > 3.6) c.pace = "fast";
    else if (words >= 4 && wps < 2.0) c.pace = "slow";
    if (fillers >= 2 || u.gaps.length >= 3) c.hesitant = true;
    if (words <= 3) c.short = true;
    if (Number.isFinite(conf) && conf < 0.6) c.unsureHearing = true;
    return c;
  }

  /** Speaking speed leans a little towards the owner's own (voice.matchPace). */
  function paceMul() {
    if (cfg().matchPace === false || !ownerWps) return 1;
    return Math.max(0.92, Math.min(1.08, 1 + (ownerWps - 3.0) * 0.06));
  }

  /** Is the sentence Aether is saying now a question? Then "yes" is an answer, not a backchannel. */
  function askedQuestion() { const last = turn?.said?.[turn.said.length - 1]; return !!last && /\?\s*$/.test(last); }

  /**
   * The owner took the floor: stop the agent's reply, let the sentence on the speaker finish
   * (player.cut), drop the rest. The next turn starts speaking only once that sentence is done.
   */
  function yieldTurn(u) {
    const t = turn;
    u.yielded = true;
    if (!t) return;
    stats.yielded++;
    u.interrupted = { said: t.said.join(" ").slice(0, 600), heardAt: Date.now() };
    t.cancelled = true; turn = null;
    if (!t.agentDone && t.viaAgent) { try { agent.stop(t.sessionId); } catch {} }
    t.resolve?.();
    followUntil = Math.max(followUntil, Date.now() + cfg().followUpSec * 1000);
    if (player.cut) {
      cutWait = new Promise((r) => { cutRelease = r; });
      const timer = setTimeout(() => cutDone(), 15_000); timer.unref?.();
      player.cut();
    } else { player.stop(); vad.setSpeaking(false); }
    lastSpokeAt = Date.now();
  }

  /** The speaker finished the sentence it was on after a cut. */
  function cutDone() {
    const r = cutRelease; cutRelease = null; cutWait = null;
    for (const [id, c] of clips) if (!turn || c.turn !== turn) { clips.delete(id); tts.discard(c.file); }
    if (!turn || turn.playing === 0) vad.setSpeaking(false);
    lastSpokeAt = Date.now();
    r?.();
  }

  /** Feed one 20 ms frame (Int16Array of 320 samples). */
  function push(frame) {
    if (closed) return;
    const v = vad.push(frame);
    const now = Date.now();
    if (now - lastMeterAt >= 100 && (state === "listening" || state === "hearing" || state === "idle")) { lastMeterAt = now; emit("voice.state", { state, level: Math.round(v.level * 100) / 100 }); }

    if (mode === "push") {
      if (v.inSpeech) vad.end(); // the key decides, not the VAD
      if (pttDown && utt) { utt.frames.push(frame); utt.samples += FRAME; if (v.loud) { utt.lastLoud = utt.samples; utt.voicedMs += 20; } if (utt.samples / (RATE / 1000) >= MAX_UTTERANCE_MS) ptt(false); }
      return;
    }

    if (!utt) { if (v.onset) beginUtterance(vad.takePreroll(), !!turn && turn.playing > 0); return; }
    const u = utt;
    u.frames.push(frame); u.samples += FRAME; u.voicedMs = v.voicedMs;
    if (v.loud) u.lastLoud = u.samples;
    const gap = pauses.frame(v.loud);
    if (gap) u.gaps.push(gap);
    if (u.samples / (RATE / 1000) >= MAX_UTTERANCE_MS) return void finalize(u);
    if (u.failed && v.silenceMs >= cfg().maxWaitMs) return dropUtterance(u, null);
    const fresh = u.partial && u.partial.loudAt === u.lastLoud;
    if (!fresh && !u.partialRunning && !u.failed && v.silenceMs >= Math.max(300, cfg().endSilenceMs - 250)) partial(u);
    else if (fresh && v.silenceMs >= u.partial.waitMs) finalize(u);
  }

  /** Push-to-talk: hold to speak, release to send. */
  function ptt(down) {
    if (mode !== "push" || closed) return;
    if (down && !pttDown) { pttDown = true; beginUtterance(vad.takePreroll(), !!turn && turn.playing > 0); if (turn) interrupt(); setState("hearing"); }
    else if (!down && pttDown) { pttDown = false; const u = utt; if (u) { if (u.samples - u.pre < RATE * 0.25) dropUtterance(u, null); else finalize(u); } }
  }

  /* ───────────── speaking ───────────── */

  /**
   * Queue a sentence. opts: { paragraph: it ends a paragraph, filler: a short stock line (kept as a cached
   * clip for cloud voices, so it plays at once) }.
   */
  function enqueue(t, sentence, opts = {}) {
    t.chain = t.chain.then(async () => {
      if (t.cancelled || closed) return;
      if (opts.filler && t.realStarted) return; // the answer got there first
      if (cutWait) await cutWait; // the previous answer is finishing its last sentence
      if (t.cancelled || closed) return;
      if (!opts.filler) t.realStarted = true;
      // The built-in voice is synthesised by the speaker itself (fast); anything else arrives as a clip.
      const direct = !!player.speak && !(await tts.wantsCloud());
      let file = null;
      const pro = cfg().prosody === false ? { pauseMs: 0, pitch: 1, rate: 1 } : prosody(sentence, { paragraph: !!opts.paragraph });
      if (direct) { sentence = cleanForSpeech(sentence); if (!sentence) return; }
      else {
        const previous = t.said.length ? t.said[t.said.length - 1] : "";
        try { file = opts.filler && tts.cached ? await tts.cached(sentence) : await tts.synth(sentence, { previous, rate: pro.rate * paceMul() }); } catch (e) { log.warn("speech failed:", e.message); }
        if (!file) return;
      }
      if (t.cancelled || closed) return tts.discard(file);
      const id = `${t.id}-${++clipSeq}`;
      clips.set(id, { file, turn: t });
      t.playing++; t.said.push(sentence);
      spoken.push({ text: sentence, at: Date.now() });
      vad.setSpeaking(true);
      if (!utt) setState("speaking");
      if (direct) player.speak(id, sentence, { rate: pro.rate * paceMul(), pitch: pro.pitch, pauseMs: pro.pauseMs }); else player.play(id, file);
    });
  }

  function finish(t) {
    if (turn !== t || !t.agentDone || t.playing > 0) return;
    turn = null;
    vad.setSpeaking(false);
    lastSpokeAt = Date.now();
    followUntil = Date.now() + cfg().followUpSec * 1000;
    t.resolve?.();
    if (!utt) setState(rest());
  }

  /** The speaker finished (or failed) a clip. */
  function played(id) {
    const c = clips.get(id);
    if (!c) return;
    clips.delete(id); tts.discard(c.file);
    c.turn.playing = Math.max(0, c.turn.playing - 1);
    lastSpokeAt = Date.now();
    finish(c.turn);
  }

  /** Stop talking and stop the agent's current reply. */
  function interrupt() {
    const t = turn;
    if (cutRelease) { player.stop(); cutDone(); } // a sentence that was allowed to finish: not any more
    if (!t) return;
    t.cancelled = true; turn = null;
    player.stop();
    for (const [id, c] of clips) if (c.turn === t) { clips.delete(id); tts.discard(c.file); }
    if (!t.agentDone && t.viaAgent) { try { agent.stop(t.sessionId); } catch {} }
    vad.setSpeaking(false);
    lastSpokeAt = Date.now();
    t.resolve?.();
  }

  function newTurn(extra) {
    if (turn) interrupt(); // after a yield there is no turn, and the sentence being finished keeps playing
    let resolve; const done = new Promise((r) => (resolve = r));
    turn = { id: ++turnSeq, cancelled: false, chain: Promise.resolve(), playing: 0, agentDone: false, said: [], reply: "", resolve, done, ...extra };
    return turn;
  }

  /**
   * `extra.interrupted` = { said } when the owner talked over the previous answer; `extra.cues` = how
   * they said it (cuesOf). Both reach the agent as a note next to the words.
   */
  function startTurn(text, extra) {
    const sid = sessionId();
    const t = newTurn({ viaAgent: true, sessionId: sid, heard: text, startedAt: Date.now() });
    setState("thinking");
    const splitter = createSplitter((s, o) => { if (!t.firstSentenceAt) t.firstSentenceAt = Date.now(); enqueue(t, s, o); });
    scheduleFillers(t, text);
    Promise.resolve()
      .then(() => agent.ask({ text, via: "voice", sessionId: sid, ...(extra?.interrupted ? { interrupted: extra.interrupted } : {}), ...(extra?.cues && Object.keys(extra.cues).length ? { cues: extra.cues } : {}), onText: (d) => { if (!t.cancelled) splitter.feed(d); } }))
      .then((r) => { if (t.cancelled) return; t.reply = r?.text || ""; splitter.end(); })
      .catch((e) => { if (t.cancelled) return; log.warn("agent:", e.message); enqueue(t, "Sorry, I could not answer that. " + (/key/i.test(e.message) ? "My Anthropic key is missing." : "")); })
      .finally(() => { t.agentDone = true; t.chain.then(() => finish(t)); });
    return t;
  }

  /**
   * No words yet after a moment: say a short filler so there is no dead air, and once more if the
   * answer is still a long way off. Never when the answer has started, never the same line twice running.
   */
  function scheduleFillers(t, text) {
    if (cfg().fillers === false) return;
    const after = Math.max(500, Number(cfg().fillerAfterMs) || 1300);
    const pickFrom = (list) => { const opts = list.filter((x) => x !== lastFiller); const f = opts[Math.floor(Math.random() * opts.length)] || list[0]; lastFiller = f; return f; };
    const fire = (kind) => {
      if (turn !== t || t.cancelled || t.firstSentenceAt || t.agentDone) return;
      stats.fillers++;
      enqueue(t, pickFrom(FILLERS[kind]), { filler: true });
    };
    const a = setTimeout(() => fire(fillerKind(text)), after);
    const b = setTimeout(() => fire("long"), after + 7000);
    a.unref?.(); b.unref?.();
    t.done.then(() => { clearTimeout(a); clearTimeout(b); });
  }

  /** Speak a line that did not come from the agent ("Yes?", voice.say). */
  function say(text) {
    const t = newTurn({ viaAgent: false });
    const splitter = createSplitter((s) => enqueue(t, s));
    splitter.feed(String(text || "")); splitter.end();
    t.agentDone = true;
    t.chain.then(() => finish(t));
    return t.done;
  }

  /** The agent wants a yes/no for something risky it started from a voice turn. */
  function approval(a) {
    if (a.status !== "pending") { if (pendingApproval?.id === a.id) pendingApproval = null; return; }
    pendingApproval = a;
    const line = cfg().canApprove ? `I need your OK to ${a.title}. Say yes to allow it, or no to refuse.` : `I need your OK on screen to ${a.title}.`;
    if (turn && !turn.cancelled) enqueue(turn, line); else say(line);
  }

  function close() {
    interrupt();
    if (utt) { utt.abort.abort(); utt = null; }
    closed = true;
    for (const [, c] of clips) tts.discard(c.file);
    clips.clear();
  }

  return {
    push, ptt, say, interrupt, played, approval, close, startTurn, cutDone,
    get state() { return state; },
    get turn() { return turn; },
    get busy() { return !!turn || !!utt || finalizing > 0; },
    stats: () => ({ ...stats, floorDb: Math.round(vad.floorDb), typicalPauseMs: pauses.typical(), ownerWordsPerSec: Math.round(ownerWps * 10) / 10, paceMul: Math.round(paceMul() * 100) / 100 }),
    mode,
  };
}
