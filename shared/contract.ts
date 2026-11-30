/**
 * Aether contract — the single source of truth for data shapes, RPC methods and
 * bus events shared by the daemon (core/), the desktop app (desktop/) and the
 * CLI (cli/). Times are epoch milliseconds. Amounts are SOL unless suffixed.
 *
 * Transport: NDJSON over a Unix socket (core/src/rpc.js, core/src/client.js).
 *   request  {id, method, params}  → {id, result} | {id, error:{code,message}}
 *   event    {event, data, ts, seq}             (after `sub` with topic prefixes)
 */

export type Mode = "paper" | "live";
export type Lane = "fresh" | "momentum" | "bonding" | "copy" | "watch";

/* ───────────────────────────── Trenches ───────────────────────────── */

export interface TokenSnap {
  mint: string;
  symbol: string;
  name: string;
  image?: string; // https URL, optional
  creator: string;
  createdAt: number;
  ageSec: number;
  pool: "pump" | "pump-amm" | string;
  bonded: boolean;
  bondingPct: number; // 0–100 progress to migration
  priceSol: number;
  mcapSol: number;
  mcapUsd: number;
  vol: { m1: number; m5: number; total: number };
  txns: { buysM1: number; sellsM1: number; buysM5: number; sellsM5: number; total: number };
  traders: { unique: number; buyersM5: number };
  /** Fees actually paid on this coin (protocol + creator), from on-chain trade events. */
  fees: {
    totalSol: number;
    m1: number;
    m5: number;
    ratePct: number; // fees ÷ volume, percent
    growth: number; // fee velocity now vs the previous window; < 1 means fees are stalling
  };
  // Holder structure; undefined when the source has no data (never fake a 0).
  devPct?: number;
  top10Pct?: number;
  bundlePct?: number;
  sniperPct?: number;
  insiderPct?: number;
  phishingPct?: number;
  freshWalletPct?: number;
  devSold?: boolean;
  devPrior?: { launched: number; bonded: number; rugged: number };
  smart: { buys: number; kolBuys: number; trackedBuys: number; wallets: string[] };
  socials: { twitter?: string; telegram?: string; website?: string };
  x?: { handle?: string; followers?: number; notableFollowers?: string[]; renames?: number; mentionsM5?: number; score?: number };
  segments: string[]; // narrative buckets, e.g. ["ai", "animal"]
  hype: number; // 0–100
  score: number; // 0–100 composite entry score
  lane: Lane;
  flags: string[]; // "FEES_STALL" | "BUNDLE_HIGH" | "DEV_SOLD" | "NO_SOCIALS" | "PHISHING" | "RUG_DEV" | …
  enriched: { gmgn: boolean; x: boolean };
  updatedAt: number;
  /** Where the coin is in its life on the board: new | bonding (past half its curve) | migrated. */
  stage?: "new" | "bonding" | "migrated";
  /** Rank on the market data source's 1m/5m trending list (1–10 minute old coins), when it is on it. */
  trendRank?: number;
  /** A DEX Screener profile, ad, trending bar or boost was paid for. */
  dexPaid?: boolean;
  /** Share (%) of the launch candle's rise the coin still holds. */
  firstHoldPct?: number;
}

/** Why the agent acted. Every decision is filed. */
export interface Decision {
  id: string;
  at: number;
  mint: string;
  symbol: string;
  action: "enter" | "skip" | "clip" | "exit" | "rotate" | "hold" | "extend";
  lane: Lane;
  score: number;
  reasons: string[]; // short machine-ish phrases, most important first
  signals: Record<string, number | string | boolean>; // feature values at decision time
  ms: number; // decision latency
}

export interface Fill {
  id: string;
  at: number;
  side: "buy" | "sell";
  sol: number; // SOL spent (buy) or received (sell), after fees
  tokens: number;
  priceSol: number; // effective price incl. impact
  feeSol: number; // protocol + creator + priority + tip
  slipPct: number;
  latencyMs: number;
  reason: string; // "entry" | "clip25" | "stop" | "floor" | "fee_stall" | "rotate" | "timeout" | "manual" | …
  sig?: string; // live only
}

export interface Position {
  id: string;
  mint: string;
  symbol: string;
  name: string;
  mode: Mode;
  lane: Lane;
  status: "open" | "closed";
  openedAt: number;
  closedAt?: number;
  sizeSol: number; // SOL committed at entry
  tokens: number; // tokens still held
  avgEntry: number; // SOL per token
  priceSol: number; // last mark
  valueSol: number; // mark value of what is still held
  realizedSol: number; // SOL back from sells so far
  pnlSol: number; // realized + unrealized − cost
  pnlPct: number;
  peakPct: number; // best pnl % seen
  state: "probing" | "running" | "runner" | "exiting"; // runner = after a clip, on the floor/timer rule
  runnerUntil?: number;
  segments: string[];
  entryScore: number;
  fills: Fill[];
  decisionIds: string[];
  memoryId?: string;
  exitReason?: string;
}

export interface Portfolio {
  mode: Mode;
  startSol: number;
  cashSol: number;
  equitySol: number; // cash + open positions at mark
  equityUsd: number;
  solUsd: number;
  goalUsd: number; // 100_000 by default
  goalPct: number;
  cycle: number; // how many times the goal has been reached and reset
  open: number;
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  realizedSol: number;
  feesSol: number;
  bestPct: number;
  worstPct: number;
  updatedAt: number;
}

export interface EquityPoint { at: number; equitySol: number }

export interface TrenchStatus {
  running: boolean;
  mode: Mode;
  strategy: string;
  sources: { tape: "live" | "replay" | "off"; rpc: boolean; pumpportal: boolean; gmgn: boolean; x: boolean };
  tracked: number; // tokens under watch
  eventsPerSec: number;
  lagMs: number;
  decisionsPerMin: number;
  since?: number;
}

