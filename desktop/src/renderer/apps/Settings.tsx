/**
 * Settings.tsx — the agent's config namespaces, laid out like a concourse directory:
 * yellow signs on the left say where you are, the settings sit on the right.
 *
 * The trench namespace gets real controls in two layers, the way the engine
 * reads them: engine settings (keys of the `trench` namespace) and the
 * parameters of a strategy (from trench.strategies, saved as overrides under
 * `trench.strategies[id].params`). Both are grouped the way the owner's rules
 * read: sizing, entry, fees, guards, risk, exits, copy, fill model. Keys this
 * panel has no label for still show, as typed fields. Every other namespace is
 * a typed key/value editor. Only changed keys are sent. Mode is never set
 * here: the strip's guarded switch arms live through trade.arm.
 */
import { useEffect, useMemo, useState } from "react";
import { call, on, errMsg } from "../lib/bridge.ts";
import { useRpc, useHas } from "../lib/query.ts";
import { Gate, Empty, Switch, Seg } from "../ui/kit.tsx";
import { TitleSlot, useWin } from "../os/Window.tsx";
import { SPECIAL, HIDDEN_NS, SpecialPane } from "./SettingsMore.tsx";
import { useSettingsSchema, SchemaGroup, GROUP_PREFIX } from "./SettingsSchema.tsx";
import { useChain } from "../lib/chain.ts";
import "./settings.css";

type Cfg = Record<string, Record<string, unknown>>;
type Strat = { id: string; name: string; description: string; params: Record<string, number | string | boolean> };
interface Spec { g: string; label: string; hint?: string; unit?: string; min?: number; max?: number; step?: number; options?: string[]; ro?: string }

const GROUPS: [string, string][] = [
  ["engine", "Engine"], ["intel", "Intel budget"], ["live", "Live trading"],
  ["sizing", "Sizing"], ["entry", "Entry thresholds"], ["fees", "Fees"], ["market", "Market guards"], ["risk", "Risk inputs"],
  ["exits", "Exits"], ["copy", "Copy, dips and recall"], ["fill", "Fill model (paper)"], ["other", "Other"],
];

