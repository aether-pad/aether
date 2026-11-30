/**
 * demo/market.ts — the market.* methods for the demo (AETHER_DEMO=1), with no
 * network: made-up coins for Elysium, Base and Ethereum (lists, lanes, coin pages,
 * holders, relay-priced paper), the demo world's own BNB Chain and Solana coins
 * for the relay extras there, and empty lists for the rest of the chains.
 * Its own random stream, so the rest of the demo plays exactly as before.
 */
import { rng, type World } from "./world.ts";
import type { MarketChainId, MarketCoin, MarketToken, RelayPaperPosition, RelayPaperAccount } from "../../types/desktop.ts";

type H = Record<string, (p: any) => unknown>;
interface Ctx { emit: (event: string, data: unknown) => void; w: World; config: Record<string, Record<string, unknown>>; err: (code: string, message: string) => Error }

const Q = rng(0x5eed42);
const HEX = "0123456789abcdef";
const hex = () => "0x" + Array.from({ length: 40 }, () => HEX[Math.floor(Q.r() * 16)]).join("");
const SRC = "https://aether-app.xyz";

const scan = (h: string) => ({ token: h + "/token/", address: h + "/address/", tx: h + "/tx/" });
const ch = (id: MarketChainId, name: string, short: string, native: string, host: string, o: Record<string, unknown> = {}) => ({ id, name, short, native, address: "evm", explorer: scan(host), rank: true, lanes: true, direct: false, paper: true, live: false, ...o });
const CHAINS = [
  ch("elysium", "Elysium", "ELY", "HYPE", "https://elysium.kinetiq.xyz", { evmChainId: 99901, launch: "elysium" }),
  ch("bsc", "BNB Chain", "BSC", "BNB", "https://bscscan.com", { direct: true, paper: false, evmChainId: 56 }),
  ch("hyperevm", "HyperEVM", "HYPE", "HYPE", "https://hyperevmscan.io", { evmChainId: 999 }),
  { id: "sol", name: "Solana", short: "SOL", native: "SOL", address: "base58", explorer: { token: "https://solscan.io/token/", address: "https://solscan.io/account/", tx: "https://solscan.io/tx/" }, rank: true, lanes: true, direct: true, paper: false, live: true, launch: "pump" },
  ch("base", "Base", "BASE", "ETH", "https://basescan.org", { evmChainId: 8453 }),
  ch("eth", "Ethereum", "ETH", "ETH", "https://etherscan.io", { evmChainId: 1 }),
  ch("robinhood", "Robinhood Chain", "HOOD", "ETH", "https://explorer.chain.robinhood.com", { evmChainId: 4663 }),
  ch("arbitrum", "Arbitrum", "ARB", "ETH", "https://arbiscan.io", { evmChainId: 42161 }),
  ch("avalanche", "Avalanche", "AVAX", "AVAX", "https://snowtrace.io", { evmChainId: 43114 }),
  ch("arc", "Arc", "ARC", "USDC", "https://explorer.arc.io", { evmChainId: 5042 }),
  ch("monad", "Monad", "MON", "MON", "https://monadscan.com", { rank: false, lanes: false, paper: false }),
  ch("xlayer", "X Layer", "XLYR", "OKB", "https://www.oklink.com/xlayer", { rank: false, lanes: false, paper: false }),
  ch("stable", "Stable", "STBL", "USDT0", "https://stablescan.xyz", { evmChainId: 988 }),
  ch("megaeth", "MegaETH", "MEGA", "ETH", "https://megaeth.blockscout.com", { rank: false, lanes: false, paper: false }),
  { id: "tron", name: "Tron", short: "TRX", native: "TRX", address: "tron", explorer: { token: "https://tronscan.org/#/token20/", address: "https://tronscan.org/#/address/", tx: "https://tronscan.org/#/transaction/" }, rank: false, lanes: false, direct: false, paper: false, live: false, launch: "none" },
];
const marketQuote = (c: string) => (CHAINS.find((x) => x.id === c)?.native ?? "ETH");
const IDS = new Set(CHAINS.map((c) => c.id));
const info = (id: string) => CHAINS.find((c) => c.id === id)!;

