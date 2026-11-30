/**
 * Voice, without a microphone, a speaker or Whisper: the detector, the turn
 * rules, the speech cleaner and the whole conversation loop on synthetic audio
 * with stand-ins for transcription, the agent and the speaker.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createVad, frames, rmsDb, zcr, FRAME, RATE } from "../src/voice/vad.js";
import { wake, completeness, waitFor, isEcho, isInterrupt, isPhantom, cleanTranscript, yesNo, createPauseModel, isBackchannel, overlapKind } from "../src/voice/turn.js";
import { cleanForSpeech, createSplitter } from "../src/voice/tts.js";
import { wavBytes, readWav } from "../src/voice/stt.js";
import { createPipeline } from "../src/voice/pipeline.js";

/* ───────────── synthetic audio ───────────── */

let seed = 42;
const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296 - 0.5; };
/** A voice-like sound: a 140 Hz tone with harmonics and syllable rhythm. */
function voice(sec, amp = 6000) {
  const out = new Int16Array(Math.round(sec * RATE));
  for (let i = 0; i < out.length; i++) {
    const t = i / RATE;
    const syllable = 0.55 + 0.45 * Math.sin(2 * Math.PI * 3.5 * t);
    out[i] = amp * syllable * (Math.sin(2 * Math.PI * 140 * t) + 0.5 * Math.sin(2 * Math.PI * 280 * t) + 0.25 * Math.sin(2 * Math.PI * 420 * t)) / 1.75;
  }
  return out;
}
const quiet = (sec, amp = 12) => Int16Array.from({ length: Math.round(sec * RATE) }, () => rnd() * amp);
const hiss = (sec, amp = 5000) => Int16Array.from({ length: Math.round(sec * RATE) }, () => rnd() * amp * 2);
const tone = (sec, amp) => Int16Array.from({ length: Math.round(sec * RATE) }, (_, i) => amp * Math.sin((2 * Math.PI * 150 * i) / RATE));
const hum = (sec, amp = 600) => Int16Array.from({ length: Math.round(sec * RATE) }, (_, i) => amp * Math.sin((2 * Math.PI * 100 * i) / RATE));
const cat = (...parts) => { const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };
const add = (a, b) => a.map((x, i) => Math.max(-32768, Math.min(32767, x + (b[i] || 0))));

function runVad(pcm, opts) {
  const vad = createVad(opts);
  const [fs] = frames(pcm);
  const onsets = [];
  let speechFrames = 0;
  fs.forEach((f, i) => { const v = vad.push(f); if (v.onset) onsets.push(i * 20); if (v.inSpeech) speechFrames++; if (v.inSpeech && v.silenceMs >= 700) vad.end(); });
  return { onsets, speechMs: speechFrames * 20, vad };
}

/* ───────────── detector ───────────── */

test("vad: levels and zero crossings", () => {
  assert.equal(rmsDb(new Int16Array(FRAME)), -96);
  assert.ok(Math.abs(rmsDb(Int16Array.from({ length: FRAME }, () => 32767)) - 0) < 0.1);
  assert.ok(zcr(voice(0.02)) < 0.15, "a voiced sound crosses zero rarely");
  assert.ok(zcr(hiss(0.02)) > 0.35, "hiss crosses zero often");
});

test("vad: speech starts once, within a few frames, after silence", () => {
  const { onsets } = runVad(cat(quiet(1), voice(1.5), quiet(1.5)));
  assert.equal(onsets.length, 1);
  assert.ok(onsets[0] >= 1000 && onsets[0] <= 1240, `onset at ${onsets[0]} ms`);
});

test("vad: silence, a click and hiss are not speech", () => {
  assert.equal(runVad(quiet(4)).onsets.length, 0);
  const click = cat(quiet(1), voice(0.06, 20000), quiet(2));
  assert.equal(runVad(click).onsets.length, 0, "a 60 ms bang is too short");
  assert.equal(runVad(cat(quiet(1), hiss(2), quiet(1))).onsets.length, 0, "unvoiced noise is not speech");
});

