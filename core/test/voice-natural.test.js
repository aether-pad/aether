/**
 * The 2026-11-15 voice upgrade: hearing trading words right (prompt, corrections,
 * cleaned audio, the warm Whisper helper, asking again when unsure) and sounding
 * like a person (fillers, per-sentence pacing, the owner's pace, cues for the agent).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { buildPrompt, correct, soundKey, keyTerms } from "../src/voice/hints.js";
import { condition, frames, RATE } from "../src/voice/vad.js";
import { cleanForSpeech, prosody, roundSpoken } from "../src/voice/tts.js";
import { createPipeline, fillerKind, FILLERS, AGAIN } from "../src/voice/pipeline.js";
import { createWhisperd, findWhisperLib } from "../src/voice/whisperd.js";
import { readWav } from "../src/voice/stt.js";
import { voiceNote } from "../src/agent/prompt.js";

const LIVE = [{ symbol: "BONK" }, { symbol: "WIF", held: true }, { symbol: "POPCAT", name: "Popcat" }, { symbol: "CAT" }, { symbol: "FARTCOIN", name: "Fartcoin" }];

/* ───────────── hearing ───────────── */

test("corrections: the app's words and live tickers, without touching ordinary English", () => {
  const c = (s) => correct(s, LIVE).text;
  assert.equal(c("Hey Aether, how much soul is in the main wallet and what did the bank position do today?"), "Hey Aether, how much SOL is in the main wallet and what did the BONK position do today?");
  assert.equal(c("buy 0.5 soul of bunk"), "buy 0.5 SOL of BONK");
  assert.equal(c("what is whiff doing"), "what is WIF doing", "a held coin matches by sound even without trading words");
  assert.equal(c("sell the pop cat bag"), "sell the POPCAT bag");
  assert.equal(c("put two soul into fart coin"), "put two SOL into FARTCOIN");
  assert.equal(c("check gmg n and dex screener for the pump fun coin"), "check gmgn and DEX Screener for the pump.fun coin");
  assert.equal(c("I went to the bank today"), "I went to the bank today", "no coin talk: the word stays");
  assert.equal(c("the soul of the city"), "the soul of the city");
  assert.equal(c("my cat is asleep"), "my cat is asleep", "a ticker that is an English word is never forced");
  assert.equal(correct("buy bunk", []).text, "buy bunk", "no live coins: nothing to match");
  assert.equal(soundKey("bonk"), soundKey("bunk"));
  assert.notEqual(soundKey("bonk"), soundKey("bark"));
});

test("prompt: vocabulary, live coins and the last thing V said, kept short", () => {
  const p = buildPrompt({ terms: LIVE, said: "You are up 12 percent on WIF." });
  assert.match(p, /pump\.fun/);
  assert.match(p, /Coins: BONK, WIF, POPCAT, CAT, FARTCOIN\./);
  assert.ok(p.endsWith("You are up 12 percent on WIF."));
  const many = Array.from({ length: 200 }, (_, i) => ({ symbol: `COIN${i}` }));
  assert.ok(buildPrompt({ terms: many, said: "x".repeat(900) }).length <= 600);
  assert.ok(keyTerms(LIVE).includes("BONK"));
});

test("cleaned audio: rumble and DC out, a quiet voice raised, a loud one not clipped", () => {
  const n = RATE * 2;
  const soft = Int16Array.from({ length: n }, (_, i) => Math.round(900 * Math.sin((2 * Math.PI * 300 * i) / RATE)) + 700);
  const out = condition(soft);
  let peak = 0, mean = 0;
  for (const v of out) { peak = Math.max(peak, Math.abs(v)); mean += v; }
  assert.ok(peak > 5000, `raised: ${peak}`);
  assert.ok(Math.abs(mean / n) < 50, "no DC left");
  const loud = Int16Array.from({ length: n }, (_, i) => Math.round(32000 * Math.sin((2 * Math.PI * 200 * i) / RATE)));
  let lp = 0; for (const v of condition(loud)) lp = Math.max(lp, Math.abs(v));
  assert.ok(lp <= 32767 && lp > 25000);
  assert.equal(soft[10], Math.round(900 * Math.sin((2 * Math.PI * 300 * 10) / RATE)) + 700, "input untouched");
});

