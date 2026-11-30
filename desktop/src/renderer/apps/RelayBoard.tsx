/**
 * RelayBoard: the Feed for chains read through the relay (aether-app.xyz),
 * Elysium first: trending, the launchpad lanes (new, rising, ascended), search, a coin page with holders, and relay-priced paper trading
 * in paper dollars. On BNB Chain and Solana the Feed is direct (fast); there
 * this view only shows the relay's trending list as an extra.
 *
 * Every number here is relay data: seconds behind the chain, not the tape.
 */
import "./relay.css";
import { memo, useEffect, useMemo, useState } from "react";
import { call, errMsg, on } from "../lib/bridge.ts";
import { useRpc } from "../lib/query.ts";
import * as f from "../lib/fmt.ts";
import { marketInfo, explorerTokenOf, MARKET_CHAINS } from "../lib/market.ts";
import { Empty, Seg, TokenGlyph, VList, Copy, useNow } from "../ui/kit.tsx";
import { Icon } from "../ui/icons.tsx";
import { LinkBtn, Glass, ChainPicker as SharedPicker } from "../ui/ChainTag.tsx";
import { Flap, Pass, PassField } from "./board.tsx";
import type { MarketChainId, MarketCoin, MarketLanes, MarketTrending, MarketTokenAnswer, MarketHolder, MarketSource, MarketWindow, RelayPaperAccount, RelayPaperPosition } from "../../types/desktop.ts";

type Tab = "trending" | "fresh" | "soon" | "graduated" | "search" | "paper";
const U = <T,>(x: T | null | undefined) => (x === null ? undefined : x);
const big = (x: number | null | undefined) => (x == null ? f.DASH : Math.abs(x) >= 1e9 ? "$" + (x / 1e9).toFixed(2) + "B" : f.kusd(x));
const usdPrice = (x: number | null | undefined) => (x == null ? f.DASH : x >= 1 ? "$" + x.toLocaleString("en-US", { maximumFractionDigits: x >= 1000 ? 0 : 2 }) : x >= 1e-4 ? "$" + x.toPrecision(3) : x > 0 ? "$" + x.toExponential(2) : "$0");
const ageOf = (at: number | null, now: number) => (at ? f.age((now - at) / 1000) : f.DASH);

export function ChainChip({ chain, title }: { chain: string; title?: string }) {
  return <Glass chain={chain} size="sm" title={title ?? marketInfo(chain).name} />;
}

/** "relay data · 12 s old · stale" */
function SourceNote({ src, err, loading }: { src?: MarketSource; err?: { code: string; message: string } | null; loading?: boolean }) {
  useNow(5000);
  if (err && !src) return <span className="rb-src neg" title={err.message}>{err.code === "E_NOT_SET_UP" ? "relay has no market data yet" : err.code === "E_RELAY_DOWN" ? "relay not answering" : "relay error"} · {err.message.slice(0, 80)}</span>;
  if (!src) return <span className="rb-src">{loading ? "asking the relay…" : ""}</span>;
  const host = (() => { try { return new URL(src.url).host; } catch { return "relay"; } })();
  const sec = Math.max(0, Math.round((Date.now() - src.at) / 1000));
  return <span className={"rb-src" + (src.stale ? " cau" : "")} title={`Read through ${src.url}. The relay holds the market data key; this Mac does not.${src.error ? "\n" + src.error : ""}`}>via {host} · {sec < 2 ? "now" : sec + " s old"}{src.stale ? " · stale, relay not answering" : ""}</span>;
}

