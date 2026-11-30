/**
 * agent — the chat brain. One loop drives every channel: the desktop Chat app,
 * the orb, the CLI, voice and Telegram all call chat.send (or services.agent.ask).
 *
 * Shape of a turn: owner text → Claude (streaming, adaptive thinking) → tool
 * calls run here → results go back → repeat until Claude ends the turn.
 *
 * Two transcripts are kept per session:
 *   chat_messages  what the owner sees (one row per owner message / reply)
 *   chat_api       what Claude sees: the exact API messages, append-only. The
 *                  system prompt and tool list are frozen on the session too,
 *                  because Claude's reasoning blocks are bound to that prefix.
 *
 * Cost (see cost.js, context.js): each turn is routed to the fast or the chat model;
 * the transcript is condensed early (agent.compactAtTokens, default 50k) into a
 * summary plus the last turns; after a pause (cache cold) old tool results become
 * digests and old reasoning is dropped; every call is priced into agent_usage, and an
 * optional daily cap (agent.dailyCapUsd) sends everything to the fast model.
 */
import { randomUUID } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import { createMac } from "./mac.js";
import { createApprovals, AGENT_DEFAULTS, AGENT_SCHEMA } from "./approvals.js";
import { createSkills } from "./skills.js";
import { createTools, TOOL_DEFS, DELEGATE_DEF, validate } from "./tools.js";
import { systemPrompt, contextLine, voiceNote } from "./prompt.js";
import { createSpend, routeTurn, escalates, normModel } from "./cost.js";
import { trimHistory, needsTrim, splitTail, transcriptText, trimMessage, estTokens } from "./context.js";
import { createWorker } from "./worker.js";

const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const MAX_TOKENS = 16_000;
const CACHE_COLD_MS = 5 * 60_000 - 20_000; // the prompt cache lives 5 minutes from its last use
const FAST_ESCALATE_STEPS = 4; // a fast turn that needs more tool rounds than this goes to the chat model
const SUMMARY_HEAD = "[Summary of this conversation so far, written by you earlier]";
const VIAS = new Set(["desktop", "cli", "orb", "voice", "telegram", "remote"]);
const CLIENT_TOOLS = new Set([...TOOL_DEFS, DELEGATE_DEF].map((t) => t.name));
/** Tools that changed name since a transcript was written: earlier name → current name. */
const LEGACY_TOOLS = { skill: "skill_load" };
/** Models documented to take the server-side refusal fallback. */
const takesFallback = (model) => /(opus-5|fable-5|mythos-5|sonnet-5-5)/.test(normModel(model));

