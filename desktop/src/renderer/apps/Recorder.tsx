/**
 * Recorder.tsx — the flight recorder: thoughts, decisions and log lines in
 * one time-ordered stream, newest first. Live while following; scrolling away
 * (or Pause) freezes the view and counts what arrived since. Click a decision
 * or a thought to jump to what it was about.
 */
import { Arrow } from "./sx.tsx";
import "./recorder.css";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Decision, Events, Thought, Ref } from "../../../../shared/contract.ts";
import { thoughts, decisions, logs, link } from "../lib/live.ts";
import { useCell } from "../lib/store.ts";
import { useHas, useRpc } from "../lib/query.ts";
import * as f from "../lib/fmt.ts";
import { open } from "../os/wm.ts";
import { TitleSlot } from "../os/Window.tsx";
import { Empty, VList } from "../ui/kit.tsx";
import { Icon } from "../ui/icons.tsx";

type Log = Events["log.line"];
type Entry =
  | { t: "thought"; key: string; at: number; x: Thought }
  | { t: "decision"; key: string; at: number; x: Decision }
  | { t: "log"; key: string; at: number; x: Log };
type Kind = Entry["t"];

const ACTIONS: Decision["action"][] = ["enter", "skip", "clip", "exit", "rotate", "hold", "extend"];
const SOURCES: Thought["source"][] = ["trench", "chat", "wallets", "intel", "voice", "system"];

function openRef(r: Ref) {
  if (r.type === "token") open("trenches", { mint: r.id });
  else if (r.type === "position") open("positions", { id: r.id });
  else if (r.type === "memory") open("memory", { id: r.id });
  else if (r.type === "wallet") open("wallets", { address: r.id });
  else if (r.type === "post") open("x", { id: r.id });
  else if (r.type === "app" && ["trenches", "positions", "brain", "memory", "chat", "x", "kolscan", "wallets", "simlab", "skills", "keys", "settings", "recorder", "voice", "security", "files"].includes(r.id)) open(r.id as never);
}

const srcLabel = (s: string) => (s === "trench" ? "feed" : s);

export default function Recorder() {
  const lk = useCell(link);
  const th = useCell(thoughts);
  const dc = useCell(decisions);
  const lg = useCell(logs);
  const hasThoughts = useHas("agent.thoughts");
  const hasDecisions = useHas("trench.decisions");
  // older thoughts than the live ring holds
  const past = useRpc<Thought[]>("agent.thoughts", { limit: 400 }, { enabled: hasThoughts === true });

  const [show, setShow] = useState<Record<Kind, boolean>>({ thought: true, decision: true, log: true });
  const [source, setSource] = useState<"" | Thought["source"]>("");
  const [action, setAction] = useState<"" | Decision["action"]>("");
  const [level, setLevel] = useState<"" | Log["level"]>("");
  const [q, setQ] = useState("");
  const [follow, setFollow] = useState(true);
  const [frozen, setFrozen] = useState<Entry[] | null>(null);

  const all = useMemo<Entry[]>(() => {
    const seen = new Set<string>();
    const out: Entry[] = [];
    for (const t of [...(past.data ?? []), ...th]) { if (seen.has(t.id)) continue; seen.add(t.id); out.push({ t: "thought", key: "t" + t.id, at: t.at, x: t }); }
    for (const d of dc) out.push({ t: "decision", key: "d" + d.id, at: d.at, x: d });
    lg.forEach((l, i) => out.push({ t: "log", key: "l" + l.ts + ":" + i + ":" + l.scope, at: l.ts, x: l }));
    out.sort((a, b) => b.at - a.at);
    return out;
  }, [past.data, th, dc, lg]);

  const counts = useMemo(() => {
    const c = { thought: 0, decision: 0, log: 0 };
    for (const e of all) c[e.t]++;
    return c;
  }, [all]);

  const base = follow || !frozen ? all : frozen;
  const fresh = !follow && frozen ? all.filter((e) => e.at > (frozen[0]?.at ?? 0)).length : 0;
  const ql = q.trim().toLowerCase();
  const rows = useMemo(() => base.filter((e) => {
    if (!show[e.t]) return false;
    if (e.t === "thought" && source && e.x.source !== source) return false;
    if (e.t === "decision" && action && e.x.action !== action) return false;
    if (e.t === "log" && level && e.x.level !== level) return false;
    if (ql) {
      const hay = e.t === "thought" ? e.x.text + " " + e.x.refs.map((r) => r.label ?? "").join(" ")
        : e.t === "decision" ? `${e.x.symbol} ${e.x.action} ${e.x.lane} ${e.x.reasons.join(" ")}`
        : `${e.x.scope} ${e.x.msg}`;
      if (!hay.toLowerCase().includes(ql)) return false;
    }
    return true;
  }), [base, show, source, action, level, ql]);

  const pause = () => { setFrozen(all); setFollow(false); };
  const resume = () => { setFrozen(null); setFollow(true); scroller.current?.querySelector(".scroll")?.scrollTo({ top: 0 }); };
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => { if (follow) setFrozen(null); }, [follow]);

  const toggle = (k: Kind) => setShow((s) => ({ ...s, [k]: !s[k] }));
  const nothing = !all.length;

  return (
    <div className="rec">
      <TitleSlot>
        {follow ? <span className="sx-gate pos rec-live">LIVE</span> : <span className="sx-gate cau">PAUSED{fresh ? ` · ${fresh} NEW` : ""}</span>}
      </TitleSlot>
      <div className="bar">
        <button className={"rec-tog t" + (show.thought ? " on" : "")} onClick={() => toggle("thought")}><i />Thoughts<span className="num">{counts.thought}</span></button>
        <button className={"rec-tog d" + (show.decision ? " on" : "")} onClick={() => toggle("decision")}><i />Decisions<span className="num">{counts.decision}</span></button>
        <button className={"rec-tog l" + (show.log ? " on" : "")} onClick={() => toggle("log")}><i />Log<span className="num">{counts.log}</span></button>
        <span className="grow" />
        <div className="rec-search">
          <Icon name="search" size={12} />
          <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter text, symbols, scopes" spellCheck={false} />
        </div>
        {follow ? <button className="sx-fac sm" onClick={pause} title="Freeze the view"><Icon name="stop" size={10} />Pause</button>
          : <button className="sx-go sm" onClick={resume} title="Back to live"><Arrow size={11} dir="up" />Back to live{fresh ? ` +${fresh}` : ""}</button>}
      </div>
      <div className="bar sub rec-filters">
        <span className="cap sm">Source</span>
        <select className="input" value={source} onChange={(e) => setSource(e.target.value as never)} disabled={!show.thought}>
          <option value="">any</option>{SOURCES.map((s) => <option key={s} value={s}>{srcLabel(s)}</option>)}
        </select>
        <span className="cap sm">Action</span>
        <select className="input" value={action} onChange={(e) => setAction(e.target.value as never)} disabled={!show.decision}>
          <option value="">any</option>{ACTIONS.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        <span className="cap sm">Level</span>
        <select className="input" value={level} onChange={(e) => setLevel(e.target.value as never)} disabled={!show.log}>
          <option value="">any</option><option value="info">info</option><option value="warn">warn</option><option value="error">error</option>
        </select>
        <span className="grow" />
        <span className="num dim" style={{ fontSize: 10.5 }}>{rows.length} of {all.length}</span>
      </div>
      <div className="thead rec-row">
        <div className="rt">Time</div><div className="rk">Type</div><div className="rs">Subject</div><div className="rx">Detail</div>
      </div>
      <div className="rec-list" ref={scroller}>
        {nothing ? (
          <Empty title={lk.connected ? "Nothing recorded yet" : "Not connected"} icon="recorder">
            {!lk.connected ? "The recorder fills from the background service's live stream." : hasThoughts === false && hasDecisions === false ? "No agent or Feed module yet: only log lines will appear here, as the service writes them." : "Thoughts, decisions and log lines appear here as they happen."}
          </Empty>
        ) : !rows.length ? <Empty title="No match" icon="filter">Nothing passes the current filters.</Empty> : (
          <VList items={rows} rowH={22} overscan={12} onScrollTop={(top) => { if (!top && follow) pause(); else if (top && !follow) resume(); }} render={(e) => <Row key={e.key} e={e} />} />
        )}
      </div>
    </div>
  );
}

