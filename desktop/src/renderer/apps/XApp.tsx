/**
 * XApp.tsx — the X tracker: key status, watches (handles, queries, lists) and
 * the live feed of matching posts. Mints and cashtags in a post that the
 * trench feed knows link straight to the token.
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { XPost } from "../../../../shared/contract.ts";
import { call, on, errMsg } from "../lib/bridge.ts";
import { useRpc, useHas } from "../lib/query.ts";
import { useCell } from "../lib/store.ts";
import { tokens, keys } from "../lib/live.ts";
import * as f from "../lib/fmt.ts";
import { Gate, Empty, Seg, useNow } from "../ui/kit.tsx";
import { Icon } from "../ui/icons.tsx";
import { TitleSlot } from "../os/Window.tsx";
import { open } from "../os/wm.ts";
import { imgSrc, openUrl, hostOf, pathOf, isWebLink } from "../lib/media.ts";
import "./board.css";
import "./x.css";

type Watch = { id: string; kind: "handle" | "query" | "list"; value: string; enabled: boolean };
type XStatus = { configured: boolean; ok: boolean; lastError?: string; requestsToday: number; watches: number };

export default function XApp() {
  const ok = useHas("x.feed");
  return (
    <Gate ok={ok} module="X tracker" methods={["x.feed", "x.watches", "x.status"]}>
      <XBody />
    </Gate>
  );
}

function XBody() {
  const st = useRpc<XStatus>("x.status", {}, { refreshMs: 15_000 });
  const ws = useRpc<Watch[]>("x.watches", {});
  const feed = useRpc<XPost[]>("x.feed", { limit: 200 });
  const k = useCell(keys);
  const [posts, setPosts] = useState<XPost[]>([]);
  const [watch, setWatch] = useState<string>("all");
  const [showWatches, setShowWatches] = useState(false);
  const now = useNow(5000);

  useEffect(() => { if (feed.data) setPosts(feed.data); }, [feed.data]);
  useEffect(() => on("x.post", (p: XPost) => setPosts((xs) => [p, ...xs.filter((x) => x.id !== p.id)].slice(0, 400))), []);

  // The key cell updates the moment a key is set (sys.keys); x.status catches up on its next poll.
  const configured = !!k.x_bearer || !!st.data?.configured;
  useEffect(() => { st.reload(); }, [k.x_bearer]); // eslint-disable-line
  const shown = useMemo(() => (watch === "all" ? posts : posts.filter((p) => p.watch === watch)), [posts, watch]);
  const lastHour = posts.filter((p) => now - p.at < 3600_000).length;
  const mintsSeen = new Set(posts.flatMap((p) => p.mints)).size;
  const watchList = ws.data ?? [];

  return (
    <div className="xa col ab-app" style={{ flex: 1 }}>
      <TitleSlot>
        {st.data ? (
          configured ? (
            st.data.ok ? <span className="chip pos">link ok</span> : st.data.lastError ? <span className="chip neg" title={st.data.lastError}>error</span> : <span className="chip solid">key set</span>
          ) : <span className="chip cau">no key</span>
        ) : null}
        <span className="grow" />
        <button className={"btn sm" + (showWatches ? " on" : "")} onClick={() => setShowWatches((v) => !v)}><Icon name="filter" size={11} />Watches {watchList.length ? <span className="num">{watchList.filter((w) => w.enabled).length}</span> : null}</button>
      </TitleSlot>

      <div className="tiles" style={{ gridTemplateColumns: "repeat(4, 1fr)" }}>
        <div className="tile"><span className="cap sm">Requests today</span><div className="v">{st.data ? f.int(st.data.requestsToday) : f.DASH}</div></div>
        <div className="tile"><span className="cap sm">Posts · 1h</span><div className="v">{f.int(lastHour)}</div></div>
        <div className="tile"><span className="cap sm">Mints seen</span><div className="v">{f.int(mintsSeen)}</div></div>
        <div className="tile"><span className="cap sm">Watches on</span><div className="v">{st.data ? f.int(st.data.watches) : watchList.filter((w) => w.enabled).length}</div></div>
      </div>

      {!configured ? (
        <div className="xa-warn">
          <span className="chip cau">No X key</span>
          <span className="grow">The tracker cannot read X without an <span className="mono">x_bearer</span> token. Nothing below is live until one is set.</span>
          <button className="btn sm" onClick={() => open("keys")}>Open Keys</button>
        </div>
      ) : st.data && !st.data.ok && st.data.lastError ? (
        <div className="xa-warn neg"><span className="chip neg">Error</span><span className="grow mono">{st.data.lastError}</span></div>
      ) : null}

      {showWatches ? <Watches list={watchList} reload={() => { ws.reload(); st.reload(); }} /> : null}

      <div className="bar sub">
        <span className="cap sm">Watch</span>
        <select className="input" value={watch} onChange={(e) => setWatch(e.target.value)} style={{ maxWidth: 220 }}>
          <option value="all">All watches</option>
          {watchList.map((w) => <option key={w.id} value={w.value}>{w.kind}: {w.value}</option>)}
        </select>
        <span className="grow" />
        <span className="cap sm"><span className="num" style={{ color: "var(--text2)" }}>{shown.length}</span> posts</span>
      </div>

      <div className="scroll">
        {shown.length ? shown.map((p) => <Post key={p.id} p={p} now={now} />) : (
          <Empty title={feed.loading ? "Loading" : "No posts yet"} icon="x">
            {configured ? "Posts that match an enabled watch appear here as they are found." : "Set an X bearer token in Keys to start the tracker."}
          </Empty>
        )}
      </div>
    </div>
  );
}

function Watches({ list, reload }: { list: Watch[]; reload: () => void }) {
  const [kind, setKind] = useState<Watch["kind"]>("handle");
  const [value, setValue] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const add = async () => {
    const v = value.trim().replace(/^@/, kind === "handle" ? "" : "@");
    if (!v) return;
    setBusy(true); setErr(null);
    try { await call("x.watch.add", { kind, value: v }); setValue(""); reload(); } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  const remove = async (id: string) => {
    try { await call("x.watch.remove", { id }); reload(); } catch (e) { setErr(errMsg(e)); }
  };
  return (
    <div className="xa-watches">
      <form className="row" onSubmit={(e) => { e.preventDefault(); add(); }}>
        <Seg value={kind} options={["handle", "query", "list"]} onChange={setKind} />
        <input className="input grow" value={value} onChange={(e) => setValue(e.target.value)} placeholder={kind === "handle" ? "@handle" : kind === "query" ? "search query, e.g. pump.fun ca" : "list id or name"} spellCheck={false} />
        <button className="btn" disabled={busy || !value.trim()}><Icon name="plus" size={11} />Add</button>
      </form>
      {err ? <div className="neg" style={{ fontSize: 11.5, marginTop: 4 }}>{err}</div> : null}
      <div className="xa-wl">
        {list.length ? list.map((w) => (
          <div key={w.id} className={"xa-w" + (w.enabled ? "" : " off")}>
            <span className="cap sm">{w.kind}</span>
            <span className="grow ellipsis">{w.kind === "handle" ? "@" + w.value : w.value}</span>
            {!w.enabled ? <span className="chip">off</span> : null}
            <button className="btn icon sm ghost" title="Remove watch" onClick={() => remove(w.id)}><Icon name="trash" size={11} /></button>
          </div>
        )) : <span className="dim" style={{ fontSize: 12 }}>No watches yet.</span>}
      </div>
    </div>
  );
}

function Post({ p, now }: { p: XPost; now: number }) {
  const tk = useCell(tokens);
  const [note, setNote] = useState<string | null>(null);
  const pic = imgSrc(p.media?.[0]);
  const links = (p.links ?? []).filter(isWebLink).slice(0, 3);
  const view = async () => {
    const r = await openUrl(p.url);
    setNote(r === "opened" ? null : r === "copied" ? "Link copied. Paste it in your browser." : "This post has no link to open.");
    if (r !== "opened") setTimeout(() => setNote(null), 4000);
  };
  const known = p.mints.filter((m) => tk.map.has(m));
  const bySym = new Map<string, string>();
  for (const t of tk.map.values()) bySym.set("$" + t.symbol.toUpperCase(), t.mint);
  return (
    <div className="xa-post" data-aether-target={"post:" + p.id}>
      <div className="row xa-head">
        <span className="xa-handle">@{p.handle}</span>
        {p.name && p.name !== p.handle ? <span className="dim ellipsis">{p.name}</span> : null}
        {p.followers !== undefined ? <span className="num mute">{f.compact(p.followers, 1)}</span> : null}
        <span className="grow" />
        {p.watch ? <span className="chip">{p.watch}</span> : null}
        {p.source === "xai" ? <span className="chip" title="Found by xAI live search">xAI</span> : null}
        <span className="num mute" style={{ fontSize: 10.5 }}>{f.ago(p.at, now)}</span>
      </div>
      <div className="xa-text sel">{highlight(p.text, p.mints, bySym)}</div>
      {pic ? <PostPic src={pic} /> : null}
      {links.length ? (
        <div className="xa-links">
          {links.map((u) => <button key={u} className="xa-link" title={u} onClick={async () => { const r = await openUrl(u); if (r === "copied") { setNote("Link copied. Paste it in your browser."); setTimeout(() => setNote(null), 4000); } }}><Icon name="link" size={10} />{hostOf(u)}<span className="mute ellipsis">{pathOf(u)}</span></button>)}
        </div>
      ) : null}
      <div className="row xa-foot">
        <span className="num mute">♥ {f.int(p.likes)}</span>
        <span className="num mute">⟳ {f.int(p.reposts)}</span>
        {p.cashtags.map((c) => {
          // prefer the mint named in the post itself when its symbol matches the cashtag
          const inPost = known.find((m) => "$" + tk.map.get(m)!.symbol.toUpperCase() === c.toUpperCase());
          const m = inPost ?? bySym.get(c.toUpperCase());
          return m ? (
            <button key={c} className="chip you xa-tok" data-aether-target={"token:" + m} onClick={() => open("trenches", { mint: m })}>{c}</button>
          ) : <span key={c} className="chip">{c}</span>;
        })}
        {known.filter((m) => !p.cashtags.some((c) => c.toUpperCase() === "$" + tk.map.get(m)!.symbol.toUpperCase())).map((m) => (
          <button key={m} className="chip you xa-tok" data-aether-target={"token:" + m} onClick={() => open("trenches", { mint: m })}>${tk.map.get(m)!.symbol}</button>
        ))}
        {p.mints.filter((m) => !tk.map.has(m)).map((m) => <span key={m} className="chip mono" title={m}>{f.short(m, 4)}</span>)}
        <span className="grow" />
        {note ? <span className="xa-note">{note}</span> : null}
        <button className="btn sm xa-act" onClick={view} disabled={!p.url} data-aether-target={"btn:view:" + p.id} title={p.url}><Icon name="eye" size={10} />View</button>
        <button className="btn sm xa-act xa-launch" onClick={() => open("launch", { post: p.id, at: Date.now() })} data-aether-target={"btn:launch:" + p.id} title="Make a coin from this post"><Icon name="launch" size={10} />Launch</button>
      </div>
    </div>
  );
}

function PostPic({ src }: { src: string }) {
  const [bad, setBad] = useState(false);
  if (bad) return null;
  return <div className="xa-pic"><img src={src} alt="" loading="lazy" draggable={false} onError={() => setBad(true)} /></div>;
}

function highlight(text: string, mints: string[], bySym: Map<string, string>): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\$[A-Za-z][A-Za-z0-9]{0,11}|[1-9A-HJ-NP-Za-km-z]{32,44})/g;
  let last = 0, m: RegExpExecArray | null, k = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const t = m[0];
    if (t.startsWith("$")) out.push(<span key={k++} className={bySym.has(t.toUpperCase()) ? "you" : "xa-tag"}>{t}</span>);
    else if (mints.includes(t) || t.length >= 32) out.push(<span key={k++} className="xa-mint mono" title={t}>{f.short(t, 5)}</span>);
    else out.push(t);
    last = m.index + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
