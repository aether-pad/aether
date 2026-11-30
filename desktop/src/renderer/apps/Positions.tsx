/**
 * Positions: what the agent holds. Open positions are dense rows with live PnL
 * in tabular figures (gilded when they change), their state as a stage word and
 * the runner countdown, fills and a quick sell (one click on paper, two when
 * live); closed trades are kept below; the account reads as a charter over the
 * equity curve and the ladder to the $100k goal.
 */
import "./positions.css";
import { Fragment, useEffect, useMemo, useState } from "react";
import type { EquityPoint, Portfolio } from "../../../../shared/contract.ts";
import type { CPosition } from "../../types/desktop.ts";
import { chainOf, unitOf, useChain } from "../lib/chain.ts";
import { TxLink } from "../ui/ChainTag.tsx";
import { useCell } from "../lib/store.ts";
import { openPos, closedPos, portfolio } from "../lib/live.ts";
import { useRpc, useHas } from "../lib/query.ts";
import { call, errMsg } from "../lib/bridge.ts";
import { reveal } from "../lib/targets.ts";
import * as f from "../lib/fmt.ts";
import { TitleSlot, useWin } from "../os/Window.tsx";
import { open } from "../os/wm.ts";
import { Gate, Seg, TokenGlyph, Empty, useNow } from "../ui/kit.tsx";
import { Chart } from "../ui/Chart.tsx";
import { Flap, Status, Pass, PassField, type Tone } from "./board.tsx";
import { Glass } from "../ui/ChainTag.tsx";

type Position = CPosition;

export default function Positions() {
  const ok = useHas("trade.positions", "portfolio.get");
  return <Gate ok={ok} module="Trading engine" methods={["trade.positions", "portfolio.get", "portfolio.equity"]}><Body /></Gate>;
}

function Body() {
  const win = useWin();
  const op = useCell(openPos);
  const closed = useCell(closedPos);
  const pf = useCell(portfolio);
  const ch = useChain();
  const U = ch.unit;
  const [tab, setTab] = useState<"open" | "closed">("open");
  const [exp, setExp] = useState<string | null>(win.params.id ?? null);
  useEffect(() => {
    if (!win.params.id) return;
    setExp(win.params.id);
    setTab(op.has(win.params.id) ? "open" : "closed");
  }, [win.params.id]); // eslint-disable-line
  useEffect(() => reveal.subscribe(() => { const r = reveal.get(); if (r?.space && r.space !== win.space) return; if (r?.key.startsWith("position:")) { const id = r.key.slice(9); if (op.has(id)) setTab("open"); } }), [op, win.space]);

  const eq = useRpc<EquityPoint[]>("portfolio.equity", { points: 500 }, { refreshMs: 20_000, deps: [ch.trade] });
  const series = useMemo(() => {
    const pts = (eq.data ?? []).map((p) => ({ at: p.at, v: p.equitySol }));
    if (pf && pts.length && pf.updatedAt > pts[pts.length - 1].at) pts.push({ at: pf.updatedAt, v: pf.equitySol });
    return [{ id: "eq", label: "Equity " + U, color: "#C9A227", points: pts, fill: true, width: 1.5 }];
  }, [eq.data, pf, U]);
  const opens = [...op.values()].sort((a, b) => b.openedAt - a.openedAt);
  const unreal = opens.reduce((s, p) => s + p.pnlSol, 0);
  const canPaper = useHas("portfolio.deposit") === true;
  const [paper, setPaper] = useState(win.params.paper === "1");

  return (
    <div className="ps-root">
      <TitleSlot>
        <Seg value={tab} options={[["open", "Open"], ["closed", "Closed"]]} counts={{ open: op.size, closed: closed.length }} onChange={setTab} />
        <span className="grow" />
        {pf?.mode === "paper" && canPaper ? <button className={"ab-fac sm" + (paper ? " on" : "")} onClick={() => setPaper((v) => !v)}>Paper money</button> : null}
        <Glass chain={ch.trade} title={`Positions and paper balance on ${ch.info.name}; each chain keeps its own`} />
        {pf ? <span className={"chip " + (pf.mode === "live" ? "neg" : "")}>{pf.mode === "live" ? "real money" : "paper"}</span> : null}
      </TitleSlot>
      {paper && pf?.mode === "paper" && canPaper ? <PaperBar pf={pf} unit={U} onDone={() => eq.reload()} onClose={() => setPaper(false)} /> : null}
      <div className="ps-acct">
        <Pass route={<>
          <div className="row" style={{ gap: 10, alignItems: "flex-end" }}>
            <div className="bp-f"><span className="bp-k">Equity {U}</span><Flap text={pf ? pf.equitySol.toFixed(3) : "-.---"} size="xl" /></div>
            <div className="bp-f"><span className="bp-k">Since start</span><span className={"ps-big " + f.tone(pf ? pf.equitySol - pf.startSol : undefined)}>{pf ? f.spct(((pf.equitySol - pf.startSol) / pf.startSol) * 100, 1) : f.DASH}</span></div>
          </div>
          <div className="bp-row">
            <PassField k="In dollars">{pf ? f.usd(pf.equityUsd) : f.DASH}</PassField>
            <PassField k={"Open PnL " + U} tone={f.tone(unreal)}>{f.ssol(unreal, 3)}</PassField>
            <PassField k={"Realised " + U} tone={f.tone(pf?.realizedSol)}>{f.ssol(pf?.realizedSol, 3)}</PassField>
            <PassField k={"Fees " + U}>{pf ? f.sol(pf.feesSol, 3) : f.DASH}</PassField>
            <PassField k="Best / worst"><span className="pos">{f.spct(pf?.bestPct, 0)}</span> <span className="neg">{f.spct(pf?.worstPct, 0)}</span></PassField>
          </div>
        </>} stub={<>
          <PassField k="Win rate">{pf ? f.pct(pf.winRate * 100, 0) : f.DASH}</PassField>
          <PassField k="Record">{pf ? `${pf.wins}W ${pf.losses}L of ${pf.trades}` : f.DASH}</PassField>
          <PassField k="Started at">{pf ? f.sol(pf.startSol, 2) + " " + U : f.DASH}</PassField>
        </>} />
      </div>
      <div className="ps-top" style={{ height: 150 }}>
        <div className="ps-chart">
          <Chart series={series} baseline={pf?.startSol} fmt={(v) => v.toFixed(2)} yLabel={"EQUITY " + U} />
        </div>
        <GoalLadder unit={U} />
      </div>
      {tab === "open" ? <OpenTable rows={opens} exp={exp} setExp={setExp} unit={U} /> : <ClosedTable rows={closed} exp={exp} setExp={setExp} unit={U} />}
    </div>
  );
}

