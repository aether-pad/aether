/**
 * Kolscan.tsx — the KOLscan leaderboard (scraped by the intel module): rank,
 * profit, wins and losses by timeframe; one click tracks a wallet.
 */
import { useEffect, useMemo, useState } from "react";
import type { KolRow, TrackedWallet } from "../../../../shared/contract.ts";
import { call, on, errMsg } from "../lib/bridge.ts";
import { useRpc, useHas } from "../lib/query.ts";
import * as f from "../lib/fmt.ts";
import { Gate, Empty, Seg, Copy, VList, useNow } from "../ui/kit.tsx";
import { Icon } from "../ui/icons.tsx";
import { TitleSlot } from "../os/Window.tsx";
import { open } from "../os/wm.ts";
import { ChainBadge } from "../ui/ChainTag.tsx";
import { Flap } from "./board.tsx";
import "./kolscan.css";

type TF = KolRow["timeframe"];

export default function Kolscan() {
  const ok = useHas("kol.leaderboard");
  return (
    <Gate ok={ok} module="KOLscan" methods={["kol.leaderboard", "kol.refresh"]}>
      <Board />
    </Gate>
  );
}

function Board() {
  const [tf, setTf] = useState<TF>("daily");
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<"rank" | "wr" | "trades">("rank");
  const lb = useRpc<KolRow[]>("kol.leaderboard", { timeframe: tf, limit: 200 });
  const wl = useRpc<TrackedWallet[]>("wallets.list", { status: "all" }, { enabled: useHas("wallets.list") === true });
  const [refreshing, setRefreshing] = useState(false);
  const [lastAt, setLastAt] = useState<number | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [tracking, setTracking] = useState<Set<string>>(new Set());
  const canTrack = useHas("wallets.track");
  const canRefresh = useHas("kol.refresh") === true;
  const now = useNow(10_000);

  useEffect(() => on("kol.update", (u: { rows: number; at: number }) => { setLastAt(u.at); lb.reload(); }), [lb.reload]); // eslint-disable-line
  useEffect(() => on("wallet.tracked", () => wl.reload()), [wl.reload]); // eslint-disable-line

  const tracked = useMemo(() => new Set((wl.data ?? []).map((w) => w.address)), [wl.data]);
  const rows = useMemo(() => {
    const ql = q.trim().toLowerCase();
    let xs = (lb.data ?? []).filter((r) => !ql || r.name.toLowerCase().includes(ql) || r.address.toLowerCase().includes(ql) || (r.twitter ?? "").toLowerCase().includes(ql));
    const wr = (r: KolRow) => (r.wins + r.losses ? r.wins / (r.wins + r.losses) : 0);
    if (sort === "wr") xs = xs.slice().sort((a, b) => wr(b) - wr(a));
    else if (sort === "trades") xs = xs.slice().sort((a, b) => b.wins + b.losses - (a.wins + a.losses));
    return xs;
  }, [lb.data, q, sort]);

  const all = lb.data ?? [];
  const total = all.reduce((s, r) => s + r.profitSol, 0);
  const top = all[0];
  const avgWr = all.length ? all.reduce((s, r) => s + (r.wins + r.losses ? r.wins / (r.wins + r.losses) : 0), 0) / all.length : undefined;
  const nTracked = all.filter((r) => r.tracked || tracked.has(r.address)).length;

  const refresh = async () => {
    setRefreshing(true); setErr(null);
    try { const r = (await call("kol.refresh", {})) as { rows: number; at: number }; setLastAt(r.at); lb.reload(); } catch (e) { setErr(errMsg(e)); } finally { setRefreshing(false); }
  };
  const track = async (r: KolRow) => {
    setTracking((s) => new Set(s).add(r.address)); setErr(null);
    try { await call("wallets.track", { address: r.address, label: r.name, source: "kolscan" }); wl.reload(); } catch (e) { setErr(errMsg(e)); }
    finally { setTracking((s) => { const n = new Set(s); n.delete(r.address); return n; }); }
  };

  return (
    <div className="ks col ab-app" style={{ flex: 1 }}>
      <TitleSlot>
        <span className="row" style={{ gap: 5 }} title="KOLscan ranks Solana wallets only; this board does not change with the trading chain"><ChainBadge chain="sol" /><span className="cap sm">Solana KOLs</span></span>
        <span className="grow" />
        <Seg value={tf} options={["daily", "weekly", "monthly"]} onChange={setTf} />
        <button className="btn sm" onClick={refresh} disabled={refreshing || !canRefresh} title="Scrape KOLscan again"><Icon name="refresh" size={11} />{refreshing ? "…" : "Refresh"}</button>
      </TitleSlot>
      <div className="tiles" style={{ gridTemplateColumns: "repeat(4, 1fr)" }}>
        <div className="tile"><span className="cap sm">Leader · {tf}</span><div className="v ellipsis" style={{ fontSize: 13.5 }}>{top ? top.name : f.DASH}</div><div className="s"><span className={f.tone(top?.profitSol)}>{f.ssol(top?.profitSol, 1)}</span> SOL</div></div>
        <div className="tile"><span className="cap sm">Board profit</span><div className="v">{all.length ? f.compact(total, 1) : f.DASH}<small>SOL</small></div><div className="s">{all.length} wallets</div></div>
        <div className="tile"><span className="cap sm">Avg win rate</span><div className="v">{avgWr === undefined ? f.DASH : f.pct(avgWr * 100, 0)}</div><div className="s">wins ÷ trades</div></div>
        <div className="tile"><span className="cap sm">Tracked here</span><div className="v">{all.length ? nTracked : f.DASH}</div><div className="s">{lastAt ? "scraped " + f.ago(lastAt, now) + " ago" : "on this board"}</div></div>
      </div>
      <div className="bar sub">
        <input className="input" style={{ width: 200 }} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter name, @x, address" spellCheck={false} />
        <span className="cap sm" style={{ marginLeft: 6 }}>Sort</span>
        <Seg value={sort} options={[["rank", "profit"], ["wr", "win rate"], ["trades", "trades"]]} onChange={setSort} />
        <span className="grow" />
        {err ? <span className="neg ellipsis" style={{ fontSize: 11.5 }}>{err}</span> : null}
      </div>
      <div className="thead">
        <div style={{ width: 34 }}>#</div>
        <div className="grow">Wallet</div>
        <div style={{ width: 92 }} className="right">Profit SOL</div>
        <div style={{ width: 74 }} className="right">W / L</div>
        <div style={{ width: 96, paddingLeft: 10 }}>Win rate</div>
        <div style={{ width: 78 }} className="right">Track</div>
      </div>
      {rows.length ? (
        <VList items={rows} rowH={34} render={(r) => {
          const n = r.wins + r.losses;
          const wr = n ? r.wins / n : undefined;
          const isT = r.tracked || tracked.has(r.address);
          return (
            <div key={r.address} className="trow ks-row" style={{ height: 34 }} data-aether-target={"wallet:" + r.address}>
              <div style={{ width: 34 }} className={"ks-rank" + (r.rank <= 3 ? " top" : "")}><Flap text={String(r.rank).padStart(2, "0")} size="sm" tone={r.rank <= 3 ? "signal" : undefined} /></div>
              <div className="grow ks-who">
                <div className="row" style={{ gap: 6 }}>
                  <span className="ks-name ellipsis">{r.name}</span>
                  {r.twitter ? <span className="dim ellipsis" style={{ fontSize: 11 }}>@{r.twitter.replace(/^@/, "")}</span> : null}
                </div>
                <div className="mono mute" style={{ fontSize: 10.5 }}><Copy text={r.address}>{f.short(r.address, 5)}</Copy></div>
              </div>
              <div style={{ width: 92 }} className={"right num " + f.tone(r.profitSol)}>{f.ssol(r.profitSol, 1)}</div>
              <div style={{ width: 74 }} className="right num"><span className="pos">{f.int(r.wins)}</span><span className="mute"> / </span><span className="neg">{f.int(r.losses)}</span></div>
              <div style={{ width: 96, paddingLeft: 10 }}>
                <div className="row" style={{ gap: 5 }}>
                  <div className="ks-wr"><i style={{ width: (wr ?? 0) * 100 + "%" }} className={wr !== undefined && wr >= 0.5 ? "pos" : ""} /></div>
                  <span className="num" style={{ fontSize: 10.5, width: 30 }}>{wr === undefined ? f.DASH : f.pct(wr * 100, 0)}</span>
                </div>
              </div>
              <div style={{ width: 78 }} className="right">
                {isT ? (
                  <button className="chip you" style={{ cursor: "pointer" }} onClick={() => open("wallets", { address: r.address })} title="Open in Wallets">tracked</button>
                ) : (
                  <button className="btn sm" disabled={!canTrack || tracking.has(r.address)} onClick={() => track(r)}>{tracking.has(r.address) ? "…" : "Track"}</button>
                )}
              </div>
            </div>
          );
        }} />
      ) : (
        <Empty title={lb.loading ? "Loading" : lb.error ? "Leaderboard unavailable" : "No rows"} icon="kolscan">
          {lb.error ? lb.error.message : q ? "Nothing matches the filter." : "The intel module has not scraped KOLscan for this timeframe yet. Refresh to try now."}
        </Empty>
      )}
    </div>
  );
}
