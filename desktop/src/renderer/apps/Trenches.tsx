/**
 * Feed: every coin the engine watches, one dense row each: the ticker and
 * price in tabular figures, a stage word for where it is on its curve (New,
 * Rising, Ascended), and the facts behind it
 * (age, market cap, volume, buys and sells, buyers, fees and fee growth,
 * holder risk, smart buys, hype, score, flags). A coin opens on the right with
 * one-click paper buys and every decision with its reasons; announcements of
 * the agent's decisions run along the bottom. The order holds while your
 * pointer is over the list so rows never jump under the cursor.
 */
import "./trenches.css";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Decision, Lane, Memory, Position } from "../../../../shared/contract.ts";
type TokenSnap = CTokenSnap;
import { useCell, useSel } from "../lib/store.ts";
import { tokens, decisions, openPos, trench, methods, portfolio } from "../lib/live.ts";
import { useRpc, useHas } from "../lib/query.ts";
import { call, errMsg } from "../lib/bridge.ts";
import { reveal } from "../lib/targets.ts";
import * as f from "../lib/fmt.ts";
import { TitleSlot, useWin } from "../os/Window.tsx";
import { open } from "../os/wm.ts";
import { Gate, Seg, TokenGlyph, VList, Empty, Copy, Gauge, useNow, Star, type VListApi } from "../ui/kit.tsx";
import { Icon } from "../ui/icons.tsx";
import { BuyBox } from "../ui/BuyBox.tsx";
import { TokenLinks } from "../ui/ChainTag.tsx";
import { chainOf, unitOf, venueLabel, solScale, useChain, CHAIN_INFO } from "../lib/chain.ts";
import type { CTokenSnap, MarketChainId } from "../../types/desktop.ts";
import { RelayBoard, RelayDetail, ChainPicker } from "./RelayBoard.tsx";
import { useMarketView, isDirect, marketInfo } from "../lib/market.ts";
import { Flap, Status, stageOf, STAGE_WORD, Pass, PassField, Arrow, type Tone } from "./board.tsx";
import { Glass } from "../ui/ChainTag.tsx";

type Sort = "score" | "age" | "vol" | "fees" | "mcap";
type View = "all" | "new" | "bonding" | "migrated" | "trending" | "held" | "relay";
const VIEWS: [View, string][] = [["all", "All"], ["new", "New"], ["bonding", "Rising"], ["migrated", "Ascended"], ["trending", "Trending"], ["held", "Held"]];
/** The Feed's views (by stage, like a launchpad's columns); the scorer's lane stays on each row. */
const inView = (v: View, t: TokenSnap, held: boolean) =>
  v === "relay" ? false : v === "all" ? true : v === "held" ? held : v === "trending" ? (t.trendRank ?? 0) > 0 : stageOf(t) === v;
const LANE_ABBR: Record<Lane, string> = { fresh: "FR", momentum: "MO", bonding: "BD", copy: "CP", watch: "WT" };
const FLAG: Record<string, [string, "cau" | "neg" | ""]> = {
  FEES_STALL: ["fee stall", "cau"], BUNDLE_HIGH: ["bundle", "cau"], DEV_SOLD: ["dev sold", "neg"], NO_SOCIALS: ["no socials", ""], PHISHING: ["phishing", "neg"], RUG_DEV: ["rug dev", "neg"],
};

interface Col { k: string; label: string; w: number; sort?: Sort; right?: boolean; drop: number }
// drop: the narrower the list, the more columns go (higher = dropped first)
const COLS: Col[] = [
  { k: "chain", label: "", w: 44, drop: 0 },
  { k: "sym", label: "Coin", w: 160, drop: 0 },
  { k: "price", label: "Price", w: 92, right: true, drop: 0 },
  { k: "status", label: "Status", w: 104, drop: 0 },
  { k: "age", label: "Age", w: 44, sort: "age", right: true, drop: 0 },
  { k: "mcap", label: "Mcap", w: 60, sort: "mcap", right: true, drop: 0 },
  { k: "vol", label: "Vol 5m", w: 54, sort: "vol", right: true, drop: 1 },
  { k: "bs", label: "Buys / sells", w: 70, right: true, drop: 4 },
  { k: "buyers", label: "Buyers", w: 48, right: true, drop: 5 },
  { k: "fees", label: "Fees", w: 62, sort: "fees", right: true, drop: 0 },
  { k: "growth", label: "Fee Δ", w: 50, right: true, drop: 2 },
  { k: "risk", label: "Holders", w: 126, drop: 3 },
  { k: "smart", label: "Smart", w: 48, right: true, drop: 3 },
  { k: "hype", label: "Hype", w: 52, drop: 4 },
  { k: "lane", label: "Lane", w: 36, drop: 5 },
  { k: "score", label: "Score", w: 50, sort: "score", right: true, drop: 0 },
  { k: "flags", label: "Flags", w: 132, drop: 2 },
];

function riskTone(v: number | undefined, cau: number, neg: number) { return v === undefined ? "" : v >= neg ? "neg" : v >= cau ? "cau" : ""; }