const Row = memo(function Row({ c, sel, onPick, now, showChain }: { c: MarketCoin; sel: boolean; onPick: (c: MarketCoin) => void; now: number; showChain?: boolean }) {
  const tone = f.tone(U(c.changePct));
  return (
    <div className={"rb-row" + (sel ? " sel" : "")} onClick={() => onPick(c)} data-aether-target={"token:" + c.mint}>
      <div className="rb-c sym">
        {showChain ? <ChainChip chain={c.chain} /> : null}
        <TokenGlyph mint={c.mint} symbol={c.symbol} image={U(c.image)} size={20} />
        <Flap text={(c.symbol || "?").slice(0, 10).toUpperCase()} tone="sym" />
        <div className="stack">
          <span className="n">{c.name}</span>
          <span className="v">{c.launchpad || ""}</span>
        </div>
      </div>
      <div className="rb-c r num dim">{ageOf(c.createdAt, now)}</div>
      <div className="rb-c r w"><Flap text={usdPrice(c.priceUsd)} size="sm" /></div>
      <div className="rb-c r num">{big(c.mcapUsd)}</div>
      <div className="rb-c r num dim">{big(c.liquidityUsd)}</div>
      <div className="rb-c r num">{big(c.volumeUsd)}</div>
      <div className={"rb-c r num " + tone}>{c.changePct == null ? f.DASH : f.spct(c.changePct)}</div>
      <div className="rb-c r w opt num"><span className="pos">{f.compact(U(c.buys), 1)}</span><span className="mute">/</span><span className="neg">{f.compact(U(c.sells), 1)}</span></div>
      <div className="rb-c r opt num dim">{f.compact(U(c.holders), 1)}</div>
      <div className={"rb-c r opt num " + (c.top10Pct != null && c.top10Pct >= 55 ? "neg" : c.top10Pct != null && c.top10Pct >= 40 ? "cau" : "dim")}>{c.top10Pct == null ? f.DASH : c.top10Pct.toFixed(0) + "%"}</div>
      <div className="rb-c r opt num dim">{c.curvePct == null ? f.DASH : c.curvePct.toFixed(0) + "%"}</div>
    </div>
  );
});

const HEAD: [string, string][] = [["sym", "Coin"], ["r", "Age"], ["r w", "Price"], ["r", "Mcap"], ["r", "Liq"], ["r", "Vol"], ["r", "Chg"], ["r w opt", "B/S"], ["r opt", "Hldrs"], ["r opt", "Top10"], ["r opt", "Curve"]];

