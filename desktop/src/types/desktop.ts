/**
 * Types the desktop adds on top of shared/contract.ts. Listed in the builder-B
 * report as contract additions for the lead to fold in.
 */
import type { TokenSnap, Position, Portfolio, TrenchStatus, VaultStatus } from "../../../shared/contract.ts";
export interface DesktopStatus {
  connected: boolean;
  daemon: "running" | "starting" | "down";
  /** true only when AETHER_DEMO=1: every number on screen is scripted. */
  demo: boolean;
  /** last link problem in plain words, if any (never contains secrets) */
  note?: string;
}

export interface BridgeEvent<T = unknown> { event: string; data: T; ts: number; seq: number }
export interface BridgeError { code: string; message: string }

export interface AetherBridge {
  call(method: string, params?: unknown): Promise<unknown>;
  on(topicPrefix: string, fn: (evt: BridgeEvent) => void): () => void;
  status(): Promise<DesktopStatus>;
  /** Open an https link in the person's browser (main checks it); false when refused. */
  openUrl?(url: string): Promise<boolean>;
}

/** Synthetic event the main process emits when the daemon link changes. */
export const LINK_EVENT = "desktop.link";

/**
 * The desktop app's own settings, kept in the daemon's config under the "desktop" namespace
 * (sys.config.get/set), so the main process can read them at quit and the Settings app edits them.
 */
export const DESKTOP_NS = "desktop";
export interface DesktopPrefs {
  /** Quitting the app (⌘Q, Dock → Quit) leaves the agent running. Off: a full quit stops it. */
  keepAgentOnQuit: boolean;
  /** Windows the agent opened by itself close again once it is done with them. */
  agentAutoClose: boolean;
  /** How long after the agent's last activity in such a window it closes. */
  agentAutoCloseSec: number;
  /** "day" (the default: cloud-white on sky) or "night" (the firmament). */
  theme: "day" | "night";
}
export const DESKTOP_PREFS: DesktopPrefs = { keepAgentOnQuit: false, agentAutoClose: true, agentAutoCloseSec: 8, theme: "day" };

/** One namespace of described settings, as sys.settings.schema returns it (core/src/config.js describe). */
export interface SettingsField {
  key: string;
  label: string;
  type: "bool" | "number" | "text" | "select" | "secret-ref";
  help?: string;
  options?: ({ value: string | number | boolean; label?: string } | string)[];
  min?: number; max?: number; step?: number; unit?: string;
  advanced?: boolean;
}
export interface SettingsSchema { ns: string; title: string; group: string; order: number; fields: SettingsField[]; value: Record<string, unknown> }

/* ── chains (core/src/chain): BNB Chain first, Solana too ─────────────────── */

export type ChainId = "bsc" | "sol";
/** Where a coin trades: Four.meme / Flap curves and PancakeSwap after migration (BSC); pump.fun and its AMM (Solana). */
export type Venue = "four" | "flap" | "pancake" | "pump" | "pump-amm";
export interface ChainInfo {
  id: ChainId;
  name: string; // "BNB Chain" | "Solana"
  short: string; // "BSC" | "SOL"
  native: string; // "BNB" | "SOL"
  live: boolean; // false: paper only on this chain for now
  explorer: { tx: string; address: string; token: string };
  venues: string[];
}
/** chain.get / chain.set result and the chain.changed event. */
export interface ChainState {
  trade: ChainId;
  watchOther: boolean;
  bnbPerSol: number;
  migratedAt: number;
  chains: ChainInfo[];
  bsc?: { pool: unknown[] };
}
export interface ChainSetParams { trade?: ChainId; watchOther?: boolean; bnbPerSol?: number }

/** Contract shapes with the chain tags core adds. Every field is optional so rows from before the chain split read as Solana. */
export type CTokenSnap = TokenSnap & { chain?: ChainId };
export type CPosition = Position & { chain?: ChainId };
/** On BSC `solUsd` holds the BNB/USD price and every *Sol amount is in BNB. */
export type CPortfolio = Portfolio & { chain?: ChainId; unit?: string };
export interface ChainFeedStatus { on: boolean; rpc?: string | boolean; source?: "ws" | "poll" | "off"; eventsPerSec?: number; lagMs?: number; lastBlock?: number }
export type CTrenchStatus = TrenchStatus & {
  chain?: ChainId;
  unit?: string;
  watchOther?: boolean;
  /** false: live trading cannot be armed on this chain (BSC is paper only for now). */
  liveAllowed?: boolean;
  chains?: { bsc?: ChainFeedStatus; sol?: ChainFeedStatus };
};
/** The EVM wallet derived from the vault's recovery phrase (m/44'/60'/0'/0/0): one address on every EVM chain. Receive and hold only. */
export interface EvmWallet { address: string; chain: "elysium" | "bsc"; native?: string; amount?: number; bnb?: number; balanceAt: number; explorer?: string; canSend?: boolean }
/** market.network: Elysium read straight from its public nodes. */
export interface NetworkStatus { chain: "elysium"; name: string; native: string; chainId: number; ok: boolean; block: number; gasGwei: number | null; error: string; at: number; publicEndpoints: number; launch: LaunchStatus; endpoints: { host: string; ok: boolean; fails: number; calls: number; lastResort: boolean }[] }
export type LaunchStatus = "live" | "deploying" | "soon" | "none";
/** market.launch.info: where coins can be launched and what the fees are. */
export interface LaunchInfo {
  default: MarketChainId;
  venues: { chain: MarketChainId; name: string; native: string; status: LaunchStatus; label: string; venue: string }[];
  feeSplit: { coinBps: number; platformBps: number; hotBps: number };
  hotWalletLabel: string;
  types: { index: number; id: string; name: string }[];
}
export type CVaultStatus = VaultStatus & { evm?: EvmWallet | null };

