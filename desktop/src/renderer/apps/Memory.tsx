/**
 * Memory.tsx — one memory in full: its record (markdown), what it is about,
 * how it links to other memories (navigable, with back / forward), and the
 * trade it records. With nothing selected, a searchable index of memories.
 */
import { unitOf } from "../lib/chain.ts";
import { Arrow, Way } from "./sx.tsx";
import "./memory.css";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Memory as Mem, MemoryKind, MemoryLink, Position } from "../../../../shared/contract.ts";
import { call, errMsg } from "../lib/bridge.ts";
import { graph } from "../lib/live.ts";
import { useHas, useRpc } from "../lib/query.ts";
import * as f from "../lib/fmt.ts";
import { open } from "../os/wm.ts";
import { useWin, TitleSlot } from "../os/Window.tsx";
import { Gate, Empty, VList, Copy, Seg } from "../ui/kit.tsx";
import { Markdown } from "../ui/Markdown.tsx";
import { Icon } from "../ui/icons.tsx";
import { valRGB } from "./brainSim.ts";

type Linked = MemoryLink & { other: Pick<Mem, "id" | "kind" | "title" | "valence"> };
const KINDS: MemoryKind[] = ["trade", "lesson", "token", "wallet", "segment", "note", "chat", "sim"];

export default function Memory() {
  const ok = useHas("memory.get", "memory.search");
  const { params } = useWin();
  // in-window history: external opens push, links push, back/forward move
  const [hist, setHist] = useState<{ stack: (string | null)[]; i: number }>({ stack: [params.id ?? null], i: 0 });
  useEffect(() => {
    const id = (params.id as string | undefined) ?? null;
    setHist((h) => (h.stack[h.i] === id ? h : { stack: [...h.stack.slice(0, h.i + 1), id], i: h.i + 1 }));
  }, [params.id]);
  const cur = hist.stack[hist.i];
  const go = (id: string | null) => setHist((h) => (h.stack[h.i] === id ? h : { stack: [...h.stack.slice(0, h.i + 1), id], i: h.i + 1 }));
  return (
    <Gate ok={ok} module="Memory" methods={["memory.get", "memory.search"]}>
      <TitleSlot>
        <button className="btn icon sm" disabled={hist.i === 0} onClick={() => setHist((h) => ({ ...h, i: h.i - 1 }))} title="Back"><Icon name="back" size={11} /></button>
        <button className="btn icon sm" disabled={hist.i >= hist.stack.length - 1} onClick={() => setHist((h) => ({ ...h, i: h.i + 1 }))} title="Forward"><Icon name="chevron" size={11} /></button>
        <button className={"btn sm" + (cur ? "" : " on")} onClick={() => go(null)} title="All memories">Index</button>
      </TitleSlot>
      {cur ? <Detail key={cur} id={cur} go={go} /> : <Index go={go} />}
    </Gate>
  );
}