/* ─────────────────────────── Wallet tracker ───────────────────────── */

export interface TrackedWallet {
  address: string;
  label?: string;
  source: "top_trader" | "kolscan" | "smart_money" | "manual";
  tags: string[];
  addedAt: number;
  lastActiveAt?: number;
  pnl12hSol?: number;
  winRate?: number;
  trades12h?: number;
  confidence: number; // 0–100; copy-buys unlock at the configured threshold
  status: "watching" | "trusted" | "muted";
  hits: number; // times we saw this wallet early in a coin that paid
  misses: number;
  note?: string;
}

export interface WalletSignal { at: number; address: string; label?: string; side: "buy" | "sell"; mint: string; symbol: string; sol: number; confidence: number }

export interface KolRow {
  rank: number;
  address: string;
  name: string;
  twitter?: string;
  telegram?: string;
  profitSol: number;
  wins: number;
  losses: number;
  timeframe: "daily" | "weekly" | "monthly";
  tracked: boolean;
}

export interface XPost {
  id: string;
  at: number;
  handle: string;
  name?: string;
  text: string;
  url?: string;
  likes?: number;
  reposts?: number;
  followers?: number;
  mints: string[]; // contract addresses found in the post
  cashtags: string[];
  watch?: string; // which watch matched
  media?: string[]; // https image URLs attached to the post (photos, or a video's still), first is the main one
  links?: string[]; // expanded outside links in the post (never t.co, never x.com/twitter.com)
  source?: "x" | "xai"; // which key found it: the X API, or xAI live search
}

/* ───────────────────────────── Memory ─────────────────────────────── */

export type MemoryKind = "trade" | "lesson" | "token" | "wallet" | "segment" | "note" | "chat" | "sim";

export interface Memory {
  id: string;
  kind: MemoryKind;
  title: string;
  summary: string; // one or two lines; what shows on hover
  body: string; // markdown; the full record
  segments: string[];
  tags: string[];
  importance: number; // 0–1; drives cell size
  valence: number; // −1 … 1 (loss … win); drives cell colour
  mint?: string;
  symbol?: string;
  wallet?: string;
  positionId?: string;
  pnlSol?: number;
  pnlPct?: number;
  createdAt: number;
  recalls: number; // times the agent pulled it back
  lastRecallAt?: number;
  file?: string; // path of the filed markdown copy
}

export interface MemoryLink { a: string; b: string; rel: "segment" | "token" | "wallet" | "lesson" | "follows" | "similar"; weight: number }
export interface MemoryGraph { nodes: Pick<Memory, "id" | "kind" | "title" | "summary" | "segments" | "importance" | "valence" | "pnlPct" | "createdAt" | "recalls">[]; links: MemoryLink[] }
export interface SegmentStat { segment: string; trades: number; wins: number; winRate: number; pnlSol: number; avgPct: number; avgHoldSec: number; lastAt: number }

/* ───────────────────────────── Sim lab ────────────────────────────── */

export interface SimRun {
  id: string;
  name: string;
  strategy: string;
  params: Record<string, number | string | boolean>;
  source: "live" | "replay";
  tape?: string;
  startedAt: number;
  endedAt?: number;
  minutes: number;
  status: "running" | "done" | "failed" | "stopped";
  progress: number; // 0–1
  result?: SimResult;
}

export interface SimResult {
  startSol: number;
  endSol: number;
  pnlSol: number;
  pnlPct: number;
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  avgWinPct: number;
  avgLossPct: number;
  bestPct: number;
  worstPct: number;
  maxDrawdownPct: number;
  feesSol: number;
  avgHoldSec: number;
  skipped: number;
  failedFills: number;
  rugs?: number; // coins bought that traded 70% or more below the entry within 10 minutes of the buy
  equity: EquityPoint[];
  byLane: Record<string, { trades: number; pnlSol: number; winRate: number }>;
  byExit: Record<string, { trades: number; pnlSol: number }>;
}

/** What a group of coins did in the minutes after a decision (sim.skips). Percentages of the group's coins. */
export interface SkipGroup {
  coins: number;
  up25BeforeDown10Pct: number; // rose 25% before falling 10%
  down10FirstPct: number; // the reverse: a −10% stop would have hit
  reached50Pct: number;
  reached100Pct: number;
  ruggedPct: number; // traded 70% or more below the reference price
  bondedPct: number;
  endedDownPct: number;
  medianPeakPct: number;
  medianEndPct: number;
  meanEndPct: number;
}
export interface SkipCoin {
  mint: string; symbol: string; kind: "skip" | "guard" | "enter"; key: string; sole: boolean; lane: Lane; score: number; at: number; reasons: string[];
  peakPct: number; lowPct: number; endPct: number; first: "up" | "down" | "neither"; rugged: boolean; bonded: boolean; peakSec: number; watchedSec: number;
  bondingPct?: number; feesTotal?: number; chgM1?: number; ageSec?: number;
}
export interface SkipReport {
  tape: string;
  meta: { events: number; tapeMinutes: number; strategy: string; delayMs: number; horizonMin: number; minWatchMin: number; rugDropPct: number; decisions: number; tooLate: number };
  groups: Record<string, SkipGroup>; // "skipped", "entered", one per guard ("fee_bonding", "parabolic", …) and "only_<guard>"
  coins: SkipCoin[]; // the coins of `group` when one was asked for
}
export interface SimVariant { name: string; params: Record<string, number | string | boolean> }
/** One variant on one tape, averaged over the seeds. */
export interface VariantResult extends SimVariant {
  runs: number; pnlSol: number; pnlSolMin: number; pnlSolMax: number; trades: number; winRate: number;
  worstPct: number; bestPct: number; maxDrawdownPct: number; maxDrawdownWorstPct: number; rugs: number; feesSol: number;
}
export interface CompareReport { strategy: string; seeds: number[]; tapes: { tape: string; minutes: number; startedAt: number; variants: VariantResult[] }[]; limits: string[] }

