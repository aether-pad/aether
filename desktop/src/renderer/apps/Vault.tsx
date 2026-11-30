/**
 * Vault.tsx — the master seed's wallets: the vault wallet, the bundle wallets
 * derived from it, and the trading wallet (an address only: money goes in, never
 * back out through the app). Moves stay inside that set; the one way out is a
 * separate, typed Withdraw. Every move shows a preview first and is a dry run
 * until real transfers are armed with ARM VAULT, which needs the recovery
 * phrase backed up first. The phrase is shown only after SHOW SEED (plus an
 * authenticator code once one exists), with no copy button, then checked.
 * The same phrase also gives a BNB Chain wallet (m/44'/60'/0'/0/0), shown
 * here to receive and hold BNB; the app does not send from it yet.
 */
import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import type { VaultTransfer, VaultWallet } from "../../../../shared/contract.ts";
import type { CVaultStatus, EvmWallet } from "../../types/desktop.ts";
import { ChainBadge, AddressLink } from "../ui/ChainTag.tsx";
import { call, on, errMsg } from "../lib/bridge.ts";
import { useRpc, useHas } from "../lib/query.ts";
import * as f from "../lib/fmt.ts";
import { Gate, Switch, Empty, Copy, Gauge, useNow } from "../ui/kit.tsx";
import { TypedConfirm, Confirm2, MoneyState, Note } from "../ui/Guard.tsx";
import { Icon } from "../ui/icons.tsx";
import { TitleSlot, useWin } from "../os/Window.tsx";
import "./board.css";
import "./vault.css";

type Tab = "wallets" | "moves" | "history" | "phrase" | "agent";
type VaultStatus = CVaultStatus;
const FEE = 0.000005;
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const KIND: Record<VaultTransfer["kind"], string> = { fund: "Fund", distribute: "Fund all", sweep: "Sweep", to_gmgn: "To trading wallet", withdraw: "Withdraw" };
const STATUS: Record<VaultTransfer["status"], [string, string]> = { dry_run: ["dry run", "solid"], sent: ["sent", "cau"], confirmed: ["confirmed", "pos"], failed: ["failed", "neg"] };

export default function Vault() {
  const ok = useHas("vault.status");
  return (
    <Gate ok={ok} module="Vault" methods={["vault.status", "vault.transfer", "vault.seed.reveal"]}>
      <Body />
    </Gate>
  );
}