function Row({ e }: { e: Entry }) {
  if (e.t === "thought") {
    const t = e.x;
    const ref = t.refs.find((r) => r.type !== "app") ?? t.refs[0];
    return (
      <div className={"trow rec-row rth " + t.kind + (ref ? " click" : "")} onClick={() => ref && openRef(ref)} title={t.text}>
        <div className="rt num">{f.clock(t.at)}<small>.{String(t.at % 1000).padStart(3, "0")}</small></div>
        <div className="rk"><span className="rec-k agent">{t.kind}</span></div>
        <div className="rs">{srcLabel(t.source)}</div>
        <div className="rx">
          <span className="rec-txt">{t.text}</span>
          {t.refs.filter((r) => r.type !== "app").slice(0, 2).map((r) => <span key={r.type + r.id} className="rec-ref" title={r.label}>{r.label ?? r.type}</span>)}{t.refs.length > 2 ? <span className="num mute" style={{ fontSize: 10 }}>+{t.refs.length - 2}</span> : null}
        </div>
      </div>
    );
  }
  if (e.t === "decision") {
    const d = e.x;
    const act = d.action === "enter" || d.action === "clip" || d.action === "exit" || d.action === "rotate";
    return (
      <div className="trow rec-row rdc click" onClick={() => open("trenches", { mint: d.mint })} title={d.reasons.join(" · ") + `\n${Object.entries(d.signals).map(([k, v]) => `${k}=${v}`).join("  ")}`}>
        <div className="rt num">{f.clock(d.at)}<small>.{String(d.at % 1000).padStart(3, "0")}</small></div>
        <div className="rk"><span className={"rec-k " + (act ? "agent solid" : "dim")}>{d.action}</span></div>
        <div className="rs"><b>${d.symbol}</b> <span className="num dim">{d.score}</span></div>
        <div className="rx"><span className="rec-lane">{d.lane}</span><span className="rec-txt">{d.reasons.join(" · ")}</span><span className="num mute rec-ms">{d.ms.toFixed(1)}ms</span></div>
      </div>
    );
  }
  const l = e.x;
  return (
    <div className={"trow rec-row rlg " + l.level} title={l.msg}>
      <div className="rt num">{f.clock(l.ts)}<small>.{String(l.ts % 1000).padStart(3, "0")}</small></div>
      <div className="rk"><span className={"rec-k " + (l.level === "error" ? "neg" : l.level === "warn" ? "cau" : "dim")}>{l.level}</span></div>
      <div className="rs mono">{srcLabel(l.scope)}</div>
      <div className="rx"><span className="rec-txt mono">{l.msg}</span></div>
    </div>
  );
}
