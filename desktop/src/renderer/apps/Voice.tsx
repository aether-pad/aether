/**
 * Voice.tsx — Aether's ears and mouth.
 *
 * Left: the live side. Readiness and microphone permission in plain words,
 * setup (install the speech model and audio helper, with progress), the input
 * level, hold-to-talk (button or Space) or the wake word, what the listener
 * accepted and dropped, and the transcript as it is heard.
 * Right: how it listens and speaks. Wake word, speech model, echo cancel,
 * barge-in, end-of-turn, the macOS voice with speed and volume, and whether a
 * spoken yes may approve risky actions. Every control writes the `voice`
 * config namespace; nothing here touches the microphone or asks macOS for it.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { VoiceStatus, Events } from "../../../../shared/contract.ts";
import { call, on, errMsg, errCode } from "../lib/bridge.ts";
import { useRpc, useHas, useConfig } from "../lib/query.ts";
import { useCell } from "../lib/store.ts";
import { voiceState } from "../lib/live.ts";
import * as f from "../lib/fmt.ts";
import { Gate, Empty, Seg, Switch, Gauge, CautionSwitch } from "../ui/kit.tsx";
import { Icon } from "../ui/icons.tsx";
import { TitleSlot, useWin } from "../os/Window.tsx";
import { Arrow, Way, Steps } from "./sx.tsx";
import "./voice.css";

type Line = { text: string; final: boolean; at: number };
type Mode = VoiceStatus["mode"];
type Cfg = { mode?: Mode; wakeWord?: string; model?: string; language?: string; sayVoice?: string; rate?: number; volume?: number; echoCancel?: boolean; bargeIn?: boolean; smartEndOfTurn?: boolean; canApprove?: boolean };
type Model = { name: string; mb: number; installed: boolean; current: boolean };
type Voices = { default: string; voices: { name: string; id: string; lang: string; quality: string }[] };
type InstallResult = { ok: boolean; steps: { step: string; ok: boolean; detail: string }[] };
type Progress = Events["voice.install"];

const STATE_LABEL: Record<VoiceStatus["state"], string> = { off: "Off", idle: "Idle", listening: "Listening", hearing: "Hearing you", thinking: "Thinking", speaking: "Speaking" };
const MIC: Record<VoiceStatus["microphone"], { word: string; tone: string; sub: string }> = {
  authorized: { word: "Allowed", tone: "pos", sub: "macOS permission" },
  denied: { word: "Blocked", tone: "neg", sub: "denied in macOS" },
  restricted: { word: "Restricted", tone: "neg", sub: "by a Mac policy" },
  notDetermined: { word: "Not asked", tone: "", sub: "macOS asks on first start" },
  unknown: { word: "Unknown", tone: "", sub: "not checked yet" },
};
const STATS: [keyof NonNullable<VoiceStatus["stats"]>, string, string][] = [
  ["utterances", "Heard", "Stretches of speech the listener cut out"],
  ["accepted", "Accepted", "Passed on to Aether as something you said"],
  ["noise", "Noise", "Dropped as background noise"],
  ["echo", "Echo", "Dropped as Aether's own voice coming back"],
  ["unaddressed", "No wake", "Speech without the wake word, ignored"],
];
const size = (mb: number) => (mb >= 1000 ? (mb / 1000).toFixed(1) + " GB" : mb + " MB");

export default function Voice() {
  const ok = useHas("voice.status", "voice.start", "voice.stop");
  return (
    <Gate ok={ok} module="Voice" methods={["voice.status", "voice.start", "voice.stop", "voice.say"]}>
      <VoiceInner />
    </Gate>
  );
}

/** Rolling input level, drawn on canvas only while the window is visible and the mic is on. */
function Level({ active }: { active: boolean }) {
  const cv = useRef<HTMLCanvasElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const { visible } = useWin();
  const hist = useRef<number[]>(new Array(160).fill(0));
  useEffect(() => voiceState.subscribe(() => { const v = voiceState.get(); hist.current.push(v.state === "off" ? 0 : Math.max(0, Math.min(1, v.level))); if (hist.current.length > 160) hist.current.shift(); }), []);
  useEffect(() => {
    const c = cv.current!, w = wrap.current!;
    const g = c.getContext("2d")!;
    let raf = 0, last = 0;
    const draw = (now: number) => {
      raf = requestAnimationFrame(draw);
      if (now - last < 50) return;
      last = now;
      const W = w.clientWidth, H = w.clientHeight, dpr = devicePixelRatio || 1;
      if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); c.style.width = W + "px"; c.style.height = H + "px"; }
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, W, H);
      const mid = H / 2, xs = hist.current, n = xs.length, bw = W / n;
      // threshold guides at 25 / 50 / 75 %
      g.strokeStyle = "rgba(38,49,64,0.7)"; g.lineWidth = 1;
      for (const q of [0.25, 0.5, 0.75]) { const y = Math.round(mid - q * (mid - 4)) + 0.5, y2 = Math.round(mid + q * (mid - 4)) + 0.5; g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.moveTo(0, y2); g.lineTo(W, y2); g.stroke(); }
      for (let i = 0; i < n; i++) {
        const v = xs[i], h = Math.max(1, v * (mid - 4));
        const age = (n - i) / n;
        g.fillStyle = v > 0.85 ? `rgba(255, 210, 63,${1 - age * 0.6})` : `rgba(227,233,239,${0.9 - age * 0.65})`;
        g.fillRect(i * bw + 0.5, mid - h, Math.max(1, bw - 1.5), h * 2);
      }
      g.strokeStyle = "rgba(85,96,108,0.8)"; g.beginPath(); g.moveTo(0, mid + 0.5); g.lineTo(W, mid + 0.5); g.stroke();
    };
    if (visible && active) raf = requestAnimationFrame(draw);
    else { const W = w.clientWidth, H = w.clientHeight; g.clearRect(0, 0, W * 4, H * 4); }
    return () => cancelAnimationFrame(raf);
  }, [visible, active]);
  return (
    <div ref={wrap} className="vox-level">
      <canvas ref={cv} />
      {!active ? <div className="vox-level-off cap">Mic off</div> : null}
    </div>
  );
}