/** Price in 4 significant figures, short enough for a narrow column. */
function flapPrice(x?: number) {
  if (x === undefined || !Number.isFinite(x) || x <= 0) return "--";
  if (x >= 1) return x.toPrecision(4);
  const e = Math.floor(Math.log10(x));
  if (e >= -3) return x.toFixed(-e + 3);
  return (x / 10 ** e).toFixed(2) + "e" + e;
}

function statusOf(t: TokenSnap): [string, Tone] {
  if (t.flags.includes("RUG_DEV") || t.flags.includes("PHISHING")) return ["Flagged", "off"];
  const st = stageOf(t);
  if (st === "bonding") return ["Rising " + Math.min(99, Math.floor(t.bondingPct)) + "%", "final"];
  if (st === "new" && t.flags.includes("FEES_STALL")) return ["Fees stall", "late"];
  return STAGE_WORD[st];
}

function Cell({ k, t, held, minScore }: { k: string; t: TokenSnap; held?: Position; minScore: number }) {
  switch (k) {
    case "chain": return <Glass chain={chainOf(t)} size="sm" />;
    case "sym": return (
      <div className="tr-sym">
        <TokenGlyph mint={t.mint} symbol={t.symbol} image={t.image} size={20} />
        <Flap text={(t.symbol || "?").slice(0, 10).toUpperCase()} tone="sym" />
        <div className="stack">
          <span className="n">{t.name}</span>
          <span className="v">{venueLabel(t.pool) || t.pool}{held ? <span className="tr-held">held</span> : null}</span>
        </div>
      </div>
    );
    case "price": return <Flap text={flapPrice(t.priceSol)} size="sm" title={`${f.price(t.priceSol)} ${unitOf(t)} per coin`} />;
    case "status": { const [w, tone] = statusOf(t); return <Status word={w} tone={tone} title={t.bonded ? "migrated" : `${t.bondingPct.toFixed(1)}% to migration`} />; }
    case "lane": return <span className={"tr-lane " + t.lane} title={t.lane}>{LANE_ABBR[t.lane] ?? t.lane.slice(0, 2).toUpperCase()}</span>;
    case "age": return <span className={"num " + (t.ageSec < 300 ? "" : "dim")}>{f.age(t.ageSec)}</span>;
    case "mcap": return <span className="num">{f.kusd(t.mcapUsd)}</span>;
    case "vol": return <span className="num" title={`${f.compact(t.vol.m5)} ${unitOf(t)} traded in 5 minutes`}>{f.compact(t.vol.m5)}</span>;
    case "bs": {
      const b = t.txns.buysM5, s = t.txns.sellsM5, p = b + s ? (b / (b + s)) * 100 : 50;
      return <div className="tr-bs"><span className="num"><span className="pos">{b}</span><span className="mute"> / </span><span className="neg">{s}</span></span><div className="bar2"><i style={{ transform: `scaleX(${p / 100})` }} /></div></div>;
    }
    case "buyers": return <span className="num">{t.traders.buyersM5}</span>;
    case "fees": {
      const k = solScale(chainOf(t));
      const tier = t.fees.totalSol >= 4 * k ? 2 : t.fees.totalSol >= 1 * k ? 1 : 0;
      return <span className={"num tr-fee t" + tier} title={`total ${t.fees.totalSol.toFixed(4)} ${unitOf(t)} · 1m ${t.fees.m1.toFixed(4)} · 5m ${t.fees.m5.toFixed(4)} · ${t.fees.ratePct}% of volume`}>{t.fees.totalSol.toFixed(2)}{tier ? <sup>T{tier}</sup> : null}</span>;
    }
    case "growth": {
      const g = t.fees.growth;
      return <span className={"num " + (g < 0.7 ? "cau" : g >= 1.2 ? "pos" : "")} title="fee velocity now vs the previous minute">{g.toFixed(2)}×</span>;
    }
    case "risk": return (
      <div className="tr-risk">
        <span className={riskTone(t.bundlePct, 35, 60)} title="bundled supply %"><b>B</b>{t.bundlePct === undefined ? "–" : t.bundlePct.toFixed(0)}</span>
        <span className={riskTone(t.devPct, 5, 10)} title="dev holds %"><b>D</b>{t.devPct === undefined ? "–" : t.devPct.toFixed(0)}</span>
        <span className={riskTone(t.top10Pct, 40, 55)} title="top 10 hold %"><b>T</b>{t.top10Pct === undefined ? "–" : t.top10Pct.toFixed(0)}</span>
        <span className={riskTone(t.sniperPct, 15, 25)} title="snipers %"><b>S</b>{t.sniperPct === undefined ? "–" : t.sniperPct.toFixed(0)}</span>
      </div>
    );
    case "smart": return t.smart.buys ? <span className="num tr-smart" title={`${t.smart.buys} smart · ${t.smart.kolBuys} KOL · ${t.smart.trackedBuys} tracked`}>{t.smart.buys}{t.smart.kolBuys ? <span className="k"> K{t.smart.kolBuys}</span> : null}</span> : <span className="mute num">0</span>;
    case "hype": return <div className="tr-hype"><i style={{ transform: `scaleX(${Math.max(0.05, Math.min(1, t.hype / 100))})` }} /><span className="num dim">{t.hype}</span></div>;
    case "score": return <span className={"tr-score" + (t.score >= minScore ? " go" : "")} title={t.score >= minScore ? `At or above the entry score (${minScore})` : `Below the entry score (${minScore})`}>{t.score}</span>;
    case "flags": return <div className="tr-flags">{t.trendRank ? <span className="chip good" title="on the market data 1m/5m trending list">trend #{t.trendRank}</span> : null}{t.dexPaid ? <span className="chip good" title="DEX Screener paid">dex paid</span> : null}{t.flags.slice(0, t.trendRank || t.dexPaid ? 2 : 3).map((fl) => { const [l, tone] = FLAG[fl] ?? [fl.toLowerCase().replace(/_/g, " "), ""]; return <span key={fl} className={"chip " + tone}>{l}</span>; })}</div>;
  }
  return null;
}

/** One row; memoised so only coins that changed re-render when the tape ticks. */
const Row = memo(function Row({ t, held, sel, cols, minScore, onPick }: { t: TokenSnap; held?: Position; sel: boolean; cols: Col[]; minScore: number; onPick: (mint: string) => void }) {
  return (
    <div className={"tr-row" + (sel ? " sel" : "") + (held ? " held" : "")}
      data-aether-target={"token:" + t.mint} onClick={() => onPick(t.mint)}>
      {cols.map((c) => (
        <div key={c.k} className={"tr-c " + c.k} style={{ width: c.w, flex: c.k === "sym" || c.k === "flags" ? "1 0 " + c.w + "px" : "none", textAlign: c.right ? "right" : "left", justifyContent: c.right ? "flex-end" : undefined }}>
          <Cell k={c.k} t={t} held={held} minScore={minScore} />
        </div>
      ))}
    </div>
  );
});

/**
 * The Feed. The strip's chain (Elysium by default) decides what it shows: BNB Chain and
 * Solana are read straight from the chain by the engine; Elysium and the other chains come
 * from the relay's lists (watch, then paper trade at relay prices).
 */
export default function Trenches() {
  const has = useHas("trench.feed");
  const hasMarket = useHas("market.trending");
  const mv = useMarketView();
  const ch = useChain();
  const view: MarketChainId = hasMarket ? mv.view : ch.trade;
  const direct = isDirect(view) && has !== false && (view === ch.trade || ch.watchOther);
  const picker = hasMarket ? <ChainPicker view={view} onPick={(c) => void mv.set(c)} trade={ch.trade} watchOther={ch.watchOther} /> : null;
  if (!direct && hasMarket) {
    const other = isDirect(view);
    return (
      <div className="tr-root">
        <TitleSlot><span className="grow" />{picker}</TitleSlot>
        {other ? <div className="rb-note">The auto trader works on {ch.info.name}, so the direct feed for {marketInfo(view).name} is off and this is the relay's view. Switch the auto trader in the strip, or turn on "Also show" there, for the direct feed.</div> : null}
        <RelayBoard chain={view} />
      </div>
    );
  }
  return (
    <Gate ok={has} module="Feed engine" methods={["trench.feed", "trench.token", "trench.decisions"]}>
      <Feed view={isDirect(view) ? (view as "bsc" | "sol") : ch.trade} picker={picker} relay={!!hasMarket} />
    </Gate>
  );
}

function Feed({ view, picker, relay }: { view: "bsc" | "sol"; picker: React.ReactNode; relay: boolean }) {
  const win = useWin();
  const tk = useCell(tokens);
  const held = useCell(openPos);
  const tr = useCell(trench);
  const ch = useChain();
  const [lane, setLane] = useState<View>("all");
  const [sort, setSort] = useState<Sort>("score");
  const [sel, setSel] = useState<string | null>(win.params.mint ?? null);
  const [frozen, setFrozen] = useState(false);
  const frozenOrder = useRef<string[] | null>(null);
  const [w, setW] = useState(900);
  const feedRef = useRef<HTMLDivElement>(null);
  const listApi = useRef<VListApi | null>(null);
  const cfg = useRpc<Record<string, unknown>>("sys.config.get", { ns: "trench" });
  const minScore = typeof cfg.data?.minScore === "number" ? (cfg.data.minScore as number) : 70;

  useEffect(() => { if (win.params.mint) setSel(win.params.mint); }, [win.params.mint]);
  useEffect(() => {
    const el = feedRef.current!;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const heldByMint = useMemo(() => { const m = new Map<string, Position>(); for (const p of held.values()) m.set(p.mint, p); return m; }, [held]);
  // the trading chain's list shows what it always did (both chains when watchOther); the other chain shows only its own coins
  const all = useMemo(() => [...tk.map.values()].filter((t) => view === ch.trade || chainOf(t) === view), [tk, view, ch.trade]);
  const counts = useMemo(() => { const c: Partial<Record<View, number>> = {}; for (const [v] of VIEWS) c[v] = all.filter((t) => inView(v, t, heldByMint.has(t.mint))).length; return c; }, [all, heldByMint]);
  const sorted = useMemo(() => {
    const xs = all.filter((t) => inView(lane, t, heldByMint.has(t.mint)));
    const key: Record<Sort, (t: TokenSnap) => number> = { score: (t) => -t.score, age: (t) => t.ageSec, vol: (t) => -t.vol.m5, fees: (t) => -t.fees.totalSol, mcap: (t) => -t.mcapUsd };
    // held coins first, then by the chosen key
    return xs.sort((a, b) => (heldByMint.has(b.mint) ? 1 : 0) - (heldByMint.has(a.mint) ? 1 : 0) || key[sort](a) - key[sort](b));
  }, [all, lane, sort, heldByMint]);

  const order = useMemo(() => {
    if (!frozen || !frozenOrder.current) { frozenOrder.current = sorted.map((t) => t.mint); return sorted; }
    return frozenOrder.current.map((m) => tk.map.get(m)).filter((t): t is TokenSnap => !!t && inView(lane, t, heldByMint.has(t.mint)));
  }, [sorted, frozen, tk, lane, heldByMint]);
  const newWhileFrozen = frozen ? sorted.length - order.length : 0;

  // The agent's pointer asks us to bring a token into view.
  useEffect(() => reveal.subscribe(() => {
    const r = reveal.get();
    if (!r || !r.key.startsWith("token:")) return;
    const i = order.findIndex((t) => "token:" + t.mint === r.key);
    if (i >= 0) listApi.current?.scrollToIndex(i, "nearest");
  }), [order]);

  // the list's own width (the detail panel sits beside it, outside this measure)
  const avail = w - 24;
  const cols = useMemo(() => {
    let cs = COLS;
    for (let lvl = 6; lvl >= 1 && cs.reduce((s, c) => s + c.w, 0) > avail; lvl--) cs = cs.filter((c) => c.drop < lvl);
    return cs;
  }, [avail]);
  const pick = useCallback((m: string) => setSel((cur) => (cur === m ? null : m)), []);
  const other = ch.trade === "bsc" ? "sol" : "bsc";

  return (
    <div className="tr-root">
      <TitleSlot>
        <Seg value={lane} options={relay ? [...VIEWS, ["relay", "Trending · relay"] as [View, string]] : VIEWS} counts={counts} onChange={setLane} />
        <span className="grow" />
        {picker}
      </TitleSlot>
      <div className="tr-hd">
        <span className="tr-hd-t">The Feed</span>
        <span className="row" style={{ gap: 4 }} title={ch.watchOther ? `Trading on ${ch.info.name}; also watching ${CHAIN_INFO[other].name} (watch only)` : `Trading on ${ch.info.name}`}>
          <Glass chain={ch.trade} />{ch.watchOther ? <Glass chain={other} size="sm" title={`${CHAIN_INFO[other].name}, watch only`} /> : null}
        </span>
        <span className="tr-hd-n">{ch.info.name}{view === "bsc" ? " · Four.meme and Flap" : ""}</span>
        <span className="grow" />
        {frozen ? <span className="tr-freeze">Order held{newWhileFrozen > 0 ? ` · ${newWhileFrozen} new waiting` : ""}</span> : null}
        {tr ? <span className="tr-hd-n num" title="coins under watch · decisions per minute">{tr.tracked} watched · {tr.decisionsPerMin}/min</span> : null}
      </div>
      {lane === "relay" ? <RelayBoard chain={view} only="trending" /> : null}
      <div className="tr-main" style={lane === "relay" ? { display: "none" } : undefined}>
        <div className="tr-feed" ref={feedRef}>
          <div className="tr-head">
            {cols.map((c) => (
              <div key={c.k} className={"tr-c " + (c.sort ? "sortable" : "") + (c.sort === sort ? " sorted" : "")} style={{ width: c.w, flex: c.k === "sym" || c.k === "flags" ? "1 0 " + c.w + "px" : "none", justifyContent: c.right ? "flex-end" : undefined }}
                onClick={() => c.sort && setSort(c.sort)} title={c.k === "fees" || c.k === "vol" ? (ch.watchOther ? "In each coin's own coin: BNB on BNB Chain, SOL on Solana" : `In ${ch.unit}`) : c.k === "price" ? `${ch.unit} per coin` : c.sort ? "Sort by " + c.label.toLowerCase() : undefined}>{c.label}{(c.k === "fees" || c.k === "vol") && !ch.watchOther ? " " + ch.unit : ""}{c.sort === sort ? <Icon name="down" size={9} /> : null}</div>
            ))}
          </div>
          {order.length ? (
            <div className="tr-list" onPointerEnter={() => setFrozen(true)} onPointerLeave={() => setFrozen(false)}>
              <ScrollList items={order} api={listApi} render={(t) => (
                <Row key={t.mint} t={t} held={heldByMint.get(t.mint)} sel={sel === t.mint} cols={cols} minScore={minScore} onPick={pick} />
              )} />
            </div>
          ) : (
            <Empty title={all.length ? "Nothing in this view" : "No coins yet"} icon="trenches">
              {all.length ? "Switch views or wait for the tape. The Feed shows new coins from $5k, older ones from $6k and migrated ones from $20k (Settings → Trading)." : tr?.running ? "The engine is running; coins appear as the tape decodes them." : "The feed engine is stopped. Start it from the strip's master switch."}
            </Empty>
          )}
        </div>
        {sel ? <Detail mint={sel} onClose={() => setSel(null)} held={heldByMint.get(sel)} relay={relay} /> : null}
      </div>
      <Ticker onPick={(m) => setSel(m)} />
    </div>
  );
}

/** The feed list; `api` lets `reveal` scroll a row into view. */
function ScrollList({ items, render, api }: { items: TokenSnap[]; render: (t: TokenSnap) => React.ReactNode; api: React.RefObject<VListApi | null> }) {
  return <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}><VList items={items} rowH={34} api={api} render={(t) => render(t)} /></div>;
}

/** How the Feed announces each decision: short and calm. */
const SAY: Record<string, string> = { enter: "Bought", exit: "Sold", clip: "Took profit on", rotate: "Rotated out of", skip: "Passed on", hold: "Holding" };

function Ticker({ onPick }: { onPick: (mint: string) => void }) {
  const ds = useSel(decisions, (xs) => xs.slice(-24));
  const [mode, setMode] = useState<"acts" | "all">("all");
  const shown = ds.filter((d) => mode === "all" || d.action !== "skip").slice().reverse();
  return (
    <div className="tr-ticker">
      <div className="lbl">
        <span className="tr-att"><Star size={10} />Aether</span>
        <button className={"tr-tg" + (mode === "acts" ? " on" : "")} onClick={() => setMode(mode === "acts" ? "all" : "acts")} title={mode === "acts" ? "Show passes too" : "Hide passes"}>{mode === "acts" ? "Trades only" : "Everything"}</button>
      </div>
      <div className="tape">
        {shown.length ? shown.map((d) => (
          <span key={d.id} className={"tr-dec " + d.action} onClick={() => onPick(d.mint)} title={d.reasons.join(" · ")} data-aether-target={"token:" + d.mint}>
            <span className="num t">{f.clock(d.at)}</span>
            <span className="a">{SAY[d.action] ?? d.action}</span>
            <span className="sym">${d.symbol}</span>
            <span className="r">score {d.score} · {d.reasons[0]}</span>
          </span>
        )) : <span className="tr-quiet">No announcements yet</span>}
      </div>
    </div>
  );
}

const QUICK: Record<string, number[]> = { HYPE: [0.25, 0.5, 1, 2.5], BNB: [0.01, 0.02, 0.05, 0.1], SOL: [0.05, 0.1, 0.25, 0.5], ETH: [0.002, 0.005, 0.01, 0.025] };

/** One click to buy on paper. Live mode keeps the guarded BuyBox with its second click. */
function QuickBuy({ mint, symbol, unit, chain, venue }: { mint: string; symbol: string; unit: string; chain: string; venue: string }) {
  const has = useHas("trade.buy");
  const pf = useCell(portfolio);
  const [busy, setBusy] = useState<number | null>(null);
  const [done, setDone] = useState<{ amt: number; p: Position } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [custom, setCustom] = useState("");
  useEffect(() => { setDone(null); setErr(null); setCustom(""); }, [mint]);
  if (has === false) return null;
  if (pf?.mode === "live") return <BuyBox mint={mint} symbol={symbol} unit={unit} />;
  const amts = QUICK[unit] ?? QUICK.SOL;
  const n = Number(custom);
  const buy = async (amt: number) => {
    if (!(amt > 0 && amt <= 100)) return;
    setBusy(amt); setErr(null);
    try { const p = await call("trade.buy", { mint, sol: amt }); setDone({ amt, p }); setCustom(""); }
    catch (e) { setErr(errMsg(e)); } finally { setBusy(null); }
  };
  if (done) {
    return (
      <div className="tr-qb">
        <Pass tone="pos" route={<>
          <div className="row" style={{ gap: 8 }}><Glass chain={chain} /><span className="tr-pass-s">${symbol}</span><span className="dim">on</span><span className="tr-pass-s">{venue || "pool"}</span></div>
          <div className="bp-row"><PassField k="Paid">{done.amt} {unit}</PassField><PassField k="Price">{f.price(done.p.avgEntry)}</PassField><PassField k="Book">paper</PassField></div>
        </>} stub={<>
          <span className="tr-pass-big">Bought</span>
          <button className="ab-fac sm" onClick={() => open("positions", { id: done.p.id })}>Position<Arrow size={11} dir="r" /></button>
        </>} />
        <button className="tr-again" onClick={() => setDone(null)}>Buy more</button>
      </div>
    );
  }
  return (
    <div className="tr-qb" data-aether-target={"btn:buy:" + mint}>
      <div className="row" style={{ gap: 8 }}>
        <span className="tr-sec-t">Buy on paper</span>
        <span className="grow" />
        <span className="num dim" style={{ fontSize: 11 }}>{pf ? pf.cashSol.toFixed(3) + " " + unit + " free" : ""}</span>
      </div>
      <div className="tr-qb-row">
        {amts.map((a) => <button key={a} className="ab-sign" disabled={busy !== null} onClick={() => buy(a)}>{busy === a ? "…" : <><span className="num">{a}</span><small>{unit}</small></>}</button>)}
      </div>
      <form className="tr-qb-c" onSubmit={(e) => { e.preventDefault(); void buy(n); }}>
        <input className="input mono" placeholder={"Other amount, " + unit} value={custom} onChange={(e) => setCustom(e.target.value.replace(/[^0-9.]/g, ""))} inputMode="decimal" />
        <button className="ab-fac sm" disabled={!(n > 0 && n <= 100) || busy !== null}>Buy</button>
      </form>
      {err ? <div className="tr-err">{err}</div> : null}
    </div>
  );
}

/** The held position as a charter, with quick sells: one click on paper, two when live. */
function HeldPass({ pos, unit }: { pos: Position; unit: string }) {
  const pf = useCell(portfolio);
  const live = pf?.mode === "live";
  const [armed, setArmed] = useState<number | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { if (armed === null) return; const t = setTimeout(() => setArmed(null), 3000); return () => clearTimeout(t); }, [armed]);
  const sell = async (pct: number) => {
    if (live && armed !== pct) { setArmed(pct); return; }
    setArmed(null); setErr(null);
    try { await call("trade.close", { id: pos.id, pct: pct / 100 }); } catch (e) { setErr(errMsg(e)); }
  };
  return (
    <div className="tr-qb" data-aether-target={"position:" + pos.id}>
      <Pass tone={pos.pnlPct >= 0 ? "pos" : "neg"} onClick={() => open("positions", { id: pos.id })} route={<>
        <div className="row" style={{ gap: 8 }}><span className="tr-sec-t">Agent holds</span><span className="chip agent">{pos.state}</span></div>
        <div className="bp-row"><PassField k="In">{f.sol(pos.sizeSol)} {unit}</PassField><PassField k="PnL" tone={f.tone(pos.pnlSol)}>{f.ssol(pos.pnlSol, 4)}</PassField><PassField k="Peak">{f.spct(pos.peakPct)}</PassField></div>
      </>} stub={<Flap text={f.spct(pos.pnlPct)} size="lg" tone={pos.pnlPct >= 0 ? "pos" : "neg"} />} />
      <div className="tr-qb-row">
        <button className={"ab-fac" + (armed === 25 ? " neg" : "")} onClick={() => sell(25)} data-aether-target={"btn:clip:" + pos.id}>{armed === 25 ? "Sell 25% for real?" : "Sell 25%"}</button>
        <button className={"ab-fac" + (armed === 50 ? " neg" : "")} onClick={() => sell(50)}>{armed === 50 ? "Sell half for real?" : "Sell half"}</button>
        <button className={"ab-fac" + (armed === 100 ? " neg" : "")} onClick={() => sell(100)} data-aether-target={"btn:close:" + pos.id}>{armed === 100 ? "Sell all for real?" : "Sell all"}</button>
      </div>
      {err ? <div className="tr-err">{err}</div> : null}
    </div>
  );
}

function Detail({ mint, onClose, held, relay }: { mint: string; onClose: () => void; held?: Position; relay?: boolean }) {
  const live = useSel(tokens, (c) => c.map.get(mint));
  const q = useRpc<{ token: TokenSnap; decisions: Decision[]; position?: Position; memories: Memory[] } | null>("trench.token", { mint }, { refreshMs: 2500 });
  const ms = useCell(methods);
  const chs = useChain();
  useNow(1000);
  const t = live ?? q.data?.token;
  if (!t) {
    return (
      <div className="tr-detail">
        <div className="tr-dh"><span className="tr-sec-t">Coin</span><span className="grow" /><button className="btn icon ghost" onClick={onClose}><Icon name="close" size={12} /></button></div>
        <Empty title={q.loading ? "Loading" : "No longer watched"}>{q.loading ? null : "The engine no longer tracks this coin."}</Empty>
      </div>
    );
  }
  const decs = q.data?.decisions ?? [];
  const pos = held ?? q.data?.position;
  const c = chainOf(t), U = unitOf(t), k = solScale(c);
  const mems = q.data?.memories ?? [];
  const [sw, stone] = statusOf(t);
  const holder: [string, number | undefined, number, number, string][] = [
    ["Dev", t.devPct, 5, 10, "dev holds"], ["Top 10", t.top10Pct, 40, 55, "top ten wallets"], ["Bundle", t.bundlePct, 35, 60, "bundled at launch"],
    ["Sniper", t.sniperPct, 15, 25, "sniped in first blocks"], ["Insider", t.insiderPct, 10, 20, "insider wallets"], ["Phishing", t.phishingPct, 3, 6, "phishing-linked"], ["Fresh", t.freshWalletPct, 30, 50, "fresh wallets"],
  ];
  return (
    <div className="tr-detail" data-aether-target={"token:" + t.mint}>
      <div className="tr-dh">
        <div className="row" style={{ gap: 8, alignItems: "center" }}>
          <Glass chain={c} />
          <span className="tr-dh-v">{venueLabel(t.pool) || t.pool}</span>
          <span className="grow" />
          <button className="btn icon ghost" onClick={onClose} title="Close"><Icon name="close" size={12} /></button>
        </div>
        <div className="row" style={{ gap: 10, alignItems: "center" }}>
          <TokenGlyph mint={t.mint} symbol={t.symbol} size={36} image={t.image} />
          <Flap text={(t.symbol || "?").slice(0, 12).toUpperCase()} size="lg" tone="sym" />
        </div>
        <div className="tr-dh-n ellipsis">{t.name}</div>
        <div className="tr-dh-g">
          <div><span className="k">Status</span><Status word={sw} tone={stone} /></div>
          <div><span className="k">Price {U}</span><Flap text={flapPrice(t.priceSol)} size="sm" /></div>
          <div><span className="k">Score</span><span className={"tr-score" + (t.score >= 70 ? " go" : "")}>{t.score}</span></div>
        </div>
        <div className="tr-dh-m"><Copy text={t.mint}>{f.short(t.mint, 6)}</Copy> · {f.age(t.ageSec)} old · lane {t.lane}{held ? " · held" : ""}</div>
        <TokenLinks mint={t.mint} pool={t.pool} chain={c} />
      </div>
      <div className="scroll">
        {pos ? <div className="tr-dsec"><HeldPass pos={pos} unit={U} /></div> : null}
        <div className="tr-dsec">{c === chs.trade ? <QuickBuy mint={t.mint} symbol={t.symbol} unit={U} chain={c} venue={venueLabel(t.pool)} /> : <div className="dim" style={{ fontSize: 12 }}>Watch only: trading is on {chs.info.name}. Switch the chain in the strip to buy {CHAIN_INFO[c].name} coins.</div>}</div>
        <div className="tr-dsec">
          <span className="tr-sec-t">Market</span>
          <div className="tr-grid">
            <div className="c"><span className="k">Mcap</span><span className="num">{f.kusd(t.mcapUsd)}</span></div>
            <div className="c"><span className="k">Mcap {U}</span><span className="num">{f.compact(t.mcapSol)}</span></div>
            <div className="c"><span className="k">Price</span><span className="num">{f.price(t.priceSol)}</span></div>
            <div className="c"><span className="k">Vol 1m</span><span className="num">{f.compact(t.vol.m1)}<small> {U}</small></span></div>
            <div className="c"><span className="k">Vol 5m</span><span className="num">{f.compact(t.vol.m5)}<small> {U}</small></span></div>
            <div className="c"><span className="k">Vol total</span><span className="num">{f.compact(t.vol.total)}<small> {U}</small></span></div>
            <div className="c"><span className="k">Buys / sells 1m</span><span className="num"><span className="pos">{t.txns.buysM1}</span> / <span className="neg">{t.txns.sellsM1}</span></span></div>
            <div className="c"><span className="k">Buyers 5m</span><span className="num">{t.traders.buyersM5}</span></div>
            <div className="c"><span className="k">Unique</span><span className="num">{f.int(t.traders.unique)}</span></div>
          </div>
          <div style={{ marginTop: 10 }}>
            <div className="row" style={{ marginBottom: 4 }}><span className="k">Bonding</span><span className="grow" /><span className="num" style={{ fontSize: 11 }}>{t.bonded ? "migrated" : t.bondingPct.toFixed(1) + "%"}</span></div>
            <Gauge value={t.bondingPct} tone={t.bondingPct > 60 ? "pos" : undefined} marks={[50, 80]} />
          </div>
        </div>
        <div className="tr-dsec">
          <span className="tr-sec-t">Fees paid <span className="tr-sec-n">proof of real activity</span></span>
          <div className="tr-grid">
            <div className="c"><span className="k">Total</span><span className="num" style={{ fontWeight: 700 }}>{t.fees.totalSol.toFixed(3)}<small> {U}</small></span></div>
            <div className="c"><span className="k">Last 1m</span><span className="num">{t.fees.m1.toFixed(4)}</span></div>
            <div className="c"><span className="k">Growth</span><span className={"num " + (t.fees.growth < 0.7 ? "cau" : t.fees.growth >= 1.2 ? "pos" : "")}>{t.fees.growth.toFixed(2)}×</span></div>
          </div>
          <div style={{ marginTop: 10 }}>
            <div className="row" style={{ marginBottom: 4 }}><span className="k">Tiers</span><span className="grow" /><span className="num dim" style={{ fontSize: 10.5 }}>{+(1 * k).toPrecision(2)} {U} · {+(4 * k).toPrecision(2)} {U}</span></div>
            <Gauge value={Math.min(6 * k, t.fees.totalSol)} max={6 * k} tone={t.fees.totalSol >= 1 * k ? "pos" : undefined} marks={[1 * k, 4 * k]} />
          </div>
        </div>
        <div className="tr-dsec">
          <span className="tr-sec-t">Holders {t.enriched.gmgn ? <span className="chip solid">market data</span> : <span className="chip">tape only</span>}</span>
          <div className="tr-hold">
            {holder.map(([k, v, cau, neg, tip]) => (
              <span key={k} style={{ display: "contents" }} title={tip}>
                <span className="k">{k}</span>
                <Gauge value={v} max={100} tone={v === undefined ? undefined : v >= neg ? "neg" : v >= cau ? "cau" : undefined} />
                <span className={"v " + riskTone(v, cau, neg)}>{f.pct(v, 0)}</span>
              </span>
            ))}
          </div>
          <div className="row" style={{ marginTop: 8, flexWrap: "wrap", gap: 4 }}>
            {t.devSold ? <span className="chip neg">dev sold</span> : t.devSold === false ? <span className="chip">dev holding</span> : null}
            {t.devPrior ? <span className="chip" title="dev's earlier launches">dev {t.devPrior.launched} launched · {t.devPrior.bonded} bonded · <span className={t.devPrior.rugged > 8 ? "neg" : ""}>{t.devPrior.rugged} rugged</span></span> : null}
            {t.flags.map((fl) => { const [l, tone] = FLAG[fl] ?? [fl.toLowerCase(), ""]; return <span key={fl} className={"chip " + tone}>{l}</span>; })}
          </div>
        </div>
        <div className="tr-dsec">
          <span className="tr-sec-t">Narrative</span>
          <div className="row" style={{ flexWrap: "wrap", gap: 4, marginBottom: 6 }}>
            {t.segments.map((s) => <span key={s} className="chip solid">{s}</span>)}
            <span className="grow" />
            <span className="k">hype</span><span className="num" style={{ fontSize: 12 }}>{t.hype}</span>
          </div>
          <div className="kv">
            <span className="k">Smart buys</span><span className="v">{t.smart.buys} <span className="dim">· KOL {t.smart.kolBuys} · tracked {t.smart.trackedBuys}</span></span>
            {t.socials.twitter ? <><span className="k">X</span><span className="v">{t.socials.twitter.replace(/^https?:\/\/(x|twitter)\.com\//, "@")}</span></> : null}
            {t.socials.telegram ? <><span className="k">Telegram</span><span className="v">{t.socials.telegram.replace(/^https?:\/\//, "")}</span></> : null}
            {t.socials.website ? <><span className="k">Site</span><span className="v">{t.socials.website.replace(/^https?:\/\//, "")}</span></> : null}
            {t.x ? <><span className="k">X account</span><span className="v">{t.x.followers !== undefined ? f.compact(t.x.followers, 1) + " followers" : f.DASH}{t.x.renames ? ` · ${t.x.renames} renames` : ""}</span></> : null}
            {t.x?.notableFollowers?.length ? <><span className="k">Notable</span><span className="v">{t.x.notableFollowers.join(", ")}</span></> : null}
          </div>
          {t.smart.wallets.length ? (
            <div className="row" style={{ flexWrap: "wrap", gap: 4, marginTop: 6 }}>
              {t.smart.wallets.slice(0, 6).map((a) => <span key={a} className="chip you" style={{ cursor: "pointer" }} data-aether-target={"wallet:" + a} onClick={() => open("wallets", { address: a })}>{f.short(a, 4)}</span>)}
            </div>
          ) : null}
        </div>
        <div className="tr-dsec">
          <span className="tr-sec-t">Decisions <span className="num tr-sec-n">{decs.length}</span></span>
          {decs.length ? (
            <div className="tr-decl">
              {decs.slice(0, 12).map((d) => (
                <div key={d.id} className={"tr-d " + d.action}>
                  <div className="h"><span className="a">{SAY[d.action] ?? d.action}</span><span className="num mute">{f.clock(d.at)}</span><span className="num dim">score {d.score}</span><span className="grow" /><span className="num mute" title="decision latency">{d.ms.toFixed(1)} ms</span></div>
                  <ul>{d.reasons.map((r, i) => <li key={i}>{r}</li>)}</ul>
                  <div className="sig">{Object.entries(d.signals).slice(0, 10).map(([k, v]) => <span key={k}>{k} <b>{typeof v === "number" ? +v.toFixed(3) : String(v)}</b></span>)}</div>
                </div>
              ))}
            </div>
          ) : <div className="dim" style={{ fontSize: 12 }}>{ms?.has("trench.token") ? "No decision on this coin yet." : "Decisions unavailable."}</div>}
        </div>
        {relay ? <RelayExtra chain={c} mint={t.mint} /> : null}
        {mems.length ? (
          <div className="tr-dsec">
            <span className="tr-sec-t">Memories it brings back</span>
            {mems.map((m) => (
              <div key={m.id} className="tr-mem" data-aether-target={"memory:" + m.id} onClick={() => open("memory", { id: m.id })}>
                <span className="dot" style={{ background: m.valence > 0.1 ? "var(--pos)" : m.valence < -0.1 ? "var(--neg)" : "var(--dim)" }} />
                <span className="grow ellipsis">{m.title}</span>
                {m.pnlPct !== undefined ? <span className={"num " + f.tone(m.pnlPct)} style={{ fontSize: 11 }}>{f.spct(m.pnlPct)}</span> : null}
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** Extra facts from the relay for a coin on the direct feed (holders, liquidity, windows); asked only when opened. */
function RelayExtra({ chain, mint }: { chain: "bsc" | "sol"; mint: string }) {
  const [on, setOn] = useState(false);
  return (
    <div className="tr-dsec" style={on ? { padding: 0 } : undefined}>
      {on ? <RelayDetail chain={chain} mint={mint} extraOnly /> : <button className="ab-fac sm" onClick={() => setOn(true)} title="Holders, liquidity and per-window stats from aether-app.xyz (relay data, seconds old)">More from the relay</button>}
    </div>
  );
}