/** Paper money: top up the running paper account, or start it again. Live mode never shows this. */
function PaperBar({ pf, unit: U, onDone, onClose }: { pf: Portfolio; unit: string; onDone: () => void; onClose: () => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [sure, setSure] = useState(false);
  const [msg, setMsg] = useState<{ bad: boolean; text: string } | null>(null);
  const n = Number(text);
  const valid = text.trim() !== "" && Number.isFinite(n) && n > 0;
  const go = async (what: "add" | "reset") => {
    setBusy(true); setMsg(null);
    try {
      if (what === "add") { await call("portfolio.deposit", { sol: n }); setMsg({ bad: false, text: `${n} ${U} added. The trade history is kept.` }); }
      else { const r = (await call("portfolio.reset", valid ? { startSol: n } : {})) as Portfolio; setMsg({ bad: false, text: `Paper account started again from ${f.sol(r.startSol, 2)} ${U}.` }); }
      setText(""); setSure(false); onDone();
    } catch (e) { setMsg({ bad: true, text: errMsg(e) }); } finally { setBusy(false); }
  };
  return (
    <div className="ps-paper">
      <form className="row" style={{ gap: 8 }} onSubmit={(e) => { e.preventDefault(); if (valid && !busy) void go("add"); }}>
        <span className="ps-k">Paper money</span>
        <input className="input mono ps-paper-in" autoFocus value={text} onChange={(e) => { setText(e.target.value); setSure(false); }} placeholder="amount" inputMode="decimal" spellCheck={false} />
        <span className="cap">{U}</span>
        <button type="submit" className="ab-sign sm" disabled={!valid || busy}>Add to balance</button>
        {sure
          ? <button type="button" className="btn danger" disabled={busy} onClick={() => void go("reset")}>Yes, wipe and start from {valid ? n : "the strategy's start"} {U}</button>
          : <button type="button" className="ab-fac sm" disabled={busy} onClick={() => setSure(true)}>Reset account…</button>}
        <span className="grow" />
        <span className="mute mono" style={{ fontSize: 11 }}>cash {f.sol(pf.cashSol, 3)} {U}</span>
        <button type="button" className="btn ghost sm" onClick={onClose}>Close</button>
      </form>
      <div className={"ps-paper-n" + (msg?.bad ? " neg" : msg ? " pos" : "")}>
        {msg ? msg.text : sure
          ? "Reset closes the paper positions and clears the paper stats and equity curve. Memories stay."
          : "Add keeps the history and raises the start line by the same amount, so a top-up never counts as profit. Reset starts again from the amount typed, or from the strategy's Start equity when the box is empty."}
      </div>
    </div>
  );
}

/** Goal ladder: rungs at $100 → $1k → $10k → $100k, each filled by progress inside it. */
function GoalLadder({ unit: U }: { unit: string }) {
  const pf = useCell(portfolio);
  const usd = pf?.equityUsd ?? 0;
  const goal = pf?.goalUsd ?? 100_000;
  const rungs = [goal / 1000, goal / 100, goal / 10, goal];
  return (
    <div className="ps-goal">
      <div className="row"><span className="ps-k">Goal</span><span className="num" style={{ fontSize: 13 }}>{f.usd(goal)}</span><span className="grow" /><span className="cap sm">cycle <span className="num" style={{ color: "var(--text)" }}>{pf?.cycle ?? f.DASH}</span></span></div>
      <div className="ps-rungs">
        {rungs.map((r, i) => {
          const lo = i ? rungs[i - 1] : 0;
          const p = Math.max(0, Math.min(1, (usd - lo) / (r - lo)));
          return (
            <div key={r} className={"ps-rung" + (usd >= r ? " done" : p > 0 ? " cur" : "")}>
              <span>{f.kusd(r)}</span>
              <div className="bar3"><i style={{ width: p * 100 + "%" }} /></div>
              <span className="r">{usd >= r ? "done" : p > 0 ? f.pct(p * 100, 0) : ""}</span>
            </div>
          );
        })}
      </div>
      <div className="row" style={{ gap: 6 }}>
        <span className="cap sm">Progress</span><span className="num pos" style={{ fontSize: 12 }}>{f.pct(pf?.goalPct, 2)}</span>
        <span className="grow" />
        {pf && pf.solUsd ? <span className="cap sm" title={`${U} still needed at the current ${U} price`}>need <span className="num" style={{ color: "var(--text2)" }}>{f.compact((goal - usd) / pf.solUsd, 0)}</span> {U}</span> : null}
      </div>
    </div>
  );
}

function PnlBar({ p }: { p: Position }) {
  // −20% … +60% scale with the −10% stop and +10% floor marked
  const lo = -20, hi = 60, X = (v: number) => ((Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo)) * 100;
  const z = X(0), v = X(p.pnlPct);
  return (
    <div className="ps-pnlbar" title={`pnl ${f.spct(p.pnlPct)} · peak ${f.spct(p.peakPct)} · stop −10% · runner floor +10%`}>
      <div className="axis" />
      <div className={"fill " + (p.pnlPct >= 0 ? "pos" : "neg")} style={{ left: Math.min(z, v) + "%", width: Math.abs(v - z) + "%" }} />
      <div className="z" style={{ left: z + "%" }} />
      <div className="stop" style={{ left: X(-10) + "%" }} />
      {p.state === "runner" ? <div className="floor" style={{ left: X(10) + "%" }} /> : null}
      <div className="peak" style={{ left: X(p.peakPct) + "%" }} />
    </div>
  );
}

function CloseButtons({ p }: { p: Position }) {
  const pf = useCell(portfolio);
  const live = pf?.mode === "live";
  const [armed, setArmed] = useState<number | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { if (armed === null) return; const t = setTimeout(() => setArmed(null), 3000); return () => clearTimeout(t); }, [armed]);
  const go = async (pct: number) => {
    if (live && armed !== pct) { setArmed(pct); setErr(null); return; }
    setArmed(null);
    try { await call("trade.close", { id: p.id, pct: pct / 100 }); } catch (e) { setErr(errMsg(e)); setTimeout(() => setErr(null), 4000); }
  };
  return (
    <div className="ps-close" onClick={(e) => e.stopPropagation()} title={err ?? (live ? "Real money: click twice to sell" : "Paper: one click sells")}>
      {err ? <span className="neg" style={{ fontSize: 10.5 }}>failed</span> : null}
      <button className={"ab-fac sm" + (armed === 25 ? " neg" : "")} onClick={() => go(25)} data-aether-target={"btn:clip:" + p.id}>{armed === 25 ? "Sure?" : "25%"}</button>
      <button className={"ab-fac sm" + (armed === 100 ? " neg" : "")} onClick={() => go(100)} data-aether-target={"btn:close:" + p.id}>{armed === 100 ? "Sure?" : "Sell"}</button>
    </div>
  );
}

