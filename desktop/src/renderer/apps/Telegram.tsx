/**
 * Telegram.tsx — the bot that lets the owner reach Aether from a phone.
 *
 * Shows whether a bot token is set (the token itself lives in the Keychain and
 * is never available here), whether the bot is polling, the owner username
 * (the one Telegram account the bot answers, set here through telegram.owner),
 * the one-time pairing code, the chats that were paired and may talk to Aether,
 * and whether a Telegram reply may approve risky actions. Status is refetched on
 * telegram.state, telegram.paired and whenever the key set changes.
 */
import { useEffect, useRef, useState } from "react";
import type { Rpc } from "../../../../shared/contract.ts";
import { call, on, errMsg } from "../lib/bridge.ts";
import { useRpc, useHas, useConfig } from "../lib/query.ts";
import { useCell } from "../lib/store.ts";
import { keys as keyCell } from "../lib/live.ts";
import { Gate, Copy, CautionSwitch } from "../ui/kit.tsx";
import { Icon } from "../ui/icons.tsx";
import { TitleSlot } from "../os/Window.tsx";
import { openUrl } from "../lib/media.ts";
import { Arrow, Way, Steps, Pass } from "./sx.tsx";
import "./telegram.css";

type Status = Rpc["telegram.status"][1];
type Chat = Status["chats"][number];

const COMMANDS: [string, string][] = [
  ["/status", "Portfolio and the Feed at a glance"],
  ["/positions", "Open positions"],
  ["/go", "Start the auto trader"],
  ["/halt", "Stop the auto trader"],
  ["/stop", "Stop the reply Aether is writing"],
  ["/mute", "No trade notifications in this chat"],
  ["/unmute", "Trade notifications back on"],
  ["/new", "Start a fresh conversation"],
  ["/unpair", "Remove this chat from Aether"],
];

export default function Telegram() {
  const ok = useHas("telegram.status", "telegram.start", "telegram.stop");
  return (
    <Gate ok={ok} module="Telegram" methods={["telegram.status", "telegram.start", "telegram.stop", "telegram.unpair"]}>
      <Body />
    </Gate>
  );
}

