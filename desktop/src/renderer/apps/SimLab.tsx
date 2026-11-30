/**
 * SimLab.tsx — compare strategy variants on identical data. Pick strategies,
 * minutes, live or replay tape and starting balance (in the trading chain's coin); run; watch one equity curve
 * per variant grow; rank the results; open one run's breakdown. Tapes can be
 * recorded from the live feed for later replays.
 */
import { useChain } from "../lib/chain.ts";
import { useEffect, useMemo, useState } from "react";
import type { SimRun } from "../../../../shared/contract.ts";
import { call, on, errMsg } from "../lib/bridge.ts";
import { useRpc, useHas } from "../lib/query.ts";
import * as f from "../lib/fmt.ts";
import { Gate, Empty, Seg, useNow } from "../ui/kit.tsx";
import { Chart, type Series } from "../ui/Chart.tsx";
import { Icon } from "../ui/icons.tsx";
import { TitleSlot } from "../os/Window.tsx";
import "./board.css";
import "./simlab.css";

/** Series colours: neutral hues that avoid the meaning colours (green/red/yellow/cyan/orange). */
const PALETTE = ["#f4f1ea", "#9fb4ff", "#c79bff", "#7fd1c0", "#e6a3d8", "#a8c7ff", "#b8c4a0", "#8fa3b8"];
type Strategy = { id: string; name: string; description: string; params: Record<string, number | string | boolean> };
type Tape = { name: string; minutes: number; events: number; sizeMb: number; recordedAt: number };
type SortKey = "pnlPct" | "endSol" | "trades" | "winRate" | "avgWinPct" | "avgLossPct" | "maxDrawdownPct" | "feesSol" | "failedFills" | "skipped" | "startedAt";

const KEY_PARAMS = ["lanes", "minScore", "sizePct", "stopPct", "clipPct", "runnerMin"];

export default function SimLab() {
  const ok = useHas("sim.run", "sim.list");
  return (
    <Gate ok={ok} module="Sim" methods={["sim.run", "sim.list", "sim.tapes", "trench.strategies"]}>
      <Lab />
    </Gate>
  );
}

/** Runs started together (one sim.run call) share a start within a few seconds. */
function batchOf(runs: SimRun[], anchor: SimRun | undefined) {
  if (!anchor) return [];
  return runs.filter((r) => Math.abs(r.startedAt - anchor.startedAt) < 4000 && r.source === anchor.source && r.tape === anchor.tape);
}

