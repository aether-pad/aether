# Aether architecture and contract

Aether is a local agent for one Mac: a daemon (`core/src/daemon.js`) that shows
the market on fifteen chains through a relay (Elysium is the default), watches
new coins directly on BNB Chain (Four.meme and Flap) and Solana (pump.fun),
paper-trades those two (live trading exists on Solana only), files everything
it does as memories, and can be talked to from a desktop app, a terminal,
voice, Telegram or a paired phone.

This page is for people who want to read or change the code. Data shapes, RPC
methods and events are in `shared/contract.ts`. That file is the source of
truth: the daemon, the desktop app and the phone app are all written against
it. If you add a field or a method, add it there first.

## Hard rules

1. **No listening ports. Ever.** No HTTP server, no dev server, no websocket
   server, no debug port. The daemon is reached only through its Unix socket.
   Outbound connections are fine. `sys.security` checks this at runtime.
2. **Secrets only in the macOS Keychain** through `ctx.keys` (`core/src/keychain.js`).
   Never write a key to a file, the database, a log line, an event or an error
   message. Never look for keys in other projects on this machine.
3. **Live trading stays disarmed.** Mode is `paper` unless `trade.arm` is called
   with `confirm: "ARM LIVE"`. Nothing in a test or a sim may place a real order.
4. **Never invent data.** A number the source does not have is `undefined` and
   the UI shows a dash. No placeholder rows in the real transport.
5. **Use a scratch home when you develop**: `AETHER_HOME=<temp dir>` and
   `AETHER_KEYCHAIN=memory`. That keeps a test daemon away from your real
   data, your real keys and your recovery phrase.

## Layout

```
shared/contract.ts        types, RPC map, events
docs/                     this file, the security model, the phone protocol
core/src/*.js             daemon, rpc, db, config, keys, policy
core/src/sys  llm  intel  agent  telegram  voice
core/src/memory           memory store, graph, recall
core/src/trench           tape, scorer, paper engine, sims (BNB Chain and Solana)
core/src/chain            the trader's chain, the read-only EVM RPC pool (BNB Chain, Elysium), EVM address
core/src/market           the chain list, market data for every chain through the relay,
                          relay-priced paper, Elysium network status
core/src/vault  cook      recovery phrase and wallets, coin launching
core/src/remote           the outbound phone link
core/skills/              skills the agent can read
core/test/                one file per area
desktop/                  Electron shell and the Aether desktop interface
```

The `aether` terminal client is a separate client of the same socket. It is
not part of this repository yet.

## The daemon

Node 24, ESM, no build step, no TypeScript in `core/`. `node:sqlite`, global
`fetch` and global `WebSocket` are available; prefer them to new dependencies.

A module is `core/src/<name>/index.js`:

```js
export async function register(ctx) {
  ctx.config.define("trench", { /* defaults */ });
  ctx.db.migrate("trench", [ "CREATE TABLE …", /* append-only steps */ ]);
  ctx.rpc.handle("trench.status", async (params, meta) => ({ … }));
  ctx.services.trench = { /* what other modules may call */ };
  return { async start() {}, async stop() {} };
}
```

Load order: `sys, llm, memory, intel, trench, agent, telegram, voice`. A module
may use the services of modules before it; treat every service as optional
(`ctx.services.llm?.json(...)`) so a missing key or module never breaks you.

`ctx`:

| field | what |
| --- | --- |
| `bus.emit(topic, data)` / `bus.on(topic or "*", fn)` | events; RPC clients subscribe by topic prefix |
| `rpc.handle(name, fn)` | register an RPC method; throw `new ctx.RpcError("E_CODE", "message")` for expected errors. `rpc.call(name, params)` calls one in-process, `rpc.has(name)` checks |
| `db` | `run/get/all(sql, ...params)`, `tx(fn)`, `migrate(module, steps)` |
| `config` | `define(ns, defaults)`, `get(ns)`, `set(ns, patch)`; changes emit `config.changed` |
| `keys` | `getKey(name)`, `hasKey(name)`; names in `KEY_NAMES` |
| `log` | `log("…")`, `.warn`, `.error`, `.child("scope")` |
| `think(kind, text, {source, refs, intensity})` | one line of visible reasoning (`agent.thought`) |
| `act(app, verb, label, {target, params, status})` | something the desktop should show the agent doing (`agent.action`) |
| `mind.setState(state, detail)` | `agent.state` |
| `paths` | `home, sock, token, db, memory, tapes, logs, skills, models, workspace` |
| `services` | published module APIs, listed next |

