/**
 * Launch.tsx: Elysium first, then every other chain from the one dropdown of 15. Coins on the
 * Aether contracts (Elysium, and later the other EVM chains) launch on aether-app.xyz, not from
 * this app: that side is a charter with the fee split and the 16 launch types as a list, each
 * opening /launch?chain=<id>&type=<id> in the browser. Solana is cooking from this Mac on Pump.fun:
 *   top        the cooking switch, dry run or armed (ARM LAUNCH), today's budget, what is missing, panic
 *   New        the launch form, by hand or filled from a post (open("launch", { post })): name, ticker,
 *              description, picture, links, launchpad, first buy, bundle, exit plan, the model's reason,
 *              the copy check and the cost preview. Everything stays editable until it is launched.
 *   Proposals  the agent's ask-first launches: approve or skip before they expire
 *   Launches   the ledger, with a detail view (refresh, claim fees, sweep, the dry-run preview)
 * While not armed every launch is a dry run that sends nothing.
 * Wording rules: every amount is in the chosen chain's own coin; the fee split is 50 / 30 / 20;
 * the anti-sniper window is described by its rate only.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { CookSettings, CookStatus, CostPreview, Launch as LaunchT, LaunchDraft, LaunchProposal, VaultStatus, BundleRoute, LaunchDex } from "../../../../shared/contract.ts";
import type { LaunchInfo, LaunchStatus, MarketChainId } from "../../types/desktop.ts";
import { call, on, errMsg } from "../lib/bridge.ts";
import { useRpc, useHas } from "../lib/query.ts";
import * as f from "../lib/fmt.ts";
import { imgSrc, openUrl, hostOf } from "../lib/media.ts";
import { DEX_NAME, ROUTE_NAME } from "../lib/words.ts";
import { Gate, Switch, Seg, Empty, Copy, Gauge, TokenGlyph, useNow, Star, StarRule } from "../ui/kit.tsx";
import { TypedConfirm, Confirm2, MoneyState, Note } from "../ui/Guard.tsx";
import { ExitPlan, exitLine } from "../ui/ExitPlan.tsx";
import { Icon } from "../ui/icons.tsx";
import { TitleSlot, useWin } from "../os/Window.tsx";
import { open } from "../os/wm.ts";
import { GateChip, Arrow, Pass, PassField } from "./board.tsx";
import { ChainPicker, Glass } from "../ui/ChainTag.tsx";
import { MARKET_CHAINS, DEFAULT_CHAIN, isMarketChain, marketInfo, launchStatusOf, LAUNCH_LABEL, coinOf } from "../lib/market.ts";
import "./launch.css";

type Tab = "new" | "proposals" | "launches";
const STATUS: Record<LaunchT["status"], [string, string]> = { pending: ["sending", "cau"], sent: ["sent, check", "cau"], live: ["live", "pos"], failed: ["failed", "neg"], dry_run: ["dry run", "solid"] };
/** Bundle routes as the UI names them (no data-provider names). */
const ROUTE_LABEL: Record<string, string> = { ...ROUTE_NAME, gmgn: "Trading-key wallets" };
const MIME = ["image/png", "image/jpeg", "image/gif", "image/webp"];

/**
 * The 16 launch types of the Aether contracts, in contract order (one list with the contracts,
 * server and site): id, name in the UI, where the coin's 50% goes.
 */
const TYPES: [string, string, string][] = [
  ["creator", "Creator", "Straight to the creator's wallet."],
  ["team", "Team split", "Split across 2 to 10 wallets by share."],
  ["treasury", "Treasury", "To one treasury wallet you name, multisig welcome."],
  ["holders", "Holders", "A pot paid to every real holder, pro rata."],
  ["buyback", "Buyback & burn", "A pot that buys the coin back and burns it."],
  ["burn", "Auto-burn", "The coin side of the fee is burned at once."],
  ["liquidity", "Liquidity", "A pot added back to the coin's liquidity."],
  ["cashback", "Cashback", "Traders claim it back by volume."],
  ["top10", "Top 10 holders", "A pot shared by the ten largest real holders."],
  ["cause", "Cause", "One wallet from a fixed list of causes, paid in public."],
  ["person", "X or GitHub account", "Held for that account until its owner signs in on Aether and claims."],
  ["repo", "GitHub repo", "Halved: the creator, and the repo's contributors."],
  ["fork", "Fork", "Halved: the creator, and buying a parent coin back to burn it."],
  ["bagwork", "Bag Work", "A pot for the X accounts that post about the coin best."],
  ["jackpot", "Jackpot", "Each round one random real holder, weighted by balance, wins the pot."],
  ["crosschain", "Cross-chain", "Sent to an address on another chain you set at launch; bridged only when it costs 3% or less, or claimed here at any time."],
];
const TIERS = ["1.25", "2.25", "3.25", "4.25", "5.75"];
const SITE = "https://aether-app.xyz/launch";
const HOT_LABEL = "Aether hot wallet: services and the AETHER buyback and burn";

export default function Launch() {
  const win = useWin();
  const solFirst = !!(win.params.post || win.params.tab || win.params.chain === "sol");
  const asked = isMarketChain(win.params.chain) ? (win.params.chain as MarketChainId) : null;
  const [chain, setChain] = useState<MarketChainId>(solFirst ? "sol" : asked ?? DEFAULT_CHAIN);
  useEffect(() => { if (win.params.post || win.params.tab) setChain("sol"); else if (asked) setChain(asked); }, [win.params.post, win.params.tab, win.params.at, asked]);
  const ok = useHas("cook.status", "cook.draft");
  const li = useRpc<LaunchInfo>("market.launch.info", {});
  const statusOf = (id: MarketChainId): LaunchStatus => li.data?.venues.find((v) => v.chain === id)?.status ?? launchStatusOf(marketInfo(id));
  const note = (c: { id: MarketChainId }) => { const st = statusOf(c.id); return { text: (li.data?.venues.find((v) => v.chain === c.id)?.label) ?? LAUNCH_LABEL[st], tone: st === "live" ? "live" as const : st === "deploying" ? "deploying" as const : undefined }; };
  const st = statusOf(chain);
  return (
    <div className="lc col" style={{ flex: 1 }}>
      <div className="lc-route">
        <span className="lc-route-k">Launch on</span>
        <ChainPicker value={chain} onChange={setChain} chains={MARKET_CHAINS} note={note} label="Launch chain" />
        <span className={"lc-st " + st}><Star size={8} />{note({ id: chain }).text}</span>
        <span className="lc-route-n">{chain === "sol" ? "Pump.fun, from this Mac" : st === "none" ? "Trading only" : "On the Aether contracts, from aether-app.xyz"}</span>
      </div>
      {chain === "sol" ? (
        <Gate ok={ok} module="Cooking" methods={["cook.status", "cook.draft", "cook.launch", "cook.launches"]}>
          <Body />
        </Gate>
      ) : <SiteLaunch chain={chain} status={st} info={li.data} />}
    </div>
  );
}

