/**
 * Remote.tsx — the phone link. The Mac dials out to the owner's relay; a phone
 * pairs with a code and a six-digit check, then sees and controls the agent
 * through an end-to-end encrypted tunnel. This app turns the link on and off,
 * pairs phones, lists them, sets what a phone may do, adds the authenticator
 * (TOTP) the phone must use for money and approvals, sets notifications, and
 * shows every action a phone asked for. Everything here is Mac only.
 * The pairing code is a charter card: this Mac to your phone, the code in
 * large figures, the QR on the seal.
 */
import { useEffect, useState } from "react";
import type { RemoteLogEntry, RemotePerms, RemoteStatus, TotpStatus } from "../../../../shared/contract.ts";
import { call, on, errMsg } from "../lib/bridge.ts";
import { useRpc, useHas } from "../lib/query.ts";
import * as f from "../lib/fmt.ts";
import { hostOf } from "../lib/media.ts";
import { actionWords, codeWords } from "../lib/words.ts";
import { Gate, Switch, Seg, Empty, useNow, Charter, Tally, Arrow } from "../ui/kit.tsx";
import { Confirm2, CodeField, Note } from "../ui/Guard.tsx";
import { Qr } from "../ui/Qr.tsx";
import { Icon } from "../ui/icons.tsx";
import { TitleSlot, useWin } from "../os/Window.tsx";
import "./remote.css";

type Tab = "link" | "phones" | "perms" | "otp" | "alerts" | "log";
const STATE: Record<RemoteStatus["state"], [string, "pos" | "cau" | "neg" | ""]> = { off: ["off", ""], connecting: ["connecting", "cau"], online: ["online", "pos"], offline: ["offline", "cau"], error: ["error", "neg"] };

export default function Remote() {
  const ok = useHas("remote.status", "remote.enable");
  return (
    <Gate ok={ok} module="Remote" methods={["remote.status", "remote.enable", "remote.pair.start", "totp.status"]}>
      <Body />
    </Gate>
  );
}

function Body() {
  const win = useWin();
  const st = useRpc<RemoteStatus>("remote.status", {}, { refreshMs: 20_000 });
  const { set } = st;
  const [tab, setTab] = useState<Tab>((win.params.tab as Tab) || "link");
  const [picked, setPicked] = useState(!!win.params.tab);
  useEffect(() => on("remote.status", (x) => set(x)), [set]);
  useEffect(() => { if (win.params.tab) { setTab(win.params.tab as Tab); setPicked(true); } }, [win.params.tab, win.params.askAt]);
  const s = st.data;
  // first look: the link tab while off, the phones tab once on
  useEffect(() => { if (s && !picked) { setTab(s.enabled ? "phones" : "link"); setPicked(true); } }, [s, picked]);
  if (!s) return <div className="empty"><span className="cap">{st.error ? st.error.message : "Loading"}</span></div>;
  const [word, tone] = STATE[s.state];
  const asking = !!s.pairing?.request;
  const tabs: [Tab, string, number | null, boolean?][] = [
    ["link", "Link", null], ["phones", "Phones", s.devices.length, asking], ["perms", "Permissions", null], ["otp", "Authenticator", null], ["alerts", "Alerts", null], ["log", "Log", null],
  ];
  return (
    <div className="rm col" style={{ flex: 1 }}>
      <TitleSlot>
        <span className={"chip " + (tone || "solid")}>{word}</span>
        {s.sessions ? <span className="chip pos">{s.sessions} connected</span> : null}
      </TitleSlot>
      <div className="e2-tabs">
        {tabs.map(([id, label, n, hot]) => (
          <button key={id} className={tab === id ? "on" : ""} onClick={() => setTab(id)}>
            {label}{hot ? <span className="n hot">1</span> : n ? <span className="n">{n}</span> : null}
          </button>
        ))}
      </div>
      <div className="scroll">
        {tab === "link" ? <LinkTab s={s} onGo={setTab} /> : null}
        {tab === "phones" ? <PhonesTab s={s} onGo={setTab} /> : null}
        {tab === "perms" ? <PermsTab s={s} onGo={setTab} /> : null}
        {tab === "otp" ? <OtpTab s={s} ask={win.params.askMethod ? { device: String(win.params.askDevice || "your phone"), method: String(win.params.askMethod), at: Number(win.params.askAt) || 0 } : null} /> : null}
        {tab === "alerts" ? <AlertsTab s={s} /> : null}
        {tab === "log" ? <LogTab devices={s.devices.length} /> : null}
      </div>
    </div>
  );
}