const S: Record<string, Spec> = {
  // engine (trench namespace)
  strategy: { g: "engine", label: "Strategy", hint: "Parameter set the live engine runs" },
  running: { g: "engine", label: "Engine running", hint: "Saved engine state", ro: "Use the strip's engine switch" },
  autoStart: { g: "engine", label: "Start at boot", hint: "Resume the engine when the daemon starts" },
  tapeSource: { g: "engine", label: "Tape source", hint: "Where trade events come from", options: ["live", "none"] },
  rpcCommitment: { g: "engine", label: "RPC commitment", options: ["processed", "confirmed", "finalized"] },
  pumpportal: { g: "engine", label: "PumpPortal creates", hint: "New-token stream beside the RPC tape" },
  seed: { g: "engine", label: "Fill seed", hint: "Seeds paper-fill randomness so replays repeat", min: 0, max: 1000, step: 1 },
  feedMinScore: { g: "engine", label: "Feed floor", hint: "Score a token needs to be shown", unit: "/100", min: 0, max: 100, step: 1 },
  narrateEyeScore: { g: "engine", label: "Narrate above", hint: "Score that makes the agent think out loud", unit: "/100", min: 0, max: 100, step: 1 },
  tokenEventMs: { g: "engine", label: "Token events", hint: "Throttle per mint", unit: "ms", min: 100, max: 10000, step: 100 },
  tradeEventMs: { g: "engine", label: "Position events", hint: "Mark updates throttle", unit: "ms", min: 100, max: 10000, step: 100 },
  solUsdDefault: { g: "engine", label: "SOL/USD fallback", hint: "Used until a live price arrives", unit: "USD", min: 10, max: 1000, step: 1 },
  llmNarrative: { g: "intel", label: "Narrative read", hint: "Segments and hype through the fast model" },
  llmPerMin: { g: "intel", label: "LLM calls", unit: "/min", min: 0, max: 60, step: 1 },
  xPerMin: { g: "intel", label: "X lookups", unit: "/min", min: 0, max: 60, step: 1 },
  gmgnEnrich: { g: "intel", label: "Solana market data", hint: "Holders, bundles and dev history when the Solana data key is set" },
  autoTrackKol: { g: "intel", label: "Auto-track KOLs", hint: "Top KOLscan wallets to track", unit: "wallets", min: 0, max: 100, step: 1 },
  liveWallet: { g: "live", label: "Live wallet", hint: "Public address used for live orders" },
  liveMaxSol: { g: "live", label: "Live max order", hint: "Cap per live order", unit: "SOL", min: 0, max: 10, step: 0.05 },
  // strategy params — sizing
  lanes: { g: "sizing", label: "Lanes", hint: "Comma list: fresh, momentum, bonding, copy" },
  startSol: { g: "sizing", label: "Start equity", unit: "SOL", min: 0.1, max: 100, step: 0.1, hint: "Used when the paper account is new or reset. To add money now: Positions, Paper money" },
  sizePct: { g: "sizing", label: "Size per entry", hint: "Share of current equity per buy", unit: "% eq", min: 1, max: 50, step: 1 },
  minOrderSol: { g: "sizing", label: "Min order", unit: "SOL", min: 0, max: 1, step: 0.005 },
  maxOpen: { g: "sizing", label: "Max open", hint: "Positions held at once", unit: "pos", min: 1, max: 12, step: 1 },
  goalUsd: { g: "sizing", label: "Goal", hint: "Bank the cycle here", unit: "USD", min: 1000, max: 1_000_000, step: 1000 },
  // entry
  minScore: { g: "entry", label: "Min score", unit: "/100", min: 0, max: 100, step: 1 },
  entryFresh: { g: "entry", label: "Fresh lane", unit: "/100", min: 0, max: 100, step: 1 },
  entryMomentum: { g: "entry", label: "Momentum lane", unit: "/100", min: 0, max: 100, step: 1 },
  entryBonding: { g: "entry", label: "Bonding lane", unit: "/100", min: 0, max: 100, step: 1 },
  entryCopy: { g: "entry", label: "Copy lane", unit: "/100", min: 0, max: 100, step: 1 },
  watchScore: { g: "entry", label: "Watch lane", hint: "Interesting, not yet tradable", unit: "/100", min: 0, max: 100, step: 1 },
  entryWindowSec: { g: "entry", label: "Entry window", unit: "s", min: 30, max: 1800, step: 30 },
  // fees
  feeTier1Sol: { g: "fees", label: "Fee tier 1", hint: "Total fees that prove real activity", unit: "SOL", min: 0, max: 10, step: 0.1 },
  feeTier2Sol: { g: "fees", label: "Fee tier 2", hint: "Worth a higher entry", unit: "SOL", min: 0, max: 40, step: 0.5 },
  freshMinFeesSol: { g: "fees", label: "Fresh min fees", unit: "SOL", min: 0, max: 2, step: 0.05 },
  copyMinFeesSol: { g: "fees", label: "Copy min fees", unit: "SOL", min: 0, max: 2, step: 0.05 },
  minFeeGrowth: { g: "fees", label: "Min fee growth", hint: "Fees must be growing to enter", unit: "×", min: 0, max: 3, step: 0.05 },
  feeStallX: { g: "fees", label: "Fee stall", hint: "Fee velocity below this is stalling", unit: "×", min: 0.1, max: 1.5, step: 0.05 },
  stallPricePct: { g: "fees", label: "Walk-up price run", hint: "Price run that, on stalled fees, means walked up", unit: "%", min: 0, max: 200, step: 1 },
  stallMaxGrowth: { g: "fees", label: "Walk-up fee growth", unit: "×", min: 0, max: 2, step: 0.05 },
  stallMaxBuyersM1: { g: "fees", label: "Walk-up buyers", unit: "/min", min: 0, max: 30, step: 1 },
  // market guards
  freshMaxAgeSec: { g: "market", label: "Fresh max age", unit: "s", min: 30, max: 1800, step: 10 },
  bondingMinPct: { g: "market", label: "Bonding from", unit: "%", min: 0, max: 100, step: 1 },
  maxBondingPct: { g: "market", label: "Bonding until", unit: "%", min: 0, max: 100, step: 1 },
  minMcapSol: { g: "market", label: "Min mcap", unit: "SOL", min: 0, max: 500, step: 1 },
  maxMcapSol: { g: "market", label: "Max mcap", unit: "SOL", min: 0, max: 2000, step: 5 },
  maxImpactPct: { g: "market", label: "Max own impact", unit: "%", min: 0, max: 30, step: 0.5 },
  maxIdleSec: { g: "market", label: "Max idle", hint: "No trades for this long = dead", unit: "s", min: 0, max: 300, step: 5 },
  minBuyersM5: { g: "market", label: "Min buyers 5m", unit: "wallets", min: 0, max: 100, step: 1 },
  maxParabolicPct: { g: "market", label: "Max parabolic run", unit: "%", min: 0, max: 1000, step: 10 },
  reentryCooldownSec: { g: "market", label: "Re-entry cooldown", unit: "s", min: 0, max: 3600, step: 30 },
  // risk
  riskWeight: { g: "risk", label: "Risk weight", hint: "Bundles, snipers, dev: penalties", unit: "×", min: 0, max: 3, step: 0.1 },
  riskVeto: { g: "risk", label: "Risk vetoes", hint: "Turn the limits below into hard vetoes" },
  vetoBundlePct: { g: "risk", label: "Bundle limit", unit: "%", min: 0, max: 100, step: 1 },
  maxBundlePct: { g: "risk", label: "Max bundle", unit: "%", min: 0, max: 100, step: 1 },
  vetoDevPct: { g: "risk", label: "Dev holding limit", unit: "%", min: 0, max: 100, step: 1 },
  vetoTop10Pct: { g: "risk", label: "Top 10 limit", unit: "%", min: 0, max: 100, step: 1 },
  vetoDevSold: { g: "risk", label: "Veto dev sold", hint: "Skip coins whose dev sold" },
  requireSocials: { g: "risk", label: "Require socials" },
  hypeWeight: { g: "risk", label: "Hype weight", unit: "×", min: 0, max: 3, step: 0.1 },
  // exits
  stopPct: { g: "exits", label: "Hard stop", hint: "Always out at this loss", unit: "%", min: 1, max: 50, step: 0.5 },
  clipPct: { g: "exits", label: "Clip size", hint: "Sold into a volume spike on the up side", unit: "%", min: 5, max: 75, step: 5 },
  clipMinPnlPct: { g: "exits", label: "Clip only above", unit: "% pnl", min: 0, max: 100, step: 1 },
  clipSpikeX: { g: "exits", label: "Clip spike", hint: "Volume vs its 5-minute pace", unit: "×", min: 1, max: 6, step: 0.1 },
  spikeMult: { g: "exits", label: "Spike multiple", hint: "Volume vs its recent pace", unit: "×", min: 1, max: 6, step: 0.1 },
  spikeMinSolPerMin: { g: "exits", label: "Spike min volume", unit: "SOL/min", min: 0, max: 20, step: 0.5 },
  runnerMin: { g: "exits", label: "Runner time", hint: "Hold the rest after a clip", unit: "min", min: 1, max: 120, step: 1 },
  floorPct: { g: "exits", label: "Runner floor", hint: "Runner exits if PnL falls back to", unit: "%", min: 0, max: 50, step: 1 },
  probeSec: { g: "exits", label: "Probe time", unit: "s", min: 0, max: 300, step: 5 },
  takeProfitPct: { g: "exits", label: "Take profit", hint: "0 = none (owner rules have none)", unit: "%", min: 0, max: 500, step: 5 },
  feeStallSec: { g: "exits", label: "Fee stall exit", hint: "Fees stalled this long while held", unit: "s", min: 0, max: 600, step: 5 },
  feeStallMinHoldSec: { g: "exits", label: "Stall min hold", unit: "s", min: 0, max: 600, step: 5 },
  holdMinFeeGrowth: { g: "exits", label: "Hold fee growth", unit: "×", min: 0, max: 2, step: 0.05 },
  devDumpPct: { g: "exits", label: "Dev dump", hint: "Exit if the dev sells this share", unit: "%", min: 0, max: 100, step: 1 },
  deadSec: { g: "exits", label: "Dead coin", unit: "s", min: 0, max: 600, step: 5 },
  maxHoldMin: { g: "exits", label: "Max hold", unit: "min", min: 1, max: 240, step: 1 },
  rotate: { g: "exits", label: "Rotate", hint: "Leave flat holds for better launches" },
  rotateFlatPct: { g: "exits", label: "Rotate if within", unit: "%", min: 0, max: 50, step: 1 },
  rotateMinHoldSec: { g: "exits", label: "Rotate after", unit: "s", min: 0, max: 900, step: 10 },
  rotateEdge: { g: "exits", label: "Rotate edge", hint: "Score the new coin must beat by", unit: "pts", min: 0, max: 50, step: 1 },
  // copy, dips, recall
  copyMinConfidence: { g: "copy", label: "Copy threshold", hint: "Wallet confidence to copy-buy", unit: "/100", min: 0, max: 100, step: 1 },
  copyConfidence: { g: "copy", label: "Copy threshold", hint: "Wallet confidence to copy-buy", unit: "/100", min: 0, max: 100, step: 1 },
  dipMinPct: { g: "copy", label: "Dip from", hint: "0 = off", unit: "%", min: 0, max: 90, step: 1 },
  dipMaxPct: { g: "copy", label: "Dip to", unit: "%", min: 0, max: 95, step: 1 },
  recallMaxAdj: { g: "copy", label: "Memory adjust", hint: "Max score points a recall may add or take", unit: "pts", min: 0, max: 30, step: 1 },
  // fill model
  latencyMs: { g: "fill", label: "Latency", hint: "Order fills at t + latency on the tape", unit: "ms", min: 0, max: 5000, step: 50 },
  addFeedLag: { g: "fill", label: "Add feed lag", hint: "Count the tape's own lag" },
  maxFeedLagMs: { g: "fill", label: "Max feed lag", unit: "ms", min: 0, max: 30000, step: 500 },
  buySlippagePct: { g: "fill", label: "Buy slippage", hint: "Rejects beyond this", unit: "%", min: 0.5, max: 50, step: 0.5 },
  sellSlippagePct: { g: "fill", label: "Sell slippage", unit: "%", min: 0.5, max: 80, step: 0.5 },
  slippagePct: { g: "fill", label: "Slippage limit", unit: "%", min: 0.5, max: 50, step: 0.5 },
  priorityFeeSol: { g: "fill", label: "Priority fee", unit: "SOL", min: 0, max: 0.01, step: 0.0001 },
  tipSol: { g: "fill", label: "Tip", unit: "SOL", min: 0, max: 0.01, step: 0.0001 },
  baseFeeSol: { g: "fill", label: "Base fee", unit: "SOL", min: 0, max: 0.001, step: 0.000005 },
  failRate: { g: "fill", label: "Fail rate", hint: "Share of orders that fail", unit: "0–1", min: 0, max: 0.5, step: 0.01 },
};

