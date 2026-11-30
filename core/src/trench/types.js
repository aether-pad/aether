/**
 * types.js — what builder A added beyond shared/contract.ts, as JSDoc typedefs
 * (core/ has no TypeScript). Nothing here changes a contract shape; these are
 * extra inputs, services and config the lead may fold into the contract.
 */

/**
 * Config namespace "trench" (sys.config.get/set { ns: "trench" }).
 * @typedef {Object} TrenchConfig
 * @property {string}  strategy        main trader's strategy id ("balanced")
 * @property {boolean} running         engine was running; restarted at boot
 * @property {Object<string, {name?: string, description?: string, params: Object<string, number|string|boolean>}>} strategies  user overrides merged over the built-ins (also user-defined ids)
 * @property {number}  seed            PRNG seed for fills (paper failures)
 * @property {number}  feedMinScore    trench.token events / trench.feed (score sort) floor
 * @property {number}  tokenEventMs    per-mint throttle for trench.token
 * @property {number}  tradeEventMs    per-position throttle for trade.update
 * @property {"confirmed"|"processed"} rpcCommitment   logsSubscribe commitment ("processed" repeated ~48% of signatures on the public RPC)
 * @property {boolean} pumpportal      also subscribe PumpPortal creates
 * @property {number}  solUsdDefault   SOL/USD when every ticker fails
 * @property {string}  liveWallet      wallet bound to the market data key (required to arm live)
 * @property {number}  liveMaxSol      hard cap per live order
 * @property {number}  autoTrackKol    how many KOLscan leaders to track
 * @property {boolean} llmNarrative    ask ctx.services.llm for segments/hype
 * @property {number}  llmPerMin       LLM narrative budget
 * @property {number}  xPerMin         X account lookups budget
 * @property {boolean} gmgnEnrich      use the market data source for token risk / top traders / total fees when the key exists
 * @property {number}  narrateEyeScore score at which "caught my eye" is narrated
 * @property {"live"|"none"} tapeSource  "none" = no sockets; events only through services.trench._feed (tests, tools)
 */

/**
 * Strategy parameters (every key of BASE in strategies.js). Exposed in
 * trench.strategies[].params and accepted as sim.run { params } overrides.
 * Lanes are a comma list in `lanes`.
 * @typedef {Object<string, number|string|boolean>} StrategyParams
 */

/**
 * sim.run accepts `params.seed` (number) to pick the PRNG seed for that run.
 * Replays are deterministic for (tape, seed, params).
 */

/**
 * ctx.services.memory — beyond the contract:
 *   add(input) also takes: holdSec (number, for segment stats), features
 *     (Object<string, number>, links "similar" memories by cosine ≥ 0.97),
 *     meta (any JSON, stored not returned), of (memory id → "lesson" link), createdAt.
 *   recall(opts) also takes: kinds (MemoryKind[]) to filter.
 *   stats() → same as memory.stats; links(id) → links with `other`; delete(id) → boolean.
 */

/**
 * ctx.services.gmgn — beyond the contract: canTrade(): Promise<boolean>, status():
 *   { calls, fails, queued, coolingDownMs, lastError }.
 * Error codes: E_NO_KEY, E_GMGN, E_GMGN_RATE, E_GMGN_TIMEOUT, E_BAD_REQUEST.
 */

/**
 * ctx.services.trench:
 *   status(), start({strategy}), stop(), feed({lane, limit}), strategies(), portfolio(),
 *   positions(), decisions(n), token(mint) → TokenSnap | null,
 *   wallets: { list(status), track(address, {label, source}), untrack(address) },
 *   sim: { run(params), list() }, record({minutes, name}), limits: string[] (fill-model limits),
 *   _feed(event) (tests/tools), _market.
 */

/**
 * RPC error codes used: E_BAD_REQUEST, E_NOT_FOUND, E_BUSY, E_FORBIDDEN, E_NO_KEY,
 * E_CONFIG, E_NO_MARKET, E_DISARMED, E_LIMIT, E_LIVE_FAILED, E_LIVE_TIMEOUT.
 *
 * trench.stop semantics: entries stop at once; open positions keep being managed
 * to their exits, then the trader detaches. trade.arm refuses with E_BUSY while
 * positions are open. trade.close needs the engine running (E_NOT_FOUND otherwise).
 *
 * Decision.action "skip" is filed only when a coin scored past its lane's bar but a
 * guard (or a full book, or memory) said no; at most once a minute per coin.
 */
export {};