export function RelayBoard({ chain, only, onBack }: { chain: MarketChainId; only?: "trending"; onBack?: () => void }) {
  const info = marketInfo(chain);
  const tabs: [Tab, string][] = only ? [["trending", "Trending"]] : [
    ...(info.rank ? [["trending", "Trending"] as [Tab, string]] : []),
    ...(info.lanes ? [["fresh", "New"], ["soon", "Rising"], ["graduated", "Ascended"]] as [Tab, string][] : []),
    ["search", "Search"],
    ...(info.paper ? [["paper", "Paper"] as [Tab, string]] : []),
  ];
  const [tab, setTab] = useState<Tab>(tabs[0][0]);
  const [win, setWin] = useState<MarketWindow>("1h");
  const [q, setQ] = useState("");
  const [qd, setQd] = useState("");
  const [sel, setSel] = useState<MarketCoin | null>(null);
  const now = useNow(5000);
  useEffect(() => { setTab(tabs[0][0]); setSel(null); }, [chain]); // eslint-disable-line
  useEffect(() => { const t = setTimeout(() => setQd(q.trim()), 350); return () => clearTimeout(t); }, [q]);

  const tr = useRpc<MarketTrending>("market.trending", { chain, window: win, limit: 60 }, { refreshMs: 20_000, enabled: info.rank && tab === "trending" });
  const ln = useRpc<MarketLanes>("market.lanes", { chain }, { refreshMs: 8_000, enabled: info.lanes && (tab === "fresh" || tab === "soon" || tab === "graduated") });
  const sr = useRpc<{ coins: MarketCoin[]; source?: MarketSource }>("market.search", { q: qd, chain }, { enabled: tab === "search" && qd.length >= 2 });

  const cur = tab === "trending" ? tr : tab === "search" ? sr : ln;
  const rows: MarketCoin[] = useMemo(() => {
    if (tab === "trending") return tr.data?.coins ?? [];
    if (tab === "search") return sr.data?.coins ?? [];
    if (tab === "fresh" || tab === "soon" || tab === "graduated") return ln.data?.[tab] ?? [];
    return [];
  }, [tab, tr.data, ln.data, sr.data]);

  return (
    <div className="rb-root">
      <div className="rb-bar">
        {onBack ? <button className="btn sm ghost" onClick={onBack} title="Back to the direct feed"><Icon name="close" size={10} /></button> : null}
        <Seg value={tab} options={tabs} onChange={(t) => { setTab(t); setSel(null); }} />
        {tab === "trending" ? <Seg value={win} options={[["5m", "5m"], ["1h", "1h"], ["6h", "6h"], ["24h", "24h"]]} onChange={setWin} /> : null}
        {tab === "search" ? <input className="input rb-q" autoFocus placeholder={`Name, ticker or address on ${info.name}`} value={q} onChange={(e) => setQ(e.target.value.slice(0, 64))} /> : null}
        <span className="grow" />
        {tab !== "paper" ? <SourceNote src={(cur.data as { source?: MarketSource } | undefined)?.source} err={cur.error} loading={cur.loading} /> : <span className="rb-src">prices from the relay, seconds behind the chain</span>}
      </div>
      {!info.direct ? <div className="rb-note"><ChainChip chain={chain} /><span>{info.name}: watch only{info.paper ? ", paper trading priced from relay data (slower than the direct feeds)" : "; the relay has coin pages and search for it, no lists"}. No live trading on this chain.</span></div> : null}
      <div className={"rb-main" + (sel ? " has-sel" : "")}>
        {tab === "paper" ? <PaperList chain={chain} onPick={(m) => setSel(m)} /> : (
          <div className="rb-list">
            <div className="rb-head">{HEAD.map(([k, l], i) => <div key={i} className={"rb-c " + k}>{l}</div>)}</div>
            {rows.length ? (
              <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
                <VList items={rows} rowH={34} render={(c) => <Row key={c.mint} c={c} sel={sel?.mint === c.mint} onPick={(x) => setSel((s) => (s?.mint === x.mint ? null : x))} now={now} />} />
              </div>
            ) : (
              <Empty title={cur.error ? "The relay did not answer" : tab === "search" ? (qd.length >= 2 ? (sr.loading ? "Searching" : "No coins found") : "Search " + info.name) : cur.loading ? "Loading" : "Nothing here right now"} icon="trenches">
                {cur.error ? cur.error.message : tab === "search" ? "Type at least two characters." : "The relay's list for this chain is empty."}
              </Empty>
            )}
          </div>
        )}
        {sel ? <RelayDetail chain={sel.chain || chain} mint={sel.mint} seed={sel} onClose={() => setSel(null)} /> : null}
      </div>
    </div>
  );
}

function Stat({ k, v, tone }: { k: string; v: React.ReactNode; tone?: string }) {
  return <div className="c"><span className="cap">{k}</span><span className={"num " + (tone ?? "")}>{v}</span></div>;
}
const yesNo = (b: boolean | null, good: string, bad: string) => (b === null ? null : <span className={"chip " + (b ? "pos" : "neg")}>{b ? good : bad}</span>);

