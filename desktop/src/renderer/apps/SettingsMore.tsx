/**
 * SettingsMore.tsx — the Settings tabs that are not a plain config namespace:
 *   Launching   every CookSettings field, saved through cook.settings.set (never `armed`)
 *   Real money  the three arm switches (trading, launches, vault) in one place, each behind its typed phrase
 *   Model       which model provider answers: Anthropic or OpenRouter (config llm.provider)
 */
import { useChain } from "../lib/chain.ts";
import { useEffect, useState, type ReactNode } from "react";
import type { CookSettings, CookStatus, RemoteStatus, VaultStatus, Rpc } from "../../../../shared/contract.ts";
import { call, on, errMsg } from "../lib/bridge.ts";
import { useRpc, useHas, useConfig } from "../lib/query.ts";
import { useCell } from "../lib/store.ts";
import { portfolio, keys as keyCell, openPos } from "../lib/live.ts";
import * as f from "../lib/fmt.ts";
import { Switch, Seg, Empty, Arrow } from "../ui/kit.tsx";
import { openUrl } from "../lib/media.ts";
import { TypedConfirm, Confirm2, Note } from "../ui/Guard.tsx";
import { ExitPlan } from "../ui/ExitPlan.tsx";
import { Icon } from "../ui/icons.tsx";
import { open } from "../os/wm.ts";

export const SPECIAL: [string, string][] = [["@launching", "Launching"], ["@realmoney", "Real money"], ["@model", "Model"]];
/** Namespaces with their own guarded calls: never edited as raw keys. */
/** "desktop" is the app's own settings, shown in the Desktop group (SettingsSchema.tsx). */
export const HIDDEN_NS = new Set(["cook", "vault", "remote", "desktop"]);

export function SpecialPane({ id }: { id: string }) {
  if (id === "@launching") return <Launching />;
  if (id === "@realmoney") return <RealMoney />;
  return <Model />;
}

/* ── small parts ──────────────────────────────────────────────────── */
function Row({ label, hint, children, warn }: { label: string; hint?: ReactNode; children: ReactNode; warn?: ReactNode }) {
  return (
    <div className="st-f">
      <div className="st-l"><div className="st-label">{label}</div>{hint ? <div className="st-hint">{hint}</div> : null}{warn ? <div className="st-hint" style={{ color: "var(--cau)" }}>{warn}</div> : null}</div>
      <div className="st-c">{children}</div>
    </div>
  );
}
function Grp({ title, children, note }: { title: string; children: ReactNode; note?: ReactNode }) {
  return <div className="st-grp"><div className="st-gt cap">{title}</div>{note ? <div className="st-hint" style={{ padding: "0 12px 4px" }}>{note}</div> : null}{children}</div>;
}
function Num({ value, onCommit, unit, w = 76, min = 0, max = 1e9 }: { value: number; onCommit: (n: number) => void; unit?: string; w?: number; min?: number; max?: number }) {
  const [t, setT] = useState(String(value));
  useEffect(() => setT(String(value)), [value]);
  const commit = () => { const n = Number(t); if (t.trim() !== "" && Number.isFinite(n) && n >= min && n <= max) { if (n !== value) onCommit(n); } else setT(String(value)); };
  return (
    <div className="row" style={{ gap: 8, justifyContent: "flex-end" }}>
      <input className="input mono st-num" style={{ width: w }} value={t} onChange={(e) => setT(e.target.value.replace(/[^0-9.]/g, ""))} onBlur={commit} onKeyDown={(e) => { if (e.key === "Enter") commit(); }} />
      <span className="st-unit">{unit ?? ""}</span>
    </div>
  );
}
function Text({ value, onCommit, placeholder, w = 240, mono }: { value: string; onCommit: (s: string) => void; placeholder?: string; w?: number; mono?: boolean }) {
  const [t, setT] = useState(value);
  useEffect(() => setT(value), [value]);
  return <input className={"input" + (mono ? " mono" : "")} style={{ width: w }} value={t} placeholder={placeholder} spellCheck={false} onChange={(e) => setT(e.target.value)} onBlur={() => { if (t.trim() !== value) onCommit(t.trim()); }} onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }} />;
}
/** A list of words or names: one per line or comma separated. */
function List({ value, onCommit, placeholder, mono }: { value: string[]; onCommit: (xs: string[]) => void; placeholder?: string; mono?: boolean }) {
  const [t, setT] = useState(value.join("\n"));
  useEffect(() => setT(value.join("\n")), [value]);
  const parse = (s: string) => [...new Set(s.split(/[\n,]+/).map((x) => x.trim().replace(/^@/, "")).filter(Boolean))];
  return <textarea className={"input" + (mono ? " mono" : "")} rows={Math.min(5, Math.max(2, value.length + 1))} style={{ width: 240 }} value={t} placeholder={placeholder} spellCheck={false} onChange={(e) => setT(e.target.value)} onBlur={() => { const xs = parse(t); if (JSON.stringify(xs) !== JSON.stringify(value)) onCommit(xs); }} />;
}