/* ── market data through the relay (core/src/market): every chain the relay knows ── */

/** The 15 chains, in the one order every list and picker uses. Elysium is the default. bsc and sol also have the agent's own direct feeds; the rest are relay-only. */
export type MarketChainId = "elysium" | "bsc" | "hyperevm" | "sol" | "base" | "eth" | "robinhood" | "arbitrum" | "avalanche" | "arc" | "monad" | "xlayer" | "stable" | "megaeth" | "tron";
export interface MarketChain {
  id: MarketChainId; name: string; short: string; native: string; address: "evm" | "base58" | "tron";
  explorer: { tx: string; address: string; token: string };
  /** has a trending list / launchpad lanes on the relay */
  rank: boolean; lanes: boolean;
  /** Aether reads this chain's launches itself (the trench engine) */
  direct: boolean;
  /** relay-priced paper trading is offered */
  paper: boolean;
  /** live trading can exist (Solana, through the engine's arming) */
  live: boolean;
  /** where a coin is launched: the Aether contracts on Elysium, Pump.fun on Solana, coming soon, or trading only */
  launch?: "elysium" | "pump" | "soon" | "none";
  evmChainId?: number;
}
/** Where an answer came from: `stale` = the relay is failing and this is an older copy. */
export interface MarketSource { url: string; at: number; cached: boolean; stale: boolean; error?: string }
/** One list row (the relay's Coin). Missing numbers are null. */
export interface MarketCoin {
  mint: string; chain: MarketChainId; name: string; symbol: string; image: string | null;
  priceUsd: number | null; mcapUsd: number | null; liquidityUsd: number | null; volumeUsd: number | null; changePct: number | null;
  buys: number | null; sells: number | null; holders: number | null; createdAt: number | null;
  venue: string; curvePct: number | null; top10Pct: number | null; devPct: number | null; snipers: number | null; bundlerPct: number | null;
  socials: { x?: string; telegram?: string; website?: string };
  official?: boolean; launchpad?: string; quote?: string; kols?: number; smartMoney?: number; netBuyUsd?: number; feesNative?: number; dexPaid?: boolean; devStatus?: string;
}
export interface MarketWindowStat { changePct: number | null; volumeUsd: number | null; buys: number | null; sells: number | null; buyVolumeUsd: number | null; sellVolumeUsd: number | null }
export interface MarketToken extends MarketCoin {
  description: string | null; supply: number | null; decimals: number; creator: string | null;
  pool: { address: string | null; venue: string; quoteSymbol: string; quoteReserve: number | null } | null;
  athMcapUsd: number | null; stats: Record<"1m" | "5m" | "1h" | "6h" | "24h", MarketWindowStat>;
  safety: { mintRenounced: boolean | null; freezeRenounced: boolean | null; lpBurnedPct: number | null; top10Pct: number | null; devPct: number | null; insidersPct: number | null; bundlersPct: number | null; snipersPct: number | null; rugRatio: number | null; honeypot: boolean | null };
  dev: { address: string | null; created: number | null; graduated: number | null; holdsPct: number | null } | null;
}
export type MarketWindow = "1m" | "5m" | "1h" | "6h" | "24h";
export interface MarketTrending { chain: MarketChainId; window: MarketWindow; coins: MarketCoin[]; source?: MarketSource }
export interface MarketLanes { chain: MarketChainId; fresh: MarketCoin[]; soon: MarketCoin[]; graduated: MarketCoin[]; source?: MarketSource }
export interface MarketTokenAnswer { token: MarketToken; source?: MarketSource }
export interface MarketHolder { address: string; pct: number | null; amount: number | null; valueUsd: number | null; tags: string[]; boughtUsd: number | null; soldUsd: number | null; pnlUsd: number | null }
export interface MarketStatus { url: string; from: "setting" | "relay" | "default"; ok: boolean; lastOkAt: number | null; lastError: string | null; backoffSec: number; view: MarketChainId; chains: MarketChain[] }
/** A relay-priced paper position (USD; chains without a direct feed). */
export interface RelayPaperPosition {
  id: string; chain: MarketChainId; mint: string; symbol: string; name: string; image: string | null;
  status: "open" | "closed"; pricing: "relay"; unit: "USD"; openedAt: number; closedAt?: number;
  costUsd: number; tokens: number; avgPriceUsd: number; realizedUsd: number; feesUsd: number;
  lastPriceUsd: number; lastPricedAt: number; valueUsd: number; pnlUsd: number; pnlPct: number; stale?: boolean;
  fills: { at: number; side: "buy" | "sell"; usd: number; tokens: number; priceUsd: number; quotedUsd: number; impactPct: number; costUsd: number; priceAgeMs: number }[];
}
export interface RelayPaperAccount { chain: MarketChainId; unit: "USD"; startUsd: number; cashUsd: number; equityUsd: number; openValueUsd: number; open: number; realizedUsd: number; trades: number; wins: number; losses: number; pricing: "relay" }