test("vad: a steady hum becomes the new silence, and a voice over it is still heard", () => {
  const { vad, speechMs } = runVad(cat(quiet(1), hum(12)));
  assert.equal(vad.inSpeech, false, "the hum is not held as speech");
  assert.ok(speechMs < 4000, `hum counted as speech for ${speechMs} ms`);
  const room = hum(20);
  const talk = cat(new Int16Array(RATE * 14), voice(2, 9000), new Int16Array(RATE * 4));
  const { onsets } = runVad(cat(quiet(1), add(room, talk)));
  assert.ok(onsets.some((t) => t > 14_500 && t < 16_000), `voice over hum found at ${onsets.join(",")}`);
});

test("vad: the bar is higher while V is speaking", () => {
  // A room at about -51 dB with a sound at about -39 dB: clear of the normal bar, under the raised one.
  const room = quiet(6, 300);
  const faint = add(room, cat(new Int16Array(RATE * 3.5), tone(1.5, 520), new Int16Array(RATE)));
  assert.equal(runVad(faint).onsets.length, 1, "a faint voice is heard normally");
  const vad = createVad();
  vad.setSpeaking(true);
  let onsets = 0;
  for (const f of frames(faint)[0]) if (vad.push(f).onset) onsets++;
  assert.equal(onsets, 0, "the same faint sound is ignored during playback");
});

/* ───────────── turn rules ───────────── */

test("wake word: forms Whisper really produces, and near misses", () => {
  assert.deepEqual(wake("Aether, what is the portfolio?"), { woke: true, rest: "What is the portfolio?" });
  assert.deepEqual(wake("Hey Aether what's the balance"), { woke: true, rest: "What's the balance" });
  assert.equal(wake("Hey ether open the feed").rest, "Open the feed");
  assert.equal(wake("okay Aether").woke, true);
  assert.equal(wake("okay Aether").rest, "");
  assert.equal(wake("Aether.").woke, true);
  for (const s of ["I think we should order pizza tonight.", "the feed is busy today", "it went into the ether", "either one is fine with me", "via the wallet"]) assert.equal(wake(s).woke, false, s);
  assert.equal(wake("I told Aether yesterday that it was fine").woke, false, "mentioning the name is not addressing it");
  assert.deepEqual(wake("What is the balance, Aether?"), { woke: true, rest: "What is the balance" });
  assert.equal(wake("So, Aether, close it").rest, "Close it");
  assert.equal(wake("Jarvis, status", "jarvis").woke, true, "the owner can rename it");
  assert.equal(wake("Aether, status", "v").woke, true);
});

test("end of turn: finished sentences wait less than trailing ones", () => {
  assert.equal(completeness("What is the portfolio at?"), "complete");
  assert.equal(completeness("Open the trenches and"), "incomplete");
  assert.equal(completeness("Open the trenches and."), "incomplete", "Whisper's full stop does not finish a dangling sentence");
  assert.equal(completeness("I want to buy, um"), "thinking", "a trailing filler means they are still thinking");
  assert.equal(completeness("Buy the, uh..."), "thinking");
  assert.equal(completeness("so let me think"), "thinking");
  assert.equal(completeness("Close the dog position."), "complete");
  const cfg = { endSilenceMs: 700, maxWaitMs: 2200 };
  assert.equal(waitFor("thinking", cfg), 3500, "thinking gets the longest pause");
  assert.equal(waitFor("complete", cfg), 700);
  assert.equal(waitFor("incomplete", cfg), 2200);
  assert.ok(waitFor("likely", cfg) > 700 && waitFor("unsure", cfg) > waitFor("likely", cfg) && waitFor("unsure", cfg) < 2200);
});

test("phantoms, interrupts, yes and no", () => {
  assert.equal(cleanTranscript(" [BLANK_AUDIO] (wind blowing) hello *music* "), "hello");
  assert.equal(isPhantom("", 900), true);
  assert.equal(isPhantom("Thank you.", 200), true, "Whisper's favourite hallucination on a short noise");
  assert.equal(isPhantom("Open the trenches", 900), false);
  assert.equal(isInterrupt("stop"), true);
  assert.equal(isInterrupt("Aether, be quiet"), true);
  assert.equal(isInterrupt("stop the trench trader"), false, "a request that begins with stop is still a request");
  assert.equal(yesNo("Yes, go ahead."), true);
  assert.equal(yesNo("no don't"), false);
  assert.equal(yesNo("maybe later"), null);
  assert.equal(yesNo("yes but not the second one"), null, "a yes with conditions is not a yes");
  assert.equal(yesNo("no problem do it"), null);
});