// The real helper against the real library, when this Mac has whisper-cpp and a small model.
const MODEL = [join(homedir(), "Library/Application Support/Aether/models/ggml-tiny.en.bin"), join(homedir(), "Library/Application Support/Aether/models/ggml-base.en.bin")].find((p) => existsSync(p));
test("warm helper: builds, keeps the model loaded, returns text with a confidence, abandons on request", { skip: !(findWhisperLib() && MODEL && existsSync("/usr/bin/say")) && "needs whisper-cpp, a model and macOS say" }, async () => {
  const home = mkdtempSync(join(tmpdir(), "aether-whisperd-"));
  try {
    const wav = join(home, "s.wav"), aiff = join(home, "s.aiff");
    execFileSync("/usr/bin/say", ["-o", aiff, "Buy half a sol of BONK please."]);
    execFileSync("/usr/bin/afconvert", ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", aiff, wav]);
    const pcm = readWav(readFileSync(wav));
    var wd = createWhisperd({ paths: { home }, log: { info() {}, warn() {} } });
    assert.ok(wd.possible());
    const r1 = await wd.transcribe(condition(pcm), { model: MODEL, threads: 4, prompt: "Aether, SOL, BONK." });
    assert.match(r1.text.toLowerCase(), /half/);
    assert.ok(r1.conf > 0.3 && r1.conf <= 1, `conf ${r1.conf}`);
    assert.ok(wd.running(), "still loaded for the next one");
    const ac = new AbortController();
    const p = wd.transcribe(pcm, { model: MODEL, threads: 4, signal: ac.signal });
    setTimeout(() => ac.abort(), 30);
    await assert.rejects(p, (e) => e.code === "ABORTED" || /aborted/.test(e.message));
    const r2 = await wd.transcribe(pcm, { model: MODEL, threads: 4 });
    assert.ok(r2.text.length > 3, "works after an abandoned job");
    wd.stop();
    assert.equal(wd.running(), false);
  } finally { wd?.stop(); rmSync(home, { recursive: true, force: true }); }
});

/* ───────────── speaking ───────────── */

test("speech text: numbers, money and shorthand the way people say them", () => {
  assert.equal(cleanForSpeech("**Equity:** 129.51 SOL (+0.35%), 16W/45L — not great."), "Equity: 129.51 sol, plus 0.4 percent, 16 wins, 45 losses, not great.");
  assert.equal(cleanForSpeech("BONK is at $25.4k mcap, up +35.27% in 5m. TP at 2x, SL at -10%."), "BONK is at 25.4 thousand dollars market cap, up 35 percent in 5 minutes. take profit at 2 times, stop loss at minus 10 percent.");
  assert.equal(cleanForSpeech("You hold ~0.0673412 SOL of $WIF."), "You hold about 0.067 sol of WIF.");
  assert.equal(cleanForSpeech("Buy/sell? I can check gmgn & DEX Screener (takes 30s)."), "Buy or sell? I can check gmgn and DEX Screener, takes 30 seconds.");
  assert.equal(cleanForSpeech("1. First\n2. Second"), "First. Second");
  assert.equal(roundSpoken("0.00000412"), "0.0000041");
  assert.equal(roundSpoken("1.5"), "1.5");
});

test("prosody: a breath after sentences, longer between paragraphs, a lift on questions", () => {
  const q = prosody("Want me to sell half?");
  assert.ok(q.pitch > 1 && q.pauseMs > 160);
  assert.ok(prosody("Done.", { paragraph: true }).pauseMs >= 350);
  assert.equal(prosody("Okay.").rate > 1, true, "short reactions a little quicker");
  assert.ok(prosody("It is 0.0673 sol at 12,345 dollars with 18 holders and 3 buys in 45 seconds.").rate < 1, "dense numbers slower");
});

test("filler kinds follow what was asked", () => {
  assert.equal(fillerKind("how much SOL do I have"), "check");
  assert.equal(fillerKind("sell half of BONK"), "act");
  assert.equal(fillerKind("why did that happen"), "think");
});

test("agent note: voice notes, being cut off and how the owner sounded", () => {
  assert.equal(voiceNote({ via: "desktop" }), "");
  assert.match(voiceNote({ via: "telegram", voice: true }), /voice note/);
  const n = voiceNote({ via: "voice", interrupted: { said: "The portfolio is up four percent and" }, cues: { pace: "fast", hesitant: true, unsureHearing: true } });
  assert.match(n, /^\[voice: .*talked over you.*portfolio is up four percent.*brisk.*unsure.*misheard/);
});

/* ───────────── the conversation loop ───────────── */

const silence = (sec) => new Int16Array(Math.round(sec * RATE)).map(() => Math.round((Math.random() - 0.5) * 20));
function speech(sec, amp = 6000) {
  const out = new Int16Array(Math.round(sec * RATE));
  for (let i = 0; i < out.length; i++) { const t = i / RATE; out[i] = amp * (0.55 + 0.45 * Math.sin(2 * Math.PI * 3.5 * t)) * Math.sin(2 * Math.PI * 140 * t); }
  return out;
}
const cat = (...p) => { const o = new Int16Array(p.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };

function rig({ heard = [], reply = "Done.", config = {}, stt: sttOver = {}, mode = "push" } = {}) {
  const cfg = { wakeWord: "v", followUpSec: 25, endSilenceMs: 700, maxWaitMs: 2200, noiseMarginDb: 9, smartEndOfTurn: false, bargeIn: true, ...config };
  const log = Object.assign(() => {}, { info() {}, warn() {}, error() {} });
  const asked = [], spoke = [], pro = [], sttCalls = [];
  let pipe;
  const player = { speak(id, text, p) { spoke.push(text); pro.push(p); setTimeout(() => pipe.played(id), 1); }, play(id) { setTimeout(() => pipe.played(id), 1); }, stop() {}, pause() {}, resume() {} };
  const stt = {
    async transcribe(_pcm, o) { sttCalls.push(o); await new Promise((r) => setImmediate(r)); const h = heard.length > 1 ? heard.shift() : heard[0]; return typeof h === "object" ? { ms: 5, ...h } : { text: h ?? "", ms: 5 }; },
    ...sttOver,
  };
  const tts = { wantsCloud: async () => false, synth: async () => null, discard() {}, cached: async () => null };
  const agent = { async ask(a) { asked.push(a); const text = typeof reply === "function" ? await reply(a) : reply; a.onText?.(text); return { text }; }, stop() {} };
  pipe = createPipeline({ mode, stt, tts, player, agent, config: { get: () => cfg }, emit: () => {}, log, sessionId: () => "s", hints: () => ({ terms: LIVE }) });
  const feed = async (pcm) => { for (const f of frames(pcm)[0]) { pipe.push(f); await new Promise((r) => setImmediate(r)); } };
  const talk = async (sec = 1.4) => { await feed(silence(0.4)); pipe.ptt(true); await feed(speech(sec)); pipe.ptt(false); };
  const idle = async (ms = 3000) => { const end = Date.now() + ms; while (pipe.busy && Date.now() < end) await new Promise((r) => setTimeout(r, 5)); };
  return { pipe, asked, spoke, pro, sttCalls, talk, feed, idle, cfg };
}

test("hearing: the prompt carries live coins, and the transcript is corrected before the agent sees it", async () => {
  const r = rig({ heard: ["what did the bunk position do"] });
  await r.talk(); await r.idle();
  assert.equal(r.asked[0].text, "what did the BONK position do");
  assert.match(r.sttCalls[0].prompt, /BONK/);
  assert.ok(r.sttCalls[0].terms.includes("WIF"));
  assert.equal(r.pipe.stats().corrected, 1);
  r.pipe.close();
});

test("unsure hearing: V asks again instead of guessing, and does not keep asking", async () => {
  const r = rig({ heard: [{ text: "sell the uh thing", conf: 0.3 }, { text: "sell half of BONK", conf: 0.92 }] });
  await r.talk(); await r.idle();
  assert.equal(r.asked.length, 0, "the agent was not asked to act on a guess");
  assert.ok(AGAIN.includes(r.spoke.join(" ")), r.spoke.join(" "));
  await r.talk(); await r.idle();
  assert.equal(r.asked.length, 1);
  assert.equal(r.asked[0].text, "sell half of BONK");
  r.pipe.close();
  const off = rig({ heard: [{ text: "sell the uh thing", conf: 0.3 }], config: { askAgain: false } });
  await off.talk(); await off.idle();
  assert.equal(off.asked.length, 1, "switched off: passed on, with a hint that it may be misheard");
  assert.equal(off.asked[0].cues.unsureHearing, true);
  off.pipe.close();
});

test("fillers: a slow answer opens with a short line, a quick one does not", async () => {
  const slow = rig({ heard: ["how much SOL do I have"], reply: () => new Promise((r) => setTimeout(() => r("About two and a half sol."), 700)), config: { fillerAfterMs: 500 } });
  await slow.talk(); await slow.idle();
  assert.ok(FILLERS.check.includes(slow.spoke[0]), `filler first: ${slow.spoke[0]}`);
  assert.equal(slow.spoke[1], "About two and a half sol.");
  assert.equal(slow.pipe.stats().fillers, 1);
  slow.pipe.close();
  const quick = rig({ heard: ["how much SOL do I have"], reply: "About two and a half sol.", config: { fillerAfterMs: 500 } });
  await quick.talk(); await quick.idle();
  assert.deepEqual(quick.spoke, ["About two and a half sol."]);
  quick.pipe.close();
  const off = rig({ heard: ["how much SOL"], reply: () => new Promise((r) => setTimeout(() => r("Two."), 700)), config: { fillerAfterMs: 500, fillers: false } });
  await off.talk(); await off.idle();
  assert.deepEqual(off.spoke, ["Two."]);
  off.pipe.close();
});

test("pacing: each sentence goes to the speaker with its own breath, pitch and speed", async () => {
  const r = rig({ heard: ["status"], reply: "You're up a bit today.\n\nWant the breakdown?" });
  await r.talk(); await r.idle();
  assert.deepEqual(r.spoke, ["You're up a bit today.", "Want the breakdown?"]);
  assert.ok(r.pro[0].pauseMs >= 350, "paragraph end");
  assert.ok(r.pro[1].pitch > 1, "question");
  r.pipe.close();
});

test("cues: a fast talker is noted for the agent and the voice speeds up a little", async () => {
  const r = rig({ heard: ["okay so buy a little BONK and then set a stop at ten percent please"] });
  await r.talk(2.0); await r.idle();
  assert.equal(r.asked[0].cues.pace, "fast");
  assert.ok(r.pipe.stats().paceMul > 1);
  r.pipe.close();
  const slow = rig({ heard: ["sell"], config: { matchPace: false } });
  await slow.talk(); await slow.idle();
  assert.equal(slow.asked[0].cues.short, true);
  assert.equal(slow.pipe.stats().paceMul, 1);
  slow.pipe.close();
});

test("cloud final: pause checks run locally, the cloud transcript is started early and used", async () => {
  const calls = [];
  const order = () => ["openrouter", "local"];
  const r = rig({
    mode: "background",
    stt: {
      order,
      async transcribe(_pcm, o) {
        calls.push(o.partial ? "partial" : "final");
        await new Promise((res) => setTimeout(res, 20));
        return o.partial ? { text: "Aether, buy bunk.", ms: 5, provider: "local" } : { text: "Aether, buy BONK now.", ms: 30, provider: "openrouter", conf: 0.9 };
      },
    },
  });
  await r.feed(cat(silence(0.6), speech(1.6), silence(0.6)));
  // the rest of the pause in real time, so the (slower) recognisers can answer while it runs
  for (let i = 0; i < 60 && !r.asked.length; i++) { await r.feed(silence(0.04)); await new Promise((res) => setTimeout(res, 25)); }
  await r.idle();
  assert.deepEqual(calls.slice(0, 2), ["partial", "final"], "the cloud call starts during the pause");
  assert.equal(r.asked[0]?.text, "Buy BONK now.");
  r.pipe.close();
});
