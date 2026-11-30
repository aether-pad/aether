/**
 * Wallets.tsx: wallets the agent tracks: confidence against the copy-buy
 * threshold, hits and misses, recent activity; one wallet's signals and the
 * memories about it; the live signal stream; track and untrack.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { Memory, TrackedWallet, WalletSignal } from "../../../../shared/contract.ts";
import { call, on, errMsg } from "../lib/bridge.ts";
import { useRpc, useHas } from "../lib/query.ts";
import { useCell } from "../lib/store.ts";
import { signals as signalCell, tokens } from "../lib/live.ts";
import { reveal } from "../lib/targets.ts";
import * as f from "../lib/fmt.ts";
import { Gate, Empty, Seg, Copy, VList, useNow } from "../ui/kit.tsx";
import { Icon } from "../ui/icons.tsx";
import { TitleSlot, useWin } from "../os/Window.tsx";
import { open } from "../os/wm.ts";
import { chainOf, unitOf } from "../lib/chain.ts";
import { ChainBadge, AddressLink } from "../ui/ChainTag.tsx";
import "./board.css";
import "./wallets.css";

type Status = TrackedWallet["status"] | "all";
const SRC: Record<TrackedWallet["source"], string> = { top_trader: "top trader", kolscan: "kolscan", smart_money: "smart", manual: "manual" };

export default function Wallets() {
  const ok = useHas("wallets.list");
  return (
    <Gate ok={ok} module="Wallet tracker" methods={["wallets.list", "wallets.get", "wallets.track"]}>
      <Body />
    </Gate>
  );
}

function Body() {
  const win = useWin();
  const [status, setStatus] = useState<Status>("all");
  const list = useRpc<TrackedWallet[]>("wallets.list", { status: "all" }, { refreshMs: 20_000 });
  const cfg = useRpc<Record<string, unknown>>("sys.config.get", { ns: "trench" });
  const strats = useRpc<{ id: string; params: Record<string, number | string | boolean> }[]>("trench.strategies", {}, { enabled: useHas("trench.strategies") === true });
  const [sel, setSel] = useState<string | null>((win.params.address as string) || null);
  const [adding, setAdding] = useState(false);
  const canTrack = useHas("wallets.track") === true;
  const now = useNow(5000);
  const root = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  const [tab, setTab] = useState<"wallets" | "signals">("wallets");
  useEffect(() => {
    const el = root.current!;
    const ro = new ResizeObserver(() => setNarrow(el.clientWidth < 740));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => { if (win.params.address) setSel(win.params.address as string); }, [win.params.address]);
  useEffect(() => reveal.subscribe(() => { const r = reveal.get(); if (r?.space && r.space !== win.space) return; if (r?.key.startsWith("wallet:")) setSel(r.key.slice(7)); }), [win.space]);
  useEffect(() => {
    const offs = [
      on("wallet.tracked", (w: TrackedWallet) => list.set([...(list.data ?? []).filter((x) => x.address !== w.address), w])),
      on("wallet.update", (w: TrackedWallet) => list.set((list.data ?? []).map((x) => (x.address === w.address ? w : x)))),
    ];
    return () => offs.forEach((o) => o());
  }, [list.data]); // eslint-disable-line

  // Copy-buy threshold: the running strategy's copyMinConfidence (real engine), else a flat copyConfidence key.
  const active = strats.data?.find((x) => x.id === cfg.data?.strategy);
  const fromStrat = active?.params.copyMinConfidence;
  const threshold = typeof fromStrat === "number" ? fromStrat : typeof cfg.data?.copyConfidence === "number" ? (cfg.data.copyConfidence as number) : undefined;
  const all = list.data ?? [];
  const counts = { all: all.length, trusted: all.filter((w) => w.status === "trusted").length, watching: all.filter((w) => w.status === "watching").length, muted: all.filter((w) => w.status === "muted").length };
  const rows = useMemo(() => all.filter((w) => status === "all" || w.status === status).sort((a, b) => b.confidence - a.confidence), [all, status]);
  const above = threshold !== undefined ? all.filter((w) => w.confidence >= threshold && w.status !== "muted").length : undefined;
  const selected = all.find((w) => w.address === sel);

  return (
    <div className="wl col ab-app" style={{ flex: 1 }} ref={root}>
      <TitleSlot>
        <span className="grow" />
        <button className={"btn sm" + (adding ? " on" : "")} onClick={() => setAdding((v) => !v)} disabled={!canTrack}><Icon name="plus" size={11} />Track</button>
      </TitleSlot>
      <div className="tiles" style={{ gridTemplateColumns: "repeat(4, 1fr)" }}>
        <div className="tile"><span className="cap sm">Tracked</span><div className="v">{list.data ? all.length : f.DASH}</div><div className="s">{counts.trusted} trusted · {counts.muted} muted</div></div>
        <div className="tile"><span className="cap sm">Copy threshold</span><div className="v">{threshold ?? f.DASH}</div><div className="s">{above === undefined ? "not configured" : `${above} at or above${active ? " · " + active.id : ""}`}</div></div>
        <div className="tile"><span className="cap sm">Hits / misses</span><div className="v"><span className="pos">{f.int(all.reduce((s, w) => s + w.hits, 0))}</span><span className="mute"> / </span><span className="neg">{f.int(all.reduce((s, w) => s + w.misses, 0))}</span></div><div className="s">early in coins that paid</div></div>
        <SignalTile now={now} />
      </div>
      {adding ? <AddForm onDone={() => { setAdding(false); list.reload(); }} /> : null}
      <div className="split">
        {!narrow || (tab === "wallets" && !selected) ? (
        <div className="pane" style={{ flex: "1 1 60%", minWidth: 0 }}>
          <div className="bar sub">
            <Seg value={status} options={["all", "trusted", "watching", "muted"]} onChange={setStatus} counts={counts} />
            {narrow ? <><span className="grow" /><button className="btn sm ghost" onClick={() => setTab("signals")}>Signals</button></> : null}
          </div>
          <div className="thead">
            <div className="grow">Wallet</div>
            <div style={{ width: 104 }}>Confidence</div>
            <div style={{ width: 52 }} className="right">H / M</div>
            <div style={{ width: 62 }} className="right">PnL 12h</div>
            <div style={{ width: 38 }} className="right">Win</div>
            <div style={{ width: 42 }} className="right">Seen</div>
          </div>
          {rows.length ? (
            <VList items={rows} rowH={32} render={(w) => (
              <div key={w.address} className={"trow click wl-row" + (w.address === sel ? " sel" : "")} style={{ height: 32 }} data-aether-target={"wallet:" + w.address} onClick={() => setSel(w.address)}>
                <div className="grow wl-who">
                  <div className="row" style={{ gap: 5 }}>
                    <span className="wl-name ellipsis">{w.label || f.short(w.address, 5)}</span>
                    {w.status !== "watching" ? <StatusChip s={w.status} /> : null}
                  </div>
                  <div className="row mute" style={{ gap: 5, fontSize: 10.5 }}><span className="mono">{f.short(w.address, 4)}</span><span className="cap sm nowrap">{SRC[w.source]}</span></div>
                </div>
                <div style={{ width: 104 }}><ConfBar v={w.confidence} t={threshold} /></div>
                <div style={{ width: 52 }} className="right num"><span className="pos">{w.hits}</span><span className="mute">/</span><span className="neg">{w.misses}</span></div>
                <div style={{ width: 62 }} className={"right num " + f.tone(w.pnl12hSol)}>{f.ssol(w.pnl12hSol, 2)}</div>
                <div style={{ width: 38 }} className="right num">{w.winRate === undefined ? f.DASH : f.pct(w.winRate * 100, 0)}</div>
                <div style={{ width: 42 }} className="right num dim">{f.ago(w.lastActiveAt, now)}</div>
              </div>
            )} />
          ) : (
            <Empty title={list.loading ? "Loading" : "No wallets"} icon="wallets">
              {status === "all" ? "The agent adds wallets from top traders of coins it bought, KOLscan leaders and smart money. Track one by address above." : `No ${status} wallets.`}
            </Empty>
          )}
        </div>
        ) : null}
        {!narrow || selected || tab === "signals" ? (
        <div className="pane" style={{ flex: "1 1 40%", minWidth: 0 }}>
          {selected ? <Detail w={selected} threshold={threshold} now={now} onGone={() => { setSel(null); list.reload(); }} close={() => setSel(null)} /> : <LiveSignals now={now} onBack={narrow ? () => setTab("wallets") : undefined} />}
        </div>
        ) : null}
      </div>
    </div>
  );
}

function SignalTile({ now }: { now: number }) {
  const sg = useCell(signalCell);
  const recent = sg.filter((s) => now - s.at < 3600_000);
  return <div className="tile"><span className="cap sm">Signals · 1h</span><div className="v">{f.int(recent.length)}</div><div className="s">{recent.filter((s) => s.side === "buy").length} buys · {recent.filter((s) => s.side === "sell").length} sells</div></div>;
}

function StatusChip({ s }: { s: TrackedWallet["status"] }) {
  return <span className={"chip" + (s === "trusted" ? " pos" : s === "muted" ? "" : " solid")} style={s === "muted" ? { opacity: 0.6 } : undefined}>{s}</span>;
}

function ConfBar({ v, t }: { v: number; t?: number }) {
  const over = t !== undefined && v >= t;
  return (
    <div className="row" style={{ gap: 6 }}>
      <div className="wl-conf" title={t !== undefined ? `copy-buys unlock at ${t}` : undefined}>
        <i className={over ? "pos" : ""} style={{ width: Math.max(0, Math.min(100, v)) + "%" }} />
        {t !== undefined ? <b style={{ left: t + "%" }} /> : null}
      </div>
      <span className={"num" + (over ? " pos" : "")} style={{ width: 22, fontSize: 11 }}>{Math.round(v)}</span>
    </div>
  );
}

function AddForm({ onDone }: { onDone: () => void }) {
  const [address, setAddress] = useState("");
  const [label, setLabel] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const valid = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address.trim());
  const go = async () => {
    setBusy(true); setErr(null);
    try { await call("wallets.track", { address: address.trim(), label: label.trim() || undefined, source: "manual" }); onDone(); } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  return (
    <form className="bar sub" onSubmit={(e) => { e.preventDefault(); if (valid) go(); }}>
      <span className="cap sm">Track</span>
      <input className="input mono grow" autoFocus value={address} onChange={(e) => setAddress(e.target.value)} placeholder="Solana address" spellCheck={false} />
      <input className="input" style={{ width: 140 }} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Label (optional)" />
      <button className="btn primary" disabled={!valid || busy}>Track</button>
      {err ? <span className="neg" style={{ fontSize: 11.5 }}>{err}</span> : null}
    </form>
  );
}

function Detail({ w, threshold, now, onGone, close }: { w: TrackedWallet; threshold?: number; now: number; onGone: () => void; close: () => void }) {
  const d = useRpc<{ wallet: TrackedWallet; signals: WalletSignal[]; memories: Memory[] } | null>("wallets.get", { address: w.address }, { refreshMs: 15_000 });
  const tk = useCell(tokens);
  const [confirm, setConfirm] = useState(false);
  const canUntrack = useHas("wallets.untrack") === true;
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { setConfirm(false); setErr(null); }, [w.address]);
  const untrack = async () => {
    try { await call("wallets.untrack", { address: w.address }); onGone(); } catch (e) { setErr(errMsg(e)); }
  };
  const sigs = d.data?.signals ?? [];
  const mems = d.data?.memories ?? [];
  return (
    <div className="col" style={{ flex: 1, minHeight: 0 }}>
      <div className="bar sub">
        <span className="wl-name ellipsis" style={{ fontSize: 13 }}>{w.label || "Wallet"}</span>
        <StatusChip s={w.status} />
        <span className="grow" />
        {confirm ? (
          <>
            <span className="cap sm neg">Untrack?</span>
            <button className="btn sm danger" onClick={untrack}>Yes</button>
            <button className="btn sm ghost" onClick={() => setConfirm(false)}>No</button>
          </>
        ) : <button className="btn sm ghost" onClick={() => setConfirm(true)} disabled={!canUntrack}>Untrack</button>}
        <button className="btn sm ghost icon" onClick={close} title="Back to live signals"><Icon name="close" size={11} /></button>
      </div>
      <div className="scroll">
        <div className="section">
          <div className="mono dim row" style={{ fontSize: 11, marginBottom: 8, wordBreak: "break-all", gap: 6, flexWrap: "wrap" }}><ChainBadge chain={chainOf(w.address)} /><Copy text={w.address}>{w.address}</Copy><AddressLink chain={chainOf(w.address)} address={w.address} /></div>
          <div style={{ marginBottom: 8 }}><ConfBar v={w.confidence} t={threshold} /></div>
          <div className="kv">
            <span className="k">Source</span><span className="v">{w.source.replace("_", " ")}</span>
            <span className="k">Tags</span><span className="v">{w.tags.length ? w.tags.join(", ") : f.DASH}</span>
            <span className="k">Hits / misses</span><span className="v"><span className="pos">{w.hits}</span> / <span className="neg">{w.misses}</span></span>
            <span className="k">PnL 12h</span><span className={"v " + f.tone(w.pnl12hSol)}>{f.ssol(w.pnl12hSol, 3)} {unitOf(w.address)}</span>
            <span className="k">Win rate</span><span className="v">{w.winRate === undefined ? f.DASH : f.pct(w.winRate * 100, 0)}</span>
            <span className="k">Trades 12h</span><span className="v">{f.int(w.trades12h)}</span>
            <span className="k">Last active</span><span className="v">{w.lastActiveAt ? f.ago(w.lastActiveAt, now) + " ago" : f.DASH}</span>
            <span className="k">Tracked since</span><span className="v">{f.date(w.addedAt)}</span>
          </div>
          {w.note ? <div className="dim" style={{ fontSize: 12, marginTop: 8 }}>{w.note}</div> : null}
          {err ? <div className="neg" style={{ fontSize: 11.5, marginTop: 6 }}>{err}</div> : null}
        </div>
        <div className="section" style={{ padding: 0 }}>
          <div className="cap" style={{ padding: "8px 10px 4px" }}>Signals <span className="num mute">{sigs.length}</span></div>
          {sigs.length ? sigs.slice(0, 40).map((s, i) => <SigRow key={s.at + ":" + i} s={s} now={now} known={tk.map.has(s.mint)} hideWho />) : <div className="dim" style={{ padding: "4px 10px 10px", fontSize: 12 }}>{d.loading ? "Loading…" : "No signals from this wallet yet."}</div>}
        </div>
        <div className="section">
          <span className="cap">Memories</span>
          {mems.length ? mems.map((m) => (
            <div key={m.id} className="wl-mem" data-aether-target={"memory:" + m.id} onClick={() => open("memory", { id: m.id })}>
              <span className="wl-dot" style={{ background: m.valence > 0.1 ? "var(--pos)" : m.valence < -0.1 ? "var(--neg)" : "var(--dim)" }} />
              <span className="grow ellipsis">{m.title}</span>
              <span className="num mute" style={{ fontSize: 10.5 }}>{f.date(m.createdAt)}</span>
            </div>
          )) : <div className="dim" style={{ fontSize: 12 }}>No memories about this wallet.</div>}
        </div>
      </div>
    </div>
  );
}

function SigRow({ s, now, known, hideWho }: { s: WalletSignal; now: number; known: boolean; hideWho?: boolean }) {
  return (
    <div className="trow wl-sig" style={{ height: 24 }}>
      <div style={{ width: 38 }} className="num mute">{f.ago(s.at, now)}</div>
      <div style={{ width: 34 }}><span className={"chip " + (s.side === "buy" ? "pos" : "neg")}>{s.side}</span></div>
      {!hideWho ? <div className="grow ellipsis" style={{ color: "var(--text2)" }} data-aether-target={"wallet:" + s.address}>{s.label || f.short(s.address, 4)}</div> : null}
      <div style={hideWho ? { flex: 1 } : { width: 84 }}>
        <button className={"chip" + (known ? " you" : " solid")} style={{ cursor: "pointer" }} data-aether-target={"token:" + s.mint} onClick={() => open("trenches", { mint: s.mint })}>${s.symbol}</button>
      </div>
      <div style={{ width: 58 }} className="right num" title={`${f.sol(s.sol, 3)} ${unitOf({ mint: s.mint })}`}>{f.sol(s.sol, 2)}<small className="mute"> {unitOf({ mint: s.mint })}</small></div>
      <div style={{ width: 30 }} className="right num mute">{Math.round(s.confidence)}</div>
    </div>
  );
}

function LiveSignals({ now, onBack }: { now: number; onBack?: () => void }) {
  const sg = useCell(signalCell);
  const tk = useCell(tokens);
  const rows = useMemo(() => sg.slice().reverse().slice(0, 200), [sg]);
  return (
    <div className="col" style={{ flex: 1, minHeight: 0 }}>
      <div className="bar sub">{onBack ? <button className="btn sm ghost icon" onClick={onBack} title="Back to wallets"><Icon name="back" size={11} /></button> : null}<span className="cap">Live signals</span><span className="grow" />{!onBack ? <span className="cap sm">select a wallet for detail</span> : null}</div>
      <div className="thead">
        <div style={{ width: 38 }}>Age</div><div style={{ width: 34 }}>Side</div><div className="grow">Wallet</div><div style={{ width: 84 }}>Token</div><div style={{ width: 58 }} className="right" title="In the coin's own chain: SOL on Solana, BNB on BNB Chain">Size</div><div style={{ width: 30 }} className="right">Conf</div>
      </div>
      {rows.length ? <VList items={rows} rowH={24} render={(s, i) => <SigRow key={s.at + ":" + i} s={s} now={now} known={tk.map.has(s.mint)} />} /> : <Empty title="No signals yet" icon="wallets">Buys and sells by tracked wallets stream here as the tape sees them.</Empty>}
    </div>
  );
}