test("echo: V's own words are recognised, the owner's are not", () => {
  const said = ["The paper portfolio is up four percent today.", "Two positions are open."];
  assert.equal(isEcho("the paper portfolio is up 4% today", said.map((s) => s.replace("four percent", "4%"))), true);
  assert.equal(isEcho("portfolio is up four percent", said), true);
  assert.equal(isEcho("positions are open", said), true);
  assert.equal(isEcho("close both of them now", said), false);
  assert.equal(isEcho("stop", ["I will stop the trader now."]), false, "an interruption is never treated as echo");
});

/* ───────────── speech text ───────────── */

test("cleanForSpeech: reads like a person would say it", () => {
  assert.equal(cleanForSpeech("**Up** +12.5% on `BONK`, see [the chart](https://x.io/a)."), "Up 13 percent on BONK, see the chart.");
  assert.equal(cleanForSpeech("Gained +4.25% and -3%."), "Gained 4.3 percent and minus 3 percent.");
  assert.equal(cleanForSpeech("Bought 0.1 SOL of 7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU"), "Bought 0.1 sol of the address ending in g A s U");
  assert.equal(cleanForSpeech("Mint: 9zQ5vYpTn3Lm8wXcR4dKfHs2BgNj6uEa1tVqWoZipump"), "Mint: the mint ending in pump");
  assert.equal(cleanForSpeech("Docs (https://docs.example.app/x)."), "Docs, a link.");
  assert.equal(cleanForSpeech("```js\nlet a = 1\n```"), "I put the code on screen.");
  assert.equal(cleanForSpeech("🚀🚀"), "");
});

test("splitter: sentences come out as they complete, code is never read", () => {
  const out = [];
  const s = createSplitter((x) => out.push(x));
  for (const ch of "The portfolio is at 1.25 sol. That is up 3.5% today, e.g. from the DOG trade. ") s.feed(ch);
  assert.deepEqual(out, ["The portfolio is at 1.25 sol.", "That is up 3.5 percent today, for example from the DOG trade."]);
  s.feed("Here it is:\n```py\nprint('x')\n```\nDone");
  s.end();
  assert.deepEqual(out.slice(2), ["Here it is:", "I put the code on screen.", "Done"]);
});

test("wav: round trip", () => {
  const pcm = voice(0.5);
  const back = readWav(wavBytes(pcm));
  assert.equal(back.length, pcm.length);
  assert.equal(back[1234], pcm[1234]);
  assert.throws(() => readWav(Buffer.from("not a wav file at all, sorry........................")));
});

/* ───────────── the conversation loop ───────────── */

function rig({ mode = "background", heard = [], reply = "Done.", config = {}, hold = false, llm = null, polite = false } = {}) {
  const cfg = { wakeWord: "v", followUpSec: 25, endSilenceMs: 700, maxWaitMs: 2200, noiseMarginDb: 9, smartEndOfTurn: true, bargeIn: true, canApprove: false, ...config };
  const log = Object.assign(() => {}, { info() {}, warn() {}, error() {} });
  const events = [], asked = [], spoke = [], calls = [], approvals = [];
  let pipe;
  const waiting = [];
  const player = {
    speak(id, text) { spoke.push(text); if (hold) waiting.push(id); else setTimeout(() => pipe.played(id), 1); },
    play(id) { calls.push("play"); setTimeout(() => pipe.played(id), 1); },
    stop() { calls.push("stop"); waiting.length = 0; }, pause() { calls.push("pause"); }, resume() { calls.push("resume"); },
  };
  if (polite) {
    // Like the audio helper: duck turns V down; cut finishes the sentence playing, drops the rest, reports back.
    player.duck = (on) => calls.push(on ? "duck" : "unduck");
    player.cut = () => { calls.push("cut"); const first = waiting.shift(); const dropped = waiting.splice(0); setTimeout(() => { if (first) { calls.push("finished:" + first); pipe.played(first); } for (const id of dropped) calls.push("dropped:" + id); pipe.cutDone(); }, 5); };
  }
  let sttRuns = 0;
  // One line of `heard` per utterance: an utterance is transcribed once when its pause check is still fresh.
  const stt = { async transcribe() { sttRuns++; await new Promise((r) => setImmediate(r)); return { text: heard.length > 1 ? heard.shift() : heard[0] ?? "", ms: 5 }; } };
  const tts = { wantsCloud: async () => false, synth: async () => null, discard() {} };
  const agent = {
    async ask(a) { asked.push(a); const text = typeof reply === "function" ? await reply(a) : reply; a.onText?.(text); return { text }; },
    stop(id) { calls.push("agent.stop:" + id); },
  };
  pipe = createPipeline({ mode, stt, tts, player, agent, llm, config: { get: () => cfg }, emit: (topic, data) => { if (data.level === undefined) events.push({ topic, ...data }); }, log, sessionId: () => "voice-test", approvals: { resolve: (...a) => { approvals.push(a); return true; } } });
  const feed = async (pcm) => { for (const f of frames(pcm)[0]) { pipe.push(f); await new Promise((r) => setImmediate(r)); } };
  const idle = async (ms = 400) => { const end = Date.now() + ms; while (pipe.busy && Date.now() < end) await new Promise((r) => setTimeout(r, 5)); };
  const finals = () => events.filter((e) => e.topic === "voice.transcript" && e.final).map((e) => e.text);
  return { pipe, feed, idle, events, asked, spoke, calls, approvals, finals, cfg, finishPlayback: () => { for (const id of waiting.splice(0)) pipe.played(id); }, sttRuns: () => sttRuns };
}
const utterance = (sec = 1.6, tail = 3.2) => cat(quiet(0.6), voice(sec), quiet(tail));