/* ── link ─────────────────────────────────────────────────────────── */
function LinkTab({ s, onGo }: { s: RemoteStatus; onGo: (t: Tab) => void }) {
  const [relay, setRelay] = useState(s.relayUrl);
  const [name, setName] = useState(s.name);
  const [editRelay, setEditRelay] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  useEffect(() => { setName(s.name); }, [s.name]);
  useEffect(() => { if (!editRelay) setRelay(s.relayUrl); }, [s.relayUrl, editRelay]);
  const run = async (p: { on: boolean; relayUrl?: string; name?: string }, note?: string) => {
    setBusy(true); setErr(null); setSaved(null);
    try { await call("remote.enable", p); if (note) { setSaved(note); setTimeout(() => setSaved(null), 2500); } setEditRelay(false); } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  const [word, tone] = STATE[s.state];
  const line = s.state === "online" ? `Connected to ${hostOf(s.relayUrl) || "the relay"}. Your phone can reach the agent.`
    : s.state === "connecting" ? `Reaching ${hostOf(s.relayUrl) || "the relay"}…`
    : s.state === "offline" ? "The relay is not answering. The agent keeps trying; nothing on this Mac is open while it waits."
    : s.state === "error" ? (s.lastError || "The relay refused the connection.")
    : relay.trim() ? "No phone can reach the agent. Switch it on to connect to your relay." : "No phone can reach the agent. Type your relay address below, then switch it on.";
  const dirtyName = name.trim() !== s.name;
  return (
    <>
      <div className="e2-sec">
        <div className="e2-sh"><span className="cap">Phone link</span></div>
        <p className="e2-p">Use Aether from your phone, anywhere. Your Mac dials out to your relay, nothing listens on your Mac, and your phone talks to it through an encrypted tunnel that the relay cannot read.</p>
        <div className={"rm-state " + tone} data-aether-target="remote:state">
          <span className={"e2-lamp " + tone} />
          <div className="grow" style={{ minWidth: 0 }}>
            <div className="rm-sw">{s.enabled ? word.charAt(0).toUpperCase() + word.slice(1) : "Off"}</div>
            <div className="rm-sl sel">{line}</div>
          </div>
          <Switch on={s.enabled} disabled={busy || (!s.enabled && !relay.trim())} onChange={(v) => run(v ? { on: true, relayUrl: relay.trim(), name: name.trim() || s.name } : { on: false })}
            title={!s.enabled && !relay.trim() ? "Type your relay address first" : undefined} />
        </div>
        {err ? <div style={{ marginTop: 8 }}><Note tone="neg" icon>{err}</Note></div> : null}
      </div>
      <div className="e2-sec">
        <div className="rm-grid">
          <div className="e2-field">
            <label>Relay address{s.enabled && !editRelay ? <><span className="grow" /><button className="btn sm ghost" onClick={() => setEditRelay(true)}>Change</button></> : null}</label>
            {s.enabled && !editRelay
              ? <div className="rm-ro mono sel">{s.relayUrl}</div>
              : (
                <form className="row" style={{ gap: 6 }} onSubmit={(e) => { e.preventDefault(); if (s.enabled) void run({ on: true, relayUrl: relay.trim() }, "relay saved"); }}>
                  <input className="input mono grow" value={relay} onChange={(e) => setRelay(e.target.value)} placeholder="https://aether-app.xyz" spellCheck={false} autoComplete="off" />
                  {s.enabled ? <><button className="btn primary" disabled={busy || !relay.trim()}>Save</button><button type="button" className="btn ghost" onClick={() => setEditRelay(false)}>Cancel</button></> : null}
                </form>
              )}
            {!s.relayUrl && !s.enabled ? <div className="e2-fine">Use https://aether-app.xyz, or the address of a relay you run yourself. Paste it here, then turn the link on.</div> : null}
          </div>
          <div className="e2-field">
            <label>Name on your phone</label>
            <form className="row" style={{ gap: 6 }} onSubmit={(e) => { e.preventDefault(); if (dirtyName && name.trim()) void run({ on: s.enabled, name: name.trim() }, "name saved"); }}>
              <input className="input grow" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} placeholder="Aether on the Mac" />
              <button className="btn" disabled={busy || !dirtyName || !name.trim()}>Save</button>
            </form>
            <div className="e2-fine">{saved ? <span className="pos">{saved}</span> : "How this agent is called in the phone app."}</div>
          </div>
        </div>
      </div>
      <div className="e2-sec">
        <div className="e2-sh"><span className="cap">How it stays private</span></div>
        <ul className="rm-list">
          <li><Icon name="security" size={12} />Your Mac makes the connection, out to the relay. No port is opened on this Mac.</li>
          <li><Icon name="lock" size={12} />Messages are locked on your Mac and on your phone. The relay passes them on and cannot read them.</li>
          <li><Icon name="warn" size={12} />Notifications are the exception: their short text passes through the relay and the phone maker's push service. Set them to Private on the Alerts tab to hide the details.</li>
        </ul>
        {s.enabled ? <button className="gilt" style={{ marginTop: 8 }} onClick={() => onGo("phones")}><Arrow size={15} />Pair a phone</button> : null}
      </div>
    </>
  );
}

/** The page a phone opens from the pairing QR: the relay's agent page, with the code along. */
function pairUrl(relay: string, code: string) {
  const base = (relay || "https://aether-app.xyz").replace(/\/+$/, "");
  return base + "/agent?pair=" + encodeURIComponent(code);
}

/* ── phones ───────────────────────────────────────────────────────── */
function PhonesTab({ s, onGo }: { s: RemoteStatus; onGo: (t: Tab) => void }) {
  const now = useNow(1000);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [rm, setRm] = useState<string | null>(null);
  const [unpairAll, setUnpairAll] = useState(false);
  const act = async (m: "remote.pair.start" | "remote.pair.cancel", p = {}) => { setBusy(true); setErr(null); try { await call(m, p); } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); } };
  if (!s.enabled) {
    return <Empty title="The phone link is off" icon="remote">Turn it on first. <button className="btn sm" style={{ marginLeft: 6 }} onClick={() => onGo("link")}>Open Link</button></Empty>;
  }
  const pr = s.pairing;
  const left = pr ? pr.expiresAt - now : 0;
  return (
    <>
      <div className="e2-sec rm-pair" {...(pr ? { "data-aether-busy": "" } : {})}>
        <div className="e2-sh"><span className="cap">Pair a phone</span></div>
        {!pr ? (
          <>
            <p className="e2-p">Opens a code for five minutes. On your phone, open <b className="sel">{hostOf(s.relayUrl) || "your relay"}</b>, sign in, choose Add a computer and type the code.</p>
            <button className="gilt" disabled={busy || s.state !== "online"} onClick={() => act("remote.pair.start")} data-aether-target="btn:remote:pair"><Arrow size={15} />Get a pairing code for your phone</button>
            {s.state !== "online" ? <div className="e2-fine" style={{ marginTop: 6 }}>Wait until the link says Online.</div> : null}
          </>
        ) : !pr.request ? (
          <Charter className="rm-pass"
            body={
              <div className="rm-route">
                <div className="rm-leg">
                  <div><span className="cap">From</span><b className="ellipsis">{s.name || "This Mac"}</b></div>
                  <span className="rm-arrow"><Arrow size={22} /></span>
                  <div><span className="cap">To</span><b className="ellipsis">Your phone</b></div>
                </div>
                <span className="cap">Pairing code</span>
                <div className="rm-code sel" aria-label={"Pairing code " + pr.code}><Tally value={pr.code} /></div>
                <div className="rm-legs">
                  <div><span className="cap">Relay</span><b className="sel">{hostOf(s.relayUrl) || "your relay"}</b></div>
                  <div><span className="cap">Code expires in</span><b className="num">{left > 0 ? f.countdown(left) : "Closed"}</b></div>
                </div>
                <div className="row" style={{ gap: 8 }}><span className="rm-wait" /><span style={{ fontSize: 12.5 }}>On your phone, open <b className="sel">{hostOf(s.relayUrl)}</b>, sign in, choose Add a computer and type this code.</span></div>
              </div>
            }
            seal={
              <>
                <Qr text={pairUrl(s.relayUrl, pr.code)} size={132} label="Scan to open the relay on your phone" />
                <span className="cap" style={{ textAlign: "center", maxWidth: 140 }}>Scan to open it on your phone</span>
                <button className="btn sm" disabled={busy} onClick={() => act("remote.pair.cancel")}>Cancel</button>
              </>
            } />
        ) : (
          <SasCheck s={s} left={left} onErr={setErr} />
        )}
        {err ? <div style={{ marginTop: 8 }}><Note tone="neg" icon>{err}</Note></div> : null}
      </div>
      <div className="bar sub"><span className="cap">Paired phones</span><span className="num mute">{s.devices.length}</span><span className="grow" />{s.owner ? <span className="dim ellipsis" style={{ fontSize: 11.5 }}>account <b className="sel" style={{ color: "var(--text2)" }}>{s.owner}</b></span> : null}</div>
      {s.devices.length ? s.devices.map((d) => (
        <div key={d.id} className={"rm-dev" + (rm === d.id ? " confirm" : "")}>
          <span className={"e2-lamp " + (d.online ? "pos" : "")} title={d.online ? "online now" : "not connected"} />
          <div className="grow" style={{ minWidth: 0 }}>
            <div className="rm-dn ellipsis sel">{d.name}</div>
            <div className="rm-dm">{d.account} · added {f.date(d.addedAt)} · {d.online ? "online now" : d.lastSeenAt ? "seen " + f.ago(d.lastSeenAt, now) + " ago" : "never seen"}</div>
          </div>
          {rm === d.id ? null : <button className="btn sm" onClick={() => setRm(d.id)}>Remove</button>}
          {rm === d.id ? <div className="rm-dc"><Confirm2 question={<>Remove <b>{d.name}</b>? It loses access at once.</>} yes="Remove" onYes={async () => { await call("remote.device.remove", { id: d.id }); setRm(null); }} onNo={() => setRm(null)} /></div> : null}
        </div>
      )) : <div className="rm-none">No phone is paired.</div>}
      {s.devices.length || s.owner ? (
        <div className="e2-sec" style={{ borderBottom: 0 }}>
          {unpairAll
            ? <Confirm2 question="Forget the account and every phone? They all lose access at once, and you pair again from the start." yes="Unpair everything" onYes={async () => { await call("remote.unpair", {}); setUnpairAll(false); }} onNo={() => setUnpairAll(false)} />
            : <button className="btn danger sm" onClick={() => setUnpairAll(true)}>Unpair everything</button>}
        </div>
      ) : null}
    </>
  );
}

