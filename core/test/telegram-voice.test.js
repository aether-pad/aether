/**
 * Telegram voice notes against a fake Bot API: the owner locks apply before anything is
 * downloaded, a voice note is handled exactly like typed text, the answer comes back as
 * text and a voice note, and every failure ends in a plain text reply.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "aether-tgv-"));
const TOKEN = "123456:TEST-TOKEN-voice";
process.env.AETHER_HOME = home;
process.env.AETHER_KEYCHAIN = "memory";
process.env.AETHER_KEY_TELEGRAM = TOKEN;

const { startDaemon } = await import("../src/daemon.js");
const { createTelegram, speakable } = await import("../src/telegram/bot.js");

const OWNER = 5001, STRANGER = 6002;
const NAMES = { [OWNER]: "tee_owner", [STRANGER]: "someone_else", 7003: "tee_owner" };
const OGG = Buffer.from("OggS-fake-opus-voice-note-bytes");

function fakeTelegram() {
  const sent = [], voices = [], calls = [], downloads = [], queue = [];
  let waiter = null, updateId = 100;
  const ok = (result) => ({ status: 200, ok: true, json: async () => ({ ok: true, result }) });
  async function fetchFn(url, init = {}) {
    const file = /^https:\/\/api\.telegram\.org\/file\/bot([^/]+)\/(.+)$/.exec(url);
    if (file) {
      assert.equal(file[1], TOKEN);
      downloads.push(file[2]);
      return { status: 200, ok: true, arrayBuffer: async () => OGG.buffer.slice(OGG.byteOffset, OGG.byteOffset + OGG.length) };
    }
    const m = /^https:\/\/api\.telegram\.org\/bot([^/]+)\/(\w+)$/.exec(url);
    assert.ok(m, "only Telegram is called: " + url.replace(TOKEN, "<token>"));
    const method = m[2];
    const body = init.body instanceof FormData ? Object.fromEntries(init.body.entries()) : JSON.parse(init.body || "{}");
    calls.push({ method, body });
    switch (method) {
      case "getMe": return ok({ id: 1, is_bot: true, username: "aether_voice_bot" });
      case "getUpdates": {
        if (body.offset === -1) return ok([]);
        if (!queue.length) await new Promise((resolve, reject) => { waiter = resolve; init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true }); });
        return ok(queue.splice(0));
      }
      case "getFile": return ok({ file_id: body.file_id, file_unique_id: "u1", file_size: OGG.length, file_path: `voice/file_${body.file_id}.oga` });
      case "sendMessage": sent.push(body); return ok({ message_id: sent.length });
      case "sendVoice": {
        const v = body.voice;
        voices.push({ chat_id: Number(body.chat_id), name: v?.name, type: v?.type, size: v?.size, bytes: v ? Buffer.from(await v.arrayBuffer()).toString() : null });
        return ok({ message_id: 1000 + voices.length });
      }
      default: return ok(true);
    }
  }
  const push = (u) => { queue.push({ update_id: ++updateId, ...u }); const w = waiter; waiter = null; w?.(); };
  const from = (id, username = NAMES[id]) => ({ id, is_bot: false, first_name: "Tee", ...(username ? { username } : {}) });
  return {
    fetchFn, sent, voices, calls, downloads,
    text: (chatId, text) => push({ message: { message_id: updateId, chat: { id: chatId, type: "private" }, from: from(chatId), text } }),
    voice: (chatId, { fileId = "v" + updateId, type = "private", username } = {}) => push({ message: { message_id: updateId, chat: { id: chatId, type }, from: from(chatId, username), voice: { file_id: fileId, file_unique_id: "u" + fileId, duration: 3, mime_type: "audio/ogg", file_size: OGG.length } } }),
  };
}

const settle = async (cond, ms = 2000) => { const end = Date.now() + ms; while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 5)); await new Promise((r) => setTimeout(r, 15)); };

let d, tg, bot, asked, heard, spoken, voice, agentReply;
before(async () => {
  d = await startDaemon({ quiet: true, modules: ["sys"] });
  const { ctx } = d;
  tg = fakeTelegram();
  asked = []; heard = []; spoken = [];
  agentReply = "The portfolio is flat.";
  voice = {
    failHear: null, failSpeak: null, transcript: "how is the portfolio doing",
    async transcribeNote(file) {
      heard.push({ file, existed: existsSync(file), bytes: existsSync(file) ? readFileSync(file).toString() : null });
      if (this.failHear) throw new Error(this.failHear);
      return { text: this.transcript, ms: 5, provider: "local" };
    },
    async voiceNote(text, opts) {
      spoken.push({ text, opts });
      if (this.failSpeak) throw new Error(this.failSpeak);
      return { file: join(home, "nope.ogg"), mime: "audio/ogg", name: "reply.ogg", format: "ogg", cleanup() {}, bytes: null };
    },
  };
  // The voice note file the stub returns: Telegram code reads it from disk.
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(home, "nope.ogg"), "OggS-reply");
  const agent = {
    busy: () => false, stop() {},
    ask: async (a) => {
      asked.push(a);
      const text = typeof agentReply === "function" ? agentReply(a) : agentReply;
      if (a.onText) for (const part of text.match(/[^.!?]+[.!?]\s*/g) || [text]) { a.onText(part); await new Promise((r) => setTimeout(r, 2)); }
      return { text };
    },
    approvals: { resolve: () => true },
  };
  bot = createTelegram({ db: ctx.db, bus: ctx.bus, config: ctx.config, keys: ctx.keys, log: ctx.log.child("telegram"), rpc: ctx.rpc, services: { agent, voice }, fetchFn: tg.fetchFn, pollTimeoutSec: 1, tmpDir: join(home, "tmp-tg") });
  await bot.start();
  await bot.setOwner("tee_owner");
});
after(async () => { await bot.stop(); await d.stop(); rmSync(home, { recursive: true, force: true }); });