test("background: speech that is not for V is dropped and never shown", async () => {
  const r = rig({ heard: ["I think we should order pizza tonight."] });
  await r.feed(utterance()); await r.idle();
  assert.equal(r.asked.length, 0);
  assert.equal(r.events.filter((e) => e.topic === "voice.transcript").length, 0, "no transcript leaves the pipeline");
  assert.equal(r.pipe.stats().unaddressed, 1);
  assert.equal(r.pipe.state, "listening");
  r.pipe.close();
});

test("background: the wake word starts a turn, and follow-ups need no wake word", async () => {
  const r = rig({ heard: ["Aether, how is the portfolio?", "And the open positions?"], reply: "It is up **4%** today. Two positions are open." });
  await r.feed(utterance()); await r.idle();
  assert.equal(r.asked.length, 1);
  assert.equal(r.asked[0].text, "How is the portfolio?");
  assert.equal(r.asked[0].via, "voice");
  assert.deepEqual(r.spoke, ["It is up 4 percent today.", "Two positions are open."]);
  assert.deepEqual(r.finals(), ["Aether, how is the portfolio?"]);
  assert.equal(r.pipe.state, "listening");
  await r.feed(utterance()); await r.idle();
  assert.equal(r.asked.length, 2, "the follow-up window is open");
  assert.equal(r.asked[1].text, "And the open positions?");
  r.pipe.close();
});

test("background: just the name gets a short acknowledgement", async () => {
  const r = rig({ heard: ["Aether."] });
  await r.feed(utterance(0.5)); await r.idle();
  assert.equal(r.asked.length, 0);
  assert.deepEqual(r.spoke, ["Yes?"]);
  r.pipe.close();
});

test("background: Whisper's phantom text on noise is ignored", async () => {
  const r = rig({ heard: ["[BLANK_AUDIO]"] });
  await r.feed(utterance(0.4)); await r.idle();
  assert.equal(r.asked.length, 0);
  assert.equal(r.pipe.stats().noise, 1);
  r.pipe.close();
});

test("a trailing sentence gets more time than a finished one", async () => {
  const done = rig({ heard: ["Aether, open the trenches."] });
  await done.feed(cat(quiet(0.6), voice(1.6), quiet(1.2))); await done.idle();
  assert.equal(done.asked.length, 1, "a finished sentence is taken after a short pause");
  done.pipe.close();
  const trailing = rig({ heard: ["Aether, open the trenches and"] });
  await trailing.feed(cat(quiet(0.6), voice(1.6), quiet(1.2)));
  assert.equal(trailing.asked.length, 0, "an unfinished sentence is still being listened to");
  await trailing.feed(quiet(1.6)); await trailing.idle();
  assert.equal(trailing.asked.length, 1, "…until the long pause runs out");
  trailing.pipe.close();
});