const short = (s, n) => { s = String(s ?? "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };

/** Why a call failed, in words for the owner. Typed SDK errors only; no message matching. */
export function explain(e) {
  if (e instanceof Anthropic.AuthenticationError) return "Anthropic rejected the API key. Check it in the Keys app.";
  if (e instanceof Anthropic.PermissionDeniedError) return "This Anthropic key is not allowed to use the selected model. Pick another model in Settings.";
  if (e instanceof Anthropic.NotFoundError) return "The selected model was not found. Check the model name in Settings.";
  if (e instanceof Anthropic.RateLimitError) return "Anthropic is rate-limiting this key right now. Try again in a moment.";
  if (e instanceof Anthropic.APIConnectionError) return "I could not reach Anthropic. Check the internet connection.";
  if (e instanceof Anthropic.BadRequestError) return "Anthropic did not accept the request. Starting a new chat usually clears this.";
  if (e instanceof Anthropic.APIError) return `Anthropic returned an error (${e.status ?? "no status"}). Try again in a moment.`;
  return "Something went wrong inside Aether while answering. The log has the details.";
}

export async function register(ctx) {
  const { db, bus, config, rpc, RpcError, mind } = ctx;
  const log = ctx.log.child("agent");
  config.define("agent", AGENT_DEFAULTS);
  config.describe?.("agent", AGENT_SCHEMA);

  db.migrate("agent", [
    "CREATE TABLE chat_sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, system TEXT, tools TEXT, input_tokens INTEGER NOT NULL DEFAULT 0)",
    "CREATE TABLE chat_messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL, via TEXT, tools TEXT, thinking TEXT, done INTEGER NOT NULL DEFAULT 1)",
    "CREATE INDEX chat_messages_session ON chat_messages (session_id, at)",
    "CREATE TABLE chat_api (session_id TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, PRIMARY KEY (session_id, seq))",
    "ALTER TABLE chat_sessions ADD COLUMN last_call_at INTEGER",
    "ALTER TABLE chat_sessions ADD COLUMN lessons_seen TEXT",
  ]);
  // A reply that was mid-stream when the daemon last stopped is closed off, not left spinning.
  db.run("UPDATE chat_messages SET done = 1, text = CASE WHEN text = '' THEN '(interrupted)' ELSE text END WHERE done = 0");

  const mac = createMac({ paths: ctx.paths, log });
  const approvals = createApprovals({ bus, config, log });
  const skills = createSkills({ paths: ctx.paths, config, log });
  const spend = createSpend({ db, config });
  const os = { open: [], focused: null, at: 0 };
  let worker = null;
  const tools = createTools(ctx, { mac, skills, approvals, delegate: (i, o) => worker.run(i, o), osState: () => ({ open: os.open, focused: os.focused, seenSecAgo: os.at ? Math.round((Date.now() - os.at) / 1000) : null }) });
  worker = createWorker(ctx, { mac, skills, tools, spend, log });
  const llm = () => ctx.services.llm;

  /* ───────────── storage ───────────── */

  const rowToMsg = (r) => ({
    id: r.id, sessionId: r.session_id, role: r.role, text: r.text, at: r.at, ...(r.via ? { via: r.via } : {}),
    ...(r.tools ? { tools: JSON.parse(r.tools) } : {}), ...(r.thinking ? { thinking: r.thinking } : {}), done: !!r.done,
  });
  const saveMsg = (m) => db.run(
    "INSERT INTO chat_messages (id, session_id, role, text, at, via, tools, thinking, done) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET text = excluded.text, tools = excluded.tools, thinking = excluded.thinking, done = excluded.done",
    m.id, m.sessionId, m.role, m.text, m.at, m.via ?? null, m.tools?.length ? JSON.stringify(m.tools) : null, m.thinking || null, m.done ? 1 : 0);

  const apiLoad = (sid) => db.all("SELECT role, content FROM chat_api WHERE session_id = ? ORDER BY seq", sid).map((r) => ({ role: r.role, content: JSON.parse(r.content) }));
  const apiNextSeq = (sid) => (db.get("SELECT MAX(seq) AS s FROM chat_api WHERE session_id = ?", sid)?.s ?? -1) + 1;
  const apiAppend = (sid, role, content) => db.run("INSERT INTO chat_api (session_id, seq, role, content) VALUES (?, ?, ?, ?)", sid, apiNextSeq(sid), role, JSON.stringify(content));
  const apiReplace = (sid, messages) => db.tx(() => {
    db.run("DELETE FROM chat_api WHERE session_id = ?", sid);
    messages.forEach((m, i) => db.run("INSERT INTO chat_api (session_id, seq, role, content) VALUES (?, ?, ?, ?)", sid, i, m.role, JSON.stringify(m.content)));
  });
  /**
   * Add owner text as an API user message; merges into a trailing user message (after a summary).
   * Returns an undo that removes this turn again (used when a turn is refused). Only the tail is
   * ever touched, so what remains is still a prefix of what Claude saw.
   */
  function apiAppendUser(sid, text) {
    const last = db.get("SELECT seq, role, content FROM chat_api WHERE session_id = ? ORDER BY seq DESC LIMIT 1", sid);
    if (last?.role === "user") {
      const prev = JSON.parse(last.content);
      const blocks = typeof prev === "string" ? [{ type: "text", text: prev }] : prev;
      db.run("UPDATE chat_api SET content = ? WHERE session_id = ? AND seq = ?", JSON.stringify([...blocks, { type: "text", text }]), sid, last.seq);
      return () => db.tx(() => {
        db.run("DELETE FROM chat_api WHERE session_id = ? AND seq > ?", sid, last.seq);
        db.run("UPDATE chat_api SET content = ? WHERE session_id = ? AND seq = ?", JSON.stringify(blocks), sid, last.seq);
      });
    }
    const seq = apiNextSeq(sid);
    apiAppend(sid, "user", [{ type: "text", text }]);
    return () => db.run("DELETE FROM chat_api WHERE session_id = ? AND seq >= ?", sid, seq);
  }

  function snapshot() {
    const a = config.get("agent");
    return {
      system: systemPrompt({ name: config.get("app").name || "Aether", workspace: mac.workspace, skillIndex: skills.index(), sandbox: !!a.sandbox }),
      // The fast model may answer whenever routing is not pinned to the chat model or a cap is set.
      tools: JSON.stringify(tools.defs(a.webSearch !== false, { sandbox: !!a.sandbox, basicWeb: a.router !== "chat" || Number(a.dailyCapUsd) > 0 })),
    };
  }

  function getSession(id) {
    const r = db.get("SELECT * FROM chat_sessions WHERE id = ?", id);
    return r || null;
  }
  function ensureSession(id, firstText) {
    let s = id ? getSession(id) : null;
    if (s) return s;
    const snap = snapshot();
    const now = Date.now();
    const sid = id || randomUUID();
    db.run("INSERT INTO chat_sessions (id, title, created_at, updated_at, system, tools) VALUES (?, ?, ?, ?, ?, ?)", sid, short(firstText, 48) || "New chat", now, now, snap.system, snap.tools);
    return getSession(sid);
  }

  /**
   * Skills or settings changed since this session froze its prompt: adopt the new
   * prompt and tools. Reasoning blocks made under the old ones would no longer
   * verify, so they are dropped here, once, at a turn boundary.
   */
  function refreshSnapshot(session) {
    const snap = snapshot();
    if (snap.system === session.system && snap.tools === session.tools) return session;
    const msgs = apiLoad(session.id).map(stripThinking).map(renameLegacy);
    apiReplace(session.id, msgs);
    db.run("UPDATE chat_sessions SET system = ?, tools = ? WHERE id = ?", snap.system, snap.tools, session.id);
    return getSession(session.id);
  }

  /** Tool calls in an old transcript that use a tool's former name get its current name. */
  function renameLegacy(m) {
    if (m.role !== "assistant" || !Array.isArray(m.content) || !m.content.some((b) => b.type === "tool_use" && LEGACY_TOOLS[b.name])) return m;
    return { role: m.role, content: m.content.map((b) => (b.type === "tool_use" && LEGACY_TOOLS[b.name] ? { ...b, name: LEGACY_TOOLS[b.name] } : b)) };
  }

  function stripThinking(m) {
    if (m.role !== "assistant" || !Array.isArray(m.content)) return m;
    const content = m.content.filter((b) => b.type !== "thinking" && b.type !== "redacted_thinking");
    return { role: m.role, content: content.length ? content : [{ type: "text", text: "(no visible reply)" }] };
  }

  /** Rough size of what one request carries: prompt, tools and transcript. */
  const sizeOf = (session, messages) => estTokens(session.system) + estTokens(session.tools) + estTokens(messages);

  /**
   * Condense a long session: older turns become a summary (written by the fast model),
   * the last owner turns are kept with their reasoning removed and old results digested.
   * The API's history check allows this shape: no kept block carries reasoning that was
   * bound to the old prefix. Runs only at a turn boundary.
   */
  async function compact(session) {
    const msgs = apiLoad(session.id);
    if (msgs.length < 4) return session;
    const compactAt = Math.max(20_000, Number(config.get("agent").compactAtTokens) || 50_000);
    const cut = splitTail(msgs, { keepTokens: Math.min(12_000, Math.round(compactAt * 0.25)), keepTurns: 2 });
    const head = cut > 0 ? msgs.slice(0, cut) : msgs;
    const tail = cut > 0 ? trimHistory(msgs.slice(cut)).messages : [];
    if (head.length < 2) return session;
    mind.think("think", "This chat is getting long. Condensing what we covered so far.", { source: "chat", intensity: 0.3 });
    const summary = await summarise(session.id, head);
    if (!summary) { log.warn("compaction failed; keeping full history"); return session; }
    const lead = { type: "text", text: `${SUMMARY_HEAD}\n${summary}\n[End of summary]` };
    const next = tail.length
      // A kept turn never opens with results whose calls were summarised away.
      ? [{ role: "user", content: [lead, ...trimMessage(tail[0]).content.filter((b) => b.type !== "tool_result")] }, ...tail.slice(1)]
      : [{ role: "user", content: [lead] }];
    const snap = snapshot();
    apiReplace(session.id, next);
    db.run("UPDATE chat_sessions SET system = ?, tools = ?, input_tokens = ? WHERE id = ?", snap.system, snap.tools, sizeOf(snap, next), session.id);
    bus.emit("chat.compacted", { sessionId: session.id, kept: next.length, summarised: head.length });
    return getSession(session.id);
  }

  /** The fast model writes the summary; its cost is recorded like any other call. */
  async function summarise(sessionId, messages) {
    const client = await llm().client();
    if (!client) return null;
    const model = llm().model("fast");
    const req = {
      model, max_tokens: 3000,
      system: "You condense a conversation between an owner and their assistant Aether so the assistant can continue it without the original. The text may start with an earlier summary: fold it in. Keep: what the owner asked for and prefers, decisions made, work in progress and its exact state (file paths, commands, ids, mints, wallets, settings values), facts and numbers that were established and when, lessons learned, and anything promised but not yet done. Leave out pleasantries, tool chatter and raw data that a tool can fetch again. Write plain prose and short lists, at most about 600 words.",
      messages: [{ role: "user", content: transcriptText(messages) }],
    };
    try {
      let res;
      try { res = await client.messages.create({ ...req, output_config: { effort: "low" } }, { timeout: 120_000, maxRetries: 1 }); }
      catch (e) { if (e instanceof Anthropic.BadRequestError) res = await client.messages.create(req, { timeout: 120_000, maxRetries: 1 }); else throw e; }
      llm().track?.(res.usage);
      spend.record({ sessionId, model, kind: "compact", usage: res.usage });
      if (res.stop_reason === "refusal") return null;
      return res.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim() || null;
    } catch (e) { if (e instanceof Anthropic.APIError) llm().failed?.(e); else log.warn("summary failed:", e?.message || e); return null; }
  }

  /* ───────────── one model call ───────────── */

  /**
   * Cache breakpoints (at most four): the system prompt (covers tools + system), the
   * summary that opens a condensed chat, the end of the previous request, and the newest
   * block. Markers do not count as history edits.
   */
  function withBreakpoints(messages) {
    const last = messages.length - 1;
    const mark = new Map([[last, "end"]]); // message index → "end" (its last block) | "first" (its first block)
    const first = messages[0];
    if (last > 0 && first?.role === "user" && Array.isArray(first.content) && first.content[0]?.type === "text" && first.content[0].text.startsWith(SUMMARY_HEAD)) mark.set(0, "first");
    for (let i = last - 1; i > 0; i--) if (messages[i].role === "user") { mark.set(i, "end"); break; }
    return messages.map((x, i) => {
      if (!mark.has(i) || !Array.isArray(x.content) || !x.content.length) return x;
      const c = x.content.slice();
      const at = mark.get(i) === "first" ? 0 : c.length - 1;
      if (c[at].type !== "text" && c[at].type !== "tool_result") return x;
      c[at] = { ...c[at], cache_control: { type: "ephemeral" } };
      return { role: x.role, content: c };
    });
  }

  /** The model id for a role ("fast" | "chat") with the provider in use. */
  async function modelFor(role) {
    const viaOpenRouter = (await llm().provider?.()) === "openrouter";
    const m = viaOpenRouter ? { ...config.get("models"), ...(config.get("llm").openrouterModels || {}) } : config.get("models");
    return role === "fast" ? m.fast : m.chat;
  }

  /** Stream one request with the model for `role`. Returns the final message; emits deltas and tool starts through `on`. */
  async function callModel({ session, messages, signal, on, plain = false, role = "chat" }) {
    const client = await llm().client();
    if (!client) throw new RpcError("E_NO_KEY", "no model key");
    // OpenRouter is not documented to accept the server-side fallback beta, so it always takes the plain request.
    const viaOpenRouter = (await llm().provider?.()) === "openrouter";
    if (viaOpenRouter) plain = true;
    const m = viaOpenRouter ? { ...config.get("models"), ...(config.get("llm").openrouterModels || {}) } : config.get("models");
    const model = role === "fast" ? m.fast : m.chat;
    if (!takesFallback(model)) plain = true;
    const effort = role === "fast" ? "low" : ["low", "medium", "high", "xhigh", "max"].includes(m.effort) ? m.effort : "medium";
    const body = {
      model, max_tokens: MAX_TOKENS,
      system: [{ type: "text", text: session.system, cache_control: { type: "ephemeral" } }],
      tools: JSON.parse(session.tools),
      messages: withBreakpoints(messages),
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort },
    };
    const stream = plain
      ? client.messages.stream(body, { signal })
      : client.beta.messages.stream({ ...body, betas: [FALLBACK_BETA], fallbacks: "default" }, { signal });
    for await (const ev of stream) {
      if (ev.type === "content_block_delta") {
        if (ev.delta.type === "text_delta") on.text(ev.delta.text);
        else if (ev.delta.type === "thinking_delta") on.thinking(ev.delta.thinking);
      } else if (ev.type === "content_block_start") {
        const b = ev.content_block;
        if (b.type === "tool_use" || b.type === "server_tool_use") on.toolStart(b);
        else if (b.type === "text" || b.type === "thinking") on.blockStart(b.type);
      } else if (ev.type === "content_block_stop") on.blockStop();
    }
    const msg = await stream.finalMessage();
    llm().track(msg.usage);
    msg.costUsd = spend.record({ sessionId: session.id, model, kind: "chat", usage: msg.usage });
    db.run("UPDATE chat_sessions SET last_call_at = ? WHERE id = ?", Date.now(), session.id);
    return msg;
  }

  /** callModel with the two documented recoveries for a rejected request. */
  async function callModelSafe(args) {
    try { return await callModel(args); } catch (e) {
      if (!(e instanceof Anthropic.BadRequestError) || args.signal?.aborted) throw e;
      log.warn("request rejected; retrying without the fallback beta");
      args.on.reset();
      try { return await callModel({ ...args, plain: true }); } catch (e2) {
        if (!(e2 instanceof Anthropic.BadRequestError)) throw e2;
        // Last resort: earlier reasoning blocks may no longer verify. Drop them once and go on.
        log.warn("request rejected again; dropping earlier reasoning blocks and retrying once");
        const stripped = args.messages.map(stripThinking);
        apiReplace(args.session.id, stripped);
        args.on.reset();
        return callModel({ ...args, messages: stripped, plain: true });
      }
    }
  }

  /**
   * A one-line note of the newest lessons, added to an owner turn only when they changed
   * since this chat last saw them. Memory itself is read with memory_search, never pasted.
   */
  function lessonsNote(session) {
    let ls;
    try { ls = ctx.services.memory?.recentLessons?.(3) || []; } catch { ls = []; }
    if (!ls.length) return "";
    const key = ls.map((l) => l.id).join(",");
    if (key === session.lessons_seen) return "";
    db.run("UPDATE chat_sessions SET lessons_seen = ? WHERE id = ?", key, session.id);
    return `\n[Recent lessons in memory: ${ls.map((l) => `"${l.title}"`).join(" · ")}. memory_search for more.]`;
  }

  /* ───────────── a whole turn ───────────── */

  const running = new Map(); // sessionId → { abort, messageId }
  const queues = new Map(); // sessionId → promise tail

  async function runTurn({ session, text, via, assistant, onText, note = "" }) {
    const sid = session.id;
    const abort = new AbortController();
    running.set(sid, { abort, messageId: assistant.id });
    const before = mind.state();
    const calls = new Map(); // tool_use id → ToolCall
    let pendingText = ""; // text of the step in flight (discarded if the request is retried)
    let needGap = false;
    const emitTool = (t) => { assistant.tools = [...calls.values()]; bus.emit("chat.tool", { sessionId: sid, messageId: assistant.id, tool: t }); };
    let curThinking = "";
    const on = {
      text(d) { if (needGap && assistant.text) { d = "\n\n" + d; } needGap = false; pendingText += d; assistant.text += d; bus.emit("chat.delta", { sessionId: sid, messageId: assistant.id, text: d }); onText?.(d); },
      thinking(d) { curThinking += d; assistant.thinking = (assistant.thinking || "") + d; bus.emit("chat.delta", { sessionId: sid, messageId: assistant.id, thinking: d }); },
      toolStart(b) { const t = { id: b.id, name: b.name, input: {}, status: "running" }; calls.set(b.id, t); emitTool(t); },
      blockStart(type) { if (type === "thinking") { curThinking = ""; if (assistant.thinking) { assistant.thinking += "\n\n"; } } },
      blockStop() { if (curThinking.trim()) { mind.think("think", short(curThinking, 260), { source: "chat", intensity: 0.5 }); curThinking = ""; } },
      reset() { if (pendingText) { assistant.text = assistant.text.slice(0, assistant.text.length - pendingText.length); pendingText = ""; } for (const [id, t] of calls) if (t.status === "running") calls.delete(id); },
    };

    const finish = (extra) => {
      if (extra) { assistant.text = assistant.text ? `${assistant.text}\n\n${extra}` : extra; }
      for (const t of calls.values()) if (t.status === "running") t.status = "error";
      assistant.tools = [...calls.values()];
      assistant.done = true;
      saveMsg(assistant);
      db.run("UPDATE chat_sessions SET updated_at = ? WHERE id = ?", Date.now(), sid);
      bus.emit("chat.done", { ...assistant });
      running.delete(sid);
      mind.setState(before.state === "thinking" || before.state === "acting" ? "idle" : before.state, before.detail);
      return assistant;
    };

    try {
      if (!(await llm()?.available())) return finish("I have no model key yet. Add an Anthropic or OpenRouter key in the Keys app and I can talk.");
      session = refreshSnapshot(session);
      const a = config.get("agent");
      // Which model answers. Auto: routine -> fast; money, settings, research -> chat.
      const capHit = spend.capHit();
      const route = routeTurn({ text, via, mode: a.router || "auto", capHit });
      let role = route.role;
      bus.emit("chat.route", { sessionId: sid, messageId: assistant.id, role, why: route.why });
      if (capHit) mind.think("warn", `Daily spend cap reached ($${spend.cap().toFixed(2)}): answering with the fast model.`, { source: "chat", intensity: 0.5 });

      // That model's cache for this chat has expired (caches are per model and live five
      // minutes), so the next request rewrites everything anyway: send less of it. Old
      // results become digests and old reasoning is dropped.
      const lastAt = spend.lastCall(sid, await modelFor(role));
      const cold = !lastAt || Date.now() - lastAt > CACHE_COLD_MS;
      if (cold && a.trimHistory !== false) {
        const msgs = apiLoad(sid);
        if (msgs.length && needsTrim(msgs)) {
          const { messages: trimmed } = trimHistory(msgs, { keepLastTurn: false });
          apiReplace(sid, trimmed);
          db.run("UPDATE chat_sessions SET input_tokens = ? WHERE id = ?", sizeOf(session, trimmed), sid);
          session = getSession(sid);
        }
      }
      const compactAt = Math.max(20_000, Number(a.compactAtTokens) || 50_000);
      if (session.input_tokens > compactAt) session = await compact(session);

      const undoTurn = apiAppendUser(sid, `${contextLine({ via, mode: config.get("app").mode })}${note ? ` ${note}` : ""}${lessonsNote(session)}\n${text}`);
      mind.setState("thinking", short(text, 60));
      mind.think("observe", `Owner (${via}): ${short(text, 180)}`, { source: via === "voice" ? "voice" : "chat", refs: [{ type: "app", id: "chat" }], intensity: 0.6 });

      const maxSteps = Math.max(1, Math.min(200, Number(config.get("agent").maxSteps) || 40));
      let fastSteps = 0;
      for (let step = 0; step < maxSteps; step++) {
        pendingText = "";
        const messages = apiLoad(sid);
        mind.setState("thinking", step ? "working" : short(text, 60));
        if (role === "fast" && !capHit && a.router !== "fast" && fastSteps >= FAST_ESCALATE_STEPS) { role = "chat"; bus.emit("chat.route", { sessionId: sid, messageId: assistant.id, role, why: "many steps" }); }
        const msg = await callModelSafe({ session, messages, signal: abort.signal, on, role });
        if (role === "fast") fastSteps++;
        const stepText = pendingText; // what this step streamed, in case the step is thrown away
        pendingText = "";
        needGap = true;
        const usedIn = (msg.usage?.input_tokens || 0) + (msg.usage?.cache_read_input_tokens || 0) + (msg.usage?.cache_creation_input_tokens || 0);
        db.run("UPDATE chat_sessions SET input_tokens = ? WHERE id = ?", usedIn, sid);

        // Fill in inputs now that they are complete; settle server-side tools.
        for (const b of msg.content) {
          if (b.type === "tool_use" || b.type === "server_tool_use") { const t = calls.get(b.id) || { id: b.id, name: b.name, status: "running" }; t.input = b.input; calls.set(b.id, t); if (b.type === "server_tool_use") emitTool(t); }
          else if (typeof b.type === "string" && b.type.endsWith("_tool_result") && b.tool_use_id && calls.has(b.tool_use_id)) {
            const t = calls.get(b.tool_use_id); const failed = b.content && !Array.isArray(b.content) && typeof b.content === "object" && String(b.content.type || "").endsWith("_error");
            t.status = failed ? "error" : "ok"; t.output = failed ? String(b.content.error_code || "failed") : Array.isArray(b.content) ? `${b.content.length} results` : "done"; emitTool(t);
          }
        }

        // The fast model reached for money, settings, launches, the shell or delegation:
        // throw this step away and let the chat model decide it (not when capped or pinned to fast).
        const fastUses = role === "fast" && !capHit && a.router !== "fast" ? msg.content.filter((b) => b.type === "tool_use" && escalates(b.name, b.input || {})) : [];
        if (fastUses.length && msg.stop_reason === "tool_use") {
          if (stepText && assistant.text.endsWith(stepText)) assistant.text = assistant.text.slice(0, assistant.text.length - stepText.length);
          needGap = !!assistant.text;
          for (const b of msg.content) if (b.type === "tool_use") calls.delete(b.id);
          assistant.tools = [...calls.values()];
          role = "chat";
          bus.emit("chat.route", { sessionId: sid, messageId: assistant.id, role, why: `escalated for ${fastUses[0].name}` });
          step--; // the thrown-away step does not count
          continue;
        }

        if (msg.stop_reason === "refusal") {
          // Nothing from a refused turn is kept in Claude's view of the conversation.
          undoTurn();
          for (const b of msg.content) if (b.type === "tool_use") calls.delete(b.id);
          return finish(assistant.text ? null : "I can't help with that one.");
        }

        apiAppend(sid, "assistant", msg.content);
        const uses = msg.content.filter((b) => b.type === "tool_use");

        if (msg.stop_reason === "pause_turn") continue; // a server tool is still working; send the turn back as is
        if (msg.stop_reason === "max_tokens" && uses.length) {
          // The call was cut off mid-input: never run it.
          apiAppend(sid, "user", uses.map((b) => ({ type: "tool_result", tool_use_id: b.id, is_error: true, content: "The reply hit its length limit before this call was complete, so it was not run. Send it again; split large content into smaller calls." })));
          for (const b of uses) { const t = calls.get(b.id); t.status = "error"; t.output = "cut off"; emitTool(t); }
          continue;
        }
        if (msg.stop_reason !== "tool_use" || !uses.length) {
          if (msg.stop_reason === "max_tokens") return finish("(I hit the length limit for one reply. Say \"continue\" and I will pick up from here.)");
          if (msg.stop_reason === "model_context_window_exceeded") { await compact(getSession(sid)); return finish("(This chat grew too long, so I condensed it. Ask again and I will carry on.)"); }
          return finish();
        }

        // Run the calls, in order, one result per call.
        const results = [];
        for (const b of uses) {
          const t = calls.get(b.id);
          if (abort.signal.aborted) { results.push({ type: "tool_result", tool_use_id: b.id, is_error: true, content: "Stopped by the owner before this ran." }); t.status = "error"; t.output = "stopped"; emitTool(t); continue; }
          const cap = tools.label(b.name, b.input || {});
          mind.setState("acting", cap);
          mind.think("act", cap, { source: "chat", intensity: 0.55, refs: tools.appFor(b.name, b.input || {}) ? [{ type: "app", id: tools.appFor(b.name, b.input || {}) }] : [] });
          const t0 = Date.now();
          const def = b.name === "delegate" ? DELEGATE_DEF : TOOL_DEFS.find((d) => d.name === b.name);
          const bad = !CLIENT_TOOLS.has(b.name) ? `Unknown tool: ${b.name}` : validate(def.input_schema, b.input);
          const r = bad ? { text: `INVALID_INPUT: ${bad}. Send the call again with valid input.`, isError: true } : await tools.run(b.name, b.input, { via, signal: abort.signal, sessionId: sid });
          t.status = r.isError ? "error" : "ok"; t.ms = Date.now() - t0; t.output = short(r.text, 1500);
          emitTool(t);
          results.push({ type: "tool_result", tool_use_id: b.id, content: r.text || "(empty)", ...(r.isError ? { is_error: true } : {}) });
        }
        apiAppend(sid, "user", results);
        saveMsg(assistant); // progress survives a crash
        if (abort.signal.aborted) return finish("(stopped)");
      }
      return finish("(I reached my step limit for one request. Say \"continue\" to keep going.)");
    } catch (e) {
      if (abort.signal.aborted || e instanceof Anthropic.APIUserAbortError) {
        // The owner's message stays; a half-streamed reply was never added to Claude's view.
        return finish("(stopped)");
      }
      if (e instanceof Anthropic.APIError) llm().failed(e); else log.error("turn failed:", e);
      mind.think("warn", explain(e), { source: "chat", intensity: 0.7 });
      return finish(explain(e));
    }
  }

  /** Queue a turn on its session. Returns ids at once and a promise for the finished reply. */
  function send({ sessionId, text, via = "desktop", onText, note = "" }) {
    text = String(text ?? "").trim();
    if (!text) throw new RpcError("E_BAD_REQUEST", "text required");
    if (text.length > 100_000) throw new RpcError("E_BAD_REQUEST", "message too long");
    if (!VIAS.has(via)) via = "desktop";
    const session = ensureSession(sessionId ? String(sessionId).slice(0, 80) : null, text);
    const now = Date.now();
    const user = { id: randomUUID(), sessionId: session.id, role: "user", text, at: now, via, done: true };
    const assistant = { id: randomUUID(), sessionId: session.id, role: "assistant", text: "", at: now + 1, via, tools: [], done: false };
    saveMsg(user); bus.emit("chat.message", user);
    saveMsg(assistant); bus.emit("chat.message", { ...assistant });
    const prev = queues.get(session.id) || Promise.resolve();
    const done = prev.catch(() => {}).then(() => runTurn({ session: getSession(session.id), text, via, assistant, onText, note: String(note || "").slice(0, 900) }));
    const tail = done.catch((e) => log.error("turn crashed:", e));
    queues.set(session.id, tail);
    tail.then(() => { if (queues.get(session.id) === tail) queues.delete(session.id); });
    return { sessionId: session.id, messageId: assistant.id, userMessageId: user.id, done };
  }

  /* ───────────── RPC ───────────── */

  rpc.handle("chat.send", (p) => { const r = send(p); return { sessionId: r.sessionId, messageId: r.messageId, userMessageId: r.userMessageId }; });
  rpc.handle("chat.stop", ({ sessionId }) => { const r = running.get(String(sessionId)); r?.abort.abort(); return { ok: true }; });
  rpc.handle("chat.sessions", () => db.all("SELECT s.id, s.title, s.created_at, s.updated_at, (SELECT COUNT(*) FROM chat_messages m WHERE m.session_id = s.id) AS n FROM chat_sessions s ORDER BY s.updated_at DESC LIMIT 200")
    .map((r) => ({ id: r.id, title: r.title, createdAt: r.created_at, updatedAt: r.updated_at, messages: r.n })));
  rpc.handle("chat.history", ({ sessionId, limit = 200 }) => db.all("SELECT * FROM (SELECT * FROM chat_messages WHERE session_id = ? ORDER BY at DESC LIMIT ?) ORDER BY at ASC", String(sessionId), Math.max(1, Math.min(1000, Number(limit) || 200))).map(rowToMsg));
  rpc.handle("chat.delete", ({ sessionId }) => {
    const sid = String(sessionId);
    running.get(sid)?.abort.abort();
    db.tx(() => { for (const t of ["chat_api", "chat_messages"]) db.run(`DELETE FROM ${t} WHERE session_id = ?`, sid); db.run("DELETE FROM chat_sessions WHERE id = ?", sid); });
    return { ok: true };
  });

  rpc.handle("agent.spend", ({ days = 7 } = {}) => spend.report(Number(days) || 7));
  rpc.handle("agent.state", () => ({ ...mind.state(), thoughts: mind.recent(60) }));
  rpc.handle("agent.thoughts", ({ limit = 60 }) => mind.recent(Math.max(1, Math.min(400, Number(limit) || 60))));
  rpc.handle("agent.approvals", () => approvals.list());
  rpc.handle("agent.approve", ({ id, allow, always }, meta) => {
    if (meta?.client === "agent") throw new RpcError("E_FORBIDDEN", "the agent cannot approve its own requests");
    if (!approvals.resolve(id, !!allow, !!always)) throw new RpcError("E_NOT_FOUND", "no pending approval with that id");
    return { ok: true };
  });

  rpc.handle("skills.list", () => skills.list());
  rpc.handle("skills.get", ({ id }) => skills.get(id));
  rpc.handle("skills.toggle", ({ id, enabled }) => {
    try { const s = skills.toggle(id, !!enabled); if (!s) throw new RpcError("E_NOT_FOUND", "no such skill"); return s; }
    catch (e) { if (e.code === "E_FORBIDDEN") throw new RpcError("E_FORBIDDEN", e.message); throw e; }
  });
  rpc.handle("skills.rescan", () => ({ skills: skills.rescan() }));

  rpc.handle("os.report", ({ open, focused }) => { os.open = Array.isArray(open) ? open.map(String).slice(0, 40) : []; os.focused = focused ? String(focused) : null; os.at = Date.now(); return { ok: true }; });

  const fsErr = (e) => new RpcError(e?.code === "ENOENT" ? "E_NOT_FOUND" : "E_BAD_REQUEST", e?.code === "ENOENT" ? "not found" : String(e?.message || e));
  rpc.handle("files.list", async ({ path: p }) => { try { return await mac.files.list(p || "."); } catch (e) { throw fsErr(e); } });
  rpc.handle("files.read", async ({ path: p }) => { try { return await mac.files.read(p); } catch (e) { throw fsErr(e); } });

  /**
   * For other modules (voice, Telegram): ask({ text, via, sessionId, onText, voice?, interrupted?, cues? }) → { sessionId, messageId, text }.
   * Resolves when the reply is complete. voice / interrupted / cues become a short note the model sees
   * next to the words (not shown in the chat): the reply will be heard, what it was cut off saying, how
   * the owner sounded.
   */
  ctx.services.agent = {
    async ask({ text, via = "desktop", sessionId, onText, voice, interrupted, cues }) {
      const r = send({ text, via, sessionId, onText, note: voiceNote({ via, voice, interrupted, cues }) });
      const m = await r.done;
      return { sessionId: r.sessionId, messageId: r.messageId, text: m?.text || "" };
    },
    stop: (sessionId) => running.get(String(sessionId))?.abort.abort(),
    busy: (sessionId) => running.has(String(sessionId)),
    approvals, skills, mac, tools, spend, worker,
  };

  return {
    stop() { for (const r of running.values()) r.abort.abort(); approvals.cancelAll(); },
  };
}