/* ── one memory ─────────────────────────────────────────────────────── */
function Detail({ id, go }: { id: string; go: (id: string | null) => void }) {
  const q = useRpc<{ memory: Mem; links: Linked[] } | null>("memory.get", { id });
  const m = q.data?.memory;
  const pos = useRpc<Position | null>("trade.get", { id: m?.positionId ?? "" }, { enabled: !!m?.positionId });
  const [confirm, setConfirm] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const canDelete = useHas("memory.delete");

  if (q.error && !q.data) return <Empty title="Could not load" icon="warn">{q.error.message}</Empty>;
  if (q.data === null) return <Empty title="Memory not found" icon="memory">It may have been deleted. <span className="you" style={{ cursor: "pointer" }} onClick={() => go(null)}>Open the index</span>.</Empty>;
  if (!m) return <div className="empty"><span className="cap">Loading…</span></div>;

  const [r, g, b] = valRGB(m.valence);
  const del = async () => {
    setErr(null);
    try {
      await call("memory.delete", { id });
      const c = graph.get();
      if (c.nodes.delete(id)) graph.set({ ...c, links: c.links.filter((l) => l.a !== id && l.b !== id), ver: c.ver + 1 });
      go(null);
    } catch (e) { setErr(errMsg(e)); }
  };
  const links = q.data?.links ?? [];
  return (
    <div className="mem">
      <div className="mem-head" data-aether-target={"memory:" + m.id}>
        <span className="mem-cell" style={{ borderColor: `rgb(${r},${g},${b})`, background: `rgba(${r},${g},${b},0.22)` }} />
        <div className="grow" style={{ minWidth: 0 }}>
          <div className="row" style={{ gap: 6 }}>
            <span className="sx-gate signal">{m.kind.toUpperCase()}</span>
            {m.segments.map((s) => <span key={s} className="sx-gate">{s}</span>)}
            <span className="grow" />
            <span className="num dim" style={{ fontSize: 11 }}>{f.date(m.createdAt)} {f.clock(m.createdAt)}</span>
          </div>
          <div className="mem-title sel">{m.title}</div>
          <div className="mem-sum sel">{m.summary}</div>
        </div>
      </div>
      <div className="mem-body">
        <div className="mem-main scroll">
          <Markdown text={m.body || "_(empty record)_"} />
        </div>
        <div className="mem-side scroll">
          <div className="section">
            <Way>Record</Way>
            <div className="kv">
              <span className="k">PnL</span><span className={"v " + f.tone(m.pnlSol)}>{f.ssol(m.pnlSol, 4)} <span className="dim">{unitOf(m)}</span> · <span className={f.tone(m.pnlPct)}>{f.spct(m.pnlPct)}</span></span>
              <span className="k">Importance</span><span className="v"><Bar v={m.importance} /> {f.pct(m.importance * 100, 0)}</span>
              <span className="k">Valence</span><span className="v"><Valence v={m.valence} /> {m.valence >= 0 ? "+" : "−"}{Math.abs(m.valence).toFixed(2)}</span>
              <span className="k">Recalled</span><span className="v">{m.recalls}× {m.lastRecallAt ? <span className="dim">· {f.ago(m.lastRecallAt)} ago</span> : null}</span>
              {m.symbol ? <><span className="k">Token</span><span className="v" data-aether-target={m.mint ? "token:" + m.mint : undefined}>${m.symbol}</span></> : null}
              {m.mint ? <><span className="k">Mint</span><span className="v"><Copy text={m.mint}>{f.short(m.mint, 6)}</Copy></span></> : null}
              {m.wallet ? <><span className="k">Wallet</span><span className="v" data-aether-target={"wallet:" + m.wallet}><Copy text={m.wallet}>{f.short(m.wallet, 6)}</Copy></span></> : null}
            </div>
            {m.tags.length ? <div className="row" style={{ gap: 4, marginTop: 8, flexWrap: "wrap" }}>{m.tags.map((t) => <span key={t} className="chip">#{t}</span>)}</div> : null}
            {m.file ? <div className="mem-file mono" title={m.file}><Copy text={m.file}>{m.file}</Copy></div> : null}
          </div>
          {m.positionId ? <Trade pos={pos.data} loading={pos.loading} offline={pos.offline} id={m.positionId} /> : null}
          <div className="section">
            <Way count={links.length}>Links</Way>
            {links.length ? links.map((l, i) => {
              const [lr, lg, lb] = valRGB(l.other.valence);
              return (
                <div key={i} className="mem-link" onClick={() => go(l.other.id)} data-aether-target={"memory:" + l.other.id} title={`${l.rel} · weight ${l.weight}`}>
                  <span className="mem-rel">{l.rel}</span>
                  <span style={{ background: `rgb(${lr},${lg},${lb})`, width: 7, height: 7, borderRadius: "50%", flex: "none" }} />
                  <span className="grow ellipsis">{l.other.title}</span>
                  <span className="cap sm mute">{l.other.kind}</span>
                </div>
              );
            }) : <div className="dim" style={{ fontSize: 12 }}>No links yet.</div>}
          </div>
          <div className="section row" style={{ gap: 6, borderBottom: 0 }}>
            <button className="sx-fac" onClick={() => open("brain")}><Icon name="brain" size={12} />Show in Brain<Arrow size={12} /></button>
            <span className="grow" />
            {canDelete ? (confirm ? (
              <>
                <span className="mem-ask">Delete for good?</span>
                <button className="sx-stop sm" onClick={del}>Delete</button>
                <button className="sx-fac sm" onClick={() => setConfirm(false)}>Keep</button>
              </>
            ) : <button className="btn ghost" onClick={() => setConfirm(true)} title="Delete this memory"><Icon name="trash" size={12} /></button>) : null}
          </div>
          {err ? <div className="neg" style={{ padding: "0 10px 10px", fontSize: 11.5 }}>{err}</div> : null}
        </div>
      </div>
    </div>
  );
}

function Bar({ v }: { v: number }) {
  return <span className="mem-bar"><i style={{ width: Math.max(0, Math.min(1, v)) * 100 + "%" }} /></span>;
}
function Valence({ v }: { v: number }) {
  const x = Math.max(-1, Math.min(1, v));
  return (
    <span className="mem-bar val">
      <i className={x >= 0 ? "pos" : "neg"} style={{ left: x >= 0 ? "50%" : 50 + x * 50 + "%", width: Math.abs(x) * 50 + "%" }} />
      <b />
    </span>
  );
}

function Trade({ pos, loading, offline, id }: { pos?: Position | null; loading: boolean; offline: boolean; id: string }) {
  if (offline) return <div className="section"><Way>Trade</Way><div className="dim" style={{ fontSize: 12 }}>Trade module offline: position <span className="mono">{f.short(id, 5)}</span> cannot be loaded.</div></div>;
  if (!pos) return <div className="section"><Way>Trade</Way><div className="dim" style={{ fontSize: 12 }}>{loading ? "Loading…" : <>Position <span className="mono">{f.short(id, 5)}</span> is no longer on record.</>}</div></div>;
  const hold = (pos.closedAt ?? Date.now()) - pos.openedAt;
  return (
    <div className="section" data-aether-target={"position:" + pos.id}>
      <div className="row" style={{ marginBottom: 6, gap: 6 }}>
        <Way>Trade</Way>
        <span className="grow" />
        <span className="chip" data-aether-target={"token:" + pos.mint}>${pos.symbol}</span>
        <span className="chip">{pos.lane}</span>
        <span className={"chip " + (pos.status === "open" ? "you" : "solid")}>{pos.status === "open" ? pos.state : pos.exitReason ?? "closed"}</span>
        <button className="btn sm" onClick={() => open("positions", { id: pos.id })} title="Open in Positions">Open</button>
      </div>
      <div className="kv">
        <span className="k">Size</span><span className="v">{f.sol(pos.sizeSol, 4)} {unitOf(pos)} <span className="dim">· {pos.mode}</span></span>
        <span className="k">Result</span><span className={"v " + f.tone(pos.pnlSol)}>{f.ssol(pos.pnlSol, 4)} · {f.spct(pos.pnlPct)} <span className="dim">peak {f.spct(pos.peakPct)}</span></span>
        <span className="k">Entry</span><span className="v">{f.price(pos.avgEntry)} <span className="dim">score {pos.entryScore}</span></span>
        <span className="k">Held</span><span className="v">{f.age(hold / 1000)} <span className="dim">{f.hhmm(pos.openedAt)} → {pos.closedAt ? f.hhmm(pos.closedAt) : "now"}</span></span>
      </div>
      <div className="mem-fills">
        <div className="thead" style={{ padding: "0 4px" }}>
          <div style={{ width: 56 }}>Time</div><div style={{ width: 30 }}>Side</div><div className="right" style={{ flex: 1 }}>{unitOf(pos)}</div><div className="right" style={{ width: 44 }}>Slip</div><div style={{ width: 62, paddingLeft: 8 }}>Why</div>
        </div>
        {pos.fills.map((fl) => (
          <div key={fl.id} className="trow" style={{ height: 22, padding: "0 4px" }} title={`fee ${fl.feeSol} ${unitOf(pos)} · price ${f.price(fl.priceSol)} · ${f.int(fl.tokens)} tokens · latency ${fl.latencyMs} ms${fl.sig ? " · " + fl.sig : ""}`}>
            <div className="num dim" style={{ width: 56, fontSize: 10.5 }}>{f.clock(fl.at)}</div>
            <div style={{ width: 30 }} className={fl.side === "buy" ? "" : "dim"}>{fl.side}</div>
            <div className="right num" style={{ flex: 1 }}>{f.sol(fl.sol, 4)}</div>
            <div className="right num dim" style={{ width: 44 }}>{f.pct(fl.slipPct, 1)}</div>
            <div style={{ width: 62, paddingLeft: 8 }} className="cap sm">{fl.reason}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

/* ── the index ──────────────────────────────────────────────────────── */
function Index({ go }: { go: (id: string | null) => void }) {
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<MemoryKind | "all">("all");
  const [dq, setDq] = useState("");
  const t = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => { if (t.current) clearTimeout(t.current); t.current = setTimeout(() => setDq(q.trim()), 220); }, [q]);
  const st = useRpc<{ byKind: Record<string, number> }>("memory.stats", {});
  const res = useRpc<Mem[]>("memory.search", { q: dq || undefined, kind: kind === "all" ? undefined : kind, limit: 300 }, { refreshMs: 15_000 });
  const byKind = st.data?.byKind;
  const items = res.data ?? [];
  const counts = useMemo(() => (byKind ? Object.fromEntries(KINDS.map((k) => [k, byKind[k] ?? 0])) : undefined), [byKind]);
  return (
    <div className="mem">
      <div className="bar">
        <Icon name="search" size={13} className="mute" />
        <input className="input grow" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search titles, summaries and records" spellCheck={false} />
        <span className="num dim" style={{ fontSize: 11 }}>{res.data ? `${items.length}${items.length >= 300 ? "+" : ""}` : ""}</span>
      </div>
      <div className="bar sub" style={{ overflowX: "auto" }}>
        <Seg value={kind} options={["all", ...KINDS]} onChange={setKind} counts={counts as Partial<Record<MemoryKind | "all", number>> | undefined} />
      </div>
      <div className="thead" style={{ gap: 8 }}>
        <div style={{ width: 82 }}>Filed</div><div style={{ width: 54 }}>Kind</div><div style={{ flex: 1 }}>Title</div><div className="right" style={{ width: 62 }}>PnL</div><div className="right" style={{ width: 34 }}>Rcl</div>
      </div>
      {res.error && !res.data ? <Empty title="Search failed" icon="warn">{res.error.message}</Empty> : !items.length ? (
        res.loading && !res.data ? <div className="empty"><span className="cap">Searching…</span></div> : <Empty title={dq || kind !== "all" ? "No matches" : "No memories yet"} icon="memory">{dq ? `Nothing matches “${dq}”.` : "Aether files a memory for every closed trade, lesson and note."}</Empty>
      ) : (
        <VList items={items} rowH={26} render={(m) => {
          const [r, gg, b] = valRGB(m.valence);
          return (
            <div key={m.id} className="trow click" style={{ gap: 8 }} onClick={() => go(m.id)} data-aether-target={"memory:" + m.id} title={m.summary}>
              <div className="num dim" style={{ width: 82, fontSize: 10.5 }}>{f.date(m.createdAt)} {f.hhmm(m.createdAt)}</div>
              <div style={{ width: 54 }} className="cap sm">{m.kind}</div>
              <div style={{ flex: 1 }} className="row"><span style={{ width: 7, height: 7, borderRadius: "50%", background: `rgb(${r},${gg},${b})`, flex: "none" }} /><span className="ellipsis">{m.title}</span></div>
              <div className={"right num " + f.tone(m.pnlPct)} style={{ width: 62 }}>{f.spct(m.pnlPct)}</div>
              <div className="right num dim" style={{ width: 34 }}>{m.recalls || ""}</div>
            </div>
          );
        }} />
      )}
    </div>
  );
}