test("the fast model breaks the tie when the words cannot", async () => {
  let asks = 0;
  const llm = { available: async () => true, text: async () => { asks++; return "MORE"; } };
  const r = rig({ heard: ["Aether, the one from yesterday"], llm });
  await r.feed(cat(quiet(0.6), voice(1.6), quiet(1.5)));
  assert.ok(asks >= 1, "it was consulted");
  assert.equal(r.asked.length, 0, "MORE keeps listening");
  await r.feed(quiet(1.5)); await r.idle();
  assert.equal(r.asked.length, 1);
  r.pipe.close();
});

test("own voice: what V just said is not taken as a new request", async () => {
  // The speaker leaks into the microphone and Whisper hears V's sentence.
  const echo = rig({ heard: ["Aether, status.", "the trench trader is running on paper"], reply: "The trench trader is running on paper.", hold: true });
  await echo.feed(utterance()); await new Promise((res) => setTimeout(res, 20));
  assert.equal(echo.pipe.state, "speaking");
  await echo.feed(cat(voice(1.4, 14000), quiet(2.4)));
  assert.equal(echo.asked.length, 1, "no second turn");
  assert.equal(echo.pipe.stats().echo, 1);
  assert.deepEqual(echo.calls.filter((c) => c === "pause" || c === "resume"), ["pause", "resume"], "playback paused for the overlap, then carried on");
  echo.finishPlayback(); await echo.idle();
  assert.equal(echo.pipe.state, "listening");
  echo.pipe.close();
});

test("barge-in: saying stop over V stops the speech and the agent", async () => {
  let release;
  const r = rig({ heard: ["Aether, tell me everything.", "Stop."], hold: true, reply: (a) => { a.onText("Here is a very long story about every trade. "); return new Promise((res) => { release = () => res("x"); }); } });
  await r.feed(utterance()); await new Promise((res) => setTimeout(res, 20));
  assert.equal(r.pipe.state, "speaking");
  await r.feed(cat(voice(0.6, 14000), quiet(2.2))); await new Promise((res) => setTimeout(res, 20));
  assert.ok(r.calls.includes("stop"), "the speaker was stopped");
  assert.ok(r.calls.includes("agent.stop:voice-test"), "the agent's reply was cancelled");
  assert.equal(r.pipe.turn, null);
  release(); await r.idle();
  assert.equal(r.spoke.length, 1, "nothing more is spoken after the interruption");
  r.pipe.close();
});

test("push to talk: the key decides, no wake word needed, tiny taps are ignored", async () => {
  const r = rig({ mode: "push", heard: ["close the dog position"] });
  await r.feed(quiet(0.3));
  r.pipe.ptt(true); await r.feed(voice(0.1)); r.pipe.ptt(false); await r.idle();
  assert.equal(r.asked.length, 0, "a 100 ms tap is not a request");
  r.pipe.ptt(true); await r.feed(voice(1.2)); r.pipe.ptt(false); await r.idle();
  assert.equal(r.asked.length, 1);
  assert.equal(r.asked[0].text, "close the dog position");
  assert.equal(r.pipe.state, "idle");
  // Speech without the key held goes nowhere.
  await r.feed(utterance()); await r.idle();
  assert.equal(r.asked.length, 1);
  r.pipe.close();
});

test("approvals: a spoken yes counts only when the owner allowed that", async () => {
  const off = rig({ heard: ["Yes."] });
  off.pipe.approval({ id: "a1", status: "pending", title: "run a command", via: "voice" });
  await new Promise((res) => setTimeout(res, 20));
  assert.match(off.spoke[0], /on screen/);
  await off.feed(utterance(0.5)); await off.idle();
  assert.equal(off.approvals.length, 0, "voice cannot approve by default");
  off.pipe.close();

  const on = rig({ heard: ["Yes."], config: { canApprove: true } });
  on.pipe.approval({ id: "a2", status: "pending", title: "run a command", via: "voice" });
  await new Promise((res) => setTimeout(res, 20));
  assert.match(on.spoke.join(" "), /Say yes/);
  await on.feed(utterance(0.5)); await on.idle();
  assert.deepEqual(on.approvals, [["a2", true, false]]);
  on.pipe.close();
});

/* ───────────── talking like on a phone call ───────────── */

test("turn rules: backchannels and what is heard over V", () => {
  for (const s of ["yeah", "Mhm.", "uh huh", "right, okay", "got it", "yeah yeah"]) assert.equal(isBackchannel(s), true, s);
  for (const s of ["yeah but sell it", "what about the dog coin", "no", "stop"]) assert.equal(isBackchannel(s), false, s);
  assert.equal(overlapKind("mhm"), "backchannel");
  assert.equal(overlapKind("Stop."), "interrupt");
  assert.equal(overlapKind("two positions are open", ["Two positions are open."]), "echo");
  assert.equal(overlapKind("what about the dog coin"), "speech");
  assert.equal(overlapKind("yes", [], { askedQuestion: true }), "speech", "a yes to a question is an answer");
});

