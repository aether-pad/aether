/**
 * chain.ts — which chain a coin, position or balance is on, and what that
 * changes on screen: the native unit (BNB or SOL), the explorer and the venue.
 * Anything without a chain tag is from before the chain split and reads as
 * Solana, except a 0x address, which can only be BNB Chain.
 */
import type { ChainId, ChainInfo } from "../../types/desktop.ts";
import { useCell } from "./store.ts";
import { chain as chainCell, trench, portfolio } from "./live.ts";

export const CHAIN_INFO: Record<ChainId, ChainInfo> = {
  bsc: {
    id: "bsc", name: "BNB Chain", short: "BSC", native: "BNB", live: false,
    explorer: { tx: "https://bscscan.com/tx/", address: "https://bscscan.com/address/", token: "https://bscscan.com/token/" },
    venues: ["four", "flap"],
  },
  sol: {
    id: "sol", name: "Solana", short: "SOL", native: "SOL", live: true,
    explorer: { tx: "https://solscan.io/tx/", address: "https://solscan.io/account/", token: "https://solscan.io/token/" },
    venues: ["pump"],
  },
};

const EVM = /^0x[0-9a-fA-F]{40}$/;
export const isEvmAddress = (a?: string) => !!a && EVM.test(a);
export const isChainId = (c: unknown): c is ChainId => c === "bsc" || c === "sol";

type Tagged = { chain?: string; mint?: string; address?: string; unit?: string } | null | undefined;

/** The chain of a row (token, position, portfolio, memory) or a chain id. */
export function chainOf(x: Tagged | ChainId | string): ChainId {
  if (typeof x === "string") return isChainId(x) ? x : isEvmAddress(x) ? "bsc" : "sol";
  if (!x) return "sol";
  if (isChainId(x.chain)) return x.chain;
  if (x.unit === "BNB") return "bsc";
  if (isEvmAddress(x.mint) || isEvmAddress(x.address)) return "bsc";
  return "sol";
}

/** Chain details: the daemon's (chain.get) when known, else the built-in defaults. */
export function infoOf(c: ChainId): ChainInfo {
  return chainCell.get()?.chains?.find((x) => x.id === c) ?? CHAIN_INFO[c];
}

/** "BNB" | "SOL" for a row or a chain id. */
export const unitOf = (x: Tagged | ChainId | string) => {
  if (x && typeof x === "object" && typeof x.unit === "string" && x.unit) return x.unit;
  return CHAIN_INFO[chainOf(x)].native;
};

const VENUE: Record<string, string> = { four: "Four.meme", flap: "Flap", pancake: "PancakeSwap", pump: "pump.fun", "pump-amm": "PumpSwap" };
export const venueLabel = (pool?: string) => (pool ? VENUE[pool] ?? pool : "");

const enc = encodeURIComponent;
export const explorerTx = (c: ChainId, sig: string) => infoOf(c).explorer.tx + enc(sig);
export const explorerAddress = (c: ChainId, a: string) => infoOf(c).explorer.address + enc(a);
export const explorerToken = (c: ChainId, mint: string) => infoOf(c).explorer.token + enc(mint);
export const explorerName = (c: ChainId) => (c === "bsc" ? "BscScan" : "Solscan");

/** The coin's page on its venue, when that venue has a stable token URL; otherwise undefined (use the explorer). */
export function venueUrl(c: ChainId, pool: string | undefined, mint: string): { url: string; label: string } | undefined {
  if (c === "bsc") {
    if (!isEvmAddress(mint)) return undefined;
    if (pool === "four") return { url: "https://four.meme/token/" + mint, label: "Four.meme" };
    if (pool === "pancake") return { url: "https://pancakeswap.finance/swap?chain=bsc&outputCurrency=" + mint, label: "PancakeSwap" };
    return undefined;
  }
  if (pool === "pump" || pool === "pump-amm") return { url: "https://pump.fun/coin/" + enc(mint), label: "pump.fun" };
  return undefined;
}

/** The trading chain and what it allows, from chain.get and trench.status (defaults to BNB Chain until the daemon answers). */
export function useChain() {
  const cs = useCell(chainCell);
  const tr = useCell(trench);
  const pf = useCell(portfolio);
  const trade: ChainId = isChainId(cs?.trade) ? cs!.trade : isChainId(tr?.chain) ? tr!.chain : isChainId(pf?.chain) ? pf!.chain : "bsc";
  const info = cs?.chains?.find((x) => x.id === trade) ?? CHAIN_INFO[trade];
  const known = !!(cs || tr?.chain || pf?.chain);
  return {
    trade,
    info,
    unit: pf?.unit ?? tr?.unit ?? info.native,
    watchOther: cs?.watchOther ?? tr?.watchOther ?? false,
    /** false while live trading cannot be armed on the trading chain. */
    liveAllowed: tr?.liveAllowed ?? (known ? info.live : true),
    /** chain.get answered: the switch can be offered. */
    state: cs,
  };
}

/** Strategy amounts are tuned in SOL; on BSC each is multiplied by bnbPerSol (chain.get). 1 on Solana. */
export const solScale = (c: ChainId) => (c === "bsc" ? (chainCell.get()?.bnbPerSol || 0.2) : 1);
