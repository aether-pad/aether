/**
 * BuyBox.tsx — a small manual buy (trade.buy) for the token view. Paper unless
 * live trading is armed; a live buy needs a second click that names the amount.
 */
import { useState } from "react";
import { call, errMsg } from "../lib/bridge.ts";
import { useCell } from "../lib/store.ts";
import { portfolio } from "../lib/live.ts";
import { useHas } from "../lib/query.ts";
import { open } from "../os/wm.ts";
import { Confirm2 } from "./Guard.tsx";
import { useChain } from "../lib/chain.ts";

/** Quick amounts in the trading chain's coin. */
const CHIPS: Record<string, number[]> = { SOL: [0.05, 0.1, 0.25, 0.5], BNB: [0.01, 0.02, 0.05, 0.1] };

export function BuyBox({ mint, symbol, unit: unitIn }: { mint: string; symbol: string; unit?: string }) {
  const has = useHas("trade.buy");
  const pf = useCell(portfolio);
  const ch = useChain();
  const unit = unitIn ?? ch.unit;
  const chips = CHIPS[unit] ?? CHIPS.SOL;
  const [sol, setSol] = useState<number | null>(null);
  const [custom, setCustom] = useState("");
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState(false);
  const [msg, setMsg] = useState<{ t: string; bad?: boolean; pos?: string } | null>(null);
  if (has === false) return null;
  const live = pf?.mode === "live";
  const amount = custom.trim() ? Number(custom) : sol;
  const valid = amount !== null && Number.isFinite(amount) && amount > 0 && amount <= 100;
  const buy = async () => {
    if (!valid) return;
    setBusy(true); setMsg(null);
    try {
      const p = await call("trade.buy", { mint, sol: amount! });
      setMsg({ t: `${live ? "Bought" : "Bought on paper"}: ${amount} ${unit} of $${symbol}.`, pos: p.id });
      setSol(null); setCustom(""); setAsk(false);
    } catch (e) { setMsg({ t: errMsg(e), bad: true }); setAsk(false); } finally { setBusy(false); }
  };
  return (
    <div className="bb" data-aether-target={"btn:buy:" + mint} {...(ask || custom ? { "data-aether-busy": "" } : {})}>
      <div className="row" style={{ gap: 6 }}>
        <span className="cap">Buy</span>
        <span className={"chip " + (live ? "neg" : "solid")}>{live ? "real money" : "paper"}</span>
        <span className="grow" />
        <span className="bb-cash num">{pf ? pf.cashSol.toFixed(3) + " " + unit + " free" : ""}</span>
      </div>
      <div className="row bb-row">
        {chips.map((c) => <button key={c} className={"btn sm" + (sol === c && !custom ? " on" : "")} onClick={() => { setSol(c); setCustom(""); setAsk(false); setMsg(null); }}>{c}</button>)}
        <input className="input mono bb-in" placeholder={unit} value={custom} onChange={(e) => { setCustom(e.target.value.replace(/[^0-9.]/g, "")); setAsk(false); }} />
        <button className={"btn " + (live ? "danger" : "primary")} disabled={!valid || busy} onClick={() => (live ? setAsk(true) : buy())}>{busy ? "Buying…" : "Buy"}</button>
      </div>
      {ask && valid ? <Confirm2 question={<>Buy <b className="num">{amount} {unit}</b> of ${symbol} with real money?</>} yes="Buy for real" onYes={buy} onNo={() => setAsk(false)} /> : null}
      {msg ? (
        <div className={"bb-msg " + (msg.bad ? "neg" : "pos")}>
          {msg.t}{msg.pos ? <button className="btn sm ghost" onClick={() => open("positions", { id: msg.pos })}>Open position</button> : null}
        </div>
      ) : null}
    </div>
  );
}