test("pause model: learns a hesitant speaker's mid-sentence pauses from frames", () => {
  // Three phrases with 900 ms and 1000 ms pauses between them, through the real detector.
  const pcm = cat(quiet(1), voice(0.8), quiet(0.9), voice(0.8), quiet(1.0), voice(0.8), quiet(0.9), voice(0.8), quiet(0.3));
  const vad = createVad(), model = createPauseModel();
  for (const f of frames(pcm)[0]) { const v = vad.push(f); if (v.inSpeech) model.frame(v.loud); }
  const h = model.history;
  assert.ok(h.length >= 3, `gaps seen: ${h.join(",")}`);
  assert.ok(h.every((g) => g > 700 && g < 1200), `gaps near the real pauses: ${h.join(",")}`);
  const typical = model.typical();
  const cfg = { endSilenceMs: 700, maxWaitMs: 2200 };
  assert.ok(waitFor("likely", cfg, { typicalGapMs: typical, gaps: [] }) >= typical + 200, "a 'probably done' pause waits past their usual gap");
  assert.ok(waitFor("complete", cfg, { typicalGapMs: typical, gaps: [] }) <= Math.round(700 * 1.6), "a finished sentence never waits much longer");
  assert.equal(waitFor("complete", cfg, { typicalGapMs: 0, gaps: [] }), 700, "no history, no change");
  const rising = waitFor("unsure", cfg, { typicalGapMs: 0, gaps: [500, 800] });
  assert.ok(rising > waitFor("unsure", cfg), "pauses that keep getting longer mean they are searching for words");
  assert.ok(waitFor("incomplete", cfg, { typicalGapMs: 5000, gaps: [] }) <= 2200, "never past the cap");
});

test("end of turn: 'um' at a pause keeps listening past the normal long wait", async () => {
  const r = rig({ heard: ["Aether, buy the, um"] });
  await r.feed(cat(quiet(0.6), voice(1.4), quiet(2.6)));
  assert.equal(r.asked.length, 0, "still thinking at 2.6 s of silence");
  await r.feed(quiet(1.4)); await r.idle();
  assert.equal(r.asked.length, 1, "taken once the thinking pause ran out");
  r.pipe.close();
});

test("only speech is transcribed: silence, clicks and hiss never reach the recogniser", async () => {
  const r = rig({ heard: ["Aether, status."] });
  await r.feed(cat(quiet(2), hiss(1.5, 3000), quiet(0.5), voice(0.06, 20000), quiet(1)));
  assert.equal(r.sttRuns(), 0);
  r.pipe.close();
});

test("polite barge-in: a backchannel over V changes nothing", async () => {
  const r = rig({ polite: true, hold: true, heard: ["Aether, tell me about the portfolio.", "mhm"], reply: "The portfolio is up today. Two positions are open. The dog coin is the best one." });
  await r.feed(utterance()); await new Promise((res) => setTimeout(res, 20));
  assert.equal(r.pipe.state, "speaking");
  await r.feed(cat(voice(0.5, 14000), quiet(1.6))); await new Promise((res) => setTimeout(res, 20));
  assert.deepEqual(r.calls.filter((c) => /duck|cut|stop|pause/.test(c)), ["duck", "unduck"], "turned down while listening, back up after");
  assert.equal(r.pipe.stats().backchannel, 1);
  assert.equal(r.asked.length, 1, "no new turn");
  assert.ok(r.pipe.turn, "the answer is still going");
  r.finishPlayback(); await r.idle();
  assert.equal(r.spoke.length, 3, "every sentence was spoken");
  r.pipe.close();
});