function Body() {
  const win = useWin();
  const st = useRpc<VaultStatus>("vault.status", {}, { refreshMs: 30_000 });
  const { set } = st;
  const [tab, setTab] = useState<Tab | null>((win.params.tab as Tab) || null);
  const [arming, setArming] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => on("vault.status", (x) => set(x)), [set]);
  useEffect(() => { if (win.params.tab) setTab(win.params.tab as Tab); }, [win.params.tab]);
  const s = st.data;
  useEffect(() => { if (s && !tab) setTab(s.seedBackedUp ? "wallets" : "phrase"); }, [s, tab]);
  if (!s) return <div className="empty"><span className="cap">{st.error ? st.error.message : "Loading"}</span></div>;
  if (!s.ready) return <Empty title="No master seed yet" icon="vault">Aether makes one in the macOS Keychain the first time the vault starts. Restart the app if this stays.</Empty>;
  const bundles = s.wallets;
  const on_ = bundles.filter((w) => w.active);
  const bundleSol = bundles.reduce((a, w) => a + w.sol, 0);
  const disarm = async () => { setErr(null); try { await call("vault.arm", { on: false }); } catch (e) { setErr(errMsg(e)); } };
  const t = tab ?? "wallets";
  return (
    <div className="vt col ab-app" style={{ flex: 1 }}>
      <TitleSlot><MoneyState armed={s.armed} exercised={s.exercised} what="transfers" /></TitleSlot>
      {!s.seedBackedUp ? (
        <div className="e2-banner cau"><Icon name="warn" size={13} /><span className="grow">Your recovery phrase is not backed up yet. Real transfers cannot be turned on until it is.</span>{t !== "phrase" ? <button className="btn sm" onClick={() => setTab("phrase")}>Back up now</button> : null}</div>
      ) : null}
      <div className="tiles vt-tiles" style={s.evm !== undefined ? { gridTemplateColumns: "repeat(5, minmax(0, 1fr))" } : undefined}>
        <div className="tile"><span className="cap sm">Vault <ChainBadge chain="sol" /></span><div className="v">{f.sol(s.vault.sol, 4)}<small>SOL</small></div><div className="s mute">{f.short(s.vault.address, 4)}</div></div>
        <div className="tile"><span className="cap sm">Bundle wallets</span><div className="v">{f.sol(bundleSol, 4)}<small>SOL</small></div><div className="s mute">{on_.length} of {bundles.length} on</div></div>
        <div className="tile"><span className="cap sm">Trading wallet</span><div className="v">{s.gmgn ? <>{f.sol(s.gmgn.sol, 4)}<small>SOL</small></> : <span className="dim" style={{ fontSize: 12 }}>not set</span>}</div><div className="s mute">{s.gmgn ? "money goes in only" : "set it below"}</div></div>
        {s.evm !== undefined ? <div className="tile"><span className="cap sm">BSC wallet <ChainBadge chain="bsc" /></span><div className="v">{s.evm ? <>{f.sol(s.evm.bnb, 4)}<small>BNB</small></> : <span className="dim" style={{ fontSize: 12 }}>not ready</span>}</div><div className="s mute">{s.evm ? f.short(s.evm.address, 5) + " · receive only" : "from your recovery phrase"}</div></div> : null}
        <div className={"tile vt-arm" + (s.armed ? " armed" : "")}>
          <span className="cap sm">Real transfers</span>
          <div className="row" style={{ gap: 6 }}>
            <div className="v" style={{ fontSize: 13 }}>{s.armed ? <span className="neg">ARMED</span> : "Dry run"}</div>
            <span className="grow" />
            {s.armed ? <button className="btn sm" onClick={disarm}>Turn off</button> : <button className="btn sm danger" disabled={arming} onClick={() => { setArming(true); setErr(null); }} data-aether-target="btn:vault:arm">Arm…</button>}
          </div>
          <div className="s mute">{s.exercised ? "used for real before" : "never used for real yet"}</div>
        </div>
      </div>
      {arming && !s.armed ? (
        <div className="vt-strip">
          {s.seedBackedUp ? (
            <TypedConfirm phrase="ARM VAULT" title="Turn on real transfers" action="Arm real transfers" onCancel={() => setArming(false)}
              onConfirm={async () => { await call("vault.arm", { on: true, confirm: "ARM VAULT" }); setArming(false); }}>
              Moves in this app, from your phone and by the agent (inside its limit) will send real SOL on Solana. {s.exercised ? "" : "This route has never been used with real money on this Mac."} You can turn it off again with one click.
            </TypedConfirm>
          ) : (
            <Confirm2 tone="cau" question="Back up the recovery phrase first. Real transfers stay off until you have." yes="Back up now" onYes={() => { setArming(false); setTab("phrase"); }} onNo={() => setArming(false)} />
          )}
        </div>
      ) : null}
      {err ? <div className="vt-strip"><Note tone="neg" icon>{err}</Note></div> : null}
      <div className="e2-tabs">
        {([["wallets", "Wallets"], ["moves", "Move money"], ["history", "History"], ["phrase", "Recovery phrase"], ["agent", "Agent"]] as [Tab, string][]).map(([id, l]) => (
          <button key={id} className={t === id ? "on" : ""} onClick={() => setTab(id)}>{l}{id === "phrase" && !s.seedBackedUp ? <span className="n hot">!</span> : null}</button>
        ))}
      </div>
      <div className="scroll">
        {t === "wallets" ? <WalletsTab s={s} /> : null}
        {t === "moves" ? <MovesTab s={s} /> : null}
        {t === "history" ? <HistoryTab s={s} /> : null}
        {t === "phrase" ? <PhraseTab s={s} /> : null}
        {t === "agent" ? <AgentTab s={s} /> : null}
      </div>
    </div>
  );
}

const labelOf = (s: VaultStatus, a: string) => (a === s.vault.address ? s.vault.label || "Vault" : a === s.gmgn?.address ? "Trading wallet" : s.wallets.find((w) => w.address === a)?.label ?? f.short(a, 4));

/* ── wallets: the map ─────────────────────────────────────────────── */
function WalletsTab({ s }: { s: VaultStatus }) {
  const now = useNow(5000);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>) => { setBusy(true); setErr(null); try { await fn(); } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); } };
  const oldest = Math.min(s.vault.balanceAt, ...s.wallets.map((w) => w.balanceAt));
  return (
    <>
      <div className="vt-map">
        <WalletCard w={s.vault} role="Vault wallet · Solana" note="Holds the money. Funds the bundle wallets and the trading wallet." />
        <div className="vt-arrow" title="Money can go from the vault to the trading wallet, never back">
          <svg width="56" height="14" viewBox="0 0 56 14"><path d="M2 7h48M44 2l6 5-6 5" stroke="currentColor" strokeWidth="1.6" fill="none" /></svg>
          <span>one way</span>
        </div>
        <GmgnCard s={s} />
      </div>
      <BscWallet s={s} />
      <div className="bar sub">
        <span className="cap">Bundle wallets</span>
        <span className="num mute">{s.wallets.length} of {s.maxWallets}</span>
        <span className="dim" style={{ fontSize: 11 }}>balances {f.ago(oldest, now)} old</span>
        <span className="grow" />
        <button className="btn sm" disabled={busy} onClick={() => run(() => call("vault.status", { refresh: true }))}><Icon name="refresh" size={10} />Refresh balances</button>
        <button className="btn sm" disabled={busy || s.wallets.length >= s.maxWallets} onClick={() => run(() => call("vault.wallet.create", {}))} title={s.wallets.length >= s.maxWallets ? `At most ${s.maxWallets}` : undefined}><Icon name="plus" size={10} />New wallet</button>
      </div>
      {err ? <div className="vt-strip"><Note tone="neg" icon>{err}</Note></div> : null}
      <div className="thead"><div style={{ width: 52 }}>Use</div><div style={{ width: 150 }}>Name</div><div className="grow">Address</div><div style={{ width: 100, textAlign: "right" }}>Balance</div></div>
      {s.wallets.length ? s.wallets.map((w) => <BundleRow key={w.address} w={w} onErr={setErr} />) : <div className="vt-none">No bundle wallets yet. New wallet makes one from your recovery phrase.</div>}
      <div className="vt-foot e2-fine">Bundle wallets that are on buy alongside your launches when a launch uses vault wallets. Wallets are never deleted: switch one off to leave it out.</div>
    </>
  );
}