const NAMES: Record<string, [string, string, string][]> = {
  elysium: [["KLEOS", "Kleos", "Aether"], ["HALO", "Halo Hound", "Aether"], ["SERAPH", "Seraph", "Aether"], ["NIMBUS", "Nimbus Cat", "Aether"], ["ZEPHYR", "Zephyr", "Aether"], ["CHERUB", "Cherub Frog", "Aether"], ["LYRE", "Golden Lyre", "Aether"], ["AURA", "Aura Pup", "Aether"], ["VELLUM", "Vellum", "Aether"], ["SOLACE", "Solace", "Aether"], ["ICARUS", "Icarus Jr", "Aether"], ["ORISON", "Orison", "Aether"], ["ARGENT", "Argent Owl", "Aether"], ["CIRRUS", "Cirrus", "Aether"]],
  base: [["BRETTO", "Bretto", "clanker"], ["TOSHY", "Toshy Cat", "zora"], ["BLUEB", "Blue Bird", "clanker"], ["MIGGY", "Miggles Jr", "flaunch"], ["KEYC", "Keycat Two", "virtuals"], ["BASED", "Based Frog", "clanker"], ["ONCHN", "Onchain Summer", "zora"], ["DEGN", "Degen Hat", "bankr"], ["AERI", "Aeri", "clanker"], ["SKI", "Ski Mask Pup", "zora"], ["HIGR", "Higher Up", "flaunch"], ["CBDOG", "Coinbase Dog", "klik"]],
  eth: [["PEPU", "Pepe Unchained", "uniswap"], ["MOGU", "Mogu", "uniswap"], ["SPXL", "SPX Lite", "uniswap"], ["NEIRA", "Neira", "clanker"], ["WOJK", "Wojak Ape", "uniswap"], ["TURBO2", "Turbo Two", "printr"], ["APU", "Apu Apustaja", "uniswap"], ["BOBO", "Bobo the Bear", "klik"], ["HPOS", "Harry Potter Obama", "uniswap"], ["ANDY", "Andy on ETH", "uniswap"]],
};

interface Live { c: MarketCoin; drift: number; lane: "fresh" | "soon" | "graduated" }
type Made = "elysium" | "base" | "eth";
function make(chain: Made, now: number): Live[] {
  return NAMES[chain].map(([symbol, name, launchpad], i) => {
    const mcap = Math.round(10 ** Q.range(4.3, 7.6));
    const liq = Math.round(mcap * Q.range(0.06, 0.22));
    const lane = i % 3 === 0 ? "fresh" : i % 3 === 1 ? "soon" : "graduated";
    const c: MarketCoin = {
      mint: hex(), chain, name, symbol, image: null, priceUsd: mcap / 1e9, mcapUsd: mcap, liquidityUsd: Math.max(2500, liq),
      volumeUsd: Math.round(mcap * Q.range(0.05, 0.9)), changePct: +Q.range(-35, 160).toFixed(1), buys: Q.int(40, 4000), sells: Q.int(30, 3000), holders: Q.int(60, 18_000),
      createdAt: now - Q.int(5, lane === "fresh" ? 90 : 60 * 48) * 60_000, venue: "other", curvePct: lane === "graduated" ? null : Q.int(lane === "fresh" ? 3 : 62, lane === "fresh" ? 40 : 97),
      top10Pct: +Q.range(12, 62).toFixed(1), devPct: +Q.range(0, 9).toFixed(1), snipers: Q.int(0, 14), bundlerPct: +Q.range(0, 30).toFixed(1),
      socials: Q.chance(0.6) ? { x: "https://x.com/" + symbol.toLowerCase() } : {}, launchpad, quote: chain === "elysium" ? "HYPE" : "ETH", kols: Q.int(0, 30), smartMoney: Q.int(0, 50), dexPaid: Q.chance(0.5),
    };
    return { c, drift: Q.range(-0.004, 0.006), lane };
  });
}

