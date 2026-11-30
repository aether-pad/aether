/** Files.tsx — the agent's workspace folder: browse and read. Workspace-only, read-only. */
import { useEffect, useMemo, useState } from "react";
import { useRpc, useHas } from "../lib/query.ts";
import * as f from "../lib/fmt.ts";
import { Gate, Empty, useNow } from "../ui/kit.tsx";
import { Icon } from "../ui/icons.tsx";
import { Markdown } from "../ui/Markdown.tsx";
import { TitleSlot, useWin } from "../os/Window.tsx";
import { Arrow } from "./sx.tsx";
import "./files.css";

type Entry = { name: string; dir: boolean; size: number; mtime: number };

export default function Files() {
  const ok = useHas("files.list", "files.read");
  return (
    <Gate ok={ok} module="Workspace" methods={["files.list", "files.read"]}>
      <Body />
    </Gate>
  );
}

const join = (a: string, b: string) => (a ? a.replace(/\/+$/, "") + "/" + b : b);
const bytes = (n: number) => (n < 1024 ? n + " B" : n < 1024 ** 2 ? (n / 1024).toFixed(1) + " KB" : (n / 1024 ** 2).toFixed(1) + " MB");

function Body() {
  const win = useWin();
  const [path, setPath] = useState<string>((win.params.path as string) || "");
  const [file, setFile] = useState<string | null>((win.params.file as string) || null);
  const list = useRpc<{ path: string; entries: Entry[] }>("files.list", { path }, { refreshMs: 20_000 });
  const now = useNow(30_000);
  useEffect(() => { if (win.params.path !== undefined) setPath(win.params.path as string); if (win.params.file) setFile(win.params.file as string); }, [win.params.path, win.params.file]);

  const [auto, setAuto] = useState(!win.params.file);
  useEffect(() => {
    if (!auto || file || !list.data) return;
    const readme = list.data.entries.find((e) => !e.dir && /^readme\.md$/i.test(e.name));
    if (readme) setFile(join(path, readme.name));
    setAuto(false);
  }, [auto, file, list.data, path]);
  const entries = useMemo(() => (list.data?.entries ?? []).slice().sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1)), [list.data]);
  const crumbs = path ? path.split("/").filter(Boolean) : [];
  const totalSize = entries.reduce((s, e) => s + (e.dir ? 0 : e.size), 0);

  return (
    <div className="fl col" style={{ flex: 1 }}>
      <TitleSlot>
        <span className="sx-gate">READ ONLY</span>
      </TitleSlot>
      <div className="fl-crumbs">
        <button className="sx-fac sm fl-up" disabled={!path} title="Up one folder" aria-label="Up one folder" onClick={() => { setPath(crumbs.slice(0, -1).join("/")); setFile(null); }}><Icon name="back" size={11} /></button>
        <button className={"fl-crumb" + (!path ? " on" : "")} onClick={() => { setPath(""); setFile(null); }}>workspace</button>
        {crumbs.map((c, i) => (
          <span key={i} className="row" style={{ gap: 2 }}>
            <Arrow size={11} className="fl-to" />
            <button className={"fl-crumb" + (i === crumbs.length - 1 ? " on" : "")} onClick={() => { setPath(crumbs.slice(0, i + 1).join("/")); setFile(null); }}>{c}</button>
          </span>
        ))}
        <span className="grow" />
        <span className="fl-sum num">{entries.length} items · {bytes(totalSize)}</span>
      </div>
      <div className="split">
        <div className="pane" style={{ flex: "0 0 46%" }}>
          <div className="thead">
            <div className="grow">Name</div>
            <div style={{ width: 64 }} className="right">Size</div>
            <div style={{ width: 54 }} className="right">Modified</div>
          </div>
          <div className="scroll">
            {entries.length ? entries.map((e) => {
              const p = join(path, e.name);
              return (
                <div key={e.name} className={"trow click" + (file === p ? " sel" : "")} onClick={() => { if (e.dir) { setPath(p); setFile(null); } else setFile(p); }}>
                  <div className="grow row" style={{ gap: 7 }}>
                    <span className={"fl-ico" + (e.dir ? " dir" : "")}><Icon name={e.dir ? "folder" : "file"} size={12} /></span>
                    <span className="ellipsis" style={{ color: e.dir ? "var(--text)" : "var(--text2)" }}>{e.name}</span>
                  </div>
                  <div style={{ width: 64 }} className="right num dim">{e.dir ? "" : bytes(e.size)}</div>
                  <div style={{ width: 54 }} className="right num mute" title={new Date(e.mtime).toLocaleString("en-GB")}>{f.ago(e.mtime, now)}</div>
                </div>
              );
            }) : <Empty title={list.loading ? "Loading" : list.error ? "Cannot open" : "Empty folder"} icon="folder">{list.error ? list.error.message : "The agent writes reports, notes and exports here."}</Empty>}
          </div>
        </div>
        <div className="pane grow">{file ? <Preview path={file} /> : <Empty title="No file selected" icon="file">Pick a file to read it here.</Empty>}</div>
      </div>
    </div>
  );
}

function Preview({ path }: { path: string }) {
  const r = useRpc<{ path: string; text: string; truncated: boolean }>("files.read", { path });
  const md = /\.(md|markdown)$/i.test(path);
  return (
    <div className="col" style={{ flex: 1, minHeight: 0 }}>
      <div className="bar sub">
        <Icon name="file" size={12} className="mute" />
        <span className="mono ellipsis" style={{ color: "var(--text2)" }}>{path}</span>
        <span className="grow" />
        {r.data?.truncated ? <span className="sx-gate cau">TRUNCATED</span> : null}
        {r.data ? <span className="cap sm">{r.data.text.split("\n").length} lines</span> : null}
      </div>
      <div className="scroll">
        {r.error ? <Empty title="Cannot read">{r.error.message}</Empty>
          : !r.data ? <Empty title="Loading" />
          : md ? <div style={{ padding: "10px 14px" }}><Markdown text={r.data.text} /></div>
          : <pre className="fl-pre sel">{r.data.text}</pre>}
        {r.data?.truncated ? <div className="cau" style={{ padding: "6px 14px 12px", fontSize: 11.5 }}>Only the start of this file is shown.</div> : null}
      </div>
    </div>
  );
}