const lastTo = (id) => tg.sent.filter((m) => m.chat_id === id).at(-1);

test("speakable: whole sentences up to the limit", () => {
  assert.deepEqual(speakable("Short one."), { text: "Short one.", cut: false });
  const long = "First sentence is here. ".repeat(60);
  const s = speakable(long, 200);
  assert.ok(s.cut && s.text.length <= 200 && s.text.endsWith("."));
  assert.equal(speakable("Here:\n```js\nx()\n```\nDone.").text, "Here: Done.");
});

test("a voice note from an unpaired chat or a stranger is never downloaded", async () => {
  tg.voice(OWNER); // the owner, before pairing
  tg.voice(STRANGER);
  tg.voice(-100123, { type: "group", username: "tee_owner" });
  await settle(() => false, 200);
  assert.equal(tg.calls.filter((c) => c.method === "getFile").length, 0);
  assert.equal(tg.downloads.length, 0);
  assert.equal(heard.length, 0);
  assert.equal(tg.sent.length, 0, "nothing is said to anyone");
});

test("pair, then a voice note is heard and answered like typed text, in text and in voice", async () => {
  const code = (await bot.status()).pairCode;
  tg.text(OWNER, `/pair ${code}`);
  await settle(() => /^Paired/.test(lastTo(OWNER)?.text || ""));
  tg.voice(OWNER, { fileId: "abc" });
  await settle(() => tg.voices.length === 1);
  assert.deepEqual(tg.downloads, ["voice/file_abc.oga"]);
  assert.equal(heard.length, 1);
  assert.ok(heard[0].existed && heard[0].bytes === OGG.toString(), "the downloaded note was on disk for the recogniser");
  assert.equal(existsSync(heard[0].file), false, "and deleted afterwards");
  assert.equal(asked.length, 1);
  assert.equal(asked[0].text, "how is the portfolio doing");
  assert.equal(asked[0].via, "telegram", "the same path as a typed message");
  assert.match(asked[0].sessionId, /^tg-5001-/);
  assert.equal(asked[0].voice, true);
  assert.match(lastTo(OWNER).text, /^🎙 “how is the portfolio doing”\n\nThe portfolio is flat\.$/);
  assert.equal(spoken.at(-1).text, "The portfolio is flat.");
  assert.equal(tg.voices[0].chat_id, OWNER);
  assert.equal(tg.voices[0].name, "reply.ogg");
  assert.equal(tg.voices[0].bytes, "OggS-reply");
  assert.ok(tg.calls.some((c) => c.method === "sendChatAction" && c.body.action === "record_voice"));
});

test("a typed message gets no voice note", async () => {
  const v = tg.voices.length;
  tg.text(OWNER, "and now?");
  await settle(() => asked.length === 2 && lastTo(OWNER).text === "The portfolio is flat.");
  await settle(() => false, 50);
  assert.equal(tg.voices.length, v);
  assert.equal(asked[1].voice, undefined);
});

test("a voice note from the paired chat under another username is ignored", async () => {
  const n = tg.downloads.length, a = asked.length;
  tg.voice(OWNER, { username: "sold_account" });
  await settle(() => false, 150);
  assert.equal(tg.downloads.length, n);
  assert.equal(asked.length, a);
});

