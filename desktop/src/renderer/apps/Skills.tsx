/** Skills.tsx — what the agent can do: skills by source, on/off, their tools and full text. */
import { useEffect, useMemo, useState } from "react";
import type { Skill } from "../../../../shared/contract.ts";
import { call, errMsg } from "../lib/bridge.ts";
import { useRpc, useHas } from "../lib/query.ts";
import { Gate, Empty, Switch } from "../ui/kit.tsx";
import { Markdown } from "../ui/Markdown.tsx";
import { TitleSlot } from "../os/Window.tsx";
import { Way } from "./sx.tsx";
import "./skills.css";

const SOURCES: [Skill["source"], string, string][] = [
  ["builtin", "Built in", "Ships with Aether"],
  ["gmgn", "Market data", "Needs the Solana data key"],
  ["user", "Yours", "Written in the skills folder"],
];

/** Display-only wording: some skill files still use older wording; show the current names. */
const clean = (t: string) => t.replace(/gmgn-cli/gi, "the market data tool").replace(/\bGMGN\b/g, "Solana data").replace(/\bV read\b/g, "Aether read").replace(/\bV\b(?=[ ,.'’])/g, "Aether");

export default function Skills() {
  const ok = useHas("skills.list");
  return (
    <Gate ok={ok} module="Agent" methods={["skills.list", "skills.get", "skills.toggle"]}>
      <Body />
    </Gate>
  );
}

function Body() {
  const list = useRpc<Skill[]>("skills.list", {});
  const [sel, setSel] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const canToggle = useHas("skills.toggle") === true;
  const skills = list.data ?? [];
  useEffect(() => { if (!sel && skills.length) setSel(skills[0].id); }, [skills, sel]);
  const filtered = useMemo(() => {
    const ql = q.trim().toLowerCase();
    return skills.filter((s) => !ql || (s.name + " " + s.description + " " + s.tools.join(" ")).toLowerCase().includes(ql));
  }, [skills, q]);

  const toggle = async (s: Skill, enabled: boolean) => {
    setBusy(s.id); setErr(null);
    try {
      const r = (await call("skills.toggle", { id: s.id, enabled })) as Skill;
      list.set(skills.map((x) => (x.id === s.id ? { ...x, ...r } : x)));
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(null); }
  };
  const on = skills.filter((s) => s.enabled).length;

  return (
    <div className="sk col" style={{ flex: 1 }}>
      <TitleSlot>
        <span className="sx-gate"><span className="num">{on}/{skills.length}</span>&nbsp;on</span>
      </TitleSlot>
      <div className="split">
        <div className="pane" style={{ flex: "0 0 52%" }}>
          <div className="bar sub">
            <input className="input grow" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter skills or tools" spellCheck={false} />
          </div>
          {err ? <div className="neg" style={{ padding: "4px 10px", fontSize: 11.5 }}>{err}</div> : null}
          <div className="scroll">
            {SOURCES.map(([src, label, hint]) => {
              const xs = filtered.filter((s) => s.source === src);
              if (!xs.length) return null;
              return (
                <div key={src}>
                  <Way count={xs.length} hint={hint}>{label}</Way>
                  {xs.map((s) => (
                    <div key={s.id} className={"sk-row" + (s.id === sel ? " sel" : "") + (s.enabled ? "" : " off")} onClick={() => setSel(s.id)}>
                      <div className="grow" style={{ minWidth: 0 }}>
                        <div className="sk-name">{clean(s.name)}</div>
                        <div className="sk-desc ellipsis">{clean(s.description)}</div>
                      </div>
                      <span onClick={(e) => e.stopPropagation()}>
                        <Switch on={s.enabled} disabled={!canToggle || busy === s.id} onChange={(v) => toggle(s, v)} title={s.enabled ? "Disable" : "Enable"} />
                      </span>
                    </div>
                  ))}
                </div>
              );
            })}
            {!filtered.length ? <Empty title={list.loading ? "Loading" : "No skills"}>{q ? "Nothing matches." : "The agent reports no skills."}</Empty> : null}
          </div>
        </div>
        <div className="pane grow">{sel ? <Detail id={sel} summary={skills.find((s) => s.id === sel)} /> : <Empty title="Select a skill" />}</div>
      </div>
    </div>
  );
}

function Detail({ id, summary }: { id: string; summary?: Skill }) {
  const d = useRpc<Skill | null>("skills.get", { id }, { deps: [summary?.enabled] });
  const s = d.data ?? summary;
  if (!s) return <Empty title={d.loading ? "Loading" : "Not found"} />;
  return (
    <div className="scroll">
      <div className="section">
        <div className="row" style={{ marginBottom: 6 }}>
          <span className="sk-title">{clean(s.name)}</span>
          <span className={"sx-gate " + (s.enabled ? "pos" : "off")}>{s.enabled ? "ON" : "OFF"}</span>
          <span className="sx-gate">{(SOURCES.find((x) => x[0] === s.source)?.[1] ?? s.source).toUpperCase()}</span>
        </div>
        <div className="dim" style={{ fontSize: 12.5, lineHeight: 1.45 }}>{clean(s.description)}</div>
      </div>
      <div className="section">
        <Way count={s.tools.length}>Tools</Way>
        <div className="row" style={{ flexWrap: "wrap", gap: 4 }}>
          {s.tools.length ? s.tools.map((t) => <span key={t} className="sk-tool mono">{t.replace(/^trench(es)?(?=\.|$)/, "engine")}</span>) : <span className="dim" style={{ fontSize: 12 }}>none</span>}
        </div>
      </div>
      <div className="section" style={{ borderBottom: 0 }}>
        <Way>Instructions</Way>
        {s.body ? <Markdown text={clean(s.body)} /> : <div className="dim" style={{ fontSize: 12 }}>{d.loading ? "Loading…" : "This skill has no written instructions."}</div>}
      </div>
    </div>
  );
}