const STATE_WORD: Record<Position["state"], [string, Tone]> = { probing: ["Probing", "late"], running: ["Holding", "board"], runner: ["Runner", "final"], exiting: ["Exiting", "gone"] };

const C = { sym: 200, state: 110, size: 62, value: 66, pnl: 72, pct: 78, bar: 150, age: 50, score: 38, fills: 34, act: 104 };

/** Which optional columns fit: the PnL bar goes first, then value, then held time. */
function useFit(el: HTMLDivElement | null) {
  const [w, setW] = useState(800);
  useEffect(() => {
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    setW(el.clientWidth);
    return () => ro.disconnect();
  }, [el]);
  return { bar: w > 916, value: w > 766, age: w > 700 };
}

function OpenTable({ rows, exp, setExp, unit: U }: { rows: Position[]; exp: string | null; setExp: (id: string | null) => void; unit: string }) {
  const now = useNow(1000);
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const fit = useFit(el);
  if (!rows.length) return <Empty title="Nothing held" icon="positions">The agent opens positions here when a coin passes the entry rules, and your own buys from the Feed show here too. Paper until you arm live.</Empty>;
  return (
    <div className="col ps-board" style={{ flex: 1 }} ref={setEl}>
      <div className="ps-head">
        <div style={{ width: C.sym, flex: "1 0 auto" }}>Position</div>
        <div style={{ width: C.state }}>State</div>
        <div style={{ width: C.size }} className="right">In {U}</div>
        {fit.value ? <div style={{ width: C.value }} className="right">Value {U}</div> : null}
        <div style={{ width: C.pnl }} className="right">PnL {U}</div>
        <div style={{ width: C.pct }} className="right">PnL</div>
        {fit.bar ? <div style={{ width: C.bar, paddingLeft: 10 }}>Range −20 to +60</div> : null}
        {fit.age ? <div style={{ width: C.age }} className="right">Held</div> : null}
        <div style={{ width: C.act }} className="right">Sell</div>
      </div>
      <div className="scroll">
        {rows.map((p) => (
          <Fragment key={p.id}>
            <div className={"ps-row" + (exp === p.id ? " sel" : "")} data-aether-target={"position:" + p.id} onClick={() => setExp(exp === p.id ? null : p.id)}>
              <div style={{ width: C.sym, minWidth: C.sym, flex: "1 0 auto", gap: 6, overflow: "hidden" }} className="row">
                <Glass chain={chainOf(p)} size="sm" />
                <TokenGlyph mint={p.mint} symbol={p.symbol} size={20} />
                <Flap text={(p.symbol || "?").slice(0, 10).toUpperCase()} tone="sym" />
                <span className="ps-lane">{p.lane}</span>
              </div>
              <div style={{ width: C.state }}>
                <Status word={STATE_WORD[p.state]?.[0] ?? p.state} tone={STATE_WORD[p.state]?.[1]} title={p.state} />
                {p.state === "runner" && p.runnerUntil ? <span className="num ps-timer" title="runner timer">{f.countdown(p.runnerUntil - now)}</span> : null}
              </div>
              <div style={{ width: C.size }} className="right num">{f.sol(p.sizeSol, 3)}</div>
              {fit.value ? <div style={{ width: C.value }} className="right num">{f.sol(p.valueSol, 3)}</div> : null}
              <div style={{ width: C.pnl }} className={"right num " + f.tone(p.pnlSol)}>{f.ssol(p.pnlSol, 4)}</div>
              <div style={{ width: C.pct }} className="right"><Flap text={f.spct(p.pnlPct)} size="sm" tone={p.pnlPct >= 0 ? "pos" : "neg"} /></div>
              {fit.bar ? <div style={{ width: C.bar, paddingLeft: 10 }}><PnlBar p={p} /></div> : null}
              {fit.age ? <div style={{ width: C.age }} className="right num dim">{f.ago(p.openedAt, now)}</div> : null}
              <div style={{ width: C.act }}><CloseButtons p={p} /></div>
            </div>
            {exp === p.id ? <FillsBlock p={p} /> : null}
          </Fragment>
        ))}
      </div>
    </div>
  );
}

