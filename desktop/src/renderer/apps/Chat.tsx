/**
 * Chat.tsx: talk to the agent. It answers like a calm announcement: a yellow
 * "Aether" sign, then the words. Sessions on the left; the conversation streams in
 * from chat.message / chat.delta / chat.tool / chat.done. Tool calls show as
 * cards, thinking folds away, and a risky tool waiting for the owner shows its
 * approval right where the agent is stuck, answerable in one click.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { ChatMessage, ChatSession, ToolCall } from "../../../../shared/contract.ts";
import { call, on, errMsg } from "../lib/bridge.ts";
import { useHas } from "../lib/query.ts";
import { useCell } from "../lib/store.ts";
import { approvals, link } from "../lib/live.ts";
import * as f from "../lib/fmt.ts";
import { Gate, Empty, useNow } from "../ui/kit.tsx";
import { Markdown } from "../ui/Markdown.tsx";
import { ApprovalCard } from "../ui/Approval.tsx";
import { Icon } from "../ui/icons.tsx";
import { TitleSlot, useWin } from "../os/Window.tsx";
import { Arrow } from "./board.tsx";
import { Star } from "../ui/kit.tsx";
import "./chat.css";

const VIA: Record<string, string> = { desktop: "desk", cli: "cli", orb: "orb", voice: "voice", telegram: "telegram" };
/** One-tap openers for an empty conversation. */
const SUGGEST = ["What is rising on Elysium right now?", "How are my open positions doing?", "Why did you pass on the last coin?"];

function day(at: number) {
  const d = new Date(at), now = new Date();
  if (d.toDateString() === now.toDateString()) return f.hhmm(at);
  return f.date(at);
}

/* ── tool card ──────────────────────────────────────────────────────── */
function ToolCard({ t }: { t: ToolCall }) {
  const [open, setOpen] = useState(false);
  const input = useMemo(() => { try { return JSON.stringify(t.input, null, 1); } catch { return String(t.input); } }, [t.input]);
  const inline = input.replace(/\s+/g, " ");
  return (
    <div className={"cht-tool " + t.status}>
      <div className="cht-tool-h" onClick={() => setOpen((o) => !o)}>
        <span className={"cht-st " + t.status}>{t.status === "running" ? <i /> : <Icon name={t.status === "ok" ? "check" : "close"} size={11} />}</span>
        <span className="mono cht-tname">{t.name.replace(/^trench(es)?(?=\.|$)/, "engine")}</span>
        <span className="mono dim ellipsis grow">{inline === "{}" ? "" : inline}</span>
        <span className="num mute">{t.ms !== undefined ? t.ms + " ms" : t.status === "running" ? "running" : ""}</span>
        <Icon name="chevron" size={11} className={"cht-chev" + (open ? " open" : "")} />
      </div>
      {open ? (
        <div className="cht-tool-b">
          <span className="cap sm">Input</span>
          <pre>{input}</pre>
          {t.output !== undefined ? <><span className="cap sm">Output</span><pre>{t.output}</pre></> : null}
        </div>
      ) : t.output && t.status !== "running" ? (
        <div className="cht-tool-o mono ellipsis">{t.output.split("\n")[0]}</div>
      ) : null}
    </div>
  );
}

function Thinking({ text, live }: { text: string; live: boolean }) {
  const [open, setOpen] = useState(false);
  if (!text) return null;
  return (
    <div className={"cht-think" + (open ? " open" : "")}>
      <button className="cht-think-h" onClick={() => setOpen((o) => !o)}>
        <Icon name="chevron" size={10} className={"cht-chev" + (open ? " open" : "")} />
        <span className="cap sm">{live ? "Thinking…" : "Thinking"}</span>
        {!open ? <span className="dim ellipsis grow">{text.replace(/\s+/g, " ")}</span> : null}
      </button>
      {open ? <div className="cht-think-b">{text}</div> : null}
    </div>
  );
}

