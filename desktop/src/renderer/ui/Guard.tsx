/**
 * Guard.tsx — the deliberate steps in front of anything that moves money,
 * shows the recovery phrase or hands out authority:
 *   TypedConfirm  the exact phrase must be typed (and a code, when asked) before the button wakes up
 *   Confirm2      a second, explicit click in a red strip ("Unpair everything?  Unpair  Keep")
 *   CodeField     six digits from an authenticator app
 * Every one of them carries data-aether-busy, so the desktop does not switch
 * spaces away from a half-done confirmation.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { errMsg } from "../lib/bridge.ts";
import { Icon } from "./icons.tsx";
import "./guard.css";

export function TypedConfirm({ phrase, title, children, action, onConfirm, onCancel, code, tone = "neg" }: {
  phrase: string; title: string; children?: ReactNode; action: string;
  /** Throw to show the error under the field. */
  onConfirm: (code?: string) => Promise<unknown> | unknown;
  onCancel: () => void;
  /** Also ask for an authenticator code. */
  code?: boolean;
  tone?: "neg" | "cau";
}) {
  const [typed, setTyped] = useState("");
  const [otp, setOtp] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ok = typed === phrase && (!code || /^\d{6}$/.test(otp));
  const go = async () => {
    if (!ok || busy) return;
    setBusy(true); setErr(null);
    try { await onConfirm(code ? otp : undefined); } catch (e) { setErr(errMsg(e)); setOtp(""); } finally { setBusy(false); }
  };
  return (
    <form className={"g-typed " + tone} data-aether-busy="" role="dialog" aria-label={title} onSubmit={(e) => { e.preventDefault(); void go(); }}>
      <div className="g-t"><Icon name="warn" size={13} /><span>{title}</span></div>
      {children ? <div className="g-d">{children}</div> : null}
      <label className="g-l">Type <b className="g-ph">{phrase}</b> to confirm</label>
      <div className="row g-row">
        <input className="input mono grow" autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={phrase} spellCheck={false} autoComplete="off" autoCapitalize="off"
          onKeyDown={(e) => { if (e.key === "Escape") onCancel(); }} />
        {code ? <CodeField value={otp} onChange={setOtp} /> : null}
      </div>
      {err ? <div className="g-err sel">{err}</div> : null}
      <div className="row g-acts">
        <button type="submit" className={"btn " + (tone === "neg" ? "danger solidneg" : "primary")} disabled={!ok || busy}>{busy ? "Working…" : action}</button>
        <button type="button" className="btn ghost" onClick={onCancel}>Cancel</button>
        {!ok && typed && typed !== phrase ? <span className="g-hint">Type it exactly, in capitals.</span> : null}
      </div>
    </form>
  );
}

/** Six digits, nothing else. */
export function CodeField({ value, onChange, autoFocus, placeholder = "6-digit code" }: { value: string; onChange: (v: string) => void; autoFocus?: boolean; placeholder?: string }) {
  return (
    <input className="input mono g-code" inputMode="numeric" autoComplete="one-time-code" maxLength={7} autoFocus={autoFocus} placeholder={placeholder} spellCheck={false}
      value={value} onChange={(e) => onChange(e.target.value.replace(/\D/g, "").slice(0, 6))} aria-label="Authenticator code" />
  );
}

/** A second, explicit click for things that are hard to undo but need no phrase. */
export function Confirm2({ question, yes, no = "Cancel", onYes, onNo, tone = "neg", children }: { question: ReactNode; yes: string; no?: string; onYes: () => Promise<unknown> | unknown; onNo: () => void; tone?: "neg" | "cau" | "you"; children?: ReactNode }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.scrollIntoView({ block: "nearest" }); }, []);
  return (
    <div ref={ref} className={"g-c2 " + tone} data-aether-busy="" role="dialog">
      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
        <span className="g-q">{question}</span>
        <span className="grow" />
        <button className={"btn sm " + (tone === "neg" ? "danger" : tone === "you" ? "primary" : "cauf")} disabled={busy} onClick={async () => { setBusy(true); setErr(null); try { await onYes(); } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); } }}>{busy ? "Working…" : yes}</button>
        <button className="btn sm ghost" onClick={onNo} disabled={busy}>{no}</button>
      </div>
      {children ? <div className="g-d">{children}</div> : null}
      {err ? <div className="g-err sel">{err}</div> : null}
    </div>
  );
}

/** One line that tells the truth about a real-money route: dry run, armed, never used. */
export function MoneyState({ armed, exercised, what }: { armed: boolean; exercised?: boolean; what: string }) {
  return (
    <span className="row" style={{ gap: 5 }}>
      {armed ? <span className="chip neg">real {what}</span> : <span className="chip solid">dry run</span>}
      {exercised === false ? <span className="chip cau" title={`No real ${what} has completed on this Mac yet`}>never used with real money</span> : null}
    </span>
  );
}

/** Small inline error or note. */
export function Note({ tone = "dim", children, icon }: { tone?: "dim" | "neg" | "cau" | "pos"; children: ReactNode; icon?: boolean }) {
  return <div className={"g-note " + tone}>{icon ? <Icon name={tone === "pos" ? "check" : "warn"} size={12} /> : null}<span className="sel">{children}</span></div>;
}