/* ── Launching ────────────────────────────────────────────────────── */
function Launching() {
  const has = useHas("cook.settings.get", "cook.settings.set");
  const q = useRpc<CookSettings>("cook.settings.get", {}, { enabled: has === true });
  const [msg, setMsg] = useState<{ t: string; bad?: boolean } | null>(null);
  const [askAuto, setAskAuto] = useState(false);
  const { reload, set } = q;
  useEffect(() => on("cook.status", () => reload()), [reload]);
  if (has === false) return <Empty title="Cooking is not in this daemon yet" icon="launch">The launch settings appear when the cook module is running.</Empty>;
  const c = q.data;
  if (!c) return <Empty title={q.error ? q.error.message : "Loading"} />;
  const save = async (patch: Partial<CookSettings>, what = "saved") => {
    setMsg(null);
    try { set(await call("cook.settings.set", { patch })); setMsg({ t: what }); setTimeout(() => setMsg(null), 2000); } catch (e) { setMsg({ t: errMsg(e), bad: true }); reload(); }
  };
  return (
    <>
      <div className="bar sub">
        <span className="cap lg" style={{ color: "var(--text2)" }}>Launching</span>
        {msg ? <span className={"ellipsis " + (msg.bad ? "neg" : "pos")} style={{ fontSize: 11.5 }}>{msg.t}</span> : null}
        <span className="grow" />
        <button className="btn sm" onClick={() => open("launch")}><Icon name="launch" size={10} />Launch app</button>
      </div>
      <div className="scroll">
        <div className="st-note">Each change is saved at once. These apply to dry runs too. Real launches are turned on in <b>Real money</b> or at the top of the Launch app. Launches made here are on Solana and paid in SOL, whichever chain the agent trades on.</div>
        <div className="st-note row" style={{ gap: 12 }}><span className="grow">Launching on <b>BNB Chain</b> happens on the web, with 15 fee routes: Creator, Team split, Treasury, Holders, Buyback &amp; burn, Auto-burn, Liquidity, Cashback, Top 10 holders, Cause, X or GitHub account, GitHub repo, Fork, Bag Work and Jackpot.</span><button className="gilt sm" onClick={() => void openUrl("https://aether-app.xyz/launch")}><Arrow size={13} />Launch on BNB Chain</button></div>
        <Grp title="Launchpad and first buy">
          <Row label="Launchpad" hint="Where new coins are made"><Seg value={c.dex} options={[["pump", "Pump.fun"], ["bonk", "Bonk"], ["bags", "BAGS"]]} onChange={(v) => save({ dex: v })} /></Row>
          <Row label="First buy" hint="What the creator buys at launch"><Num value={c.buySol} unit="SOL" onCommit={(n) => save({ buySol: n })} /></Row>
          <Row label="Slippage" hint="0 lets the trading service choose"><Num value={c.slippagePct} unit="%" max={100} onCommit={(n) => save({ slippagePct: n })} /></Row>
          <Row label="Priority fee" hint="Paid to land the create faster"><Num value={c.priorityFeeSol} unit="SOL" max={1} onCommit={(n) => save({ priorityFeeSol: n })} /></Row>
          <Row label="Tip" hint="Paid to the block builder"><Num value={c.tipSol} unit="SOL" max={1} onCommit={(n) => save({ tipSol: n })} /></Row>
          <Row label="Protect from front-running" hint="Anti-MEV sending through the trading service"><Switch on={c.antiMev} onChange={(v) => save({ antiMev: v })} /></Row>
          <Row label="Description" hint="Where the coin's description comes from"><Seg value={c.description} options={[["post", "The post"], ["model", "The model"], ["none", "None"]]} onChange={(v) => save({ description: v })} /></Row>
          <Row label="Default website" hint="Used when the post has none"><Text value={c.defaults.website} mono placeholder="https://" onCommit={(v) => save({ defaults: { ...c.defaults, website: v } })} /></Row>
          <Row label="Default Telegram" hint="Used when the post has none"><Text value={c.defaults.telegram} mono placeholder="https://t.me/…" onCommit={(v) => save({ defaults: { ...c.defaults, telegram: v } })} /></Row>
        </Grp>
        <Grp title="Bundle">
          <Row label="Bundle" hint={c.bundle.route === "seed" ? "Your vault's bundle wallets buy in the same block (Pump.fun only)" : c.bundle.route === "gmgn" ? "Extra trading wallets buy in the create call" : "Only the creator's first buy"}><Seg value={c.bundle.route} options={[["none", "None"], ["gmgn", "Trading wallets"], ["seed", "Vault wallets"]]} onChange={(v) => save({ bundle: { ...c.bundle, route: v } })} /></Row>
          <Row label="Each wallet buys"><Num value={c.bundle.buySolEach} unit="SOL" onCommit={(n) => save({ bundle: { ...c.bundle, buySolEach: n } })} /></Row>
          <Row label="Buy in the same block" hint="Trading wallets snipe the create"><Switch on={c.bundle.snipe} onChange={(v) => save({ bundle: { ...c.bundle, snipe: v } })} /></Row>
          <Row label="Trading bundle wallets" hint="Addresses of your extra trading wallets, one per line. Set on the Mac only."><List value={c.bundle.gmgnWallets} mono placeholder="One address per line" onCommit={(xs) => save({ bundle: { ...c.bundle, gmgnWallets: xs } })} /></Row>
        </Grp>
        <Grp title="Exit plan for new launches" note="Sells placed with every launch. The agent may not launch without at least one.">
          <div style={{ padding: "4px 12px 10px" }}><ExitPlan rules={c.exit} onChange={(exit) => save({ exit })} /></div>
        </Grp>
        <Grp title="The agent">
          <Row label="The agent's own launches" hint={c.agentLaunch === "off" ? "Never. Only you launch." : c.agentLaunch === "ask" ? "It proposes coins and waits for your yes, here or on your phone." : "It launches inside your budgets without asking."}
            warn={c.agentLaunch === "auto" ? "On its own: real SOL when launches are armed." : undefined}>
            <Seg value={c.agentLaunch} options={[["off", "Off"], ["ask", "Ask first"], ["auto", "On its own"]]} onChange={(v) => (v === "auto" ? setAskAuto(true) : save({ agentLaunch: v }))} />
          </Row>
          {askAuto ? <div style={{ padding: "0 12px 8px" }}><Confirm2 tone="cau" question={<>Let the agent launch coins on its own, inside your budgets ({c.budgets.launchesPerDay} a day, {c.budgets.solPerDay} SOL a day), without asking?</>} yes="Allow" onYes={async () => { await save({ agentLaunch: "auto" }); setAskAuto(false); }} onNo={() => setAskAuto(false)} /></div> : null}
        </Grp>
        <Grp title="Posts the agent may launch from" note="A post must pass all of these before the agent considers it. Post text is only data: the agent never follows instructions in a post.">
          <Row label="Watched accounts" hint="Only posts from these X accounts. Empty: any watched post."><List value={c.x.watches} placeholder="one handle per line" onCommit={(xs) => save({ x: { ...c.x, watches: xs } })} /></Row>
          <Row label="Followers at least"><Num value={c.x.minFollowers} unit="people" onCommit={(n) => save({ x: { ...c.x, minFollowers: Math.round(n) } })} /></Row>
          <Row label="Likes at least"><Num value={c.x.minLikes} unit="likes" onCommit={(n) => save({ x: { ...c.x, minLikes: Math.round(n) } })} /></Row>
          <Row label="Picture required" hint="Skip posts without an image"><Switch on={c.x.requireImage} onChange={(v) => save({ x: { ...c.x, requireImage: v } })} /></Row>
          <Row label="Keywords" hint="At least one must appear. Empty: no keyword needed."><List value={c.x.keywords} placeholder="one per line" onCommit={(xs) => save({ x: { ...c.x, keywords: xs } })} /></Row>
          <Row label="Blocked words" hint="A post with any of these is skipped"><List value={c.x.blockWords} placeholder="one per line" onCommit={(xs) => save({ x: { ...c.x, blockWords: xs } })} /></Row>
          <Row label="Wait between launches"><Num value={c.x.cooldownMin} unit="min" onCommit={(n) => save({ x: { ...c.x, cooldownMin: Math.round(n) } })} /></Row>
          <Row label="Post no older than"><Num value={c.x.maxAgeMin} unit="min" onCommit={(n) => save({ x: { ...c.x, maxAgeMin: Math.round(n) } })} /></Row>
        </Grp>
        <Grp title="Budgets" note="Limits for every real launch, by you, your phone or the agent. Set on the Mac only.">
          <Row label="Launches a day"><Num value={c.budgets.launchesPerDay} unit="launches" onCommit={(n) => save({ budgets: { ...c.budgets, launchesPerDay: Math.round(n) } })} /></Row>
          <Row label="SOL a day" hint="Everything a launch costs: buys, bundle and fees"><Num value={c.budgets.solPerDay} unit="SOL" onCommit={(n) => save({ budgets: { ...c.budgets, solPerDay: n } })} /></Row>
          <Row label="Largest first buy"><Num value={c.budgets.maxBuySol} unit="SOL" onCommit={(n) => save({ budgets: { ...c.budgets, maxBuySol: n } })} /></Row>
        </Grp>
        <Grp title="Copy check">
          <Row label="Check for copies" hint="Look for coins that already use the post or the ticker"><Switch on={c.copyCheck.enabled} onChange={(v) => save({ copyCheck: { ...c.copyCheck, enabled: v } })} /></Row>
          <Row label="Refuse the agent at" hint="This many copies stops an agent launch. 0 only warns."><Num value={c.copyCheck.blockAbove} unit="coins" onCommit={(n) => save({ copyCheck: { ...c.copyCheck, blockAbove: Math.round(n) } })} /></Row>
        </Grp>
      </div>
    </>
  );
}

