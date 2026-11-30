/**
 * Strip.tsx — the readings across the top: the mark and name, the chain picker (all 15,
 * Elysium first), the auto trader's chain, mode, link, tape, lock, the trader's equity,
 * goal, open positions, notices that light only for real conditions, master switches and a
 * guarded close-all. Quiet when all is well; colour only where something needs you.
 */
import { useEffect, useRef, useState } from "react";
import { useCell, useSel } from "../lib/store.ts";
import { link, sys, keys, security, portfolio, trench, openPos, tokens, approvals, voiceState, has, methods, evRate, applyChain } from "../lib/live.ts";
import { call, errMsg, errCode } from "../lib/bridge.ts";
import { useChain, CHAIN_INFO } from "../lib/chain.ts";
import type { ChainId, ChainState, ChainSetParams } from "../../types/desktop.ts";
import * as f from "../lib/fmt.ts";
import { Icon } from "../ui/icons.tsx";
import { Switch, useNow, Tally, Mark } from "../ui/kit.tsx";
import { Glass, ChainPicker } from "../ui/ChainTag.tsx";
import { useMarketView } from "../lib/market.ts";
import { ApprovalCard } from "../ui/Approval.tsx";
import { open as openApp } from "./wm.ts";

function ModeSwitch() {
  const pf = useCell(portfolio);
  const s = useCell(sys);
  const mode = pf?.mode ?? s?.mode ?? "paper";
  const [guard, setGuard] = useState(false);
  const [phrase, setPhrase] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const canArm = has("trade.arm");
  const ch = useChain();
  const arm = async (m: "paper" | "live") => {
    setBusy(true); setErr(null);
    try {
      await call("trade.arm", m === "live" ? { mode: "live", confirm: phrase } : { mode: "paper" });
      if (s) sys.set({ ...s, mode: m });
      setGuard(false); setPhrase("");
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  if (mode === "live") {
    return (
      <div className="grp">
        <div className="ann neg" title="Live trading is armed: real orders">Live<small>armed</small></div>
        <button className="btn" onClick={() => arm("paper")} disabled={busy} title="Disarm: back to paper">Disarm</button>
      </div>
    );
  }
  if (!ch.liveAllowed) {
    return (
      <div className="grp" title={`Paper only on ${ch.info.short} for now: live trading works on Solana only. Switch the chain to Solana to arm live.`}>
        <div className="gs"><span className="cap">Mode</span><span className="mode-word">Paper</span></div>
        <div className="ann info">Paper only<small>on {ch.info.short} for now</small></div>
      </div>
    );
  }
  return (
    <div className="grp" style={{ position: "relative" }}>
      <div className="gs"><span className="cap">Mode</span><span className="mode-word">Paper</span></div>
      <div className={"guard mode" + (guard ? " open" : "")} title="Arm live trading (guarded)">
        <div className="lbl" style={{ color: "var(--mute)" }}>Live<small>guarded</small></div>
        <button className="cover" aria-label="Lift guard to arm live" onClick={() => { setGuard(true); setErr(null); }} disabled={!canArm} />
      </div>
      {guard ? (
        <div className="pop" style={{ top: 40, left: 0, width: 300 }} onKeyDown={(e) => e.key === "Escape" && setGuard(false)}>
          <span className="cap neg">Arm live trading</span>
          <div style={{ fontSize: 12, color: "var(--text2)", lineHeight: 1.45, marginBottom: 8 }}>Real orders, real {ch.unit} on {ch.info.name}. Needs a Solana trading key. Type <b className="mono">ARM LIVE</b> to confirm.</div>
          <form className="row" onSubmit={(e) => { e.preventDefault(); arm("live"); }}>
            <input className="input mono grow" autoFocus value={phrase} onChange={(e) => setPhrase(e.target.value)} placeholder="ARM LIVE" spellCheck={false} />
            <button className="btn danger" disabled={busy || phrase !== "ARM LIVE"}>Arm</button>
            <button type="button" className="btn ghost" onClick={() => setGuard(false)}>Cancel</button>
          </form>
          {err ? <div className="neg" style={{ marginTop: 6, fontSize: 11.5 }}>{err}</div> : null}
        </div>
      ) : null}
    </div>
  );
}

/** The chain on screen: one dropdown with all 15, Elysium first. It sets what the Feed, the lanes, the coin pages and the Launch app show. */
function ChainView() {
  const mv = useMarketView();
  const ms = useCell(methods);
  if (!ms?.has("market.view.get")) return null;
  return (
    <div className="grp" data-aether-target="btn:chain">
      <div className="gs">
        <span className="cap">Chain</span>
        <ChainPicker value={mv.view} onChange={(c) => void mv.set(c)} size="sm" note={(c) => (c.direct ? { text: "direct feed" } : c.rank ? null : { text: "coin pages" })} />
      </div>
    </div>
  );
}

/**
 * The auto trader's chain. The rule-based trader reads a chain directly, and today that is
 * BNB Chain or Solana. Elysium is listed first and marked as coming online: its trader starts
 * when the Aether contracts are deployed there (until then Elysium trades on paper from the Feed).
 */
function TraderChain() {
  const ch = useChain();
  const ms = useCell(methods);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<{ busy: boolean; text: string } | null>(null);
  const can = !!ms?.has("chain.set");
  useEffect(() => { setErr(null); }, [ch.trade]);
  if (!ms?.has("chain.get")) return null;
  const set = async (p: ChainSetParams) => {
    setBusy(true); setErr(null);
    try { applyChain((await call("chain.set", p as Record<string, unknown>)) as ChainState); if (p.trade) setOpen(false); }
    catch (e) { setErr({ busy: errCode(e) === "E_BUSY", text: errMsg(e) }); }
    finally { setBusy(false); }
  };
  const other: ChainId = ch.trade === "bsc" ? "sol" : "bsc";
  const opts: [ChainId, string][] = [["bsc", "Four.meme and Flap launches · paper only"], ["sol", "pump.fun launches · paper, live once armed"]];
  return (
    <div className="grp w-sm" style={{ position: "relative" }} data-aether-target="btn:trader-chain">
      <button className="gs trader-sw" onClick={() => { setOpen((v) => !v); setErr(null); }} title={`The auto trader works on ${ch.info.name} (${ch.unit}). Click to change.`}>
        <span className="cap">Auto trader</span>
        <span className="v row" style={{ gap: 4 }}><Glass chain={ch.trade} />{ch.watchOther ? <Glass chain={other} size="sm" title={`Also watching ${CHAIN_INFO[other].name}`} /> : null}</span>
      </button>
      {open ? (
        <div className="pop" style={{ top: 46, left: 0, width: 320 }} onKeyDown={(e) => e.key === "Escape" && setOpen(false)}>
          <span className="cap">The auto trader works on</span>
          <div className="col" style={{ gap: 4 }}>
            <button className="chain-opt" disabled title="The Elysium trader starts once the Aether contracts are deployed there">
              <Glass chain="elysium" size="lg" />
              <span className="grow">Elysium<small>Coming online. Until then, trade Elysium coins on paper from the Feed.</small></span>
              <span className="chip cau">soon</span>
            </button>
            {opts.map(([id, sub]) => (
              <button key={id} className={"chain-opt" + (ch.trade === id ? " on" : "")} disabled={busy || !can || ch.trade === id} onClick={() => void set({ trade: id })}>
                <Glass chain={id} size="lg" />
                <span className="grow">{CHAIN_INFO[id].name}<small>{sub}</small></span>
                {ch.trade === id ? <span className="chip pos">now</span> : null}
              </button>
            ))}
          </div>
          <div className="row" style={{ gap: 8, marginTop: 10 }}>
            <Switch on={ch.watchOther} disabled={busy || !can} onChange={(v) => void set({ watchOther: v })} title="Watch only: the trader enters coins on its own chain" />
            <span style={{ fontSize: 12, color: "var(--text2)" }}>Also show {CHAIN_INFO[other].name} launches</span>
          </div>
          <div style={{ fontSize: 11, color: "var(--dim)", lineHeight: 1.45, marginTop: 8 }}>Each chain keeps its own paper balance, so {CHAIN_INFO.bsc.native} and {CHAIN_INFO.sol.native} never mix. Switching needs no open positions and live trading disarmed.</div>
          {err ? <div className={err.busy ? "cau" : "neg"} style={{ marginTop: 6, fontSize: 11.5, lineHeight: 1.4 }}>{err.text}</div> : null}
        </div>
      ) : null}
    </div>
  );
}

function CloseAll() {
  const open = useCell(openPos);
  const [armed, setArmed] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const t = useRef<ReturnType<typeof setTimeout> | null>(null);
  const n = open.size;
  const lift = () => { setArmed(true); setMsg(null); if (t.current) clearTimeout(t.current); t.current = setTimeout(() => setArmed(false), 4000); };
  const fire = async () => {
    setArmed(false);
    const ids = [...open.keys()];
    const res = await Promise.allSettled(ids.map((id) => call("trade.close", { id })));
    const bad = res.filter((r) => r.status === "rejected").length;
    setMsg(bad ? `${bad} of ${ids.length} failed` : `closed ${ids.length}`);
    setTimeout(() => setMsg(null), 4000);
  };
  return (
    <div className="grp">
      <div className={"guard" + (armed ? " open" : "")} title={n ? `Close all ${n} open positions (guarded)` : "Nothing open"}>
        {armed ? <button className="act neg" onClick={fire}>Close {n}</button> : <div className="lbl" style={{ color: n ? "var(--text2)" : "var(--mute)" }}>Close all<small>{msg ?? (n ? `${n} open` : "none open")}</small></div>}
        {!armed ? <button className="cover" onClick={lift} disabled={!n || !has("trade.close")} aria-label="Lift guard: close all" /> : null}
      </div>
    </div>
  );
}

function Cautions() {
  const k = useCell(keys);
  const tr = useCell(trench);
  const sec = useCell(security);
  const ap = useCell(approvals);
  const ms = useCell(methods);
  const stalled = useSel(openPos, (m) => [...m.values()].filter((p) => {
    const t = tokens.get().map.get(p.mint);
    return t && (t.flags.includes("FEES_STALL") || t.fees.growth < 0.7);
  }).map((p) => "$" + p.symbol).join(" "));
  const [showAp, setShowAp] = useState(false);
  const trenchOn = !!ms?.has("trench.status");
  const lag = tr?.lagMs ?? 0;
  const rpcBad = trenchOn && tr && (tr.running && (lag > 1500 || !tr.sources.rpc));
  const high = ap.some((a) => a.risk === "high");
  useEffect(() => { if (!ap.length) setShowAp(false); }, [ap.length]);
  return (
    <div className="grp" style={{ position: "relative" }}>
      <div className="cautions">
        <div className={"ann" + (stalled ? " cau" : "")} title={stalled ? "Fees stalling on held: " + stalled : "Fees growing on every held coin"}>Fee stall</div>
        <div className={"ann" + (rpcBad ? (lag > 4000 ? " neg" : " cau") : "")} title={trenchOn ? `Tape lag ${lag} ms` : "Engine module offline"}>RPC lag</div>
        <div className={"ann" + (k.gmgn === false ? " cau" : "")} title={k.gmgn ? "Solana data key present" : "No Solana data key: market data enrichment and live Solana swaps unavailable"}>Data key</div>
        <div className={"ann" + (k.x_bearer === false ? " cau" : "")} title={k.x_bearer ? "X key present" : "No X bearer: X tracker idle"}>X key</div>
        <div className={"ann click" + (ap.length ? (high ? " neg blink" : " cau blink") : "")} title={ap.length ? "The agent is waiting for your approval" : "No approvals pending"} onClick={() => ap.length && setShowAp((v) => !v)}>Approve{ap.length ? ` ${ap.length}` : ""}</div>
        <div className={"ann click" + (sec && !sec.ok ? " neg" : "")} title={sec ? sec.checks.filter((c) => !c.ok).map((c) => c.label).join(", ") || "All security checks pass" : "Security not checked yet"} onClick={() => openApp("security")}>Sec fail</div>
      </div>
      {showAp && ap.length ? (
        <div className="pop" style={{ top: 44, right: 0, width: 420, display: "flex", flexDirection: "column", gap: 8 }}>
          {ap.map((a) => <ApprovalCard key={a.id} a={a} />)}
        </div>
      ) : null}
    </div>
  );
}

function Masters() {
  const tr = useCell(trench);
  const vs = useCell(voiceState);
  const ms = useCell(methods);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const run = async (what: string, fn: () => Promise<unknown>) => {
    setBusy(what); setErr(null);
    try { await fn(); } catch (e) { setErr(errMsg(e)); setTimeout(() => setErr(null), 5000); } finally { setBusy(""); }
  };
  const tOn = !!tr?.running;
  const vOn = vs.state !== "off";
  return (
    <div className="grp" style={{ gap: 12, position: "relative" }}>
      <div className="col" style={{ gap: 4 }}>
        <span className="cap sm">Engine</span>
        <Switch on={tOn} disabled={!ms?.has("trench.start") || busy === "t"} title={ms?.has("trench.start") ? (tOn ? "Stop the engine" : "Start the engine") : "Engine module offline"}
          onChange={(v) => run("t", async () => trench.set(await call(v ? "trench.start" : "trench.stop", {}) as never))} />
      </div>
      <div className="col" style={{ gap: 4 }}>
        <span className="cap sm">Voice</span>
        <Switch on={vOn} disabled={!ms?.has("voice.start") || busy === "v"} title={ms?.has("voice.start") ? (vOn ? "Stop listening" : "Start listening") : "Voice module offline"}
          onChange={(v) => run("v", async () => { const r = (await call(v ? "voice.start" : "voice.stop", {})) as { state: "off" | "idle" | "listening" | "hearing" | "thinking" | "speaking" }; voiceState.set({ state: r.state, level: 0 }); })} />
      </div>
      {err ? <div className="pop" style={{ top: 44, left: 0, width: 260, fontSize: 12 }}><span className="neg">{err}</span></div> : null}
    </div>
  );
}

function Clock() {
  const now = useNow(1000);
  return <div className="gs" style={{ alignItems: "flex-end" }}><span className="cap">Local</span><span className="v">{f.clock(now)}</span></div>;
}

export function Strip() {
  const lk = useCell(link);
  const pf = useCell(portfolio);
  const tr = useCell(trench);
  const sec = useCell(security);
  const s = useCell(sys);
  const rate = useCell(evRate);
  const openCount = useSel(openPos, (m) => m.size);
  const openPnl = useSel(openPos, (m) => { let x = 0; for (const p of m.values()) x += p.pnlSol; return +x.toFixed(4); });
  const ms = useCell(methods);
  const unit = useChain().unit;
  const ports = sec?.ports.length ?? null;
  const goalPct = pf?.goalPct;
  const linkLamp = !lk.connected ? (lk.daemon === "down" ? "neg" : "cau blink") : "";

  return (
    <header className="strip">
      <div className="grp brand" title={"Aether" + (s?.version ? " " + s.version : "")}><Mark size={24} className="brand-mark" /><span className="brand-word">AETHER</span></div>
      <ChainView />
      <TraderChain />
      <ModeSwitch />
      <div className="grp">
        {lk.connected ? (
          <div className="gs" title={`Agent ${s?.version ?? ""} · pid ${s?.pid ?? "?"} · modules ${s?.modules.join(", ") ?? "?"}`}>
            <span className="cap">Link</span>
            <span className="v row" style={{ gap: 5, fontSize: 12.5 }}><span style={{ width: 7, height: 7, borderRadius: "50%", background: "var(--pos-fill)" }} />Live <small>{rate}/s</small></span>
          </div>
        ) : (
          <div className={"ann " + linkLamp} title={lk.note}>Link<small>{lk.daemon}</small></div>
        )}
        {lk.demo ? <div className="ann demo" title="Demo mode: everything on screen is scripted, nothing is real">Demo<small>scripted</small></div> : null}
      </div>
      <div className="grp" title={tr ? [`tape ${tr.sources.tape} · rpc ${tr.sources.rpc ? "up" : "down"} · pumpportal ${tr.sources.pumpportal ? "up" : "down"} · ${tr.tracked} tokens tracked`, tr.chains?.bsc ? `BSC ${tr.chains.bsc.on ? "on" : "off"}${tr.chains.bsc.source ? " · " + tr.chains.bsc.source : ""} · ${f.int(tr.chains.bsc.eventsPerSec)} ev/s · lag ${f.int(tr.chains.bsc.lagMs)} ms${tr.chains.bsc.lastBlock ? " · block " + tr.chains.bsc.lastBlock : ""}` : "", tr.chains?.sol ? `Solana ${tr.chains.sol.on ? "on" : "off"} · ${f.int(tr.chains.sol.eventsPerSec)} ev/s · lag ${f.int(tr.chains.sol.lagMs)} ms` : ""].filter(Boolean).join("\n") : "Engine module offline"}>
        <div className="gs">
          <span className="cap">Tape {tr ? tr.sources.tape : ""}</span>
          {tr ? <span className="v">{f.int(tr.eventsPerSec)}<small>ev/s</small> <span className={tr.lagMs > 1500 ? "cau" : ""}>{f.int(tr.lagMs)}</span><small>ms</small></span> : <span className="v mute">{ms && !ms.has("trench.status") ? "offline" : f.DASH}</span>}
        </div>
      </div>
      <div className="grp" title={sec ? sec.checks.map((c) => `${c.ok ? "✓" : "✗"} ${c.label}: ${c.detail ?? ""}`).join("\n") : "Not checked"} onClick={() => openApp("security")} style={{ cursor: "pointer" }}>
        {ports !== null && ports > 0 ? (
          <div className="ann neg">{ports} ports<small>open</small></div>
        ) : (
          <div className="gs">
            <span className="cap">Lock</span>
            <span className="v row" style={{ gap: 4 }}><Icon name="lock" size={12} className={sec?.ok ? "pos" : "mute"} /><span className={sec ? "pos" : "mute"}>{ports === null ? f.DASH : "0"}</span><small>ports</small></span>
          </div>
        )}
      </div>
      <div className="grp">
        <div className="gs">
          <span className="cap">Trader equity</span>
          <span className="v row" style={{ gap: 4 }}><Tally value={f.sol(pf?.equitySol, 3)} /><small>{unit}</small></span>
        </div>
        <div className="gs w-md">
          <span className="cap">USD</span>
          <span className="v" style={{ color: "var(--text2)" }}>{f.usd(pf?.equityUsd)}</span>
        </div>
      </div>
      <div className="grp" style={{ minWidth: 150 }} title={pf ? `Goal ${f.usd(pf.goalUsd)} · cycle ${pf.cycle} · ${f.pct(goalPct, 2)}` : ""}>
        <div className="gs grow" style={{ gap: 4 }}>
          <span className="cap row" style={{ gap: 6 }}>Goal {pf ? f.kusd(pf.goalUsd) : ""}<span className="grow" /><span className="num" style={{ letterSpacing: 0, color: "var(--text2)", fontSize: 10 }}>{f.pct(goalPct, 2)}</span></span>
          <GoalTicks pct={goalPct} />
          <span className="cap sm">Cycle <span className="num" style={{ color: "var(--text2)" }}>{pf?.cycle ?? f.DASH}</span></span>
        </div>
      </div>
      <div className="grp" onClick={() => openApp("positions")} style={{ cursor: "pointer" }}>
        <div className="gs">
          <span className="cap">Open</span>
          <span className="v">{ms?.has("trade.positions") ? openCount : f.DASH} <small className={f.tone(openPnl)} style={{ color: openCount ? undefined : "var(--mute)" }}>{openCount ? f.ssol(openPnl, 3) + " " + unit : ""}</small></span>
        </div>
      </div>
      <div className="grp flex" />
      <Cautions />
      <Masters />
      <CloseAll />
      <div className="grp w-lg"><Clock /></div>
    </header>
  );
}

/** Goal progress on a log ladder: $1k, $10k, $100k marks, so early progress is visible. */
function GoalTicks({ pct }: { pct?: number }) {
  const usd = pct === undefined ? 0 : (pct / 100) * 100_000;
  const pos = usd <= 100 ? 0 : Math.min(1, Math.log10(usd / 100) / 3);
  return (
    <div className="gauge" style={{ height: 6 }}>
      <i className="pos" style={{ width: pos * 100 + "%" }} />
      <b style={{ left: "33.3%" }} /><b style={{ left: "66.6%" }} />
    </div>
  );
}