function Body() {
  // The pairing code expires on its own, so status is also polled slowly.
  const st = useRpc<Status>("telegram.status", {}, { refreshMs: 20_000 });
  const agentCfg = useConfig<{ telegramCanApprove?: boolean }>("agent");
  const keyOn = !!useCell(keyCell).telegram;
  const canOwner = useHas("telegram.owner") === true;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [fresh, setFresh] = useState<number | null>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const { reload } = st;

  useEffect(() => { reload(); }, [keyOn, reload]);
  useEffect(() => {
    const offs = [
      on("telegram.state", () => reload()),
      on("telegram.paired", (p) => { setFresh(p.id); reload(); }),
      on("sys.keys", () => reload()),
    ];
    return () => offs.forEach((off) => off());
  }, [reload]);
  useEffect(() => { if (fresh === null) return; const t = setTimeout(() => setFresh(null), 8000); return () => clearTimeout(t); }, [fresh]);

  const s = st.data;
  const toggle = async () => {
    if (!s) return;
    setBusy(true); setErr(null);
    try { await call(s.running ? "telegram.stop" : "telegram.start", {}); } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); reload(); }
  };
  const setOwner = async (username: string) => { await call("telegram.owner", { username }); reload(); };
  const unpair = async (id: number) => {
    setErr(null);
    try { await call("telegram.unpair", { id }); } catch (e) { setErr(errMsg(e)); } finally { reload(); }
  };
  /** Step 1 right here: the token goes to the Keychain, then the bot starts. */
  const saveToken = async (value: string) => {
    await call("sys.keys.set", { name: "telegram", value });
    keyCell.update((k) => ({ ...k, telegram: true }));
    try { await call("telegram.start", {}); } catch { /* the Start button stays for a retry */ }
    reload();
  };
  const openBot = async () => {
    if (!s?.username) return;
    const r = await openUrl("https://t.me/" + s.username);
    setOpened(r === "opened" ? null : r === "copied" ? "Link copied: paste it in your browser." : "Could not open the link.");
  };

  if (!s) return <div className="empty"><span className="cap">{st.error ? st.error.message : "Loading"}</span></div>;
  const code = s.pairCode || "";
  const ownerSet = !canOwner || !!s.owner;
  const steps = [
    { label: "Bot token", done: s.configured },
    { label: "Your username", done: s.configured && ownerSet },
    { label: "Pair your chat", done: s.chats.length > 0 },
  ];
  const current = !s.configured ? 0 : !ownerSet ? 1 : !s.chats.length ? 2 : -1;

  return (
    <div className="tg col" style={{ flex: 1 }}>
      <TitleSlot>
        {s.configured ? <span className={"sx-gate " + (s.running ? "pos" : "off")}>{s.running ? "ON" : "OFF"}</span> : <span className="sx-gate cau">SETUP</span>}
      </TitleSlot>
      <div className="scroll col">
        <Steps steps={steps} current={current} />
        {err ? <div className="sx-note bad"><Icon name="warn" size={13} /><span className="sel">{err}</span></div> : null}
        {s.lastError ? <div className="sx-note bad"><Icon name="warn" size={13} /><span className="sel">{s.lastError}</span></div> : null}

        {s.configured ? (
          <div className={"sx-board tg-status" + (s.running ? " ok" : " bad")}>
            <span className={"tg-lamp" + (s.running ? " on" : "")} />
            <div className="grow" style={{ minWidth: 0 }}>
              <div className="sx-board-t ellipsis sel">{s.username ? "@" + s.username : "Your bot"}</div>
              <div className="sx-board-s">{s.running ? "On: listening for your chats" : "Off: nobody can reach Aether on Telegram"}</div>
            </div>
            {s.username ? <button className="sx-fac sm" onClick={openBot}><Arrow size={11} dir="upright" />Open in Telegram</button> : null}
            {s.running
              ? <button className="sx-stop sm" disabled={busy} onClick={toggle}><Icon name="stop" size={10} />Turn off</button>
              : <button className="sx-go sm" disabled={busy} onClick={toggle}><Icon name="play" size={10} />Turn on</button>}
          </div>
        ) : null}
        {opened ? <div className="sx-note"><Icon name="link" size={12} /><span>{opened}</span></div> : null}

        {!s.configured ? <TokenStep onSave={saveToken} /> : null}

        {s.configured ? <OwnerBox owner={s.owner} can={canOwner} paired={s.chats.length} onSave={setOwner} now={current === 1} /> : null}

        {s.configured && ownerSet ? (
          <>
            <Way tone={current === 2 ? "signal" : "plain"} hint={s.chats.length ? "Pair another chat the same way" : "Last step"}>Pair your chat</Way>
            {code ? (
              <Pass className="sx-in"
                route={<>
                  <div className="sx-pass-k">From</div>
                  <div className="sx-pass-v sel">{s.owner ? "@" + s.owner : "Your Telegram"}</div>
                  <div className="sx-pass-k" style={{ marginTop: 10 }}>Send to {s.username ? "@" + s.username : "the bot"}</div>
                  <div className="tg-send"><Copy text={"/pair " + code}><span className="tg-code sel" title="Click to copy">/pair {code}</span></Copy></div>
                  <div className="tg-copyhint">Click the command to copy it.</div>
                  <div className="tg-fine">Private chat only. The code changes after each pairing; five wrong codes lock a chat out.</div>
                </>}
                stub={<>
                  <div className="sx-pass-k">Pairing code</div>
                  <div className="sx-pass-code sel" aria-label={"Pairing code " + code}>
                    {code.split("").map((ch, i) => <span key={i} style={i === 3 && code.length === 6 ? { marginLeft: 8 } : undefined}>{ch}</span>)}
                  </div>
                  {s.username ? <button className="sx-go" onClick={openBot}>Open bot<Arrow size={12} dir="upright" /></button> : null}
                </>} />
            ) : (
              <div className="sx-note"><Icon name="chat" size={12} /><span>{s.running ? "No pairing code right now. It comes back after a moment." : "Turn the bot on to get a pairing code."}</span></div>
            )}
          </>
        ) : null}

        {s.configured || s.chats.length ? (
          <>
            <Way count={s.chats.length} hint={s.chats.length ? "Only these chats can talk to Aether" : undefined}>Paired chats</Way>
            <div className="sx-group">
              {s.chats.length ? s.chats.map((c) => <ChatRow key={c.id} chat={c} fresh={fresh === c.id} onUnpair={() => unpair(c.id)} />) : (
                <div className="sx-row tg-none">{canOwner && !s.owner ? "No username and no paired chat, so the bot answers nobody." : "No chat is paired yet, so the bot answers nobody."}</div>
              )}
            </div>
          </>
        ) : null}

        <Way>Approvals</Way>
        <div className="sx-group tg-appr">
          <CautionSwitch on={!!agentCfg.value?.telegramCanApprove} onChange={(v) => { agentCfg.patch({ telegramCanApprove: v }); }} disabled={!agentCfg.value}
            label="Telegram can approve risky actions"
            hint={agentCfg.value?.telegramCanApprove ? "A paired chat can say yes to trades, shell commands and the like." : "Off: approvals have to be answered on the Mac."} />
        </div>
        {agentCfg.error ? <div className="sx-note bad"><Icon name="warn" size={13} /><span>{agentCfg.error}</span></div> : null}

        <Way hint="or just write to it, like in Chat">Bot commands</Way>
        <div className="sx-group tg-cmds">
          {COMMANDS.map(([c, d]) => <div key={c} className="tg-cmd"><span className="mono sel">{c}</span><span className="ellipsis">{d}</span></div>)}
        </div>
        <div className="sx-pad" />
      </div>
    </div>
  );
}