/** The coin page from the relay: facts, holders, and the paper box where offered. */
export function RelayDetail({ chain, mint, seed, onClose, extraOnly }: { chain: MarketChainId; mint: string; seed?: MarketCoin; onClose?: () => void; extraOnly?: boolean }) {
  const info = marketInfo(chain);
  const tq = useRpc<MarketTokenAnswer>("market.token", { chain, address: mint }, { refreshMs: 12_000 });
  const hq = useRpc<{ holders: MarketHolder[] }>("market.holders", { chain, address: mint }, { refreshMs: 60_000 });
  const t = tq.data?.token ?? (seed as MarketTokenAnswer["token"] | undefined);
  const body = !t ? (
    <Empty title={tq.loading ? "Asking the relay" : "No coin page"}>{tq.error?.message}</Empty>
  ) : (
    <>
      <div className="tr-dsec">
        <span className="tr-sec-t">Market <SourceNote src={tq.data?.source} err={tq.error} /></span>
        <div className="tr-grid">
          <Stat k="Price" v={usdPrice(t.priceUsd)} />
          <Stat k="Mcap" v={big(t.mcapUsd)} />
          <Stat k="Liquidity" v={big(t.liquidityUsd)} />
          <Stat k="Holders" v={f.int(U(t.holders))} />
          <Stat k="Top 10" v={t.top10Pct == null ? f.DASH : t.top10Pct.toFixed(1) + "%"} tone={t.top10Pct != null && t.top10Pct >= 55 ? "neg" : ""} />
          <Stat k="Dev holds" v={t.devPct == null ? f.DASH : t.devPct.toFixed(1) + "%"} />
        </div>
        {"stats" in t && t.stats ? (
          <div className="rb-wins">
            {(["5m", "1h", "6h", "24h"] as const).map((w) => (
              <div key={w}><span className="cap sm">{w}</span><span className={"num " + f.tone(U(t.stats[w]?.changePct))}>{t.stats[w]?.changePct == null ? f.DASH : f.spct(t.stats[w].changePct!)}</span><span className="num dim">{big(t.stats[w]?.volumeUsd)}</span></div>
            ))}
          </div>
        ) : null}
      </div>
      {"safety" in t && t.safety ? (
        <div className="tr-dsec">
          <span className="tr-sec-t">Safety (relay)</span>
          <div className="row" style={{ flexWrap: "wrap", gap: 4 }}>
            {yesNo(t.safety.honeypot === null ? null : !t.safety.honeypot, "not a honeypot", "honeypot")}
            {yesNo(t.safety.mintRenounced, "mint renounced", "can mint")}
            {t.safety.lpBurnedPct != null ? <span className="chip">LP burned {t.safety.lpBurnedPct.toFixed(0)}%</span> : null}
            {t.safety.rugRatio != null ? <span className={"chip " + (t.safety.rugRatio > 0.5 ? "neg" : "")}>rug ratio {t.safety.rugRatio.toFixed(2)}</span> : null}
            {t.devStatus ? <span className={"chip " + (t.devStatus === "sold" ? "cau" : "")}>dev {t.devStatus.replace("_", " ")}</span> : null}
            {t.dexPaid ? <span className="chip pos">dex paid</span> : null}
          </div>
          {"description" in t && t.description ? <div className="rb-desc">{t.description}</div> : null}
        </div>
      ) : null}
      {hq.data?.holders?.length ? (
        <div className="tr-dsec">
          <span className="tr-sec-t">Top holders</span>
          <div className="rb-holders">
            {hq.data.holders.slice(0, 8).map((h) => (
              <div key={h.address} className="rb-h">
                <span className="mono dim"><Copy text={h.address}>{f.short(h.address, 4)}</Copy></span>
                <span className="tags">{h.tags.slice(0, 2).map((x) => <span key={x} className="chip">{x}</span>)}</span>
                <span className="grow" />
                <span className="num">{h.pct == null ? f.DASH : h.pct.toFixed(2) + "%"}</span>
              </div>
            ))}
          </div>
        </div>
      ) : null}
      {!extraOnly ? <div className="tr-dsec">{info.paper ? <PaperBox chain={chain} mint={t.mint} symbol={t.symbol} /> : info.direct ? <div className="dim" style={{ fontSize: 12 }}>{info.name} is read directly. Buy from the Feed once the engine has seen the coin.</div> : <div className="dim" style={{ fontSize: 12 }}>Watch only: the relay has no price list for {info.name}, so it cannot be paper traded.</div>}</div> : null}
    </>
  );
  if (extraOnly) return <div className="rb-extra">{body}</div>;
  return (
    <div className="tr-detail rb-detail" data-aether-target={"token:" + mint}>
      <div className="tr-dh">
        <div className="row" style={{ gap: 8, alignItems: "center" }}>
          <ChainChip chain={chain} />
          <span className="tr-dh-v">{t?.launchpad || info.name}</span>
          <span className="chip">relay</span>
          <span className="grow" />
          {onClose ? <button className="btn icon ghost" onClick={onClose} title="Close"><Icon name="close" size={12} /></button> : null}
        </div>
        <div className="row" style={{ gap: 10, alignItems: "center" }}>
          <TokenGlyph mint={mint} symbol={t?.symbol} size={36} image={U(t?.image)} />
          <Flap text={(t?.symbol ?? "?").slice(0, 12).toUpperCase()} size="lg" tone="sym" />
        </div>
        <div className="tr-dh-n ellipsis">{t?.name}</div>
        <div className="tr-dh-m"><Copy text={mint}>{f.short(mint, 6)}</Copy></div>
        <div className="ext-links"><LinkBtn url={explorerTokenOf(chain, mint)}>Explorer</LinkBtn>{t?.socials?.x ? <LinkBtn url={t.socials.x}>X</LinkBtn> : null}{t?.socials?.website ? <LinkBtn url={t.socials.website}>Site</LinkBtn> : null}</div>
      </div>
      <div className="scroll">{body}</div>
    </div>
  );
}