/** The fee split as a charter: one trade tax, three shares. The same on every chain, fixed in the contracts. */
function FeeCharter({ coin, info }: { coin: string; info?: LaunchInfo }) {
  const fs = info?.feeSplit ?? { coinBps: 5000, platformBps: 3000, hotBps: 2000 };
  const pct = (bps: number) => bps / 100 + "%";
  return (
    <div className="lc-fees">
      <div className="lc-fees-h"><span className="display rubric">Where the trade tax goes</span><span className="dim">the same on every chain, fixed in the contracts</span></div>
      <div className="lc-split">
        <div className="lc-share coin"><span className="lc-share-p">{pct(fs.coinBps)}</span><span className="lc-share-t">The coin's launch type</span><span className="lc-share-s">Whatever the type below says</span></div>
        <div className="lc-share"><span className="lc-share-p">{pct(fs.platformBps)}</span><span className="lc-share-t">Platform</span><span className="lc-share-s">Runs Aether</span></div>
        <div className="lc-share"><span className="lc-share-p">{pct(fs.hotBps)}</span><span className="lc-share-t">Aether hot wallet</span><span className="lc-share-s">{(info?.hotWalletLabel ?? HOT_LABEL).replace(/^Aether hot wallet:\s*/, "").replace(/^./, (c) => c.toUpperCase())}</span></div>
      </div>
      <div className="lc-bar" aria-hidden><i style={{ flex: fs.coinBps }} className="coin" /><i style={{ flex: fs.platformBps }} /><i style={{ flex: fs.hotBps }} className="hot" /></div>
      <div className="lc-fees-n">
        The tax is picked at launch and locked: {TIERS.map((t) => t + "%").join(" · ")}. Trades are paid in {coin}.
        For the first 15 seconds a buyer pays a higher anti-sniper rate that steps down to the tax; the buy panel shows the rate at that moment.
      </div>
    </div>
  );
}

/** A chain on the Aether contracts: the app does not launch on chain. The site does; this is the way there. */
function SiteLaunch({ chain, status, info }: { chain: MarketChainId; status: LaunchStatus; info?: LaunchInfo }) {
  const [note, setNote] = useState<string | null>(null);
  const c = marketInfo(chain);
  const coin = coinOf(chain);
  const live = status === "live";
  const url = (type?: string) => SITE + "?chain=" + chain + (type ? "&type=" + type : "");
  const go = async (u: string) => {
    const r = await openUrl(u);
    setNote(r === "copied" ? "The link is copied. Paste it in your browser." : r === "bad" ? "That link could not be opened." : null);
  };
  if (status === "none") {
    return (
      <div className="lc-site scroll">
        <Empty title="Trading only" icon="launch">{c.name} has no launches on Aether. Its coins can be watched and traded from the Feed.</Empty>
      </div>
    );
  }
  const types = info?.types?.length ? info.types.map((t) => TYPES.find((x) => x[0] === t.id) ?? [t.id, t.name, ""]) : TYPES;
  return (
    <div className="lc-site scroll">
      <div className={"lc-hero" + (live ? "" : " soon")}>
        <div className="lc-hero-l">
          <div className="row" style={{ gap: 8 }}><Glass chain={chain} size="lg" /><span className="display lg rubric">Launch on {c.name}</span></div>
          <p className="lc-hero-s">
            {live ? <>Coins on {c.name} launch from aether-app.xyz on the Aether contracts, not from this Mac. Pick a launch type below: it decides where the coin's half of the trade tax goes. You pay in {coin}.</>
              : status === "deploying" ? <>The Aether contracts on {c.name} are being deployed. When they are, coins launch from aether-app.xyz and you pay in {coin}. The launch types and the fee split below are what you will get.</>
              : <>Coming soon on {c.name}. Coins will launch from aether-app.xyz on the Aether contracts, paid in {coin}. The launch types and the fee split below are the same as on every chain.</>}
          </p>
        </div>
        {live ? <button className="ab-sign lg" onClick={() => void go(url())} data-aether-target="btn:launch:site">Open the launch page<Arrow size={16} dir="r" /></button>
          : <span className="lc-soon">{status === "deploying" ? "Being deployed" : "Coming soon"}</span>}
      </div>
      {note ? <div className="lc-note">{note}</div> : null}
      <FeeCharter coin={coin} info={info} />
      <StarRule className="lc-rule" />
      <div className="lc-rt">
        <span className="display rubric">The {types.length} launch types</span>
        <span className="lc-rt-n">{live ? "each one opens the launch page with that type picked" : "shown for reference until " + c.name + " is live"}</span>
      </div>
      <div className="lc-routes">
        {types.map(([id, name, fee], i) => (
          <button key={id} className={"lc-r" + (id === "crosschain" ? " new" : "")} disabled={!live} onClick={() => void go(url(id))} title={live ? url(id) : "Coming soon on " + c.name} data-aether-target={"launch:type:" + id}>
            <GateChip code={String(i)} />
            <span className="lc-r-n">{name}</span>
            <span className="lc-r-f">{fee}</span>
            {live ? <Arrow size={14} dir="r" /> : null}
          </button>
        ))}
      </div>
    </div>
  );
}

function Body() {
  const win = useWin();
  const st = useRpc<CookStatus>("cook.status", {}, { refreshMs: 20_000 });
  const { set } = st;
  const [tab, setTab] = useState<Tab>(win.params.post ? "new" : (win.params.tab as Tab) || "new");
  useEffect(() => on("cook.status", (x) => set(x)), [set]);
  useEffect(() => { if (win.params.post) setTab("new"); else if (win.params.tab) setTab(win.params.tab as Tab); }, [win.params.post, win.params.at, win.params.tab]);
  const s = st.data;
  if (!s) return <div className="empty"><span className="cap">{st.error ? st.error.message : "Loading"}</span></div>;
  return (
    <div className="col" style={{ flex: 1, minHeight: 0 }}>
      <TitleSlot><span className="grow" /><MoneyState armed={s.armed} exercised={s.exercised.gmgn || s.exercised.seedBundle} what="launches" /></TitleSlot>
      <Top s={s} />
      <div className="e2-tabs">
        <button className={tab === "new" ? "on" : ""} onClick={() => setTab("new")}>New launch</button>
        <button className={tab === "proposals" ? "on" : ""} onClick={() => setTab("proposals")}>Proposals{s.proposals ? <span className="n hot">{s.proposals}</span> : null}</button>
        <button className={tab === "launches" ? "on" : ""} onClick={() => setTab("launches")}>Launches</button>
      </div>
      <div className="lc-body">
        <div style={{ display: tab === "new" ? "contents" : "none" }}><NewTab s={s} onLaunched={() => setTab("launches")} /></div>
        {tab === "proposals" ? <ProposalsTab s={s} /> : null}
        {tab === "launches" ? <LaunchesTab /> : null}
      </div>
    </div>
  );
}