Services other modules can rely on:

```js
ctx.services.llm
  available(): Promise<boolean>
  json({ system, user, schema, model = "fast", maxTokens = 1024, timeoutMs = 8000 }): Promise<object | null>
  text({ system, user, model = "fast", maxTokens = 1024, timeoutMs = 20000 }): Promise<string | null>
  // null means "no key" or "failed"; never throws. model: "fast" (Haiku) | "chat" (Opus)

ctx.services.intel
  kol.wallets(): { address, name, twitter?, profitSol, wins, losses, timeframe }[]   // scraped KOLscan leaders, cached
  kol.get(address): row | undefined
  x.available(): Promise<boolean>
  x.account(handle): Promise<{ handle, name?, followers?, created?, notableFollowers: string[], score } | null>
  x.mentions(query, sinceSec = 300): Promise<{ count: number, posts: XPost[] } | null>

ctx.services.memory  // see "Memory"
ctx.services.trench  // see "Trader"
ctx.services.gmgn    // the market data source; the service keeps this identifier
  available(): Promise<boolean>
  call(args: string[], { timeoutMs }): Promise<any>   // runs gmgn-cli with --raw, returns parsed JSON; throws RpcError
```

Thoughts and actions are how the user sees the agent work. Emit them at the
moments a person would narrate: a token caught its eye, a guard tripped, it
entered, it clipped, it recalled a memory. Aim for a readable stream (a few per
second at most when busy), not a log. `refs` point at what the thought is about
(`{type: "token", id: mint, label: "$CAT"}`) so the desktop can draw a line to it.
`act` targets use the `data-aether-target` scheme: `token:<mint>`,
`position:<id>`, `memory:<id>`, `wallet:<address>`, `btn:<name>`.

Tests: `node --test`, one process, files in `core/test/*.test.js`. Start the
daemon in-process with `startDaemon({ quiet: true, modules: [...] })` after
setting `AETHER_HOME` to a temp dir and `AETHER_KEYCHAIN=memory` (see
`core/test/core.test.js`). Tests must not need the network; put network checks
in scripts under `core/scripts/`.

## Data sources (checked 2026-11-13)

| source | key | gives |
| --- | --- | --- |
| Solana RPC websocket, default `wss://api.mainnet-beta.solana.com`, overridden by key `rpc_url` | none | `logsSubscribe {mentions: ["6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"]}` streams every pump.fun transaction, about 100 per second. The public endpoint can throttle or drop: reconnect with backoff and report lag |
| PumpPortal `wss://pumpportal.fun/api/data` | none for `subscribeNewToken` | create events: `mint, name, symbol, uri, traderPublicKey, initialBuy, solAmount, bondingCurveKey, vTokensInBondingCurve, vSolInBondingCurve, marketCapSol, pool, is_mayhem_mode`. `subscribeTokenTrade` needs a funded key (`pumpportal`); do not depend on it |
| The market data source through `gmgn-cli` 1.7.1 (in `node_modules`, skills docs in `node_modules/gmgn-cli/skills/*/SKILL.md`) | `gmgn` (+ `gmgn_private` for swaps) | token info, security, holders, top traders, smart money and KOL flows, wallet stats, new-coin lists, quotes, swaps. Everything must work without the key and get better with it |
| KOLscan leaderboard (read from the public page) | none | top wallets by profit |
| X API | `x_bearer` | account and mention lookups |

### BSC sources (checked 2026-11-27)

| source | key | gives |
| --- | --- | --- |
| Four.meme TokenManager2 `0x5c952063c7fc8610FFDB798152D69F0B9550762b` | none | events `TokenCreate`, `TokenPurchase`, `TokenSale`. TokenManagerHelper3 `0xF251F83e40a78868FcfA3FA4599Dad6494E46034` `getTokenInfo` gives the quote token and curve size |
| Flap Portal `0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0` | none | events `TokenCreated`, `TokenBought`, `TokenSold`, `TokenCurveSetV2`, `TokenQuoteSet`, `FlapTokenCirculatingSupplyChanged`, `LaunchedToDEX`; `getTokenV5` for a coin's state. Coin picture and socials from its IPFS link |
| Public BSC nodes | none. The owner's `bsc_rpc_url` (https) and `chain.bscRpcPool` are the last resort, asked only when every public node fails; a `bsc_rpc_url` starting with `wss://` replaces the public websocket | a websocket log subscription on `bsc-rpc.publicnode.com`; `eth_getLogs` polling with failover over `bsc-rpc.publicnode.com`, `bsc.drpc.org`, `1rpc.io/bnb`; `bsc-dataseed.bnbchain.org` and `bsc-dataseed1.defibit.io` for plain calls only (they refuse `eth_getLogs`). After a reconnect missed blocks are fetched once, up to about 600. Measured websocket lag: well under a second |
| Coinbase, Kraken, Binance public tickers | none | BNB/USD |