function usePaper(chain: MarketChainId) {
  const acct = useRpc<RelayPaperAccount>("market.paper.account", { chain });
  const pos = useRpc<RelayPaperPosition[]>("market.paper.positions", { chain, status: "all", limit: 60 }, { refreshMs: 20_000 });
  useEffect(() => on("market.paper", () => { acct.reload(); pos.reload(); }), [acct.reload, pos.reload]); // eslint-disable-line
  return { acct, pos };
}

const CHIPS = [25, 50, 100, 250];
/** Paper on a relay chain: one click buys, one click sells. Relay-priced, paper dollars only. */
function PaperBox({ chain, mint, symbol }: { chain: MarketChainId; mint: string; symbol: string }) {
  const { acct, pos } = usePaper(chain);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ t: string; bad?: boolean } | null>(null);
  const held = (pos.data ?? []).find((p) => p.mint === mint && p.status === "open");
  const run = async (key: string, fn: () => Promise<unknown>, ok: string) => {
    setBusy(key); setMsg(null);
    try { await fn(); setMsg({ t: ok }); } catch (e) { setMsg({ t: errMsg(e), bad: true }); } finally { setBusy(null); acct.reload(); pos.reload(); }
  };
  return (
    <div className="rb-pb">
      <div className="row" style={{ gap: 8 }}>
        <span className="rb-pb-t">{held ? "Your paper seat" : "Buy on paper"}</span>
        <span className="grow" />
        <span className="num dim" style={{ fontSize: 11 }} title="Filled at the relay's price, seconds behind the chain, with impact against the pool and a 1% cost">{acct.data ? f.usd(acct.data.cashUsd, 2) + " free" : ""}</span>
      </div>
      {held ? (
        <>
          <Pass tone={held.pnlPct >= 0 ? "pos" : "neg"} route={<div className="bp-row"><PassField k="Value">{f.usd(held.valueUsd, 2)}</PassField><PassField k="Paid">{f.usd(held.costUsd, 2)}</PassField></div>} stub={<Flap text={f.spct(held.pnlPct)} size="lg" tone={held.pnlPct >= 0 ? "pos" : "neg"} />} />
          <div className="rb-pb-row two">
            <button className="ab-fac" disabled={!!busy} onClick={() => run("s50", () => call("market.paper.sell", { id: held.id, pct: 50 }), `Sold half of $${symbol} on paper.`)}>{busy === "s50" ? "…" : "Sell half"}</button>
            <button className="ab-sign" disabled={!!busy} onClick={() => run("s100", () => call("market.paper.sell", { id: held.id, pct: 100 }), `Closed $${symbol} on paper.`)}>{busy === "s100" ? "…" : "Sell all"}</button>
          </div>
        </>
      ) : (
        <div className="rb-pb-row">
          {CHIPS.map((c) => <button key={c} className="ab-sign" disabled={!!busy} onClick={() => run("b" + c, () => call("market.paper.buy", { chain, mint, usd: c }), `Bought $${c} of $${symbol} on paper.`)}>{busy === "b" + c ? "…" : "$" + c}</button>)}
        </div>
      )}
      {msg ? <div className={"rb-msg " + (msg.bad ? "neg" : "pos")}>{msg.t}</div> : null}
    </div>
  );
}