test("polite barge-in: real speech over V lets the sentence finish, then follows up", async () => {
  let n = 0;
  const r = rig({
    polite: true, hold: true,
    heard: ["Aether, tell me about the portfolio.", "what about the dog coin"],
    reply: (a) => (++n === 1 ? "The portfolio is up today. Two positions are open. The dog coin is the best one." : "The dog coin is up 40 percent."),
  });
  await r.feed(utterance()); await new Promise((res) => setTimeout(res, 20));
  assert.equal(r.spoke.length, 3, "all three sentences went to the speaker");
  await r.feed(cat(voice(1.2, 14000), quiet(1.8))); await new Promise((res) => setTimeout(res, 40));
  assert.ok(r.calls.includes("cut"), "asked the speaker to finish the current sentence");
  assert.ok(!r.calls.includes("stop"), "not stopped mid-word");
  assert.ok(r.calls.some((c) => c.startsWith("finished:")) && r.calls.filter((c) => c.startsWith("dropped:")).length === 2, "the sentence on the speaker finished, the rest was dropped");
  await r.idle(400);
  assert.equal(r.asked.length, 2, "then it answers what was said");
  assert.equal(r.asked[1].text, "what about the dog coin");
  assert.match(r.asked[1].interrupted.said, /portfolio is up today/, "the agent knows what it had said when it was interrupted");
  assert.equal(r.spoke.at(-1), "The dog coin is up 40 percent.");
  assert.equal(r.pipe.stats().yielded, 1);
  r.finishPlayback(); await r.idle();
  r.pipe.close();
});

test("polite barge-in: stop still stops at once", async () => {
  const r = rig({ polite: true, hold: true, heard: ["Aether, tell me everything.", "Stop."], reply: "Here is a very long story about every trade. And another part of it." });
  await r.feed(utterance()); await new Promise((res) => setTimeout(res, 20));
  await r.feed(cat(voice(0.6, 14000), quiet(2.2))); await new Promise((res) => setTimeout(res, 20));
  assert.ok(r.calls.includes("stop"));
  assert.ok(!r.calls.includes("cut"));
  assert.equal(r.pipe.turn, null);
  r.pipe.close();
});

test("recognition failures: the owner hears one short sorry, not a loop", async () => {
  const r = rig({ mode: "push" });
  const stt = { async transcribe() { throw new Error("whisper-cli exited 1"); } };
  // swap in a failing recogniser
  const log = Object.assign(() => {}, { info() {}, warn() {}, error() {} });
  const events = [], spoke = [];
  const player = { speak(id, text) { spoke.push(text); setTimeout(() => pipe.played(id), 1); }, play() {}, stop() {}, pause() {}, resume() {} };
  const pipe = createPipeline({ mode: "push", stt, tts: { wantsCloud: async () => false, synth: async () => null, discard() {} }, player, agent: { ask: async () => ({ text: "x" }), stop() {} }, config: { get: () => ({ ...r.cfg }) }, emit: (topic, data) => events.push({ topic, ...data }), log, sessionId: () => "s", approvals: null });
  for (let i = 0; i < 3; i++) { pipe.ptt(true); for (const f of frames(voice(0.8))[0]) pipe.push(f); pipe.ptt(false); await new Promise((res) => setTimeout(res, 30)); }
  assert.equal(events.filter((e) => e.topic === "voice.error").length, 3, "each failure is reported to the app");
  assert.match(events.find((e) => e.topic === "voice.error").message, /^Something is wrong with voice right now \(whisper-cli exited 1\)/);
  assert.equal(spoke.filter((s) => /something is wrong/i.test(s)).length, 1, "spoken once a minute at most");
  pipe.close(); r.pipe.close();
});

test("polite barge-in: an answer still being written is stopped when the owner takes the floor", async () => {
  let release;
  const r = rig({ polite: true, hold: true, heard: ["Aether, tell me everything.", "hold that, what about the cat coin"],
    reply: (a) => { if (a.text.startsWith("Tell")) { a.onText("Here is a long story about every trade. And then some more. "); return new Promise((res) => { release = () => res("x"); }); } return "The cat coin is flat."; } });
  await r.feed(utterance()); await new Promise((res) => setTimeout(res, 20));
  await r.feed(cat(voice(1.2, 14000), quiet(1.8))); await new Promise((res) => setTimeout(res, 40));
  assert.ok(r.calls.includes("cut"));
  assert.ok(r.calls.includes("agent.stop:voice-test"), "the rest of the old answer is not generated");
  await r.idle(400);
  assert.equal(r.asked.at(-1).text, "hold that, what about the cat coin");
  release();
  r.finishPlayback(); await r.idle();
  assert.equal(r.spoke.at(-1), "The cat coin is flat.");
  r.pipe.close();
});