/* ── the switch, arming, budget, panic ────────────────────────────── */
function Top({ s }: { s: CookStatus }) {
  const settings = useRpc<CookSettings>("cook.settings.get", {}, { deps: [s.enabled, s.agentLaunch] });
  const [arming, setArming] = useState(false);
  const [panic, setPanic] = useState(false);
  const [msg, setMsg] = useState<{ t: string; bad?: boolean } | null>(null);
  const b = settings.data?.budgets;
  const run = async (fn: () => Promise<unknown>) => { setMsg(null); try { await fn(); } catch (e) { setMsg({ t: errMsg(e), bad: true }); } };
  return (
    <>
      <div className="lc-top">
        <div className="lc-cook">
          <Switch on={s.enabled} onChange={(v) => run(() => call("cook.settings.set", { patch: { enabled: v } }))} />
          <div>
            <div className="lc-k">Cooking {s.enabled ? "on" : "off"}</div>
            <div className="lc-h">{s.enabled ? (s.agentLaunch === "off" ? "You can launch. The agent does not." : s.agentLaunch === "ask" ? "You can launch. The agent asks you first." : "You can launch. The agent launches on its own, inside your limits.") : "Nobody can launch."}</div>
          </div>
        </div>
        <div className="lc-arm">
          {s.armed ? (
            <><span className="chip neg">real launches</span><button className="btn sm" onClick={() => run(() => call("cook.arm", { on: false }))}>Turn off</button></>
          ) : (
            <><span className="chip solid">dry run</span><button className="btn sm danger" onClick={() => { setArming(true); setMsg(null); }} data-aether-target="btn:cook:arm">Arm…</button></>
          )}
        </div>
        <div className="lc-budget" title="Real launches today against your daily limits. Dry runs do not count.">
          <div className="row" style={{ gap: 6 }}><span className="cap sm">Today</span><span className="num">{s.today.launches}{b ? ` of ${b.launchesPerDay}` : ""}</span><span className="dim">launches</span><span className="num">{f.sol(s.today.sol, 2)}{b ? ` of ${f.sol(b.solPerDay, 2)}` : ""}</span><span className="dim">SOL</span></div>
          {b ? <Gauge value={s.today.sol} max={Math.max(0.0001, b.solPerDay)} tone={s.today.solLeft <= 0 ? "neg" : "cau"} /> : null}
        </div>
        <span className="grow" />
        <button className="btn danger lc-panic" onClick={() => { setPanic(true); setMsg(null); }} data-aether-target="btn:cook:panic"><Icon name="stop" size={10} />Panic</button>
      </div>
      {s.ready.missing.length ? (
        <div className="e2-banner cau">
          <Icon name="warn" size={13} />
          <span className="grow">{s.ready.missing.join(" ")}</span>
          {!s.ready.gmgnKeys || !s.ready.model ? <button className="btn sm" onClick={() => open("keys")}>Keys</button> : null}
          {!s.ready.wallet ? <button className="btn sm" onClick={() => open("vault", { tab: "wallets" })}>Vault</button> : null}
          {!s.ready.exitPlan ? <button className="btn sm" onClick={() => open("settings", { ns: "@launching" })}>Settings</button> : null}
        </div>
      ) : null}
      {arming && !s.armed ? (
        <div className="lc-strip">
          <TypedConfirm phrase="ARM LAUNCH" title="Turn on real launches" action="Arm real launches" onCancel={() => setArming(false)}
            onConfirm={async () => { await call("cook.arm", { on: true, confirm: "ARM LAUNCH" }); setArming(false); }}>
            Launches from this Mac, from your phone and by the agent (inside your limits) will create real coins and spend real SOL from {s.wallet ? <>the trading wallet <span className="mono">{f.short(s.wallet, 4)}</span></> : "the trading wallet"} or your vault wallets. {!s.exercised.gmgn && !s.exercised.seedBundle ? "No real launch has run on this Mac yet." : ""} You can turn it off again with one click.
          </TypedConfirm>
        </div>
      ) : null}
      {panic ? (
        <div className="lc-strip">
          <Confirm2 question={<><b>Stop everything?</b> Cooking and agent launching go off, the trader stops, and every open position and launched coin is sold.</>} yes="Stop everything"
            onYes={async () => { const r = await call("cook.panic", {}); setPanic(false); setMsg({ t: `Stopped. ${r.closed} position${r.closed === 1 ? "" : "s"} closed, ${r.sold} launched coin${r.sold === 1 ? "" : "s"} sold.${r.errors.length ? " Problems: " + r.errors.join("; ") : ""}`, bad: r.errors.length > 0 }); }}
            onNo={() => setPanic(false)} />
        </div>
      ) : null}
      {msg ? <div className="lc-strip"><Note tone={msg.bad ? "neg" : "pos"} icon>{msg.t}</Note></div> : null}
    </>
  );
}

/* ── new launch ───────────────────────────────────────────────────── */
function NewTab({ s, onLaunched }: { s: CookStatus; onLaunched: () => void }) {
  const win = useWin();
  const [draft, setDraft] = useState<LaunchDraft | null>(null);
  const [loading, setLoading] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [result, setResult] = useState<LaunchT | null>(null);
  const handled = useRef("");
  const drafts = useRpc<LaunchDraft[]>("cook.drafts", { limit: 10 }, { deps: [draft?.id, result?.id] });
  const make = useCallback(async (p: { postId?: string }) => {
    setLoading(p.postId ? "Filling the form from the post…" : "Starting a new launch…"); setErr(null); setResult(null);
    try { setDraft(await call("cook.draft", { ...p, by: "owner" })); } catch (e) { setErr(errMsg(e)); } finally { setLoading(null); }
  }, []);
  useEffect(() => {
    const post = win.params.post as string | undefined;
    if (!post) return;
    const key = post + ":" + (win.params.at ?? "");
    if (handled.current === key) return;
    handled.current = key;
    void make({ postId: post });
  }, [win.params.post, win.params.at, make]);
  useEffect(() => on("cook.draft", (d) => setDraft((cur) => (cur && cur.id === d.id ? (d.status === "draft" ? d : null) : cur))), []);

  if (loading) return <div className="empty"><span className="lc-spin" /><span className="cap">{loading}</span></div>;
  if (result) return <Result l={result} onAgain={() => setResult(null)} onLedger={onLaunched} />;
  if (!draft) {
    const open_ = (drafts.data ?? []).filter((d) => d.status === "draft");
    return (
      <div className="lc-start scroll">
        {err ? <div style={{ marginBottom: 10 }}><Note tone="neg" icon>{err}</Note></div> : null}
        <div className="lc-startc">
          <div className="lc-k">Make a coin on Solana</div>
          <p className="e2-p">Fill in a name, a ticker and a picture, pick a launchpad and the first buy. {s.armed ? "Real launches are on." : "While launches are not armed this is a dry run: everything is checked and nothing is sent."}</p>
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <button className="ab-sign" onClick={() => make({})} data-aether-target="btn:cook:new">Start a launch<Arrow size={13} dir="r" /></button>
            <button className="ab-fac" onClick={() => open("x")}><Icon name="x" size={11} />From a post in X</button>
          </div>
          <div className="e2-fine" style={{ marginTop: 8 }}>Under any post in the X app, Launch fills this form: name and ticker from the model, the post's picture, the post as the X link and its website.</div>
        </div>
        {open_.length ? (
          <div className="lc-startc">
            <div className="cap" style={{ marginBottom: 6 }}>Unfinished</div>
            {open_.map((d) => (
              <div key={d.id} className="lc-dr" onClick={() => { setDraft(d); setErr(null); }}>
                <Pic d={d} size={28} />
                <div className="grow" style={{ minWidth: 0 }}><div className="ellipsis"><b>{d.symbol ? "$" + d.symbol : "No ticker"}</b> <span className="dim">{d.name || "No name"}</span></div><div className="e2-fine ellipsis">{d.post ? "from @" + d.post.handle : "by hand"} · {f.ago(d.at)} ago</div></div>
                <Icon name="chevron" size={12} className="mute" />
              </div>
            ))}
          </div>
        ) : null}
      </div>
    );
  }
  return <Form key={draft.id} s={s} draft={draft} setDraft={setDraft} onDone={(l) => { setDraft(null); setResult(l); }} onClose={() => { setDraft(null); setErr(null); }} />;
}