function SasCheck({ s, left, onErr }: { s: RemoteStatus; left: number; onErr: (e: string | null) => void }) {
  const rq = s.pairing!.request!;
  const [busy, setBusy] = useState(false);
  const answer = async (allow: boolean) => { setBusy(true); onErr(null); try { await call("remote.pair.confirm", { id: rq.id, allow }); } catch (e) { onErr(errMsg(e)); } finally { setBusy(false); } };
  return (
    <div className="rm-sas" role="dialog" aria-label="Check the pairing number">
      <div className="rm-who"><b className="sel">{rq.account}</b> wants to add <b className="sel">{rq.deviceName}</b>.</div>
      <div className="rm-digits sel" aria-label={"Number " + rq.sas}>{rq.sas.split(" ").map((g, i) => <span key={i}>{g}</span>)}</div>
      <div className="rm-q">Does your phone show the same number?</div>
      <div className="row" style={{ gap: 8, justifyContent: "center" }}>
        <button className="gilt" disabled={busy || left <= 0} onClick={() => answer(true)} data-aether-target="btn:remote:confirm">Yes, pair this phone</button>
        <button className="quiet" disabled={busy} onClick={() => answer(false)}>No, reject</button>
      </div>
      <div className="e2-fine" style={{ textAlign: "center", maxWidth: 380 }}>If the numbers are different, reject it: someone else may be trying to pair. {left > 0 ? <>Answer within <span className="num">{f.countdown(left)}</span>.</> : "This request has expired."}</div>
    </div>
  );
}