/* ───────────────────────── Cooking (launching coins) ───────────────── */

export type LaunchDex = "pump" | "bonk" | "bags"; // every Solana launchpad the market data source can create on
export type BundleRoute = "none" | "gmgn" | "seed"; // gmgn: extra trading wallets in the create call; seed: vault wallets through PumpPortal + Jito

/**
 * One timed or price sell placed with the launch. At least one is needed before the agent may launch on its own.
 * `pct` is always a positive size: take_profit 100 = sell at +100%, stop 40 = sell after a 40% drop from the entry price.
 */
export interface ExitRule { type: "delay" | "take_profit" | "stop"; delaySec?: number; pct?: number; sellPct: number }

/** Launch settings (config namespace "cook"). ◆ = can only be changed on the Mac. */
export interface CookSettings {
  enabled: boolean; // the cooking switch: the agent and the phone may prepare and launch. The phone can always turn it off; turning it on from the phone needs remote.perms.cook
  armed: boolean; // ◆ real launches. While false every launch is a dry run that sends nothing (set with cook.arm, never here)
  agentLaunch: "off" | "ask" | "auto"; // the agent's own launches: never, ask the owner first, or launch inside the limits ("auto" ◆)
  dex: LaunchDex;
  buySol: number; // the creator's first buy
  slippagePct: number; // 0 = let the market data source choose
  priorityFeeSol: number;
  tipSol: number;
  antiMev: boolean;
  description: "post" | "model" | "none"; // where the coin's description comes from
  defaults: { website: string; telegram: string };
  exit: ExitRule[];
  budgets: { launchesPerDay: number; solPerDay: number; maxBuySol: number }; // ◆ limits for every launch, whoever asks
  /** Which posts the agent may launch from when agentLaunch is not "off". */
  x: { watches: string[]; minFollowers: number; minLikes: number; requireImage: boolean; keywords: string[]; blockWords: string[]; cooldownMin: number; maxAgeMin: number };
  bundle: { route: BundleRoute; buySolEach: number; snipe: boolean; gmgnWallets: string[] /* ◆ extra trading wallet addresses */ };
  copyCheck: { enabled: boolean; blockAbove: number }; // refuse an agent launch when this many coins already use the ticker or name (0 = warn only)
  proposalMin?: number; // ask-first: minutes a proposal waits for an answer (default 15)
}

/** Coins that already exist for the same post or ticker. */
export interface CopyCheck { count: number; firstAt?: number; firstMint?: string; examples: { mint: string; symbol: string; name: string; createdAt: number; mcapUsd?: number }[]; checkedAt: number; source: string }

/** A launch form, filled in from a post or by hand. Editable until launched. */
export interface LaunchDraft {
  id: string;
  at: number;
  by: "owner" | "agent";
  post?: { id: string; handle: string; url: string; text: string };
  name: string; // ≤ 32 characters
  symbol: string; // ≤ 10 characters, upper case, no $
  description: string;
  image?: { url?: string; path?: string; mime?: string; bytes?: number }; // url: from the post; path: a file the owner added (inside the data folder)
  twitter?: string; // the post's URL
  website?: string;
  telegram?: string;
  dex: LaunchDex;
  buySol: number;
  exit: ExitRule[];
  bundle: { route: BundleRoute; wallets: string[]; buySolEach: number; snipe: boolean };
  why?: string; // the model's one-line reason for the name and ticker
  copies?: CopyCheck;
  notes?: string[]; // plain sentences about what could not be filled in (no picture, no name found)
  status: "draft" | "proposed" | "launched" | "discarded";
}

export interface CostPreview { buySol: number; bundleSol: number; feesSol: number; totalSol: number; walletSol?: number; enough?: boolean; /** where the numbers come from, and warnings, as plain sentences */ notes?: string[] }

/** One launch in the ledger: what it cost, what came back. */
export interface Launch {
  id: string;
  at: number;
  by: "owner" | "agent";
  via: "desktop" | "cli" | "agent" | "remote" | "telegram";
  dryRun: boolean;
  status: "pending" | "sent" | "live" | "failed" | "dry_run";
  dex: LaunchDex;
  name: string;
  symbol: string;
  mint?: string;
  post?: LaunchDraft["post"];
  image?: string;
  wallet: string; // creator wallet
  bundle: { route: BundleRoute; wallets: string[]; buySolEach: number };
  exit: ExitRule[];
  cost: CostPreview;
  /** Ledger, all in SOL. pnl = sold + creatorFees + held − spent. */
  ledger: { spentSol: number; soldSol: number; creatorFeesSol: number; unclaimedFeesSol: number; heldSol: number; pnlSol: number; updatedAt: number };
  sig?: string;
  error?: string;
  preview?: string; // dry runs: the request that would have been sent, without secrets
  exits?: { rule: string; done: boolean; result?: string }[]; // the exit plan's progress, one line per rule
  proposalId?: string; // ask-first: this launch waits for cook.decide (status "pending", not in the ledger yet)
}

/** Ask-first: the agent wants to launch and waits for the owner. */
export interface LaunchProposal { id: string; at: number; draft: LaunchDraft; cost: CostPreview; reason: string; expiresAt: number; status: "pending" | "approved" | "skipped" | "expired"; launchId?: string; error?: string }