function Message({ m, children }: { m: ChatMessage; children?: React.ReactNode }) {
  const mine = m.role === "user";
  const live = !mine && !m.done;
  return (
    <div className={"cht-msg " + (mine ? "you" : "agent") + (live ? " live" : "")}>
      <div className="cht-meta">
        {mine ? <span className="cht-who you">You</span> : <span className="cht-who agent"><Star size={10} />Aether</span>}
        {m.via ? <span className="cht-via">{VIA[m.via] ?? m.via}</span> : null}
        <span className="num mute">{f.clock(m.at)}</span>
        {live ? <span className="cht-live"><i />speaking</span> : null}
      </div>
      <div className="cht-body">
        {!mine ? <Thinking text={m.thinking ?? ""} live={live && !m.text} /> : null}
        {!mine && m.tools?.length ? <div className="cht-tools">{m.tools.map((t) => <ToolCard key={t.id} t={t} />)}</div> : null}
        {children}
        {mine ? <div className="cht-plain sel">{m.text}</div> : m.text ? <Markdown text={m.text} /> : live ? <span className="cht-caret" /> : <span className="mute">(no text)</span>}
        {live && m.text ? <span className="cht-caret" /> : null}
      </div>
    </div>
  );
}

/* ── app ────────────────────────────────────────────────────────────── */
export default function Chat() {
  const ok = useHas("chat.send", "chat.sessions", "chat.history");
  return (
    <Gate ok={ok} module="Agent" methods={["chat.send", "chat.sessions", "chat.history"]}>
      <ChatInner />
    </Gate>
  );
}

