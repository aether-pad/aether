/**
 * demo/extra.ts — the demo side of cooking (launches), the vault, the phone
 * link (remote), the authenticator, the manual buy and the model provider.
 * Everything is fiction for screenshots: no key, no relay, no chain, no
 * market data source. Pairing walks through its steps on a timer, a launch goes from draft
 * to dry run, the vault has wallets and transfers, the agent proposes coins.
 */
import type {
  CookSettings, CookStatus, CopyCheck, CostPreview, ExitRule, Launch, LaunchDraft, LaunchProposal, RemoteDevice, RemoteLogEntry,
  RemoteStatus, TotpStatus, VaultTransfer, VaultWallet, XPost, LaunchDex,
} from "../../../../shared/contract.ts";
import type { World } from "./world.ts";
import { R, uid, addr, evmAddr } from "./world.ts";
import type { CVaultStatus, EvmWallet } from "../../types/desktop.ts";

type Err = (code: string, message: string) => Error;
type H = Record<string, (p: any) => unknown>;
interface Ctx { emit: (event: string, data: unknown) => void; w: World; posts: XPost[]; keys: Record<string, boolean>; config: Record<string, Record<string, unknown>>; err: Err }

const FEE = 0.000005; // one signature
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const short = (a: string) => a.slice(0, 4) + "…" + a.slice(-4);
const r4 = (x: number) => +x.toFixed(4);
const r6 = (x: number) => +x.toFixed(6);

/* ── pictures for demo posts: drawn SVG, data: URLs (the demo cannot reach the internet) ── */
const svg = (body: string) => "data:image/svg+xml;utf8," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300">${body}</svg>`);
export const ART = {
  dog: svg(`<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#7fd3ff"/><stop offset="1" stop-color="#f4e3b5"/></linearGradient></defs><rect width="400" height="300" fill="url(#g)"/><rect y="235" width="400" height="65" fill="#9aa3ad"/><ellipse cx="205" cy="160" rx="62" ry="54" fill="#b0702f"/><ellipse cx="150" cy="128" rx="22" ry="40" fill="#7a4a1c" transform="rotate(-25 150 128)"/><ellipse cx="260" cy="128" rx="22" ry="40" fill="#7a4a1c" transform="rotate(25 260 128)"/><circle cx="185" cy="150" r="8" fill="#1b1b1b"/><circle cx="226" cy="150" r="8" fill="#1b1b1b"/><ellipse cx="205" cy="178" rx="14" ry="10" fill="#1b1b1b"/><path d="M190 196q15 14 30 0" stroke="#1b1b1b" stroke-width="4" fill="none"/><rect x="120" y="222" width="170" height="12" rx="6" fill="#d9442c"/><circle cx="145" cy="242" r="9" fill="#333"/><circle cx="265" cy="242" r="9" fill="#333"/>`),
  frog: svg(`<rect width="400" height="300" fill="#183a2b"/><circle cx="330" cy="60" r="34" fill="#f6e27a"/><ellipse cx="200" cy="200" rx="120" ry="80" fill="#4fbf4a"/><circle cx="150" cy="120" r="34" fill="#4fbf4a"/><circle cx="250" cy="120" r="34" fill="#4fbf4a"/><circle cx="150" cy="118" r="16" fill="#fff"/><circle cx="250" cy="118" r="16" fill="#fff"/><circle cx="154" cy="120" r="8" fill="#111"/><circle cx="246" cy="120" r="8" fill="#111"/><path d="M140 210q60 40 120 0" stroke="#1d5e1b" stroke-width="7" fill="none"/><rect x="160" y="60" width="80" height="26" fill="#c9a227"/><path d="M160 60l14-22 12 22 14-26 14 26 12-22 14 22z" fill="#c9a227"/>`),
  moon: svg(`<rect width="400" height="300" fill="#0b1026"/><circle cx="60" cy="50" r="2" fill="#fff"/><circle cx="330" cy="40" r="2" fill="#fff"/><circle cx="280" cy="90" r="1.5" fill="#fff"/><circle cx="110" cy="110" r="1.5" fill="#fff"/><circle cx="200" cy="330" r="190" fill="#c9ccd4"/><circle cx="120" cy="200" r="16" fill="#aeb2bb"/><circle cx="290" cy="220" r="22" fill="#aeb2bb"/><rect x="170" y="150" width="70" height="30" rx="6" fill="#e9eef5"/><rect x="190" y="132" width="10" height="20" fill="#e9eef5"/><circle cx="180" cy="186" r="11" fill="#444"/><circle cx="230" cy="186" r="11" fill="#444"/><circle cx="195" cy="128" r="9" fill="#ff5a3c"/>`),
  chart: svg(`<rect width="400" height="300" fill="#10151b"/><path d="M20 260L90 230 140 240 190 180 240 190 290 110 340 70 380 40" stroke="#35e08a" stroke-width="8" fill="none" stroke-linejoin="round"/><path d="M330 40l50 0 0 50" stroke="#35e08a" stroke-width="8" fill="none"/><text x="24" y="60" font-family="sans-serif" font-size="40" font-weight="700" fill="#e3e9ef">PIZZA</text><circle cx="110" cy="140" r="40" fill="#f2b84b"/><circle cx="96" cy="130" r="7" fill="#c0392b"/><circle cx="122" cy="150" r="7" fill="#c0392b"/><circle cx="115" cy="122" r="6" fill="#c0392b"/>`),
};

/** Posts the agent and the owner can make a coin from (fixed ids so captures can open them). */
export function storyPosts(now = Date.now()): XPost[] {
  return [
    { id: "x_story_biscuit", at: now - 70_000, handle: "skatedog_daily", name: "Skate Dog Daily", text: "Biscuit just landed his first kickflip and the whole park lost it. Full clip on the site 🛹 biscuitskates.com", url: "https://x.com/skatedog_daily/status/1856120044182", likes: 4210, reposts: 655, followers: 88_400, mints: [], cashtags: [], watch: "chartwatcher", media: [ART.dog], links: ["https://biscuitskates.com"], source: "x" },
    { id: "x_story_frog", at: now - 4 * 60_000, handle: "frogcouncil", name: "The Frog Council", text: "The Frog Council has ruled: every Friday is now Frogday. All frogs wear the crown. Join the court t.me/frogcouncil", url: "https://x.com/frogcouncil/status/1856118230771", likes: 1880, reposts: 240, followers: 23_100, mints: [], cashtags: [], watch: "four.meme ca", media: [ART.frog], links: ["https://t.me/frogcouncil"], source: "xai" },
    { id: "x_story_moon", at: now - 9 * 60_000, handle: "spacewatchers", name: "Space Watchers", text: "An intern named the new lunar test rover Moony McMoonface during a naming poll and the team says they are keeping it", url: "https://x.com/spacewatchers/status/1856112087312", likes: 9120, reposts: 1990, followers: 412_000, mints: [], cashtags: [], watch: "solsleuth", media: [ART.moon], links: [], source: "xai" },
    { id: "x_story_pizza", at: now - 15 * 60_000, handle: "agentwatch", name: "Agent Watch", text: "Someone gave an AI agent a company card and a single instruction, keep the office happy. Three hours later it had ordered 412 pizzas, booked a mariachi band and opened a support ticket asking for a bigger oven. The vendor is now offering it a loyalty card. Write-up here agentwatch.news/pizza-agent", url: "https://x.com/agentwatch/status/1856101998412", likes: 15_400, reposts: 3100, followers: 160_000, mints: [], cashtags: [], watch: "chartwatcher", media: [ART.chart], links: ["https://agentwatch.news/pizza-agent"], source: "x" },
  ];
}
const STORY_NAMES: Record<string, [string, string, string]> = {
  x_story_biscuit: ["Biscuit", "BISCUIT", "The dog in the clip is called Biscuit; the name is short and already the post's subject."],
  x_story_frog: ["Frogday", "FROGDAY", "The post's main idea is the new holiday, not the council; one word that people will repeat."],
  x_story_moon: ["Moony McMoonface", "MOONY", "The rover's new name is the joke; MOONY is the short form people will type."],
  x_story_pizza: ["Pizza Agent", "PIZZAI", "The story is the agent that ordered 412 pizzas; PIZZAI joins pizza and AI in six letters."],
};