export interface CookStatus {
  enabled: boolean;
  armed: boolean;
  agentLaunch: CookSettings["agentLaunch"];
  dexes: { id: LaunchDex; name: string }[];
  wallet: string; // the trading wallet launches are created from ("" when none is set)
  ready: { gmgnKeys: boolean; wallet: boolean; exitPlan: boolean; model: boolean; missing: string[] /* whole plain sentences, shown as they are */ };
  today: { launches: number; sol: number; launchesLeft: number; solLeft: number };
  proposals: number; // waiting for an answer
  exercised: { gmgn: boolean; seedBundle: boolean }; // false until that route has completed a real launch on this Mac
}

/* ───────────────────────── Vault and bundle wallets ────────────────── */

export interface VaultWallet {
  address: string;
  role: "vault" | "bundle" | "gmgn"; // gmgn: trading wallet; Aether holds no key for it, money can only go in
  index: number; // derivation index: 0 = vault, 1… = bundle wallets; −1 for gmgn
  label: string;
  active: boolean; // bundle wallets: used for the next bundled launch
  sol: number; // last known balance
  balanceAt: number;
}

export interface VaultStatus {
  ready: boolean; // the master seed exists in the Keychain
  seedBackedUp: boolean; // the owner has seen and confirmed the recovery phrase
  armed: boolean; // real transfers. While false every transfer is a dry run (vault.arm, Mac only)
  vault: VaultWallet;
  gmgn: VaultWallet | null; // null until a trading wallet address is set on the Mac
  wallets: VaultWallet[]; // bundle wallets
  agent: { authority: boolean; dailySol: number; usedTodaySol: number }; // may the agent move money inside the vault, and how much a day
  rpc: "custom" | "public";
  exercised: boolean; // false until a real transfer has confirmed on this Mac
  maxWallets: number;
  problem?: string; // while not ready: why, in plain words
}

export interface VaultTransfer {
  id: string;
  at: number;
  by: "owner" | "agent";
  via: "desktop" | "cli" | "agent" | "remote";
  from: string;
  to: string;
  sol: number;
  kind: "fund" | "distribute" | "sweep" | "to_gmgn" | "withdraw";
  status: "dry_run" | "sent" | "confirmed" | "failed";
  sig?: string;
  error?: string;
}

/* ───────────────────────────── Remote ─────────────────────────────── */

/** What a paired phone may do (config namespace "remote", Mac only). Reading is always allowed once paired. */
export interface RemotePerms {
  chat: boolean; // talk to the agent
  trade: boolean; // start and stop the trader, buy and sell on paper
  liveTrade: boolean; // the same with real money while the Mac is armed
  cook: boolean; // turn cooking on, edit launch settings, launch
  vault: boolean; // bundle wallets and vault moves (always behind the authenticator)
  approve: boolean; // answer the agent's approval requests (shell, AppleScript …)
}

export interface RemoteDevice { id: string; name: string; account: string; addedAt: number; lastSeenAt?: number; online: boolean }

export interface RemoteStatus {
  enabled: boolean;
  relayUrl: string;
  state: "off" | "connecting" | "online" | "offline" | "error";
  agentId?: string;
  name: string; // how this agent is called on the phone
  owner?: string; // the account it is paired with (a label such as an email or @handle)
  devices: RemoteDevice[];
  sessions: number; // phones connected right now
  perms: RemotePerms;
  otp: { enrolled: boolean; windowSec: number; forLive: boolean };
  notify: { level: "full" | "private" | "off"; trades: boolean; approvals: boolean; launches: boolean; errors: boolean };
  /** Present while a pairing code is open. `request` appears when a phone has typed the code: compare `sas` with the phone, then answer with remote.pair.confirm. */
  pairing?: { code: string; expiresAt: number; request?: { id: string; account: string; deviceName: string; sas: string } };
  lastError?: string;
}

/** Every action a phone asked for, allowed or refused. */
export interface RemoteLogEntry { id: string; at: number; device: string; method: string; summary: string; ok: boolean; code?: string; otp: boolean }

export interface TotpStatus { enrolled: boolean; enrolledAt?: number; pending: boolean }

/* ─────────────────────────── Agent / OS ───────────────────────────── */

export type AgentState = "idle" | "watching" | "thinking" | "acting" | "trading" | "listening" | "speaking" | "error";

/** One line of the agent's visible reasoning. Drives the orb, the thought lines and the flight recorder. */
export interface Thought {
  id: string;
  at: number;
  kind: "observe" | "think" | "decide" | "act" | "recall" | "warn";
  text: string;
  source: "trench" | "chat" | "wallets" | "intel" | "voice" | "system";
  refs: Ref[]; // what the thought is about; the UI draws lines to these
  intensity: number; // 0–1
}

export interface Ref { type: "token" | "position" | "memory" | "wallet" | "post" | "app"; id: string; label?: string }

/** The agent doing something in the UI; the desktop moves its pointer there. */
export interface AgentAction {
  id: string;
  at: number;
  app: AppId; // window to bring forward (opened if closed)
  /** Matches a data-aether-target="…" attribute: "token:<mint>", "position:<id>", "memory:<id>", "wallet:<address>",
   *  "post:<id>", "app:<appId>", "approval:<id>", "btn:buy", "btn:close:<positionId>", "btn:clip:<positionId>", "orb". */
  target?: string;
  verb: "open" | "focus" | "click" | "type" | "read" | "buy" | "sell" | "scan";
  label: string; // shown next to the pointer
  params?: Record<string, string | number | boolean>;
  status: "start" | "done" | "fail";
}

export type AppId =
  | "trenches" | "positions" | "brain" | "memory" | "chat" | "x" | "kolscan" | "wallets" | "simlab"
  | "skills" | "keys" | "settings" | "recorder" | "voice" | "telegram" | "security" | "files" | "terminal"
  | "launch" | "vault" | "remote";