export function createMarketDemo({ emit, w, config, err }: Ctx) {
  const now0 = Date.now();
  const coins: Record<Made, Live[]> = { elysium: make("elysium", now0), base: make("base", now0), eth: make("eth", now0) };
  config.market = { view: "elysium", baseUrl: "", paperStartUsd: 1000, ...(config.market || {}) };
  const tick = setInterval(() => {
    for (const xs of Object.values(coins)) for (const x of xs) {
      const m = Math.exp(x.drift + Q.norm() * 0.012);
      x.c.priceUsd = x.c.priceUsd! * m; x.c.mcapUsd = Math.round(x.c.mcapUsd! * m);
      x.c.buys = x.c.buys! + Q.int(0, 4); x.c.sells = x.c.sells! + Q.int(0, 3);
      if (x.c.curvePct != null) x.c.curvePct = Math.min(99, x.c.curvePct + Q.range(0, 0.3));
    }
  }, 3000);
  const src = () => ({ url: SRC, at: Date.now() - 2000, cached: false, stale: false });
  const chainOf = (c: unknown): MarketChainId => {
    const id = c === undefined || c === null || c === "" ? (config.market.view as MarketChainId) : (String(c) as MarketChainId);
    if (!IDS.has(id)) throw err("E_BAD_REQUEST", "unknown chain: " + String(c));
    return id;
  };
  /** The demo world's own coins for BNB Chain and Solana, as the relay would list them. */
  const worldCoins = (c: "bsc" | "sol"): MarketCoin[] => [...w.toks.values()].filter((t) => !t.dead && t.chain === c).sort((a, b) => b.snap.vol.m5 - a.snap.vol.m5).slice(0, 40).map((t) => {
    const s = t.snap;
    return { mint: s.mint, chain: c, name: s.name, symbol: s.symbol, image: s.image ?? null, priceUsd: s.mcapUsd / 1e9, mcapUsd: s.mcapUsd, liquidityUsd: Math.round(s.mcapUsd * 0.18), volumeUsd: Math.round(s.vol.total * (s.mcapUsd / Math.max(1e-9, s.mcapSol))), changePct: null, buys: s.txns.buysM5, sells: s.txns.sellsM5, holders: s.traders.unique, createdAt: s.createdAt, venue: "other", curvePct: s.bonded ? null : s.bondingPct, top10Pct: s.top10Pct ?? null, devPct: s.devPct ?? null, snipers: null, bundlerPct: s.bundlePct ?? null, socials: {}, launchpad: c === "bsc" ? (s.pool === "flap" ? "flap" : "fourmeme") : "pump" };
  });
  const listOf = (c: MarketChainId): MarketCoin[] => (c === "elysium" || c === "base" || c === "eth" ? coins[c].map((x) => ({ ...x.c })) : c === "bsc" || c === "sol" ? worldCoins(c) : []);
  const find = (c: MarketChainId, a: string) => listOf(c).find((x) => x.mint === String(a).toLowerCase() || x.mint === a);
  const detail = (x: MarketCoin): MarketToken => {
    const win = (k: number) => ({ changePct: x.changePct == null ? null : +(x.changePct * k).toFixed(1), volumeUsd: x.volumeUsd == null ? null : Math.round(x.volumeUsd * k), buys: x.buys == null ? null : Math.round(x.buys * k), sells: x.sells == null ? null : Math.round(x.sells * k), buyVolumeUsd: null, sellVolumeUsd: null });
    return { ...x, description: `${x.name}: a made-up demo coin. No real data.`, supply: 1e9, decimals: 18, creator: null, pool: { address: null, venue: "other", quoteSymbol: marketQuote(x.chain), quoteReserve: null }, athMcapUsd: x.mcapUsd ? x.mcapUsd * 1.6 : null, stats: { "1m": win(0.02), "5m": win(0.08), "1h": win(0.4), "6h": win(0.8), "24h": win(1) }, safety: { mintRenounced: true, freezeRenounced: null, lpBurnedPct: 100, top10Pct: x.top10Pct, devPct: x.devPct, insidersPct: 2, bundlersPct: x.bundlerPct, snipersPct: 1, rugRatio: 0.12, honeypot: false }, dev: null };
  };

  /* relay-priced paper, in memory */
  const accts = new Map<string, RelayPaperAccount>();
  const book: RelayPaperPosition[] = [];
  const paperOk = (c: MarketChainId) => { if (!info(c).paper) throw err("E_BAD_REQUEST", c === "bsc" || c === "sol" ? `${info(c).name} trades through the agent's own engine. Use the Feed for it.` : `${info(c).name} has no relay price list, so it cannot be paper traded.`); };
  const acct = (c: MarketChainId): RelayPaperAccount => {
    let a = accts.get(c);
    if (!a) { a = { chain: c, unit: "USD", startUsd: 1000, cashUsd: 1000, equityUsd: 1000, openValueUsd: 0, open: 0, realizedUsd: 0, trades: 0, wins: 0, losses: 0, pricing: "relay" }; accts.set(c, a); }
    const open = book.filter((p) => p.chain === c && p.status === "open");
    for (const p of open) { const x = find(c, p.mint); if (x?.priceUsd) mark(p, x.priceUsd); }
    a.open = open.length; a.openValueUsd = +open.reduce((s, p) => s + p.valueUsd, 0).toFixed(2); a.equityUsd = +(a.cashUsd + a.openValueUsd).toFixed(2);
    return a;
  };
  const mark = (p: RelayPaperPosition, px: number) => { p.lastPriceUsd = px; p.lastPricedAt = Date.now() - 2000; p.valueUsd = +(p.tokens * px).toFixed(2); p.pnlUsd = +(p.valueUsd + p.realizedUsd - p.costUsd).toFixed(2); p.pnlPct = +(((p.valueUsd + p.realizedUsd) / p.costUsd - 1) * 100).toFixed(2); };
  const buy = (c: MarketChainId, mint: string, usd: number, at = Date.now()) => {
    paperOk(c);
    const x = find(c, mint);
    if (!x?.priceUsd || !x.liquidityUsd) throw err("E_NO_PRICE", "The relay has no price for this coin right now.");
    const a = acct(c);
    if (!(usd > 0) || usd > a.cashUsd) throw err("E_LIMIT", `Not enough paper cash: $${a.cashUsd.toFixed(2)} free.`);
    if (book.some((p) => p.chain === c && p.mint === x.mint && p.status === "open")) throw err("E_BUSY", "You already hold this coin on paper.");
    const impact = usd / (x.liquidityUsd / 2), fill = x.priceUsd * (1 + impact), cost = usd * 0.01, tokens = (usd - cost) / fill;
    const p: RelayPaperPosition = { id: "rp_" + Math.floor(Q.r() * 36 ** 8).toString(36), chain: c, mint: x.mint, symbol: x.symbol, name: x.name, image: x.image, status: "open", pricing: "relay", unit: "USD", openedAt: at, costUsd: usd, tokens, avgPriceUsd: usd / tokens, realizedUsd: 0, feesUsd: +cost.toFixed(2), lastPriceUsd: x.priceUsd, lastPricedAt: at, valueUsd: 0, pnlUsd: 0, pnlPct: 0, fills: [{ at, side: "buy", usd, tokens, priceUsd: fill, quotedUsd: x.priceUsd, impactPct: +(impact * 100).toFixed(3), costUsd: +cost.toFixed(2), priceAgeMs: 2100 }] };
    mark(p, x.priceUsd);
    a.cashUsd = +(a.cashUsd - usd).toFixed(2);
    book.unshift(p);
    emit("market.paper", { kind: "open", position: p });
    return p;
  };
  // one paper trade already running on Elysium, one closed, so the Paper tab has something to show
  {
    const [x, y] = [coins.elysium[1].c, coins.elysium[4].c];
    buy("elysium", x.mint, 120, now0 - 40 * 60_000);
    const done = buy("elysium", y.mint, 80, now0 - 3 * 3600_000);
    done.status = "closed"; done.closedAt = now0 - 2 * 3600_000; done.realizedUsd = 131.4; done.tokens = 0; done.valueUsd = 0; done.pnlUsd = +(131.4 - 80).toFixed(2); done.pnlPct = +((131.4 / 80 - 1) * 100).toFixed(2);
    const a = acct("elysium"); a.cashUsd = +(a.cashUsd + 131.4).toFixed(2); a.trades = 1; a.wins = 1; a.realizedUsd = done.pnlUsd;
  }

  const H: H = {
    "market.status": () => ({ url: SRC, from: "default", ok: true, lastOkAt: Date.now() - 2000, lastError: null, backoffSec: 0, view: config.market.view, chains: CHAINS, windows: ["1m", "5m", "1h", "6h", "24h"], resolutions: ["1m", "5m", "1h"] }),
    "market.chains": () => CHAINS,
    "market.launch.info": () => ({
      default: "elysium",
      venues: CHAINS.map((c) => { const st = c.id === "sol" ? "live" : c.id === "elysium" ? "live" : c.id === "tron" ? "none" : "soon"; return { chain: c.id, name: c.name, native: c.native, status: st, label: { live: "Live", soon: "Coming soon", none: "Trading only" }[st], venue: c.id === "sol" ? "Pump.fun" : c.id === "tron" ? "" : "Aether contracts" }; }),
      feeSplit: { coinBps: 5000, platformBps: 3000, hotBps: 2000 }, hotWalletLabel: "Aether hot wallet: services and the AETHER buyback and burn",
      types: ["creator", "team", "treasury", "holders", "buyback", "burn", "liquidity", "cashback", "top10", "cause", "person", "repo", "fork", "bagwork", "jackpot", "crosschain"].map((id, index) => ({ index, id, name: id })),
    }),
    "market.view.get": () => ({ view: config.market.view, chain: info(String(config.market.view)) }),
    "market.view.set": ({ chain }) => { const c = chainOf(chain); config.market = { ...config.market, view: c }; emit("market.view", { view: c }); emit("config.changed", { ns: "market", value: config.market }); return { view: c, chain: info(c) }; },
    "market.trending": ({ chain, window = "1h", limit = 50 }) => {
      const c = chainOf(chain);
      if (!info(c).rank) throw err("E_BAD_REQUEST", `${info(c).name} has no trending list on the relay (coin pages and search only).`);
      return { chain: c, window, coins: listOf(c).sort((a, b) => (b.volumeUsd ?? 0) - (a.volumeUsd ?? 0)).slice(0, limit), source: src() };
    },
    "market.lanes": ({ chain }) => {
      const c = chainOf(chain);
      if (!info(c).lanes) throw err("E_BAD_REQUEST", `${info(c).name} has no launchpad lanes on the relay.`);
      if (c === "base" || c === "eth") { const by = (l: Live["lane"]) => coins[c].filter((x) => x.lane === l).map((x) => ({ ...x.c })); return { chain: c, fresh: by("fresh"), soon: by("soon"), graduated: by("graduated"), source: src() }; }
      const xs = listOf(c);
      return { chain: c, fresh: xs.filter((x) => (x.curvePct ?? 100) < 50), soon: xs.filter((x) => (x.curvePct ?? 0) >= 50), graduated: xs.filter((x) => x.curvePct == null), source: src() };
    },
    "market.token": ({ chain, address, mint }) => {
      const a = String(address || mint || "");
      const c = chain ? chainOf(chain) : (["elysium", "base", "eth", "bsc", "sol"] as MarketChainId[]).find((k) => find(k, a)) ?? chainOf(undefined);
      const x = find(c, a);
      if (!x) throw err("E_NOT_FOUND", "The relay has nothing on that coin.");
      return { token: detail(x), source: src() };
    },
    "market.holders": ({ chain, address, mint }) => {
      const c = chainOf(chain);
      if (!find(c, String(address || mint || ""))) throw err("E_NOT_FOUND", "The relay has nothing on that coin.");
      const r = rng(String(address || mint).length * 7 + 3);
      return { chain: c, holders: Array.from({ length: 10 }, (_, i) => ({ address: "0x" + Array.from({ length: 40 }, () => HEX[Math.floor(r.r() * 16)]).join(""), pct: +(9 / (i + 1.3)).toFixed(2), amount: null, valueUsd: null, tags: i === 0 ? ["pool"] : i < 3 && r.chance(0.5) ? ["whale"] : r.chance(0.2) ? ["smart"] : [], boughtUsd: null, soldUsd: null, pnlUsd: null })), source: src() };
    },
    "market.traders": ({ chain }) => ({ chain: chainOf(chain), traders: [], source: src() }),
    "market.candles": ({ chain, res = "1m" }) => ({ chain: chainOf(chain), res, candles: [] }),
    "market.search": ({ q, chain }) => {
      const t = String(q || "").trim().toLowerCase();
      if (!t) throw err("E_BAD_REQUEST", "Type 1 to 64 characters to search.");
      const pool = chain && chain !== "all" ? listOf(chainOf(chain)) : [...listOf("elysium"), ...listOf("base"), ...listOf("eth"), ...listOf("bsc"), ...listOf("sol")];
      return { chain: chain || "all", coins: pool.filter((x) => x.symbol.toLowerCase().includes(t) || x.name.toLowerCase().includes(t) || x.mint === t).slice(0, 30), source: src() };
    },
    "market.official": () => ({ show: false, name: "", symbol: "", mint: "", status: "", note: null, image: null, chain: "bsc", coin: null, ts: Date.now() }),
    "market.paper.account": ({ chain }) => { const c = chainOf(chain); paperOk(c); return acct(c); },
    "market.paper.positions": ({ chain, status = "open", limit = 50 }) => { const c = chain === "all" || !chain ? null : chainOf(chain); for (const k of new Set(book.map((p) => p.chain))) acct(k); return book.filter((p) => (!c || p.chain === c) && (status === "all" || p.status === status)).slice(0, limit); },
    "market.paper.get": ({ id }) => book.find((p) => p.id === id) ?? null,
    "market.paper.buy": ({ chain, mint, address, usd }) => buy(chainOf(chain), String(address || mint), Number(usd)),
    "market.paper.sell": ({ id, pct = 100 }) => {
      const p = book.find((x) => x.id === id && x.status === "open");
      if (!p) throw err("E_NOT_FOUND", "No open relay-priced paper position with that id.");
      const x = find(p.chain, p.mint);
      const px = x?.priceUsd ?? p.lastPriceUsd;
      const frac = Math.max(1, Math.min(100, Number(pct))) / 100, tok = p.tokens * frac, gross = tok * px, impact = gross / ((x?.liquidityUsd ?? gross * 2) / 2), usd = gross * (1 - impact) - gross * 0.01;
      const a = acct(p.chain);
      p.tokens -= tok; p.realizedUsd = +(p.realizedUsd + usd).toFixed(2); a.cashUsd = +(a.cashUsd + usd).toFixed(2);
      p.fills.push({ at: Date.now(), side: "sell", usd: +usd.toFixed(2), tokens: tok, priceUsd: px * (1 - impact), quotedUsd: px, impactPct: +(impact * 100).toFixed(3), costUsd: +(gross * 0.01).toFixed(2), priceAgeMs: 2100 });
      mark(p, px);
      if (frac >= 0.999) { p.status = "closed"; p.closedAt = Date.now(); p.tokens = 0; mark(p, px); a.trades++; if (p.pnlUsd >= 0) a.wins++; else a.losses++; }
      emit("market.paper", { kind: p.status === "closed" ? "close" : "sell", position: p });
      return p;
    },
    "market.paper.reset": ({ chain }) => { const c = chainOf(chain); paperOk(c); accts.delete(c); for (let i = book.length - 1; i >= 0; i--) if (book[i].chain === c) book.splice(i, 1); return acct(c); },
  };
  return { H, stop: () => clearInterval(tick), scene: (name: string) => { if (name.startsWith("chain-")) { H["market.view.set"]({ chain: name.slice(6) }); return true; } return false; } };
}
