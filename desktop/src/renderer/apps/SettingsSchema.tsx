/**
 * SettingsSchema.tsx — settings that modules describe themselves. The daemon's sys.settings.schema
 * lists every namespace a module registered with config.describe(ns, {title, group, order, fields})
 * and its current value; this renders them, one Settings tab per `group`, without the desktop
 * knowing the module. The desktop app's own settings (namespace "desktop") are described here in
 * the same shape and show up as the "Desktop" group, also when the daemon has no schema call yet.
 *
 * Each change is saved at once with sys.config.set({ns, patch: {[key]: value}}). A refusal from the
 * daemon (some namespaces have their own guarded calls) shows under the field and the field goes
 * back to the saved value. Advanced fields sit behind a toggle per namespace. The schema is fetched
 * again on every config.changed.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { call, on, errMsg } from "../lib/bridge.ts";
import { useRpc, useHas } from "../lib/query.ts";
import { useCell } from "../lib/store.ts";
import { keys as keyCell } from "../lib/live.ts";
import { Switch, Empty } from "../ui/kit.tsx";
import { Icon } from "../ui/icons.tsx";
import { open } from "../os/wm.ts";
import { DESKTOP_NS, DESKTOP_PREFS, type SettingsField, type SettingsSchema } from "../../types/desktop.ts";

/** The desktop app's own settings, kept in the daemon's config like any module's. */
const DESKTOP_SCHEMA: Omit<SettingsSchema, "value"> = {
  ns: DESKTOP_NS, title: "This app", group: "Desktop", order: 1000,
  fields: [
    { key: "theme", label: "Theme", type: "select", options: [{ value: "day", label: "Day (clouds)" }, { value: "night", label: "Night (firmament)" }],
      help: "Day is the default: cloud-white panels on a sky. Night is the same desk under the stars." },
    { key: "keepAgentOnQuit", label: "Keep the agent running after Quit", type: "bool",
      help: "Off: quitting Aether (⌘Q, or Quit in the Dock) stops the agent too. Closing the window with the red button never stops it." },
    { key: "agentAutoClose", label: "Close the agent's windows when it is done", type: "bool",
      help: "Windows the agent opened by itself close again once it finishes with them, unless you clicked, scrolled or typed in them, or pinned them. Your own windows and the layout's never close." },
    { key: "agentAutoCloseSec", label: "Close after", type: "number", unit: "s", min: 2, max: 60, step: 1,
      help: "Quiet time in the window after the agent's last action there" },
  ],
};

export const GROUP_PREFIX = "@g:";

/** Every described namespace, the daemon's plus the desktop's own, kept fresh by config.changed. */
export function useSettingsSchema() {
  const has = useHas("sys.settings.schema");
  const q = useRpc<SettingsSchema[]>("sys.settings.schema", {}, { enabled: has === true });
  const desk = useRpc<Record<string, unknown>>("sys.config.get", { ns: DESKTOP_NS });
  const { reload } = q;
  const reloadDesk = desk.reload;
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | null = null;
    const off = on("config.changed", (c) => {
      if (c.ns === DESKTOP_NS) reloadDesk();
      if (t) clearTimeout(t);
      t = setTimeout(() => reload(), 120); // a burst of changes is one fetch
    });
    return () => { off(); if (t) clearTimeout(t); };
  }, [reload, reloadDesk]);
  const list = useMemo(() => {
    const xs = (Array.isArray(q.data) ? q.data : []).filter((s) => s && typeof s.ns === "string" && Array.isArray(s.fields));
    if (!xs.some((s) => s.ns === DESKTOP_NS)) xs.push({ ...DESKTOP_SCHEMA, value: { ...DESKTOP_PREFS, ...(desk.data ?? {}) } });
    return xs;
  }, [q.data, desk.data]);
  const groups = useMemo(() => {
    const first = new Map<string, number>();
    for (const s of list) { const g = s.group || "Other"; first.set(g, Math.min(first.get(g) ?? Infinity, s.order ?? 50)); }
    return [...first.entries()].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0])).map(([g]) => g);
  }, [list]);
  return { list, groups, error: q.error?.message ?? null, reload: () => { reload(); reloadDesk(); } };
}