function VoiceInner() {
  const win = useWin();
  const vs = useCell(voiceState);
  // Stats only move while it runs; otherwise status is refreshed on a state change and when the window is focused.
  const st = useRpc<VoiceStatus>("voice.status", {}, { refreshMs: vs.state !== "off" ? 2500 : undefined, deps: [win.focused] });
  const cfg = useConfig<Cfg>("voice");
  const models = useRpc<Model[]>("voice.models");
  const voices = useRpc<Voices>("voice.voices");
  const [tab, setTab] = useState<"live" | "setup">("live");
  const [mode, setMode] = useState<Mode>("push");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [say, setSay] = useState("Paper mode, three open, equity up today.");
  const [said, setSaid] = useState<{ t: string; bad?: boolean } | null>(null);
  const [prog, setProg] = useState<Progress | null>(null);
  const [installing, setInstalling] = useState(false);
  const [result, setResult] = useState<InstallResult | null>(null);
  const [holding, setHolding] = useState(false);
  const [pttNote, setPttNote] = useState<string | null>(null);
  const logRef = useRef<HTMLDivElement>(null);

  const reloadAll = useRef(() => {});
  reloadAll.current = () => { st.reload(); models.reload(); };

  useEffect(() => { if (st.data) setMode(st.data.mode); }, [st.data?.mode]); // eslint-disable-line
  // Refresh status when the state changes (not on every level tick).
  const lastState = useRef(vs.state);
  useEffect(() => { if (vs.state !== lastState.current) { lastState.current = vs.state; st.reload(); } }, [vs.state]); // eslint-disable-line
  useEffect(() => on("voice.transcript", (t: Line) => setLines((xs) => {
    const base = xs.length && !xs[xs.length - 1].final ? xs.slice(0, -1) : xs.slice();
    base.push(t);
    return base.slice(-200);
  })), []);
  useEffect(() => { const el = logRef.current; if (el) el.scrollTop = el.scrollHeight; }, [lines]);
  // Coming back from System Settings (microphone permission) shows the new answer without a restart.
  useEffect(() => { const back = () => reloadAll.current(); window.addEventListener("focus", back); return () => window.removeEventListener("focus", back); }, []);
  // Install progress arrives as events, whoever started it (this window, the CLI, another client).
  useEffect(() => on("voice.install", (p) => {
    if (p.stage === "done") { setProg(null); setInstalling(false); reloadAll.current(); }
    else setProg(p);
  }), []);

  const s = st.data;
  const c = cfg.value ?? {};
  const state = vs.state !== "off" || !s ? vs.state : s.state;
  const on_ = state !== "off";
  const pushOn = on_ && mode === "push";
  const wake = s?.wakeWord || c.wakeWord || "aether";
  const Wake = wake.charAt(0).toUpperCase() + wake.slice(1);
  const mic = s ? MIC[s.microphone] ?? MIC.unknown : null;
  const micBlocked = s?.microphone === "denied" || s?.microphone === "restricted";
  const working = installing || !!prog;

  const setCfg = useCallback(async (p: Partial<Cfg>) => { if (await cfg.patch(p)) reloadAll.current(); }, [cfg.patch]);

  const toggle = async () => {
    setBusy(true); setErr(null);
    try {
      const r = (await call(on_ ? "voice.stop" : "voice.start", on_ ? {} : { mode })) as VoiceStatus;
      st.set(r);
      voiceState.set({ state: r.state, level: 0 });
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  const changeMode = async (m: Mode) => {
    setMode(m); setErr(null); setPttNote(null);
    try {
      if (on_) st.set((await call("voice.start", { mode: m })) as VoiceStatus);
      await cfg.patch({ mode: m }); // the strip's switch and the next start use the same mode
    } catch (e) { setErr(errMsg(e)); }
  };
  const test = async () => {
    if (!say.trim()) return;
    setSaid(null);
    try { await call("voice.say", { text: say.trim() }); setSaid({ t: "sent to " + (s?.tts ?? "speech") }); } catch (e) { setSaid({ t: errMsg(e), bad: true }); }
  };
  const interrupt = async () => { try { await call("voice.interrupt", {}); } catch (e) { setPttNote(errMsg(e)); } };

  const install = async (model?: string) => {
    setInstalling(true); setResult(null); setErr(null);
    try { setResult(await call("voice.install", model ? { model } : {})); setInstalling(false); setProg(null); }
    catch (e) {
      // A slow download can outlive the call; progress events keep coming and "done" ends it.
      if (/^timeout/i.test(errMsg(e))) return;
      setResult({ ok: false, steps: [{ step: "install", ok: false, detail: errMsg(e) }] }); setInstalling(false); setProg(null);
    } finally { reloadAll.current(); }
  };
  const pickModel = (name: string) => {
    const m = models.data?.find((x) => x.name === name);
    if (!m || m.current) return;
    if (m.installed) setCfg({ model: name }); else install(name);
  };

  /* push-to-talk: one ordered stream of down/up, errors kept quiet */
  const held = useRef(false);
  const chain = useRef<Promise<void>>(Promise.resolve());
  const ptt = useCallback((down: boolean) => {
    if (held.current === down) return;
    held.current = down; setHolding(down);
    chain.current = chain.current.then(async () => {
      try { await call("voice.ptt", { down }); setPttNote(null); }
      catch (e) {
        held.current = false; setHolding(false);
        const code = errCode(e);
        setPttNote(code === "E_NOT_READY" ? "Voice is off. Turn it on, then hold to talk." : code === "E_BAD_REQUEST" ? "Hold to talk works in push mode only." : errMsg(e));
      }
    });
  }, []);
  useEffect(() => {
    if (!win.focused || !pushOn) return;
    const typing = () => { const el = document.activeElement as HTMLElement | null; return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable); };
    const down = (e: KeyboardEvent) => {
      if (e.code !== "Space" || e.metaKey || e.ctrlKey || e.altKey || typing()) return;
      e.preventDefault(); // Space talks; it must not also press a focused button
      if (!e.repeat) ptt(true);
    };
    const up = (e: KeyboardEvent) => { if (e.code !== "Space" || !held.current) return; e.preventDefault(); ptt(false); };
    const drop = () => ptt(false);
    window.addEventListener("keydown", down, true);
    window.addEventListener("keyup", up, true);
    window.addEventListener("blur", drop);
    return () => { window.removeEventListener("keydown", down, true); window.removeEventListener("keyup", up, true); window.removeEventListener("blur", drop); ptt(false); };
  }, [win.focused, pushOn, ptt]);

  const lit = state === "hearing" ? "you" : state === "speaking" || state === "thinking" ? "agent" : state === "listening" ? "pos" : "";
  const canInterrupt = state === "speaking" || state === "thinking";
  const showSetup = (s && !s.ready) || working || !!result;

  return (
    <div className="col vox" data-tab={tab}>
      <TitleSlot>{on_ ? <span className={"chip " + (lit || "solid")}>{STATE_LABEL[state]}</span> : s && !s.ready ? <span className="chip cau">setup</span> : null}</TitleSlot>
      <Steps steps={[{ label: "Install", done: !!s?.ready }, { label: "Microphone", done: s?.microphone === "authorized" }, { label: "Talk", done: on_ }]}
        current={!s ? -1 : !s.ready ? 0 : micBlocked ? 1 : on_ ? -1 : 2} />
      <div className={"sx-board vox-board" + (on_ ? " ok" : s && !s.ready ? "" : "")}>
        {on_ ? <span className={"vox-lamp " + lit}><i /></span> : <Arrow size={22} />}
        <div className="grow" style={{ minWidth: 0 }}>
          <div className="sx-board-t">{on_ ? STATE_LABEL[state] : !s ? "Voice" : !s.ready ? "Set up voice" : "Turn voice on"}</div>
          <div className="sx-board-s">{on_
            ? (mode === "push" ? "Hold the talk button or Space and speak." : <>Say “{Wake}” to start or end a sentence.</>)
            : !s ? "Loading" : !s.ready ? "Downloads the speech model and builds the audio helper on this Mac. A few minutes, once."
            : mode === "push" ? "Push to talk: Aether only listens while you hold the button or Space." : <>Background: Aether listens for “{Wake}”.</>}</div>
        </div>
        <Seg value={mode} options={[["push", "Push to talk"], ["background", "Background"]]} onChange={changeMode} />
        {s && !s.ready && !on_ ? (
          <button className="sx-fac" disabled={working} onClick={() => install()}>{working ? "Installing…" : result ? "Install again" : <>Install<Arrow size={12} /></>}</button>
        ) : on_ ? (
          <button className="sx-stop" disabled={busy} onClick={toggle}><Icon name="stop" size={11} />Turn off</button>
        ) : (
          <button className="sx-fac" disabled={busy || !s} onClick={toggle}><Icon name="voice" size={12} />Turn on</button>
        )}
      </div>
      <div className="bar sub vox-tabs">
        <Seg value={tab} options={[["live", "Live"], ["setup", "Settings"]]} onChange={setTab} />
      </div>
      {err ? <div className="vox-err neg">{err}</div> : null}
      <div className="split">
        <div className="pane grow vox-live">
          <div className="tiles" style={{ gridTemplateColumns: "58px 112px minmax(0, 1fr) minmax(0, 1fr)" }}>
            <div className="tile"><span className="cap sm">Ready</span><div className={"v " + (s ? (s.ready ? "pos" : "cau") : "")}>{s ? (s.ready ? "Yes" : "No") : f.DASH}</div></div>
            <div className="tile" title={mic?.sub}>
              <span className="cap sm">Microphone</span>
              <div className={"v vox-mic " + (mic?.tone ?? "")}><i />{mic?.word ?? f.DASH}</div>
            </div>
            <div className="tile"><span className="cap sm">Hearing</span><div className="v ellipsis" style={{ fontSize: 12 }} title={s?.stt}>{s?.stt || f.DASH}</div></div>
            <div className="tile"><span className="cap sm">Speaking</span><div className="v ellipsis" style={{ fontSize: 12 }} title={s?.tts}>{s?.tts || f.DASH}</div></div>
          </div>
          {micBlocked ? (
            <div className="vox-note neg-a">
              <Icon name="warn" size={13} className="neg" />
              <span>The microphone is {s!.microphone === "denied" ? "blocked" : "restricted"} for Aether. Allow it in <b>System Settings → Privacy &amp; Security → Microphone</b>, then start voice again.</span>
            </div>
          ) : s?.microphone === "notDetermined" && !on_ ? (
            <div className="vox-note"><Icon name="voice" size={12} className="mute" /><span>macOS will ask for the microphone the first time voice starts.</span></div>
          ) : null}
          {showSetup ? (
            <div className={"vox-setup" + (working ? " run" : result?.ok && s?.ready ? " ok" : "")}>
              <div className="row">
                <span className={"cap " + (working ? "you" : result?.ok ? "pos" : "cau")}>{working ? "Installing" : result ? (result.ok ? "Install finished" : "Install incomplete") : "Not ready"}</span>
                <span className="grow" />
                {result && !working && s?.ready ? <button className="sx-fac sm" onClick={() => setResult(null)}>Dismiss</button> : null}
                
              </div>
              {s && !s.ready && s.missing.length && !working ? <ul className="vox-missing">{s.missing.map((m) => <li key={m}>{m}</li>)}</ul> : null}
              {working ? (
                <div className="vox-prog">
                  <span className="vox-prog-l ellipsis">{prog?.stage === "helper" ? "Building the audio helper" : "Speech model" + (prog?.name ? " " + prog.name : "")}</span>
                  {prog?.stage === "helper" ? <span className="grow" /> : <div className="grow"><Gauge value={prog?.pct ?? 0} tone="you" /></div>}
                  <span className="num dim">{prog?.stage === "helper" ? "building" : Math.round(prog?.pct ?? 0) + "%"}</span>
                </div>
              ) : null}
              {result && !working ? (
                <div className="vox-steps">
                  {result.steps.map((x, i) => (
                    <div key={i} className="vox-step">
                      <Icon name={x.ok ? "check" : "close"} size={11} className={x.ok ? "pos" : "neg"} />
                      <span className="vox-step-n">{x.step}</span>
                      <span className={"sel ellipsis " + (x.ok ? "dim" : "neg")} title={x.detail}>{x.detail}</span>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
          {s?.lastError ? <div className="vox-note neg-a"><Icon name="warn" size={13} className="neg" /><span className="sel">{s.lastError}</span></div> : null}
          <div className="vox-meter">
            <div className="row" style={{ gap: 8, marginBottom: 4 }}>
              <span className="cap sm">Input level</span>
              <span className="grow" />
              <span className="num dim" style={{ fontSize: 11 }}>{on_ ? Math.round(vs.level * 100) + "%" : f.DASH}</span>
            </div>
            <Level active={on_} />
          </div>
          <div className="vox-talk">
            {mode === "push" ? (
              <>
                <button className={"vox-ptt" + (holding ? " held" : "")} disabled={!pushOn} onContextMenu={(e) => e.preventDefault()}
                  onPointerDown={(e) => { if (e.button !== 0) return; try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ } ptt(true); }}
                  onPointerUp={() => ptt(false)} onPointerCancel={() => ptt(false)} onPointerLeave={() => ptt(false)} onLostPointerCapture={() => ptt(false)}>
                  <Icon name="voice" size={13} />{holding ? "Listening, release to send" : "Hold to talk"}
                </button>
                <span className={"vox-talk-h ellipsis" + (pttNote ? " cau" : "")}>{pttNote ?? (pushOn ? <>or hold <kbd>Space</kbd></> : "Turn voice on, then hold to talk.")}</span>
              </>
            ) : (
              <span className={"vox-talk-h wrap" + (pttNote ? " cau" : "")}>{pttNote ?? <>Say <b>“{Wake}, how are we doing?”</b> The wake word has to open or close the sentence.</>}</span>
            )}
            <span className="grow" />
            <button className="sx-fac sm" disabled={!canInterrupt} onClick={interrupt} title="Stop the spoken reply now"><Icon name="stop" size={10} />Stop talking</button>
          </div>
          {s?.stats ? (
            <div className="tiles vox-stats">
              {STATS.map(([k, label, hint]) => <div key={k} className="tile" title={hint}><span className="cap sm">{label}</span><div className={"v" + (k === "accepted" && s.stats![k] ? " pos" : "")}>{f.int(s.stats![k])}</div></div>)}
              <div className="tile" title="How long the last transcription took"><span className="cap sm">Last STT</span><div className="v">{s.stats.lastSttMs ? <>{Math.round(s.stats.lastSttMs)}<small>ms</small></> : f.DASH}</div></div>
              <div className="tile" title="Measured room noise floor"><span className="cap sm">Floor</span><div className="v">{Math.round(s.stats.floorDb)}<small>dB</small></div></div>
            </div>
          ) : null}
          <div className="vox-th"><Way count={lines.filter((l) => l.final).length} hint={lines.length ? <button className="btn sm ghost" onClick={() => setLines([])}>Clear</button> : undefined}>Transcript</Way></div>
          <div className="scroll vox-log" ref={logRef}>
            {!lines.length ? <Empty title="Nothing heard yet">{on_ ? (mode === "push" ? "Hold the talk button or Space and speak." : `Say “${Wake}” and then what you need.`) : "Turn voice on to see what Aether hears."}</Empty> : lines.map((l, i) => (
              <div key={i} className={"vox-line" + (l.final ? "" : " partial")}>
                <span className="num mute">{f.clock(l.at)}</span>
                <span className="sel">{l.text}</span>
              </div>
            ))}
          </div>
        </div>
        <div className="pane vox-side">
          <div className="scroll">
            <Settings c={c} s={s} on_={on_} models={models.data} voices={voices.data} working={working} setCfg={setCfg} pickModel={pickModel} error={cfg.error} />
            <div className="vox-grp">
              <Way>Test speech</Way>
              <form className="vox-say" onSubmit={(e) => { e.preventDefault(); test(); }}>
                <input className="input grow" value={say} onChange={(e) => setSay(e.target.value)} disabled={!s} spellCheck={false} />
                <button className="sx-fac sm" disabled={!say.trim() || !s}>Say it</button>
              </form>
              {said ? <div className={"vox-hint ellipsis " + (said.bad ? "neg" : "")} title={said.t}>{said.t}</div> : null}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="vox-f">
      <div className="vox-fr"><span className="vox-label">{label}</span><div className="vox-fc">{children}</div></div>
      {hint ? <div className="vox-fh">{hint}</div> : null}
    </div>
  );
}

/** A slider that shows its value while dragged and writes once, on release. */
function Slide({ value, min, max, step, show, onCommit, disabled }: { value: number; min: number; max: number; step: number; show: (v: number) => string; onCommit: (v: number) => void; disabled?: boolean }) {
  const [v, setV] = useState(value);
  useEffect(() => { setV(value); }, [value]);
  const commit = () => { if (v !== value) onCommit(v); };
  return (
    <div className="row" style={{ gap: 8 }}>
      <input type="range" className="vox-range" min={min} max={max} step={step} value={v} disabled={disabled} onChange={(e) => setV(Number(e.target.value))} onPointerUp={commit} onKeyUp={commit} onBlur={commit} />
      <span className="num vox-val">{show(v)}</span>
    </div>
  );
}

function Settings({ c, s, on_, models, voices, working, setCfg, pickModel, error }: { c: Cfg; s?: VoiceStatus; on_: boolean; models?: Model[]; voices?: Voices; working: boolean; setCfg: (p: Partial<Cfg>) => void; pickModel: (name: string) => void; error: string | null }) {
  const wakeNow = c.wakeWord ?? s?.wakeWord ?? "aether";
  const [wake, setWake] = useState(wakeNow);
  useEffect(() => { setWake(wakeNow); }, [wakeNow]);
  const commitWake = () => { const w = wake.trim(); if (!w) setWake(wakeNow); else if (w !== wakeNow) setCfg({ wakeWord: w }); };
  const model = models?.find((m) => m.current)?.name ?? c.model ?? "";
  const lang = (c.language ?? "en").toLowerCase();
  // Voices for the configured language first, better quality first.
  const sorted = useMemo(() => {
    const rank = (q: string) => (q === "premium" ? 0 : q === "enhanced" ? 1 : 2);
    const mine = (l: string) => (l.toLowerCase().startsWith(lang) ? 0 : 1);
    return (voices?.voices ?? []).slice().sort((a, b) => mine(a.lang) - mine(b.lang) || rank(a.quality) - rank(b.quality) || a.name.localeCompare(b.name));
  }, [voices, lang]);
  const sayVoice = c.sayVoice ?? "";
  const echoPending = on_ && s && c.echoCancel !== undefined && c.echoCancel !== s.echoCancel;
  const ex = wakeNow.charAt(0).toUpperCase() + wakeNow.slice(1);

  return (
    <>
      <div className="vox-grp">
        <Way>Listening</Way>
        <Field label="Wake word" hint={wakeNow.toLowerCase() !== "aether"
          ? <>Now “{ex}”. <button className="vox-link" onClick={() => setCfg({ wakeWord: "aether" })}>Use “Aether”</button></>
          : <>Opens or closes the sentence: “{ex}, how are we doing?”</>}>
          <input className="input vox-wake" value={wake} spellCheck={false} maxLength={24} onChange={(e) => setWake(e.target.value)} onBlur={commitWake}
            onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); if (e.key === "Escape") setWake(wakeNow); }} />
        </Field>
        <Field label="Speech model" hint={working ? "Installing…" : "Picking one that is not here downloads it."}>
          <select className="input vox-sel" value={model} disabled={!models?.length || working} onChange={(e) => pickModel(e.target.value)}>
            {!models?.length ? <option value={model}>{model || f.DASH}</option> : null}
            {models?.map((m) => <option key={m.name} value={m.name}>{m.name} · {size(m.mb)}{m.installed ? "" : " · download"}</option>)}
          </select>
        </Field>
        <Field label="Echo cancel" hint={echoPending ? <span className="cau">Applies the next time voice starts.</span> : "Keeps Aether from hearing itself."}>
          <Switch on={c.echoCancel ?? s?.echoCancel ?? true} onChange={(v) => setCfg({ echoCancel: v })} />
        </Field>
        <Field label="Barge in" hint="Talking over Aether stops its reply.">
          <Switch on={c.bargeIn ?? true} onChange={(v) => setCfg({ bargeIn: v })} />
        </Field>
        <Field label="Smart end of turn" hint="Waits when a sentence sounds unfinished.">
          <Switch on={c.smartEndOfTurn ?? true} onChange={(v) => setCfg({ smartEndOfTurn: v })} />
        </Field>
      </div>
      <div className="vox-grp">
        <Way>Speaking</Way>
        <Field label="Voice">
          <select className="input vox-sel" value={sayVoice} disabled={!voices} onChange={(e) => setCfg({ sayVoice: e.target.value })}>
            <option value="">System default{voices?.default ? ` (${voices.default})` : ""}</option>
            {sayVoice && !sorted.some((v) => v.name === sayVoice) ? <option value={sayVoice}>{sayVoice}</option> : null}
            {sorted.map((v) => <option key={v.id} value={v.name}>{v.name} · {v.lang}{v.quality && v.quality !== "default" ? " · " + v.quality : ""}</option>)}
          </select>
        </Field>
        <Field label="Speed">
          <Slide value={c.rate ?? 190} min={120} max={320} step={5} show={(v) => v + " wpm"} onCommit={(v) => setCfg({ rate: v })} />
        </Field>
        <Field label="Volume">
          <Slide value={c.volume ?? 1} min={0} max={1} step={0.05} show={(v) => Math.round(v * 100) + "%"} onCommit={(v) => setCfg({ volume: Math.round(v * 100) / 100 })} />
        </Field>
      </div>
      <div className="vox-grp">
        <Way>Approvals</Way>
        <CautionSwitch on={!!c.canApprove} onChange={(v) => setCfg({ canApprove: v })} label="A spoken yes can approve risky actions"
          hint={c.canApprove ? "Anyone near this Mac can say yes." : "Off: approvals are answered on screen."} />
      </div>
      {error ? <div className="vox-hint neg" style={{ padding: "6px 10px" }}>{error}</div> : null}
    </>
  );
}
