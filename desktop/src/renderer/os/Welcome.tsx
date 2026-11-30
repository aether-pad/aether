/**
 * Welcome.tsx — first run. One sheet, one gilded action: "Enter Aether" opens the desk on
 * Elysium (the default chain: its coins come through the relay and trade on paper from the
 * Feed) and marks app.onboarded. The rule-based auto trader reads a chain directly, which
 * today means BNB Chain or Solana; the sheet offers to start it on paper (the same
 * trench.start the strip's Engine switch uses). A model key (Anthropic or OpenRouter, through
 * sys.keys.set like the Keys app) is optional.
 *
 * Shown when the agent answers and app.onboarded is false. Demo mode never shows it unless
 * the URL hash asks (#welcome=1, or `shot.mjs --welcome 1`), so demo screenshots stay clean.
 */
import { useEffect, useState } from "react";
import { useCell } from "../lib/store.ts";
import { link, keys, trench, has, applyChain } from "../lib/live.ts";
import { call, errMsg } from "../lib/bridge.ts";
import { useChain } from "../lib/chain.ts";
import type { ChainState } from "../../types/desktop.ts";
import { Gilt, Seg, Tag, StarRule } from "../ui/kit.tsx";
import { Glass } from "../ui/ChainTag.tsx";
import { markDay } from "./brand.ts";

const asked = new URLSearchParams(location.hash.slice(1)).get("welcome") === "1";

type Provider = "anthropic" | "openrouter";

export function Welcome() {
  const lk = useCell(link);
  const k = useCell(keys);
  const ch = useChain();
  const [need, setNeed] = useState<boolean | null>(asked ? true : null);
  const [busy, setBusy] = useState<"" | "go" | "skip">("");
  const [auto, setAuto] = useState<"off" | "bsc" | "sol">("bsc");
  const [err, setErr] = useState<string | null>(null);
  const [prov, setProv] = useState<Provider>("anthropic");
  const [key, setKey] = useState("");
  const [saved, setSaved] = useState<Provider | null>(null);

  // Ask the agent once it answers whether this Mac has been set up.
  useEffect(() => {
    if (asked || need !== null || !lk.connected) return;
    if (lk.demo) { setNeed(false); return; }
    call("sys.config.get", { ns: "app" })
      .then((v) => setNeed((v as { onboarded?: boolean } | null)?.onboarded === false))
      .catch(() => setNeed(false));
  }, [lk.connected, lk.demo, need]);

  if (!need) return null;

  const hasModel = !!(k.anthropic || k.openrouter || saved);
  const saveKey = async () => {
    const v = key.trim();
    if (!v) return true;
    try { await call("sys.keys.set", { name: prov, value: v }); setSaved(prov); setKey(""); return true; }
    catch (e) { setErr(errMsg(e)); return false; }
  };
  const done = async () => {
    try { await call("sys.config.set", { ns: "app", patch: { onboarded: true } }); } catch { /* the deck still opens; Welcome comes back next start */ }
    setNeed(false);
  };
  const start = async () => {
    setBusy("go"); setErr(null);
    try {
      if (!(await saveKey())) return;
      if (has("market.view.set")) await call("market.view.set", { chain: "elysium" }).catch(() => undefined);
      if (auto !== "off") {
        if (ch.trade !== auto && has("chain.set")) applyChain((await call("chain.set", { trade: auto })) as ChainState);
        if (has("trench.start") && !trench.get()?.running) trench.set((await call("trench.start", {})) as never);
      }
      await done();
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(""); }
  };
  const autoName = auto === "sol" ? "Solana" : "BNB Chain";

  return (
    <div className="welcome" role="dialog" aria-modal="true" aria-labelledby="welcome-h">
      <div className="welcome-card">
        <div className="lockup"><img src={markDay} alt="" draggable={false} /><span className="display lg" style={{ letterSpacing: "0.2em" }}>Aether</span></div>
        <h1 id="welcome-h">Trade above the clouds</h1>
        <p className="lead dropcap">Your agent watches new coins on Elysium and fourteen more chains, and trades them with paper money. Nothing real is spent until you arm live trading yourself, at this Mac, with a typed phrase.</p>
        <StarRule />

        <div className="ledger" aria-label="What happens when you enter">
          <Glass chain="elysium" /><span className="what">Watch Elysium: trending coins, launch lanes and coin pages</span><span className="when">Now</span>
          <Tag>Paper</Tag><span className="what">Trade any coin you see with paper dollars. No wallet needed.</span><span className="when">Now</span>
          <Tag>Auto</Tag><span className="what">Let the rule-based trader work new launches on paper<br /><span className="dim" style={{ fontSize: 12 }}>It reads a chain directly: BNB Chain or Solana today. Elysium is coming online.</span></span>
          <span className="when" style={{ color: "inherit" }}><Seg value={auto} options={[["off", "Not now"], ["bsc", "BNB Chain"], ["sol", "Solana"]]} onChange={setAuto} /></span>
          <Tag>AI</Tag><span className="what">Explain each pick in plain words</span><span className="when" style={hasModel ? undefined : { color: "var(--cau)" }}>{hasModel ? "Now" : "Needs a model key"}</span>
        </div>

        <Gilt size="lg" arrow className="go" onClick={() => void start()} disabled={!!busy || !lk.connected} autoFocus>
          <span className="grow" style={{ textAlign: "left" }}>{busy === "go" ? "Opening the sky…" : "Enter Aether"}</span>
          {auto !== "off" && busy !== "go" ? <span className="go-sub">paper trader on {autoName}</span> : null}
        </Gilt>

        {!hasModel ? (
          <div className="welcome-key">
            <div className="row">
              <span className="cap lg grow" style={{ color: "var(--text)" }}>Model key <span className="dim" style={{ fontWeight: 400 }}>· optional, you can add it later in Keys</span></span>
              <Seg value={prov} options={[["anthropic", "Anthropic"], ["openrouter", "OpenRouter"]]} onChange={setProv} />
            </div>
            <form className="row" onSubmit={(e) => { e.preventDefault(); setErr(null); void saveKey(); }}>
              <input className="input mono grow" type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder={prov === "anthropic" ? "sk-ant-…" : "sk-or-…"} spellCheck={false} autoComplete="off" aria-label={(prov === "anthropic" ? "Anthropic" : "OpenRouter") + " key"} />
              <button className="btn" disabled={!key.trim()}>Save key</button>
            </form>
            <span className="cap" style={{ fontWeight: 400 }}>Stored in the macOS Keychain on this Mac. The agent needs one to chat and explain its trades.</span>
          </div>
        ) : saved ? <div className="welcome-ok">{saved === "anthropic" ? "Anthropic" : "OpenRouter"} key saved.</div> : null}

        {err ? <div className="welcome-err">{err}</div> : null}

        <div className="alt">
          <span>Everything here can be changed later in Settings.</span>
          <span className="grow" />
          <button className="linkish" onClick={() => { setBusy("skip"); void done().finally(() => setBusy("")); }} disabled={!!busy}>Set up later</button>
        </div>
      </div>
    </div>
  );
}
