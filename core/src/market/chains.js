/**
 * chains.js — the chains Aether can show market data for, read through our relay
 * (aether-app.xyz). The list and ids follow the relay's own chain list, so `?chain=`
 * is always one the relay knows. Elysium is first and is the default everywhere.
 *
 *   rank      the relay has a trending list for it
 *   lanes     the relay has launchpad lanes (fresh / soon / graduated)
 *   direct    Aether reads this chain's launches straight from the chain itself
 *             (core/src/trench: Four.meme and Flap on BNB Chain, pump.fun on Solana);
 *             the relay only adds extras there (trending, holders, coin facts)
 *   paper     paper trades can be priced from relay data (all chains with a
 *             trending list except the two direct ones, which use the engine)
 *   launch    where a coin can be launched from Aether today:
 *             "elysium" (the Aether contracts on Elysium: being deployed, see LAUNCH_VENUES),
 *             "pump" (Pump.fun on Solana), "soon" (coming soon) or "none" (trading only)
 *
 * Live trading is not offered on any chain from here. Solana live trading is
 * the trading engine's, behind its own arming.
 */

const scan = (host) => ({ token: `${host}/token/`, address: `${host}/address/`, tx: `${host}/tx/` });
const evm = (id, name, short, native, host, chainId, o = {}) => ({
  id, name, short, native, address: "evm", evmChainId: chainId, explorer: scan(host),
  rank: o.rank ?? true, lanes: o.lanes ?? true, direct: false, paper: o.rank ?? true, launch: o.launch ?? "soon",
});

/** Elysium first (the default), then the same order every list and picker uses. */
export const MARKET_CHAINS = [
  evm("elysium", "Elysium", "ELY", "HYPE", "https://elysium.kinetiq.xyz", 99901, { launch: "elysium" }),
  { ...evm("bsc", "BNB Chain", "BSC", "BNB", "https://bscscan.com", 56), direct: true, paper: false },
  evm("hyperevm", "HyperEVM", "HYPE", "HYPE", "https://hyperevmscan.io", 999),
  { id: "sol", name: "Solana", short: "SOL", native: "SOL", address: "base58", explorer: { token: "https://solscan.io/token/", address: "https://solscan.io/account/", tx: "https://solscan.io/tx/" }, rank: true, lanes: true, direct: true, paper: false, launch: "pump" },
  evm("base", "Base", "BASE", "ETH", "https://basescan.org", 8453),
  evm("eth", "Ethereum", "ETH", "ETH", "https://etherscan.io", 1),
  evm("robinhood", "Robinhood Chain", "HOOD", "ETH", "https://explorer.chain.robinhood.com", 4663),
  evm("arbitrum", "Arbitrum", "ARB", "ETH", "https://arbiscan.io", 42161),
  evm("avalanche", "Avalanche", "AVAX", "AVAX", "https://snowtrace.io", 43114),
  evm("arc", "Arc", "ARC", "USDC", "https://explorer.arc.io", 5042),
  // coin pages and search only (the relay has no trending or lanes for these)
  evm("monad", "Monad", "MON", "MON", "https://monadscan.com", 143, { rank: false, lanes: false }),
  evm("xlayer", "X Layer", "XLYR", "OKB", "https://www.oklink.com/xlayer", 196, { rank: false, lanes: false }),
  evm("stable", "Stable", "STBL", "USDT0", "https://stablescan.xyz", 988),
  evm("megaeth", "MegaETH", "MEGA", "ETH", "https://megaeth.blockscout.com", 4326, { rank: false, lanes: false }),
  { id: "tron", name: "Tron", short: "TRX", native: "TRX", address: "tron", explorer: { token: "https://tronscan.org/#/token20/", address: "https://tronscan.org/#/address/", tx: "https://tronscan.org/#/transaction/" }, rank: false, lanes: false, direct: false, paper: false, launch: "none" },
];