/** The BNB Chain wallet from the same recovery phrase: address, BNB balance, explorer. Receive and hold only. */
export function BscWallet({ s }: { s: VaultStatus }) {
  const canAsk = useHas("vault.evm") === true;
  const q = useRpc<EvmWallet>("vault.evm", {}, { enabled: canAsk });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const now = useNow(5000);
  const w = q.data ?? s.evm ?? null;
  if (!canAsk && s.evm === undefined) return null;
  const refresh = async () => {
    setBusy(true); setErr(null);
    try { q.set((await call("vault.evm", { refresh: true })) as EvmWallet); } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  return (
    <div className="vt-bsc" data-aether-target={w ? "wallet:" + w.address : undefined}>
      <div className="row" style={{ gap: 6 }}>
        <span className="cap">BNB Chain wallet</span><ChainBadge chain="bsc" />
        <span className="grow" />
        {w ? <span className="dim" style={{ fontSize: 11 }}>balance {f.ago(w.balanceAt, now)} old</span> : null}
        <button className="btn sm" disabled={busy || !canAsk} onClick={() => void refresh()}><Icon name="refresh" size={10} />Refresh</button>
      </div>
      {w ? (
        <div className="row" style={{ gap: 14, marginTop: 6, flexWrap: "wrap" }}>
          <div className="vt-bal num">{f.sol(w.bnb, 5)}<small>BNB</small></div>
          <div className="col" style={{ gap: 4, minWidth: 0 }}>
            <div className="e2-addr mono" style={{ wordBreak: "break-all" }}><Copy text={w.address}>{w.address}</Copy></div>
            <div className="row" style={{ gap: 4 }}><AddressLink chain="bsc" address={w.address}>View on BscScan</AddressLink></div>
          </div>
        </div>
      ) : <div className="dim" style={{ fontSize: 12, marginTop: 6 }}>{q.error ? q.error.message : q.loading ? "Loading" : "Not derived yet: it appears once the recovery phrase is in the Keychain."}</div>}
      {err ? <div style={{ marginTop: 6 }}><Note tone="neg" icon>{err}</Note></div> : null}
      <div className="e2-fine" style={{ marginTop: 6 }}>Receive and hold only for now: the app does not send from this wallet yet. It comes from the same recovery phrase as your Solana wallets (path m/44'/60'/0'/0/0), so the phrase backs up both. Send only BNB Chain (BEP-20) assets to it.</div>
    </div>
  );
}

function WalletCard({ w, role, note, children }: { w: VaultWallet; role: string; note?: string; children?: ReactNode }) {
  return (
    <div className={"vt-card " + w.role} data-aether-target={"wallet:" + w.address}>
      <div className="row" style={{ gap: 6 }}><span className="cap">{role}</span><span className="grow" /></div>
      <div className="vt-bal num">{f.sol(w.sol, 4)}<small>SOL</small></div>
      <div className="e2-addr"><Copy text={w.address}>{f.short(w.address, 6)}</Copy></div>
      {note ? <div className="e2-fine" style={{ marginTop: 4 }}>{note}</div> : null}
      {children}
    </div>
  );
}

function GmgnCard({ s }: { s: VaultStatus }) {
  const [edit, setEdit] = useState(false);
  const [addr, setAddr] = useState("");
  const [ask, setAsk] = useState(false);
  const valid = B58.test(addr.trim());
  const form = (
    <div className="vt-gform" data-aether-busy="">
      <input className="input mono" placeholder="Your trading wallet address" value={addr} onChange={(e) => { setAddr(e.target.value.trim()); setAsk(false); }} spellCheck={false} autoFocus />
      {addr && !valid ? <div className="g-err">That is not a Solana address. Copy it again from your trading wallet.</div> : null}
      {ask && valid ? (
        <Confirm2 tone="cau" question="Money sent to the trading wallet goes to this address and cannot come back through this app. Is it the right wallet?" yes="Save address" onYes={async () => { await call("vault.gmgn.set", { address: addr.trim() }); setEdit(false); setAddr(""); setAsk(false); }} onNo={() => setAsk(false)} />
      ) : (
        <div className="row" style={{ gap: 6 }}>
          <button className="btn primary sm" disabled={!valid} onClick={() => setAsk(true)}>Save</button>
          {s.gmgn ? <button className="btn ghost sm" onClick={() => { setEdit(false); setAddr(""); }}>Cancel</button> : null}
        </div>
      )}
    </div>
  );
  if (!s.gmgn) {
    return (
      <div className="vt-card gmgn empty">
        <span className="cap">Trading wallet</span>
        <div className="e2-fine" style={{ margin: "4px 0 6px" }}>Not set. This is the wallet your Solana trading key trades and launches from. Set it here, on the Mac.</div>
        {form}
      </div>
    );
  }
  return (
    <WalletCard w={s.gmgn} role="Trading wallet">
      <div className="vt-oneway"><Icon name="warn" size={11} /><span>Money can go in. It never comes back out through this app: the app has no key for this wallet.</span></div>
      {edit ? form : <button className="btn sm ghost" style={{ alignSelf: "flex-start", marginTop: 4 }} onClick={() => setEdit(true)}>Change address</button>}
    </WalletCard>
  );
}

function BundleRow({ w, onErr }: { w: VaultWallet; onErr: (e: string | null) => void }) {
  const [edit, setEdit] = useState(false);
  const [name, setName] = useState(w.label);
  useEffect(() => setName(w.label), [w.label]);
  const set = async (p: { active?: boolean; label?: string }) => { onErr(null); try { await call("vault.wallet.set", { address: w.address, ...p }); setEdit(false); } catch (e) { onErr(errMsg(e)); } };
  return (
    <div className={"trow vt-row" + (w.active ? "" : " off")} data-aether-target={"wallet:" + w.address}>
      <div style={{ width: 52 }}><Switch on={w.active} onChange={(v) => set({ active: v })} /></div>
      <div style={{ width: 150, overflow: "visible" }}>
        {edit ? (
          <form onSubmit={(e) => { e.preventDefault(); void set({ label: name }); }}><input className="input" style={{ width: 138, height: 20 }} value={name} maxLength={24} autoFocus onChange={(e) => setName(e.target.value)} onBlur={() => (name.trim() && name !== w.label ? set({ label: name }) : setEdit(false))} onKeyDown={(e) => { if (e.key === "Escape") { setName(w.label); setEdit(false); } }} /></form>
        ) : <span className="vt-name" title="Rename" onClick={() => setEdit(true)}>{w.label}</span>}
      </div>
      <div className="grow e2-addr"><Copy text={w.address}>{f.short(w.address, 6)}</Copy><span className="mute" style={{ marginLeft: 8, fontSize: 10.5 }}>#{w.index}</span></div>
      <div style={{ width: 100, textAlign: "right" }} className="num">{f.sol(w.sol, 4)}</div>
    </div>
  );
}

/* ── moves ────────────────────────────────────────────────────────── */
interface Plan { lines: [string, ReactNode][]; total: number; ok: boolean; why?: string }
function MovesTab({ s }: { s: VaultStatus }) {
  const sources = [s.vault, ...s.wallets];
  const insideTo = [s.vault, ...s.wallets, ...(s.gmgn ? [s.gmgn] : [])];
  const active = s.wallets.filter((w) => w.active);
  const sweepable = s.wallets.filter((w) => w.sol > FEE * 2);
  return (
    <div className="vt-moves">
      <MoveCard s={s} title="Move" hint="Between your vault, your bundle wallets and your trading wallet." kind="move" from={sources} to={insideTo} />
      <MoveCard s={s} title="Fund all active wallets" hint={`Send the same amount from the vault to each of the ${active.length} bundle wallet${active.length === 1 ? "" : "s"} that are on.`} kind="fund" from={[s.vault]} to={active} />
      <MoveCard s={s} title="Sweep everything back to the vault" hint={sweepable.length ? `Empty ${sweepable.length} bundle wallet${sweepable.length === 1 ? "" : "s"} into the vault.` : "The bundle wallets are empty."} kind="sweep" from={sweepable} to={[s.vault]} />
      <MoveCard s={s} title="Send to trading wallet" hint={s.gmgn ? "Top up the wallet your Solana trading key trades and launches from. Money cannot come back out through this app." : "Set your trading wallet on the Wallets tab first."} kind="gmgn" from={sources} to={s.gmgn ? [s.gmgn] : []} />
      <MoveCard s={s} title="Withdraw to another address" hint="The only way money leaves your own wallets. Mac only. Check the address twice: a transfer cannot be undone." kind="withdraw" from={sources} to={[]} />
    </div>
  );
}

function MoveCard({ s, title, hint, kind, from, to }: { s: VaultStatus; title: string; hint: string; kind: "move" | "fund" | "sweep" | "gmgn" | "withdraw"; from: VaultWallet[]; to: VaultWallet[] }) {
  const [fromA, setFrom] = useState(from[0]?.address ?? "");
  const [toA, setTo] = useState("");
  const [amt, setAmt] = useState("");
  const [all, setAll] = useState(false);
  const [preview, setPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  useEffect(() => { if (!from.some((w) => w.address === fromA)) setFrom(from[0]?.address ?? ""); }, [from, fromA]);
  const toList = to.filter((w) => w.address !== fromA);
  const toSel = kind === "move" ? (toList.some((w) => w.address === toA) ? toA : toList[0]?.address ?? "") : kind === "gmgn" ? to[0]?.address ?? "" : kind === "withdraw" ? toA.trim() : "";
  const src = from.find((w) => w.address === fromA);
  const n = Number(amt);
  const label = (a: string) => labelOf(s, a);
  const plan = useMemo<Plan>(() => {
    if (kind === "fund") {
      const each = n, total = each * to.length + FEE * to.length;
      return { total, ok: to.length > 0 && each > 0 && total <= s.vault.sol, why: !to.length ? "No bundle wallet is on." : !(each > 0) ? "Type the amount for each wallet." : total > s.vault.sol ? `That needs ${total.toFixed(4)} SOL and the vault has ${s.vault.sol.toFixed(4)}.` : undefined,
        lines: [["From", `Vault (${f.sol(s.vault.sol, 4)} SOL)`], ["To", `${to.length} bundle wallet${to.length === 1 ? "" : "s"}: ${to.map((w) => w.label).join(", ")}`], ["Each", `${f.sol(each, 4)} SOL`], ["Network fees", `about ${f.sol(FEE * to.length, 6)} SOL`], ["Vault after", `${f.sol(s.vault.sol - total, 4)} SOL`]] };
    }
    if (kind === "sweep") {
      const total = from.reduce((a, w) => a + Math.max(0, w.sol - FEE), 0);
      return { total, ok: from.length > 0, why: from.length ? undefined : "Nothing to sweep.", lines: [...from.map((w) => [w.label, `${f.sol(Math.max(0, w.sol - FEE), 4)} SOL`] as [string, ReactNode]), ["Vault after", `${f.sol(s.vault.sol + total, 4)} SOL`]] };
    }
    const amount = all ? Math.max(0, (src?.sol ?? 0) - FEE) : n;
    const dest = kind === "withdraw" ? toA.trim() : toSel;
    const outside = kind === "withdraw";
    const destW = s.wallets.find((w) => w.address === dest) ?? (dest === s.vault.address ? s.vault : dest === s.gmgn?.address ? s.gmgn : undefined);
    const why = !src ? "Pick where the money comes from." : !dest ? (outside ? "Paste the address to send to." : "Pick where it goes.") : outside && !B58.test(dest) ? "That is not a Solana address." : outside && (destW || dest === s.vault.address) ? "That address is one of your own wallets. Use Move instead." : !(amount > 0) ? (all ? `${src.label} is empty.` : "Type an amount, or choose All.") : amount > src.sol - FEE + 1e-9 ? `${src.label} has ${f.sol(src.sol, 4)} SOL.` : undefined;
    return {
      total: amount, ok: !why, why,
      lines: [
        ["From", src ? `${src.label} (${f.sol(src.sol, 4)} SOL)` : f.DASH],
        ["To", outside ? <span className="mono sel" style={{ wordBreak: "break-all" }}>{dest || f.DASH}</span> : dest ? `${label(dest)}${destW ? ` (${f.sol(destW.sol, 4)} SOL)` : ""}` : f.DASH],
        ["Amount", all ? `all: ${f.sol(amount, 4)} SOL` : `${f.sol(amount, 4)} SOL`],
        ["Network fee", `about ${FEE} SOL`],
        ...(src ? [[`${src.label} after`, `${f.sol(src.sol - amount - FEE, 4)} SOL`] as [string, ReactNode]] : []),
        ...(destW && !outside ? [[`${destW.label || "Trading wallet"} after`, `${f.sol(destW.sol + amount, 4)} SOL`] as [string, ReactNode]] : []),
      ],
    };
  }, [kind, n, all, src, toSel, toA, s, from, to]); // eslint-disable-line
  const reset = () => { setPreview(false); setAmt(""); setAll(false); if (kind === "withdraw") setTo(""); };
  const run = async (phrase?: string) => {
    setBusy(true); setErr(null);
    try {
      let r: VaultTransfer | VaultTransfer[];
      if (kind === "fund") r = await call("vault.distribute", { solEach: n });
      else if (kind === "sweep") r = await call("vault.sweep", {});
      else if (kind === "withdraw") r = await call("vault.withdraw", { from: fromA, to: toA.trim(), sol: all ? "all" : n, confirm: phrase ?? "" });
      else r = await call("vault.transfer", { from: fromA, to: toSel, sol: all ? "all" : n });
      const xs = Array.isArray(r) ? r : [r];
      const sum = xs.reduce((a, x) => a + x.sol, 0);
      const dry = xs.every((x) => x.status === "dry_run");
      setDone(dry ? `Dry run done: it would have sent ${f.sol(sum, 4)} SOL in ${xs.length} transfer${xs.length === 1 ? "" : "s"}. Nothing was sent.` : `Sent ${f.sol(sum, 4)} SOL in ${xs.length} transfer${xs.length === 1 ? "" : "s"}. Waiting for the network to confirm.`);
      reset();
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  const danger = kind === "withdraw";
  const busyAttr = preview || amt || (kind === "withdraw" && toA) ? { "data-aether-busy": "" } : {};
  const needsAmount = kind !== "sweep";
  const canFrom = kind === "move" || kind === "gmgn" || kind === "withdraw";
  return (
    <div className={"vt-mc" + (danger ? " danger" : "")} {...busyAttr} data-aether-target={"vault:move:" + kind}>
      <div className="vt-mh"><span className="vt-mt">{danger ? <Icon name="warn" size={12} /> : null}{title}</span></div>
      <div className="e2-fine" style={{ marginBottom: 8 }}>{hint}</div>
      {!preview ? (
        <div className="vt-mf">
          {canFrom ? (
            <div className="e2-field"><label>From</label>
              <select className="input" value={fromA} onChange={(e) => setFrom(e.target.value)}>{from.map((w) => <option key={w.address} value={w.address}>{w.label} · {f.sol(w.sol, 4)} SOL</option>)}</select>
            </div>
          ) : null}
          {kind === "move" ? (
            <div className="e2-field"><label>To</label>
              <select className="input" value={toSel} onChange={(e) => setTo(e.target.value)}>{toList.map((w) => <option key={w.address} value={w.address}>{w.role === "gmgn" ? "Trading wallet" : w.label}</option>)}</select>
            </div>
          ) : null}
          {kind === "withdraw" ? (
            <div className="e2-field" style={{ gridColumn: "1 / -1" }}><label>To this outside address</label>
              <input className="input mono" value={toA} onChange={(e) => setTo(e.target.value.trim())} placeholder="Solana address" spellCheck={false} />
            </div>
          ) : null}
          {needsAmount ? (
            <div className="e2-field"><label>{kind === "fund" ? "Each wallet gets" : "Amount"}</label>
              <div className="row" style={{ gap: 4 }}>
                <input className="input mono" style={{ width: 96, textAlign: "right" }} value={all ? "" : amt} disabled={all} placeholder={all ? "all" : "0.00"} onChange={(e) => setAmt(e.target.value.replace(/[^0-9.]/g, ""))} />
                <span className="e2-fine">SOL</span>
                {kind !== "fund" ? <button className={"btn sm" + (all ? " on" : "")} onClick={() => setAll((v) => !v)}>All</button> : null}
              </div>
            </div>
          ) : null}
          <div className="vt-mgo">
            <button className={"btn " + (danger ? "danger" : "")} disabled={(kind !== "sweep" && !plan.ok) || (kind === "sweep" && !from.length) || (kind === "gmgn" && !to.length)} onClick={() => { setPreview(true); setDone(null); setErr(null); }}>Preview</button>
          </div>
          {plan.why && (amt || all || (kind === "withdraw" && toA)) ? <div className="g-err" style={{ gridColumn: "1 / -1" }}>{plan.why}</div> : null}
        </div>
      ) : (
        <div className="vt-pv">
          <div className="kv">{plan.lines.map(([k, v], i) => <Fragment key={i}><div className="k">{k}</div><div className="v">{v}</div></Fragment>)}</div>
          <div className={"vt-dry " + (s.armed ? "real" : "")}>{s.armed ? <><Icon name="warn" size={12} />Real transfer: this sends SOL on Solana and cannot be undone.</> : <><Icon name="eye" size={12} />Dry run: nothing is sent. Real transfers are off.</>}</div>
          {danger ? (
            <TypedConfirm phrase="WITHDRAW" title={`Send ${f.sol(plan.total, 4)} SOL out of your wallets`} action={s.armed ? "Withdraw" : "Run the dry run"} onCancel={() => setPreview(false)} onConfirm={(_) => run("WITHDRAW")}>
              The money goes to an address this app does not control. It cannot be brought back.
            </TypedConfirm>
          ) : (
            <div className="row" style={{ gap: 6 }}>
              <button className={"btn " + (s.armed ? "danger solidneg" : "primary")} disabled={busy || !plan.ok} onClick={() => run()}>{busy ? "Working…" : s.armed ? "Send" : "Run the dry run"}</button>
              <button className="btn ghost" onClick={() => setPreview(false)}>Back</button>
            </div>
          )}
        </div>
      )}
      {done ? <div style={{ marginTop: 8 }}><Note tone="pos" icon>{done}</Note></div> : null}
      {err ? <div style={{ marginTop: 8 }}><Note tone="neg" icon>{err}</Note></div> : null}
    </div>
  );
}

/* ── history ──────────────────────────────────────────────────────── */
function HistoryTab({ s }: { s: VaultStatus }) {
  const q = useRpc<VaultTransfer[]>("vault.transfers", { limit: 200 });
  const [rows, setRows] = useState<VaultTransfer[]>([]);
  useEffect(() => { if (q.data) setRows(q.data); }, [q.data]);
  useEffect(() => on("vault.transfer", (t) => setRows((xs) => { const i = xs.findIndex((x) => x.id === t.id); if (i >= 0) { const n = xs.slice(); n[i] = t; return n; } return [t, ...xs].slice(0, 400); })), []);
  if (!rows.length) return <Empty title={q.loading ? "Loading" : "No transfers yet"} icon="vault">Moves, dry runs included, are listed here.</Empty>;
  return (
    <>
      <div className="thead"><div style={{ width: 92 }}>When</div><div style={{ width: 70 }}>What</div><div className="grow">From → to</div><div style={{ width: 84, textAlign: "right" }}>SOL</div><div style={{ width: 92, textAlign: "right" }}>By</div><div style={{ width: 82, textAlign: "right" }}>Status</div></div>
      {rows.map((t) => {
        const [w, tone] = STATUS[t.status];
        return (
          <div key={t.id} className={"trow" + (t.kind === "withdraw" ? " vt-wd" : "")} title={t.error || t.sig || ""}>
            <div style={{ width: 92 }} className="num mute">{f.date(t.at)} {f.hhmm(t.at)}</div>
            <div style={{ width: 70 }}>{KIND[t.kind]}</div>
            <div className="grow ellipsis">{labelOf(s, t.from)} <span className="mute">→</span> {labelOf(s, t.to)}</div>
            <div style={{ width: 84, textAlign: "right" }} className="num">{f.sol(t.sol, 4)}</div>
            <div style={{ width: 92, textAlign: "right" }} className={t.by === "agent" ? "agent" : "dim"}>{t.by === "agent" ? "agent" : "you"}{t.via !== "desktop" && t.via !== "agent" ? " · " + t.via : ""}</div>
            <div style={{ width: 82, textAlign: "right" }}><span className={"chip " + tone}>{w}</span></div>
          </div>
        );
      })}
    </>
  );
}

/* ── recovery phrase ──────────────────────────────────────────────── */
function PhraseTab({ s }: { s: VaultStatus }) {
  const otp = useRpc<{ enrolled: boolean }>("totp.status", {}, { enabled: useHas("totp.status") === true });
  const [step, setStep] = useState<"intro" | "confirm" | "words" | "check" | "done">("intro");
  const [words, setWords] = useState<string[] | null>(null);
  const [ask, setAsk] = useState<number[]>([]);
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => () => { setWords(null); }, []); // the words leave memory with the screen
  const hide = () => { setWords(null); setAnswers({}); setStep("intro"); };
  const pick = () => { const xs = new Set<number>(); while (xs.size < 3) xs.add(1 + Math.floor(Math.random() * 12)); return [...xs].sort((a, b) => a - b); };
  const check = async () => {
    setBusy(true); setErr(null);
    try { await call("vault.seed.confirm", { words: Object.fromEntries(ask.map((i) => [i, (answers[i] ?? "").trim().toLowerCase()])) }); setWords(null); setAnswers({}); setStep("done"); }
    catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  const busyAttr = step !== "intro" && step !== "done" ? { "data-aether-busy": "" } : {};
  return (
    <div className="e2-sec vt-phrase" {...busyAttr}>
      <div className="e2-sh"><span className="cap">Recovery phrase</span>{s.seedBackedUp ? <span className="chip pos">backed up</span> : <span className="chip cau">not backed up</span>}</div>
      {step === "intro" || step === "confirm" ? (
        <>
          <p className="e2-p">Twelve words rebuild every wallet in your vault, on any wallet app, if this Mac is lost. Anyone who has them can take the money.</p>
          <ul className="vt-rules">
            <li>Write them on paper, in order. Keep the paper somewhere safe.</li>
            <li>Do not take a screenshot or a photo. Do not save them in a file, a note or a chat.</li>
            <li>This app, the agent and your phone never ask for these words.</li>
          </ul>
          {step === "intro" ? (
            <button className="btn primary" onClick={() => { setStep("confirm"); setErr(null); }} data-aether-target="btn:vault:seed"><Icon name="eye" size={11} />{s.seedBackedUp ? "Show the phrase again" : "Show the phrase"}</button>
          ) : (
            <TypedConfirm tone="cau" phrase="SHOW SEED" code={!!otp.data?.enrolled} title="Show the recovery phrase on this screen" action="Show the words" onCancel={() => setStep("intro")}
              onConfirm={async (code) => { const r = await call("vault.seed.reveal", { confirm: "SHOW SEED", ...(code ? { code } : {}) }); setWords(r.words); setAsk(pick()); setStep("words"); }}>
              Make sure nobody can see your screen and nothing is recording it.{otp.data?.enrolled ? " Also type a code from your authenticator app." : ""}
            </TypedConfirm>
          )}
        </>
      ) : null}
      {step === "words" && words ? (
        <>
          <div className="vt-warn"><Icon name="warn" size={13} /><span>Do not take a screenshot. Write the words on paper, in this order.</span></div>
          <div className="vt-words" onCopy={(e) => e.preventDefault()} onContextMenu={(e) => e.preventDefault()}>
            {words.map((w, i) => <div key={i} className="vt-word"><span className="i">{i + 1}</span><span className="w">{w}</span></div>)}
          </div>
          <div className="row" style={{ gap: 6, marginTop: 10 }}>
            <button className="btn primary" onClick={() => { setStep("check"); setErr(null); }}>I wrote them down</button>
            <button className="btn ghost" onClick={hide}>Hide</button>
          </div>
        </>
      ) : null}
      {step === "check" ? (
        <form onSubmit={(e) => { e.preventDefault(); void check(); }}>
          <p className="e2-p">Check your paper. Type the words asked for.</p>
          <div className="vt-check">
            {ask.map((i) => (
              <div key={i} className="e2-field"><label>Word {i}</label>
                <input className="input mono" autoFocus={i === ask[0]} value={answers[i] ?? ""} onChange={(e) => setAnswers((a) => ({ ...a, [i]: e.target.value }))} spellCheck={false} autoComplete="off" autoCapitalize="off" />
              </div>
            ))}
          </div>
          {err ? <div style={{ marginTop: 8 }}><Note tone="neg" icon>{err}</Note></div> : null}
          <div className="row" style={{ gap: 6, marginTop: 10 }}>
            <button className="btn primary" disabled={busy || ask.some((i) => !(answers[i] ?? "").trim())}>Check</button>
            <button type="button" className="btn ghost" onClick={() => { setStep("words"); setErr(null); }}>Show the words again</button>
            <button type="button" className="btn ghost" onClick={hide}>Cancel</button>
          </div>
        </form>
      ) : null}
      {step === "done" ? (
        <>
          <Note tone="pos" icon>Backed up. Keep the paper somewhere safe; it is the only copy outside this Mac's Keychain.</Note>
          {!s.armed ? <div className="e2-fine" style={{ marginTop: 8 }}>Real transfers can now be turned on with Arm at the top.</div> : null}
          <button className="btn ghost sm" style={{ marginTop: 8 }} onClick={() => setStep("intro")}>Done</button>
        </>
      ) : null}
      {err && step !== "check" ? <div style={{ marginTop: 8 }}><Note tone="neg" icon>{err}</Note></div> : null}
    </div>
  );
}

/* ── the agent's authority ────────────────────────────────────────── */
function AgentTab({ s }: { s: VaultStatus }) {
  const [ask, setAsk] = useState(false);
  const [limit, setLimit] = useState(String(s.agent.dailySol));
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => setLimit(String(s.agent.dailySol)), [s.agent.dailySol]);
  const set = async (on: boolean, daily?: number) => { setErr(null); try { await call("vault.authority", { on, ...(daily !== undefined ? { dailySol: daily } : {}) }); setAsk(false); if (daily !== undefined) { setSaved(true); setTimeout(() => setSaved(false), 2000); } } catch (e) { setErr(errMsg(e)); } };
  const n = Number(limit);
  return (
    <div className="e2-sec" style={{ borderBottom: 0 }}>
      <div className="e2-sh"><span className="cap">What the agent may do with the vault</span></div>
      <div className={"caution" + (s.agent.authority ? " on" : "")} style={{ maxWidth: 640 }}>
        <Icon name="warn" size={13} />
        <div className="grow">
          <div className="caution-l">Let the agent move money inside the vault</div>
          <div className="caution-h">Fund and sweep the bundle wallets and top up the trading wallet, up to the daily limit below. It can never withdraw, make wallets, see the recovery phrase or turn on real transfers.</div>
        </div>
        <span className={"chip" + (s.agent.authority ? " cau" : "")}>{s.agent.authority ? "allowed" : "off"}</span>
        <Switch on={s.agent.authority} onChange={(v) => (v ? setAsk(true) : set(false))} />
      </div>
      {ask ? <div style={{ maxWidth: 640, marginTop: 6 }}><Confirm2 tone="cau" question={<>Let the agent move up to <b className="num">{f.sol(Number(limit) || s.agent.dailySol, 2)} SOL</b> a day between your own wallets?</>} yes="Allow" onYes={() => set(true, Number(limit) || s.agent.dailySol)} onNo={() => setAsk(false)} /></div> : null}
      <div className="e2-swrow" style={{ maxWidth: 640, marginTop: 8 }}>
        <div className="grow"><div className="t">Daily limit</div><div className="h">Counts every move the agent makes, dry runs included.</div></div>
        <form className="row" style={{ gap: 4 }} onSubmit={(e) => { e.preventDefault(); if (n >= 0) void set(s.agent.authority, n); }}>
          <input className="input mono" style={{ width: 70, textAlign: "right" }} value={limit} onChange={(e) => setLimit(e.target.value.replace(/[^0-9.]/g, ""))} />
          <span className="e2-fine">SOL a day</span>
          <button className="btn sm" disabled={!(n >= 0) || n === s.agent.dailySol}>Save</button>
          {saved ? <span className="pos" style={{ fontSize: 11 }}>saved</span> : null}
        </form>
      </div>
      <div style={{ maxWidth: 640, marginTop: 10 }}>
        <div className="row" style={{ marginBottom: 4 }}><span className="cap sm">Used today</span><span className="grow" /><span className="num" style={{ fontSize: 11.5 }}>{f.sol(s.agent.usedTodaySol, 3)} of {f.sol(s.agent.dailySol, 2)} SOL</span></div>
        <Gauge value={s.agent.usedTodaySol} max={Math.max(0.0001, s.agent.dailySol)} tone={s.agent.usedTodaySol >= s.agent.dailySol ? "neg" : "cau"} />
      </div>
      {err ? <div style={{ marginTop: 8 }}><Note tone="neg" icon>{err}</Note></div> : null}
      <div className="e2-fine" style={{ marginTop: 12, maxWidth: 640 }}>While real transfers are off, the agent's moves are dry runs like yours. RPC: {s.rpc === "custom" ? "your own Solana RPC" : "the public Solana RPC (set your own in Keys for better reliability)"}.</div>
    </div>
  );
}
