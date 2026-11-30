/**
 * bot.js — Aether on Telegram. Outbound long polling only (getUpdates): the
 * daemon calls Telegram, Telegram never calls the Mac, so there is no webhook
 * and no port.
 *
 * Who may talk to it: one Telegram account. Two locks, both required:
 *   1. the owner username set on the Mac (the Telegram app in Aether). Every message and button press is checked
 *      against it. With no username set the bot answers nobody.
 *   2. pairing: that account sends a one-time code shown on the Mac, which
 *      pins its numeric id (a username can change hands, the id cannot).
 * Everyone else gets no reply at all. Messages from the owner go to the same
 * agent as the desktop chat, with its own conversation per chat.
 *
 * Voice notes: a voice note (or audio file) from the owner passes the same two locks,
 * is downloaded (getFile), transcribed on the Mac by the voice module (whisper, or
 * OpenRouter when the owner chose it) and then handled exactly like typed text. The
 * answer comes back as text and, because they spoke, as a voice note too. Any step
 * that fails falls back to text with a short "something is wrong with voice" line.
 * Nothing from a stranger is ever downloaded.
 */
import { randomInt, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const API = "https://api.telegram.org";
const MAX = 3900; // Telegram caps a message at 4096 characters
const PAIR_TTL_MS = 15 * 60_000;

export const TELEGRAM_DEFAULTS = {
  enabled: true, // run the bot whenever a token is set
  notifyTrades: true, // message paired chats on every open and close
  notifyApprovals: true, // tell paired chats when the agent is waiting for a yes on the Mac
  owner: "", // the one Telegram username the bot answers, lower case, no @. Set through telegram.owner only.
  voiceNotes: true, // understand the owner's voice notes (transcribed on the Mac)
  voiceReplies: true, // answer a voice note with a voice note as well as text
  voiceName: "", // voice for those replies: a macOS voice name, or an OpenRouter voice id when the voice provider is OpenRouter; empty = the Voice setting
  voiceChat: false, // voice-note conversation: speak each part of the answer as soon as it is written, voice first
  voiceMaxChars: 900, // longest stretch of an answer read out in one reply (the full text is always sent)
};

const MAX_DOWNLOAD = 20 * 1024 * 1024; // getFile: "bots can download files of up to 20MB in size"

/** "@Name", "t.me/Name" or "Name" → "name". null when it cannot be a Telegram username. */
export function cleanUsername(v) {
  const s = String(v ?? "").trim().replace(/^(?:https?:\/\/)?(?:t|telegram)\.me\//i, "").replace(/^@/, "").replace(/\/+$/, "");
  return /^[a-z][a-z0-9_]{3,31}$/i.test(s) ? s.toLowerCase() : null;
}

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const sol = (n, d = 3) => (Number.isFinite(+n) ? (+n).toFixed(d) : "—");
const signed = (n, d = 3) => (Number.isFinite(+n) ? (n > 0 ? "+" : "") + (+n).toFixed(d) : "—");
const dur = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? s + "s" : s < 3600 ? Math.floor(s / 60) + "m" + String(s % 60).padStart(2, "0") + "s" : Math.floor(s / 3600) + "h" + String(Math.floor((s % 3600) / 60)).padStart(2, "0") + "m"; };

/** Split long text on paragraph, then line, then hard boundaries. */
export function chunks(text, max = MAX) {
  const out = []; let rest = String(text || "").trim();
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n\n", max); if (cut < max * 0.5) cut = rest.lastIndexOf("\n", max); if (cut < max * 0.5) cut = rest.lastIndexOf(" ", max); if (cut < max * 0.5) cut = max;
    out.push(rest.slice(0, cut).trimEnd()); rest = rest.slice(cut).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

/** The part of an answer worth reading aloud: whole sentences up to `max` characters. */
export function speakable(text, max = 900) {
  const t = String(text || "").replace(/```[\s\S]*?(```|$)/g, " ").replace(/\s+/g, " ").trim();
  if (t.length <= max) return { text: t, cut: false };
  const head = t.slice(0, max);
  const end = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "));
  return { text: (end > max * 0.4 ? head.slice(0, end + 1) : head.slice(0, head.lastIndexOf(" ") > 0 ? head.lastIndexOf(" ") : max)).trim(), cut: true };
}

export function createTelegram({ db, bus, config, keys, log, rpc, services, fetchFn = globalThis.fetch, pollTimeoutSec = 25, tmpDir = null }) {
  config.define("telegram", TELEGRAM_DEFAULTS);
  config.describe?.("telegram", {
    title: "Telegram", group: "Telegram", order: 60,
    fields: [
      { key: "enabled", label: "Run the bot when a token is set", type: "bool" },
      { key: "notifyTrades", label: "Message me on every buy and sell", type: "bool" },
      { key: "notifyApprovals", label: "Tell me when the agent waits for a yes", type: "bool" },
      { key: "voiceNotes", label: "Understand my voice notes", type: "bool", help: "Transcribed on this Mac with the Voice settings (Whisper, or OpenRouter if you chose it)." },
      { key: "voiceReplies", label: "Answer voice notes with a voice note", type: "bool", help: "The text answer is always sent as well." },
      { key: "voiceName", label: "Voice for those replies", type: "text", help: "A macOS voice name (e.g. Samantha) or an OpenRouter voice id; empty uses the Voice setting." },
      { key: "voiceChat", label: "Voice-note conversation", type: "bool", help: "Sends each part of the answer as a voice note as soon as it is written, then the text. Like a walkie-talkie call." },
      { key: "voiceMaxChars", label: "Longest spoken reply", type: "number", min: 200, max: 4000, unit: "characters", advanced: true },
    ],
  });
  db.migrate("telegram", [
    "CREATE TABLE telegram_chats (chat_id INTEGER PRIMARY KEY, name TEXT NOT NULL, session_id TEXT, muted INTEGER NOT NULL DEFAULT 0, paired_at INTEGER NOT NULL)",
    "CREATE TABLE telegram_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
    "ALTER TABLE telegram_chats ADD COLUMN username TEXT", // the username last seen on this chat
  ]);

  let running = false, loop = null, abort = null, username = null, lastError = null;
  let pair = null; // { code, until, wrong }
  const strikes = new Map(); // chat id → wrong pairing attempts
  const unsub = [];
  const queues = new Map(); // chat id → promise chain, keeps one chat's messages in order

  const chats = () => db.all("SELECT * FROM telegram_chats ORDER BY paired_at");
  /** The owner username in force, "" when none is set (then nobody is served). */
  const owner = () => cleanUsername(config.get("telegram").owner) || "";
  const nameOf = (from) => (typeof from?.username === "string" && from.username ? from.username.toLowerCase() : null);
  const isOwner = (from) => { const o = owner(); return !!o && nameOf(from) === o; };
  /** Paired chats that carry the owner username: the only ones that are answered or notified. */
  const served = () => { const o = owner(); return o ? chats().filter((c) => c.username === o) : []; };
  const chat = (id) => db.get("SELECT * FROM telegram_chats WHERE chat_id = ?", id);
  const state = { get: (k) => db.get("SELECT v FROM telegram_state WHERE k = ?", k)?.v, set: (k, v) => db.run("INSERT OR REPLACE INTO telegram_state (k, v) VALUES (?, ?)", k, String(v)) };

  /** One Bot API call. The token is part of the URL, so errors never include it. */
  async function api(method, body = {}, { timeoutMs = 15_000, signal } = {}) {
    const token = await keys.getKey("telegram");
    if (!token) throw new Error("no Telegram bot token");
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    signal?.addEventListener("abort", () => ctl.abort(), { once: true });
    try {
      const res = await fetchFn(`${API}/bot${token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: ctl.signal });
      const j = await res.json().catch(() => null);
      if (!j?.ok) { const err = new Error(`Telegram ${method}: ${j?.description || "HTTP " + res.status}`); err.status = res.status; err.retryAfter = j?.parameters?.retry_after; throw err; }
      return j.result;
    } catch (e) {
      if (e?.name === "AbortError") { const err = new Error(signal?.aborted ? "stopped" : `Telegram ${method} timed out`); err.aborted = !!signal?.aborted; throw err; }
      if (e?.status) throw e;
      throw new Error(`could not reach Telegram (${method})`);
    } finally { clearTimeout(t); }
  }

  /** A multipart Bot API call (file uploads). */
  async function apiForm(method, fields, { timeoutMs = 60_000 } = {}) {
    const token = await keys.getKey("telegram");
    if (!token) throw new Error("no Telegram bot token");
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) {
      if (v && typeof v === "object" && v.bytes) form.append(k, new Blob([v.bytes], { type: v.mime }), v.name);
      else form.append(k, String(v));
    }
    let res;
    try { res = await fetchFn(`${API}/bot${token}/${method}`, { method: "POST", body: form, signal: AbortSignal.timeout(timeoutMs) }); }
    catch { throw new Error(`could not reach Telegram (${method})`); }
    const j = await res.json().catch(() => null);
    if (!j?.ok) { const err = new Error(`Telegram ${method}: ${j?.description || "HTTP " + res.status}`); err.status = res.status; err.retryAfter = j?.parameters?.retry_after; throw err; }
    return j.result;
  }

  /** Download a file the owner sent (voice note, audio). → path of a temp file (caller deletes it). */
  async function download(fileId, size) {
    if (size && size > MAX_DOWNLOAD) throw new Error("the file is larger than the 20 MB Telegram lets bots download");
    const f = await api("getFile", { file_id: fileId });
    if (!f?.file_path) throw new Error("Telegram gave no file path");
    if (f.file_size && f.file_size > MAX_DOWNLOAD) throw new Error("the file is larger than 20 MB");
    const token = await keys.getKey("telegram");
    let res;
    try { res = await fetchFn(`${API}/file/bot${token}/${f.file_path}`, { signal: AbortSignal.timeout(60_000) }); }
    catch { throw new Error("could not download the voice note"); }
    if (!res.ok) throw new Error(`voice note download failed (HTTP ${res.status})`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length > MAX_DOWNLOAD) throw new Error("the file is larger than 20 MB");
    const dir = tmpDir || join(tmpdir(), "aether-tg");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const ext = (/\.([a-z0-9]{1,5})$/i.exec(f.file_path)?.[1] || "ogg").toLowerCase();
    const file = join(dir, `tg-${randomUUID()}.${ext}`);
    writeFileSync(file, bytes, { mode: 0o600 });
    return file;
  }

  /** Queue work for one chat behind what is already being sent there. */
  function inOrder(chatId, run) {
    const p = (queues.get(chatId) || Promise.resolve()).then(run, run);
    queues.set(chatId, p.catch(() => {}));
    return p;
  }

  /** Upload a voice note made by the voice module. Throws when it could not be sent. */
  function sendVoiceNote(chatId, note) {
    return inOrder(chatId, async () => {
      try { await apiForm("sendVoice", { chat_id: chatId, voice: { bytes: readFileSync(note.file), mime: note.mime, name: note.name } }); }
      finally { try { note.cleanup?.(); } catch {} }
    });
  }

  /** Send text to one chat, in order, split to fit, waiting out rate limits once. */
  function send(chatId, text, extra = {}) {
    const run = async () => {
      for (const part of chunks(text)) {
        try { await api("sendMessage", { chat_id: chatId, text: part, link_preview_options: { is_disabled: true }, ...extra }); }
        catch (e) {
          if (e.retryAfter) { await new Promise((r) => setTimeout(r, Math.min(30, e.retryAfter) * 1000)); await api("sendMessage", { chat_id: chatId, text: part, ...extra }).catch(() => {}); }
          else if (extra.parse_mode) await api("sendMessage", { chat_id: chatId, text: part.replace(/<[^>]+>/g, "") }).catch(() => {});
          else log.warn("send failed:", e.message);
        }
      }
    };
    const p = (queues.get(chatId) || Promise.resolve()).then(run, run);
    queues.set(chatId, p);
    return p;
  }
  const broadcast = (html) => { for (const c of served()) if (!c.muted) send(c.chat_id, html, { parse_mode: "HTML" }); };

  function pairCode() {
    if (pair && Date.now() < pair.until && pair.wrong < 20) return pair.code;
    pair = { code: String(randomInt(100000, 1000000)), until: Date.now() + PAIR_TTL_MS, wrong: 0 };
    return pair.code;
  }

  const call = async (method, params) => (rpc.has(method) ? rpc.call(method, params || {}, { client: "telegram" }) : null);

  async function statusText() {
    const [t, pf] = await Promise.all([call("trench.status"), call("portfolio.get")]);
    const L = [];
    if (pf) {
      L.push(`<b>${sol(pf.equitySol)} ${pf.unit || "SOL"}</b> · $${Math.round(pf.equityUsd).toLocaleString("en-US")} · ${pf.mode === "live" ? "LIVE" : "paper"}`);
      L.push(`Goal ${(+pf.goalPct || 0).toFixed(2)}% of $${Math.round(pf.goalUsd).toLocaleString("en-US")} · cycle ${pf.cycle + 1}`);
      L.push(`${pf.trades} trades · ${pf.wins}W ${pf.losses}L · realized ${signed(pf.realizedSol)} ${pf.unit || "SOL"} · ${pf.open} open`);
    }
    if (t) L.push(`Aether ${t.running ? "running" : "idle"} · ${esc(t.strategy)} · ${t.tracked} coins watched`);
    return L.join("\n") || "The trading engine is not loaded.";
  }
  async function positionsText() {
    const ps = await call("trade.positions", { status: "open", limit: 15 });
    if (!ps) return "The trading engine is not loaded.";
    if (!ps.length) return "No open positions.";
    return ps.map((p) => `<b>${esc(p.symbol)}</b> ${signed(p.pnlPct, 1)}% (${signed(p.pnlSol)} ${p.chain === "bsc" ? "BNB" : "SOL"}) · ${sol(p.sizeSol)} in · ${esc(p.state)} · ${dur(Date.now() - p.openedAt)}`).join("\n");
  }

  const HELP = "Talk to me like in the app, typed or as voice notes. Commands:\n/voice — answer everything with a voice note too (also: say \"call me\")\n/text — back to text replies\n/status — portfolio and trench\n/positions — open positions\n/go — start the trench trader\n/halt — stop the trench trader\n/stop — stop my current reply\n/new — fresh conversation\n/mute · /unmute — trade notifications";

  /**
   * Voice mode per chat: every answer also goes out as a voice note. Turned on by
   * /voice or by asking for a call (bots cannot place Telegram calls, so a call
   * becomes a voice-note conversation); off with /text or "stop voice".
   */
  const voiceMode = new Set();
  const CALL_RE = /\b(call me|give me a call|voice call|phone (me|call)|ring me|let'?s talk|talk to me)\b/i;
  const ONE_VOICE_RE = /\b(voice ?note|in (a )?voice|send (me )?(a )?voice|say (it|that) (out loud|to me)|read (it|that) (out|to me)|speak to me)\b/i;
  const STOP_VOICE_RE = /^(stop (the )?voice|no (more )?voice|text only|hang up|end (the )?call)\b/i;
  const CALL_HELLO = "Telegram doesn't let bots ring you, so this is the next best thing: voice mode is on. Send me voice notes or text and I'll answer with voice notes. Say stop voice, or send /text, to go back to text.";

  /** A voice note or an audio file in a message (never read before the owner checks pass). */
  const audioOf = (msg) => msg.voice || msg.audio || (String(msg.document?.mime_type || "").startsWith("audio/") ? msg.document : null);

  async function onMessage(msg) {
    const c = msg.chat || {};
    let text = String(msg.text || "").trim();
    const note = text ? null : audioOf(msg);
    if (c.type !== "private" || (!text && !note) || msg.from?.is_bot) return; // groups and channels are never served
    if (msg.from?.id !== c.id) return; // in a private chat the sender is the chat
    const known = chat(c.id);
    const uname = nameOf(msg.from);

    // Lock 1: the owner username. Anyone else gets no reply at all, with or without the code.
    if (!isOwner(msg.from)) {
      // a paired chat that no longer carries the owner username also stops getting notifications
      if (known && known.username !== uname) { db.run("UPDATE telegram_chats SET username = ? WHERE chat_id = ?", uname, c.id); bus.emit("telegram.state", { running, username, owner: owner() }); }
      return;
    }
    if (known && known.username !== uname) { db.run("UPDATE telegram_chats SET username = ? WHERE chat_id = ?", uname, c.id); bus.emit("telegram.state", { running, username, owner: owner() }); }

    // Lock 2: pairing by the code shown on the Mac.
    if (!known && !text) return; // pairing is typed; a voice note from an unpaired chat is not even downloaded
    if (!known) {
      const m = /^\/pair(?:@\w+)?\s+(\d{6})$/.exec(text);
      const n = strikes.get(c.id) || 0;
      if (n >= 5) return; // this chat is locked out until restart
      if (m && pair && Date.now() < pair.until && m[1] === pair.code) {
        const name = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(" ").slice(0, 60) || msg.from?.username || String(c.id);
        db.run("INSERT OR REPLACE INTO telegram_chats (chat_id, name, session_id, muted, paired_at, username) VALUES (?, ?, NULL, 0, ?, ?)", c.id, name, Date.now(), uname);
        pair = null; strikes.delete(c.id);
        log(`paired with chat ${c.id} (@${uname})`);
        bus.emit("telegram.paired", { id: c.id, name });
        await send(c.id, "Paired. This chat now talks to Aether on your Mac.\n\n" + HELP);
        return;
      }
      strikes.set(c.id, n + 1);
      if (m && pair) pair.wrong++;
      if (n === 0) await send(c.id, "This bot is private. If it is yours, open Telegram in Aether on your Mac and send /pair with the 6-digit code.");
      return;
    }

    const cmd = text ? /^\/(\w+)(?:@\w+)?(?:\s+(.*))?$/s.exec(text) : null;
    if (cmd) {
      const name = cmd[1].toLowerCase();
      if (name === "start" || name === "help") return send(c.id, HELP);
      if (name === "status" || name === "pf") return send(c.id, await statusText(), { parse_mode: "HTML" });
      if (name === "positions" || name === "pos") return send(c.id, await positionsText(), { parse_mode: "HTML" });
      if (name === "go") { const s = await call("trench.start", {}).catch((e) => ({ error: e.message })); return send(c.id, !s ? "The trading engine is not loaded." : s.error ? "Could not start: " + s.error : `Aether running · ${s.mode} · ${s.strategy}`); }
      if (name === "halt") { await call("trench.stop", {}).catch(() => {}); return send(c.id, "Aether stopped. Open positions keep their exit rules."); }
      if (name === "stop") { if (known.session_id) services.agent?.stop(known.session_id); return send(c.id, "Stopped."); }
      if (name === "new") { db.run("UPDATE telegram_chats SET session_id = NULL WHERE chat_id = ?", c.id); return send(c.id, "Fresh conversation."); }
      if (name === "mute" || name === "unmute") { db.run("UPDATE telegram_chats SET muted = ? WHERE chat_id = ?", name === "mute" ? 1 : 0, c.id); return send(c.id, name === "mute" ? "Trade notifications off." : "Trade notifications on."); }
      if (name === "unpair") { db.run("DELETE FROM telegram_chats WHERE chat_id = ?", c.id); return send(c.id, "Unpaired. This chat can no longer talk to Aether."); }
      if (name === "pair") return send(c.id, "This chat is already paired.");
      if (name === "voice" || name === "call") { voiceMode.add(c.id); await send(c.id, CALL_HELLO); return speakBack(c.id, CALL_HELLO); }
      if (name === "text") { voiceMode.delete(c.id); return send(c.id, "Back to text replies."); }
    }
    if (text && !cmd) {
      if (STOP_VOICE_RE.test(text)) { voiceMode.delete(c.id); return send(c.id, "Voice mode off. Back to text."); }
      if (CALL_RE.test(text) && text.length < 80 && !voiceMode.has(c.id)) { voiceMode.add(c.id); await send(c.id, CALL_HELLO); return speakBack(c.id, CALL_HELLO); }
    }

    let heard = null;
    if (note) {
      // The owner spoke. Everything from here is exactly the typed path, with the transcript as the text.
      heard = await hear(c.id, note);
      if (!heard) return;
      text = heard;
    }

    if (!services.agent) return send(c.id, "The agent is not loaded.");
    let sid = known.session_id;
    if (!sid) { sid = `tg-${c.id}-${randomUUID().slice(0, 8)}`; db.run("UPDATE telegram_chats SET session_id = ? WHERE chat_id = ?", sid, c.id); }
    if (services.agent.busy(sid)) await send(c.id, "On it — I will answer this after the current reply.");
    const tg = config.get("telegram");
    // voice back: a voice note (when replies in voice are on), voice mode, or a typed ask for a voice note
    const asked4voice = !heard && ONE_VOICE_RE.test(text);
    const talkBack = !!services.voice?.voiceNote && ((!!heard && tg.voiceReplies) || voiceMode.has(c.id) || asked4voice);
    const action = talkBack ? "record_voice" : "typing";
    const typing = setInterval(() => api("sendChatAction", { chat_id: c.id, action }).catch(() => {}), 4500);
    api("sendChatAction", { chat_id: c.id, action }).catch(() => {});
    const live = talkBack && tg.voiceChat ? streamVoice(c.id) : null;
    try {
      const r = await services.agent.ask({ text: text.slice(0, 6000), via: "telegram", sessionId: sid, ...(heard || talkBack ? { voice: true } : {}), ...(live ? { onText: live.feed } : {}) });
      const reply = r.text || "(no reply)";
      if (live) { await live.end(); await send(c.id, quoteHeard(heard) + reply); }
      else {
        await send(c.id, heard ? quoteHeard(heard) + reply : reply);
        if (talkBack) await speakBack(c.id, reply);
      }
    } catch (e) { await send(c.id, "That failed: " + String(e?.message || e).slice(0, 300)); } finally { clearInterval(typing); }
  }

  const quoteHeard = (t) => `🎙 “${t.length > 300 ? t.slice(0, 297) + "…" : t}”\n\n`;
  const voiceTrouble = (e) => `Something is wrong with voice right now (${String(e?.message || e).replace(/\s+/g, " ").slice(0, 160)}).`;

  /** Download and transcribe a voice note. → the text, or null after telling the owner why not. */
  async function hear(chatId, note) {
    if (!config.get("telegram").voiceNotes) { await send(chatId, "Voice notes are off (Settings → Telegram). Type it instead."); return null; }
    const voice = services.voice;
    if (!voice?.transcribeNote) { await send(chatId, "Voice is not loaded, so I cannot listen to voice notes. Type it instead."); return null; }
    api("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
    let file = null;
    try {
      file = await download(note.file_id, note.file_size);
      const r = await voice.transcribeNote(file);
      const text = String(r?.text || "").replace(/\[[^\]]*\]|\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
      if (!text) { await send(chatId, "I could not hear any words in that voice note."); return null; }
      return text.slice(0, 6000);
    } catch (e) {
      log.warn("voice note:", e.message);
      await send(chatId, `${voiceTrouble(e)} Please type it instead.`);
      return null;
    } finally { if (file) rmSync(file, { force: true }); }
  }

  /** Read the answer back as a voice note; on failure say so in text. */
  async function speakBack(chatId, reply) {
    const tg = config.get("telegram");
    const part = speakable(reply, Number(tg.voiceMaxChars) || 900);
    if (!part.text) return;
    try {
      const vn = await services.voice.voiceNote(part.cut ? part.text + " The rest is in the text." : part.text, { voice: tg.voiceName || undefined });
      await sendVoiceNote(chatId, vn);
    } catch (e) {
      log.warn("voice reply:", e.message);
      await send(chatId, `${voiceTrouble(e)} This answer is text only.`);
    }
  }

  /**
   * Voice-note conversation: the answer is cut into a few sentences at a time as the agent
   * writes it, and each piece goes out as a voice note straight away. → { feed, end }
   */
  function streamVoice(chatId) {
    const tg = config.get("telegram");
    const budget = Math.max(400, (Number(tg.voiceMaxChars) || 900) * 3);
    let buf = "", spoken = 0, failed = false, chain = Promise.resolve();
    const flush = (piece) => {
      piece = piece.trim();
      if (!piece || failed || spoken >= budget) return;
      spoken += piece.length;
      chain = chain.then(async () => {
        if (failed) return;
        try { await sendVoiceNote(chatId, await services.voice.voiceNote(piece, { voice: tg.voiceName || undefined })); }
        catch (e) { failed = true; log.warn("voice reply:", e.message); await send(chatId, `${voiceTrouble(e)} The rest is text only.`); }
      });
    };
    return {
      feed(delta) {
        buf += String(delta || "");
        // Two or three sentences per note: short enough to arrive fast, long enough not to flood the chat.
        for (;;) {
          const re = /[.!?](\s|$)/g; let m, cut = -1, count = 0;
          while ((m = re.exec(buf))) { count++; if (count >= 2 && m.index > 160) { cut = m.index + 1; break; } }
          if (cut < 0) break;
          flush(speakable(buf.slice(0, cut), 2000).text); buf = buf.slice(cut);
        }
      },
      async end() { flush(speakable(buf, 2000).text); buf = ""; await chain; },
    };
  }

  async function onCallback(q) {
    const chatId = q.message?.chat?.id;
    const m = /^ap:(allow|deny):([0-9a-f-]{8,40})$/.exec(String(q.data || ""));
    // the button must be pressed by the owner account, in its own paired chat
    if (!m || !chat(chatId) || q.from?.id !== chatId || !isOwner(q.from)) return api("answerCallbackQuery", { callback_query_id: q.id }).catch(() => {});
    const can = !!config.get("agent")?.telegramCanApprove;
    const ok = can && services.agent?.approvals.resolve(m[2], m[1] === "allow", false);
    await api("answerCallbackQuery", { callback_query_id: q.id, text: !can ? "Approvals from Telegram are off" : ok ? (m[1] === "allow" ? "Allowed" : "Denied") : "No longer waiting" }).catch(() => {});
    if (q.message?.message_id) api("editMessageReplyMarkup", { chat_id: chatId, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
  }

  function onApproval(a) {
    if (a.status !== "pending") return;
    const can = !!config.get("agent")?.telegramCanApprove;
    const body = `<b>Waiting for a yes</b> · risk ${esc(a.risk)}\n${esc(a.title)}\n<pre>${esc(String(a.detail || "").slice(0, 900))}</pre>`;
    for (const c of served()) {
      const mine = a.via === "telegram";
      if (!mine && (c.muted || !config.get("telegram").notifyApprovals)) continue;
      if (can) send(c.chat_id, body, { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Allow", callback_data: `ap:allow:${a.id}` }, { text: "Deny", callback_data: `ap:deny:${a.id}` }]] } });
      else send(c.chat_id, body + "\nAnswer it on the Mac.", { parse_mode: "HTML" });
    }
  }

  async function poll() {
    let backoff = 1000;
    // Anything sent while the daemon was off is dropped: old orders must not run late.
    let offset = Number(state.get("offset")) || 0;
    try { const last = await api("getUpdates", { offset: -1, timeout: 0 }, { signal: abort.signal }); if (last.length) offset = last.at(-1).update_id + 1; } catch { /* first loop will report */ }
    while (running) {
      try {
        const ups = await api("getUpdates", { offset, timeout: pollTimeoutSec, allowed_updates: ["message", "callback_query"] }, { timeoutMs: (pollTimeoutSec + 10) * 1000, signal: abort.signal });
        lastError = null; backoff = 1000;
        for (const u of ups) {
          offset = u.update_id + 1; state.set("offset", offset);
          // Handled without awaiting the agent, so a long reply never blocks polling or /stop.
          if (u.message) onMessage(u.message).catch((e) => log.warn("message failed:", e.message));
          else if (u.callback_query) onCallback(u.callback_query).catch(() => {});
        }
      } catch (e) {
        if (!running || e.aborted) break;
        lastError = e.message;
        if (e.status === 401 || e.status === 404) { log.warn("Telegram rejected the bot token; stopping the bot"); running = false; break; }
        if (e.status === 409) lastError = "another program is polling this bot (409)";
        await new Promise((r) => setTimeout(r, backoff)); backoff = Math.min(backoff * 2, 60_000);
      }
    }
  }

  async function start() {
    if (running) return { ok: true };
    if (!(await keys.hasKey("telegram"))) throw new Error("no Telegram bot token — add one in Keys");
    try { const me = await api("getMe"); username = me.username || null; lastError = null; } catch (e) { lastError = e.message; throw e; }
    running = true; abort = new AbortController();
    api("setMyCommands", { commands: [["status", "Portfolio and trench"], ["positions", "Open positions"], ["go", "Start the trench trader"], ["halt", "Stop the trench trader"], ["stop", "Stop the current reply"], ["new", "Fresh conversation"], ["mute", "Trade notifications off"], ["unmute", "Trade notifications on"]].map(([command, description]) => ({ command, description })) }).catch(() => {});
    unsub.push(
      bus.on("trade.open", ({ data: p }) => { if (config.get("telegram").notifyTrades) broadcast(`🟢 <b>BUY ${esc(p.symbol)}</b> · ${sol(p.sizeSol)} ${p.chain === "bsc" ? "BNB" : "SOL"} · ${esc(p.lane)} · score ${Math.round(p.entryScore)}${p.mode === "live" ? " · LIVE" : " · paper"}\n<code>${esc(p.mint)}</code>`); }),
      bus.on("trade.close", ({ data: p }) => { if (config.get("telegram").notifyTrades) broadcast(`${p.pnlSol >= 0 ? "✅" : "🔻"} <b>SOLD ${esc(p.symbol)}</b> · ${signed(p.pnlSol)} ${p.chain === "bsc" ? "BNB" : "SOL"} (${signed(p.pnlPct, 1)}%) · ${esc(p.exitReason || "closed")} · held ${dur((p.closedAt || Date.now()) - p.openedAt)}`); }),
      bus.on("agent.approval", ({ data }) => onApproval(data)),
    );
    loop = poll().finally(() => { running = false; for (const u of unsub.splice(0)) u(); bus.emit("telegram.state", { running: false }); });
    bus.emit("telegram.state", { running: true, username });
    log(`bot @${username} polling`);
    return { ok: true };
  }

  async function stop() {
    if (!running) return { ok: true };
    running = false; abort?.abort();
    await Promise.race([loop, new Promise((r) => setTimeout(r, 3000))]);
    return { ok: true };
  }

  return {
    start, stop, send, broadcast, pairCode,
    isRunning: () => running,
    async status() {
      const configured = await keys.hasKey("telegram");
      const o = owner();
      const list = chats().map((c) => ({ id: c.chat_id, name: c.name, ...(c.username ? { username: c.username } : {}), served: !!o && c.username === o }));
      // no pairing code until an owner username is set: without one nobody can pair
      return { configured, running, ...(username ? { username } : {}), ...(o ? { owner: o } : {}), chats: list, ...(configured && running && o ? { pairCode: pairCode() } : {}), ...(lastError ? { lastError } : {}) };
    },
    /**
     * Set the one username the bot answers ("" locks the bot). Chats paired
     * under another username are unpaired, and the pairing code is replaced.
     */
    setOwner(v) {
      const raw = String(v ?? "").trim();
      const next = raw === "" ? "" : cleanUsername(raw);
      if (next === null) throw new Error("not a Telegram username: 4 to 32 letters, digits or _, starting with a letter");
      if (next !== owner() || config.get("telegram").owner !== next) {
        config.set("telegram", { owner: next });
        db.run("DELETE FROM telegram_chats WHERE username IS NOT NULL AND username <> ?", next);
        pair = null; strikes.clear();
        log(next ? `owner username set to @${next}` : "owner username cleared: the bot answers nobody");
        bus.emit("telegram.state", { running, username, owner: next });
      }
      return this.status();
    },
    unpair(id) { db.run("DELETE FROM telegram_chats WHERE chat_id = ?", Number(id)); return { ok: true }; },
  };
}