/** Step 1: make a bot with @BotFather and paste its token here (write-only, to the Keychain). */
function TokenStep({ onSave }: { onSave: (v: string) => Promise<void> }) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const save = async () => {
    const el = input.current; if (!el) return;
    const v = el.value.trim(); el.value = "";
    if (!v) return;
    setBusy(true); setErr(null);
    try { await onSave(v); } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  return (
    <>
      <Way tone="signal" hint="About a minute">Make your bot</Way>
      <div className="sx-group tg-token sx-in">
        <ol className="tg-how">
          <li>In Telegram, open <b className="sel">@BotFather</b> and send <span className="tg-code">/newbot</span>.</li>
          <li>Pick a name. BotFather replies with a bot token.</li>
          <li>Paste the token here. It goes to the macOS Keychain and is never shown again.</li>
        </ol>
        <form className="row tg-token-f" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <input ref={input} className="input mono grow" type="password" autoComplete="off" spellCheck={false} placeholder="123456:ABC-your-bot-token" />
          <button className="sx-go" disabled={busy}>{busy ? "Saving…" : <>Save and turn on<Arrow size={12} /></>}</button>
        </form>
        {err ? <div className="neg tg-err sel">{err}</div> : null}
      </div>
    </>
  );
}

/** The one Telegram account the bot answers. Empty locks the bot. */
function OwnerBox({ owner, can, paired, onSave, now }: { owner?: string; can: boolean; paired: number; onSave: (username: string) => Promise<void>; now: boolean }) {
  const [edit, setEdit] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const open = edit || !owner;
  const save = async (value: string) => {
    setBusy(true); setErr(null);
    try { await onSave(value); setEdit(false); if (input.current) input.current.value = ""; } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  if (!can) return <div className="sx-note bad"><Icon name="warn" size={13} /><span>The background service is older than the app and has no owner lock. Quit Aether and start it again.</span></div>;
  return (
    <>
      <Way tone={now ? "signal" : "plain"} hint={owner ? "The only account the bot answers" : "So the bot answers you and nobody else"}>Your username</Way>
      <div className={"sx-group tg-owner" + (owner ? "" : " unset")}>
        {open ? (
          <form className="row tg-owner-f" onSubmit={(e) => { e.preventDefault(); const v = input.current?.value.trim().replace(/^@/, "") ?? ""; if (v) void save(v); }}>
            <span className="tg-at">@</span>
            <input ref={input} className="input mono grow" autoFocus={edit || now} defaultValue={owner ?? ""} placeholder="your Telegram username" autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={64} />
            <button type="submit" className="sx-go" disabled={busy}>Save<Arrow size={12} /></button>
            {owner ? <button type="button" className="sx-fac" disabled={busy} onClick={() => { setEdit(false); setErr(null); }}>Cancel</button> : null}
          </form>
        ) : (
          <div className="row tg-owner-f">
            <span className="sx-gate pos">LOCKED</span>
            <span className="tg-owner-n sel ellipsis">@{owner}</span>
            <span className="grow" />
            <button className="sx-fac sm" onClick={() => setEdit(true)}>Change</button>
            <button className="sx-stop sm" disabled={busy} onClick={() => void save("")}>Lock bot</button>
          </div>
        )}
        {err ? <div className="tg-err neg sel">{err}</div> : null}
        <div className="tg-fine">
          {owner
            ? <>The bot answers @{owner} only, and only after that account pairs with the code. {open && paired ? "Saving another name unpairs the chats below." : "If you rename yourself on Telegram, change it here too."}</>
            : <>Your own Telegram username (Telegram, Settings, Username). Every other account gets no reply at all.</>}
        </div>
      </div>
    </>
  );
}

function ChatRow({ chat, fresh, onUnpair }: { chat: Chat; fresh: boolean; onUnpair: () => Promise<void> }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <div className={"sx-row tg-chat" + (confirm ? " confirm" : "")}>
      <Icon name="chat" size={13} className="mute" />
      <span className="tg-chat-n ellipsis sel">{chat.name || "Chat"}</span>
      {confirm ? null : <span className="mono mute">{chat.username ? "@" + chat.username + " · " : ""}{chat.id}</span>}
      {fresh && !confirm ? <span className="sx-gate pos">JUST PAIRED</span> : null}
      {chat.served === false && !confirm ? <span className="sx-gate neg" title="Its username is not the owner's">NOT ANSWERED</span> : null}
      <span className="grow" />
      {confirm ? (
        <>
          <span className="tg-ask">Unpair this chat?</span>
          <button className="sx-stop sm" disabled={busy} onClick={async () => { setBusy(true); await onUnpair(); setBusy(false); setConfirm(false); }}>Unpair</button>
          <button className="sx-fac sm" onClick={() => setConfirm(false)}>Keep</button>
        </>
      ) : (
        <button className="sx-fac sm" onClick={() => setConfirm(true)}>Unpair</button>
      )}
    </div>
  );
}