/* ── permissions ──────────────────────────────────────────────────── */
const PERMS: { k: keyof RemotePerms; t: string; h: string; warn?: string }[] = [
  { k: "chat", t: "Chat with the agent", h: "Send messages and read the replies." },
  { k: "trade", t: "Trade on paper", h: "Start and stop the trader, buy and sell with paper money." },
  { k: "liveTrade", t: "Trade with real money", h: "The same with real SOL, while this Mac is armed for live trading (Solana only; BNB Chain is paper only for now).", warn: "Real money. Your phone can buy and sell while live trading is armed." },
  { k: "cook", t: "Launch coins", h: "Turn cooking on, edit launch settings, answer the agent's proposals and launch.", warn: "Launches spend real SOL when this Mac has armed real launches." },
  { k: "vault", t: "Move money in the vault", h: "Switch bundle wallets on and off and move SOL between your own wallets. Always asks for an authenticator code.", warn: "Moves real SOL between your wallets when the vault is armed. Money never leaves your own wallets from a phone." },
  { k: "approve", t: "Answer approvals", h: "Say yes or no when the agent wants to run a command or script on this Mac. Asks for an authenticator code.", warn: "A yes from your phone runs the command on this Mac." },
];

function PermsTab({ s, onGo }: { s: RemoteStatus; onGo: (t: Tab) => void }) {
  const [ask, setAsk] = useState<keyof RemotePerms | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const set = async (k: keyof RemotePerms, v: boolean) => { setErr(null); try { await call("remote.perms", { patch: { [k]: v } }); setAsk(null); } catch (e) { setErr(errMsg(e)); } };
  return (
    <>
      <div className="e2-banner you"><Icon name="eye" size={13} /><span>A paired phone can always see everything, and can always stop: the panic button and turning cooking off need no switch.</span></div>
      <div className="e2-sec">
        <div className="e2-sh"><span className="cap">What a phone may do</span></div>
        {PERMS.map((p) => (
          <div key={p.k} className="e2-swrow" data-aether-target={"perm:" + p.k}>
            <div className="grow" style={{ minWidth: 0 }}>
              <div className="t">{p.t}</div>
              <div className="h">{p.h}</div>
              {p.warn ? <div className="w"><Icon name="warn" size={11} /><span>{p.warn}</span></div> : null}
              {(p.k === "vault" || p.k === "approve") && !s.otp.enrolled && s.perms[p.k] ? <div className="w neg"><Icon name="warn" size={11} /><span>No authenticator yet, so the phone is refused every time. <button className="btn sm" onClick={() => onGo("otp")}>Add one</button></span></div> : null}
              {ask === p.k ? <div style={{ marginTop: 6 }}><Confirm2 tone="cau" question={<>Let your phone {p.t.toLowerCase()}?</>} yes="Allow" onYes={() => set(p.k, true)} onNo={() => setAsk(null)} /></div> : null}
            </div>
            {p.warn && s.perms[p.k] ? <span className="chip cau">allowed</span> : null}
            <Switch on={s.perms[p.k]} onChange={(v) => (v && p.warn ? setAsk(p.k) : set(p.k, v))} />
          </div>
        ))}
        {err ? <Note tone="neg" icon>{err}</Note> : null}
      </div>
      <div className="e2-sec" style={{ borderBottom: 0 }}>
        <div className="e2-sh"><span className="cap">Never from a phone</span></div>
        <p className="e2-p" style={{ margin: 0 }}>Turning on real money (trading, launches, the vault), keys, the recovery phrase, withdrawals to other addresses, the trading wallet address and these switches. Those happen on this Mac only.</p>
      </div>
    </>
  );
}