/** Labels for keys outside the trench namespace, by namespace. */
const NS_SPEC: Record<string, Record<string, Spec>> = {
  telegram: {
    owner: { g: "other", label: "Owner username", hint: "The one Telegram account the bot answers. Empty locks the bot." },
    enabled: { g: "other", label: "Run the bot", hint: "Whenever a bot token is set" },
    notifyTrades: { g: "other", label: "Trade messages", hint: "Every open and close" },
    notifyApprovals: { g: "other", label: "Approval messages", hint: "When the agent waits for a yes" },
  },
};

/** Display names for config namespaces (the ids stay as the agent knows them). */
const NS_LABEL: Record<string, string> = { trench: "Engine", app: "App", chain: "Chains", models: "Models", telegram: "Telegram", voice: "Voice", x: "X tracker", relay: "Relay" };

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export default function Settings() {
  const ok = useHas("sys.config.get", "sys.config.set");
  return (
    <Gate ok={ok} module="Config" methods={["sys.config.get", "sys.config.set"]}>
      <Body />
    </Gate>
  );
}

function Body() {
  const win = useWin();
  const ch = useChain();
  const q = useRpc<Cfg>("sys.config.get", {});
  const hasStrats = useHas("trench.strategies") === true;
  const strats = useRpc<Strat[]>("trench.strategies", {}, { enabled: hasStrats });
  const [base, setBase] = useState<Cfg>({});
  const [draft, setDraft] = useState<Cfg>({});
  const [ns, setNs] = useState<string>((win.params.ns as string) || "trench");
  const [view, setView] = useState<"engine" | "strategy">("strategy");
  const [stratId, setStratId] = useState<string | null>(null);
  const [pdraft, setPdraft] = useState<Record<string, unknown>>({});
  const [msg, setMsg] = useState<{ t: string; bad?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const schema = useSettingsSchema();

  useEffect(() => { if (q.data) setBase(q.data); }, [q.data]);
  useEffect(() => on("config.changed", (c: { ns: string; value: Record<string, unknown> }) => { setBase((b) => ({ ...b, [c.ns]: c.value })); if (c.ns === "trench") strats.reload(); }), [strats.reload]); // eslint-disable-line
  useEffect(() => { if (win.params.ns) setNs(win.params.ns as string); }, [win.params.ns]);
  useEffect(() => { setConfirmReset(false); setMsg(null); }, [ns, view]);

  const names = useMemo(() => Object.keys(base).filter((n) => !HIDDEN_NS.has(n)).sort((a, b) => (a === "trench" ? -1 : b === "trench" ? 1 : a.localeCompare(b))), [base]);
  const special = ns.startsWith("@");
  useEffect(() => { if (names.length && !special && !names.includes(ns)) setNs(names[0]); }, [names, ns, special]);
  const cur = base[ns] ?? {};
  const d = draft[ns] ?? {};
  const changed = Object.keys(d).filter((k) => !same(d[k], cur[k]));
  const dirtyNs = (n: string) => Object.keys(draft[n] ?? {}).some((k) => !same(draft[n][k], base[n]?.[k])) || (n === "trench" && Object.keys(pdraft).length > 0);

  // strategy layer
  const trench = base.trench ?? {};
  const stratList = strats.data ?? [];
  const activeId = String(trench.strategy ?? stratList[0]?.id ?? "");
  const sid = stratId ?? activeId;
  const strat = stratList.find((s) => s.id === sid);
  const overrides = ((trench.strategies as Record<string, { params?: Record<string, unknown> }> | undefined)?.[sid]?.params) ?? {};
  const pchanged = strat ? Object.keys(pdraft).filter((k) => !same(pdraft[k], strat.params[k])) : [];
  const showStrategy = ns === "trench" && hasStrats && stratList.length > 0 && view === "strategy";

  const edit = (k: string, v: unknown) => setDraft((x) => ({ ...x, [ns]: { ...(x[ns] ?? {}), [k]: v } }));
  const save = async () => {
    setBusy(true); setMsg(null);
    try {
      if (showStrategy) {
        const all = { ...((trench.strategies as Record<string, { params?: Record<string, unknown> }>) ?? {}) };
        const prev = all[sid] ?? {};
        all[sid] = { ...prev, params: { ...(prev.params ?? {}), ...Object.fromEntries(pchanged.map((k) => [k, pdraft[k]])) } };
        const v = (await call("sys.config.set", { ns: "trench", patch: { strategies: all } })) as Record<string, unknown>;
        setBase((b) => ({ ...b, trench: v }));
        setPdraft({});
        strats.reload();
        setMsg({ t: `saved ${pchanged.length} parameter${pchanged.length === 1 ? "" : "s"} for ${strat?.name ?? sid}` });
      } else {
        const patch = Object.fromEntries(changed.map((k) => [k, d[k]]));
        // who the bot answers has its own guarded call: it checks the name and unpairs the old owner's chats
        if (ns === "telegram" && "owner" in patch) { await call("telegram.owner", { username: String(patch.owner ?? "") }); delete patch.owner; }
        const v = (Object.keys(patch).length ? await call("sys.config.set", { ns, patch }) : await call("sys.config.get", { ns })) as Record<string, unknown>;
        setBase((b) => ({ ...b, [ns]: v }));
        setDraft((x) => ({ ...x, [ns]: {} }));
        setMsg({ t: `saved ${changed.length} change${changed.length === 1 ? "" : "s"}` });
      }
    } catch (e) { setMsg({ t: errMsg(e), bad: true }); } finally { setBusy(false); }
  };
  const reset = async () => {
    setBusy(true); setMsg(null); setConfirmReset(false);
    try {
      if (showStrategy) {
        const all = { ...((trench.strategies as Record<string, unknown>) ?? {}) };
        delete all[sid];
        const v = (await call("sys.config.set", { ns: "trench", patch: { strategies: all } })) as Record<string, unknown>;
        setBase((b) => ({ ...b, trench: v }));
        setPdraft({});
        strats.reload();
        setMsg({ t: `cleared your overrides for ${strat?.name ?? sid}` });
      } else {
        const v = (await call("sys.config.reset", { ns })) as Record<string, unknown>;
        setBase((b) => ({ ...b, [ns]: v }));
        setDraft((x) => ({ ...x, [ns]: {} }));
        setMsg({ t: "reset to defaults" });
      }
    } catch (e) { setMsg({ t: errMsg(e), bad: true }); } finally { setBusy(false); }
  };

  const nChanged = showStrategy ? pchanged.length : changed.length;
  const specOf = (k: string): Spec | undefined => NS_SPEC[ns]?.[k] ?? S[k];
  const fieldsFor = (obj: Record<string, unknown>, get: (k: string) => unknown, isDirty: (k: string) => boolean, set: (k: string, v: unknown) => void, extra: (k: string) => { tag?: string; ro?: string }) => {
    const keys = Object.keys(obj).filter((k) => k !== "strategies");
    const order = Object.keys(NS_SPEC[ns] ?? {}); // labelled keys first, in the order they are listed
    if (order.length) { const at = (k: string) => { const i = order.indexOf(k); return i < 0 ? order.length : i; }; keys.sort((x, y) => at(x) - at(y)); }
    const groups = new Map<string, string[]>();
    for (const k of keys) { const g = specOf(k)?.g ?? "other"; if (!groups.has(g)) groups.set(g, []); groups.get(g)!.push(k); }
    return GROUPS.filter(([g]) => groups.has(g)).map(([g, title]) => (
      <div key={g} className="st-grp">
        <div className="st-gt cap">{title}</div>
        {groups.get(g)!.map((k) => {
          const x = extra(k);
          return <Field key={k} k={k} spec={specOf(k)} value={get(k)} original={obj[k]} dirty={isDirty(k)} onChange={(v) => set(k, v)} tag={x.tag} ro={x.ro}
            options={k === "strategy" && stratList.length ? stratList.map((s) => s.id) : specOf(k)?.options} />;
        })}
      </div>
    ));
  };

  // Strategy amounts are kept in SOL (tuned on pump.fun); on BNB Chain the engine multiplies each by bnbPerSol.
  const ratio = ch.state?.bnbPerSol ?? 0.2;
  const solNote = ch.trade === "bsc" && (ns === "trench" || showStrategy)
    ? <div className="st-note">Amounts marked SOL are tuned on pump.fun. While the agent trades on <b>BNB Chain</b> each one is multiplied by <span className="mono">{ratio}</span> BNB per SOL, so 1 SOL here means {+ratio.toFixed(4)} BNB on Four.meme and Flap. The ratio is under Trading, Chain. Live settings apply on Solana only: BNB Chain is paper only for now.</div>
    : null;
  let body;
  if (!names.length) body = <Empty title={q.loading ? "Loading" : "No config"} />;
  else if (showStrategy && strat) {
    body = (
      <>
        {solNote}
        <div className="st-strat">
          <select className="input" value={sid} onChange={(e) => { setStratId(e.target.value); setPdraft({}); }}>
            {stratList.map((s) => <option key={s.id} value={s.id}>{s.name}{s.id === activeId ? "  (engine)" : ""}</option>)}
          </select>
          <div className="grow st-sd">{strat.description}</div>
          {Object.keys(overrides).length ? <span className="chip you">{Object.keys(overrides).length} yours</span> : null}
        </div>
        {fieldsFor(strat.params, (k) => (k in pdraft ? pdraft[k] : strat.params[k]), (k) => k in pdraft && !same(pdraft[k], strat.params[k]), (k, v) => setPdraft((p) => ({ ...p, [k]: v })), (k) => ({ tag: k in overrides ? "yours" : undefined }))}
      </>
    );
  } else {
    body = (
      <>
        {ns === "app" ? <div className="st-note">Mode is read-only here. Arm live with the guarded switch on the strip, which calls <span className="mono">trade.arm</span> with the typed phrase.</div> : null}
        {ns === "telegram" && "owner" in cur ? <div className="st-note">The bot answers only the <b>owner username</b>, and only after that account pairs with the code in the Telegram app. Saving another name unpairs the chats of the old one.</div> : null}
        {solNote}
        {ns === "trench" && "strategies" in cur ? <div className="st-note">Strategy parameters live on the <b>Strategy</b> tab and are saved as your overrides of each named strategy.</div> : null}
        {Object.keys(cur).length ? fieldsFor(cur, (k) => (k in d ? d[k] : cur[k]), (k) => k in d && !same(d[k], cur[k]), edit, (k) => ({ ro: ns === "app" && k === "mode" ? "Arm live from the strip" : specOf(k)?.ro })) : <div className="dim" style={{ padding: 12, fontSize: 12 }}>Empty namespace.</div>}
      </>
    );
  }

  return (
    <div className="st col" style={{ flex: 1 }}>
      <TitleSlot>
        {names.some(dirtyNs) ? <span className="chip you">unsaved</span> : null}
      </TitleSlot>
      <div className="split">
        <div className="pane st-nav" style={{ flex: "0 0 150px" }}>
          <div className="scroll">
            {SPECIAL.map(([id, label]) => (
              <button key={id} className={"st-ns st-sp" + (id === ns ? " on" : "")} onClick={() => setNs(id)}><span className="grow ellipsis">{label}</span></button>
            ))}
            {schema.groups.map((g) => (
              <button key={g} className={"st-ns st-sp" + (GROUP_PREFIX + g === ns ? " on" : "")} onClick={() => setNs(GROUP_PREFIX + g)} title={g}><span className="grow ellipsis">{g}</span></button>
            ))}
            <div className="st-sep" />
            {names.map((n) => (
              <button key={n} className={"st-ns" + (n === ns ? " on" : "")} onClick={() => setNs(n)}>
                <span className="grow ellipsis">{NS_LABEL[n] ?? n.charAt(0).toUpperCase() + n.slice(1)}</span>
                {dirtyNs(n) ? <span className="st-dot" /> : <span className="num mute" style={{ fontSize: 10 }}>{Object.keys(base[n] ?? {}).length}</span>}
              </button>
            ))}
          </div>
        </div>
        {special ? <div className="pane grow">{ns.startsWith(GROUP_PREFIX) ? <SchemaGroup group={ns.slice(GROUP_PREFIX.length)} schema={schema} /> : <SpecialPane id={ns} />}</div> : <div className="pane grow">
          <div className="bar sub">
            {ns === "trench" && hasStrats && stratList.length ? <Seg value={view} options={[["strategy", "Strategy"], ["engine", "Engine"]]} onChange={setView} /> : <span className="cap lg" style={{ color: "var(--text2)" }}>{ns}</span>}
            {nChanged ? <span className="chip you">{nChanged} changed</span> : null}
            {msg ? <span className={"ellipsis " + (msg.bad ? "neg" : "pos")} style={{ fontSize: 11.5 }}>{msg.t}</span> : null}
            <span className="grow" />
            {confirmReset ? (
              <>
                <span className="cap sm neg">{showStrategy ? "Clear your overrides?" : `Reset ${NS_LABEL[ns] ?? ns}?`}</span>
                <button className="btn sm danger" onClick={reset} disabled={busy}>{showStrategy ? "Clear" : "Reset"}</button>
                <button className="btn sm ghost" onClick={() => setConfirmReset(false)}>Cancel</button>
              </>
            ) : (
              <>
                <button className="btn sm ghost" onClick={() => (showStrategy ? setPdraft({}) : setDraft((x) => ({ ...x, [ns]: {} })))} disabled={!nChanged}>Discard</button>
                <button className="btn sm ghost" onClick={() => setConfirmReset(true)} disabled={busy || ns === "app" || (showStrategy && !Object.keys(overrides).length)}>{showStrategy ? "Clear mine…" : "Reset…"}</button>
                <button className="btn sm primary" onClick={save} disabled={!nChanged || busy}>Save</button>
              </>
            )}
          </div>
          <div className="scroll">{body}</div>
        </div>}
      </div>
    </div>
  );
}

function Field({ k, spec, value, original, dirty, onChange, ro, options, tag }: { k: string; spec?: Spec; value: unknown; original: unknown; dirty: boolean; onChange: (v: unknown) => void; ro?: string; options?: string[]; tag?: string }) {
  const label = spec?.label ?? k;
  let ctl;
  if (typeof original === "boolean" || typeof value === "boolean") {
    ctl = <Switch on={!!value} onChange={onChange} disabled={!!ro} />;
  } else if (typeof original === "number" || typeof value === "number") {
    ctl = <NumCtl value={value as number} spec={spec} onChange={onChange} readOnly={!!ro} />;
  } else if (typeof original === "string" || typeof value === "string") {
    ctl = options && options.length ? (
      <select className="input" value={String(value)} onChange={(e) => onChange(e.target.value)} disabled={!!ro} style={{ minWidth: 160 }}>
        {[...new Set([String(value), ...options])].map((o) => <option key={o} value={o}>{o}</option>)}
      </select>
    ) : <input className="input" style={{ width: 220 }} value={String(value ?? "")} readOnly={!!ro} onChange={(e) => onChange(e.target.value)} spellCheck={false} placeholder={value === "" ? "not set" : undefined} />;
  } else {
    ctl = <JsonCtl value={value} onChange={onChange} />;
  }
  return (
    <div className={"st-f" + (dirty ? " dirty" : "")}>
      <div className="st-l">
        <div className="row" style={{ gap: 6 }}>
          {dirty ? <span className="st-dot" title="changed" /> : null}
          <span className="st-label">{label}</span>
          {spec ? <span className="mono mute" style={{ fontSize: 10 }}>{k}</span> : null}
          {tag ? <span className="chip you">{tag}</span> : null}
          {ro ? <span className="chip">read-only</span> : null}
        </div>
        {dirty ? <div className="st-hint">was <span className="mono">{JSON.stringify(original)}</span></div> : ro ? <div className="st-hint">{ro}</div> : spec?.hint ? <div className="st-hint">{spec.hint}</div> : null}
      </div>
      <div className="st-c">{ctl}</div>
    </div>
  );
}

function NumCtl({ value, spec, onChange, readOnly }: { value: number; spec?: Spec; onChange: (v: number) => void; readOnly?: boolean }) {
  const [text, setText] = useState(String(value));
  useEffect(() => { setText(String(value)); }, [value]);
  const commit = (s: string) => { const n = Number(s); if (s.trim() !== "" && Number.isFinite(n)) onChange(n); else setText(String(value)); };
  const hasRange = spec?.min !== undefined && spec?.max !== undefined;
  const lo = hasRange ? Math.min(spec!.min!, value) : 0, hi = hasRange ? Math.max(spec!.max!, value) : 0;
  return (
    <div className="row" style={{ gap: 8, justifyContent: "flex-end" }}>
      {hasRange ? <input type="range" className="st-range" min={lo} max={hi} step={spec!.step ?? 1} value={value} disabled={readOnly} onChange={(e) => onChange(Number(e.target.value))} /> : null}
      <input className="input mono st-num" value={text} readOnly={readOnly} onChange={(e) => setText(e.target.value)} onBlur={(e) => commit(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter") commit((e.target as HTMLInputElement).value); }} />
      <span className="st-unit">{spec?.unit ?? ""}</span>
    </div>
  );
}

function JsonCtl({ value, onChange }: { value: unknown; onChange: (v: unknown) => void }) {
  const [text, setText] = useState(JSON.stringify(value, null, 1));
  const [bad, setBad] = useState(false);
  useEffect(() => { setText(JSON.stringify(value, null, 1)); }, [value]);
  return (
    <textarea className="input mono" rows={Math.min(6, text.split("\n").length)} style={{ width: 260, borderColor: bad ? "var(--neg)" : undefined }} value={text} spellCheck={false}
      onChange={(e) => setText(e.target.value)} onBlur={() => { try { onChange(JSON.parse(text)); setBad(false); } catch { setBad(true); } }} />
  );
}