export interface Approval {
  id: string;
  at: number;
  tool: string; // "shell" | "applescript" | "mac_type" | "fs_write" | …
  title: string; // one line: what the agent wants to do
  detail: string; // the exact command, script or text
  risk: "low" | "medium" | "high";
  via?: ChatMessage["via"];
  expiresAt: number;
  status: "pending" | "allowed" | "denied" | "expired";
}

export interface ChatMessage {
  id: string;
  sessionId: string;
  role: "user" | "assistant";
  text: string;
  at: number;
  via?: "desktop" | "cli" | "orb" | "voice" | "telegram" | "remote";
  tools?: ToolCall[];
  thinking?: string;
  done: boolean;
}
export interface ToolCall { id: string; name: string; input: unknown; output?: string; status: "running" | "ok" | "error"; ms?: number }
export interface ChatSession { id: string; title: string; createdAt: number; updatedAt: number; messages: number }

export interface Skill { id: string; name: string; description: string; source: "builtin" | "gmgn" | "user"; enabled: boolean; tools: string[]; body?: string }

export interface SecurityReport { ok: boolean; ports: string[]; checks: { id: string; label: string; ok: boolean; detail: string | null; /** the owner's own switch: a caution when not ok, never a failure */ soft?: boolean }[] }
export interface KeyStatus { [name: string]: boolean }
export interface SysStatus {
  version: string; pid: number; uptimeSec: number; modules: string[]; clients: string[]; mode: Mode; keys: KeyStatus;
  host: { platform: string; arch: string; node: string; cpus: number; memGb: number }; rssMb: number; now: number;
}

/* ───────────────────────────── RPC map ────────────────────────────── */

export interface Rpc {
  // sys (core/src/sys)
  "sys.status": [{}, SysStatus];
  "sys.security": [{}, SecurityReport];
  "sys.ping": [{}, { pong: number }];
  "sys.methods": [{}, string[]];
  "sys.config.get": [{ ns?: string }, Record<string, unknown>];
  "sys.config.set": [{ ns: string; patch: Record<string, unknown> }, Record<string, unknown>];
  "sys.config.reset": [{ ns: string }, Record<string, unknown>];
  "sys.keys.status": [{}, KeyStatus];
  "sys.keys.names": [{}, string[]];
  "sys.keys.set": [{ name: string; value: string }, { ok: true }];
  "sys.keys.delete": [{ name: string }, { ok: true }];

  // trench (core/src/trench)
  "trench.status": [{}, TrenchStatus];
  "trench.start": [{ strategy?: string }, TrenchStatus];
  "trench.stop": [{}, TrenchStatus]; // stops new entries; open positions are still managed to their exits
  "trench.feed": [{ lane?: Lane | "all"; limit?: number; sort?: "score" | "age" | "vol" | "fees" }, TokenSnap[]];
  "trench.token": [{ mint: string }, { token: TokenSnap; decisions: Decision[]; position?: Position; memories: Memory[] } | null];
  "trench.decisions": [{ limit?: number; mint?: string }, Decision[]];
  "trench.strategies": [{}, { id: string; name: string; description: string; params: Record<string, number | string | boolean> }[]];

  // trade (core/src/trench)
  "trade.positions": [{ status?: "open" | "closed" | "all"; limit?: number; offset?: number }, Position[]];
  "trade.get": [{ id: string }, Position | null];
  "trade.close": [{ id: string; pct?: number }, Position];
  /** A manual buy by the owner (desktop, CLI, phone). Paper: filled by the simulator against the live market. Live: only while armed, capped by trench.liveMaxSol. Refused for the agent, which trades through its strategy. */
  "trade.buy": [{ mint: string; sol: number }, Position];
  "trade.arm": [{ mode: Mode; confirm?: string }, { mode: Mode }]; // live needs confirm === "ARM LIVE", both market data keys and trench.liveWallet; E_BUSY while positions are open
  "portfolio.get": [{}, Portfolio];
  "portfolio.equity": [{ sinceMs?: number; points?: number }, EquityPoint[]];
  "portfolio.reset": [{ startSol?: number }, Portfolio]; // paper only; without startSol: the start balance set on the strategy in use
  "portfolio.deposit": [{ sol: number }, Portfolio]; // paper only; adds cash and moves the basis (startSol) by the same amount

  // wallets (core/src/trench)
  "wallets.list": [{ status?: TrackedWallet["status"] | "all" }, TrackedWallet[]];
  "wallets.get": [{ address: string }, { wallet: TrackedWallet; signals: WalletSignal[]; memories: Memory[] } | null];
  "wallets.track": [{ address: string; label?: string; source?: TrackedWallet["source"] }, TrackedWallet];
  "wallets.untrack": [{ address: string }, { ok: true }];
  "wallets.signals": [{ limit?: number }, WalletSignal[]];

  // memory (core/src/memory)
  "memory.search": [{ q?: string; kind?: MemoryKind; segment?: string; mint?: string; wallet?: string; limit?: number; offset?: number }, Memory[]];
  "memory.get": [{ id: string }, { memory: Memory; links: (MemoryLink & { other: Pick<Memory, "id" | "kind" | "title" | "valence"> })[] } | null];
  "memory.graph": [{ limit?: number; sinceMs?: number }, MemoryGraph];
  "memory.stats": [{}, { total: number; byKind: Record<string, number>; segments: SegmentStat[]; lastAt?: number }];
  "memory.add": [{ kind: MemoryKind; title: string; body: string; summary?: string; segments?: string[]; tags?: string[]; importance?: number }, Memory];
  "memory.delete": [{ id: string }, { ok: true }];