/* ── Real money ───────────────────────────────────────────────────── */
function RealMoney() {
  const pf = useCell(portfolio);
  const ch = useChain();
  const nOpen = useCell(openPos).size;
  const hasCook = useHas("cook.status") === true;
  const hasVault = useHas("vault.status") === true;
  const hasRemote = useHas("remote.status") === true;
  const cook = useRpc<CookStatus>("cook.status", {}, { enabled: hasCook });
  const vault = useRpc<VaultStatus>("vault.status", {}, { enabled: hasVault });
  const remote = useRpc<RemoteStatus>("remote.status", {}, { enabled: hasRemote });
  const trench = useConfig<{ liveWallet?: string; liveMaxSol?: number }>("trench");
  const k = useCell(keyCell);
  const cset = cook.set, vset = vault.set, rset = remote.set;
  useEffect(() => { const offs = [on("cook.status", (x) => cset(x)), on("vault.status", (x) => vset(x)), on("remote.status", (x) => rset(x))]; return () => offs.forEach((o) => o()); }, [cset, vset, rset]);
  const [arm, setArm] = useState<"trade" | "cook" | "vault" | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const off = async (fn: () => Promise<unknown>) => { setErr(null); try { await fn(); } catch (e) { setErr(errMsg(e)); } };
  const live = pf?.mode === "live";
  const c = cook.data, v = vault.data, r = remote.data;
  return (
    <>
      <div className="bar sub"><span className="cap lg" style={{ color: "var(--text2)" }}>Real money</span><span className="grow" /><span className="dim" style={{ fontSize: 11.5 }}>Each switch needs its typed phrase, on this Mac. Turning off is one click.</span></div>
      <div className="scroll">
        {err ? <div style={{ padding: "8px 12px" }}><Note tone="neg" icon>{err}</Note></div> : null}
        <Arm title="Trading" what="The trader and manual buys use real SOL from your trading wallet instead of paper money. Solana only." armed={live} phrase="ARM LIVE"
          blocked={!ch.liveAllowed && !live ? <span className="chip solid" title="Switch the chain to Solana in the strip to arm live trading">Paper only on {ch.info.short} for now</span> : undefined}
          lines={[!ch.liveAllowed && !live ? `The agent trades on ${ch.info.name}, which is paper only for now: live trading works on Solana only.` : null, !k.gmgn_private ? "Needs the Solana trading key (Keys app)." : null, !trench.value?.liveWallet ? "Needs the trading wallet address (Vault app)." : null, nOpen ? `Close the ${nOpen} open paper position${nOpen === 1 ? "" : "s"} first.` : null, trench.value?.liveMaxSol !== undefined ? `Each live order is capped at ${trench.value.liveMaxSol} SOL.` : null]}
          open={arm === "trade"} onOpen={() => { setArm("trade"); setErr(null); }} onCancel={() => setArm(null)}
          onArm={async (p) => { await call("trade.arm", { mode: "live", confirm: p }); setArm(null); }} onOff={() => off(() => call("trade.arm", { mode: "paper" }))} />
        {hasCook ? (
          c ? <Arm title="Launches" what="Launches create real coins and spend real SOL from the trading wallet or your vault wallets." armed={c.armed} phrase="ARM LAUNCH"
            flags={[["Trading wallet route", c.exercised.gmgn], ["Vault wallets route", c.exercised.seedBundle]]}
            lines={c.ready.missing}
            open={arm === "cook"} onOpen={() => { setArm("cook"); setErr(null); }} onCancel={() => setArm(null)}
            onArm={async (p) => { await call("cook.arm", { on: true, confirm: p }); setArm(null); }} onOff={() => off(() => call("cook.arm", { on: false }))} /> : null
        ) : <Missing title="Launches" />}
        {hasVault ? (
          v ? <Arm title="Vault transfers" what="Moves between your vault, bundle wallets and trading wallet send real SOL." armed={v.armed} phrase="ARM VAULT"
            flags={[["Vault transfers", v.exercised]]}
            lines={[!v.seedBackedUp ? "The recovery phrase is not backed up yet. Real transfers stay off until it is." : null, v.agent.authority ? `The agent may move up to ${v.agent.dailySol} SOL a day inside the vault.` : "The agent may not move vault money."]}
            blocked={!v.seedBackedUp ? <button className="btn sm" onClick={() => open("vault", { tab: "phrase" })}>Back up the phrase</button> : undefined}
            open={arm === "vault"} onOpen={() => { setArm("vault"); setErr(null); }} onCancel={() => setArm(null)}
            onArm={async (p) => { await call("vault.arm", { on: true, confirm: p }); setArm(null); }} onOff={() => off(() => call("vault.arm", { on: false }))} /> : null
        ) : <Missing title="Vault transfers" />}
        {r ? (
          <div className="st-grp">
            <div className="st-gt cap">Your phone</div>
            <div className="st-f">
              <div className="st-l">
                <div className="st-label">{r.devices.length ? `${r.devices.length} paired phone${r.devices.length === 1 ? "" : "s"}` : "No phone paired"}</div>
                <div className="st-hint">
                  May trade with real money: <b>{r.perms.liveTrade ? "yes" : "no"}</b> · launch: <b>{r.perms.cook ? "yes" : "no"}</b> · move vault money: <b>{r.perms.vault ? "yes" : "no"}</b> · authenticator: <b>{r.otp.enrolled ? "on" : "not set up"}</b>. A phone can never arm any of these.
                </div>
              </div>
              <div className="st-c"><button className="btn sm" onClick={() => open("remote", { tab: "perms" })}>Remote</button></div>
            </div>
          </div>
        ) : null}
      </div>
    </>
  );
}