type Opt = { value: string | number | boolean; label: string };
const opts = (f: SettingsField): Opt[] => (f.options ?? []).map((o) => (typeof o === "object" && o !== null ? { value: o.value, label: o.label ?? String(o.value) } : { value: o, label: String(o) }));
const fieldId = (ns: string, k: string) => ns + "\u0000" + k;

/** One group's namespaces. */
export function SchemaGroup({ group, schema }: { group: string; schema: ReturnType<typeof useSettingsSchema> }) {
  const items = schema.list.filter((s) => (s.group || "Other") === group).sort((a, b) => (a.order ?? 50) - (b.order ?? 50) || a.title.localeCompare(b.title));
  const [msg, setMsg] = useState<{ t: string; bad?: boolean } | null>(null);
  const [errs, setErrs] = useState<Record<string, string>>({});
  /** What was just sent, shown until the daemon's answer (or the re-fetch) replaces it. */
  const [sent, setSent] = useState<Record<string, unknown>>({});
  const flash = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (flash.current) clearTimeout(flash.current); }, []);
  useEffect(() => { setMsg(null); setErrs({}); setSent({}); }, [group]);
  // the fresh schema carries the saved values: what was sent is no longer needed
  useEffect(() => { setSent({}); }, [schema.list]);

  const save = async (ns: string, f: SettingsField, value: unknown) => {
    const id = fieldId(ns, f.key);
    setErrs((e) => { const n = { ...e }; delete n[id]; return n; });
    setSent((s) => ({ ...s, [id]: value }));
    setMsg(null);
    try {
      await call("sys.config.set", { ns, patch: { [f.key]: value } });
      setMsg({ t: `saved ${f.label.toLowerCase()}` });
      if (flash.current) clearTimeout(flash.current);
      flash.current = setTimeout(() => setMsg(null), 2200);
    } catch (e) {
      setErrs((x) => ({ ...x, [id]: errMsg(e) }));
      setMsg({ t: "not saved", bad: true });
      setSent((s) => { const n = { ...s }; delete n[id]; return n; });
    } finally {
      schema.reload();
    }
  };

  return (
    <>
      <div className="bar sub">
        <span className="cap lg" style={{ color: "var(--text2)" }}>{group}</span>
        {msg ? <span className={"ellipsis " + (msg.bad ? "neg" : "pos")} style={{ fontSize: 11.5 }}>{msg.t}</span> : null}
        <span className="grow" />
        <span className="dim" style={{ fontSize: 11.5 }}>Each change is saved at once.</span>
      </div>
      <div className="scroll">
        {schema.error ? <div className="st-note">The daemon's settings list did not load: {schema.error}</div> : null}
        {!items.length ? <Empty title="Nothing here yet" icon="settings">No module has described settings in this group.</Empty> : null}
        {items.map((s) => <NsBlock key={s.ns} s={s} errs={errs} sent={sent} onSave={save} />)}
      </div>
    </>
  );
}

function NsBlock({ s, errs, sent, onSave }: { s: SettingsSchema; errs: Record<string, string>; sent: Record<string, unknown>; onSave: (ns: string, f: SettingsField, v: unknown) => void }) {
  const [adv, setAdv] = useState(false);
  const basic = s.fields.filter((f) => !f.advanced), more = s.fields.filter((f) => f.advanced);
  const row = (f: SettingsField) => {
    const id = fieldId(s.ns, f.key);
    const v = id in sent ? sent[id] : (s.value ?? {})[f.key];
    return <SchemaField key={f.key} ns={s.ns} f={f} value={v} error={errs[id]} onSave={(x) => onSave(s.ns, f, x)} />;
  };
  return (
    <div className="st-grp">
      <div className="st-gt cap row" style={{ gap: 8 }}><span>{s.title}</span><span className="mono mute" style={{ fontSize: 10, textTransform: "none", letterSpacing: 0 }}>{s.ns}</span></div>
      {basic.map(row)}
      {more.length ? (
        <>
          <button className="st-adv" onClick={() => setAdv((a) => !a)} aria-expanded={adv}>
            <Icon name="chevron" size={10} className={adv ? "st-adv-open" : undefined} />
            Advanced <span className="num mute">{more.length}</span>
          </button>
          {adv ? more.map(row) : null}
        </>
      ) : null}
    </div>
  );
}