  // sim (core/src/trench)
  "sim.run": [{ strategies?: string[]; minutes?: number; source?: "live" | "replay"; tape?: string; startSol?: number; seed?: number; params?: Record<string, unknown> }, SimRun[]]; // same tape + seed = same numbers
  "sim.list": [{ limit?: number }, SimRun[]];
  "sim.get": [{ id: string }, SimRun | null];
  "sim.stop": [{ id?: string }, { ok: true }];
  "sim.skips": [{ tape?: string; strategy?: string; params?: Record<string, unknown>; group?: string; horizonMin?: number }, SkipReport]; // what skipped coins did next
  "sim.compare": [{ tapes?: string[]; strategy?: string; variants?: SimVariant[]; seeds?: number[]; startSol?: number }, CompareReport]; // each variant alone on its own market
  "sim.tapes": [{}, { name: string; minutes: number; events: number; sizeMb: number; recordedAt: number }[]];
  "sim.record": [{ minutes: number; name?: string }, { name: string }];

  // intel (core/src/intel)
  "x.feed": [{ limit?: number; watch?: string }, XPost[]];
  "x.watches": [{}, { id: string; kind: "handle" | "query" | "list"; value: string; enabled: boolean }[]];
  "x.watch.add": [{ kind: "handle" | "query" | "list"; value: string }, { id: string }];
  "x.watch.remove": [{ id: string }, { ok: true }];
  "x.account": [{ handle: string }, { handle: string; name?: string; followers?: number; created?: number; notableFollowers: string[]; score: number } | null];
  "x.status": [{}, { configured: boolean; ok: boolean; lastError?: string; requestsToday: number; watches: number }];
  "kol.leaderboard": [{ timeframe?: "daily" | "weekly" | "monthly"; limit?: number }, KolRow[]];
  "kol.refresh": [{}, { rows: number; at: number }]; // E_UPSTREAM when kolscan could not be read (old rows are kept)
  "kol.status": [{}, { at: number; lastError?: string }];
  "x.search": [{ query: string; sinceSec?: number }, { count: number; posts: XPost[] }];
  "x.poll": [{}, { fresh: number }]; // poll every watch once, now

  // agent (core/src/agent)
  "chat.send": [{ sessionId?: string; text: string; via?: ChatMessage["via"] }, { sessionId: string; messageId: string; userMessageId: string }]; // reply streams as chat.* events
  "chat.stop": [{ sessionId: string }, { ok: true }];
  "chat.sessions": [{}, ChatSession[]];
  "chat.history": [{ sessionId: string; limit?: number }, ChatMessage[]];
  "chat.delete": [{ sessionId: string }, { ok: true }];
  "agent.state": [{}, { state: AgentState; detail: string; thoughts: Thought[] }];
  "agent.thoughts": [{ limit?: number }, Thought[]];
  /** Risky tools (shell, AppleScript, typing into other apps) wait for the owner. Any client may answer. */
  "agent.approvals": [{}, Approval[]];
  "agent.approve": [{ id: string; allow: boolean; always?: boolean }, { ok: true }];
  "skills.list": [{}, Skill[]];
  "skills.get": [{ id: string }, Skill | null];
  "skills.toggle": [{ id: string; enabled: boolean }, Skill];
  "skills.rescan": [{}, { skills: number }]; // re-read the skills folder in the data folder
  "llm.status": [{}, { available: boolean; provider?: "anthropic" | "openrouter" | "none"; providers?: { anthropic: boolean; openrouter: boolean; xai: boolean }; models: Record<string, unknown>; usage: { calls: number; failed: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; lastError: string | null; lastAt: number } }];
  "llm.test": [{}, { ok: boolean; ms: number; reply: string | null; error?: string }]; // one real round trip
  /** The desktop tells the agent what is on screen, so it can refer to and drive the windows. */
  "os.report": [{ open: AppId[]; focused?: AppId }, { ok: true }];
  "files.list": [{ path?: string }, { path: string; entries: { name: string; dir: boolean; size: number; mtime: number }[] }]; // inside the workspace only
  "files.read": [{ path: string }, { path: string; text: string; truncated: boolean }];

  // cook (core/src/cook). "Mac only" = E_FORBIDDEN unless the desktop app or the terminal asks.
  "cook.status": [{}, CookStatus];
  "cook.settings.get": [{}, CookSettings];
  /** Fields marked ◆ in CookSettings are Mac only; `armed` is refused for everyone (cook.arm). The agent cannot call this. */
  "cook.settings.set": [{ patch: Partial<CookSettings> }, CookSettings];
  /** Real launches on or off. Mac only. On needs confirm === "ARM LAUNCH", both market data keys and a trading wallet. */
  "cook.arm": [{ on: boolean; confirm?: string }, CookStatus];
  /** Fill a launch form from a post (name and ticker from the model, image, links) or start an empty one. */
  "cook.draft": [{ postId?: string; text?: string; url?: string; by?: "owner" | "agent" }, LaunchDraft];
  "cook.draft.get": [{ id: string }, LaunchDraft | null];
  "cook.draft.update": [{ id: string; patch: Partial<Pick<LaunchDraft, "name" | "symbol" | "description" | "twitter" | "website" | "telegram" | "dex" | "buySol" | "exit" | "bundle">> }, LaunchDraft];
  /** Replace the picture: a base64 image up to 2 MB (png, jpg, gif, webp), or an https URL, or neither to remove it. */
  "cook.draft.image": [{ id: string; base64?: string; mime?: string; url?: string; /** a file on the Mac (Mac callers only) */ path?: string }, LaunchDraft];
  "cook.draft.discard": [{ id: string }, { ok: true }];
  "cook.drafts": [{ limit?: number }, LaunchDraft[]];
  "cook.check": [{ symbol?: string; name?: string; url?: string }, CopyCheck];
  "cook.cost": [{ id: string }, CostPreview];
  /** Launch a draft. Dry run unless armed. E_DISARMED when cooking is off, E_LIMIT over a budget, E_CONFIG when something is missing. */
  "cook.launch": [{ id?: string; draftId?: string }, Launch]; // either name for the draft's id
  "cook.launches": [{ limit?: number; offset?: number }, Launch[]];
  "cook.get": [{ id: string }, Launch | null];
  "cook.refresh": [{ id?: string }, Launch[]]; // re-read holdings and fees for one launch or all recent ones
  "cook.claim": [{ id: string }, Launch]; // collect creator fees
  "cook.sweep": [{ id: string }, Launch & { error?: string }]; // sell what the bundle wallets hold of this coin and send their SOL back to the vault
  "cook.proposals": [{ status?: LaunchProposal["status"] | "all" }, LaunchProposal[]];
  "cook.decide": [{ id: string; approve: boolean }, LaunchProposal]; // answering an ask-first launch; the agent cannot call this
  /** Stop everything: trader off, agent launches off, cooking off, every open position and launched coin sold. Any owner client. */
  "cook.panic": [{}, { stopped: boolean; closed: number; sold: number; errors: string[] }];

