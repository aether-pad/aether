/**
 * demo/index.ts — the demo transport (AETHER_DEMO=1 only). Same call/on surface
 * as the real daemon link, answering every contract method from the scripted
 * World. The desktop shows a permanent DEMO annunciator whenever this is on.
 */
import { World, R, uid, addr, evmAddr, SEGMENTS, SOL_USD, CHAIN } from "./world.ts";
import { createExtra, storyPosts, ART } from "./extra.ts";
import { createMarketDemo } from "./market.ts";
import type {
  SimRun, SimResult, EquityPoint, KolRow, XPost, ChatMessage, ChatSession, ToolCall, Skill, Approval, VoiceStatus, AppId,
} from "../../../../shared/contract.ts";
import type { BridgeEvent, DesktopStatus, ChainId, ChainState, ChainInfo } from "../../types/desktop.ts";
import type { Transport } from "../link.ts";

const err = (code: string, message: string) => Object.assign(new Error(message), { code });

export function createDemo({ onEvent }: { onEvent: (e: BridgeEvent) => void }): Transport & { scene(name: string): void } {
  let seq = 0;
  const emit = (event: string, data: unknown) => onEvent({ event, data, ts: Date.now(), seq: ++seq });
  const w = new World();

  /* ── history: memories from earlier days, then a warm-up of the market ── */
  const WARM = 25 * 60;
  w.now = Date.now() - WARM * 1000 - 6 * 86_400_000;
  w.seedWallets();
  const histDays = 6;
  for (let i = 0; i < 150; i++) {
    const at = w.now + (i / 150) * histDays * 86_400_000;
    const seg = R.pick(SEGMENTS);
    const segs = R.chance(0.3) ? [seg, R.pick(SEGMENTS)] : [seg];
    const kindRoll = R.r();
    const sym = R.pick(["TOAD", "OTTER", "GIGA", "MONK", "NOODLE", "BRICK", "ROVER", "WIZARD", "SPOON", "PRMPT", "GOOSE", "TACO", "RESPAWN", "CHIP", "PICKLE"]);
    const pct = R.chance(0.56) ? R.range(4, 140) : -R.range(3, 11);
    const bscEra = i >= 96; // the last two days traded on BNB Chain
    const hu = bscEra ? "BNB" : "SOL", hk = bscEra ? CHAIN.bsc.k : 1;
    if (kindRoll < 0.68) {
      const lane = R.pick(["fresh", "momentum", "bonding", "copy"] as const);
      const exit = pct > 0 ? R.pick(["floor", "clip25", "timeout", "fee_stall"]) : R.pick(["stop", "fee_stall", "dev_sold"]);
      w.addMemory({
        kind: "trade", title: `${pct > 0 ? "Win" : "Loss"} $${sym} ${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`,
        summary: `${lane} entry; out on ${exit} at ${pct > 0 ? "+" : ""}${pct.toFixed(1)}%. ${pct > 0 ? "Fees kept growing past tier 1." : "Fee growth was thin at entry."}`,
        body: `# ${pct > 0 ? "Win" : "Loss"} on $${sym}\n\n**Result:** ${pct.toFixed(1)}% · exit \`${exit}\` · lane ${lane}\n\n## Why it entered\n- fees ${(R.range(0.6, 5) * hk).toFixed(3)} ${hu}\n- ${R.int(8, 60)} buyers in 5m\n\n## Lesson\n${pct > 0 ? "Fee growth held; the runner floor did its job." : "Wait for a second minute of fee growth before entering."}`,
        segments: segs, tags: [lane, exit], importance: Math.min(1, 0.25 + Math.abs(pct) / 80), valence: Math.max(-1, Math.min(1, pct / 40)),
        mint: bscEra ? evmAddr() : R.chance(0.5) ? addr(40) + "pump" : undefined, symbol: sym, positionId: uid("pos"), pnlSol: +(pct / 100 * R.range(0.1, 0.4) * hk).toFixed(5), pnlPct: pct,
        createdAt: at, file: `memory/${new Date(at).toISOString().slice(0, 10)}/${uid("m")}.md`,
      });
    } else if (kindRoll < 0.8) {
      w.addMemory({ kind: "lesson", title: `Lesson: ${seg} ${R.pick(["needs fee growth twice", "runs past the floor", "dumps after bonding", "pays on smart buys", "is crowded at night"])}`, summary: R.pick(["Two minutes of growing fees beat a high score.", "Clip into the spike; the runner pays for mistakes.", "Bundles above 50% were fine when hype held."]), body: "# Lesson\n\nDrawn from the trades linked below.", segments: [seg], tags: ["lesson"], importance: R.range(0.55, 0.9), valence: R.range(-0.6, 0.6), createdAt: at });
    } else if (kindRoll < 0.9) {
      w.addMemory({ kind: "wallet", title: `Wallet ${R.pick(["early.ape", "fee.reader", "slot0", "bondhunter"])} early again`, summary: "Bought in the first minute of two coins that later bonded.", body: "# Wallet note", segments: [seg], tags: ["wallet"], importance: R.range(0.3, 0.6), valence: 0.3, wallet: addr(), createdAt: at });
    } else if (kindRoll < 0.95) {
      w.addMemory({ kind: "segment", title: `Segment ${seg}: ${R.pick(["heating up", "cooling", "crowded", "steady"])}`, summary: `${R.int(4, 30)} launches in the hour; ${R.int(1, 5)} bonded.`, body: "# Segment note", segments: [seg], tags: ["segment"], importance: R.range(0.3, 0.7), valence: R.range(-0.3, 0.4), createdAt: at });
    } else {
      w.addMemory({ kind: R.pick(["note", "sim", "chat"] as const), title: R.pick(["Owner: prefer bonding plays at night", "Sim: momentum beat fresh on 3 tapes", "Chat: asked to tighten the stop"]), summary: "Kept for context.", body: "# Note", segments: [seg], tags: [], importance: R.range(0.2, 0.5), valence: 0, createdAt: at });
    }
  }
  w.now = Date.now() - WARM * 1000;
  // closed trades from earlier sessions on each chain, so each paper book starts above its start line
  const seedBook = (c: ChainId, start: number, points: number, st: { trades: number; wins: number; losses: number; realizedSol: number; feesSol: number; bestPct: number; worstPct: number }) => {
    w.useBook(c);
    Object.assign(w.pf, { startSol: start, ...st });
    let eq = start;
    for (let i = 0; i < points; i++) { eq *= Math.exp(R.norm() * 0.018 + 0.0024); w.equity.push({ at: w.now - (points - i) * 1080_000, equitySol: +eq.toFixed(5) }); }
    w.pf.cashSol = eq;
  };
  seedBook("sol", 1, 400, { trades: 61, wins: 36, losses: 25, realizedSol: 2.1, feesSol: 0.21, bestPct: 212, worstPct: -11.4 });
  seedBook("bsc", 0.2, 170, { trades: 24, wins: 14, losses: 10, realizedSol: 0.094, feesSol: 0.0061, bestPct: 146, worstPct: -10.6 });
  w.useBook("bsc");
  for (let i = 0; i < 40; i++) w.spawnToken(R.int(0, 1500), "bsc");
  for (let i = 0; i < 26; i++) w.spawnToken(R.int(0, 1500), "sol");
  for (let i = 0; i < WARM; i++) w.tick(1);
  w.quiet = false;
  w.emit = emit;

  /* ── sims ── */
  const STRATS: { id: string; name: string; description: string; params: Record<string, number | string | boolean> }[] = [
    { id: "fresh_scalper", name: "Fresh scalper", description: "First 3 minutes, small and fast; out at +25% or −8%.", params: { lanes: "fresh", minScore: 66, sizePct: 6, stopPct: -8, clipPct: 25, runnerMin: 8, feeStallX: 0.8 } },
    { id: "momentum", name: "Momentum", description: "Volume and buyers accelerating; holds the runner 20 minutes.", params: { lanes: "momentum", minScore: 72, sizePct: 10, stopPct: -10, clipPct: 25, runnerMin: 20, feeStallX: 0.7 } },
    { id: "bonding_runner", name: "Bonding runner", description: "Racing to migration with fees past 4 SOL; higher entry, longer hold.", params: { lanes: "bonding", minScore: 70, sizePct: 12, stopPct: -12, clipPct: 20, runnerMin: 30, feeTier: 4 } },
    { id: "copy_led", name: "Copy-led", description: "Buys what trusted wallets buy above 75 confidence.", params: { lanes: "copy", minScore: 55, sizePct: 8, stopPct: -10, copyConfidence: 75, runnerMin: 15 } },
    { id: "balanced", name: "Balanced", description: "The owner's rules as written: 10% size, −10% stop, clip 25% on a spike, +10% floor.", params: { lanes: "all", minScore: 70, sizePct: 10, stopPct: -10, clipPct: 25, runnerMin: 20, floorPct: 10, feeStallX: 0.7 } },
    { id: "strict_guards", name: "Strict guards", description: "Vetoes bundles over 35%, dev sells and fresh-wallet clusters.", params: { lanes: "all", minScore: 74, sizePct: 8, stopPct: -8, maxBundlePct: 35, vetoDevSold: true } },
  ];
  const BIAS: Record<string, number> = { fresh_scalper: 0.0009, momentum: 0.0016, bonding_runner: 0.0012, copy_led: 0.0006, balanced: 0.0014, strict_guards: 0.001 };
  const sims = new Map<string, SimRun & { eq: number; hidden: { trades: number; wins: number; pcts: number[] } }>();
  const tapes = [
    { name: "2026-11-12-evening", minutes: 90, events: 512_330, sizeMb: 41.2, recordedAt: Date.now() - 20 * 3600_000 },
    { name: "2026-11-12-us-open", minutes: 60, events: 388_901, sizeMb: 30.7, recordedAt: Date.now() - 27 * 3600_000 },
    { name: "2026-11-11-quiet", minutes: 45, events: 141_220, sizeMb: 11.4, recordedAt: Date.now() - 50 * 3600_000 },
    { name: "2026-11-10-bonding-rush", minutes: 30, events: 270_034, sizeMb: 22.0, recordedAt: Date.now() - 74 * 3600_000 },
  ];
  function newSim(strategy: string, minutes: number, source: "live" | "replay", tape?: string, startSol = 1) {
    const s = STRATS.find((x) => x.id === strategy) || STRATS[4];
    const run: SimRun & { eq: number; hidden: { trades: number; wins: number; pcts: number[] } } = { id: uid("sim"), name: `${s.name} · ${source === "replay" ? tape : "live"}`, strategy: s.id, params: s.params, source, tape, startedAt: Date.now(), minutes, status: "running", progress: 0, result: undefined, eq: startSol, hidden: { trades: 0, wins: 0, pcts: [] as number[] } };
    run.result = mkResult(run, startSol, [{ at: run.startedAt, equitySol: startSol }]);
    sims.set(run.id, run);
    return run;
  }
  function mkResult(run: { hidden: { trades: number; wins: number; pcts: number[] } }, startSol: number, equity: EquityPoint[]): SimResult {
    const end = equity[equity.length - 1].equitySol;
    const { trades, wins, pcts } = run.hidden;
    let peak = startSol, mdd = 0;
    for (const p of equity) { peak = Math.max(peak, p.equitySol); mdd = Math.max(mdd, (peak - p.equitySol) / peak); }
    const winsP = pcts.filter((x) => x > 0), lossP = pcts.filter((x) => x <= 0);
    const avg = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
    return {
      startSol, endSol: +end.toFixed(4), pnlSol: +(end - startSol).toFixed(4), pnlPct: +(((end - startSol) / startSol) * 100).toFixed(2), trades, wins, losses: trades - wins, winRate: trades ? wins / trades : 0,
      avgWinPct: +avg(winsP).toFixed(1), avgLossPct: +avg(lossP).toFixed(1), bestPct: +(Math.max(0, ...pcts)).toFixed(1), worstPct: +(Math.min(0, ...pcts)).toFixed(1), maxDrawdownPct: +(mdd * 100).toFixed(1),
      feesSol: +(trades * 0.0031).toFixed(4), avgHoldSec: Math.round(R.range(90, 600)), skipped: trades * R.int(6, 14), failedFills: Math.round(trades * 0.04), equity,
      byLane: { fresh: { trades: Math.round(trades * 0.4), pnlSol: +((end - startSol) * 0.3).toFixed(3), winRate: 0.5 }, momentum: { trades: Math.round(trades * 0.35), pnlSol: +((end - startSol) * 0.5).toFixed(3), winRate: 0.6 }, bonding: { trades: Math.round(trades * 0.25), pnlSol: +((end - startSol) * 0.2).toFixed(3), winRate: 0.55 } },
      byExit: { floor: { trades: Math.round(trades * 0.3), pnlSol: +((end - startSol) * 0.6).toFixed(3) }, stop: { trades: Math.round(trades * 0.35), pnlSol: -Math.abs(+((end - startSol) * 0.3).toFixed(3)) }, clip25: { trades: Math.round(trades * 0.2), pnlSol: +((end - startSol) * 0.5).toFixed(3) }, fee_stall: { trades: Math.round(trades * 0.15), pnlSol: +((end - startSol) * 0.2).toFixed(3) } },
    };
  }
  function simStep(run: ReturnType<typeof newSim>, dtSec: number) {
    if (run.status !== "running") return;
    const span = run.source === "replay" ? 24 : run.minutes * 6; // demo-compressed seconds to finish
    run.progress = Math.min(1, run.progress + dtSec / span);
    const steps = 3;
    const eqArr = run.result!.equity;
    for (let i = 0; i < steps; i++) {
      run.eq *= Math.exp((BIAS[run.strategy] ?? 0.001) + R.norm() * 0.012);
      if (R.chance(0.18)) { run.hidden.trades++; const pct = R.chance(0.52) ? R.range(3, 70) : -R.range(4, 10.5); if (pct > 0) run.hidden.wins++; run.hidden.pcts.push(pct); }
    }
    eqArr.push({ at: eqArr[eqArr.length - 1].at + 60_000 * run.minutes / 120, equitySol: +run.eq.toFixed(5) });
    run.result = mkResult(run, run.result!.startSol, eqArr);
    if (run.progress >= 1) { run.status = "done"; run.endedAt = Date.now(); emit("sim.done", strip(run)); }
    else emit("sim.progress", strip(run));
  }
  const strip = (r: ReturnType<typeof newSim>): SimRun => { const { eq: _e, hidden: _h, ...rest } = r; return rest; };
  // finished runs from yesterday
  for (const id of ["momentum", "balanced", "fresh_scalper", "bonding_runner", "copy_led", "strict_guards"]) {
    const r = newSim(id, 60, "replay", tapes[0].name);
    r.startedAt -= 18 * 3600_000;
    for (let i = 0; i < 120; i++) { r.progress = 0; simStep(r, 0); }
    r.status = "done"; r.progress = 1; r.endedAt = r.startedAt + 41_000;
  }

  /* ── intel ── */
  const KOL_NAMES = ["Orangie Fan", "Desk Monk", "Sol Sleuth", "Bond Hunter", "Quiet Whale", "Slot Zero", "Mint Sniffer", "Night Shift", "Fee Reader", "Early Ape", "Gm Wallet", "Ten X", "Dust Collector", "Late Exit", "Copy Me", "Tiny Size", "Alpha Box", "Steady Eddie", "Frog Trader", "Pump Pilot", "Curve Rider", "Bag Holder", "Migrator", "Raydium Ron", "Jito Jim", "Priority Pat", "Rug Radar", "Volume Vic", "Chart Chad", "Delta Dee"];
  const kol: Record<string, KolRow[]> = {};
  const kolAddrs = KOL_NAMES.map(() => addr());
  for (const tf of ["daily", "weekly", "monthly"] as const) {
    const mul = tf === "daily" ? 1 : tf === "weekly" ? 5.5 : 19;
    kol[tf] = KOL_NAMES.map((n, i) => ({ rank: 0, address: kolAddrs[i], name: n, twitter: R.chance(0.8) ? n.toLowerCase().replace(/ /g, "") : undefined, telegram: R.chance(0.3) ? "t.me/" + n.toLowerCase().replace(/ /g, "") : undefined, profitSol: +(R.range(-20, 260) * mul * (1 - i / 40)).toFixed(2), wins: R.int(4, 90) * Math.ceil(mul), losses: R.int(2, 70) * Math.ceil(mul), timeframe: tf, tracked: [...w.wallets.values()].some((x) => x.label === n.toLowerCase().replace(/ /g, ".")) }))
      .sort((a, b) => b.profitSol - a.profitSol).map((r, i) => ({ ...r, rank: i + 1 }));
  }
  let kolAt = Date.now() - 4 * 60_000;
  const watches = [
    { id: "w1", kind: "query" as const, value: "four.meme ca", enabled: true },
    { id: "w2", kind: "handle" as const, value: "chartwatcher", enabled: true },
    { id: "w3", kind: "handle" as const, value: "solsleuth", enabled: true },
    { id: "w4", kind: "list" as const, value: "KOL list (42)", enabled: true },
    { id: "w5", kind: "query" as const, value: "\"just launched\" sol", enabled: false },
  ];
  const HANDLES = ["chartwatcher", "solsleuth", "fee_reader", "bondhunter", "early_ape_sol", "curve_rider", "nightshift_sol", "memeoracle"];
  const posts: XPost[] = [];
  function newPost(at = Date.now()): XPost {
    const toks = [...w.toks.values()].filter((t) => !t.dead && w.visible(t)).sort((a, b) => b.snap.hype - a.snap.hype).slice(0, 10);
    const t = toks.length ? R.pick(toks).snap : null;
    const h = R.pick(HANDLES);
    const tmpl = t ? R.pick([
      `$${t.symbol} fees just crossed ${t.fees.totalSol.toFixed(t.chain === "bsc" ? 2 : 1)} ${CHAIN[t.chain ?? "sol"].unit} and still climbing. ${t.mint}`,
      `watching $${t.symbol}, ${t.traders.buyersM5} buyers in 5 min, dev hasn't sold. not advice`,
      `${t.name} is the cleanest chart on the board rn`,
      `$${t.symbol} bonding at ${t.bondingPct.toFixed(0)}%, last push?`,
      `aped a small bag of $${t.symbol}. ${t.mint}`,
    ]) : "quiet board tonight";
    const media = R.chance(0.3) ? [R.pick([ART.dog, ART.frog, ART.moon, ART.chart])] : undefined;
    const links = t && R.chance(0.2) ? ["https://dexscreener.com/" + (t.chain === "bsc" ? "bsc" : "solana") + "/" + t.mint.slice(0, 12).toLowerCase()] : undefined;
    const p: XPost = { id: uid("x"), at, handle: h, name: h.replace(/_/g, " "), text: tmpl, url: `https://x.com/${h}/status/${R.int(1e9, 9e9)}`, likes: R.int(0, 900), reposts: R.int(0, 120), followers: R.int(800, 120_000), mints: t && tmpl.includes(t.mint) ? [t.mint] : [], cashtags: t && tmpl.includes("$") ? ["$" + t.symbol] : [], watch: R.pick(watches.filter((x) => x.enabled)).value, media, links, source: R.chance(0.7) ? "x" : "xai" };
    return p;
  }
  for (let i = 0; i < 40; i++) posts.push(newPost(Date.now() - (40 - i) * R.int(20, 90) * 1000));
  posts.push(...storyPosts());
  posts.sort((a, b) => b.at - a.at);
  let xRequests = 412;

  /* ── chat ── */
  const sessions: ChatSession[] = [
    { id: "s_today", title: "Morning read on the board", createdAt: Date.now() - 3 * 3600_000, updatedAt: Date.now() - 600_000, messages: 4 },
    { id: "s_sizing", title: "Tighten the stop?", createdAt: Date.now() - 26 * 3600_000, updatedAt: Date.now() - 25 * 3600_000, messages: 2 },
    { id: "s_wallets", title: "Which wallets to trust", createdAt: Date.now() - 50 * 3600_000, updatedAt: Date.now() - 49 * 3600_000, messages: 2 },
  ];
  const history = new Map<string, ChatMessage[]>();
  const mk = (sessionId: string, role: ChatMessage["role"], text: string, at: number, extra: Partial<ChatMessage> = {}): ChatMessage => ({ id: uid("msg"), sessionId, role, text, at, done: true, via: "desktop", ...extra });
  history.set("s_today", [
    mk("s_today", "user", "What's the plan this morning?", Date.now() - 3 * 3600_000),
    mk("s_today", "assistant", "Tape is busy: about 110 Four.meme and Flap events a second. I'm running **balanced**: 10% of equity per entry, hard stop at −10%, clip 25% when volume spikes on the up side, then a runner on a +10% floor for 20 minutes.\n\nAnimal and AI coins paid best yesterday (14 trades, 64% won). I'll lean there but only when fees are growing for two minutes straight.", Date.now() - 3 * 3600_000 + 9000, {
      thinking: "Check segment stats first, then the feed. Animal: 9 trades 6 won. AI: 5 trades 3 won. Fees growth is the strongest single predictor in the last 60 trades.",
      tools: [{ id: "t1", name: "memory.stats", input: {}, output: "62 memories by kind… animal 9/6, ai 5/3", status: "ok", ms: 4 }, { id: "t2", name: "trench.status", input: {}, output: "running, 112 ev/s, lag 140 ms", status: "ok", ms: 2 }],
    }),
    mk("s_today", "user", "Ok. Don't buy anything where the dev sold.", Date.now() - 2.9 * 3600_000),
    mk("s_today", "assistant", "Done: dev sells are now a veto in the engine config (`vetoDevSold: true`). I'll still note them as memories so we can see what we missed.", Date.now() - 2.9 * 3600_000 + 6000, { tools: [{ id: "t3", name: "sys.config.set", input: { ns: "trench", patch: { vetoDevSold: true } }, output: "ok", status: "ok", ms: 3 }] }),
  ]);
  history.set("s_sizing", [mk("s_sizing", "user", "Should the stop be tighter than 10%?", Date.now() - 26 * 3600_000), mk("s_sizing", "assistant", "Not yet. On the last 3 tapes a −8% stop cut 11 trades that later paid. I'd keep −10% and revisit after 50 more trades.", Date.now() - 26 * 3600_000 + 7000)]);
  history.set("s_wallets", [mk("s_wallets", "user", "Which wallets do you trust?", Date.now() - 50 * 3600_000), mk("s_wallets", "assistant", "Four are above 75 confidence: fee.reader, slot0, bondhunter and early.ape. I copy-buy only those.", Date.now() - 50 * 3600_000 + 5000)]);
  const streaming = new Map<string, NodeJS.Timeout>();

  function replyFor(text: string): { thinking: string; tool: ToolCall; answer: string } {
    const t = text.toLowerCase();
    const open = [...w.positions.values()];
    if (/position|hold|open|pnl/.test(t)) {
      return {
        thinking: "Pull open positions and their marks.", tool: { id: uid("tc"), name: "trade.positions", input: { status: "open" }, status: "running" },
        answer: open.length ? `${open.length} open:\n\n${open.map((p) => `- **$${p.symbol}** ${p.pnlPct >= 0 ? "+" : ""}${p.pnlPct.toFixed(1)}% (${p.state}), ${p.sizeSol.toFixed(3)} ${w.unit} in`).join("\n")}\n\nEquity is ${w.pf.equitySol.toFixed(3)} ${w.unit} ($${Math.round(w.pf.equityUsd).toLocaleString("en-US")}).` : `Nothing open right now. Equity ${w.pf.equitySol.toFixed(3)} ${w.unit}; I'm waiting for fees to grow on something worth it.`,
      };
    }
    const top = [...w.toks.values()].filter((x) => !x.dead && x.chain === w.chain).sort((a, b) => b.snap.score - a.snap.score).slice(0, 3).map((x) => x.snap);
    return {
      thinking: "Look at the top of the feed by score and check the fee read on each.", tool: { id: uid("tc"), name: "trench.feed", input: { lane: "all", limit: 3, sort: "score" }, status: "running" },
      answer: `Top of the feed:\n\n${top.map((s) => `- **$${s.symbol}** score ${s.score}, fees ${s.fees.totalSol.toFixed(3)} ${w.unit} at ${s.fees.growth.toFixed(2)}x, ${s.traders.buyersM5} buyers in 5m${s.flags.length ? ` (${s.flags.join(", ").toLowerCase()})` : ""}`).join("\n")}\n\nI'd only take the first if fees keep growing another minute.`,
    };
  }

  function chatSend(p: { sessionId?: string; text: string; via?: ChatMessage["via"] }) {
    let sid = p.sessionId;
    if (!sid || !history.has(sid)) {
      sid = uid("s");
      sessions.unshift({ id: sid, title: p.text.slice(0, 48), createdAt: Date.now(), updatedAt: Date.now(), messages: 0 });
      history.set(sid, []);
    }
    const sess = sessions.find((s) => s.id === sid)!;
    const hist = history.get(sid)!;
    const user = mk(sid, "user", p.text, Date.now(), { via: p.via || "desktop" });
    hist.push(user);
    emit("chat.message", user);
    const msg: ChatMessage = { id: uid("msg"), sessionId: sid, role: "assistant", text: "", at: Date.now(), via: p.via || "desktop", done: false, tools: [], thinking: "" };
    hist.push(msg);
    sess.updatedAt = Date.now(); sess.messages = hist.length;
    const plan = replyFor(p.text);
    w.setState("thinking", "answering the owner", 4000);
    emit("agent.state", w.state);
    const words = plan.answer.split(/(\s+)/);
    let i = 0, phase = 0;
    const tick = () => {
      if (phase === 0) { msg.thinking = plan.thinking; emit("chat.delta", { sessionId: sid, messageId: msg.id, thinking: plan.thinking }); phase = 1; }
      else if (phase === 1) { msg.tools = [plan.tool]; emit("chat.tool", { sessionId: sid, messageId: msg.id, tool: plan.tool }); phase = 2; }
      else if (phase === 2) { const done = { ...plan.tool, status: "ok" as const, ms: R.int(2, 40), output: "ok" }; msg.tools = [done]; emit("chat.tool", { sessionId: sid, messageId: msg.id, tool: done }); phase = 3; }
      else if (i < words.length) { const chunk = words.slice(i, i + 3).join(""); i += 3; msg.text += chunk; emit("chat.delta", { sessionId: sid, messageId: msg.id, text: chunk }); }
      else { msg.done = true; emit("chat.done", msg); streaming.delete(sid!); return; }
      streaming.set(sid!, setTimeout(tick, phase < 3 ? 380 : 45));
    };
    streaming.set(sid, setTimeout(() => { emit("chat.message", { ...msg }); tick(); }, 250));
    return { sessionId: sid, messageId: msg.id };
  }

  /* ── approvals ── */
  const approvals = new Map<string, Approval>();
  const APPROVAL_SCRIPTS: Omit<Approval, "id" | "at" | "expiresAt" | "status">[] = [
    { tool: "shell", title: "List the exports folder to find yesterday's report", detail: "ls -la ~/Documents/Aether/exports | tail -20", risk: "low", via: "orb" },
    { tool: "fs_write", title: "Write tonight's session summary to the workspace", detail: "workspace/reports/2026-11-13-session.md  (2.1 KB, new file)", risk: "medium", via: "desktop" },
    { tool: "applescript", title: "Open Telegram and paste the PnL summary to Saved Messages", detail: 'tell application "Telegram" to activate\ndelay 0.4\ntell application "System Events" to keystroke "v" using command down', risk: "high", via: "voice" },
  ];
  let approvalIdx = 0;
  function newApproval() {
    const tpl = APPROVAL_SCRIPTS[approvalIdx++ % APPROVAL_SCRIPTS.length];
    const a: Approval = { ...tpl, id: uid("ap"), at: Date.now(), expiresAt: Date.now() + 120_000, status: "pending" };
    approvals.set(a.id, a);
    emit("agent.approval", a);
    w.think("act", `Waiting for the owner: ${a.title}`, [{ type: "app", id: "chat", label: "approval" }], 0.7, "chat");
  }

  /* ── keys, config, voice, files, skills ── */
  const KEY_NAMES = ["anthropic", "openrouter", "gmgn", "gmgn_private", "x_bearer", "xai", "telegram", "rpc_url", "bsc_rpc_url", "pumpportal", "pinata", "elevenlabs"];
  const keys: Record<string, boolean> = { anthropic: true, openrouter: false, gmgn: false, gmgn_private: false, x_bearer: true, xai: false, telegram: true, rpc_url: false, bsc_rpc_url: false, pumpportal: false, pinata: false, elevenlabs: false };
  const config: Record<string, Record<string, unknown>> = {
    app: { mode: "paper", name: "Aether", onboarded: true },
    chain: { trade: "bsc", watchOther: false, bnbPerSol: 0.2, bscRpcPool: "", migratedAt: Date.now() - 2 * 86_400_000 },
    models: { chat: "claude-opus-5-5", fast: "claude-fable-5-2", effort: "high" },
    llm: { provider: "auto" },
    trench: { strategy: "balanced", sizePct: 10, maxOpen: 4, minScore: 70, stopPct: -10, clipPct: 25, clipSpikeX: 1.6, runnerMin: 20, floorPct: 10, feeTier1Sol: 1, feeTier2Sol: 4, feeStallX: 0.7, entryWindowSec: 300, copyConfidence: 75, maxBundlePct: 60, vetoDevSold: true, latencyMs: 450, slippagePct: 12, priorityFeeSol: 0.0005, tipSol: 0.0002, failRate: 0.03, autoStart: true, liveWallet: "", liveMaxSol: 0.5 },
    voice: { enabled: false, mode: "background", wakeWord: "aether", followUpSec: 25, model: "small.en", language: "en", tts: "say", sayVoice: "", rate: 190, volume: 1, echoCancel: true, bargeIn: true, endSilenceMs: 700, maxWaitMs: 2200, noiseMarginDb: 9, smartEndOfTurn: true, canApprove: false },
    agent: { telegramCanApprove: false },
    x: { pollSec: 60, maxPerDay: 1500 },
    telegram: { enabled: true, notifyTrades: true, notifyApprovals: true, owner: "demo_owner" },
    openrouter: { model: "anthropic/claude-opus-5.5", fallback: true, maxTokens: 4096, key: "openrouter" },
    feed: { minScore: 55, hideBundled: true, maxAgeMin: 30, lanes: "fresh,momentum,bonding" },
    adaptive: { enabled: false, learnRate: 0.15, windowTrades: 40 },
    sandbox: { shell: "ask", network: false, workspaceOnly: true },
  };
  /** A small stand-in for what modules register with config.describe (sys.settings.schema). */
  const SCHEMA = [
    { ns: "chain", title: "Chain", group: "Trading", order: 5, fields: [
      { key: "trade", label: "Trade on", type: "select", options: [{ value: "bsc", label: "BNB Chain (Four.meme, Flap)" }, { value: "sol", label: "Solana (pump.fun)" }], help: "One paper balance per chain; BNB and SOL never mix. BSC is paper only for now." },
      { key: "watchOther", label: "Also show the other chain's launches", type: "bool", help: "Watch only: the trader enters coins on its own chain." },
      { key: "bnbPerSol", label: "BNB per SOL in the strategy settings", type: "number", min: 0.02, max: 2, step: 0.01, advanced: true, help: "The strategies were tuned in SOL on pump.fun. On BSC every SOL amount is multiplied by this (curve sizes: ~85 SOL vs ~18 BNB)." },
      { key: "bscRpcPool", label: "Extra BSC RPC URLs", type: "text", advanced: true, help: "Comma separated https URLs, tried before the public pool. A bsc_rpc_url key in the Keychain is tried first." },
    ] },
    { ns: "openrouter", title: "OpenRouter", group: "Models", order: 10, fields: [
      { key: "model", label: "Model", type: "select", options: [{ value: "anthropic/claude-opus-5.5", label: "Claude Opus 5.5" }, { value: "anthropic/claude-haiku-5.5", label: "Claude Haiku 5.5" }], help: "Used when the provider is OpenRouter" },
      { key: "fallback", label: "Fall back to Anthropic", type: "bool", help: "When OpenRouter does not answer" },
      { key: "key", label: "API key", type: "secret-ref", help: "Kept in the macOS Keychain" },
      { key: "maxTokens", label: "Max answer length", type: "number", unit: "tok", min: 256, max: 16384, step: 256, advanced: true },
    ] },
    { ns: "feed", title: "Feed filters", group: "Trading", order: 20, fields: [
      { key: "minScore", label: "Hide below score", type: "number", unit: "/100", min: 0, max: 100, step: 1 },
      { key: "hideBundled", label: "Hide bundled launches", type: "bool", help: "Coins whose first block was bought by linked wallets" },
      { key: "lanes", label: "Lanes shown", type: "text", help: "Comma list" },
      { key: "maxAgeMin", label: "Max age", type: "number", unit: "min", min: 1, max: 240, advanced: true },
    ] },
    { ns: "adaptive", title: "Adaptive trading", group: "Trading", order: 21, fields: [
      { key: "enabled", label: "Tune from results", type: "bool", help: "Nudges entry thresholds after each closed trade" },
      { key: "learnRate", label: "Learning rate", type: "number", min: 0, max: 1, step: 0.05, advanced: true },
      { key: "windowTrades", label: "Trades remembered", type: "number", unit: "trades", min: 5, max: 200, advanced: true },
    ] },
    { ns: "sandbox", title: "Agent sandbox", group: "Agent", order: 30, fields: [
      { key: "shell", label: "Shell commands", type: "select", options: [{ value: "off", label: "Never" }, { value: "ask", label: "Ask first" }, { value: "auto", label: "Allowed" }] },
      { key: "workspaceOnly", label: "Workspace folder only", type: "bool" },
      { key: "network", label: "Network from the sandbox", type: "bool", help: "Demo: refused here, to show how a refusal looks" },
    ] },
  ];

  /* Voice: nothing here listens or speaks. A script plays the states a real session would go through. */
  const DEMO_MODELS: [string, number][] = [["tiny.en", 78], ["base.en", 148], ["small.en", 488], ["medium.en", 1530], ["large-v3-turbo", 1620]];
  const DEMO_VOICES = [
    { name: "Samantha", id: "com.apple.voice.compact.en-US.Samantha", lang: "en-US", quality: "default" },
    { name: "Ava", id: "com.apple.voice.premium.en-US.Ava", lang: "en-US", quality: "premium" },
    { name: "Zoe", id: "com.apple.voice.enhanced.en-US.Zoe", lang: "en-US", quality: "enhanced" },
    { name: "Daniel", id: "com.apple.voice.compact.en-GB.Daniel", lang: "en-GB", quality: "default" },
    { name: "Karen", id: "com.apple.voice.compact.en-AU.Karen", lang: "en-AU", quality: "default" },
    { name: "Anna", id: "com.apple.voice.compact.de-DE.Anna", lang: "de-DE", quality: "default" },
    { name: "Thomas", id: "com.apple.voice.compact.fr-FR.Thomas", lang: "fr-FR", quality: "default" },
  ];
  const modelsHere = new Set(["base.en", "small.en"]);
  const vx = {
    state: "off" as VoiceStatus["state"], echoCancel: true, helper: true, microphone: "authorized" as VoiceStatus["microphone"],
    stats: { utterances: 0, accepted: 0, noise: 0, echo: 0, unaddressed: 0, lastSttMs: 0, floorDb: -52 },
    n: 0, reply: 0, held: false,
  };
  const voiceMissing = () => [
    ...(modelsHere.has(String(config.voice.model)) ? [] : [`speech model ${config.voice.model} is not downloaded`]),
    ...(vx.helper ? [] : ["audio helper is not built"]),
  ];
  const voiceStatus = (): VoiceStatus => {
    const missing = voiceMissing();
    return {
      state: vx.state, mode: config.voice.mode as VoiceStatus["mode"], ready: !missing.length, missing,
      stt: "whisper " + config.voice.model, tts: `say (${config.voice.sayVoice || "Samantha"})`, echoCancel: vx.echoCancel,
      wakeWord: String(config.voice.wakeWord), microphone: vx.microphone, ...(vx.state !== "off" ? { stats: { ...vx.stats } } : {}),
    };
  };
  const voiceSet = (state: VoiceStatus["state"], level?: number) => { vx.state = state; emit("voice.state", level === undefined ? { state } : { state, level }); };
  const voiceHeard = () => {
    const wake = String(config.voice.wakeWord || "aether");
    vx.stats.utterances++; vx.stats.accepted++; vx.stats.lastSttMs = Math.round(R.range(180, 420));
    emit("voice.transcript", { text: `${wake.charAt(0).toUpperCase() + wake.slice(1)}, how are the open positions?`, final: true, at: Date.now() });
    chatSend({ text: "How are the open positions?", via: "voice" });
    vx.reply = 26; // ~1 s thinking, then ~2.2 s speaking
  };
  /** One 125 ms step. Background mode loops a scripted exchange; push mode waits for voice.ptt. */
  const voiceTick = () => {
    const push = config.voice.mode === "push";
    vx.stats.floorDb = Math.round(-52 + R.range(-1.5, 1.5));
    if (vx.reply > 0) {
      vx.reply--;
      if (vx.reply === 0) { vx.n = 0; return voiceSet(push ? "idle" : "listening", 0.03); }
      return voiceSet(vx.reply > 18 ? "thinking" : "speaking", R.range(0.02, 0.08));
    }
    if (push) {
      if (vx.held) { vx.n++; if (vx.n === 6) emit("voice.transcript", { text: `${config.voice.wakeWord} how are the open`, final: false, at: Date.now() }); return voiceSet("hearing", R.range(0.3, 0.95)); }
      return voiceSet("idle", R.range(0.02, 0.1));
    }
    const n = ++vx.n % 48;
    if (n === 8 && R.chance(0.5)) { vx.stats.utterances++; vx.stats.noise++; }
    if (n === 16 && R.chance(0.35)) { vx.stats.utterances++; vx.stats.unaddressed++; }
    if (n === 30) emit("voice.transcript", { text: `${config.voice.wakeWord} how are the open positions`, final: false, at: Date.now() });
    if (n === 34) { if (R.chance(0.3)) { vx.stats.utterances++; vx.stats.echo++; } return voiceHeard(); }
    const hearing = n > 22 && n < 34;
    voiceSet(hearing ? "hearing" : "listening", hearing ? R.range(0.3, 0.95) : R.range(0.02, 0.12));
  };
  let voiceTimer: NodeJS.Timeout | null = null;
  let installing: Promise<{ ok: boolean; steps: { step: string; ok: boolean; detail: string }[] }> | null = null;
  const installTimers = new Set<NodeJS.Timeout>();
  const later = (ms: number) => new Promise<void>((r) => { const t = setTimeout(() => { installTimers.delete(t); r(); }, ms); installTimers.add(t); });
  /** Pretends to download a model and build the helper: progress events over ~4 s, nothing touches the disk. */
  const voiceInstall = (model?: string) => (installing ??= (async () => {
    const name = String(model || config.voice.model);
    const steps: { step: string; ok: boolean; detail: string }[] = [];
    try {
      if (!DEMO_MODELS.some(([m]) => m === name)) return { ok: false, steps: [{ step: "model", ok: false, detail: "unknown model: " + name }] };
      if (modelsHere.has(name)) steps.push({ step: "model", ok: true, detail: `${name} already present (demo)` });
      else {
        for (let pct = 0; pct <= 100; pct += 4) { emit("voice.install", { stage: "model", pct, name }); await later(110); }
        modelsHere.add(name);
        steps.push({ step: "model", ok: true, detail: `${name} downloaded (demo, nothing was fetched)` });
      }
      if (model && config.voice.model !== name) { config.voice = { ...config.voice, model: name }; emit("config.changed", { ns: "voice", value: config.voice }); }
      if (vx.helper) steps.push({ step: "helper", ok: true, detail: "audio helper already built (demo)" });
      else {
        emit("voice.install", { stage: "helper", pct: 0 }); await later(900);
        vx.helper = true;
        steps.push({ step: "helper", ok: true, detail: "audio helper built (demo, nothing was compiled)" });
      }
      return { ok: true, steps };
    } finally { installing = null; emit("voice.install", { stage: "done", pct: 100 }); }
  })());

  /* Telegram: a made-up bot and chats; the pairing code is random and pairs nothing. */
  const pairCode = () => String(R.int(0, 999_999)).padStart(6, "0");
  const tg: { running: boolean; username: string; code: string; chats: { id: number; name: string; username?: string }[] } = { running: true, username: "aether_demo_bot", code: pairCode(), chats: [{ id: 5550101, name: "Demo Owner", username: "demo_owner" }] };
  const tgOwner = () => String(config.telegram.owner || "");
  const files: Record<string, { name: string; dir: boolean; size: number; mtime: number }[]> = {
    "": [
      { name: "reports", dir: true, size: 0, mtime: Date.now() - 3600_000 }, { name: "notes", dir: true, size: 0, mtime: Date.now() - 7200_000 }, { name: "exports", dir: true, size: 0, mtime: Date.now() - 86_400_000 },
      { name: "README.md", dir: false, size: 812, mtime: Date.now() - 6 * 86_400_000 }, { name: "watchlist.txt", dir: false, size: 344, mtime: Date.now() - 3 * 3600_000 },
    ],
    reports: [{ name: "2026-11-12-session.md", dir: false, size: 4210, mtime: Date.now() - 20 * 3600_000 }, { name: "2026-11-11-session.md", dir: false, size: 3880, mtime: Date.now() - 44 * 3600_000 }, { name: "sim-ranking-11-12.md", dir: false, size: 1990, mtime: Date.now() - 19 * 3600_000 }],
    notes: [{ name: "fee-tiers.md", dir: false, size: 640, mtime: Date.now() - 4 * 86_400_000 }, { name: "wallets-to-check.md", dir: false, size: 512, mtime: Date.now() - 2 * 86_400_000 }],
    exports: [{ name: "trades-11-12.csv", dir: false, size: 18_400, mtime: Date.now() - 20 * 3600_000 }],
  };
  const FILE_TEXT: Record<string, string> = {
    "README.md": "# Aether workspace\n\nThe agent writes reports, notes and exports here. Nothing outside this folder is readable from the Files app.\n",
    "watchlist.txt": "segments: animal, ai\nfee tiers: 1 SOL, 4 SOL\nwallets: fee.reader slot0 bondhunter early.ape\n",
    "reports/2026-11-12-session.md": "# Session 2026-11-12\n\n- 23 trades, 14 won (61%)\n- +0.84 SOL after fees\n- Best: $OTTER +88% (bonding runner, clipped at +31%)\n- Worst: $BRICK −10% (hard stop; fees stalled at 0.6x)\n\n## Lessons\n1. Two minutes of fee growth before entry.\n2. Bundles above 50% were fine on animal coins with hype > 60.\n",
    "notes/fee-tiers.md": "# Fee tiers\n\nOwner: over 1 SOL means real activity; over 4 SOL is a coin worth a higher entry.\n",
  };
  const skills: Skill[] = [
    { id: "trench-read", name: "Feed read", description: "Read the live feed and explain the top coins by fee growth.", source: "builtin", enabled: true, tools: ["trench.feed", "trench.token"], body: "# Feed read\n\nPull the feed sorted by score…" },
    { id: "memory-recall", name: "Memory recall", description: "Recall past trades by segment, token or wallet before answering.", source: "builtin", enabled: true, tools: ["memory.search", "memory.get"] },
    { id: "wallet-scout", name: "Wallet scout", description: "Find profitable top traders of recent buys and track them.", source: "builtin", enabled: true, tools: ["wallets.track", "wallets.list"] },
    { id: "sim-coach", name: "Sim coach", description: "Run strategy variants on a tape and rank them with honest limits.", source: "builtin", enabled: true, tools: ["sim.run", "sim.list"] },
    { id: "gmgn-token", name: "Solana token info", description: "Token security, holders and top traders from the Solana data service.", source: "gmgn", enabled: false, tools: ["gmgn.token"] },
    { id: "gmgn-wallet", name: "Solana wallet stats", description: "Wallet PnL, win rate and recent trades.", source: "gmgn", enabled: false, tools: ["gmgn.wallet"] },
    { id: "gmgn-swap", name: "Solana swap", description: "Quotes and live swaps. Needs the Solana trading key and live mode.", source: "gmgn", enabled: false, tools: ["gmgn.quote", "gmgn.swap"] },
    { id: "mac-shell", name: "Mac shell", description: "Run a shell command on this Mac. Every call waits for the owner's approval.", source: "builtin", enabled: true, tools: ["shell"] },
    { id: "mac-script", name: "AppleScript", description: "Drive Mac apps with AppleScript. Always asks first.", source: "builtin", enabled: true, tools: ["applescript"] },
    { id: "night-report", name: "Night report", description: "Write the session summary to the workspace at midnight.", source: "user", enabled: true, tools: ["fs_write"] },
  ];

  /* ── loops ── */
  let last = Date.now();
  const main = setInterval(() => {
    const now = Date.now();
    const dt = Math.min(1, (now - last) / 1000);
    last = now;
    w.tick(dt);
    w.flushTokens();
    for (const p of w.positions.values()) emit("trade.update", p);
    for (const r of sims.values()) if (r.status === "running") simStep(r, dt);
    for (const a of approvals.values()) if (a.status === "pending" && now > a.expiresAt) { a.status = "expired"; emit("agent.approval", a); }
  }, 500);
  const slow = setInterval(() => {
    emit("portfolio.update", w.pf);
    emit("trench.status", w.status());
    if (R.chance(0.35)) { const p = newPost(); posts.unshift(p); if (posts.length > 300) posts.pop(); xRequests++; emit("x.post", p); }
    if (R.chance(0.5)) emit("log.line", { level: R.chance(0.08) ? "warn" : "info", scope: R.pick(["trench", "tape", "memory", "intel", "rpc", "agent"]), msg: R.pick([`tape: ${w.status().eventsPerSec} ev/s, lag ${w.lagMs} ms`, `feed: ${w.toks.size} tokens under watch`, `memory: ${w.memories.size} memories, ${w.links.length} links`, "intel: x mentions refreshed", "rpc: ping 140 ms", "tape: reconnect not needed"]), ts: Date.now() });
  }, 1000);
  const approvalFirst = setTimeout(newApproval, 26_000);
  const approvalLoop = setInterval(() => { if (![...approvals.values()].some((a) => a.status === "pending")) newApproval(); }, 150_000);

  const status = (): DesktopStatus => ({ connected: true, daemon: "running", demo: true });
  const extra = createExtra({ emit, w, posts, keys, config, err });
  const market = createMarketDemo({ emit, w, config, err });
  const reported: { open: AppId[]; focused?: AppId } = { open: [] };

  /* ── chains: BNB Chain by default, Solana too; one paper book each ── */
  const CHAINS: ChainInfo[] = [
    { id: "bsc", name: "BNB Chain", short: "BSC", native: "BNB", live: false, explorer: { tx: "https://bscscan.com/tx/", address: "https://bscscan.com/address/", token: "https://bscscan.com/token/" }, venues: ["four", "flap"] },
    { id: "sol", name: "Solana", short: "SOL", native: "SOL", live: true, explorer: { tx: "https://solscan.io/tx/", address: "https://solscan.io/account/", token: "https://solscan.io/token/" }, venues: ["pump"] },
  ];
  const chainInfo = (): ChainState => {
    const c = config.chain as { trade: ChainId; watchOther: boolean; bnbPerSol: number; migratedAt: number };
    return { trade: c.trade, watchOther: !!c.watchOther, bnbPerSol: Number(c.bnbPerSol) || 0.2, migratedAt: c.migratedAt, chains: CHAINS, bsc: { pool: [{ url: "https://bsc-dataseed.bnbchain.org", ok: true, ms: 92 }, { url: "https://bsc-rpc.publicnode.com", ok: true, ms: 118 }] } };
  };
  const chainSet = (p: { trade?: unknown; watchOther?: unknown; bnbPerSol?: unknown }) => {
    const next = { ...config.chain };
    if (p.trade !== undefined) {
      if (p.trade !== "bsc" && p.trade !== "sol") throw err("E_BAD_REQUEST", 'trade must be "bsc" or "sol"');
      if (p.trade !== w.chain) {
        const from = CHAINS.find((x) => x.id === w.chain)!;
        if (w.pf.mode === "live") throw err("E_BUSY", "live trading is armed. Disarm it (back to paper) before switching chains.");
        if (w.positions.size) throw err("E_BUSY", `${w.positions.size} position(s) are still open on ${from.name}. Close them first; each chain keeps its own paper account.`);
      }
      next.trade = p.trade;
    }
    if (p.watchOther !== undefined) next.watchOther = !!p.watchOther;
    if (p.bnbPerSol !== undefined) { const r = Number(p.bnbPerSol); if (!(r >= 0.02 && r <= 2)) throw err("E_BAD_REQUEST", "bnbPerSol must be between 0.02 and 2"); next.bnbPerSol = r; }
    const prevTrade = w.chain, prevWatch = w.watchOther;
    config.chain = next;
    w.watchOther = !!next.watchOther;
    if (next.trade !== prevTrade) {
      w.useBook(next.trade as ChainId);
      const to = CHAINS.find((x) => x.id === next.trade)!;
      w.think("decide", `Now trading on ${to.name} (${to.native}).${to.live ? "" : " Paper only on this chain for now."}`, [], 0.8, "system");
    }
    // coins that left the board go; coins that joined it arrive on the next flush
    if (next.trade !== prevTrade || w.watchOther !== prevWatch) {
      for (const t of w.toks.values()) if (!t.dead && !w.visible(t)) emit("trench.drop", { mint: t.snap.mint, reason: "other chain" });
      for (const t of w.toks.values()) t.dirty = true;
    }
    const info = chainInfo();
    emit("config.changed", { ns: "chain", value: config.chain });
    emit("chain.changed", info);
    emit("portfolio.update", w.pf);
    emit("trench.status", w.status());
    return info;
  };

  /* ── RPC ── */
  const H: Record<string, (p: any) => unknown> = {
    "sys.ping": () => ({ pong: Date.now() }),
    "sys.status": () => ({ version: "0.1.0-demo", pid: process.pid, uptimeSec: Math.round((Date.now() - w.status().since!) / 1000), modules: ["sys", "llm", "memory", "intel", "trench", "market", "vault", "cook", "agent", "telegram", "voice", "remote"], clients: ["desktop", "cli"], mode: w.pf.mode, keys, host: { platform: "darwin", arch: "x64", node: "v24.14.1", cpus: 16, memGb: 32 }, rssMb: 212, now: Date.now() }),
    "sys.security": () => ({ ok: true, ports: [], checks: [
      { id: "ports", label: "No listening ports", ok: true, detail: "0 open" }, { id: "socket", label: "Socket owner-only", ok: true, detail: "600" }, { id: "home", label: "Data folder owner-only", ok: true, detail: "700" },
      { id: "token", label: "Session token owner-only", ok: true, detail: "600" }, { id: "db", label: "Database owner-only", ok: true, detail: "600" }, { id: "keys", label: "Secrets in Keychain only", ok: true, detail: "no secrets in files or database" },
      { id: "live", label: "Live trading disarmed", ok: w.pf.mode !== "live", detail: w.pf.mode }] }),
    "sys.methods": () => Object.keys(H).sort(),
    "sys.config.get": ({ ns }) => (ns ? config[ns] ?? {} : config),
    "sys.settings.schema": () => SCHEMA.map((x) => ({ ...x, value: { ...(config[x.ns] ?? {}) } })),
    "sys.shutdown": () => ({ ok: true, stopping: false }),
    "sys.config.set": ({ ns, patch }) => { if (ns === "chain") { chainSet(patch ?? {}); return config.chain; } if (ns === "app" && patch && "mode" in patch) throw err("E_FORBIDDEN", "use trade.arm to change mode"); if (ns === "sandbox" && patch && "network" in patch) throw err("E_FORBIDDEN", "the sandbox's network access can only be changed in the terminal"); if (ns === "telegram" && patch && "owner" in patch) throw err("E_FORBIDDEN", "use telegram.owner to change who the bot answers"); config[ns] = { ...(config[ns] || {}), ...patch }; emit("config.changed", { ns, value: config[ns] }); return config[ns]; },
    "sys.config.reset": ({ ns }) => config[ns] ?? {},
    "sys.keys.status": () => keys,
    "sys.keys.names": () => KEY_NAMES,
    "sys.keys.set": ({ name, value }) => { if (!KEY_NAMES.includes(name)) throw err("E_BAD_REQUEST", "unknown key: " + name); if (!value) throw err("E_BAD_REQUEST", "value required"); keys[name] = true; emit("sys.keys", keys); return { ok: true }; },
    "sys.keys.delete": ({ name }) => { keys[name] = false; emit("sys.keys", keys); return { ok: true }; },

    "chain.get": () => chainInfo(),
    "chain.set": (p) => chainSet(p ?? {}),
    "trench.status": () => w.status(),
    "trench.start": ({ strategy }) => { w.running = true; if (strategy) w.strategy = strategy; emit("trench.status", w.status()); w.think("act", `Engine started (${w.strategy})`, [], 0.6, "system"); return w.status(); },
    "trench.stop": () => { w.running = false; emit("trench.status", w.status()); w.think("act", "Engine stopped by the owner", [], 0.6, "system"); return w.status(); },
    "trench.feed": ({ lane = "all", limit = 200, sort = "score" }) => {
      const xs = [...w.toks.values()].filter((t) => !t.dead && w.visible(t) && (lane === "all" || t.snap.lane === lane)).map((t) => t.snap);
      const key = { score: (s: any) => -s.score, age: (s: any) => s.ageSec, vol: (s: any) => -s.vol.m5, fees: (s: any) => -s.fees.totalSol }[sort as "score"] || ((s: any) => -s.score);
      return xs.sort((a, b) => key(a) - key(b)).slice(0, limit);
    },
    "trench.token": ({ mint }) => { const t = w.toks.get(mint); if (!t) return null; return { token: t.snap, decisions: w.decisions.filter((d) => d.mint === mint).slice(-30).reverse(), position: w.heldMint(mint) || w.closed.find((p) => p.mint === mint), memories: [...w.memories.values()].filter((m) => m.mint === mint || m.segments.some((s) => t.snap.segments.includes(s))).slice(-6).reverse() }; },
    "trench.decisions": ({ limit = 100, mint }) => w.decisions.filter((d) => !mint || d.mint === mint).slice(-limit).reverse(),
    "trench.strategies": () => STRATS,

    "trade.positions": ({ status = "open", limit = 200, offset = 0, chain }) => {
      const cs: ChainId[] = chain === "all" ? ["bsc", "sol"] : chain === "bsc" || chain === "sol" ? [chain] : [w.chain];
      const opens = [...w.positions.values()].filter((p) => cs.includes(p.chain ?? "sol"));
      const closed = cs.flatMap((c) => (c === w.chain ? w.closed : w.books[c].closed)).sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0)).slice(offset, offset + limit);
      return status === "open" ? opens : status === "closed" ? closed : [...opens, ...closed];
    },
    "trade.get": ({ id }) => w.positions.get(id) || w.closed.find((p) => p.id === id) || (["bsc", "sol"] as ChainId[]).map((c) => w.books[c].closed.find((p) => p.id === id)).find(Boolean) || null,
    "trade.close": ({ id, pct }) => { const p = w.closeManual(id, pct ?? 1); if (!p) throw err("E_NOT_FOUND", "no open position " + id); return p; },
    "trade.arm": ({ mode, confirm }) => {
      if (mode === "live") {
        if (w.chain === "bsc") throw err("E_FORBIDDEN", "paper only on BSC for now: live trading works on Solana only. Switch the trading chain to Solana to arm live.");
        if (confirm !== "ARM LIVE") throw err("E_CONFIRM", 'type "ARM LIVE" to arm');
        if (!keys.gmgn_private) throw err("E_NO_KEY", "live needs a Solana trading key");
      }
      w.pf.mode = mode; config.app.mode = mode; emit("portfolio.update", w.pf); emit("config.changed", { ns: "app", value: config.app }); return { mode };
    },
    "portfolio.get": () => w.pf,
    "portfolio.equity": ({ sinceMs, points = 600 }) => { const xs = w.equity.filter((p) => !sinceMs || p.at >= sinceMs); const step = Math.max(1, Math.ceil(xs.length / points)); return xs.filter((_, i) => i % step === 0 || i === xs.length - 1); },
    "portfolio.deposit": ({ sol }) => {
      if (w.pf.mode !== "paper") throw err("E_FORBIDDEN", "paper money only");
      const n = Number(sol);
      if (!(n > 0) || n > 1e6) throw err("E_BAD_REQUEST", `sol (the amount in ${w.unit}) must be a number above 0`);
      Object.assign(w.pf, { startSol: +(w.pf.startSol + n).toFixed(6), cashSol: +(w.pf.cashSol + n).toFixed(6), equitySol: +(w.pf.equitySol + n).toFixed(6), equityUsd: +((w.pf.equitySol + n) * w.pf.solUsd).toFixed(2), updatedAt: Date.now() });
      w.equity.push({ at: Date.now(), equitySol: w.pf.equitySol });
      emit("portfolio.update", w.pf);
      return w.pf;
    },
    "portfolio.reset": ({ startSol = w.chain === "bsc" ? 0.2 : 1 }) => { if (w.pf.mode !== "paper") throw err("E_FORBIDDEN", "paper only"); Object.assign(w.pf, { startSol, cashSol: startSol, equitySol: startSol, trades: 0, wins: 0, losses: 0, realizedSol: 0, feesSol: 0, bestPct: 0, worstPct: 0 }); w.equity = [{ at: Date.now(), equitySol: startSol }]; emit("portfolio.update", w.pf); return w.pf; },

    "wallets.list": ({ status = "all" }) => [...w.wallets.values()].filter((x) => status === "all" || x.status === status).sort((a, b) => b.confidence - a.confidence),
    "wallets.get": ({ address }) => { const x = w.wallets.get(address); if (!x) return null; return { wallet: x, signals: w.signals.filter((s) => s.address === address).slice(0, 50), memories: [...w.memories.values()].filter((m) => m.kind === "wallet").slice(-3) }; },
    "wallets.track": ({ address, label, source = "manual" }) => { const x = { address, label, source, tags: [], addedAt: Date.now(), confidence: 40, status: "watching" as const, hits: 0, misses: 0 }; w.wallets.set(address, x); emit("wallet.tracked", x); return x; },
    "wallets.untrack": ({ address }) => { w.wallets.delete(address); return { ok: true }; },
    "wallets.signals": ({ limit = 100 }) => w.signals.slice(0, limit),

    "memory.search": ({ q, kind, segment, mint, limit = 50, offset = 0 }) => [...w.memories.values()].reverse().filter((m) => (!kind || m.kind === kind) && (!segment || m.segments.includes(segment)) && (!mint || m.mint === mint) && (!q || (m.title + " " + m.summary + " " + m.body).toLowerCase().includes(String(q).toLowerCase()))).slice(offset, offset + limit),
    "memory.get": ({ id }) => { const m = w.memories.get(id); if (!m) return null; const links = w.links.filter((l) => l.a === id || l.b === id).map((l) => { const o = w.memories.get(l.a === id ? l.b : l.a)!; return { ...l, other: { id: o.id, kind: o.kind, title: o.title, valence: o.valence } }; }); return { memory: m, links }; },
    "memory.graph": ({ limit = 400 }) => { const nodes = [...w.memories.values()].slice(-limit); const ids = new Set(nodes.map((n) => n.id)); return { nodes: nodes.map(({ id, kind, title, summary, segments, importance, valence, pnlPct, createdAt, recalls }) => ({ id, kind, title, summary, segments, importance, valence, pnlPct, createdAt, recalls })), links: w.links.filter((l) => ids.has(l.a) && ids.has(l.b)) }; },
    "memory.stats": () => { const byKind: Record<string, number> = {}; for (const m of w.memories.values()) byKind[m.kind] = (byKind[m.kind] || 0) + 1; return { total: w.memories.size, byKind, segments: w.segmentStats(), lastAt: [...w.memories.values()].at(-1)?.createdAt }; },
    "memory.add": (p) => w.addMemory({ kind: p.kind, title: p.title, body: p.body, summary: p.summary || p.title, segments: p.segments || [], tags: p.tags || [], importance: p.importance ?? 0.5, valence: 0, createdAt: Date.now() }),
    "memory.delete": ({ id }) => { w.memories.delete(id); return { ok: true }; },

    "sim.run": ({ strategies = ["balanced"], minutes = 30, source = "replay", tape, startSol = 1 }) => strategies.map((s: string) => strip(newSim(s, minutes, source, source === "replay" ? tape || tapes[0].name : undefined, startSol))),
    "sim.list": ({ limit = 50 }) => [...sims.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, limit).map(strip),
    "sim.get": ({ id }) => { const r = sims.get(id); return r ? strip(r) : null; },
    "sim.stop": ({ id }) => { for (const r of sims.values()) if ((!id || r.id === id) && r.status === "running") { r.status = "stopped"; r.endedAt = Date.now(); emit("sim.done", strip(r)); } return { ok: true }; },
    "sim.tapes": () => tapes,
    "sim.record": ({ minutes = 30, name }) => { const n = name || `${new Date().toISOString().slice(0, 10)}-rec-${R.int(10, 99)}`; tapes.unshift({ name: n, minutes, events: 0, sizeMb: 0, recordedAt: Date.now() }); return { name: n }; },

    "x.status": () => ({ configured: keys.x_bearer, ok: keys.x_bearer, requestsToday: xRequests, watches: watches.filter((x) => x.enabled).length }),
    "x.feed": ({ limit = 100, watch }) => posts.filter((p) => !watch || p.watch === watch).slice(0, limit),
    "x.watches": () => watches,
    "x.watch.add": ({ kind, value }) => { const id = uid("w"); watches.push({ id, kind, value, enabled: true }); return { id }; },
    "x.watch.remove": ({ id }) => { const i = watches.findIndex((x) => x.id === id); if (i >= 0) watches.splice(i, 1); return { ok: true }; },
    "x.account": ({ handle }) => ({ handle, name: handle, followers: R.int(500, 40_000), created: Date.now() - R.int(30, 1500) * 86_400_000, notableFollowers: ["chartwatcher"], score: R.int(20, 90) }),
    "kol.leaderboard": ({ timeframe = "daily", limit = 100 }) => kol[timeframe].slice(0, limit),
    "kol.refresh": () => { kolAt = Date.now(); emit("kol.update", { rows: kol.daily.length, at: kolAt }); return { rows: kol.daily.length, at: kolAt }; },

    "chat.send": (p) => chatSend(p),
    "chat.stop": ({ sessionId }) => { const t = streaming.get(sessionId); if (t) clearTimeout(t); streaming.delete(sessionId); return { ok: true }; },
    "chat.sessions": () => sessions,
    "chat.history": ({ sessionId }) => history.get(sessionId) || [],
    "chat.delete": ({ sessionId }) => { history.delete(sessionId); const i = sessions.findIndex((s) => s.id === sessionId); if (i >= 0) sessions.splice(i, 1); return { ok: true }; },
    "agent.state": () => ({ ...w.state, thoughts: w.thoughts.slice(-60) }),
    "agent.thoughts": ({ limit = 200 }) => w.thoughts.slice(-limit),
    "agent.approvals": () => [...approvals.values()].filter((a) => a.status === "pending"),
    "agent.approve": ({ id, allow }) => { const a = approvals.get(id); if (!a || a.status !== "pending") throw err("E_NOT_FOUND", "no pending approval " + id); a.status = allow ? "allowed" : "denied"; emit("agent.approval", a); w.think("act", allow ? `Owner allowed: ${a.title}` : `Owner denied: ${a.title}`, [], 0.5, "chat"); return { ok: true }; },
    "skills.list": () => skills,
    "skills.get": ({ id }) => skills.find((s) => s.id === id) || null,
    "skills.toggle": ({ id, enabled }) => { const s = skills.find((x) => x.id === id); if (!s) throw err("E_NOT_FOUND", "no skill"); s.enabled = !!enabled; return s; },
    "os.report": (p) => { reported.open = p.open; reported.focused = p.focused; return { ok: true }; },
    "files.list": ({ path = "" }) => { const k = String(path).replace(/^\/+|\/+$/g, ""); if (!(k in files)) throw err("E_NOT_FOUND", "no such folder"); return { path: k, entries: files[k] }; },
    "files.read": ({ path }) => { const k = String(path).replace(/^\/+/, ""); const text = FILE_TEXT[k] ?? (k.endsWith(".csv") ? "at,symbol,side,sol,pnl_pct\n" + w.closed.slice(0, 20).map((p) => `${new Date(p.openedAt).toISOString()},${p.symbol},round,${p.sizeSol.toFixed(4)},${p.pnlPct.toFixed(1)}`).join("\n") : `# ${k}\n\n(demo file)`); return { path: k, text, truncated: false }; },

    "voice.status": voiceStatus,
    "voice.start": ({ mode }) => {
      const missing = voiceMissing();
      if (missing.length) throw err("E_NOT_READY", "Voice is not ready: " + missing.join("; "));
      if (mode === "push" || mode === "background") config.voice = { ...config.voice, mode };
      vx.held = false; vx.reply = 0; vx.n = 0;
      if (vx.state === "off") { vx.echoCancel = config.voice.echoCancel !== false; vx.stats = { utterances: 0, accepted: 0, noise: 0, echo: 0, unaddressed: 0, lastSttMs: 0, floorDb: -52 }; }
      voiceSet(config.voice.mode === "push" ? "idle" : "listening");
      voiceTimer ??= setInterval(voiceTick, 125);
      return voiceStatus();
    },
    "voice.stop": () => { if (voiceTimer) clearInterval(voiceTimer); voiceTimer = null; vx.held = false; vx.reply = 0; voiceSet("off"); return voiceStatus(); },
    "voice.say": ({ text }) => { if (!String(text ?? "").trim()) throw err("E_BAD_REQUEST", "text required"); return { ok: true }; },
    "voice.ptt": ({ down }) => {
      if (vx.state === "off") throw err("E_NOT_READY", "Voice is off.");
      if (config.voice.mode !== "push") throw err("E_BAD_REQUEST", "Push-to-talk works in push mode only.");
      if (down && !vx.held) { vx.held = true; vx.reply = 0; vx.n = 0; voiceSet("hearing", 0.4); }
      else if (!down && vx.held) { vx.held = false; if (vx.n >= 3) voiceHeard(); else { vx.stats.utterances++; vx.stats.noise++; } }
      return { ok: true };
    },
    "voice.interrupt": () => { if (vx.reply > 0) { vx.reply = 0; vx.n = 0; voiceSet(config.voice.mode === "push" ? "idle" : "listening", 0.03); } return { ok: true }; },
    "voice.voices": () => ({ default: "Samantha", voices: DEMO_VOICES }),
    "voice.models": () => DEMO_MODELS.map(([name, mb]) => ({ name, mb, installed: modelsHere.has(name), current: name === config.voice.model })),
    "voice.install": ({ model }) => voiceInstall(model),
    "telegram.status": () => {
      const running = keys.telegram && tg.running;
      const o = tgOwner();
      return { configured: keys.telegram, running, ...(keys.telegram ? { username: tg.username } : {}), ...(o ? { owner: o } : {}), chats: tg.chats.map((c) => ({ ...c, served: !!o && c.username === o })), ...(running && o ? { pairCode: tg.code } : {}) };
    },
    "telegram.owner": ({ username }) => {
      const raw = String(username ?? "").trim().replace(/^(?:https?:\/\/)?(?:t|telegram)\.me\//i, "").replace(/^@/, "").replace(/\/+$/, "");
      if (raw && !/^[a-z][a-z0-9_]{3,31}$/i.test(raw)) throw err("E_TELEGRAM", "not a Telegram username: 4 to 32 letters, digits or _, starting with a letter");
      const next = raw.toLowerCase();
      if (next !== tgOwner()) { config.telegram = { ...config.telegram, owner: next }; tg.chats = tg.chats.filter((c) => c.username === next); tg.code = pairCode(); emit("config.changed", { ns: "telegram", value: config.telegram }); emit("telegram.state", { running: keys.telegram && tg.running, username: tg.username, owner: next }); }
      return H["telegram.status"]({});
    },
    "telegram.start": () => { if (!keys.telegram) throw err("E_NO_KEY", "no Telegram bot token (telegram)"); tg.running = true; emit("telegram.state", { running: true, username: tg.username }); return { ok: true }; },
    "telegram.stop": () => { tg.running = false; emit("telegram.state", { running: false, username: tg.username }); return { ok: true }; },
    "telegram.unpair": ({ id }) => { tg.chats = tg.chats.filter((c) => c.id !== Number(id)); return { ok: true }; },
    ...extra.H,
    ...market.H,
  };

  return {
    async call(method, params) {
      const h = H[method];
      if (!h) throw err("E_NO_METHOD", "unknown method: " + method);
      await new Promise((r) => setTimeout(r, 4 + Math.random() * 10));
      return JSON.parse(JSON.stringify((await h(params ?? {})) ?? null));
    },
    status,
    stop() { clearInterval(main); clearInterval(slow); clearInterval(approvalLoop); clearTimeout(approvalFirst); if (voiceTimer) clearInterval(voiceTimer); for (const t of installTimers) clearTimeout(t); for (const t of streaming.values()) clearTimeout(t); extra.stop(); market.stop(); },
    /** Shot-only: make a specific moment happen now. */
    scene(name: string) {
      if (extra.scene(name)) return;
      if (market.scene(name)) return;
      if (name === "approval") { newApproval(); return; }
      // Voice before setup: no helper, model not downloaded, microphone never asked.
      if (name === "voice-setup") { H["voice.stop"]({}); vx.helper = false; vx.microphone = "notDetermined"; modelsHere.delete(String(config.voice.model)); emit("voice.install", { stage: "done", pct: 100 }); return; }
      if (name === "voice-denied") { H["voice.stop"]({}); vx.microphone = "denied"; emit("voice.install", { stage: "done", pct: 100 }); return; }
      // Telegram: a chat pairs (the code rotates), or there is no bot token yet.
      if (name === "telegram-noowner") { H["telegram.owner"]({ username: "" }); return; }
      if (name === "telegram-pair") { const c = { id: 5550142, name: "Demo Phone", username: tgOwner() || undefined }; tg.chats = [...tg.chats.filter((x) => x.id !== c.id), c]; tg.code = pairCode(); emit("telegram.paired", c); return; }
      if (name === "telegram-none") { keys.telegram = false; emit("sys.keys", keys); return; }
      const best = [...w.toks.values()].filter((t) => !t.dead && t.chain === w.chain && !w.heldMint(t.snap.mint)).sort((a, b) => b.snap.score - a.snap.score)[0];
      if (name === "think" || name === "trade") {
        const p = [...w.positions.values()][0];
        const mem = [...w.memories.values()].filter((m) => m.kind === "trade").at(-1);
        if (best) {
          w.setState("thinking", `weighing $${best.snap.symbol}`, 3000);
          w.think("think", `$${best.snap.symbol} looks like $${mem?.symbol ?? "?"} did: fees ${best.snap.fees.totalSol.toFixed(3)} ${w.unit} growing ${best.snap.fees.growth.toFixed(2)}x${p ? `, and $${p.symbol} is still running` : ""}`,
            [{ type: "token", id: best.snap.mint, label: "$" + best.snap.symbol }, ...(mem ? [{ type: "memory" as const, id: mem.id, label: mem.title }] : []), ...(p ? [{ type: "position" as const, id: p.id, label: "$" + p.symbol }] : [])], 0.8);
        }
        if (name === "trade" && best) setTimeout(() => {
          best.snap.score = Math.max(best.snap.score, 78);
          const d = { id: uid("dc"), at: w.now, mint: best.snap.mint, symbol: best.snap.symbol, action: "enter" as const, lane: best.snap.lane, score: best.snap.score, reasons: [`fees ${best.snap.fees.totalSol.toFixed(3)} ${w.unit} growing ${best.snap.fees.growth.toFixed(2)}x`, `${best.snap.traders.buyersM5} buyers in 5m`], signals: { fees: best.snap.fees.totalSol }, ms: 1.2 };
          (w as any).pushDecision(d);
          (w as any).enter(best, d);
        }, 400);
      }
    },
  };
}

export { SOL_USD };