### Elysium sources (checked 2026-11-29)

| source | key | gives |
| --- | --- | --- |
| Public Elysium nodes `rpc.elysium.kinetiq.xyz`, `elysium-rpc.publicnode.com`, `elysium.drpc.org` (`ELYSIUM_HTTP_POOL`) | none. The owner's `elysium_rpc_url` (https) is the last resort | chain id 99901 (`0x1863d`), gas coin HYPE. Calls go round the ready public nodes in turn (`rotate`). Used for `market.network` (chain id check, block number, gas price) and the vault address's HYPE balance (`vault.evm`). Read methods only |
| The relay (next table) | none on the Mac | every coin, list and price shown for Elysium |

There is no Elysium tape and no Elysium engine: `core/src/trench` does not
decode any Elysium contract. That waits for the Aether contracts on Elysium.

### Relay market routes (checked 2026-11-28)

| source | key | gives |
| --- | --- | --- |
| The relay, default `https://aether-app.xyz` (`market.baseUrl`, else the phone-link relay's host) | none on the Mac: the relay holds the market data provider's key | public GET routes, no sign-in: `/api/market/trending?chain=&window=&limit=`, `/api/market/lanes?chain=[&lp_<lane>=&qt_<lane>=]` (lanes `fresh`, `soon`, `graduated`), `/api/market/token/<address>?chain=` and its `/candles`, `/holders`, `/traders`, `/api/market/search?q=&chain=`, `/api/market/official`, `/api/market/overview`. Errors are `{error: {code, message}}`. Chains: `elysium bsc hyperevm sol base eth robinhood arbitrum avalanche arc stable` for lists, plus `monad xlayer megaeth tron` for coin pages and search. Searches are limited to 40 a minute and coin routes to 60 a minute per address |

All event topic hashes were checked against live BSC logs on 2026-11-27, and
the tests decode a captured set of real logs. Only BNB-quoted coins are used;
USDT, USD1 and other-token curves are skipped. Names come from the create
events, or from the token's ERC-20 `name()`/`symbol()` for coins first seen
mid-life. Graduation is seen (Flap `LaunchedToDEX`; Four.meme when a curve
sells out); PancakeSwap trading after it is not followed, and positions close
at the pool's opening price.

Paper fills rebuild the curves' virtual reserves from each trade's price and
the curve size. Four.meme: constant product ending at `maxOffers`/`maxFunds`.
Flap: `(reserve + r)(1e9 + h − circulating) = k`. Fees are 1% on both (from the
events). The extra tax of Flap tax tokens is not modelled. BSC network fees are
a flat 0.00002 BNB per transaction, no tips.

The EVM RPC client (`core/src/chain/evm-rpc.js`, used for BNB Chain and
Elysium) allows read methods only; it has no method that sends a transaction.
Public endpoints always come first. An endpoint marked `lastResort` (the
owner's own) is asked only when every ready public one has failed for that
call.

Pump `TradeEvent` in the logs: a `Program data: <base64>` line whose first 8
bytes are `bddb7fd34ee661ee`. Layout, little-endian:

```
disc[8] mint[32] solAmount u64  tokenAmount u64  isBuy u8  user[32]  timestamp i64
virtualSolReserves u64  virtualTokenReserves u64  realSolReserves u64  realTokenReserves u64
feeRecipient[32]  feeBasisPoints u64 (seen: 95)  fee u64  creator[32]
creatorFeeBasisPoints u64 (seen: 30)  creatorFee u64  … more fields follow
```

Lamports are 1e9 per SOL, tokens have 6 decimals. Price is
`virtualSolReserves / virtualTokenReserves`. Create and complete (migration)
events have their own discriminators; confirm them against live data before
relying on them. Verify every decoded field against a few live transactions.

## Trader

The rules below were written for pump.fun in SOL. BSC uses the same scorer,
lanes, guards and trader in BNB, with every SOL amount in the strategy settings
multiplied by `chain.bnbPerSol` (default 0.2); percentages and times are
unchanged. No strategy has been tuned or tested on BSC yet.

The trader runs on BNB Chain or Solana. It does not run on Elysium, the board's
default chain, where there is no engine yet.

One job: find new pump.fun coins that are getting real volume and good buyers,
get in early and small, get out with a profit, and write down why.

The trading rules it is built on, in the author's words where it matters:

- Start with 1 SOL. Each buy is 10% of current equity, so size compounds. The
  goal is $100,000; on reaching it, bank the cycle and start again.
- "Most will be 1 to 2x plays." Be fast in the first 2 to 5 minutes, even on
  low volume, when the read is good.
- "If volume spikes in the last 3–5 mins and we [are] in the up side we clip
  25%." After a clip the rest is a runner for the next 20 minutes, unless PnL
  falls back to +10% or the position goes under −10%. Hard stop at −10% always.
- Fees: on these coins traders read total fees paid ("global fees") as proof of
  real activity. Fees must be growing before entry and while holding. A coin
  whose price runs while fees stall is being walked up by a few wallets; stay
  out or get out. The two tiers: fees over 1 SOL, and over 4 SOL.
- Also play the coins worth a higher entry: racing toward bonding, fees past
  the tiers above, and the story looks like it can get hype.
- Bundles, snipers, dev holdings, phishing wallets and fresh-wallet clusters
  are risk inputs, not automatic vetoes: "some coins get to 60% bundlers and
  still do 30x to 100x". Hold longer when the segment and hype justify it.
- Rotate: if money is tied up in something flat and a better launch appears,
  see the difference and move.
- Every so often look at the coins it recently bought, find the top traders,
  and if one has been profitable and active in the last 12 hours, track them.
  When confidence in a tracked wallet is high, buy what they buy.
- Use the market data source for token analysis and wallet tracking when its key is present.

Design that follows from those rules:

- **Two speeds.** The entry decision is a rule scorer over in-memory token
  state and must take milliseconds. Narrative work (segments, hype, socials, X)
  runs beside it through `ctx.services.llm` and `ctx.services.intel`, updates
  the token's `segments`, `hype` and score when it lands, and never blocks an
  entry or exit.
- **Token state** per mint from the tape: rolling 1 s buckets for volume,
  buys and sells, unique buyers, fees; price and market cap from reserves;
  bonding progress; creator activity (did the dev sell); holder concentration
  estimated from the tape; same-slot buy clusters as a bundle estimate. The market data source
  fills in or corrects these when available. Keep memory bounded: drop dead
  tokens.
- **Lanes**: `fresh` (first minutes, small and fast), `momentum` (volume and
  buyers accelerating), `bonding` (racing to migration with fees past the
  tiers), `copy` (a trusted tracked wallet bought), `watch` (interesting, not
  yet tradable).
- **Paper engine** that is honest about fills: an order placed at time t fills
  against the curve as it stands at t + latency (use the tape's own later
  state), with our own price impact from the constant-product curve, the
  protocol and creator fee taken from the events, a priority fee and tip, a
  slippage limit that can reject, and a failure rate. Seed the randomness so a
  replay is repeatable. Say in the result what the model cannot capture.
- **Tape recorder and replayer.** Record the decoded tape to
  `ctx.paths.tapes/<name>.jsonl` (compressed is fine). Replay it faster than
  real time so many strategy variants can be compared on identical data. A live
  sim runs several variants side by side on the same live tape, each with its
  own paper portfolio.
- **Strategies** are named parameter sets over the same engine. Ship at least
  five that really differ (for example: fresh scalper, momentum, bonding
  runner, copy-led, balanced, strict-guards) so the sim lab can rank them.
- **Wallet tracker**: candidates from top traders of coins we bought, KOLscan
  leaders, market data smart money, plus wallets the tape itself shows being early in
  winners again and again. Confidence moves with hits and misses.
- **Memory on every trade**: when a position closes, file one `trade` memory
  with what it was, why it was entered (the decision's reasons and signal
  values), the segments, every fill, how it ended and one line of lesson.
  Before an entry, a millisecond recall of segment stats and similar past
  trades adjusts the score and emits `memory.recall`.
- The trench engine runs in the daemon when `trench.start` is called (and at
  boot if it was running). It always thinks out loud through `ctx.think` and
  shows its trades through `ctx.act("trenches", "buy" | "sell", …)`.

The paper results are an estimate. Report them with their limits; do not tune
a strategy until a short sample looks good and present that as expected return.

## Memory

SQLite tables plus a markdown copy of each memory under
`ctx.paths.memory/YYYY-MM-DD/<id>.md` (front matter + body) so they can be read
and grepped outside Aether. Full-text search (FTS5 if `node:sqlite` has it, else
a LIKE fallback). Links are created automatically: same segment, same token,
same wallet, lesson-of, follows (time order within a segment). `memory.graph`
returns a bounded node and link set for the brain view; `memory.new` and
`memory.link` fire as the brain grows.

```js
ctx.services.memory
  add({ kind, title, body, summary?, segments?, tags?, importance?, valence?, mint?, symbol?, wallet?, positionId?, pnlSol?, pnlPct? }): Memory
  get(id): Memory | null
  search({ q?, kind?, segment?, mint?, wallet?, limit?, offset? }): Memory[]
  recall({ segments?, mint?, wallet?, q?, limit = 5, by = "trench" }): Memory[]   // bumps recalls, emits memory.recall
  link(a, b, rel, weight = 1): void
  graph({ limit = 400, sinceMs? }): MemoryGraph
  segmentStats(): SegmentStat[]
```

## Desktop

Electron. The renderer has no network access and no Node; it talks to the
daemon through a preload bridge:

```ts
window.aether.call(method, params?): Promise<result>      // rejects with {code, message}
window.aether.on(topicPrefix, (event) => void): () => void // event = {event, data, ts, seq}
window.aether.status(): Promise<{ connected: boolean, daemon: "running" | "starting" | "down", demo: boolean, note?: string }>
```

The main process owns the socket (`@aether/core/client`), starts the daemon as a
child if it is not running, and serves the built UI from a private app scheme.
The scheme's name in the code is older than the product's name and is kept on
purpose: Chromium keys the desktop's stored data by it, so changing it would
empty that storage. The interface is described in [APPS.md](APPS.md).

The main process also emits one synthetic event, `desktop.link` (same shape as
`status()`), whenever the link to the daemon changes. `demo` is true only under
`AETHER_DEMO=1`, where every number on screen is scripted and labelled as such.

`AgentAction.target` and `Ref` keys the desktop understands (as
`data-aether-target` attributes): `token:<mint>`, `position:<id>`, `memory:<id>`,
`wallet:<address>`, `post:<id>`, `app:<appId>`, `approval:<id>`, `btn:buy`,
`btn:close:<positionId>`, `btn:clip:<positionId>`, `orb`.

## Voice, Telegram, intel and LLM methods

Types are in `shared/contract.ts`.

| Method | Notes |
| --- | --- |
| `voice.status` | now also `wakeWord`, `microphone` (`authorized`, `denied`, `notDetermined`, `restricted`, `unknown`), `stats` while running, `lastError` |
| `voice.install {model?}` | builds the audio helper, downloads the speech model; progress as `voice.install {stage, pct, name?}` events |
| `voice.models`, `voice.voices` | speech models (installed, current) and the macOS voices |
| `voice.ptt {down}` | push-to-talk; `E_NOT_READY` when voice is off, `E_BAD_REQUEST` outside push mode |
| `voice.interrupt` | stop talking now |
| `voice.transcribe {path}`, `voice.simulate {path, …}` | file in, text out; the whole pipeline on a recording with mic and speaker off |
| `telegram.status` | `owner` (the one username the bot answers), `pairCode` (six digits, rotates after each pairing, absent while no owner is set), `lastError`; each chat has `username` and `served` |
| `telegram.owner {username}` | set the owner username (`@name`, `t.me/name` or `name`; `""` locks the bot). Chats paired under another username are unpaired. `E_FORBIDDEN` for the agent, Telegram and voice. `sys.config.set` refuses `telegram.owner` |
| `telegram.unpair {id}` | forget a chat; events `telegram.paired`, `telegram.state` |
| `kol.status`, `x.search`, `x.poll` | last scrape time and error; one search; poll all watches now |
| `llm.status`, `llm.test` | key present, models, token usage; one real round trip |
| `skills.rescan` | re-read the skills folder in the data folder (`ctx.paths.skills`) |
| `chat.send` | also returns `userMessageId` |
| `sys.keys.set`, `sys.keys.delete` | an unknown key name is `E_BAD_REQUEST` |

Owner-only settings the agent's `settings` tool can never change: `agent`,
`voice`, `telegram`, `app`, `skills`, `models`. Voice and Telegram can answer
approval requests only when the owner turns on `voice.canApprove` or
`agent.telegramCanApprove`; both are off by default.

## Trader semantics and settings

- `trench.stop` halts new entries and keeps managing open positions to their exits.
- `trade.arm` to live needs `confirm: "ARM LIVE"`, both market data keys (`gmgn`, `gmgn_private`) and `trench.liveWallet`; with positions open it answers `E_BUSY`. Orders are capped by `trench.liveMaxSol`.
- `portfolio.deposit {sol}` adds paper money to the running paper account: cash and the basis (`startSol`) both move by `sol`, the history is kept. `portfolio.reset {startSol?}` starts the paper account again; without `startSol` it uses the start balance set on the strategy in use. Both answer `E_FORBIDDEN` in live mode. A strategy's `startSol` setting alone never changes a running account.
- A `Decision` with action `"skip"` is filed at most once a minute per coin, and only when the coin scored past its lane's bar.
- `sim.run` accepts `seed`. The same tape and seed give the same result. Every sim result carries the list of things the fill model cannot capture.
- `sim.run` accepts `params`: strategy settings that apply to that run only. `SimResult.rugs` counts coins bought that traded 70% or more below the entry within 10 minutes of the buy.
- `sim.compare {tapes?, strategy?, variants?, seeds?}` races settings variants of one strategy over recorded tapes, each variant alone on its own market, and returns the mean over the seeds per tape. Without `variants` it runs the bonding-gate set: current, `feeTier2Sol: 1`, `parabolicFastPct: 300`, both. Limits: 4 tapes, 6 variants, 5 seeds.
- `sim.skips {tape?, strategy?, params?, group?, horizonMin?}` follows every coin a strategy skipped on a tape from the first time each guard blocked it, and every coin it bought, and returns what each group did next. It looks at every skip, not only the once-a-minute rows. No fills are modelled.
- The engine evaluates a coin on every trade of that coin; a skip is a decision for that moment, not for the coin.
- `maxEntryLagMs` (4000): no entries while the feed is further behind the chain than this. `parabolicFastPct` (0 = off) raises the 1-minute steepness limit above `maxParabolicPct` only while `feesM1 ≥ parabolicFastFeesM1Sol` and `feeGrowth ≥ parabolicFastGrowth`.
- Config namespace `trench`: `strategy`, `running`, `strategies` (owner overrides of strategy params), `seed`, `feedMinScore`, `tokenEventMs`, `tradeEventMs`, `rpcCommitment` (`confirmed` by default), `pumpportal`, `solUsdDefault`, `liveWallet`, `liveMaxSol`, `autoTrackKol`, `llmNarrative`, `llmPerMin`, `xPerMin`, `gmgnEnrich`, `narrateEyeScore`, `tapeSource`.
- Strategy params are the keys of `BASE` in `core/src/trench/strategies.js`; JSDoc for the trench additions is in `core/src/trench/types.js`.
- `ctx.services.memory` also has `stats()`, `links(id)`, `delete(id)`; `add()` also takes `holdSec`, `features`, `meta`, `of`, `createdAt`; `recall()` also takes `kinds`.
- `ctx.services.gmgn` also has `canTrade()` and `status()`. The market data CLI runs as a child with only its own key in the environment; the trading key is added only for swap and order commands.
- Error codes are listed as `ErrorCode` in `shared/contract.ts`.

## Chains (2026-11)

These are additions beyond what `shared/contract.ts` lists. The daemon
implements them in `core/src/trench/index.js`, `core/src/chain/` and
`core/src/vault/index.js`.

- This section is about the trader's chain. The board's chain is
  `market.view` (next section), which defaults to `elysium`.
- Config namespace `chain`: `trade` (`"sol"`, the default, or `"bsc"`),
  `watchOther` (also show the other chain's launches on the board, watch only;
  the trader enters coins on its own chain only), `bnbPerSol` (advanced,
  default 0.2), `bscRpcPool` (extra BSC RPC URLs, asked after the public
  nodes).
- `chain.get` returns the chain state. `chain.set {trade?, watchOther?,
  bnbPerSol?}` is Mac only and is refused while positions are open on the
  current chain or live trading is armed.
- New installs start on `sol`. An install that already had Solana data stays
  on `sol`, same as a new install; the owner can switch to `bsc` at any time
  except while Solana positions are still open.
- One paper account per chain. BNB and SOL never mix; switching keeps each
  chain's balance and history. Paper start on BSC is 0.2 BNB.
- `trade.arm` is refused while the chain is `bsc`. Live trading is Solana only.
- `trench.status` gains `chain`, `unit`, `liveAllowed` and `chains.bsc` /
  `chains.sol`. `TokenSnap`, `Position` and `Portfolio` gain `chain`, and
  `Portfolio` gains `unit`. On BSC the `*Sol` fields hold BNB.
- `vault.evm {chain?, refresh?}` returns the vault's EVM address (path
  m/44'/60'/0'/0/0 from the recovery phrase, the same on every EVM chain) and
  its balance on `elysium` (HYPE, the default) or `bsc` (BNB), read through
  that chain's public pool: `{address, chain, native, amount, balanceAt,
  explorer, canSend: false}`. Receive and hold only: nothing sends from it. No
  EVM private key is stored separately or logged.
- Key names `bsc_rpc_url` and `elysium_rpc_url` join the key names; `rpc_url`
  is Solana's.
- Launches from the Mac (Pump.fun), the direct market data feed, KOLscan
  boards and vault money moves stay Solana only.

## Market data through the relay (2026-11-29)

`core/src/market` (module `market`, after `trench`). Additions beyond
`shared/contract.ts`:

- The chain list is `MARKET_CHAINS` in `core/src/market/chains.js`, fifteen
  entries in a fixed order: `elysium bsc hyperevm sol base eth robinhood
  arbitrum avalanche arc monad xlayer stable megaeth tron`. Each has `rank`
  (the relay has a trending list), `lanes`, `direct` (`bsc` and `sol`: read by
  the trench engine), `paper` (relay-priced paper) and `launch` (`"elysium"`,
  `"pump"`, `"soon"` or `"none"`).
- Config namespace `market`: `view` (the board's chain, default `elysium`; any
  id from `market.chains`), `baseUrl` (blank: the phone-link relay's host, else
  `https://aether-app.xyz`; https only, plain http for 127.0.0.1 only),
  `paperStartUsd` (1000), `refreshSec` (20), `timeoutSec` (8).
- `market.status`, `market.chains`, `market.view.get`, `market.view.set
  {chain}` (emits `market.view`).
- `market.network {chain?, refresh?}`: Elysium only. `{chain, name, native,
  chainId, ok, block, gasGwei, error, at, endpoints: [{host, ok, fails, calls,
  lastResort}], publicEndpoints, launch}`. A node that answers another chain id
  makes `ok` false. Cached 10 s.
- `market.launch.info`: `{default, venues: [{chain, name, native, status,
  label, venue}], feeSplit, hotWalletLabel, types}`. `status` is `live`,
  `deploying`, `soon` or `none`. Elysium is `deploying` until
  `ELYSIUM_LAUNCH_LIVE` is set in `chains.js`, which happens when the Aether
  contracts are deployed there; Solana (`Pump.fun`) is `live`; Tron is `none`;
  the rest are `soon`. `feeSplit` is `{coinBps: 5000, platformBps: 3000,
  hotBps: 2000}`: 50% to the coin's launch type, 30% platform, 20% Aether hot
  wallet. `types` are the sixteen launch types of the Aether contracts in
  contract order: `creator team treasury holders buyback burn liquidity
  cashback top10 cause person repo fork bagwork jackpot crosschain`. The Mac
  does not launch on the Aether contracts; this call only describes them.
- `market.trending {chain?, window?, limit?}`, `market.lanes {chain?, lp?,
  qt?}`, `market.token {chain?, address}`, `market.candles`, `market.holders`,
  `market.traders {chain, address}`, `market.search {q, chain?}`,
  `market.official`. `chain` left out means `market.view`. Answers are the
  relay's shapes, copied field by field (numbers or null, https images only)
  plus `source: {url, at, cached, stale}`. Errors: `E_BAD_REQUEST`,
  `E_NOT_FOUND`, `E_RATE`, `E_UPSTREAM`, `E_NOT_SET_UP`, `E_RELAY_DOWN`.
- Client behaviour: per-route cache (lanes 5 s, coin 8 s, trending 15 s on
  `bsc`/`sol` and 30 s elsewhere, search and holders 30 s), shared in-flight
  requests, 8 s timeout, 4 MB answer cap, backoff 2 s doubling to 60 s after a
  network error, timeout, 5xx or 429 (Retry-After honoured), stale copies up
  to 10 minutes while failing.
- Relay-priced paper, chains with `paper: true` only (`elysium hyperevm base
  eth robinhood arbitrum avalanche arc stable`; not `bsc`/`sol`, which use the
  engine's): `market.paper.account {chain}`, `market.paper.positions
  {chain?|"all", status?, limit?}`, `market.paper.get {id}`,
  `market.paper.buy {chain, mint, usd}`, `market.paper.sell {id, pct?}`,
  `market.paper.reset {chain, startUsd?}`. Buy, sell and reset come from the
  Mac or the paired phone only, never the agent. Fills: relay price × (1 +
  size / (liquidity / 2)), 1% cost; a price older than 30 s is fetched again,
  a stale one refuses the trade; buys above 5% of the pool or into pools under
  $2,000 are refused. Tables `market_paper`, `market_paper_acct`. Event
  `market.paper`.
- Nothing in the module can send a transaction. The only key it reads is
  `elysium_rpc_url`, an RPC address.


## Launching, vault, phone link and model keys (2026-11)

Types and every call are in `shared/contract.ts` (sections "Cooking", "Vault
and bundle wallets", "Remote"); the phone protocol is in `docs/REMOTE.md`.
Modules: `vault`, `cook`, `remote` (load order `… trench, vault, cook, agent,
telegram, voice, remote`).

Who may call what is decided by `meta.client` (`core/src/policy.js`):
`desktop` and `cli` are the owner at the Mac; `remote` is the owner's phone,
limited by `remote.perms` and the authenticator; `agent`, `telegram`, `voice`
and `internal` are refused wherever a row says "Mac only".

| Area | Notes |
| --- | --- |
| Settings | `cook`, `vault` and `remote` settings never go through `sys.config.set` or `sys.config.reset` (`E_FORBIDDEN`): use `cook.settings.set`, `vault.*`, `remote.*`. `trench.liveWallet` can be changed, and `trench` reset, at the Mac only. |
| Arming | Three typed phrases, Mac only: `trade.arm` `ARM LIVE`, `cook.arm` `ARM LAUNCH`, `vault.arm` `ARM VAULT`. Not armed means a dry run: built and checked, nothing sent. |
| `cook.launch {id \| draftId}` | either name for the draft's id. An agent launch in ask-first mode returns an unsaved `Launch` with `status: "pending"` and `proposalId`; it reaches the ledger after `cook.decide`. |
| `cook.draft.image` | `base64` + `mime`, an https `url`, or `path` (a file on the Mac; Mac callers only). The agent may only give a `url`. |
| Exit rules | `ExitRule.pct` is a positive size: `take_profit` 100 sells at +100%, `stop` 40 sells after a 40% drop. Entry price is the first reading after launch. Trading-wallet-route launches hand `delay` rules to the market data source; price rules are watched every 15 s and sell only while armed. |
| Budgets | `cook.budgets` count dry runs while launching is not armed. Panic sells and stops; it does not disarm. |
| Copy check | searches by ticker and name (the market data source cannot search by post link). |
| Fee claims | vault-wallet launches claim through PumpPortal; trading-wallet-route claims return `E_UPSTREAM` (gmgn-cli has no claim command). |
| Vault-wallet launches | bundle 1 is the create plus up to 4 buys (5 transactions per Jito bundle); more wallets follow only after bundle 1 lands. The coin's picture and details go to Pinata when the `pinata` key is set, otherwise to pump.fun's older upload with a warning. `plan.metadataUri` skips the upload. |
| `vault.gmgn.set {address}` | Mac only. Sets the trading wallet (the method keeps its identifier). Pins the address and writes `trench.liveWallet`. `E_BUSY` while live trading is on with another wallet. |
| `VaultStatus.problem` | why the vault is not ready, in plain words. |
| `sys.security` | rows `live_launch`, `live_vault`, `seed`, `remote`, `remote_otp`; rows with `soft: true` are the owner's own switches and never fail the report. |
| Keys | `openrouter`, `xai`, `pumpportal`, `pinata` join the key names. |

Config keys added: `llm.provider` (`"auto" \| "anthropic" \| "openrouter"`),
`llm.openrouterModels {chat, fast}`, `x.source`, `x.xaiModel`, `x.xaiPollSec`
(never below 300), `x.xaiDailyCalls`, `x.xaiMaxPosts`, `x.xaiRequireCitations`,
`cook.proposalMin` (minutes an ask-first proposal waits; default 15).

Desktop additions: apps `launch {post, at, tab}`, `vault {tab}`,
`remote {tab, askDevice, askMethod, askAt}`; Settings tabs `@launching`,
`@realmoney`, `@model`; `window.aether.openUrl(url)` (https only, no
credentials in the link, own window only). Workspaces: `os/wm.ts` gains
`spaces`, `shownSpace()`, `spaceState()`, `asAgent()`, `openAsAgent()`,
`focusAsAgent()`, `fork()`, `merge()`, `setView()`; `os/spaces.ts` has
`watch()`, `mine()`, `toggleSpace()`. Mark open dialogs and half-filled forms
with `data-aether-busy` so the idle return waits.