function FillsBlock({ p }: { p: Position }) {
  const c = chainOf(p), U = unitOf(p);
  return (
    <div className="ps-fills">
      <div className="row ps-fill-h">
        <PassField k="Entry score">{p.entryScore}</PassField>
        <PassField k={"Avg entry " + U}>{f.price(p.avgEntry)}</PassField>
        <PassField k={"Mark " + U}>{f.price(p.priceSol)}</PassField>
        <PassField k="Peak" tone="pos">{f.spct(p.peakPct)}</PassField>
        <PassField k="Segments">{p.segments.join(", ") || f.DASH}</PassField>
        <span className="grow" />
        <button className="ab-fac sm" data-aether-target={"token:" + p.mint} onClick={() => open("trenches", { mint: p.mint })}>On the Feed</button>
        {p.memoryId ? <button className="ab-fac sm" data-aether-target={"memory:" + p.memoryId} onClick={() => open("memory", { id: p.memoryId })}>Memory</button> : null}
      </div>
      <table>
        <thead><tr><th>Time</th><th>Side</th><th>{U}</th><th>Tokens</th><th>Price {U}</th><th>Fee {U}</th><th>Slip</th><th>Latency</th><th>Reason</th></tr></thead>
        <tbody>
          {p.fills.map((x) => (
            <tr key={x.id}>
              <td>{f.clock(x.at)}</td>
              <td className={"ps-side " + x.side}>{x.side === "buy" ? "Buy" : "Sell"}</td>
              <td>{f.sol(x.sol, 4)}</td>
              <td>{f.compact(x.tokens, 2)}</td>
              <td>{f.price(x.priceSol)}</td>
              <td>{f.sol(x.feeSol, 5)}</td>
              <td className={x.slipPct > 5 ? "cau" : ""}>{f.pct(x.slipPct, 1)}</td>
              <td>{f.int(x.latencyMs)} ms</td>
              <td>{x.reason}{x.sig ? <span className="mute"> · {f.short(x.sig, 4)} <TxLink chain={c} sig={x.sig} /></span> : null}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ClosedTable({ rows, exp, setExp, unit: U }: { rows: Position[]; exp: string | null; setExp: (id: string | null) => void; unit: string }) {
  if (!rows.length) return <Empty title="No closed trades yet" icon="positions">Closed trades and their memories collect here.</Empty>;
  return (
    <div className="col ps-board" style={{ flex: 1 }}>
      <div className="ps-head">
        <div style={{ width: 70 }}>Closed</div>
        <div style={{ width: 120, flex: "1 0 auto" }}>Trade</div>
        <div style={{ width: 70 }}>Lane</div>
        <div style={{ width: 58 }} className="right">In {U}</div>
        <div style={{ width: 70 }} className="right">PnL {U}</div>
        <div style={{ width: 60 }} className="right">PnL</div>
        <div style={{ width: 54 }} className="right">Peak</div>
        <div style={{ width: 54 }} className="right">Held</div>
        <div style={{ width: 84, paddingLeft: 10 }}>Exit</div>
        <div style={{ width: 60 }} className="right">Memory</div>
      </div>
      <div className="scroll">
        {rows.map((p) => (
          <Fragment key={p.id}>
            <div className={"ps-row" + (exp === p.id ? " sel" : "")} data-aether-target={"position:" + p.id} onClick={() => setExp(exp === p.id ? null : p.id)}>
              <div style={{ width: 70 }} className="num dim">{f.clock(p.closedAt)}</div>
              <div style={{ width: 120, flex: "1 0 auto" }} className="row"><Glass chain={chainOf(p)} size="sm" /><TokenGlyph mint={p.mint} symbol={p.symbol} size={18} /><span className="ps-sym">${p.symbol}</span></div>
              <div style={{ width: 70 }} className="ps-lane">{p.lane}</div>
              <div style={{ width: 58 }} className="right num">{f.sol(p.sizeSol, 3)}</div>
              <div style={{ width: 70 }} className={"right num " + f.tone(p.pnlSol)}>{f.ssol(p.pnlSol, 4)}</div>
              <div style={{ width: 60, fontWeight: 700 }} className={"right num " + f.tone(p.pnlPct)}>{f.spct(p.pnlPct)}</div>
              <div style={{ width: 54 }} className="right num dim">{f.spct(p.peakPct, 0)}</div>
              <div style={{ width: 54 }} className="right num dim">{p.closedAt ? f.age((p.closedAt - p.openedAt) / 1000) : f.DASH}</div>
              <div style={{ width: 84, paddingLeft: 10 }}><span className="ps-reason">{p.exitReason ?? f.DASH}</span></div>
              <div style={{ width: 60 }} className="right">{p.memoryId ? <button className="ab-fac sm" data-aether-target={"memory:" + p.memoryId} onClick={(e) => { e.stopPropagation(); open("memory", { id: p.memoryId }); }}>Open</button> : <span className="mute">{f.DASH}</span>}</div>
            </div>
            {exp === p.id ? <FillsBlock p={p} /> : null}
          </Fragment>
        ))}
      </div>
    </div>
  );
}