test("when listening fails the owner is told in text and nothing reaches the agent", async () => {
  voice.failHear = "whisper-cli exited 1";
  const a = asked.length;
  tg.voice(OWNER);
  await settle(() => /Something is wrong with voice/.test(lastTo(OWNER).text));
  assert.equal(lastTo(OWNER).text, "Something is wrong with voice right now (whisper-cli exited 1). Please type it instead.");
  assert.equal(asked.length, a);
  voice.failHear = null;
  voice.transcript = "";
  tg.voice(OWNER);
  await settle(() => /could not hear any words/.test(lastTo(OWNER).text));
  voice.transcript = "how is the portfolio doing";
});

test("when speaking fails the answer still arrives as text, with a short note", async () => {
  voice.failSpeak = "no voice worked (say: exited 1)";
  const v = tg.voices.length;
  tg.voice(OWNER);
  await settle(() => /text only/.test(lastTo(OWNER).text));
  const mine = tg.sent.filter((m) => m.chat_id === OWNER).slice(-2).map((m) => m.text);
  assert.match(mine[0], /The portfolio is flat\.$/);
  assert.equal(mine[1], "Something is wrong with voice right now (no voice worked (say: exited 1)). This answer is text only.");
  assert.equal(tg.voices.length, v);
  voice.failSpeak = null;
});

test("settings: replies in voice off, and voice notes off", async () => {
  d.ctx.config.set("telegram", { voiceReplies: false });
  const v = tg.voices.length, a = asked.length;
  tg.voice(OWNER);
  await settle(() => asked.length === a + 1);
  await settle(() => false, 60);
  assert.equal(tg.voices.length, v, "no voice reply");
  d.ctx.config.set("telegram", { voiceReplies: true, voiceNotes: false });
  const n = tg.downloads.length;
  tg.voice(OWNER);
  await settle(() => /Voice notes are off/.test(lastTo(OWNER).text));
  assert.equal(tg.downloads.length, n, "not downloaded");
  d.ctx.config.set("telegram", { voiceNotes: true });
});

test("voice-note conversation: the answer is spoken in pieces as it is written, then the text", async () => {
  d.ctx.config.set("telegram", { voiceChat: true, voiceName: "Samantha" });
  agentReply = "The portfolio is up four percent today after a good morning. Two positions are still open and both are green. The dog coin is the best of them by far. The cat coin is flat since noon. Nothing else is waiting for you right now.";
  const v = tg.voices.length;
  tg.voice(OWNER);
  await settle(() => /Nothing else is waiting/.test(lastTo(OWNER)?.text || ""), 3000);
  assert.ok(tg.voices.length - v >= 2, `several voice notes (${tg.voices.length - v})`);
  assert.equal(spoken.at(-1).opts.voice, "Samantha", "the Telegram voice name is used");
  const lastVoiceAt = tg.calls.map((c) => c.method).lastIndexOf("sendVoice");
  const textAt = tg.calls.map((c) => c.method).lastIndexOf("sendMessage");
  assert.ok(lastVoiceAt < textAt, "voice first, text after");
  d.ctx.config.set("telegram", { voiceChat: false, voiceName: "" });
  agentReply = "The portfolio is flat.";
});

test("typed 'call me' turns on voice mode: a spoken hello, then typed messages are answered in voice; 'stop voice' ends it", async () => {
  const v0 = tg.voices.length, a0 = asked.length;
  tg.text(OWNER, "call me");
  await settle(() => tg.voices.length === v0 + 1);
  assert.match(lastTo(OWNER).text, /voice mode is on/);
  assert.equal(asked.length, a0, "the hello is the bridge's, not an agent turn");
  tg.text(OWNER, "how are we doing");
  await settle(() => tg.voices.length === v0 + 2);
  assert.equal(asked.at(-1).voice, true, "the agent is told to answer for voice");
  tg.text(OWNER, "stop voice");
  await settle(() => /Voice mode off/.test(lastTo(OWNER)?.text || ""));
  tg.text(OWNER, "and the positions?");
  await settle(() => asked.at(-1)?.text === "and the positions?");
  await settle(() => false, 60);
  assert.equal(tg.voices.length, v0 + 2, "text again after stop");
});

test("/voice and /text toggle it; a typed ask for a voice note gets one", async () => {
  const v0 = tg.voices.length;
  tg.text(OWNER, "/voice");
  await settle(() => tg.voices.length === v0 + 1);
  tg.text(OWNER, "/text");
  await settle(() => /Back to text/.test(lastTo(OWNER)?.text || ""));
  tg.text(OWNER, "send me a voice note with the status");
  await settle(() => tg.voices.length === v0 + 2);
  assert.equal(asked.at(-1).voice, true);
});