function Lab() {
  const strategies = useRpc<Strategy[]>("trench.strategies");
  const tapes = useRpc<Tape[]>("sim.tapes", {}, { refreshMs: 30_000 });
  const list = useRpc<SimRun[]>("sim.list", { limit: 60 });
  const [runs, setRuns] = useState<Map<string, SimRun>>(new Map());
  const [picked, setPicked] = useState<string[]>([]);
  const [minutes, setMinutes] = useState(30);
  const [source, setSource] = useState<"replay" | "live">("replay");
  const [tape, setTape] = useState<string>("");
  const ch = useChain();
  const [startSol, setStartSol] = useState<string | null>(null);
  /** Start balance until one is typed: 1 SOL, or the BNB that carries the same meaning (bnbPerSol). */
  const defStart = ch.trade === "bsc" ? String(+(ch.state?.bnbPerSol ?? 0.2).toFixed(3)) : "1";
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [view, setView] = useState<"batch" | "all">("batch");
  const [sort, setSort] = useState<{ k: SortKey; d: 1 | -1 }>({ k: "pnlPct", d: -1 });
  const [recMin, setRecMin] = useState("30");
  const [recName, setRecName] = useState("");
  const [recMsg, setRecMsg] = useState<string | null>(null);
  useNow(1000);

  useEffect(() => { if (list.data) setRuns(new Map(list.data.map((r) => [r.id, r]))); }, [list.data]);
  useEffect(() => {
    const up = (r: SimRun) => setRuns((m) => new Map(m).set(r.id, r));
    const a = on("sim.progress", up), b = on("sim.done", up);
    return () => { a(); b(); };
  }, []);
  useEffect(() => { if (strategies.data && !picked.length) setPicked(strategies.data.slice(0, 3).map((s) => s.id)); }, [strategies.data]); // eslint-disable-line
  useEffect(() => { if (tapes.data?.length && !tape) setTape(tapes.data[0].name); }, [tapes.data, tape]);

  const all = useMemo(() => [...runs.values()].sort((a, b) => b.startedAt - a.startedAt), [runs]);
  const running = all.filter((r) => r.status === "running");
  const anchor = running[0] ?? all[0];
  const batch = useMemo(() => batchOf(all, anchor), [all, anchor]);
  const shown = view === "batch" ? batch : all;
  const ranked = useMemo(() => {
    const v = (r: SimRun) => (sort.k === "startedAt" ? r.startedAt : (r.result?.[sort.k as keyof NonNullable<SimRun["result"]>] as number | undefined) ?? -Infinity);
    return shown.slice().sort((a, b) => (v(a) - v(b)) * sort.d);
  }, [shown, sort]);
  const colorOf = useMemo(() => { const m = new Map<string, string>(); batch.forEach((r, i) => m.set(r.id, PALETTE[i % PALETTE.length])); return m; }, [batch]);
  const selRun = sel ? runs.get(sel) : undefined;
  const chartRuns = selRun && !batch.some((r) => r.id === selRun.id) ? [selRun] : batch;

  const series: Series[] = useMemo(() => chartRuns.map((r, i) => {
    const pts = r.result?.equity ?? [];
    const t0 = pts[0]?.at ?? r.startedAt;
    return {
      id: r.id, label: r.name.split(" · ")[0], color: colorOf.get(r.id) ?? PALETTE[i % PALETTE.length],
      width: sel === r.id ? 2.4 : sel ? 1 : 1.5,
      points: pts.map((p) => ({ at: (chartRuns[0]?.startedAt ?? r.startedAt) + (p.at - t0), v: p.equitySol })),
    };
  }), [chartRuns, colorOf, sel]);

  const run = async () => {
    setBusy(true); setErr(null);
    try {
      const sol = Number(startSol ?? defStart);
      const res = (await call("sim.run", { strategies: picked, minutes, source, ...(source === "replay" ? { tape } : {}), startSol: Number.isFinite(sol) && sol > 0 ? sol : Number(defStart) })) as SimRun[];
      setRuns((m) => { const n = new Map(m); for (const r of res) n.set(r.id, r); return n; });
      setSel(null); setView("batch");
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  const stop = async (id?: string) => { try { await call("sim.stop", id ? { id } : {}); } catch (e) { setErr(errMsg(e)); } };
  const record = async () => {
    setRecMsg(null);
    try {
      const r = (await call("sim.record", { minutes: Math.max(1, Number(recMin) || 30), ...(recName.trim() ? { name: recName.trim() } : {}) })) as { name: string };
      setRecMsg("recording " + r.name); setRecName(""); tapes.reload();
    } catch (e) { setRecMsg(errMsg(e)); }
  };
  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const head = (k: SortKey, label: string, w: number, cls: boolean | string = false) => (
    <div className={"sortable" + (sort.k === k ? " sorted" : "") + (cls === true ? " sim-lo" : cls ? " " + cls : "")} style={{ width: w, textAlign: "right", flex: "none" }}
      onClick={() => setSort((s) => (s.k === k ? { k, d: (s.d * -1) as 1 | -1 } : { k, d: -1 }))}>{label}{sort.k === k ? (sort.d < 0 ? " ↓" : " ↑") : ""}</div>
  );
  const canRun = picked.length > 0 && !busy && (source === "live" || !!tape);

  return (
    <div className="split sim ab-app">
      <TitleSlot>
        {running.length ? <span className="chip solid">{running.length} running</span> : null}
        {running.length ? <button className="btn sm danger" onClick={() => stop()}>Stop all</button> : null}
      </TitleSlot>

      {/* ── configure ── */}
      <aside className="pane sim-cfg">
        <div className="bar sub"><span className="cap">Strategies</span><span className="num mute">{picked.length}/{strategies.data?.length ?? 0}</span><span className="grow" />
          {strategies.data?.length ? <button className="btn sm ghost" onClick={() => setPicked(picked.length === strategies.data!.length ? [] : strategies.data!.map((s) => s.id))}>{picked.length === strategies.data.length ? "None" : "All"}</button> : null}
        </div>
        <div className="scroll sim-strats">
          {strategies.offline ? <Empty title="No strategies">The trading engine has not published its strategies.</Empty> : !strategies.data ? <div className="empty"><span className="cap">Loading…</span></div> : strategies.data.map((s) => {
            const on = picked.includes(s.id);
            return (
              <div key={s.id} className={"sim-strat" + (on ? " on" : "")} onClick={() => toggle(s.id)}>
                <div className="row" style={{ gap: 7 }}>
                  <span className={"sim-check" + (on ? " on" : "")}>{on ? "✓" : ""}</span>
                  <span className="sim-sname">{s.name}</span>
                  <span className="mono mute ellipsis" style={{ fontSize: 10, minWidth: 0 }}>{s.id}</span>
                </div>
                <div className="sim-sdesc">{s.description}</div>
                <div className="sim-params">
                  {Object.entries(s.params).filter(([k]) => KEY_PARAMS.includes(k)).map(([k, v]) => <span key={k} className="sim-p"><span>{k}</span>{String(v)}</span>)}
                </div>
              </div>
            );
          })}
        </div>
        <div className="sim-form">
          <div className="sim-fr"><span className="cap sm">Source</span><Seg value={source} options={[["replay", "Replay tape"], ["live", "Live tape"]]} onChange={setSource} /></div>
          {source === "replay" ? (
            <div className="sim-fr"><span className="cap sm">Tape</span>
              <select className="input mono grow" value={tape} onChange={(e) => setTape(e.target.value)}>
                {!tapes.data?.length ? <option value="">no tapes recorded</option> : tapes.data.map((t) => <option key={t.name} value={t.name}>{t.name}</option>)}
              </select>
            </div>
          ) : null}
          <div className="sim-fr"><span className="cap sm">Minutes</span><Seg value={String(minutes)} options={["15", "30", "60", "120"]} onChange={(v) => setMinutes(Number(v))} /></div>
          <div className="sim-fr"><span className="cap sm">Start {ch.unit}</span><input className="input mono" style={{ width: 70 }} value={startSol ?? defStart} onChange={(e) => setStartSol(e.target.value.replace(/[^0-9.]/g, ""))} /><span className="grow" />
            <button className="btn primary" disabled={!canRun} onClick={run}><Icon name="play" size={10} />Run {picked.length || ""}</button>
          </div>
          {err ? <div className="neg" style={{ fontSize: 11.5 }}>{err}</div> : null}
          <div className="sim-honest">Paper fills model latency, curve impact, fees, slippage and failures on the tape. Results are estimates for comparing variants, not expected returns.</div>
        </div>
        <div className="bar sub" style={{ borderTop: "1px solid var(--line)" }}><span className="cap">Tapes</span><span className="num mute">{tapes.data?.length ?? f.DASH}</span></div>
        <div className="sim-tapes">
          {tapes.data?.slice(0, 6).map((t) => (
            <div key={t.name} className={"sim-tape" + (t.name === tape ? " on" : "")} onClick={() => { setSource("replay"); setTape(t.name); }}>
              <span className="mono ellipsis grow">{t.name}</span>
              <span className="num mute">{t.minutes}m</span>
              <span className="num mute">{f.compact(t.events, 0)} ev</span>
              <span className="num mute">{t.sizeMb.toFixed(1)}MB</span>
            </div>
          ))}
          {tapes.data && !tapes.data.length ? <div className="dim" style={{ padding: "6px 10px", fontSize: 11.5 }}>No tapes yet. Record one from the live feed.</div> : null}
          <div className="sim-fr" style={{ padding: "6px 10px" }}>
            <input className="input mono" style={{ width: 44 }} value={recMin} onChange={(e) => setRecMin(e.target.value.replace(/\D/g, ""))} title="minutes" />
            <span className="cap sm">min</span>
            <input className="input mono grow" placeholder="tape name" value={recName} onChange={(e) => setRecName(e.target.value)} />
            <button className="btn sm" onClick={record} disabled={!recMin}>● Rec</button>
          </div>
          {recMsg ? <div className="dim mono" style={{ padding: "0 10px 6px", fontSize: 10.5 }}>{recMsg}</div> : null}
        </div>
      </aside>

      {/* ── results ── */}
      <section className="pane grow col">
        <div className="bar sub">
          <span className="cap">Equity</span>
          <span className="dim ellipsis" style={{ fontSize: 11.5 }}>{anchor ? `${anchor.source === "replay" ? "replay " + (anchor.tape ?? "") : "live tape"} · ${anchor.minutes} min · started ${f.hhmm(anchor.startedAt)} ${f.date(anchor.startedAt)}` : "no runs yet"}</span>
          <span className="grow" />
          {chartRuns.map((r) => (
            <span key={r.id} className={"sim-leg" + (sel === r.id ? " on" : "")} onClick={() => setSel(sel === r.id ? null : r.id)} title={r.name}>
              <i style={{ background: colorOf.get(r.id) ?? PALETTE[0] }} />{r.name.split(" · ")[0]}
              {r.status === "running" ? <span className="sim-prog"><b style={{ width: r.progress * 100 + "%" }} /></span> : null}
            </span>
          ))}
        </div>
        <div className="sim-chart">
          {series.some((s) => s.points.length > 1) ? <Chart series={series} baseline={chartRuns[0]?.result?.startSol} fmt={(v) => v.toFixed(3)} yLabel={ch.unit} /> : <Empty title="No curves yet">Pick strategies and run them on a tape. Each variant gets its own paper portfolio on identical data.</Empty>}
        </div>
        <div className="split sim-bottom">
          <div className="pane grow">
            <div className="bar sub">
              <span className="cap">Ranked</span>
              <Seg value={view} options={[["batch", "This batch"], ["all", "All runs"]]} onChange={setView} counts={{ batch: batch.length, all: all.length }} />
              <span className="grow" />
              <button className="btn sm ghost icon" title="Reload" onClick={() => list.reload()}><Icon name="refresh" size={11} /></button>
            </div>
            <div className="thead">
              <div style={{ width: 20, flex: "none" }}>#</div>
              <div style={{ flex: 1, minWidth: 90 }}>Strategy</div>
              {head("pnlPct", "PnL", 62)}
              {head("endSol", "End", 58)}
              {head("trades", "Trd", 34)}
              {head("winRate", "Win", 40, "sim-lo2")}
              {head("avgWinPct", "AvgW", 46, true)}
              {head("avgLossPct", "AvgL", 46, true)}
              {head("maxDrawdownPct", "MDD", 44, "sim-lo2")}
              {head("feesSol", "Fees", 50, true)}
              {head("failedFills", "Fail", 32, true)}
              {head("skipped", "Skip", 38, true)}
            </div>
            <div className="scroll">
              {!ranked.length ? <Empty title="No runs">Results land here as each variant finishes.</Empty> : ranked.map((r, i) => {
                const res = r.result;
                return (
                  <div key={r.id} className={"trow click" + (sel === r.id ? " sel" : "")} onClick={() => setSel(sel === r.id ? null : r.id)}>
                    <div style={{ width: 20, flex: "none" }} className="num mute">{i + 1}</div>
                    <div style={{ flex: 1, minWidth: 90 }} className="row">
                      {colorOf.get(r.id) ? <i className="sim-dot" style={{ background: colorOf.get(r.id) }} /> : <i className="sim-dot" />}
                      <span className="ellipsis">{r.name.split(" · ")[0]}</span>
                      {r.status === "running" ? <span className="chip solid">{Math.round(r.progress * 100)}%</span> : r.status !== "done" ? <span className={"chip " + (r.status === "failed" ? "neg" : "")}>{r.status}</span> : null}
                    </div>
                    <div style={{ width: 62, flex: "none" }} className={"num right " + f.tone(res?.pnlPct)}>{f.spct(res?.pnlPct)}</div>
                    <div style={{ width: 58, flex: "none" }} className="num right">{f.sol(res?.endSol, 3)}</div>
                    <div style={{ width: 34, flex: "none" }} className="num right">{f.int(res?.trades)}</div>
                    <div style={{ width: 40, flex: "none" }} className="num right sim-lo2">{res && res.trades ? f.pct(res.winRate * 100, 0) : f.DASH}</div>
                    <div style={{ width: 46, flex: "none" }} className="num right pos sim-lo">{res && res.wins ? f.spct(res.avgWinPct, 0) : f.DASH}</div>
                    <div style={{ width: 46, flex: "none" }} className="num right neg sim-lo">{res && res.losses ? f.spct(res.avgLossPct, 1) : f.DASH}</div>
                    <div style={{ width: 44, flex: "none" }} className="num right sim-lo2">{f.pct(res?.maxDrawdownPct, 1)}</div>
                    <div style={{ width: 50, flex: "none" }} className="num right dim sim-lo">{f.sol(res?.feesSol, 3)}</div>
                    <div style={{ width: 32, flex: "none" }} className="num right dim sim-lo">{f.int(res?.failedFills)}</div>
                    <div style={{ width: 38, flex: "none" }} className="num right dim sim-lo">{f.int(res?.skipped)}</div>
                  </div>
                );
              })}
            </div>
          </div>
          <Detail run={selRun ?? ranked[0]} color={colorOf.get((selRun ?? ranked[0])?.id ?? "")} onStop={stop} picked={!!selRun} />
        </div>
      </section>
    </div>
  );
}

function Detail({ run, color, onStop, picked }: { run?: SimRun; color?: string; onStop: (id: string) => void; picked: boolean }) {
  const unit = useChain().unit;
  if (!run) return <div className="pane sim-detail"><Empty title="No run selected" /></div>;
  const r = run.result;
  const dur = (run.endedAt ?? Date.now()) - run.startedAt;
  return (
    <div className="pane sim-detail">
      <div className="bar sub">
        <i className="sim-dot" style={{ background: color ?? "var(--line3)" }} />
        <span className="ellipsis" style={{ fontWeight: 600, fontSize: 12 }}>{run.name.split(" · ")[0]}</span>
        <span className="grow" />
        {!picked ? <span className="cap sm mute">top</span> : null}
        {run.status === "running" ? <button className="btn sm danger" onClick={() => onStop(run.id)}>Stop</button> : <span className={"chip " + (run.status === "done" ? "" : run.status === "failed" ? "neg" : "cau")}>{run.status}</span>}
      </div>
      <div className="scroll" style={{ padding: "8px 10px" }}>
        <div className="kv">
          <span className="k">PnL</span><span className={"v " + f.tone(r?.pnlPct)}>{f.spct(r?.pnlPct)}</span>
          <span className="k">PnL {unit}</span><span className={"v " + f.tone(r?.pnlSol)}>{f.ssol(r?.pnlSol, 4)}</span>
          <span className="k">Start → end</span><span className="v">{f.sol(r?.startSol, 3)} → {f.sol(r?.endSol, 3)}</span>
          <span className="k">W / L</span><span className="v">{f.int(r?.wins)} / {f.int(r?.losses)}</span>
          <span className="k">Best / worst</span><span className="v"><span className="pos">{f.spct(r?.bestPct, 0)}</span> / <span className="neg">{f.spct(r?.worstPct, 1)}</span></span>
          <span className="k">Avg hold</span><span className="v">{f.age(r?.avgHoldSec)}</span>
          <span className="k">Source</span><span className="v" title={run.tape}>{run.source === "replay" ? run.tape ?? "replay" : "live tape"}</span>
          <span className="k">Ran</span><span className="v">{f.age(dur / 1000)} {run.status === "running" ? `· ${Math.round(run.progress * 100)}%` : ""}</span>
        </div>
        {r && Object.keys(r.byLane).length ? (
          <>
            <div className="cap sm sim-h">By lane</div>
            {Object.entries(r.byLane).map(([k, v]) => (
              <div key={k} className="sim-brk"><span className="ellipsis">{k}</span><span className="num mute">{v.trades}</span><span className="num mute">{f.pct(v.winRate * 100, 0)}</span><span className={"num " + f.tone(v.pnlSol)}>{f.ssol(v.pnlSol, 3)}</span></div>
            ))}
          </>
        ) : null}
        {r && Object.keys(r.byExit).length ? (
          <>
            <div className="cap sm sim-h">By exit</div>
            {Object.entries(r.byExit).map(([k, v]) => (
              <div key={k} className="sim-brk"><span className="ellipsis mono" style={{ fontSize: 11 }}>{k}</span><span className="num mute">{v.trades}</span><span /><span className={"num " + f.tone(v.pnlSol)}>{f.ssol(v.pnlSol, 3)}</span></div>
            ))}
          </>
        ) : null}
        <div className="cap sm sim-h">Params</div>
        <div className="sim-params">{Object.entries(run.params).map(([k, v]) => <span key={k} className="sim-p"><span>{k}</span>{String(v)}</span>)}</div>
      </div>
    </div>
  );
}