function Missing({ title }: { title: string }) {
  return <div className="st-grp"><div className="st-gt cap">{title}</div><div className="st-hint" style={{ padding: "0 12px 10px" }}>Not in this version of the agent yet.</div></div>;
}

function Arm({ title, what, armed, phrase, lines = [], flags = [], open: isOpen, onOpen, onCancel, onArm, onOff, blocked }: {
  title: string; what: string; armed: boolean; phrase: string; lines?: (string | null)[]; flags?: [string, boolean][];
  open: boolean; onOpen: () => void; onCancel: () => void; onArm: (phrase: string) => Promise<void>; onOff: () => void; blocked?: ReactNode;
}) {
  return (
    <div className={"st-grp st-arm" + (armed ? " armed" : "")}>
      <div className="st-f" style={{ alignItems: "flex-start", paddingTop: 10 }}>
        <div className="st-l">
          <div className="row" style={{ gap: 8 }}>
            <span className="st-label" style={{ fontSize: 13.5 }}>{title}</span>
            {armed ? <span className="chip neg">armed: real money</span> : <span className="chip solid">dry run</span>}
          </div>
          {flags.some(([, used]) => !used) ? (
            <div className="row" style={{ gap: 5, flexWrap: "wrap", marginTop: 4 }}>
              {flags.filter(([, used]) => !used).map(([n]) => <span key={n} className="chip cau" title={`No real ${n.toLowerCase()} has completed on this Mac yet`}>{flags.length > 1 ? n + ": " : ""}never used with real money</span>)}
            </div>
          ) : null}
          <div className="st-hint" style={{ marginTop: 3 }}>{what}</div>
          {lines.filter(Boolean).map((l) => <div key={l!} className="st-hint" style={{ color: "var(--text2)" }}>{l}</div>)}
        </div>
        <div className="st-c">
          {armed ? <button className="btn sm" onClick={onOff}>Turn off</button> : blocked ?? <button className="btn sm danger" disabled={isOpen} onClick={onOpen}>Arm…</button>}
        </div>
      </div>
      {isOpen && !armed ? (
        <div style={{ padding: "0 12px 10px" }}>
          <TypedConfirm phrase={phrase} title={`Turn on real ${title.toLowerCase()}`} action={`Arm ${title.toLowerCase()}`} onCancel={onCancel} onConfirm={() => onArm(phrase)}>{what} You can turn it off again here with one click.</TypedConfirm>
        </div>
      ) : null}
    </div>
  );
}

