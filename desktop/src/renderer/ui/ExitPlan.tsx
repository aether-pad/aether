/**
 * ExitPlan.tsx — edits a list of ExitRule: take profit at +N%, stop at −N%,
 * or sell after a time. Used by the launch form and by Settings (the default plan).
 * A stop is written as the size of the drop (40 means −40%).
 */
import { useEffect, useState } from "react";
import type { ExitRule } from "../../../../shared/contract.ts";
import { Icon } from "./icons.tsx";

const KIND: Record<ExitRule["type"], string> = { take_profit: "Take profit at", stop: "Stop at", delay: "After" };
const UNIT: Record<ExitRule["type"], string> = { take_profit: "% up", stop: "% down", delay: "minutes" };

export const exitLine = (r: ExitRule) =>
  r.type === "take_profit" ? `Sell ${r.sellPct}% at +${r.pct ?? 0}%` : r.type === "stop" ? `Sell ${r.sellPct}% at −${Math.abs(r.pct ?? 0)}%` : `Sell ${r.sellPct}% after ${Math.round((r.delaySec ?? 0) / 60)} min`;

export const ruleOk = (r: ExitRule) => r.sellPct > 0 && r.sellPct <= 100 && (r.type === "delay" ? (r.delaySec ?? 0) >= 60 : (r.pct ?? 0) > 0);

function Num({ value, onCommit, w = 56, min = 0, max = 100000 }: { value: number; onCommit: (n: number) => void; w?: number; min?: number; max?: number }) {
  const [t, setT] = useState(String(value));
  useEffect(() => setT(String(value)), [value]);
  const commit = () => { const n = Number(t); if (t.trim() !== "" && Number.isFinite(n)) onCommit(Math.max(min, Math.min(max, n))); else setT(String(value)); };
  return <input className="input mono" style={{ width: w, textAlign: "right" }} value={t} onChange={(e) => setT(e.target.value)} onBlur={commit} onKeyDown={(e) => { if (e.key === "Enter") commit(); }} />;
}

export function ExitPlan({ rules, onChange, disabled }: { rules: ExitRule[]; onChange: (r: ExitRule[]) => void; disabled?: boolean }) {
  const set = (i: number, p: Partial<ExitRule>) => onChange(rules.map((r, j) => (j === i ? { ...r, ...p } : r)));
  const add = (type: ExitRule["type"]) => onChange([...rules, type === "delay" ? { type, delaySec: 1800, sellPct: 100 } : type === "stop" ? { type, pct: 40, sellPct: 100 } : { type, pct: 100, sellPct: 50 }]);
  return (
    <div className="xp">
      {rules.length ? rules.map((r, i) => (
        <div key={i} className={"xp-row" + (ruleOk(r) ? "" : " bad")}>
          <select className="input" value={r.type} disabled={disabled} onChange={(e) => { const type = e.target.value as ExitRule["type"]; set(i, type === "delay" ? { type, delaySec: r.delaySec ?? 1800, pct: undefined } : { type, pct: r.pct ?? (type === "stop" ? 40 : 100), delaySec: undefined }); }}>
            {(Object.keys(KIND) as ExitRule["type"][]).map((k) => <option key={k} value={k}>{KIND[k]}</option>)}
          </select>
          {r.type === "delay"
            ? <Num value={Math.round((r.delaySec ?? 0) / 60)} min={1} max={10080} onCommit={(n) => set(i, { delaySec: Math.round(n) * 60 })} />
            : <Num value={Math.abs(r.pct ?? 0)} min={0} max={r.type === "stop" ? 99 : 100000} onCommit={(n) => set(i, { pct: n })} />}
          <span className="xp-u">{UNIT[r.type]}</span>
          <span className="xp-u">sell</span>
          <Num value={r.sellPct} w={48} min={1} max={100} onCommit={(n) => set(i, { sellPct: Math.round(n) })} />
          <span className="xp-u">%</span>
          <span className="grow" />
          <button className="btn icon ghost sm" title="Remove this rule" disabled={disabled} onClick={() => onChange(rules.filter((_, j) => j !== i))}><Icon name="trash" size={11} /></button>
        </div>
      )) : <div className="xp-none">No exit plan. The agent may not launch without one.</div>}
      <div className="row xp-add">
        <button className="btn sm" disabled={disabled} onClick={() => add("take_profit")}><Icon name="plus" size={9} />Take profit</button>
        <button className="btn sm" disabled={disabled} onClick={() => add("stop")}><Icon name="plus" size={9} />Stop</button>
        <button className="btn sm" disabled={disabled} onClick={() => add("delay")}><Icon name="plus" size={9} />Time</button>
      </div>
    </div>
  );
}