const BY_ID = new Map(MARKET_CHAINS.map((c) => [c.id, c]));
export const MARKET_CHAIN_IDS = MARKET_CHAINS.map((c) => c.id);
export const DEFAULT_VIEW = "elysium";
export const isMarketChain = (c) => typeof c === "string" && BY_ID.has(c);
export const marketChain = (c) => BY_ID.get(c) || null;
export const RANK_CHAINS = MARKET_CHAINS.filter((c) => c.rank).map((c) => c.id);
export const LANE_CHAINS = MARKET_CHAINS.filter((c) => c.lanes).map((c) => c.id);
export const PAPER_CHAINS = MARKET_CHAINS.filter((c) => c.paper).map((c) => c.id);

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const EVM = /^0x[0-9a-fA-F]{40}$/;
const TRON = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;
/** Does `s` look like a coin address on `chain`? */
export function isAddressOn(chain, s) {
  const c = BY_ID.get(chain);
  if (!c || typeof s !== "string") return false;
  return c.address === "evm" ? EVM.test(s) : c.address === "tron" ? TRON.test(s) : B58.test(s);
}
/** One spelling per address: EVM in lower case, the rest as given. */
export const normAddress = (chain, s) => (BY_ID.get(chain)?.address === "evm" ? s.toLowerCase() : s);
/** The chains an address with no chain could be on, best guess first. */
export function chainsForAddress(s) {
  const t = String(s || "").trim();
  if (EVM.test(t)) return MARKET_CHAINS.filter((c) => c.address === "evm").map((c) => c.id);
  if (TRON.test(t)) return ["tron"];
  if (B58.test(t)) return ["sol"];
  return [];
}
/** Names other code and people use for a chain → our id (null when unknown). */
const ALIASES = { solana: "sol", bnb: "bsc", "bnb chain": "bsc", binance: "bsc", ethereum: "eth", mainnet: "eth", arb: "arbitrum", avax: "avalanche", hyperliquid: "hyperevm", hood: "robinhood", ely: "elysium", kinetiq: "elysium" };
export function chainIdOf(v) {
  const c = typeof v === "string" ? v.toLowerCase().trim() : "";
  const id = ALIASES[c] ?? c;
  return isMarketChain(id) ? id : null;
}
/** What the desktop and the agent see of the list. */
export const publicChains = () => MARKET_CHAINS.map(({ id, name, short, native, address, explorer, rank, lanes, direct, paper, launch, evmChainId }) => ({ id, name, short, native, address, explorer, rank, lanes, direct, paper, launch, ...(evmChainId ? { evmChainId } : {}), live: id === "sol" }));

/**
 * Where coins are launched, in the order shown. Elysium runs on the Aether contracts; until
 * their addresses are published it reads "being deployed" (status "deploying") and the launch
 * itself happens on the site once they are. Pump.fun on Solana is live. Every other chain is
 * coming soon, except Tron (trading only).
 */
export const ELYSIUM_LAUNCH_LIVE = false; // flip when the Aether contracts on Elysium are deployed and their addresses are wired in
export const launchStatus = (id) => {
  const c = BY_ID.get(id);
  if (!c) return "none";
  if (c.launch === "elysium") return ELYSIUM_LAUNCH_LIVE ? "live" : "deploying";
  if (c.launch === "pump") return "live";
  return c.launch === "none" ? "none" : "soon";
};
export const LAUNCH_STATUS_LABEL = { live: "Live", deploying: "Being deployed", soon: "Coming soon", none: "Trading only" };
/** Where every trade fee on the Aether contracts goes. The same on every chain; it cannot change. */
export const FEE_SPLIT = { coinBps: 5000, platformBps: 3000, hotBps: 2000 };
export const HOT_WALLET_LABEL = "Aether hot wallet: services and the AETHER buyback and burn";
/** The 16 launch types of the Aether contracts, in contract order. */
export const LAUNCH_TYPES = [
  ["creator", "Creator"], ["team", "Team split"], ["treasury", "Treasury"], ["holders", "Holders"], ["buyback", "Buyback & burn"], ["burn", "Auto-burn"],
  ["liquidity", "Liquidity"], ["cashback", "Cashback"], ["top10", "Top 10 holders"], ["cause", "Cause"], ["person", "X or GitHub account"], ["repo", "GitHub repo"],
  ["fork", "Fork"], ["bagwork", "Bag Work"], ["jackpot", "Jackpot"], ["crosschain", "Cross-chain"],
].map(([id, name], index) => ({ index, id, name }));