function ChatInner() {
  const win = useWin();
  const lk = useCell(link);
  const pending = useCell(approvals);
  const [sessions, setSessions] = useState<ChatSession[] | null>(null);
  const [sid, setSid] = useState<string | null>((win.params.sessionId as string) ?? null);
  const [msgs, setMsgs] = useState<ChatMessage[]>([]);
  const [loading, setLoading] = useState(false);
  const [text, setText] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [confirmDel, setConfirmDel] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const sidRef = useRef(sid);
  sidRef.current = sid;
  const awaiting = useRef(false); // a send whose session id we do not know yet
  useNow(30_000);

  const loadSessions = async () => {
    try {
      const s = (await call("chat.sessions", {})) as ChatSession[];
      setSessions(s.slice().sort((a, b) => b.updatedAt - a.updatedAt));
      return s;
    } catch (e) { setErr(errMsg(e)); return null; }
  };

  useEffect(() => { if (lk.connected) loadSessions().then((s) => { if (s && !sidRef.current && s.length && !win.params.sessionId) setSid(s.slice().sort((a, b) => b.updatedAt - a.updatedAt)[0].id); }); }, [lk.connected]); // eslint-disable-line
  useEffect(() => { if (win.params.sessionId) setSid(win.params.sessionId as string); }, [win.params.sessionId]);

  useEffect(() => {
    if (!sid) { setMsgs([]); return; }
    let live = true;
    setLoading(true);
    call("chat.history", { sessionId: sid, limit: 200 })
      .then((h) => { if (live) { setMsgs((h as ChatMessage[]).slice().sort((a, b) => a.at - b.at)); stick.current = true; } })
      .catch((e) => live && setErr(errMsg(e)))
      .finally(() => live && setLoading(false));
    return () => { live = false; };
  }, [sid]);

  // Live stream for the open session; any other session just refreshes the list.
  useEffect(() => {
    const upsert = (m: ChatMessage) => setMsgs((xs) => {
      const i = xs.findIndex((x) => x.id === m.id);
      if (i < 0) return [...xs, m].sort((a, b) => a.at - b.at);
      const n = xs.slice(); n[i] = { ...xs[i], ...m, text: m.text || xs[i].text, thinking: m.thinking || xs[i].thinking, tools: m.tools?.length ? m.tools : xs[i].tools }; return n;
    });
    const mine = (s: string) => {
      if (s === sidRef.current) return true;
      if (awaiting.current && !sidRef.current) { awaiting.current = false; setSid(s); sidRef.current = s; return true; }
      return false;
    };
    const offs = [
      on("chat.message", (m: ChatMessage) => { if (mine(m.sessionId)) upsert(m); else loadSessions(); }),
      on("chat.delta", (d: { sessionId: string; messageId: string; text?: string; thinking?: string }) => {
        if (d.sessionId !== sidRef.current) return;
        setMsgs((xs) => {
          const i = xs.findIndex((x) => x.id === d.messageId);
          const base: ChatMessage = i >= 0 ? xs[i] : { id: d.messageId, sessionId: d.sessionId, role: "assistant", text: "", at: Date.now(), done: false };
          const m = { ...base, text: base.text + (d.text ?? ""), thinking: (base.thinking ?? "") + (d.thinking ?? "") };
          if (i < 0) return [...xs, m];
          const n = xs.slice(); n[i] = m; return n;
        });
      }),
      on("chat.tool", (d: { sessionId: string; messageId: string; tool: ToolCall }) => {
        if (d.sessionId !== sidRef.current) return;
        setMsgs((xs) => {
          const i = xs.findIndex((x) => x.id === d.messageId);
          const base: ChatMessage = i >= 0 ? xs[i] : { id: d.messageId, sessionId: d.sessionId, role: "assistant", text: "", at: Date.now(), done: false };
          const prev = base.tools ?? [];
          const tools = prev.some((t) => t.id === d.tool.id) ? prev.map((t) => (t.id === d.tool.id ? d.tool : t)) : [...prev, d.tool];
          const m = { ...base, tools };
          if (i < 0) return [...xs, m];
          const n = xs.slice(); n[i] = m; return n;
        });
      }),
      on("chat.done", (m: ChatMessage) => { if (m.sessionId === sidRef.current) upsert({ ...m, done: true }); loadSessions(); }),
    ];
    return () => offs.forEach((o) => o());
  }, []); // eslint-disable-line

  // Follow the bottom while the reader is there.
  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [msgs, pending.length]);

  const streaming = msgs.some((m) => m.role === "assistant" && !m.done);
  const lastRunning = (() => {
    for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === "assistant" && msgs[i].tools?.some((t) => t.status === "running")) return msgs[i].id;
    return null;
  })();

  const send = async (say?: string) => {
    const v = (say ?? text).trim();
    if (!v) return;
    if (say === undefined) setText("");
    setErr(null); stick.current = true;
    if (!sid) awaiting.current = true;
    try {
      const r = (await call("chat.send", { text: v, via: "desktop", ...(sid ? { sessionId: sid } : {}) })) as { sessionId: string; messageId: string };
      awaiting.current = false;
      if (r.sessionId !== sidRef.current) { sidRef.current = r.sessionId; setSid(r.sessionId); }
      loadSessions();
    } catch (e) { awaiting.current = false; setErr(errMsg(e)); if (say === undefined) setText(v); }
  };
  const stop = async () => { if (sid) { try { await call("chat.stop", { sessionId: sid }); } catch (e) { setErr(errMsg(e)); } } };
  const del = async (id: string) => {
    try {
      await call("chat.delete", { sessionId: id });
      setConfirmDel(null);
      if (id === sid) setSid(null);
      loadSessions();
    } catch (e) { setErr(errMsg(e)); }
  };

  const cur = sessions?.find((s) => s.id === sid);
  const approvalsInline = !!lastRunning && pending.length > 0;

  return (
    <div className="split cht">
      <TitleSlot>
        {streaming ? <span className="chip agent">speaking</span> : null}
        {pending.length ? <span className="chip cau">{pending.length} waiting for you</span> : null}
      </TitleSlot>
      <aside className="pane cht-side">
        <div className="bar sub">
          <span className="cht-side-t">Conversations</span>
          <span className="num mute">{sessions?.length ?? f.DASH}</span>
          <span className="grow" />
          <button className="ab-fac sm" onClick={() => { setSid(null); setMsgs([]); }} title="New conversation"><Icon name="plus" size={11} />New</button>
        </div>
        <div className="scroll">
          {sessions === null ? <div className="empty"><span className="cap">Loading…</span></div> : !sessions.length ? <Empty title="No conversations">Say something to start one.</Empty> : sessions.map((s) => (
            <div key={s.id} className={"cht-sess" + (s.id === sid ? " on" : "")} onClick={() => setSid(s.id)}>
              <div className="row" style={{ gap: 6 }}>
                <span className="ellipsis grow cht-sess-t">{s.title || "Untitled"}</span>
                {confirmDel === s.id ? (
                  <span className="row" style={{ gap: 3 }} onClick={(e) => e.stopPropagation()}>
                    <button className="btn sm danger" onClick={() => del(s.id)}>Delete</button>
                    <button className="btn sm ghost" onClick={() => setConfirmDel(null)}>Keep</button>
                  </span>
                ) : (
                  <button className="cht-x" title="Delete session" onClick={(e) => { e.stopPropagation(); setConfirmDel(s.id); }}><Icon name="trash" size={11} /></button>
                )}
              </div>
              <div className="row cht-sess-m">
                <span className="num">{day(s.updatedAt)}</span>
                <span className="grow" />
                <span className="num">{s.messages} msg</span>
              </div>
            </div>
          ))}
        </div>
      </aside>
      <section className="pane grow cht-main">
        <div className="bar">
          <span className="ellipsis cht-title">{cur ? cur.title : sid ? "Conversation" : "New conversation"}</span>
          {cur ? <span className="num mute nowrap">started {f.date(cur.createdAt)} {f.hhmm(cur.createdAt)}</span> : null}
          <span className="grow" />
          {streaming ? <button className="ab-fac sm neg" onClick={stop}><Icon name="stop" size={10} />Stop</button> : null}
        </div>
        <div className="scroll cht-log" ref={scroller} onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}>
          {loading && !msgs.length ? <div className="empty"><span className="cap">Loading…</span></div> : null}
          {!loading && !msgs.length ? (
            <div className="cht-hello">
              <div className="cht-hello-t">{sid ? "Nothing said yet." : "Trade above the clouds."}</div>
              <p>Ask the agent anything. It can read the Feed, recall memories, run sims and change its own settings. Risky tools on this Mac always wait for your approval.</p>
              <div className="cht-sugg">
                {SUGGEST.map((q) => <button key={q} className="ab-fac" onClick={() => void send(q)}>{q}<Arrow size={12} dir="r" /></button>)}
              </div>
            </div>
          ) : null}
          {msgs.map((m) => (
            <Message key={m.id} m={m}>
              {approvalsInline && m.id === lastRunning ? <div className="cht-appr">{pending.map((a) => <ApprovalCard key={a.id} a={a} />)}</div> : null}
            </Message>
          ))}
        </div>
        {pending.length && !approvalsInline ? <div className="cht-pinned">{pending.map((a) => <ApprovalCard key={a.id} a={a} compact />)}</div> : null}
        {err ? <div className="cht-err neg">{err}<button className="btn ghost sm" onClick={() => setErr(null)}>dismiss</button></div> : null}
        <form className="cht-comp" onSubmit={(e) => { e.preventDefault(); void send(); }}>
          <textarea className="input" rows={2} value={text} placeholder="Message the agent. Enter sends, Shift+Enter adds a line."
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }} />
          <button className="ab-sign cht-send" disabled={!text.trim()}>Send<Arrow size={13} dir="r" /></button>
        </form>
      </section>
    </div>
  );
}