function SchemaField({ ns, f, value, error, onSave }: { ns: string; f: SettingsField; value: unknown; error?: string; onSave: (v: unknown) => void }) {
  let ctl;
  if (f.type === "bool") ctl = <Switch on={value === true} onChange={(v) => onSave(v)} />;
  else if (f.type === "number") ctl = <NumField value={typeof value === "number" ? value : Number(value ?? 0)} f={f} onCommit={onSave} />;
  else if (f.type === "select") {
    const os = opts(f);
    const i = os.findIndex((o) => o.value === value);
    ctl = (
      <select className="input" style={{ minWidth: 160 }} value={i < 0 ? "" : String(i)} onChange={(e) => { const o = os[Number(e.target.value)]; if (o) onSave(o.value); }}>
        {i < 0 ? <option value="" disabled>{value === undefined || value === "" ? "not set" : String(value)}</option> : null}
        {os.map((o, n) => <option key={n} value={String(n)}>{o.label}</option>)}
      </select>
    );
  } else if (f.type === "secret-ref") ctl = <SecretRef name={String(value ?? f.key)} />;
  else ctl = <TextField value={value === undefined || value === null ? "" : String(value)} onCommit={onSave} />;
  return (
    <div className="st-f" data-aether-target={`setting:${ns}.${f.key}`}>
      <div className="st-l">
        <div className="row" style={{ gap: 6 }}>
          <span className="st-label">{f.label}</span>
          {f.advanced ? <span className="chip">advanced</span> : null}
        </div>
        {f.help ? <div className="st-hint">{f.help}</div> : null}
        {error ? <div className="st-hint neg st-err">{error}</div> : null}
      </div>
      <div className="st-c">{ctl}</div>
    </div>
  );
}

function NumField({ value, f, onCommit }: { value: number; f: SettingsField; onCommit: (n: number) => void }) {
  const [t, setT] = useState(String(value));
  useEffect(() => setT(String(value)), [value]);
  const fits = (n: number) => (f.min === undefined || n >= f.min) && (f.max === undefined || n <= f.max);
  const commit = (s: string) => { const n = Number(s); if (s.trim() !== "" && Number.isFinite(n) && fits(n)) { if (n !== value) onCommit(n); } else setT(String(value)); };
  const range = f.min !== undefined && f.max !== undefined;
  return (
    <div className="row" style={{ gap: 8, justifyContent: "flex-end" }}>
      {range ? <input type="range" className="st-range" min={f.min} max={f.max} step={f.step ?? 1} value={Number.isFinite(Number(t)) ? Number(t) : value}
        onChange={(e) => setT(e.target.value)} onPointerUp={(e) => commit((e.target as HTMLInputElement).value)} onKeyUp={(e) => commit((e.target as HTMLInputElement).value)} /> : null}
      <input className="input mono st-num" value={t} onChange={(e) => setT(e.target.value)} onBlur={(e) => commit(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter") commit((e.target as HTMLInputElement).value); }} />
      <span className="st-unit">{f.unit ?? ""}</span>
    </div>
  );
}

function TextField({ value, onCommit }: { value: string; onCommit: (s: string) => void }) {
  const [t, setT] = useState(value);
  useEffect(() => setT(value), [value]);
  return <input className="input" style={{ width: 240 }} value={t} spellCheck={false} placeholder={value === "" ? "not set" : undefined} onChange={(e) => setT(e.target.value)}
    onBlur={() => { if (t !== value) onCommit(t); }} onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }} />;
}

/** A setting that names a key in the Keychain: never the secret itself, only whether it is set. */
function SecretRef({ name }: { name: string }) {
  const k = useCell(keyCell) as Record<string, boolean | undefined>;
  const set = !!k[name];
  return (
    <div className="row" style={{ gap: 4 }}>
      <span className={"chip " + (set ? "pos" : "")}><span className="mono">{name}</span> {set ? "set" : "not set"}</span>
      <button className="btn sm" onClick={() => open("keys")}>Keys</button>
    </div>
  );
}