/* ── authenticator ────────────────────────────────────────────────── */
function OtpTab({ s, ask }: { s: RemoteStatus; ask: { device: string; method: string; at: number } | null }) {
  const st = useRpc<TotpStatus>("totp.status", {}, { deps: [s.otp.enrolled] });
  const [enr, setEnr] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState("");
  const [off, setOff] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [win, setWin] = useState(String(s.otp.windowSec));
  const [done, setDone] = useState(false);
  useEffect(() => setWin(String(s.otp.windowSec)), [s.otp.windowSec]);
  useEffect(() => () => setEnr(null), []); // the secret leaves memory with the screen
  const t = st.data;
  const enrolled = t?.enrolled ?? s.otp.enrolled;
  const run = async (fn: () => Promise<unknown>) => { setBusy(true); setErr(null); try { await fn(); } catch (e) { setErr(errMsg(e)); setCode(""); } finally { setBusy(false); } };
  const start = () => run(async () => { setEnr(await call("totp.enroll.start", {})); setCode(""); setDone(false); });
  const confirm = () => run(async () => { await call("totp.enroll.confirm", { code }); setEnr(null); setCode(""); setDone(true); st.reload(); });
  const disable = () => run(async () => { await call("totp.disable", { code }); setOff(false); setCode(""); setDone(false); st.reload(); });
  const saveWin = async (n: number) => { setErr(null); try { await call("remote.settings", { patch: { otpWindowSec: n } }); } catch (e) { setErr(errMsg(e)); setWin(String(s.otp.windowSec)); } };
  const fresh = ask && Date.now() - ask.at < 10 * 60_000;
  return (
    <>
      {fresh && !enrolled ? (
        <div className="e2-banner cau" data-aether-target="remote:otp-needed"><Icon name="warn" size={13} /><span><b className="sel">{ask!.device}</b> tried to {actionWords(ask!.method)}. That needs an authenticator code, and none is set up yet. Add one below, then try again on the phone.</span></div>
      ) : null}
      <div className="e2-sec" {...(enr || off ? { "data-aether-busy": "" } : {})}>
        <div className="e2-sh"><span className="cap">Authenticator</span>{enrolled ? <span className="chip pos">on</span> : <span className="chip cau">not set up</span>}{enrolled && t?.enrolledAt ? <span className="dim" style={{ fontSize: 11.5 }}>added {f.date(t.enrolledAt)}</span> : null}</div>
        {enr ? (
          <div className="rm-enr">
            <div className="rm-qr"><Qr text={enr.uri} size={176} label="Scan with your authenticator app" /></div>
            <div className="col" style={{ gap: 10, minWidth: 0, flex: 1 }}>
              <div><div className="rm-step">1. Scan this with your authenticator app</div><div className="e2-fine">Google Authenticator, 1Password, Authy or any app that makes six-digit codes.</div></div>
              <div>
                <div className="e2-fine" style={{ marginBottom: 3 }}>Or type this key into the app by hand:</div>
                <div className="rm-secret sel">{enr.secret.match(/.{1,4}/g)!.join(" ")}</div>
              </div>
              <div>
                <div className="rm-step">2. Type the six digits it shows</div>
                <form className="row" style={{ gap: 6, marginTop: 5 }} onSubmit={(e) => { e.preventDefault(); if (code.length === 6) void confirm(); }}>
                  <CodeField value={code} onChange={setCode} autoFocus />
                  <button className="btn primary" disabled={busy || code.length !== 6}>Confirm</button>
                  <button type="button" className="btn ghost" onClick={() => { setEnr(null); setCode(""); setErr(null); }}>Cancel</button>
                </form>
              </div>
              <div className="e2-fine">The key is shown only now, on this Mac, and is kept in the macOS Keychain.</div>
            </div>
          </div>
        ) : enrolled ? (
          <>
            {done ? <div style={{ marginBottom: 8 }}><Note tone="pos" icon>Authenticator added. Your phone now asks for a code before money moves or a command runs.</Note></div> : null}
            <p className="e2-p">Your phone gives a code from your authenticator app before it moves vault money, approves a command or, if you choose below, trades with real money.</p>
            {off ? (
              <div className="g-c2 neg" style={{ maxWidth: 520 }}>
                <div className="g-q" style={{ marginBottom: 6 }}>Turning it off means your phone can no longer move vault money or approve commands. Type a current code to turn it off.</div>
                <form className="row" style={{ gap: 6 }} onSubmit={(e) => { e.preventDefault(); if (code.length === 6) void disable(); }}>
                  <CodeField value={code} onChange={setCode} autoFocus />
                  <button className="btn danger" disabled={busy || code.length !== 6}>Turn off</button>
                  <button type="button" className="btn ghost" onClick={() => { setOff(false); setCode(""); setErr(null); }}>Keep it</button>
                </form>
              </div>
            ) : <button className="btn sm" onClick={() => { setOff(true); setErr(null); }}>Turn off…</button>}
          </>
        ) : (
          <>
            <p className="e2-p">An authenticator app on your phone makes a new six-digit code every 30 seconds. Your phone must give one before it can move vault money or approve commands, so a stolen phone session alone cannot do either.</p>
            <button className="btn primary" disabled={busy} onClick={start} data-aether-target="btn:remote:otp"><Icon name="lock" size={10} />Add an authenticator</button>
          </>
        )}
        {err ? <div style={{ marginTop: 8 }}><Note tone="neg" icon>{err}</Note></div> : null}
      </div>
      <div className="e2-sec" style={{ borderBottom: 0 }}>
        <div className="e2-sh"><span className="cap">When to ask</span></div>
        <div className="e2-swrow">
          <div className="grow"><div className="t">Unlock time</div><div className="h">After a code, the phone stays unlocked this long. 0 asks for a fresh code for every action.</div></div>
          <div className="row" style={{ gap: 4 }}>
            {[[0, "every time"], [60, "1 min"], [120, "2 min"], [300, "5 min"]].map(([n, l]) => <button key={n} className={"btn sm" + (s.otp.windowSec === n ? " on" : "")} onClick={() => saveWin(n as number)}>{l}</button>)}
            <input className="input mono" style={{ width: 56, textAlign: "right" }} value={win} onChange={(e) => setWin(e.target.value.replace(/\D/g, ""))} onBlur={() => { const n = Number(win); if (win !== "" && n !== s.otp.windowSec) void saveWin(n); }} />
            <span className="e2-fine">s</span>
          </div>
        </div>
        <div className="e2-swrow">
          <div className="grow"><div className="t">Also ask for real-money trades</div><div className="h">A code before your phone buys or sells while live trading is armed on this Mac.</div></div>
          <Switch on={s.otp.forLive} onChange={(v) => { void call("remote.settings", { patch: { otpForLive: v } }).catch((e) => setErr(errMsg(e))); }} />
        </div>
      </div>
    </>
  );
}