const WORDS = ["orbit", "maple", "guitar", "shadow", "velvet", "harbor", "canyon", "lizard", "pepper", "silent", "window", "rocket", "forest", "tunnel", "glory", "nephew", "olive", "ranch", "sunset", "timber", "vapor", "wagon", "zebra", "cotton", "bridge", "lemon", "anchor", "pilot"];
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const pairCode = () => { const A = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; let s = ""; for (let i = 0; i < 8; i++) s += A[R.int(0, A.length - 1)]; return s.slice(0, 4) + "-" + s.slice(4); };

export function createExtra({ emit, w, posts, keys, config, err }: Ctx) {
  const now = () => Date.now();
  const timers = new Set<NodeJS.Timeout>();
  const later = (ms: number, fn: () => void) => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); };

  /* ───────────── vault ───────────── */
  const wallet = (role: VaultWallet["role"], index: number, label: string, sol: number, active = true): VaultWallet => ({ address: addr(44), role, index, label, active, sol, balanceAt: now() - 40_000 });
  const vault: CVaultStatus = {
    ready: true, seedBackedUp: false, armed: false,
    vault: wallet("vault", 0, "Vault", 2.412),
    gmgn: wallet("gmgn", -1, "Trading wallet", 0.8235),
    wallets: [wallet("bundle", 1, "Bundle 1", 0.1203), wallet("bundle", 2, "Bundle 2", 0.1188), wallet("bundle", 3, "Bundle 3", 0.0951), wallet("bundle", 4, "Spare", 0.0021, false)],
    agent: { authority: false, dailySol: 0.5, usedTodaySol: 0 },
    rpc: "public", exercised: false, maxWallets: 20,
  };
  config.trench = { ...config.trench, liveWallet: vault.gmgn!.address };
  // the BNB Chain wallet from the same recovery phrase (m/44'/60'/0'/0/0): receive and hold only
  const evm: EvmWallet = { address: evmAddr(), chain: "bsc", bnb: 0.0412, balanceAt: now() - 90_000 };
  vault.evm = evm;
  const evmOut = () => ({ ...evm, explorer: "https://bscscan.com/address/" + evm.address, canSend: false });
  const seedWords = Array.from({ length: 12 }, () => R.pick(WORDS));
  const transfers: VaultTransfer[] = [];
  const allWallets = () => [vault.vault, ...vault.wallets, ...(vault.gmgn ? [vault.gmgn] : [])];
  const find = (a: string) => allWallets().find((x) => x.address === a);
  const vstat = () => { emit("vault.status", vault); return vault; };
  {
    const t0 = now() - 26 * 3600_000;
    const b = vault.wallets;
    const seed = (dt: number, from: VaultWallet, to: VaultWallet, sol: number, kind: VaultTransfer["kind"], by: VaultTransfer["by"] = "owner", via: VaultTransfer["via"] = "desktop"): VaultTransfer => ({ id: uid("vt"), at: t0 + dt, by, via, from: from.address, to: to.address, sol, kind, status: "dry_run" });
    transfers.push(seed(0, vault.vault, b[0], 0.12, "distribute"), seed(1000, vault.vault, b[1], 0.12, "distribute"), seed(2000, vault.vault, b[2], 0.12, "distribute"), seed(3 * 3600_000, vault.vault, vault.gmgn!, 0.5, "to_gmgn"), seed(20 * 3600_000, b[2], vault.vault, 0.025, "sweep", "agent", "agent"));
    transfers.reverse();
  }
  const kindOf = (from: VaultWallet, to: VaultWallet): VaultTransfer["kind"] => (to.role === "gmgn" ? "to_gmgn" : to.role === "vault" ? "sweep" : "fund");
  function move(fromA: string, toA: string, solIn: number | "all", kind?: VaultTransfer["kind"], outside = false): VaultTransfer {
    const from = find(fromA);
    if (!from) throw err("E_BAD_REQUEST", "That wallet is not in your vault.");
    if (from.role === "gmgn") throw err("E_FORBIDDEN", "Money cannot come out of the trading wallet through the agent. It holds no key for it.");
    const to = outside ? null : find(toA);
    if (!outside && !to) throw err("E_FORBIDDEN", "Money can only move between your vault, your bundle wallets and your trading wallet. To send it anywhere else, use Withdraw on the Mac.");
    if (to && to.address === from.address) throw err("E_BAD_REQUEST", "Pick two different wallets.");
    const max = r6(from.sol - FEE);
    const sol = solIn === "all" ? max : Number(solIn);
    if (!Number.isFinite(sol) || sol <= 0) throw err("E_BAD_REQUEST", solIn === "all" ? `${from.label} is empty.` : "Type an amount above 0.");
    if (sol > max + 1e-9) throw err("E_BAD_REQUEST", `${from.label} has ${from.sol.toFixed(4)} SOL. The most you can send is ${Math.max(0, max).toFixed(4)} SOL after the network fee.`);
    const t: VaultTransfer = { id: uid("vt"), at: now(), by: "owner", via: "desktop", from: from.address, to: toA, sol: r6(sol), kind: kind ?? (outside ? "withdraw" : kindOf(from, to!)), status: vault.armed ? "sent" : "dry_run" };
    transfers.unshift(t);
    emit("vault.transfer", t);
    if (vault.armed) {
      from.sol = r6(from.sol - sol - FEE); from.balanceAt = now();
      if (to) { to.sol = r6(to.sol + sol); to.balanceAt = now(); }
      t.sig = addr(88);
      later(1400, () => { t.status = "confirmed"; vault.exercised = true; emit("vault.transfer", t); vstat(); });
    }
    return t;
  }

  /* ───────────── cooking ───────────── */
  const cook: CookSettings = {
    enabled: true, armed: false, agentLaunch: "ask", dex: "pump", buySol: 0.5, slippagePct: 0, priorityFeeSol: 0.0005, tipSol: 0.0002, antiMev: true,
    description: "post", defaults: { website: "", telegram: "" },
    exit: [{ type: "take_profit", pct: 100, sellPct: 50 }, { type: "stop", pct: 40, sellPct: 100 }, { type: "delay", delaySec: 1800, sellPct: 100 }],
    budgets: { launchesPerDay: 3, solPerDay: 2, maxBuySol: 1 },
    x: { watches: ["chartwatcher", "solsleuth"], minFollowers: 5000, minLikes: 200, requireImage: true, keywords: [], blockWords: ["rug", "scam", "presale"], cooldownMin: 30, maxAgeMin: 10 },
    bundle: { route: "none", buySolEach: 0.1, snipe: false, gmgnWallets: [] },
    copyCheck: { enabled: true, blockAbove: 3 },
  };
  const exercised = { gmgn: false, seedBundle: false };
  const DEXES: CookStatus["dexes"] = [{ id: "pump", name: "Pump.fun" }, { id: "bonk", name: "Bonk" }, { id: "bags", name: "BAGS" }];
  const drafts = new Map<string, LaunchDraft>();
  const launches: Launch[] = [];
  const proposals = new Map<string, LaunchProposal>();
  const gmgnAddr = () => vault.gmgn?.address ?? "";
  const todayStart = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const today = () => {
    const xs = launches.filter((l) => l.at >= todayStart() && !l.dryRun && l.status !== "failed");
    const sol = r4(xs.reduce((s, l) => s + l.cost.totalSol, 0));
    return { launches: xs.length, sol, launchesLeft: Math.max(0, cook.budgets.launchesPerDay - xs.length), solLeft: r4(Math.max(0, cook.budgets.solPerDay - sol)) };
  };
  const missing = () => {
    const m: string[] = [];
    if (!cook.enabled) m.push("Cooking is off. Turn it on to launch coins.");
    if (!keys.gmgn || !keys.gmgn_private) m.push("Add both Solana keys in the Keys app: the data key and the trading key.");
    if (!gmgnAddr()) m.push("Set your trading wallet address on the Mac (Vault app).");
    if (!cook.exit.length) m.push("Add an exit plan in the launch settings. The agent cannot launch without one.");
    if (!keys.anthropic && !keys.openrouter) m.push("Add a model key so names and tickers can be suggested. You can still type them yourself.");
    return m;
  };
  const cookStatus = (): CookStatus => ({
    enabled: cook.enabled, armed: cook.armed, agentLaunch: cook.agentLaunch, dexes: DEXES, wallet: gmgnAddr(),
    ready: { gmgnKeys: !!(keys.gmgn && keys.gmgn_private), wallet: !!gmgnAddr(), exitPlan: cook.exit.length > 0, model: !!(keys.anthropic || keys.openrouter), missing: missing() },
    today: today(), proposals: [...proposals.values()].filter((p) => p.status === "pending").length, exercised: { ...exercised },
  });
  const cstat = () => { const s = cookStatus(); emit("cook.status", s); return s; };

  function copyCheck(symbol = "", name = "", url = ""): CopyCheck {
    let h = 7;
    for (const c of (symbol || name || url).toUpperCase()) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    const count = symbol === "FROGDAY" ? 1 : symbol === "BISCUIT" ? 2 : h % 3 === 0 ? 1 : 0;
    const examples = Array.from({ length: count }, (_, i) => ({ mint: addr(40) + "pump", symbol: symbol || "COPY", name: (name || symbol) + (i ? " " + (i + 1) : ""), createdAt: now() - (12 + i * 7) * 60_000, mcapUsd: Math.round(R.range(4000, 26000)) }));
    return { count, firstAt: examples.at(-1)?.createdAt, firstMint: examples.at(-1)?.mint, examples, checkedAt: now(), source: "market data (demo)" };
  }
  function bundleFor(route: CookSettings["bundle"]["route"]): LaunchDraft["bundle"] {
    const wallets = route === "seed" ? vault.wallets.filter((x) => x.active).map((x) => x.address) : route === "gmgn" ? cook.bundle.gmgnWallets.slice() : [];
    return { route, wallets, buySolEach: cook.bundle.buySolEach, snipe: cook.bundle.snipe };
  }
  function namesFor(p: XPost): [string, string, string] {
    if (STORY_NAMES[p.id]) return STORY_NAMES[p.id];
    if (p.cashtags[0]) { const s = p.cashtags[0].replace("$", "").toUpperCase().slice(0, 10); return [s.charAt(0) + s.slice(1).toLowerCase(), s, `The post already names the ticker ${p.cashtags[0]}.`]; }
    const word = (p.text.match(/\b[A-Z][a-z]{3,}\b/g) ?? [p.handle])[0];
    return [word.slice(0, 32), word.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 10), `The most distinctive word in the post is ${word}.`];
  }
  function newDraft(by: LaunchDraft["by"], p?: XPost): LaunchDraft {
    const [name, symbol, why] = p ? namesFor(p) : ["", "", undefined];
    const site = p?.links?.find((l) => !/^https:\/\/t\.me\//.test(l));
    const tg = p?.links?.find((l) => /^https:\/\/t\.me\//.test(l));
    const d: LaunchDraft = {
      id: uid("dr"), at: now(), by, post: p ? { id: p.id, handle: p.handle, url: p.url ?? "", text: p.text } : undefined,
      name, symbol, description: p && cook.description === "post" ? p.text.replace(/\s*\S+\.(com|news|xyz|fun)\S*\s*$/i, "").slice(0, 280) : p && cook.description === "model" ? `${name}: ${p.text.slice(0, 90)}` : "",
      image: p?.media?.[0] ? { url: p.media[0], mime: "image/png" } : undefined,
      twitter: p?.url, website: site ?? (cook.defaults.website || undefined), telegram: tg ?? (cook.defaults.telegram || undefined),
      dex: cook.dex, buySol: cook.buySol, exit: cook.exit.map((x) => ({ ...x })), bundle: bundleFor(cook.bundle.route), why,
      copies: p ? copyCheck(symbol, name, p.url) : undefined, status: "draft",
    };
    drafts.set(d.id, d);
    return d;
  }
  function cost(d: Pick<LaunchDraft, "buySol" | "bundle" | "dex">): CostPreview {
    const n = d.bundle.route === "none" ? 0 : d.bundle.wallets.length;
    const bundleSol = r4(n * d.bundle.buySolEach);
    const launchFee = d.dex === "pump" ? 0.02 : d.dex === "bonk" ? 0.025 : 0.03;
    const feesSol = r4(launchFee + (1 + n) * (cook.priorityFeeSol + FEE) + (d.bundle.route === "seed" ? 0.001 * Math.ceil((n + 1) / 5) : cook.tipSol));
    const totalSol = r4(d.buySol + bundleSol + feesSol);
    const walletSol = d.bundle.route === "seed" ? r4(vault.vault.sol + vault.wallets.filter((x) => d.bundle.wallets.includes(x.address)).reduce((s, x) => s + x.sol, 0)) : vault.gmgn?.sol;
    return { buySol: d.buySol, bundleSol, feesSol, totalSol, walletSol, enough: walletSol === undefined ? undefined : walletSol >= totalSol };
  }
  const exitWords = (xs: ExitRule[]) => xs.map((r) => (r.type === "take_profit" ? `sell ${r.sellPct}% at +${r.pct}%` : r.type === "stop" ? `sell ${r.sellPct}% at −${Math.abs(r.pct ?? 0)}%` : `sell ${r.sellPct}% after ${Math.round((r.delaySec ?? 0) / 60)} min`)).join(", ") || "none";
  function previewFor(d: LaunchDraft, c: CostPreview): string {
    if (d.bundle.route === "seed") {
      const ws = d.bundle.wallets;
      const lines = [
        `Route: your vault wallets through PumpPortal and a Jito bundle (Pump.fun only)`,
        `Creator: vault wallet ${short(vault.vault.address)}`,
        `Bundle 1: create "${d.name}" ($${d.symbol}) with a first buy of ${d.buySol} SOL` + (ws.length ? `, then buys from ${Math.min(4, ws.length)} bundle wallet${ws.length === 1 ? "" : "s"} at ${d.bundle.buySolEach} SOL each` : ""),
        ...(ws.length > 4 ? [`Bundle 2: buys from ${ws.length - 4} more wallet${ws.length - 4 === 1 ? "" : "s"} right after (a Jito bundle holds 5 transactions)`] : []),
        ...ws.map((a, i) => `  wallet ${i + 1}  ${short(a)}  buy ${d.bundle.buySolEach} SOL`),
        `Exit plan: ${exitWords(d.exit)}`,
        `Total about ${c.totalSol} SOL`,
      ];
      return lines.join("\n");
    }
    const args = [
      "launch create --chain sol", `--dex ${d.dex}`, `--from ${short(gmgnAddr() || "(no trading wallet)")}`, `--name "${d.name}"`, `--symbol ${d.symbol}`, `--buy-amt ${d.buySol}`,
      d.image ? `--image <picture, ${d.image.url ? "from the post" : "your file"}>` : "", d.twitter ? `--twitter ${d.twitter}` : "", d.website ? `--website ${d.website}` : "", d.telegram ? `--telegram ${d.telegram}` : "",
      d.bundle.route === "gmgn" && d.bundle.wallets.length ? `--buy-wallets ${d.bundle.wallets.map(short).join(",")} --buy-wallet-amt ${d.bundle.buySolEach}` : "",
      cook.slippagePct ? `--slippage ${cook.slippagePct}` : "", `--priority-fee ${cook.priorityFeeSol}`, cook.antiMev ? "--anti-mev" : "",
    ].filter(Boolean);
    return args.join(" \\\n  ") + `\nExit plan: ${exitWords(d.exit)}\nTotal about ${c.totalSol} SOL`;
  }
  function launchDraft(d: LaunchDraft, by: Launch["by"], via: Launch["via"]): Launch {
    if (!cook.enabled) throw err("E_DISARMED", "Cooking is off. Turn it on at the top of the Launch app.");
    if (!d.name.trim() || !d.symbol.trim()) throw err("E_CONFIG", "A launch needs a name and a ticker.");
    if (!d.image) throw err("E_CONFIG", "A launch needs a picture. Add one to the form.");
    if (by === "agent" && !d.exit.length) throw err("E_CONFIG", "The agent cannot launch without an exit plan.");
    if (d.buySol > cook.budgets.maxBuySol) throw err("E_LIMIT", `The first buy is above your limit of ${cook.budgets.maxBuySol} SOL per launch.`);
    const c = cost(d);
    const t = today();
    if (cook.armed && t.launchesLeft <= 0) throw err("E_LIMIT", `That is ${cook.budgets.launchesPerDay} launches today, your daily limit.`);
    if (cook.armed && c.totalSol > t.solLeft) throw err("E_LIMIT", `This launch costs about ${c.totalSol} SOL and only ${t.solLeft} SOL of today's budget is left.`);
    const dry = !cook.armed;
    const l: Launch = {
      id: uid("ln"), at: now(), by, via, dryRun: dry, status: dry ? "dry_run" : "pending", dex: d.dex, name: d.name, symbol: d.symbol, post: d.post,
      image: d.image?.url, wallet: d.bundle.route === "seed" ? vault.vault.address : gmgnAddr(), bundle: { route: d.bundle.route, wallets: d.bundle.wallets.slice(), buySolEach: d.bundle.buySolEach },
      exit: d.exit.map((x) => ({ ...x })), cost: c,
      ledger: { spentSol: dry ? 0 : c.totalSol, soldSol: 0, creatorFeesSol: 0, unclaimedFeesSol: 0, heldSol: dry ? 0 : r4(c.buySol + c.bundleSol), pnlSol: dry ? 0 : r4(-c.feesSol), updatedAt: now() },
      preview: dry ? previewFor(d, c) + "\n\nDry run: nothing was sent." : undefined,
      mint: dry ? undefined : addr(40) + "pump",
    };
    d.status = "launched";
    emit("cook.draft", d);
    launches.unshift(l);
    emit("cook.launch", l);
    w.think("act", `${dry ? "Dry run of" : "Launching"} $${l.symbol} on ${DEXES.find((x) => x.id === l.dex)?.name}${by === "agent" ? " (my proposal, approved)" : " for the owner"}`, [{ type: "app", id: "launch", label: "Launch" }], 0.7, "system");
    if (!dry) later(2200, () => { l.status = "live"; l.sig = addr(88); if (l.bundle.route === "seed") exercised.seedBundle = true; else exercised.gmgn = true; l.ledger.updatedAt = now(); emit("cook.launch", l); cstat(); });
    cstat();
    return l;
  }
  // earlier launches: dry runs from the last two days, with the exit plan simulated on paper
  {
    const mk = (hAgo: number, by: Launch["by"], via: Launch["via"], name: string, symbol: string, dex: LaunchDex, route: Launch["bundle"]["route"], ledger: Partial<Launch["ledger"]>, extra: Partial<Launch> = {}): Launch => {
      const ws = route === "seed" ? vault.wallets.slice(0, 3).map((x) => x.address) : [];
      const c: CostPreview = { buySol: 0.5, bundleSol: r4(ws.length * 0.1), feesSol: 0.0231, totalSol: r4(0.5 + ws.length * 0.1 + 0.0231) };
      const sp = c.totalSol, sold = ledger.soldSol ?? 0, fees = ledger.creatorFeesSol ?? 0, held = ledger.heldSol ?? 0;
      return {
        id: uid("ln"), at: now() - hAgo * 3600_000, by, via, dryRun: true, status: "dry_run", dex, name, symbol, wallet: route === "seed" ? vault.vault.address : gmgnAddr(),
        bundle: { route, wallets: ws, buySolEach: 0.1 }, exit: cook.exit.map((x) => ({ ...x })), cost: c, mint: addr(40) + "pump",
        ledger: { spentSol: sp, soldSol: sold, creatorFeesSol: fees, unclaimedFeesSol: ledger.unclaimedFeesSol ?? 0, heldSol: held, pnlSol: r4(sold + fees + held - sp), updatedAt: now() - 300_000 },
        preview: `launch create --chain sol \\\n  --dex ${dex} \\\n  --from ${short(gmgnAddr())} \\\n  --name "${name}" \\\n  --symbol ${symbol} \\\n  --buy-amt 0.5\nExit plan: ${exitWords(cook.exit)}\n\nDry run: nothing was sent. The exit plan was simulated on paper.`,
        ...extra,
      };
    };
    launches.push(
      mk(1.2, "agent", "agent", "Goose Mayor", "GMAYOR", "pump", "none", { soldSol: 0.61, creatorFeesSol: 0.034, unclaimedFeesSol: 0.008, heldSol: 0.21 }, { post: { id: "x_old1", handle: "chartwatcher", url: "https://x.com/chartwatcher/status/1855", text: "a goose just got elected mayor of a tiny town in Vermont" } }),
      mk(5.5, "owner", "desktop", "Tiny Chair", "CHAIR", "bonk", "none", { soldSol: 0.22, creatorFeesSol: 0.006, heldSol: 0 }),
      mk(20, "owner", "remote", "Sleepy Otter", "SOTTER", "pump", "seed", { soldSol: 1.04, creatorFeesSol: 0.051, unclaimedFeesSol: 0.012, heldSol: 0.18 }),
      { ...mk(30, "agent", "agent", "Noodle Cat", "NOODLE", "bags", "none", {}), status: "failed", error: "The copy check found 5 coins with this ticker, above your limit of 3. Nothing was sent.", mint: undefined, preview: undefined, ledger: { spentSol: 0, soldSol: 0, creatorFeesSol: 0, unclaimedFeesSol: 0, heldSol: 0, pnlSol: 0, updatedAt: now() - 30 * 3600_000 } },
    );
  }
  function propose(p?: XPost) {
    const post = p ?? posts.find((x) => x.media?.length && ![...proposals.values()].some((q) => q.draft.post?.id === x.id) && !STORY_NAMES[x.id]) ?? posts.find((x) => x.id === "x_story_moon")!;
    const d = newDraft("agent", post);
    d.status = "proposed";
    const pr: LaunchProposal = { id: uid("pr"), at: now(), draft: d, cost: cost(d), reason: `@${post.handle} has ${Math.round((post.followers ?? 0) / 1000)}k followers and ${post.likes} likes in ${Math.max(1, Math.round((now() - post.at) / 60_000))} minutes; the picture works as a coin image and ${d.copies?.count ? `only ${d.copies.count} coin${d.copies.count === 1 ? "" : "s"} use${d.copies.count === 1 ? "s" : ""} the ticker` : "no coin uses the ticker yet"}.`, expiresAt: now() + 4 * 60_000, status: "pending" };
    proposals.set(pr.id, pr);
    emit("cook.proposal", pr);
    w.think("decide", `I would launch $${d.symbol} from @${post.handle}'s post. Asking the owner first.`, [{ type: "post", id: post.id, label: "@" + post.handle }, { type: "app", id: "launch", label: "Launch" }], 0.75, "intel");
    cstat();
    return pr;
  }

  /* ───────────── phone link and authenticator ───────────── */
  const remote: RemoteStatus = {
    enabled: false, relayUrl: "", state: "off", name: "Aether on the Mac", devices: [], sessions: 0,
    perms: { chat: true, trade: true, liveTrade: false, cook: false, vault: false, approve: false },
    otp: { enrolled: false, windowSec: 120, forLive: true },
    notify: { level: "private", trades: true, approvals: true, launches: true, errors: true },
  };
  const totp: TotpStatus & { secret?: string } = { enrolled: false, pending: false };
  const log: RemoteLogEntry[] = [];
  const rstat = () => { remote.sessions = remote.devices.filter((d) => d.online).length; remote.otp.enrolled = totp.enrolled; emit("remote.status", remote); return remote; };
  const addLog = (e: Omit<RemoteLogEntry, "id" | "at">) => { const x: RemoteLogEntry = { id: uid("rl"), at: now(), ...e }; log.unshift(x); if (log.length > 200) log.pop(); emit("remote.action", x); return x; };
  let otpNeededSent = false;
  function connect() {
    remote.state = "connecting"; delete remote.lastError; rstat();
    later(1300, () => { if (!remote.enabled) return; remote.state = "online"; remote.agentId = remote.agentId ?? "ag_" + uid("x").slice(2); rstat(); });
  }
  function pairStart() {
    remote.pairing = { code: pairCode(), expiresAt: now() + 5 * 60_000 };
    rstat();
    const code = remote.pairing.code;
    later(7000, () => {
      if (remote.pairing?.code !== code) return;
      const sas = String(R.int(0, 999_999)).padStart(6, "0");
      remote.pairing.request = { id: uid("rq"), account: remote.owner ?? "owner@example.com", deviceName: "iPhone 16 Pro (Safari)", sas: sas.slice(0, 3) + " " + sas.slice(3) };
      rstat();
    });
  }
  function addDevice(name: string, account: string, ago = 0): RemoteDevice {
    const d: RemoteDevice = { id: "dv_" + uid("x").slice(2), name, account, addedAt: now() - ago, lastSeenAt: now() - Math.min(ago, 20_000), online: true };
    remote.devices.push(d);
    remote.owner = account;
    return d;
  }
  const PHONE_ACTS: Omit<RemoteLogEntry, "id" | "at" | "device">[] = [
    { method: "chat.send", summary: "Asked: how are the open positions?", ok: true, otp: false },
    { method: "trench.stop", summary: "Stopped the trader", ok: true, otp: false },
    { method: "trench.start", summary: "Started the trader (balanced)", ok: true, otp: false },
    { method: "cook.draft", summary: "Started a launch from @frogcouncil's post", ok: false, code: "E_PERM", otp: false },
    { method: "trade.close", summary: "Closed half of $OTTER on paper", ok: true, otp: false },
    { method: "vault.wallet.set", summary: "Turned Bundle 3 off", ok: false, code: "E_OTP_REQUIRED", otp: false },
    { method: "agent.approve", summary: "Approved: list the exports folder", ok: false, code: "E_PERM", otp: false },
  ];
  let actIdx = 0;
  function remoteSeedPaired() {
    if (!remote.enabled) { remote.enabled = true; remote.relayUrl = remote.relayUrl || "https://aether-app.xyz"; remote.state = "online"; remote.agentId = "ag_7hq2k9"; }
    if (!remote.devices.length) {
      const a = addDevice("iPhone 16 Pro (Safari)", "owner@example.com", 2 * 86_400_000);
      const b = addDevice("iPad (Home screen)", "owner@example.com", 6 * 86_400_000);
      b.online = false; b.lastSeenAt = now() - 3 * 3600_000;
      for (let i = 0; i < 5; i++) { const e = PHONE_ACTS[i]; log.unshift({ id: uid("rl"), at: now() - (50 - i * 9) * 60_000, device: a.name, ...e }); }
      log.sort((x, y) => y.at - x.at);
    }
    delete remote.pairing;
    rstat();
  }

  /* ───────────── loop ───────────── */
  const loop = setInterval(() => {
    const t = now();
    if (remote.pairing && t > remote.pairing.expiresAt) { delete remote.pairing; rstat(); }
    for (const p of proposals.values()) if (p.status === "pending" && t > p.expiresAt) { p.status = "expired"; p.draft.status = "discarded"; emit("cook.proposal", p); cstat(); }
    if (cook.enabled && cook.agentLaunch !== "off" && ![...proposals.values()].some((p) => p.status === "pending") && R.chance(1 / 120)) propose();
    const on = remote.devices.find((d) => d.online);
    if (remote.state === "online" && on) {
      on.lastSeenAt = t;
      if (R.chance(1 / 30)) { const e = PHONE_ACTS[actIdx++ % PHONE_ACTS.length]; addLog({ device: on.name, ...e }); }
      if (!otpNeededSent && !totp.enrolled && remote.perms.vault && t - on.addedAt > 30_000) {
        otpNeededSent = true;
        addLog({ device: on.name, method: "vault.distribute", summary: "Fund the active bundle wallets, 0.1 SOL each", ok: false, code: "E_OTP_SETUP", otp: false });
        emit("remote.otp.needed", { device: on.name, method: "vault.distribute" });
      }
    }
  }, 1000);
  later(14_000, () => { if (cook.agentLaunch !== "off" && ![...proposals.values()].some((p) => p.status === "pending")) propose(); });

  /* ───────────── RPC ───────────── */
  const needDraft = (id: string) => { const d = drafts.get(id); if (!d || d.status === "discarded" || d.status === "launched") throw err("E_NOT_FOUND", "That launch form is gone. Start a new one."); return d; };
  const needLaunch = (id: string) => { const l = launches.find((x) => x.id === id); if (!l) throw err("E_NOT_FOUND", "No such launch."); return l; };
  const checkUrl = (v: unknown, what: string) => { const s = String(v ?? "").trim(); if (!s) return undefined; if (!/^https:\/\/[^\s]{3,300}$/.test(s)) throw err("E_BAD_REQUEST", `The ${what} must be a full https:// link.`); return s; };
  const okRule = (r: ExitRule) => ["delay", "take_profit", "stop"].includes(r.type) && r.sellPct > 0 && r.sellPct <= 100 && (r.type === "delay" ? (r.delaySec ?? 0) >= 60 : (r.pct ?? 0) > 0);

  const H: H = {
    "llm.status": () => ({ available: !!(keys.anthropic || keys.openrouter), provider: config.llm.provider === "openrouter" && keys.openrouter ? "openrouter" : keys.anthropic ? "anthropic" : keys.openrouter ? "openrouter" : "none", providers: { anthropic: !!keys.anthropic, openrouter: !!keys.openrouter, xai: !!keys.xai }, models: { chat: config.models.chat, fast: config.models.fast }, usage: { calls: 214, failed: 2, inputTokens: 812_330, outputTokens: 96_120, cacheReadTokens: 402_000, lastError: null, lastAt: now() - 40_000 } }),
    "llm.test": () => ({ ok: !!(keys.anthropic || keys.openrouter), ms: 840, reply: keys.anthropic || keys.openrouter ? "ok" : null, ...(keys.anthropic || keys.openrouter ? {} : { error: "No model key is set." }) }),

    "trade.buy": ({ mint, sol }) => {
      const n = Number(sol);
      const m = String(mint ?? "");
      const isEvm = /^0x[0-9a-f]{40}$/.test(m);
      if (!B58.test(m) && !m.endsWith("pump") && !isEvm) throw err("E_BAD_REQUEST", "That is not a coin address.");
      if ((isEvm ? "bsc" : "sol") !== w.chain) throw err("E_BAD_REQUEST", `That coin is on ${isEvm ? "BNB Chain" : "Solana"} and the agent trades on ${w.chain === "bsc" ? "BNB Chain" : "Solana"}. The other chain is watch only.`);
      if (!Number.isFinite(n) || n <= 0) throw err("E_BAD_REQUEST", "Type an amount above 0.");
      if (w.pf.mode === "live") {
        const cap = Number(config.trench.liveMaxSol ?? 0.5);
        if (n > cap) throw err("E_LIMIT", `Live buys are capped at ${cap} SOL. Change the cap in Settings.`);
      } else if (n > w.pf.cashSol) throw err("E_LIMIT", `The paper account has ${w.pf.cashSol.toFixed(3)} ${w.unit}.`);
      const p = w.buyManual(String(mint), n);
      if (!p) throw err("E_NO_MARKET", "That coin is no longer trading in the feed.");
      emit("portfolio.update", w.pf);
      return p;
    },

    /* cook */
    "cook.status": () => cookStatus(),
    "cook.settings.get": () => cook,
    "cook.settings.set": ({ patch = {} }) => {
      if ("armed" in patch) throw err("E_FORBIDDEN", "Real launches are turned on with the Arm button, not in settings.");
      const p = patch as Partial<CookSettings>;
      if (p.dex && !DEXES.some((d) => d.id === p.dex)) throw err("E_BAD_REQUEST", "Unknown launchpad.");
      if (p.exit && !p.exit.every(okRule)) throw err("E_BAD_REQUEST", "Each exit rule needs a sell share from 1 to 100%, and a level above 0 (or at least one minute).");
      for (const k of ["buySol", "slippagePct", "priorityFeeSol", "tipSol"] as const) if (k in p && !(Number(p[k]) >= 0 && Number(p[k]) <= 100)) throw err("E_BAD_REQUEST", "Amounts must be numbers from 0.");
      if (p.bundle?.gmgnWallets?.some((a) => !B58.test(a))) throw err("E_BAD_REQUEST", "One of the trading wallet addresses is not a Solana address.");
      Object.assign(cook, { ...p, defaults: { ...cook.defaults, ...(p.defaults ?? {}) }, budgets: { ...cook.budgets, ...(p.budgets ?? {}) }, x: { ...cook.x, ...(p.x ?? {}) }, bundle: { ...cook.bundle, ...(p.bundle ?? {}) }, copyCheck: { ...cook.copyCheck, ...(p.copyCheck ?? {}) } });
      cstat();
      return cook;
    },
    "cook.arm": ({ on, confirm }) => {
      if (on) {
        if (confirm !== "ARM LAUNCH") throw err("E_BAD_REQUEST", "Type ARM LAUNCH exactly to turn on real launches.");
        const m = missing().filter((x) => !x.startsWith("a model"));
        if (m.length) throw err("E_CONFIG", "Real launches need " + m.join(" and ") + ".");
        cook.armed = true;
      } else cook.armed = false;
      return cstat();
    },
    "cook.draft": ({ postId, text, url, by = "owner" }) => {
      let p = postId ? posts.find((x) => x.id === postId) : undefined;
      if (postId && !p) throw err("E_NOT_FOUND", "That post is no longer in the feed.");
      if (!p && (text || url)) p = { id: uid("x"), at: now(), handle: "you", text: String(text ?? ""), url: url ? String(url) : undefined, mints: [], cashtags: [] };
      const d = newDraft(by === "agent" ? "agent" : "owner", p);
      emit("cook.draft", d);
      return d;
    },
    "cook.draft.get": ({ id }) => drafts.get(id) ?? null,
    "cook.draft.update": ({ id, patch = {} }) => {
      const d = needDraft(id);
      const p = { ...patch } as Partial<LaunchDraft>;
      if ("name" in p) { p.name = String(p.name ?? "").replace(/[\u0000-\u001f]/g, "").slice(0, 32); }
      if ("symbol" in p) { const s = String(p.symbol ?? "").replace(/^\$/, "").toUpperCase(); if (s && !/^[A-Z0-9]{1,10}$/.test(s)) throw err("E_BAD_REQUEST", "A ticker is 1 to 10 letters or digits."); p.symbol = s; }
      for (const [k, what] of [["twitter", "X link"], ["website", "website"], ["telegram", "Telegram link"]] as const) if (k in p) p[k] = checkUrl(p[k], what);
      if ("buySol" in p && !(Number(p.buySol) >= 0)) throw err("E_BAD_REQUEST", "The first buy must be a number.");
      if ("exit" in p && !(p.exit ?? []).every(okRule)) throw err("E_BAD_REQUEST", "Each exit rule needs a sell share from 1 to 100%, and a level above 0 (or at least one minute).");
      if (p.bundle?.wallets?.some((a) => !B58.test(a))) throw err("E_BAD_REQUEST", "A bundle wallet address is not valid.");
      Object.assign(d, p);
      if ("symbol" in p || "name" in p) d.copies = copyCheck(d.symbol, d.name, d.post?.url);
      emit("cook.draft", d);
      return d;
    },
    "cook.draft.image": ({ id, base64, mime, url }) => {
      const d = needDraft(id);
      if (base64) {
        if (!["image/png", "image/jpeg", "image/gif", "image/webp"].includes(String(mime))) throw err("E_BAD_REQUEST", "Use a PNG, JPEG, GIF or WebP picture.");
        const bytes = Math.floor(String(base64).length * 0.75);
        if (bytes > 2 * 1024 * 1024) throw err("E_BAD_REQUEST", "That picture is over 2 MB. Pick a smaller one.");
        d.image = { path: `cook/images/${d.id}.${String(mime).split("/")[1]}`, mime: String(mime), bytes };
      } else if (url) d.image = { url: checkUrl(url, "picture link"), mime: "image/png" };
      else d.image = undefined;
      emit("cook.draft", d);
      return d;
    },
    "cook.draft.discard": ({ id }) => { const d = drafts.get(id); if (d) { d.status = "discarded"; emit("cook.draft", d); } return { ok: true }; },
    "cook.drafts": ({ limit = 20 }) => [...drafts.values()].filter((d) => d.status === "draft").sort((a, b) => b.at - a.at).slice(0, limit),
    "cook.check": ({ symbol, name, url }) => copyCheck(symbol, name, url),
    "cook.cost": ({ id }) => cost(needDraft(id)),
    "cook.launch": ({ id }) => launchDraft(needDraft(id), "owner", "desktop"),
    "cook.launches": ({ limit = 50, offset = 0 }) => launches.slice(offset, offset + limit),
    "cook.get": ({ id }) => launches.find((x) => x.id === id) ?? null,
    "cook.refresh": ({ id }) => {
      const xs = id ? [needLaunch(id)] : launches.slice(0, 10);
      for (const l of xs) if (l.status !== "failed") { if (l.ledger.heldSol > 0) l.ledger.heldSol = r4(l.ledger.heldSol * R.range(0.85, 1.25)); l.ledger.unclaimedFeesSol = r4(l.ledger.unclaimedFeesSol + R.range(0, 0.004)); l.ledger.pnlSol = r4(l.ledger.soldSol + l.ledger.creatorFeesSol + l.ledger.heldSol - l.ledger.spentSol); l.ledger.updatedAt = now(); emit("cook.launch", l); }
      return xs;
    },
    "cook.claim": ({ id }) => {
      const l = needLaunch(id);
      if (l.status === "failed") throw err("E_BAD_REQUEST", "This launch never happened, so it has no fees.");
      if (l.ledger.unclaimedFeesSol <= 0) throw err("E_BAD_REQUEST", "There are no fees to claim right now.");
      l.ledger.creatorFeesSol = r4(l.ledger.creatorFeesSol + l.ledger.unclaimedFeesSol); l.ledger.unclaimedFeesSol = 0;
      l.ledger.pnlSol = r4(l.ledger.soldSol + l.ledger.creatorFeesSol + l.ledger.heldSol - l.ledger.spentSol); l.ledger.updatedAt = now();
      if (l.dryRun) l.preview = (l.preview ?? "") + "\nClaim fees: dry run, nothing was sent.";
      emit("cook.launch", l);
      return l;
    },
    "cook.sweep": ({ id }) => {
      const l = needLaunch(id);
      if (l.bundle.route !== "seed" || !l.bundle.wallets.length) throw err("E_BAD_REQUEST", "This launch did not use your vault wallets, so there is nothing to sweep.");
      l.ledger.soldSol = r4(l.ledger.soldSol + l.ledger.heldSol); l.ledger.heldSol = 0;
      l.ledger.pnlSol = r4(l.ledger.soldSol + l.ledger.creatorFeesSol + l.ledger.heldSol - l.ledger.spentSol); l.ledger.updatedAt = now();
      if (l.dryRun) l.preview = (l.preview ?? "") + `\nSweep: sell from ${l.bundle.wallets.length} bundle wallets and send the SOL back to the vault. Dry run, nothing was sent.`;
      emit("cook.launch", l);
      return l;
    },
    "cook.proposals": ({ status = "pending" }) => [...proposals.values()].filter((p) => status === "all" || p.status === status).sort((a, b) => b.at - a.at),
    "cook.decide": ({ id, approve }) => {
      const p = proposals.get(id);
      if (!p || p.status !== "pending") throw err("E_NOT_FOUND", "That proposal was already answered or has expired.");
      if (approve) { launchDraft(p.draft, "agent", "agent"); p.status = "approved"; }
      else { p.status = "skipped"; p.draft.status = "discarded"; w.think("observe", `The owner skipped $${p.draft.symbol}. Noted.`, [], 0.4, "system"); }
      emit("cook.proposal", p);
      cstat();
      return p;
    },
    "cook.panic": () => {
      cook.enabled = false; cook.agentLaunch = "off";
      for (const p of proposals.values()) if (p.status === "pending") { p.status = "expired"; emit("cook.proposal", p); }
      w.running = false; emit("trench.status", w.status());
      let closed = 0;
      for (const p of [...w.positions.values()]) if (w.closeManual(p.id, 1)) closed++;
      let sold = 0;
      for (const l of launches) if (l.ledger.heldSol > 0) { l.ledger.soldSol = r4(l.ledger.soldSol + l.ledger.heldSol); l.ledger.heldSol = 0; l.ledger.pnlSol = r4(l.ledger.soldSol + l.ledger.creatorFeesSol - l.ledger.spentSol); sold++; emit("cook.launch", l); }
      w.think("warn", `Panic: cooking off, agent launching off, trader stopped, ${closed} positions closed, ${sold} launched coins sold.`, [], 1, "system");
      cstat();
      return { stopped: true, closed, sold, errors: [] };
    },

    /* vault */
    "vault.evm": ({ refresh }) => { if (refresh) { evm.balanceAt = now(); vault.evm = evm; vstat(); } return evmOut(); },
    "vault.status": ({ refresh }) => { if (refresh) for (const x of allWallets()) x.balanceAt = now(); return refresh ? vstat() : vault; },
    "vault.gmgn.set": ({ address }) => {
      const a = String(address ?? "").trim();
      if (!B58.test(a)) throw err("E_BAD_REQUEST", "That is not a Solana address. Copy it again from your trading wallet.");
      if (vault.gmgn && vault.gmgn.address === a) return vault;
      vault.gmgn = { address: a, role: "gmgn", index: -1, label: "Trading wallet", active: true, sol: 0, balanceAt: now() };
      config.trench = { ...config.trench, liveWallet: a };
      emit("config.changed", { ns: "trench", value: config.trench });
      cstat();
      return vstat();
    },
    "vault.wallet.create": ({ label, count = 1 }) => {
      const n = Math.max(1, Math.min(20, Number(count) || 1));
      if (vault.wallets.length + n > vault.maxWallets) throw err("E_LIMIT", `You can have at most ${vault.maxWallets} bundle wallets.`);
      for (let i = 0; i < n; i++) { const idx = vault.wallets.length + 1; vault.wallets.push({ ...wallet("bundle", idx, String(label ?? "").trim().slice(0, 24) || `Bundle ${idx}`, 0), balanceAt: now() }); }
      return vstat();
    },
    "vault.wallet.set": ({ address, active, label }) => {
      const x = vault.wallets.find((y) => y.address === address);
      if (!x) throw err("E_NOT_FOUND", "That bundle wallet is not in your vault.");
      if (active !== undefined) x.active = !!active;
      if (label !== undefined) { const l = String(label).trim().slice(0, 24); if (!l) throw err("E_BAD_REQUEST", "A wallet needs a name."); x.label = l; }
      return vstat();
    },
    "vault.transfer": ({ from, to, sol }) => { const t = move(String(from), String(to), sol === "all" ? "all" : Number(sol)); vstat(); return t; },
    "vault.distribute": ({ solEach, wallets }) => {
      const each = Number(solEach);
      if (!(each > 0)) throw err("E_BAD_REQUEST", "Type an amount above 0 for each wallet.");
      const ws = (wallets?.length ? vault.wallets.filter((x) => wallets.includes(x.address)) : vault.wallets.filter((x) => x.active));
      if (!ws.length) throw err("E_BAD_REQUEST", "No bundle wallet is switched on.");
      const total = r6(ws.length * (each + FEE));
      if (total > vault.vault.sol) throw err("E_BAD_REQUEST", `That needs ${total.toFixed(4)} SOL and the vault has ${vault.vault.sol.toFixed(4)} SOL.`);
      const out = ws.map((x) => move(vault.vault.address, x.address, each, "distribute"));
      vstat();
      return out;
    },
    "vault.sweep": ({ wallets }) => {
      const ws = (wallets?.length ? vault.wallets.filter((x) => wallets.includes(x.address)) : vault.wallets).filter((x) => x.sol > FEE * 2);
      if (!ws.length) throw err("E_BAD_REQUEST", "The bundle wallets are already empty.");
      const out = ws.map((x) => move(x.address, vault.vault.address, "all", "sweep"));
      vstat();
      return out;
    },
    "vault.withdraw": ({ from, to, sol, confirm }) => {
      if (confirm !== "WITHDRAW") throw err("E_BAD_REQUEST", "Type WITHDRAW exactly to send money out of the vault.");
      const a = String(to ?? "").trim();
      if (!B58.test(a)) throw err("E_BAD_REQUEST", "That is not a Solana address.");
      if (find(a)) throw err("E_BAD_REQUEST", "That address is one of your own wallets. Use a normal move instead.");
      const t = move(String(from), a, sol === "all" ? "all" : Number(sol), "withdraw", true);
      vstat();
      return t;
    },
    "vault.transfers": ({ limit = 100 }) => transfers.slice(0, limit),
    "vault.arm": ({ on, confirm }) => {
      if (on) {
        if (confirm !== "ARM VAULT") throw err("E_BAD_REQUEST", "Type ARM VAULT exactly to turn on real transfers.");
        if (!vault.seedBackedUp) throw err("E_NOT_READY", "Back up the recovery phrase first. Real transfers stay off until you have.");
        vault.armed = true;
      } else vault.armed = false;
      return vstat();
    },
    "vault.authority": ({ on, dailySol }) => {
      if (dailySol !== undefined) { const n = Number(dailySol); if (!(n >= 0 && n <= 100)) throw err("E_BAD_REQUEST", "The daily limit must be between 0 and 100 SOL."); vault.agent.dailySol = r4(n); }
      vault.agent.authority = !!on;
      return vstat();
    },
    "vault.seed.reveal": ({ confirm, code }) => {
      if (confirm !== "SHOW SEED") throw err("E_BAD_REQUEST", "Type SHOW SEED exactly to see the recovery phrase.");
      if (totp.enrolled) {
        if (!/^\d{6}$/.test(String(code ?? ""))) throw err("E_OTP_REQUIRED", "Type the six digits from your authenticator app as well.");
        if (code === "000000") throw err("E_OTP_BAD", "That code is not right. Try the newest code in your authenticator app.");
      }
      return { words: seedWords.slice() };
    },
    "vault.seed.confirm": ({ words = {} }) => {
      const entries = Object.entries(words as Record<string, string>);
      if (entries.length < 3) throw err("E_BAD_REQUEST", "Type the three words asked for.");
      for (const [i, word] of entries) {
        const n = Number(i);
        if (!(n >= 1 && n <= 12) || String(word).trim().toLowerCase() !== seedWords[n - 1]) throw err("E_BAD_REQUEST", `Word ${i} does not match. Check your written copy and try again.`);
      }
      vault.seedBackedUp = true;
      return vstat();
    },

    /* remote */
    "remote.status": () => remote,
    "remote.enable": ({ on, relayUrl, name }) => {
      if (name !== undefined) { const n = String(name).trim().slice(0, 40); if (!n) throw err("E_BAD_REQUEST", "Give the agent a name for your phone."); remote.name = n; }
      if (relayUrl !== undefined) {
        const u = String(relayUrl).trim();
        if (u && !/^https:\/\/[a-z0-9.-]+(:\d+)?(\/\S*)?$/i.test(u)) throw err("E_BAD_REQUEST", "The relay address must start with https:// and be a web address.");
        remote.relayUrl = u;
      }
      if (on && !remote.relayUrl) throw err("E_CONFIG", "Type your relay address first.");
      if (on && !remote.enabled) { remote.enabled = true; connect(); return remote; }
      if (!on && remote.enabled) { remote.enabled = false; remote.state = "off"; delete remote.pairing; for (const d of remote.devices) d.online = false; }
      return rstat();
    },
    "remote.pair.start": () => {
      if (!remote.enabled) throw err("E_NOT_READY", "Turn the phone link on first.");
      if (remote.state !== "online") throw err("E_NOT_READY", "The relay is not reachable right now. Wait until it says Online.");
      pairStart();
      return remote;
    },
    "remote.pair.cancel": () => { delete remote.pairing; return rstat(); },
    "remote.pair.confirm": ({ id, allow }) => {
      const rq = remote.pairing?.request;
      if (!rq || rq.id !== id) throw err("E_NOT_FOUND", "That pairing request has expired. Start again.");
      delete remote.pairing;
      if (allow) { addDevice(rq.deviceName, rq.account); addLog({ device: rq.deviceName, method: "remote.pair", summary: `Paired by ${rq.account}`, ok: true, otp: false }); }
      else addLog({ device: rq.deviceName, method: "remote.pair", summary: `Pairing refused on the Mac`, ok: false, code: "E_FORBIDDEN", otp: false });
      return rstat();
    },
    "remote.device.remove": ({ id }) => { remote.devices = remote.devices.filter((d) => d.id !== id); if (!remote.devices.length) delete remote.owner; return rstat(); },
    "remote.unpair": () => { remote.devices = []; delete remote.owner; delete remote.pairing; return rstat(); },
    "remote.perms": ({ patch = {} }) => {
      for (const [k, v] of Object.entries(patch)) { if (!(k in remote.perms) || typeof v !== "boolean") throw err("E_BAD_REQUEST", "Unknown permission: " + k); (remote.perms as unknown as Record<string, boolean>)[k] = v; }
      return rstat();
    },
    "remote.settings": ({ patch = {} }) => {
      if (patch.otpWindowSec !== undefined) { const n = Math.round(Number(patch.otpWindowSec)); if (!(n >= 0 && n <= 3600)) throw err("E_BAD_REQUEST", "The unlock time must be from 0 to 3600 seconds."); remote.otp.windowSec = n; }
      if (patch.otpForLive !== undefined) remote.otp.forLive = !!patch.otpForLive;
      if (patch.notify) remote.notify = { ...remote.notify, ...patch.notify };
      return rstat();
    },
    "remote.log": ({ limit = 100 }) => log.slice(0, limit),
    "remote.otp": () => { throw err("E_FORBIDDEN", "Only a paired phone sends authenticator codes."); },
    "remote.notify.test": () => {
      if (!remote.enabled || remote.state !== "online") return { ok: false, sent: 0 };
      const n = remote.devices.length;
      if (n) addLog({ device: "the Mac", method: "remote.notify.test", summary: `Test notification to ${n} device${n === 1 ? "" : "s"}`, ok: true, otp: false });
      return { ok: n > 0, sent: n };
    },

    /* authenticator */
    "totp.status": (): TotpStatus => ({ enrolled: totp.enrolled, enrolledAt: totp.enrolledAt, pending: totp.pending }),
    "totp.enroll.start": () => {
      if (totp.enrolled) throw err("E_BUSY", "An authenticator is already set up. Turn it off first to add a new one.");
      totp.secret = Array.from({ length: 32 }, () => B32[R.int(0, 31)]).join("");
      totp.pending = true;
      return { secret: totp.secret, uri: `otpauth://totp/Aether:${encodeURIComponent(remote.name)}?secret=${totp.secret}&issuer=Aether&algorithm=SHA1&digits=6&period=30` };
    },
    "totp.enroll.confirm": ({ code }) => {
      if (!totp.pending) throw err("E_NOT_READY", "Start adding an authenticator first.");
      if (!/^\d{6}$/.test(String(code ?? ""))) throw err("E_BAD_REQUEST", "Type the six digits your app shows.");
      if (code === "000000") throw err("E_OTP_BAD", "That code is not right. Check that the time on your phone is correct and try the newest code.");
      totp.enrolled = true; totp.pending = false; totp.enrolledAt = now(); delete totp.secret;
      rstat();
      return H["totp.status"]({});
    },
    "totp.disable": ({ code }) => {
      if (!totp.enrolled) throw err("E_NOT_READY", "No authenticator is set up.");
      if (!/^\d{6}$/.test(String(code ?? ""))) throw err("E_BAD_REQUEST", "Type the six digits your app shows.");
      if (code === "000000") throw err("E_OTP_BAD", "That code is not right. Try the newest code.");
      totp.enrolled = false; delete totp.enrolledAt;
      rstat();
      return H["totp.status"]({});
    },
  };

  return {
    H,
    stop() { clearInterval(loop); for (const t of timers) clearTimeout(t); timers.clear(); },
    /** Shot-only moments. Returns true when the name was one of these. */
    scene(name: string): boolean {
      switch (name) {
        case "remote-on": if (!remote.enabled) { remote.enabled = true; remote.relayUrl = "https://aether-app.xyz"; remote.state = "online"; remote.agentId = "ag_7hq2k9"; rstat(); } return true;
        case "remote-paired": remoteSeedPaired(); return true;
        case "remote-pairing": remoteSeedPaired(); pairStart(); return true;
        case "remote-request": {
          remoteSeedPaired(); pairStart();
          const sas = String(R.int(0, 999_999)).padStart(6, "0");
          remote.pairing!.request = { id: uid("rq"), account: "owner@example.com", deviceName: "Pixel 9 (Chrome)", sas: sas.slice(0, 3) + " " + sas.slice(3) };
          remote.pairing!.expiresAt = now() + 3 * 60_000 + 12_000;
          rstat(); return true;
        }
        case "remote-otp": remoteSeedPaired(); remote.perms.vault = true; otpNeededSent = true; addLog({ device: remote.devices[0].name, method: "vault.distribute", summary: "Fund the active bundle wallets, 0.1 SOL each", ok: false, code: "E_OTP_SETUP", otp: false }); emit("remote.otp.needed", { device: remote.devices[0].name, method: "vault.distribute" }); return true;
        case "remote-otp-on": remoteSeedPaired(); totp.enrolled = true; totp.enrolledAt = now() - 3 * 86_400_000; remote.perms.vault = true; remote.perms.cook = true; rstat(); return true;
        case "vault-backed": vault.seedBackedUp = true; vstat(); return true;
        case "vault-armed": vault.seedBackedUp = true; vault.armed = true; vstat(); return true;
        case "vault-nogmgn": vault.gmgn = null; vstat(); return true;
        case "cook-proposal": propose(posts.find((x) => x.id === "x_story_moon")); propose(posts.find((x) => x.id === "x_story_frog")); return true;
        case "cook-keys": keys.gmgn = true; keys.gmgn_private = true; emit("sys.keys", keys); cstat(); return true;
        default: return false;
      }
    },
  };
}