  // vault (core/src/vault)
  "vault.status": [{ refresh?: boolean }, VaultStatus];
  /** The trading wallet address money may be sent to. Mac only. Also sets trench.liveWallet when that is empty. */
  "vault.gmgn.set": [{ address: string }, VaultStatus];
  "vault.wallet.create": [{ label?: string; count?: number }, VaultStatus]; // new bundle wallet(s); refused for the agent
  "vault.wallet.set": [{ address: string; active?: boolean; label?: string }, VaultStatus]; // refused for the agent
  /** Move SOL between the vault, bundle wallets and the trading wallet. `from` can never be the trading wallet; `to` can never be outside. sol: "all" leaves the wallet empty. Dry run unless armed. */
  "vault.transfer": [{ from: string; to: string; sol: number | "all" }, VaultTransfer];
  "vault.distribute": [{ solEach: number; wallets?: string[] }, VaultTransfer[]]; // vault → each active (or listed) bundle wallet
  "vault.sweep": [{ wallets?: string[] }, VaultTransfer[]]; // bundle wallets → vault
  /** Send SOL to an outside address. Mac only, confirm === "WITHDRAW". */
  "vault.withdraw": [{ from: string; to: string; sol: number | "all"; confirm: string }, VaultTransfer];
  "vault.transfers": [{ limit?: number }, VaultTransfer[]];
  /** Real transfers on or off. Mac only. On needs confirm === "ARM VAULT". */
  "vault.arm": [{ on: boolean; confirm?: string }, VaultStatus];
  /** May the agent move money inside the vault, and how much a day. Mac only. */
  "vault.authority": [{ on: boolean; dailySol?: number }, VaultStatus];
  /** Show the recovery phrase. Mac only, confirm === "SHOW SEED"; needs an authenticator code once one is enrolled. */
  "vault.seed.reveal": [{ confirm: string; code?: string }, { words: string[] }];
  "vault.seed.confirm": [{ words: Record<number, string> }, VaultStatus]; // the owner proves the backup by giving three of the words back (1-based positions)

  // remote (core/src/remote). Everything here except remote.status, remote.otp and remote.log is Mac only.
  "remote.status": [{}, RemoteStatus]; // a phone never sees `pairing`
  "remote.enable": [{ on: boolean; relayUrl?: string; name?: string }, RemoteStatus];
  "remote.pair.start": [{}, RemoteStatus]; // opens a pairing code for 5 minutes
  "remote.pair.cancel": [{}, RemoteStatus];
  "remote.pair.confirm": [{ id: string; allow: boolean }, RemoteStatus];
  "remote.device.remove": [{ id: string }, RemoteStatus];
  "remote.unpair": [{}, RemoteStatus]; // forget the account and every device
  "remote.perms": [{ patch: Partial<RemotePerms> }, RemoteStatus];
  "remote.settings": [{ patch: { otpWindowSec?: number; otpForLive?: boolean; notify?: Partial<RemoteStatus["notify"]> } }, RemoteStatus];
  "remote.log": [{ limit?: number }, RemoteLogEntry[]];
  /** A phone unlocks authenticator-gated actions for otp.windowSec seconds. Each code works once. Remote clients only. */
  "remote.otp": [{ code: string }, { ok: true; until: number }];
  "remote.notify.test": [{}, { ok: boolean; sent: number }];

  // totp (core/src/remote/totp.js). Enrolment happens on the Mac only, so a stolen phone session cannot add its own authenticator.
  "totp.status": [{}, TotpStatus];
  "totp.enroll.start": [{}, { secret: string; uri: string }]; // Mac only: otpauth:// URI for the QR code
  "totp.enroll.confirm": [{ code: string }, TotpStatus]; // Mac only
  "totp.disable": [{ code: string }, TotpStatus]; // Mac only