/* ── alerts ───────────────────────────────────────────────────────── */
const LEVEL: Record<RemoteStatus["notify"]["level"], string> = {
  full: "The notification says what happened, for example: Bought $OTTER for 0.02 BNB.",
  private: "Only “Aether has an update”. Open the app to see what.",
  off: "No notifications.",
};
function AlertsTab({ s }: { s: RemoteStatus }) {
  const [err, setErr] = useState<string | null>(null);
  const [test, setTest] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const patch = async (p: Partial<RemoteStatus["notify"]>) => { setErr(null); try { await call("remote.settings", { patch: { notify: p } }); } catch (e) { setErr(errMsg(e)); } };
  const send = async () => {
    setBusy(true); setTest(null); setErr(null);
    try { const r = await call("remote.notify.test", {}); setTest(r.ok ? `Sent to ${r.sent} phone${r.sent === 1 ? "" : "s"}.` : "No phone got it. Pair a phone and keep the link on, then allow notifications in the phone app."); }
    catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  const kinds: [keyof RemoteStatus["notify"], string, string][] = [
    ["trades", "Trades", "A position opened or closed."], ["approvals", "Approvals and proposals", "The agent waits for your yes."], ["launches", "Launches", "A launch went out, or failed."], ["errors", "Problems", "The trader stopped on an error, or a phone action was refused."],
  ];
  return (
    <>
      <div className="e2-sec">
        <div className="e2-sh"><span className="cap">Notifications on your phone</span></div>
        <Seg value={s.notify.level} options={[["full", "Full"], ["private", "Private"], ["off", "Off"]]} onChange={(v) => patch({ level: v })} />
        <div className="e2-fine" style={{ marginTop: 6 }}>{LEVEL[s.notify.level]}</div>
      </div>
      <div className="e2-sec">
        {kinds.map(([k, t, h]) => (
          <div key={k} className="e2-swrow">
            <div className="grow"><div className="t">{t}</div><div className="h">{h}</div></div>
            <Switch on={!!s.notify[k]} disabled={s.notify.level === "off"} onChange={(v) => patch({ [k]: v })} />
          </div>
        ))}
      </div>
      <div className="e2-sec" style={{ borderBottom: 0 }}>
        <div className="row" style={{ gap: 8 }}>
          <button className="btn" disabled={busy} onClick={send}><Icon name="send" size={10} />Send a test</button>
          {test ? <span className="dim" style={{ fontSize: 12 }}>{test}</span> : null}
        </div>
        {err ? <div style={{ marginTop: 6 }}><Note tone="neg" icon>{err}</Note></div> : null}
        <div className="e2-fine" style={{ marginTop: 8 }}>Notification text passes through the relay and the phone maker's push service, so it is not end-to-end encrypted. It never contains addresses.</div>
      </div>
    </>
  );
}

/* ── action log ───────────────────────────────────────────────────── */
function LogTab({ devices }: { devices: number }) {
  const q = useRpc<RemoteLogEntry[]>("remote.log", { limit: 200 }, { deps: [devices] });
  const [rows, setRows] = useState<RemoteLogEntry[]>([]);
  const [fresh, setFresh] = useState<string | null>(null);
  useEffect(() => { if (q.data) setRows(q.data); }, [q.data]);
  useEffect(() => on("remote.action", (e) => { setRows((xs) => [e, ...xs.filter((x) => x.id !== e.id)].slice(0, 300)); setFresh(e.id); }), []);
  if (!rows.length) return <Empty title={q.loading ? "Loading" : "Nothing yet"} icon="recorder">Every action a phone asks for shows here, allowed or refused.</Empty>;
  return (
    <>
      <div className="thead"><div style={{ width: 66 }}>Time</div><div style={{ width: 150 }}>Phone</div><div className="grow">What it asked</div><div style={{ width: 150, textAlign: "right" }}>Result</div></div>
      {rows.map((e) => (
        <div key={e.id} className={"trow rm-log" + (fresh === e.id ? " fresh" : "") + (e.ok ? "" : " bad")}>
          <div className="num mute" style={{ width: 66 }}>{f.clock(e.at)}</div>
          <div style={{ width: 150 }} className="ellipsis" title={e.device}>{e.device}</div>
          <div className="grow ellipsis" title={e.method}>{e.summary || actionWords(e.method)}</div>
          <div style={{ width: 150 }} className="row rm-res">
            {e.otp ? <span className="chip you" title="An authenticator code was in force">code</span> : null}
            {e.ok ? <span className="chip pos">allowed</span> : <span className="chip neg" title={e.code}>{codeWords(e.code) || "refused"}</span>}
          </div>
        </div>
      ))}
    </>
  );
}
