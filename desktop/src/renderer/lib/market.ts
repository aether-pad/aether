/**
 * market.ts — the board's chain (market.view.get / .set) and the 15 chains, in the one order
 * every list and picker uses. Elysium is the default. BNB Chain and Solana have the agent's
 * own direct feeds; the other chains are read through the relay (aether-app.xyz).
 */
import { useEffect, useState, useCallback } from "react";
import { call, on, errMsg } from "./bridge.ts";
import { useRpc } from "./query.ts";
import type { MarketChain, MarketChainId } from "../../types/desktop.ts";

const scan = (h: string) => ({ token: h + "/token/", address: h + "/address/", tx: h + "/tx/" });
const evm = (id: MarketChainId, name: string, short: string, native: string, host: string, o: Partial<MarketChain> = {}): MarketChain =>
  ({ id, name, short, native, address: "evm", explorer: scan(host), rank: true, lanes: true, direct: false, paper: true, live: false, launch: "soon", ...o });

/** Same list and order as core/src/market/chains.js (shown until the daemon answers market.chains). */
export const DEFAULT_CHAIN: MarketChainId = "elysium";
export const MARKET_CHAINS: MarketChain[] = [
  evm("elysium", "Elysium", "ELY", "HYPE", "https://elysium.kinetiq.xyz", { launch: "elysium", evmChainId: 99901 }),
  evm("bsc", "BNB Chain", "BSC", "BNB", "https://bscscan.com", { direct: true, paper: false }),
  evm("hyperevm", "HyperEVM", "HYPE", "HYPE", "https://hyperevmscan.io"),
  { id: "sol", name: "Solana", short: "SOL", native: "SOL", address: "base58", explorer: { token: "https://solscan.io/token/", address: "https://solscan.io/account/", tx: "https://solscan.io/tx/" }, rank: true, lanes: true, direct: true, paper: false, live: true, launch: "pump" },
  evm("base", "Base", "BASE", "ETH", "https://basescan.org"),
  evm("eth", "Ethereum", "ETH", "ETH", "https://etherscan.io"),
  evm("robinhood", "Robinhood Chain", "HOOD", "ETH", "https://explorer.chain.robinhood.com"),
  evm("arbitrum", "Arbitrum", "ARB", "ETH", "https://arbiscan.io"),
  evm("avalanche", "Avalanche", "AVAX", "AVAX", "https://snowtrace.io"),
  evm("arc", "Arc", "ARC", "USDC", "https://explorer.arc.io"),
  evm("monad", "Monad", "MON", "MON", "https://monadscan.com", { rank: false, lanes: false, paper: false }),
  evm("xlayer", "X Layer", "XLYR", "OKB", "https://www.oklink.com/xlayer", { rank: false, lanes: false, paper: false }),
  evm("stable", "Stable", "STBL", "USDT0", "https://stablescan.xyz"),
  evm("megaeth", "MegaETH", "MEGA", "ETH", "https://megaeth.blockscout.com", { rank: false, lanes: false, paper: false }),
  { id: "tron", name: "Tron", short: "TRX", native: "TRX", address: "tron", explorer: { token: "https://tronscan.org/#/token20/", address: "https://tronscan.org/#/address/", tx: "https://tronscan.org/#/transaction/" }, rank: false, lanes: false, direct: false, paper: false, live: false, launch: "none" },
];
/** Elysium's launch contracts are being deployed; flip with core/src/market/chains.js ELYSIUM_LAUNCH_LIVE. market.launch.info is the live answer. */
export const launchStatusOf = (c: MarketChain): "live" | "deploying" | "soon" | "none" => (c.launch === "pump" ? "live" : c.launch === "elysium" ? "deploying" : c.launch === "none" ? "none" : "soon");
export const LAUNCH_LABEL = { live: "Live", deploying: "Being deployed", soon: "Coming soon", none: "Trading only" } as const;
/** The native coin of a chain: HYPE on Elysium, BNB on BNB Chain, SOL on Solana… Never assume SOL. */
export const coinOf = (id: string): string => (BY_ID.get(id as MarketChainId) ?? MARKET_CHAINS[0]).native;
const BY_ID = new Map(MARKET_CHAINS.map((c) => [c.id, c]));
export const marketInfo = (id: string): MarketChain => BY_ID.get(id as MarketChainId) ?? MARKET_CHAINS[0];
export const isMarketChain = (c: unknown): c is MarketChainId => typeof c === "string" && BY_ID.has(c as MarketChainId);
export const isDirect = (c: string) => c === "bsc" || c === "sol";

/** The board's chain, kept fresh by market.view events; set() changes it. */
export function useMarketView() {
  const q = useRpc<{ view: MarketChainId }>("market.view.get", {});
  const [view, setView] = useState<MarketChainId | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { if (q.data?.view && isMarketChain(q.data.view)) setView(q.data.view); }, [q.data]);
  useEffect(() => on("market.view", (d) => { const v = (d as { view?: string })?.view; if (isMarketChain(v)) setView(v); }), []);
  const set = useCallback(async (c: MarketChainId) => {
    setErr(null);
    setView(c);
    try { const r = (await call("market.view.set", { chain: c })) as { view: MarketChainId }; setView(r.view); }
    catch (e) { setErr(errMsg(e)); q.reload(); }
  }, [q]);
  return { view: view ?? DEFAULT_CHAIN, known: !!view || !!q.data, offline: q.offline, set, err };
}

export const explorerTokenOf = (c: string, mint: string) => marketInfo(c).explorer.token + encodeURIComponent(mint);
export const explorerAddressOf = (c: string, a: string) => marketInfo(c).explorer.address + encodeURIComponent(a);