  // voice (core/src/voice) and telegram (core/src/telegram)
  "voice.status": [{}, VoiceStatus];
  "voice.start": [{ mode?: "push" | "background" }, VoiceStatus];
  "voice.stop": [{}, VoiceStatus];
  "voice.say": [{ text: string }, { ok: true }];
  /** Push-to-talk: down=true opens the mic, down=false ends the turn. E_NOT_READY when voice is off, E_BAD_REQUEST outside push mode. */
  "voice.ptt": [{ down: boolean }, { ok: true }];
  "voice.interrupt": [{}, { ok: true }]; // stop talking now
  "voice.voices": [{}, { default: string; voices: { name: string; id: string; lang: string; quality: string }[] }];
  "voice.models": [{}, { name: string; mb: number; installed: boolean; current: boolean }[]];
  /** Builds the audio helper and downloads the speech model. Progress arrives as voice.install events. */
  "voice.install": [{ model?: string }, { ok: boolean; steps: { step: string; ok: boolean; detail: string }[] }];
  "voice.transcribe": [{ path: string }, { text: string; ms: number; seconds: number }];
  /** Runs a recorded audio file through the whole pipeline with the microphone and speaker off (tests, demos). */
  "voice.simulate": [{ path: string; mode?: "push" | "background"; agent?: boolean; speed?: number }, Record<string, unknown>];
  /** pairCode is shown only to local clients; the owner sends it to the bot to pair a chat. */
  /**
   * `username` is the bot's own. `owner` is the one Telegram username the bot
   * answers (lower case, no @); without it nobody is answered and there is no
   * `pairCode`. A chat is `served` while its username is the owner's.
   */
  "telegram.status": [{}, { configured: boolean; running: boolean; username?: string; owner?: string; chats: { id: number; name: string; username?: string; served?: boolean }[]; pairCode?: string; lastError?: string }];
  /** Set the owner username ("@name", "t.me/name" or "name"; "" locks the bot). Refused for the agent, Telegram and voice. */
  "telegram.owner": [{ username: string }, Rpc["telegram.status"][1]];
  "telegram.start": [{}, { ok: true }];
  "telegram.stop": [{}, { ok: true }];
  "telegram.unpair": [{ id: number }, { ok: true }];
}

export interface VoiceStatus {
  state: "off" | "idle" | "listening" | "hearing" | "thinking" | "speaking";
  mode: "push" | "background";
  ready: boolean; // helper built, model present, mic permission granted
  missing: string[]; // what is not ready, in plain words
  stt: string; // e.g. "whisper small.en"
  tts: string; // e.g. "say (Samantha)"
  echoCancel: boolean;
  wakeWord: string;
  microphone: "authorized" | "denied" | "notDetermined" | "restricted" | "unknown"; // macOS attributes this to the app that launched aetherd
  stats?: { utterances: number; accepted: number; noise: number; echo: number; unaddressed: number; lastSttMs: number; floorDb: number };
  lastError?: string;
}

/* ───────────────────────────── Events ─────────────────────────────── */

export interface Events {
  "sys.ready": { version: string; modules: string[] };
  "sys.keys": KeyStatus;
  "config.changed": { ns: string; value: Record<string, unknown> };
  "log.line": { level: "info" | "warn" | "error"; scope: string; msg: string; ts: number };

  "agent.state": { state: AgentState; detail: string };
  "agent.thought": Thought;
  "agent.action": AgentAction;
  "agent.approval": Approval; // fired when created and again when resolved

  "trench.status": TrenchStatus;
  "trench.token": TokenSnap; // new or materially changed token in the feed (throttled per mint)
  "trench.drop": { mint: string; reason: string };
  "trench.decision": Decision;

  "trade.open": Position;
  "trade.update": Position; // mark/pnl change (throttled) or partial fill
  "trade.close": Position;
  "portfolio.update": Portfolio;

  "wallet.tracked": TrackedWallet;
  "wallet.update": TrackedWallet;
  "wallet.signal": WalletSignal;

  "memory.new": Memory;
  "memory.link": MemoryLink;
  "memory.recall": { id: string; by: Thought["source"] };

  "sim.progress": SimRun;
  "sim.done": SimRun;

  "x.post": XPost;
  "kol.update": { rows: number; at: number };

  "cook.status": CookStatus;
  "cook.draft": LaunchDraft; // created or changed
  "cook.proposal": LaunchProposal; // created and again when answered
  "cook.launch": Launch; // created and on every ledger or status change
  "vault.status": VaultStatus;
  "vault.transfer": VaultTransfer;
  "remote.status": RemoteStatus; // local clients only; never forwarded to a phone
  "remote.action": RemoteLogEntry;
  /** A phone tried something that needs an authenticator and none is enrolled: the Mac shows the enrolment screen. */
  "remote.otp.needed": { device: string; method: string };

  "chat.message": ChatMessage; // a new message (user echo, or assistant placeholder with done=false)
  "chat.delta": { sessionId: string; messageId: string; text?: string; thinking?: string };
  "chat.tool": { sessionId: string; messageId: string; tool: ToolCall };
  "chat.done": ChatMessage;

  "voice.state": { state: "off" | "idle" | "listening" | "hearing" | "thinking" | "speaking"; level?: number };
  "voice.transcript": { text: string; final: boolean; at: number };
  "voice.install": { stage: "model" | "helper" | "done"; pct: number; name?: string };

  "telegram.state": { running: boolean; username?: string; owner?: string };
  "telegram.paired": { id: number; name: string };

  /** Synthetic, made by the desktop main process (never by the daemon): the link to aetherd changed. */
  "desktop.link": { connected: boolean; daemon: "running" | "starting" | "down"; demo: boolean; note?: string };
}

/* ───────────────────────────── Errors ─────────────────────────────── */

/** Every RPC error is { code, message }. Messages are plain words and never contain secrets. */
export type ErrorCode =
  | "E_AUTH" | "E_NO_METHOD" | "E_BAD_REQUEST" | "E_FORBIDDEN" | "E_NOT_FOUND" | "E_BUSY" | "E_INTERNAL"
  | "E_NO_KEY" | "E_NOT_READY" | "E_UPSTREAM" | "E_CONFIG" | "E_LIMIT"
  | "E_NO_MARKET" | "E_DISARMED" | "E_LIVE_FAILED" | "E_LIVE_TIMEOUT"
  | "E_GMGN" | "E_GMGN_RATE" | "E_GMGN_TIMEOUT"
  /** Remote only. E_OTP_REQUIRED: send remote.otp first. E_OTP_SETUP: no authenticator yet, add one on the Mac. E_PERM: the Mac has not allowed this from a phone. */
  | "E_OTP_REQUIRED" | "E_OTP_SETUP" | "E_OTP_BAD" | "E_PERM" | "E_SOLANA";