/** Local previews of pictures picked this session (the daemon keeps the file; the screen cannot read its folder). */
const localPics = new Map<string, string>();

function Pic({ d, size = 160, url }: { d?: LaunchDraft; size?: number; url?: string }) {
  const src = (d && localPics.get(d.id)) || imgSrc(url ?? d?.image?.url);
  const [bad, setBad] = useState(false);
  useEffect(() => setBad(false), [src]);
  if (src && !bad) return <img className="lc-img" src={src} width={size} height={size} style={{ width: size, height: size }} alt="" onError={() => setBad(true)} draggable={false} />;
  return (
    <div className="lc-img none" style={{ width: size, height: size }}>
      {d?.image ? <><Icon name="file" size={size > 60 ? 18 : 12} />{size > 60 ? <span>Your picture{d.image.bytes ? ` · ${Math.round(d.image.bytes / 1024)} KB` : ""}</span> : null}</> : <><Icon name="plus" size={size > 60 ? 18 : 12} />{size > 60 ? <span>No picture</span> : null}</>}
    </div>
  );
}

function Form({ s, draft, setDraft, onDone, onClose }: { s: CookStatus; draft: LaunchDraft; setDraft: (d: LaunchDraft) => void; onDone: (l: LaunchT) => void; onClose: () => void }) {
  const settings = useRpc<CookSettings>("cook.settings.get", {});
  const hasVault = useHas("vault.status") === true;
  const vq = useRpc<VaultStatus>("vault.status", {}, { enabled: hasVault });
  const vset = vq.set;
  useEffect(() => on("vault.status", (v) => vset(v)), [vset]);
  const [cost, setCost] = useState<CostPreview | null>(null);
  const [t, setT] = useState(() => texts(draft));
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState<"launch" | "discard" | null>(null);
  const [drop, setDrop] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const reloadCost = useCallback(async () => { try { setCost(await call("cook.cost", { id: draft.id })); } catch { setCost(null); } }, [draft.id]);
  useEffect(() => { void reloadCost(); }, [reloadCost, draft.buySol, draft.bundle, draft.dex]);
  const focusKey = useRef<string | null>(null);
  // the daemon's copy wins, except for the field the person is typing in
  useEffect(() => { setT((cur) => ({ ...texts(draft), ...Object.fromEntries(Object.entries(cur).filter(([k]) => focusKey.current === k)) })); }, [draft]);

  const update = async (patch: Partial<LaunchDraft>) => {
    setErr(null);
    try { setDraft(await call("cook.draft.update", { id: draft.id, patch: patch as never })); } catch (e) { setErr(errMsg(e)); setT(texts(draft)); }
  };
  const blur = (k: keyof ReturnType<typeof texts>) => {
    focusKey.current = null;
    const v = t[k].trim();
    if (k === "buySol" || k === "buySolEach") {
      const n = Number(v);
      if (!(n >= 0) || v === "") { setT(texts(draft)); return; }
      if (k === "buySol" && n !== draft.buySol) void update({ buySol: n });
      if (k === "buySolEach" && n !== draft.bundle.buySolEach) void update({ bundle: { ...draft.bundle, buySolEach: n } });
      return;
    }
    const cur = (draft[k as "name"] ?? "") as string;
    if (v !== cur) void update({ [k]: v } as Partial<LaunchDraft>);
  };
  const field = (k: keyof ReturnType<typeof texts>) => ({
    value: t[k], onFocus: () => { focusKey.current = k; }, onBlur: () => blur(k),
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setT((x) => ({ ...x, [k]: k === "symbol" ? e.target.value.replace(/^\$/, "").toUpperCase().replace(/[^A-Z0-9]/g, "") : k === "buySol" || k === "buySolEach" ? e.target.value.replace(/[^0-9.]/g, "") : e.target.value })),
    onKeyDown: (e: React.KeyboardEvent) => { if (e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT") (e.target as HTMLInputElement).blur(); },
  });

  const pick = async (fl: File | undefined) => {
    if (!fl) return;
    setErr(null);
    if (!MIME.includes(fl.type)) { setErr("Use a PNG, JPEG, GIF or WebP picture."); return; }
    if (fl.size > 2 * 1024 * 1024) { setErr("That picture is over 2 MB. Pick a smaller one."); return; }
    const url = await new Promise<string>((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.onerror = () => rej(r.error); r.readAsDataURL(fl); });
    try { const d = await call("cook.draft.image", { id: draft.id, base64: url.split(",")[1], mime: fl.type }); localPics.set(draft.id, url); setDraft(d); } catch (e) { setErr(errMsg(e)); }
  };
  const removePic = async () => { setErr(null); try { localPics.delete(draft.id); setDraft(await call("cook.draft.image", { id: draft.id })); } catch (e) { setErr(errMsg(e)); } };

  const launch = async () => {
    setBusy(true); setErr(null);
    try { const l = await call("cook.launch", { id: draft.id }); localPics.delete(draft.id); onDone(l); } catch (e) { setErr(errMsg(e)); setAsk(null); } finally { setBusy(false); }
  };
  const discard = async () => { await call("cook.draft.discard", { id: draft.id }); localPics.delete(draft.id); onClose(); };

  const cfg = settings.data;
  const vaultWs = vq.data?.wallets ?? [];
  const route = draft.bundle.route;
  const setRoute = (r: BundleRoute) => update({ bundle: { ...draft.bundle, route: r, wallets: r === "seed" ? vaultWs.filter((w) => w.active).map((w) => w.address) : r === "gmgn" ? cfg?.bundle.gmgnWallets ?? [] : [] } });
  const toggleW = (a: string) => update({ bundle: { ...draft.bundle, wallets: draft.bundle.wallets.includes(a) ? draft.bundle.wallets.filter((x) => x !== a) : [...draft.bundle.wallets, a] } });
  const blockers = [!s.enabled && "Cooking is off. Turn it on at the top.", !draft.name.trim() && "Add a name.", !draft.symbol.trim() && "Add a ticker.", !draft.image && "Add a picture."].filter(Boolean) as string[];
  const overMax = cfg && draft.buySol > cfg.budgets.maxBuySol;
  const cc = draft.copies;
  return (
    <div className="lc-form" data-aether-busy="" data-aether-target={"launch:draft:" + draft.id}>
      <div className="lc-left scroll">
        {draft.post ? (
          <div className="lc-post">
            <div className="row" style={{ gap: 6 }}><Icon name="x" size={11} className="mute" /><span className="cap sm">From</span><b className="sel">@{draft.post.handle}</b><span className="grow" />{draft.post.url ? <button className="btn sm ghost" onClick={() => openUrl(draft.post!.url)}>View post</button> : null}</div>
            <div className="lc-quote sel">{draft.post.text}</div>
          </div>
        ) : null}
        <Group title="Coin">
          <div className="lc-2">
            <div className="e2-field"><label>Name<span className="grow" /><span className="num">{t.name.length}/32</span></label><input className="input" maxLength={32} {...field("name")} placeholder="Biscuit" /></div>
            <div className="e2-field"><label>Ticker<span className="grow" /><span className="num">{t.symbol.length}/10</span></label><div className="lc-tk"><span>$</span><input className="input mono" maxLength={10} {...field("symbol")} placeholder="BISCUIT" /></div></div>
          </div>
          {draft.why ? <div className="lc-why"><Icon name="brain" size={11} /><span><b>Why this name:</b> {draft.why}</span></div> : null}
          <div className="e2-field"><label>Description<span className="grow" /><span className="num">{t.description.length}</span></label><textarea className="input" rows={3} {...field("description")} placeholder="What the coin is about" /></div>
        </Group>
        <Group title="Links">
          <div className="e2-field"><label>X link</label><input className="input mono" {...field("twitter")} placeholder="https://x.com/…/status/…" spellCheck={false} /></div>
          <div className="lc-2">
            <div className="e2-field"><label>Website</label><input className="input mono" {...field("website")} placeholder="https://" spellCheck={false} /></div>
            <div className="e2-field"><label>Telegram</label><input className="input mono" {...field("telegram")} placeholder="https://t.me/…" spellCheck={false} /></div>
          </div>
        </Group>
        <Group title="Launch">
          <div className="lc-2">
            <div className="e2-field"><label>Launchpad</label><Seg value={draft.dex} options={s.dexes.map((d) => [d.id, d.name] as [LaunchDex, string])} onChange={(v) => update({ dex: v })} /></div>
            <div className="e2-field"><label>First buy{cfg ? <><span className="grow" /><span>limit {cfg.budgets.maxBuySol} SOL</span></> : null}</label><div className="row" style={{ gap: 4 }}><input className={"input mono" + (overMax ? " lc-bad" : "")} style={{ width: 90, textAlign: "right" }} {...field("buySol")} /><span className="e2-fine">SOL</span></div></div>
          </div>
          {overMax ? <Note tone="neg">The first buy is above your limit of {cfg!.budgets.maxBuySol} SOL per launch.</Note> : null}
        </Group>
        <Group title="Bundle">
          <Seg value={route} options={[["none", "None"], ["gmgn", "Trading-key wallets"], ["seed", "Vault wallets"]]} onChange={setRoute} />
          {route === "none" ? <div className="e2-fine">Only the creator's first buy.</div> : null}
          {route === "gmgn" ? (
            <>
              <div className="e2-fine">Extra wallets on your Solana trading key buy in the create call. They are set in Settings, Launching.</div>
              {draft.bundle.wallets.length ? <div className="lc-ws">{draft.bundle.wallets.map((a) => <span key={a} className="chip mono" title={a}>{f.short(a, 4)}</span>)}</div> : <Note tone="cau">No trading-key bundle wallets are set. <button className="btn sm" onClick={() => open("settings", { ns: "@launching" })}>Settings</button></Note>}
              <div className="row" style={{ gap: 6 }}><Switch on={draft.bundle.snipe} onChange={(v) => update({ bundle: { ...draft.bundle, snipe: v } })} /><span className="lc-sl">Buy in the same block as the create</span></div>
            </>
          ) : null}
          {route === "seed" ? (
            <>
              <div className="e2-fine">Created from your vault wallet; the bundle wallets you tick buy in the same block through a Jito bundle. Pump.fun only. Up to 4 wallets ride in the first bundle; more follow right after.</div>
              {draft.dex !== "pump" ? <Note tone="neg" icon>Vault wallets can launch on Pump.fun only. Pick Pump.fun above.</Note> : null}
              {!s.exercised.seedBundle ? <Note tone="cau" icon>This route has never been used with real money on this Mac.</Note> : null}
              <div className="lc-vws">
                {vaultWs.length ? vaultWs.map((w) => (
                  <label key={w.address} className={"lc-vw" + (w.active ? "" : " off")}>
                    <input type="checkbox" checked={draft.bundle.wallets.includes(w.address)} onChange={() => toggleW(w.address)} />
                    <span className="grow ellipsis">{w.label}{w.active ? "" : " (off)"}</span>
                    <span className="num mute">{f.sol(w.sol, 3)}</span>
                  </label>
                )) : <span className="e2-fine">No bundle wallets. Make some in the Vault app.</span>}
              </div>
            </>
          ) : null}
          {route !== "none" ? <div className="row" style={{ gap: 4 }}><span className="lc-sl">Each wallet buys</span><input className="input mono" style={{ width: 70, textAlign: "right" }} {...field("buySolEach")} /><span className="e2-fine">SOL</span></div> : null}
        </Group>
        <Group title="Exit plan" hint="Sells placed with the launch.">
          <ExitPlan rules={draft.exit} onChange={(exit) => update({ exit })} />
        </Group>
      </div>
      <div className="lc-right">
        <div className="lc-rs scroll">
        <div className={"lc-drop" + (drop ? " on" : "")} onDragOver={(e) => { e.preventDefault(); setDrop(true); }} onDragLeave={() => setDrop(false)} onDrop={(e) => { e.preventDefault(); setDrop(false); void pick(e.dataTransfer.files[0]); }}>
          <Pic d={draft} size={128} />
          <div className="row" style={{ gap: 4, marginTop: 6 }}>
            <button className="btn sm" onClick={() => file.current?.click()}>{draft.image ? "Replace" : "Add picture"}</button>
            {draft.image ? <button className="btn sm ghost" onClick={removePic}>Remove</button> : null}
          </div>
          <div className="e2-fine" style={{ textAlign: "center" }}>or drop a picture here. PNG, JPEG, GIF or WebP, up to 2 MB.</div>
          <input ref={file} type="file" accept={MIME.join(",")} style={{ display: "none" }} onChange={(e) => { void pick(e.target.files?.[0]); e.target.value = ""; }} />
        </div>
        <div className="lc-box">
          <div className="cap sm">Copy check</div>
          {cc ? (
            cc.count ? (
              <div className="lc-cc cau">
                <Icon name="warn" size={12} />
                <span>{cc.count} coin{cc.count === 1 ? "" : "s"} already use{cc.count === 1 ? "s" : ""} this ticker or post.{cc.firstAt ? ` The first was made ${f.ago(cc.firstAt)} ago.` : ""}{cfg?.copyCheck.enabled && cfg.copyCheck.blockAbove > 0 && cc.count >= cfg.copyCheck.blockAbove ? ` That is at or above your limit of ${cfg.copyCheck.blockAbove}: the agent would not launch it.` : ""}</span>
              </div>
            ) : <div className="lc-cc pos"><Icon name="check" size={12} /><span>No other coin uses this ticker or post.</span></div>
          ) : <div className="e2-fine">Checked when there is a ticker.</div>}
          {cc?.examples.length ? <div className="lc-ex">{cc.examples.slice(0, 3).map((x) => <div key={x.mint} className="row" style={{ gap: 6 }}><Copy text={x.mint}><span className="mono">{f.short(x.mint, 4)}</span></Copy><span className="ellipsis grow">{x.name}</span><span className="num mute">{f.kusd(x.mcapUsd)}</span></div>)}</div> : null}
        </div>
        <div className="lc-box">
          <div className="cap sm">Cost</div>
          {cost ? (
            <div className="kv lc-kv">
              <div className="k">First buy</div><div className="v">{f.sol(cost.buySol, 4)}</div>
              <div className="k">Bundle</div><div className="v">{f.sol(cost.bundleSol, 4)}</div>
              <div className="k">Fees</div><div className="v">{f.sol(cost.feesSol, 4)}</div>
              <div className="k" style={{ color: "var(--text2)" }}>Total</div><div className="v" style={{ fontWeight: 700 }}>{f.sol(cost.totalSol, 4)} SOL</div>
              {cost.walletSol !== undefined ? <><div className="k">{route === "seed" ? "Vault wallets have" : "Trading wallet has"}</div><div className={"v " + (cost.enough === false ? "neg" : "")}>{f.sol(cost.walletSol, 4)}</div></> : null}
            </div>
          ) : <div className="e2-fine">Working it out…</div>}
          {cost?.enough === false ? <Note tone="neg">Not enough SOL in the paying wallet for a real launch.</Note> : null}
        </div>
        </div>
        <div className="lc-go">
          <div className={"lc-mode " + (s.armed ? "real" : "")}>{s.armed ? <><Icon name="warn" size={12} />Real launch: creates the coin and spends SOL.</> : <><Icon name="eye" size={12} />Dry run: everything is checked, nothing is sent.</>}</div>
          {blockers.length ? <div className="e2-fine">{blockers.join(" ")}</div> : null}
          {err ? <Note tone="neg" icon>{err}</Note> : null}
          {ask === "launch" ? (
            <Confirm2 question={<>Launch <b>${draft.symbol}</b> on {DEX_NAME[draft.dex]} for real? About <b className="num">{f.sol(cost?.totalSol, 3)} SOL</b>.</>} yes="Launch now" onYes={launch} onNo={() => setAsk(null)} />
          ) : ask === "discard" ? (
            <Confirm2 tone="cau" question="Discard this launch form?" yes="Discard" onYes={discard} onNo={() => setAsk(null)} />
          ) : (
            <div className="row" style={{ gap: 6 }}>
              <button className={"ab-sign lc-launch" + (s.armed ? " neg" : "")} disabled={busy || blockers.length > 0 || !!overMax} onClick={() => (s.armed ? setAsk("launch") : launch())} data-aether-target="btn:cook:launch">
                <Arrow size={13} />{busy ? "Working…" : s.armed ? "Launch" : "Run a dry run"}
              </button>
              <span className="grow" />
              <button className="btn ghost sm" onClick={onClose} title="Keep it for later">Later</button>
              <button className="btn ghost sm" onClick={() => setAsk("discard")}><Icon name="trash" size={10} />Discard</button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

const texts = (d: LaunchDraft) => ({ name: d.name, symbol: d.symbol, description: d.description, twitter: d.twitter ?? "", website: d.website ?? "", telegram: d.telegram ?? "", buySol: String(d.buySol), buySolEach: String(d.bundle.buySolEach) });

function Group({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return <div className="lc-g"><div className="lc-gt"><span className="cap">{title}</span>{hint ? <span className="e2-fine">{hint}</span> : null}</div><div className="lc-gb">{children}</div></div>;
}

function Result({ l, onAgain, onLedger }: { l: LaunchT; onAgain: () => void; onLedger: () => void }) {
  return (
    <div className="scroll lc-start">
      <div className="lc-result">
        <Pass tone={l.dryRun ? undefined : l.status === "failed" ? "neg" : "pos"} route={<>
          <div className="row" style={{ gap: 10 }}>
            <Pic size={48} url={l.image} />
            <div style={{ minWidth: 0 }}>
              <div className="lc-res-s">${l.symbol}</div>
              <div className="dim ellipsis" style={{ fontSize: 12.5 }}>{l.name}</div>
            </div>
          </div>
          <div className="bp-row">
            <PassField k="Chain"><Glass chain="sol" /></PassField>
            <PassField k="Launchpad">{DEX_NAME[l.dex]}</PassField>
            <PassField k="Bundle">{ROUTE_LABEL[l.bundle.route]}</PassField>
          </div>
        </>} stub={<>
          <span className="lc-res-big">{l.dryRun ? "Dry run" : l.status === "pending" ? "Sending" : l.status === "failed" ? "Failed" : "Your coin is live"}</span>
          <span className={"chip " + STATUS[l.status][1]}>{STATUS[l.status][0]}</span>
        </>} />
        <p className="e2-p" style={{ marginTop: 12 }}>{l.dryRun ? "Dry run done. Everything was checked and nothing was sent. This is what would have gone out:" : l.status === "pending" ? "Sending. The ledger updates when the network confirms." : "Sent."}</p>
        {l.preview ? <pre className="e2-pre">{l.preview}</pre> : null}
        <div className="row" style={{ gap: 6, marginTop: 12 }}>
          <button className="ab-sign" onClick={onLedger}>See it in Launches<Arrow size={12} dir="r" /></button>
          <button className="ab-fac" onClick={onAgain}>Another launch</button>
        </div>
      </div>
    </div>
  );
}

/* ── proposals ────────────────────────────────────────────────────── */
function ProposalsTab({ s }: { s: CookStatus }) {
  const q = useRpc<LaunchProposal[]>("cook.proposals", { status: "all" });
  const [rows, setRows] = useState<LaunchProposal[]>([]);
  useEffect(() => { if (q.data) setRows(q.data); }, [q.data]);
  useEffect(() => on("cook.proposal", (p) => setRows((xs) => [p, ...xs.filter((x) => x.id !== p.id)].sort((a, b) => b.at - a.at))), []);
  const pending = rows.filter((p) => p.status === "pending");
  const done = rows.filter((p) => p.status !== "pending").slice(0, 12);
  return (
    <div className="scroll">
      <div className="e2-banner you"><Icon name="brain" size={13} /><span className="grow">{s.agentLaunch === "ask" ? "The agent asks before it launches. Its proposals wait here, and on your phone." : s.agentLaunch === "auto" ? "The agent launches on its own inside your limits, so it does not ask." : "The agent does not launch. Change that in Settings, Launching."}</span><button className="btn sm" onClick={() => open("settings", { ns: "@launching" })}>Settings</button></div>
      {pending.length ? pending.map((p) => <ProposalCard key={p.id} p={p} armed={s.armed} />) : <Empty title={q.loading ? "Loading" : "Nothing waiting"} icon="launch">When the agent finds a post worth a coin, its proposal shows here with the draft, the cost and its reason.</Empty>}
      {done.length ? (
        <>
          <div className="bar sub"><span className="cap">Answered</span></div>
          {done.map((p) => (
            <div key={p.id} className="trow">
              <div style={{ width: 90 }} className="num mute">{f.date(p.at)} {f.hhmm(p.at)}</div>
              <div className="grow ellipsis"><b>${p.draft.symbol}</b> <span className="dim">{p.draft.name}{p.draft.post ? " · @" + p.draft.post.handle : ""}</span></div>
              <div style={{ width: 90, textAlign: "right" }}><span className={"chip " + (p.status === "approved" ? "pos" : "solid")}>{p.status}</span></div>
            </div>
          ))}
        </>
      ) : null}
    </div>
  );
}

function ProposalCard({ p, armed }: { p: LaunchProposal; armed: boolean }) {
  const now = useNow(1000);
  const [ask, setAsk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const left = p.expiresAt - now;
  const d = p.draft;
  const decide = async (approve: boolean) => { setBusy(true); setErr(null); try { await call("cook.decide", { id: p.id, approve }); } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); setAsk(false); } };
  return (
    <div className="lc-prop" data-aether-target={"proposal:" + p.id} {...(ask ? { "data-aether-busy": "" } : {})}>
      <Pic d={d} size={84} />
      <div className="grow" style={{ minWidth: 0 }}>
        <div className="row" style={{ gap: 6 }}>
          <span className="lc-ps">${d.symbol}</span><span className="lc-pn ellipsis">{d.name}</span><span className="grow" />
          <span className={"lc-cd" + (left < 60_000 ? " low" : "")}>{left > 0 ? "expires " + f.countdown(left) : "expired"}</span>
        </div>
        {d.post ? <div className="lc-pq ellipsis2"><span className="dim">@{d.post.handle}:</span> {d.post.text}</div> : null}
        <div className="lc-pr"><Icon name="brain" size={11} /><span>{p.reason}</span></div>
        {d.why ? <div className="e2-fine">Name: {d.why}</div> : null}
        <div className="row lc-pm">
          <span className="chip solid">{DEX_NAME[d.dex]}</span>
          <span className="chip solid">{ROUTE_LABEL[d.bundle.route]}</span>
          <span className="num" style={{ fontSize: 11.5 }}>about {f.sol(p.cost.totalSol, 3)} SOL</span>
          {d.copies ? <span className={"chip " + (d.copies.count ? "cau" : "pos")}>{d.copies.count ? `${d.copies.count} copies` : "no copies"}</span> : null}
          <span className="e2-fine ellipsis">{d.exit.map(exitLine).join(", ")}</span>
        </div>
        {err ? <Note tone="neg" icon>{err}</Note> : null}
        {ask ? (
          <Confirm2 question={<>Launch <b>${d.symbol}</b> for real? About <b className="num">{f.sol(p.cost.totalSol, 3)} SOL</b>.</>} yes="Launch now" onYes={() => decide(true)} onNo={() => setAsk(false)} />
        ) : (
          <div className="row" style={{ gap: 6, marginTop: 6 }}>
            <button className={"btn " + (armed ? "danger" : "primary")} disabled={busy || left <= 0} onClick={() => (armed ? setAsk(true) : decide(true))} data-aether-target={"btn:proposal:approve:" + p.id}>{armed ? "Approve…" : "Approve (dry run)"}</button>
            <button className="btn" disabled={busy || left <= 0} onClick={() => decide(false)}>Skip</button>
            {d.post?.url ? <button className="btn ghost sm" onClick={() => openUrl(d.post!.url)}>View post</button> : null}
          </div>
        )}
      </div>
    </div>
  );
}

/* ── ledger ───────────────────────────────────────────────────────── */
function LaunchesTab() {
  const q = useRpc<LaunchT[]>("cook.launches", { limit: 100 });
  const [rows, setRows] = useState<LaunchT[]>([]);
  const [sel, setSel] = useState<string | null>(null);
  useEffect(() => { if (q.data) setRows(q.data); }, [q.data]);
  useEffect(() => on("cook.launch", (l) => setRows((xs) => { const i = xs.findIndex((x) => x.id === l.id); if (i >= 0) { const n = xs.slice(); n[i] = l; return n; } return [l, ...xs]; })), []);
  const cur = rows.find((x) => x.id === sel) ?? null;
  const tot = rows.filter((l) => !l.dryRun).reduce((a, l) => a + l.ledger.pnlSol, 0);
  if (!rows.length) return <Empty title={q.loading ? "Loading" : "No launches yet"} icon="launch">Launches and dry runs show here with what they cost and what came back.</Empty>;
  return (
    <div className="split">
      <div className="pane grow">
        <div className="bar sub"><span className="cap">Ledger</span><span className="num mute">{rows.length}</span><span className="grow" /><span className="dim" style={{ fontSize: 11 }}>real P&amp;L</span><span className={"num " + f.tone(tot)} style={{ fontSize: 12 }}>{f.ssol(tot, 3)}</span></div>
        <div className="thead">
          <div style={{ flex: "1 1 120px" }}>Coin</div><div style={{ width: 70 }}>When</div><div style={{ width: 62 }}>By</div>{!cur ? <div style={{ width: 96 }}>Route</div> : null}
          <div style={{ width: 54, textAlign: "right" }}>Spent</div>{!cur ? <><div style={{ width: 54, textAlign: "right" }}>Sold</div><div style={{ width: 50, textAlign: "right" }}>Fees</div><div style={{ width: 50, textAlign: "right" }}>Held</div></> : null}
          <div style={{ width: 60, textAlign: "right" }}>P&amp;L</div><div style={{ width: 74, textAlign: "right" }}>Status</div>
        </div>
        <div className="scroll">
          {rows.map((l) => {
            const [w, tone] = STATUS[l.status];
            return (
              <div key={l.id} className={"trow click" + (sel === l.id ? " sel" : "") + (l.dryRun ? " lc-dry" : "")} onClick={() => setSel(sel === l.id ? null : l.id)} data-aether-target={"launch:" + l.id}>
                <div style={{ flex: "1 1 120px", display: "flex", gap: 6, alignItems: "center", minWidth: 0 }}>{l.mint ? <TokenGlyph mint={l.mint} size={16} image={l.image && l.image.startsWith("https://") ? l.image : undefined} /> : <span style={{ width: 16 }} />}<b>${l.symbol}</b><span className="dim ellipsis">{l.name}</span></div>
                <div style={{ width: 70 }} className="num mute">{f.ago(l.at)} ago</div>
                <div style={{ width: 62 }} className={l.by === "agent" ? "agent" : ""}>{l.by === "agent" ? "agent" : l.via === "remote" ? "phone" : "you"}</div>
                {!cur ? <div style={{ width: 96 }} className="dim">{DEX_NAME[l.dex]}{l.bundle.route !== "none" ? " · " + (l.bundle.route === "seed" ? "vault" : "trading key") : ""}</div> : null}
                <div style={{ width: 54, textAlign: "right" }} className="num">{f.sol(l.ledger.spentSol, 2)}</div>
                {!cur ? <><div style={{ width: 54, textAlign: "right" }} className="num">{f.sol(l.ledger.soldSol, 2)}</div><div style={{ width: 50, textAlign: "right" }} className="num">{f.sol(l.ledger.creatorFeesSol + l.ledger.unclaimedFeesSol, 3)}</div><div style={{ width: 50, textAlign: "right" }} className="num">{f.sol(l.ledger.heldSol, 2)}</div></> : null}
                <div style={{ width: 60, textAlign: "right" }} className={"num " + f.tone(l.ledger.pnlSol)}>{f.ssol(l.ledger.pnlSol, 3)}</div>
                <div style={{ width: 74, textAlign: "right" }}><span className={"chip " + tone}>{w}</span></div>
              </div>
            );
          })}
        </div>
        <div className="lc-foot e2-fine">Dry runs simulate the exit plan on paper, so their numbers are not real money. P&amp;L = sold + creator fees + still held − spent.</div>
      </div>
      {cur ? <Detail l={cur} onClose={() => setSel(null)} /> : null}
    </div>
  );
}

function Detail({ l, onClose }: { l: LaunchT; onClose: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [ask, setAsk] = useState<"claim" | "sweep" | null>(null);
  const run = async (what: string, fn: () => Promise<unknown>) => { setBusy(what); setErr(null); try { await fn(); setAsk(null); } catch (e) { setErr(errMsg(e)); } finally { setBusy(null); } };
  const [w, tone] = STATUS[l.status];
  const g = l.ledger;
  const real = !l.dryRun;
  return (
    <div className="pane lc-det">
      <div className="bar"><span className="lc-ps">${l.symbol}</span><span className="dim ellipsis grow">{l.name}</span><button className="btn icon ghost" onClick={onClose} title="Close"><Icon name="close" size={12} /></button></div>
      <div className="scroll" style={{ padding: "8px 10px" }}>
        <div className="row" style={{ gap: 6, flexWrap: "wrap" }}><span className={"chip " + tone}>{w}</span><span className="chip solid">{DEX_NAME[l.dex]}</span><span className="chip solid">{ROUTE_LABEL[l.bundle.route]}</span><span className="dim" style={{ fontSize: 11 }}>{l.by === "agent" ? "by the agent" : "by you"}{l.via !== "desktop" && l.via !== "agent" ? " from " + (l.via === "remote" ? "your phone" : l.via) : ""} · {f.date(l.at)} {f.hhmm(l.at)}</span></div>
        {l.mint ? <div className="e2-addr" style={{ marginTop: 6 }}>Coin <Copy text={l.mint}>{f.short(l.mint, 6)}</Copy>{l.dryRun ? <span className="mute"> (dry run, not on chain)</span> : null}</div> : null}
        {l.post ? <div className="e2-fine" style={{ marginTop: 4 }}>From <button className="btn sm ghost" onClick={() => openUrl(l.post!.url)}>@{l.post.handle} on {hostOf(l.post.url) || "X"}</button></div> : null}
        {l.error ? <div style={{ marginTop: 6 }}><Note tone="neg" icon>{l.error}</Note></div> : null}
        <div className="cap sm" style={{ margin: "10px 0 4px" }}>Ledger{l.dryRun ? " (simulated)" : ""}</div>
        <div className="kv lc-kv">
          <div className="k">Spent</div><div className="v">{f.sol(g.spentSol, 4)}</div>
          <div className="k">Sold</div><div className="v">{f.sol(g.soldSol, 4)}</div>
          <div className="k">Fees claimed</div><div className="v">{f.sol(g.creatorFeesSol, 4)}</div>
          <div className="k">Fees waiting</div><div className="v">{f.sol(g.unclaimedFeesSol, 4)}</div>
          <div className="k">Still held</div><div className="v">{f.sol(g.heldSol, 4)}</div>
          <div className="k" style={{ color: "var(--text2)" }}>P&amp;L</div><div className={"v " + f.tone(g.pnlSol)} style={{ fontWeight: 700 }}>{f.ssol(g.pnlSol, 4)} SOL</div>
        </div>
        <div className="e2-fine" style={{ marginTop: 3 }}>updated {f.ago(g.updatedAt)} ago</div>
        <div className="row" style={{ gap: 4, marginTop: 8, flexWrap: "wrap" }}>
          <button className="btn sm" disabled={!!busy} onClick={() => run("refresh", () => call("cook.refresh", { id: l.id }))}><Icon name="refresh" size={10} />Refresh</button>
          <button className="btn sm" disabled={!!busy || g.unclaimedFeesSol <= 0 || l.status === "failed"} onClick={() => (real ? setAsk("claim") : run("claim", () => call("cook.claim", { id: l.id })))}>Claim fees</button>
          {l.bundle.route === "seed" ? <button className="btn sm" disabled={!!busy || l.status === "failed"} onClick={() => setAsk("sweep")}>Sweep</button> : null}
        </div>
        {ask === "claim" ? <div style={{ marginTop: 6 }}><Confirm2 tone="you" question={<>Claim {f.sol(g.unclaimedFeesSol, 4)} SOL of creator fees?</>} yes="Claim" onYes={() => run("claim", () => call("cook.claim", { id: l.id }))} onNo={() => setAsk(null)} /></div> : null}
        {ask === "sweep" ? <div style={{ marginTop: 6 }}><Confirm2 question={<>Sell what the {l.bundle.wallets.length} bundle wallets hold of ${l.symbol} and send their SOL back to the vault?{l.dryRun ? " (dry run)" : ""}</>} yes="Sweep" onYes={() => run("sweep", () => call("cook.sweep", { id: l.id }))} onNo={() => setAsk(null)} /></div> : null}
        {err ? <div style={{ marginTop: 6 }}><Note tone="neg" icon>{err}</Note></div> : null}
        <div className="cap sm" style={{ margin: "12px 0 4px" }}>Cost</div>
        <div className="kv lc-kv">
          <div className="k">First buy</div><div className="v">{f.sol(l.cost.buySol, 4)}</div>
          <div className="k">Bundle</div><div className="v">{f.sol(l.cost.bundleSol, 4)}{l.bundle.wallets.length ? ` (${l.bundle.wallets.length} × ${l.bundle.buySolEach})` : ""}</div>
          <div className="k">Fees</div><div className="v">{f.sol(l.cost.feesSol, 4)}</div>
          <div className="k">Total</div><div className="v">{f.sol(l.cost.totalSol, 4)}</div>
        </div>
        <div className="cap sm" style={{ margin: "12px 0 4px" }}>Exit plan</div>
        {l.exit.length ? l.exit.map((r, i) => <div key={i} className="e2-fine" style={{ color: "var(--text2)" }}>{exitLine(r)}</div>) : <div className="e2-fine">None</div>}
        {l.preview ? <><div className="cap sm" style={{ margin: "12px 0 4px" }}>{l.dryRun ? "What would have been sent" : "Request"}</div><pre className="e2-pre">{l.preview}</pre></> : null}
        {l.sig ? <div className="e2-addr" style={{ marginTop: 8 }}>Signature <Copy text={l.sig}>{f.short(l.sig, 8)}</Copy></div> : null}
      </div>
    </div>
  );
}