function PaperList({ chain, onPick }: { chain: MarketChainId; onPick: (c: MarketCoin) => void }) {
  const { acct, pos } = usePaper(chain);
  const info = marketInfo(chain);
  const a = acct.data;
  const xs = pos.data ?? [];
  return (
    <div className="rb-list rb-paper">
      <div className="rb-acct">
        <Pass route={<div className="bp-row">
          <PassField k="Equity">{a ? f.usd(a.equityUsd, 2) : f.DASH}</PassField>
          <PassField k="Cash">{a ? f.usd(a.cashUsd, 2) : f.DASH}</PassField>
          <PassField k="Start">{a ? f.usd(a.startUsd, 0) : f.DASH}</PassField>
          <PassField k="Trades">{a ? `${a.trades} · ${a.wins}W ${a.losses}L` : f.DASH}</PassField>
        </div>} stub={<><ChainChip chain={chain} /><span className="rb-acct-s">Paper dollars on {info.name}</span></>} />
      </div>
      {xs.length ? (
        <div className="scroll">
          {xs.map((p) => (
            <div key={p.id} className={"rb-prow" + (p.status === "closed" ? " closed" : "")} onClick={() => onPick({ mint: p.mint, chain: p.chain, symbol: p.symbol, name: p.name, image: p.image } as MarketCoin)} data-aether-target={"position:" + p.id}>
              <TokenGlyph mint={p.mint} symbol={p.symbol} image={U(p.image)} size={20} />
              <Flap text={(p.symbol || "?").slice(0, 10).toUpperCase()} tone="sym" />
              <span className={"rb-st " + (p.status === "open" ? "open" : "")}>{p.status === "open" ? "Open" : "Closed"}</span>
              <span className="rb-src" title={`last relay price ${f.ago(p.lastPricedAt)} ago${p.stale ? " (relay not answering)" : ""}`}>relay{p.stale ? " · stale" : ""}</span>
              <span className="grow" />
              <span className="num dim">{f.usd(p.costUsd, 2)} in</span>
              <span className="num">{f.usd(p.status === "open" ? p.valueUsd : p.realizedUsd, 2)}</span>
              <span className={"num " + f.tone(p.pnlPct)} style={{ width: 64, textAlign: "right", fontWeight: 700 }}>{f.spct(p.pnlPct)}</span>
            </div>
          ))}
        </div>
      ) : <Empty title="No paper trades on this chain yet">Pick a coin from the list and tap an amount. Fills use the relay's price with pool impact and a 1% cost.</Empty>}
      <div className="rb-foot dim">Relay-priced: each fill uses the price the relay had a few seconds earlier. Real fills on this chain would differ.</div>
    </div>
  );
}

/**
 * The Feed's chain picker: the shared dropdown of all 15 chains (Elysium first), with what
 * each one gives here: a direct feed, the relay's lists with paper, or coin pages only.
 */
export function ChainPicker({ view, onPick, trade, watchOther }: { view: MarketChainId; onPick: (c: MarketChainId) => void; trade?: string; watchOther?: boolean }) {
  const q = useRpc<import("../../types/desktop.ts").MarketChain[]>("market.chains", {});
  const list = q.data?.length ? q.data : MARKET_CHAINS;
  const note = (c: (typeof list)[number]) => ({ text: c.direct ? (c.id === trade ? "trading · direct" : watchOther ? "watching · direct" : "direct feed") : c.paper ? "relay · paper" : c.rank ? "relay · watch" : "coin pages" });
  return <span data-aether-target="btn:board-chain"><SharedPicker value={view} onChange={onPick} chains={list} note={note} size="sm" align="right" /></span>;
}