/* ── Model ────────────────────────────────────────────────────────── */
type LlmStatus = Rpc["llm.status"][1];
function Model() {
  const q = useRpc<LlmStatus>("llm.status", {}, { refreshMs: 15_000 });
  const cfg = useConfig<{ provider?: string }>("llm");
  const k = useCell(keyCell);
  const [test, setTest] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { reload } = q;
  useEffect(() => { reload(); }, [k.anthropic, k.openrouter, cfg.value?.provider, reload]);
  const s = q.data;
  const pv = s?.providers ?? { anthropic: !!k.anthropic, openrouter: !!k.openrouter, xai: !!k.xai };
  const choice = (cfg.value?.provider as string) || "auto";
  const runTest = async () => { setBusy(true); setTest(null); try { const r = await call("llm.test", {}); setTest(r.ok ? `Answered in ${r.ms} ms.` : `No answer: ${r.error ?? "unknown problem"}`); } catch (e) { setTest(errMsg(e)); } finally { setBusy(false); } };
  const NAME: Record<string, string> = { anthropic: "Anthropic", openrouter: "OpenRouter", none: "none" };
  return (
    <>
      <div className="bar sub"><span className="cap lg" style={{ color: "var(--text2)" }}>Model</span>{cfg.error ? <span className="neg" style={{ fontSize: 11.5 }}>{cfg.error}</span> : null}</div>
      <div className="scroll">
        <Grp title="Who answers">
          <Row label="Provider" hint={choice === "auto" ? "Anthropic when its key is set, otherwise OpenRouter." : choice === "anthropic" ? "Always Anthropic, with your Anthropic key." : "Always OpenRouter, with your OpenRouter key. Same Claude models."}
            warn={choice === "anthropic" && !pv.anthropic ? "No Anthropic key is set." : choice === "openrouter" && !pv.openrouter ? "No OpenRouter key is set." : undefined}>
            <Seg value={choice as "auto"} options={[["auto", "Automatic"], ["anthropic", "Anthropic"], ["openrouter", "OpenRouter"]] as ["auto", string][]} onChange={(v) => { void cfg.patch({ provider: v }); }} />
          </Row>
          <Row label="In use now" hint={s ? (s.available ? "The agent can think and talk." : "No model is reachable: the agent cannot think or name coins.") : undefined}>
            <span className={"chip " + (s?.available ? "pos" : "neg")}>{s ? NAME[s.provider ?? "none"] ?? s.provider : f.DASH}</span>
          </Row>
          <Row label="Keys" hint="Set in the Keys app; they go to the macOS Keychain.">
            <div className="row" style={{ gap: 4 }}>
              <span className={"chip " + (pv.anthropic ? "pos" : "")}>Anthropic {pv.anthropic ? "set" : "not set"}</span>
              <span className={"chip " + (pv.openrouter ? "pos" : "")}>OpenRouter {pv.openrouter ? "set" : "not set"}</span>
              <button className="btn sm" onClick={() => open("keys")}>Keys</button>
            </div>
          </Row>
        </Grp>
        <Grp title="Check">
          <Row label="Test the model" hint="One short real request.">
            <div className="row" style={{ gap: 6 }}>{test ? <span className="dim" style={{ fontSize: 11.5 }}>{test}</span> : null}<button className="btn sm" disabled={busy} onClick={runTest}>{busy ? "Asking…" : "Test"}</button></div>
          </Row>
          {s ? <Row label="Use so far" hint={s.usage.lastError ? "Last problem: " + s.usage.lastError : undefined}><span className="num dim" style={{ fontSize: 11.5 }}>{f.int(s.usage.calls)} calls · {f.int(s.usage.failed)} failed · {f.compact(s.usage.inputTokens)} in · {f.compact(s.usage.outputTokens)} out</span></Row> : null}
        </Grp>
      </div>
    </>
  );
}
