# Trading

How the trader decides, what each strategy does, how to test a change, and
what the results have been. Start with the last part if you are in a hurry:
[paper results](#paper-results).

## Chains

Aether shows fifteen chains, in this order everywhere: Elysium, BNB Chain,
HyperEVM, Solana, Base, Ethereum, Robinhood Chain, Arbitrum, Avalanche, Arc,
Monad, X Layer, Stable, MegaETH, Tron. What it can do differs per chain, so
read this table before anything else.

| Chain | Board and coin pages | Paper trading | The rule-based trader | Live trading |
| --- | --- | --- | --- | --- |
| **Elysium** (default) | Through the relay: trending, lanes, coin pages, search | By hand, relay-priced, in paper dollars | Not built yet | Not built yet |
| **BNB Chain** | Aether's own feed (Four.meme, Flap), plus relay extras | The trader's, in BNB | Yes, paper only | Not built |
| HyperEVM | Through the relay | By hand, relay-priced | No | No |
| **Solana** | Aether's own feed (pump.fun), plus relay extras | The trader's, in SOL | Yes | Behind the arming phrase; never run |
| Base, Ethereum, Robinhood Chain, Arbitrum, Avalanche, Arc | Through the relay | By hand, relay-priced | No | No |
| Monad, X Layer | Coin pages and search only | No | No | No |
| Stable | Through the relay | By hand, relay-priced | No | No |
| MegaETH, Tron | Coin pages and search only | No | No | No |

### Elysium, the default

Elysium is Kinetiq's Layer 2 for Hyperliquid: chain id 99901, gas coin HYPE,
explorer [elysium.kinetiq.xyz](https://elysium.kinetiq.xyz). The Feed, the
lanes, trending, coin pages and search open on it.

- **What you see is relay data.** It comes from aether-app.xyz and is a few
  seconds old. See [through the relay](#other-chains-through-the-relay).
- **Paper trading is by hand and relay-priced**, in paper dollars. The scorer,
  the strategies and the trader do not run on Elysium.
- **What Aether reads from Elysium itself:** the network status (chain id,
  latest block, gas price; `market.network`) and the HYPE balance of your
  vault's EVM address (`vault.evm`). Nothing else. Both use three public nodes
  in rotation (`rpc.elysium.kinetiq.xyz`, `elysium-rpc.publicnode.com`,
  `elysium.drpc.org`). An `elysium_rpc_url` key in the Keys app (https) is
  asked only when all three fail. The client can read; it has no method to
  send a transaction.
- **Coming online:** a trader that reads Elysium directly, and live trading,
  once the Aether contracts are deployed there. Neither exists today.

### The trader's chain: Solana or BNB Chain

The rule-based trader works on one chain at a time: **Solana** by default,
or **BNB Chain**.

| | Solana | BNB Chain |
| --- | --- | --- |
| Launchpads watched | pump.fun | Four.meme and Flap |
| Paper trading | Yes, in SOL | Yes, in BNB |
| Live trading | Through the market data source, never run | Not built. Paper only for now. |
| Migrates to | PumpSwap | PancakeSwap |
| Paper start | 1 SOL | 0.2 BNB |

- Switch in Settings → Trading → Chain. The setting is `chain.trade` (`sol` or
  `bsc`). A switch is made at the Mac only, and is refused while positions are
  open on the current chain or live trading is armed.
- New installs trade on Solana. An install that already had Solana data keeps
  all of it and stays on Solana, same as a new install; the owner can switch
  to BNB Chain at any time except while Solana positions are still open.
- One paper account per chain. BNB and SOL never mix, and switching keeps each
  chain's balance and history.
- `chain.watchOther` also shows the other chain's new coins on the board,
  watch only. The trader enters coins on its own chain only.
- The board's chain (`market.view`, Elysium by default) and the trader's chain
  (`chain.trade`) are two settings. Looking at Elysium does not stop a trader
  that is running on BNB Chain instead.
- **RPC order on BNB Chain:** the public nodes come first, in turn. Your own
  addresses (`chain.bscRpcPool`, or an https `bsc_rpc_url` key in the Keys app)
  are asked only when every public node fails. A `bsc_rpc_url` that starts with
  `wss://` is different: it replaces the public websocket the feed listens on.

### The BNB Chain feed

The BNB Chain (BSC) feed is the new coins and trades on the two main BSC launchpads,
Four.meme and Flap, decoded from the event logs of their contracts. Only coins
priced in BNB are used; the curves the launchpads run against USDT, USD1 or
other tokens are skipped. Graduations to PancakeSwap are seen, but trading on
PancakeSwap after that is not followed, so a position is closed at the pool's
opening price.

The feed is read-only, over public BSC nodes: a websocket log subscription,
with polling and failover across a public pool. Blocks missed during a
reconnect are fetched once, up to about 600. The public websocket measured
well under a second behind the chain. BNB's dollar price comes from public
tickers (Coinbase, Kraken, Binance). Coin names come from the launch events,
and Flap pictures and socials from the coin's IPFS link.

### Same trader, scaled to BNB

BSC uses the same scorer, lanes, guards and paper trader as Solana, in BNB.
The strategies were tuned in SOL on pump.fun. On BSC every SOL amount in the
settings is multiplied by `chain.bnbPerSol` (0.2 by default: a pump.fun curve
raises about 85 SOL, a Four.meme curve about 18 BNB). Percentages and times
stay the same. Network fees are BSC's: a flat 0.00002 BNB per transaction, no
tips.

The paper fills rebuild each curve from every trade's price and the curve's
size, and charge the launchpads' 1% fee. The extra tax on Flap tax tokens is
not modelled.

**No strategy has been tuned or tested on BSC yet, and there are no BSC paper
results.** Everything below about results was measured on Solana.

### Other chains, through the relay

The board's chain dropdown (in the Feed, or Settings → Trading → Market data,
`market.view`) lists every chain. For all of them except BNB Chain and Solana,
Elysium included, the data comes from the relay at aether-app.xyz, which holds
the market data provider's key; the Mac never has it, and the requests carry
nothing about you (public read-only routes, no sign-in).

| | Board | Coin page and search | Paper | Live |
| --- | --- | --- | --- | --- |
| Elysium, HyperEVM, Base, Ethereum, Robinhood Chain, Arbitrum, Avalanche, Arc, Stable | Relay: trending and launchpad lanes (new, near migration, migrated) | Yes | Relay-priced, in paper dollars | No |
| BNB Chain, Solana | Aether's own direct feed, plus the relay's trending list and coin facts as extras | Yes | The engine's, in BNB or SOL | Solana only, through the market data source |
| Monad, X Layer, MegaETH, Tron | None (the relay has no lists for them) | Yes | No | No |

- **Relay data is seconds old.** Lists refresh every 8 to 20 seconds, a coin
  page every 12. It is a view, not a tape: the scorer, the strategies and the
  trader do not run on these chains.
- **Relay-priced paper.** One account per chain, $1,000 of paper dollars to
  start (`market.paperStartUsd`). A buy fills at the relay's last price, plus
  impact against half the pool's liquidity, plus a flat 1% for swap fees and
  gas. A price older than 30 seconds is fetched again first; if the relay is
  not answering, the trade is refused. Buys above 5% of the pool or into pools
  under $2,000 are refused. Open positions are marked again every 20 seconds.
  Real fills would differ, so every one of these positions is marked
  "relay-priced". Only you place them (the Aether app, the terminal or the paired
  phone); the agent can read them but not place them.
- **Which relay.** `market.baseUrl` if you set one, else the host of the
  relay you set for the phone link, else https://aether-app.xyz. So an install
  whose phone link still points at an earlier relay address reads its market
  data from that host too, until you change one of the two settings. If the relay is
  down, lists keep their last copy for up to 10 minutes (marked stale) and the
  app tries again after 2 seconds, doubling up to a minute.
- The agent's `markets` tool reads the same data on any chain: trending,
  lanes, coin pages, holders, traders and search.

## Paper and live

The trader starts in **paper** mode and stays there until you arm it. Paper
trades are filled by a model of the real thing: your order lands after a
delay, pays priority fee and tip, moves the price, slips, and sometimes fails.
The model is harsh on purpose and still leaves out things that hurt in real
trading. Sim Lab lists them under every result.

**Live** mode sends real orders through the market data source, on Solana only.
On BNB Chain Aether is paper only for now: arming live is refused while the
trader's chain is BNB Chain. Elysium has no live trading either.
Arming it takes all of this, at the Mac:

1. both market data keys (`gmgn` and `gmgn_private`) in the Keys app;
2. the trading wallet, the address your market data key trades from, set in Settings → Real money;
3. the mode control in the strip, and the typed phrase `ARM LIVE`.

The agent cannot arm live trading. Neither can Telegram, voice or a phone.
Orders are capped by the "live max SOL" setting. Use a wallet that holds only
what you are willing to trade.

Live trading has never been run. Treat it as untested.

## How a coin gets bought

This section and the next ones describe the rule-based trader, which runs on
BNB Chain or Solana.

The agent reads every trade on the launchpads of the chain it is on (Four.meme
and Flap on BNB Chain, pump.fun on Solana) and keeps a running picture of each coin: age, market cap, volume, fees paid, buyers, holders, how
far along the bonding curve it is. From that it gives each coin a **score**
from 0 to 100. Wallets you track, market risk data and what the model reads in
the coin's story move the score up or down.

A coin enters through one of four **lanes**:

| Lane | Looks for |
| --- | --- |
| Fresh | Coins in their first minutes with real fees already paid. |
| Momentum | Older coins whose volume and new buyers are speeding up. |
| Bonding | Coins racing toward migration with fees past the 4 SOL tier (0.8 BNB on BSC at the default scale). |
| Copy | A wallet you trust just bought. |

Then the guards run. Any one of them blocks the buy:

- **Fees must be growing.** A price that climbs while fees stall is a few
  wallets walking it up.
- **The feed must be fresh.** No entries while the feed is more than 4 seconds
  behind the chain.
- **Not too steep.** A coin up more than 150% in a minute is left alone.
- **Enough buyers, enough market cap, not too much.** Bounds on buyers in the
  last 5 minutes, on market cap, and on how much your own order would move the
  price.
- **Cool-down.** A coin just exited is not bought again for 10 minutes.

Risk findings (bundled supply, developer holdings, top-10 concentration, a
developer who sold, no socials) lower the score. In the `strict_guards`
strategy they block the buy outright.

Every decision is written down, including the skips, with the guard that
caused it. The Recorder app shows them as they happen.

## How a position ends

| Rule | Default | What happens |
| --- | --- | --- |
| Hard stop | −10% | Sell everything. |
| Clip | 25% of the position | Sold when volume spikes while the position is in profit. |
| Runner | 20 minutes | After the clip, the rest runs for this long. |
| Runner floor | +10% | The runner is sold if it falls back to this. |
| Fee stall | 45 seconds | Sold when fees stop growing on a held coin. |
| Developer dump | 30% | Sold when the developer sells this share. |
| Dead coin | 90 seconds without trades | Sold. |
| Longest hold | 30 minutes | Sold. |
| Rotation | on | A flat position can be swapped for a clearly better coin. |
| Migration | | Sold at the new pool's opening price. Coins are not followed after they migrate. |

A stop at −10% does not fill at −10%. In the one-hour live paper run below,
stops filled at −17% on average.

Every closed trade is filed as a memory with its reasons, its segment and the
result. The next time a similar coin appears, what happened before nudges the
score by up to 8 points.

## Strategies

Pick one in Settings → Trading. Each starts from 1 SOL of paper money (0.2 BNB on
BSC), buys 10% of current equity per trade, and holds at most 5 positions. SOL
amounts below are scaled by `chain.bnbPerSol` on BSC.

| Strategy | What it does |
| --- | --- |
| `balanced` | All four lanes, the rules above, moderate guards. Risk findings lower the score and never block. |
| `fresh_scalper` | First 3 minutes only. Small fee floor, a +40% take-profit on top of the usual exits, out within 6 minutes. |
| `momentum` | Coins past their first minutes with volume and buyers accelerating and fees over 1 SOL and rising. |
| `bonding_runner` | Coins racing to migration with fees past 4 SOL. Holds up to 40 minutes and exits at migration. |
| `copy_led` | Buys when a trusted tracked wallet buys, plus momentum coins only when smart wallets are already in. |
| `strict_guards` | The balanced lanes with a higher score bar, where risk findings block the buy: bundles over 25%, developer over 10%, top 10 over 45%, developer sold, no socials. |
| `dip_buyer` | Fresh and momentum coins 25–50% off their peak whose fees are still growing and buyers still arriving. |
| `confirm_scalper` | Fresh and momentum coins, never bought on the spike: the coin is armed on its read and bought only on a pullback that makes a higher low, or on a break out of a tight 30-second range. Buys a third first and adds the rest once it works. Profit locks at +25/+50/+100%. |
| `pullback_reclaim` | A 12–35% pullback from the recent high that holds a higher low with buyers back in control. |
| `bonding_momentum` | Coins that just reached 80% of their curve, fees still speeding up, no vertical spike. Held to migration with a 15% stop. |
| `migration_rider` | Coins past 70% of the curve. Sells half at migration and trims the rest at $90k and $450k (needs the market data feed to price the pool after migration; without it everything is sold at migration). |
| `quality_only` | Only clean launches: bundles ≤ 15%, snipers ≤ 12.5%, top 10 ≤ 28%, the developer still holding, socials present. |
| `trend_radar` | Coins 1–10 minutes old that the market data source's 1m/5m trending lists carry (needs a market data key; Solana only). |
| `auto` | **The default.** See below. |

### Auto: the agent adjusts itself

Auto starts from the strategy you used before (its sizing always stays yours)
and runs paper "shadows" next to it on the same live coins: every other
strategy above, your own saved strategies, and a few small variations of the
current settings. Every 20 minutes it compares their last 40 closed trades by
return on the SOL put in. When one has made money and beaten the current
settings by a clear margin over at least 12 trades, the agent switches to it
and says why in its thoughts and memory. When every setting it is testing is
losing, it stops taking new entries (open positions still run their exits)
until one of them makes money again.

What can never change on its own: the size per trade, start equity, max open
positions, the goal, and anything in live mode unless you turn on "Also adjust
in live mode". Settings → Trading → Auto strategy holds the switches;
`trench.adapt.status` shows the shadows and the history of every switch.

### What the agent's own trades showed (15 November 2026)

605 paper trades: 13.6% won and the median position never traded above its
entry, so most buys were at a local top, worst when the coin was already up
60% or more in its last minute. Stops filled at −16% on average against a −10%
stop (latency and fees). High bundles, snipers or top-10 share were worse;
every migration exit won. That is where the new entry rules (chase limit,
launch candle must hold half, confirm entries, probe sizing) come from. On the
three recorded tapes no setting made money after fees under the fill model,
which is why Auto can sit out.

### New exit tools (any strategy can use them)

| Setting | Meaning |
| --- | --- |
| `lockLadder` | "peak:floor,…" — once PnL has peaked past `peak`%, falling back to `floor`% sells. |
| `breakExitPct` | Down this much with sellers in control over the last 10 s: out before the hard stop. |
| `milestones` | "marketcapUSD:sellPct,…" — sell that share of what is left the first time the coin is worth that much. |
| `migrateKeepPct` | Share kept through migration, priced from the market data feed afterwards. |
| `dexPaidHoldSec` | Extra seconds before fee-stall and quiet-coin exits when DEX Screener was paid. |
| `probeFrac`, `addAtPct` | Buy this share first; add the rest when up `addAtPct`% with a higher low. |

## The board and the market data feed

This is the board of the two chains Aether reads directly. Each coin carries
its chain (BSC or SOL) and its venue (Four.meme, Flap, PancakeSwap or
pump.fun). BNB Chain coins show BNB amounts and link to bscscan.

The board has views: All, New, Near migration (past half the curve),
Migrated, Trending (1m/5m) and Held. What it shows is filtered by market
cap (Settings → Trading → Feed board): a coin under 10 minutes old shows
from $5k, hides when it drops under $5k and returns above it; an older coin
hides under $5k and returns only over $6k; a migrated coin shows from $20k.
Coins you hold always show. The filter changes only the board; the agent still
watches every coin.

The market data feed is Solana only. With a market data key in the Keychain, the agent polls the market data source's API directly over
HTTPS (no process per call): the new / near-migration / migrated lists every
3 s and the 1m/5m trending list every 5 s, inside a request budget (35% of
your plan's rate by default; Settings → Trading → Market data feed). It adds holder
quality, developer status, DEX-paid flags, trending ranks and the pool price of
migrated coins. On any rate-limit answer every market data call stops until the reset
time. The chain tape stays the source for every curve trade.

## Settings

Settings → Trading shows every setting as a slider with its range. The ones
that matter most:

| Setting | Default | Meaning |
| --- | --- | --- |
| Start equity | 1 SOL (0.2 BNB on BSC) | Used when the paper account is new or reset. |
| Size per entry | 10% | Share of current equity per buy. |
| Max open | 5 | Positions held at once. |
| Min score | 50 fresh, 52 momentum, 48 bonding, 40 copy | The bar a coin has to clear in its lane. |
| Hard stop | 10% | |
| Clip size | 25% | |
| Runner time | 20 min | |
| Runner floor | 10% | |
| Fee stall | 45 s | |
| Max entry lag | 4000 ms | No entries while the feed is further behind than this. |
| Buy / sell slippage | 15% / 35% | What the fill model allows before an order fails. |

A change applies to the next decision. The agent can change trading settings
when you ask it in chat: freely in paper mode, and only with an approval you
give each time in live mode. It can never change the mode.

## Paper money

- The Engine switch in the strip starts and stops the trader. Stopping means
  no new entries; open positions run to their exits.
- Paper money in the Positions app adds to the running account and keeps the
  history, or starts the account again from a balance you choose.
- A strategy's Start equity alone never changes a running account.

## Sim Lab

A **tape** is a recording of the live feed. A **sim** replays a tape through a
strategy with the same fill model the paper trader uses.

1. Press Rec in Sim Lab to record. Tapes are kept in the data folder.
2. Tick strategies, choose a tape, press Run. Each strategy trades alone on
   its own copy of the market.
3. Read the table: net SOL after modelled costs, win rate, worst trade,
   drawdown, and rugs bought (a coin that traded 70% or more below the entry
   within 10 minutes of the buy).

Replays are exact: the same tape, seed and settings always give the same
result. That makes a sim a fair test of one change.

Two deeper tools, from the chat ("compare a 20% stop against the current one
on the last three tapes") or from a terminal:

```bash
node core/scripts/sim.js <tape.jsonl.gz> --seed 1
node core/scripts/compare.js <tape> <tape> --seeds 1,2,3,4,5
node core/scripts/skips.js <tape> <tape> --coins parabolic
```

- **Compare** runs variants of one strategy over up to 4 tapes and 5 seeds and
  reports the mean per tape.
- **Skips** follows every coin the strategy turned down for 10 minutes,
  grouped by the guard that blocked it, next to the coins it bought. It
  answers "is this guard saving me or costing me?"

## Paper results

Measured on Solana on 2026-11-13 with 1 SOL of paper money on the public
RPC. There are no BNB Chain results yet, and the trader does not run on
Elysium.

- **One hour live, `balanced`: 1.00 → 0.19 SOL.** 130 trades, 23 wins. 88
  exits were stops, filling at −17% on average instead of −10%. The feed
  drifted from 0.5 s to 67 s behind during the run.
- **Two 22-minute tapes, seven strategies each:** results from −26% to +37%.
  Win rates 5–31%. Every gain came from one to three trades of +200% or more.
- **Bonding-gate test, `balanced`, three tapes (74 minutes in all), 5 seeds,
  1 SOL per tape.** Net SOL over the three tapes: current settings −1.03;
  bonding fee bar at 1 SOL instead of 4, −1.16 (19 more trades, 12 rugs bought
  against 8, worst drawdown 71% against 44%); a higher steepness limit while
  fees climb fast, −1.01 (inside the spread between seeds); both, −1.12.
  Neither change was turned on.
- **Skipped coins on the same tapes, followed for 10 minutes:** of 32 blocked
  by the 4 SOL bonding fee bar, 69% fell 10% before they rose 25%, and 16%
  doubled. Of 24 blocked as too steep, 79% fell 10% first. Of the 104 coins the
  strategy did buy, 66% fell 10% first.

**No strategy has shown a repeatable edge.** Use the trader to learn the
market, and the Sim Lab to test ideas, before you think about real money.

## Launching and the vault

| Where | Status | How |
| --- | --- | --- |
| Elysium | Live | On the Aether contracts, at [aether-app.xyz/launch](https://aether-app.xyz/launch). The Mac app links there; it does not launch on Elysium itself. |
| BNB Chain | Live | On the Aether contracts, same factory address as Elysium, at [aether-app.xyz/launch](https://aether-app.xyz/launch). The Mac app links there; it does not launch on BNB Chain itself. |
| Pump.fun on Solana | Live | From the Launch app. A dry run until armed. |
| HyperEVM, Base, Ethereum, Robinhood Chain, Arbitrum, Avalanche, Arc, Monad, X Layer, Stable, MegaETH | Coming soon | |
| Tron | Trading only | No launches. |

**The Aether contracts.** Each coin picks one of sixteen launch types:
Creator, Team split, Treasury, Holders, Buyback & burn, Auto-burn, Liquidity,
Cashback, Top 10 holders, Cause, X or GitHub account, GitHub repo, Fork, Bag
Work, Jackpot and Cross-chain. The type decides where the coin's share of every
trade fee goes. With Cross-chain that share is sent to an address on another
chain, and both the chain and the address are fixed at launch.

Every trade fee on the Aether contracts is split the same way on every chain,
and the split cannot change:

| Share | Goes to |
| --- | --- |
| 50% | The coin's launch type |
| 30% | The platform |
| 20% | The Aether hot wallet: services and the AETHER buyback and burn |

**From the Mac.** Launching from the app and the vault's money moves are Solana
only. The Launch app drafts a coin (name, ticker, picture, first buys, exit
rules) and launches it on Pump.fun from wallets in your own vault, or through
the trading wallet of your market data key.

- The **vault** is one 12-word recovery phrase, created in the Keychain the
  first time the vault starts. A vault wallet and any bundle wallets you
  create all come from it. Write the phrase down when the Vault app asks.
- The same phrase also gives one **EVM address** (path m/44'/60'/0'/0/0, the
  one MetaMask uses, so the same 12 words open it there). It is the same
  address on Elysium, BNB Chain and every other EVM chain. Aether reads its HYPE
  balance on Elysium and its BNB balance on BNB Chain through the public nodes.
  It can receive and hold only: Aether does not send from it.
- Money moves only between the vault wallet, your bundle wallets and your
  pinned trading wallet. The one way out is a withdrawal at the Mac with the typed
  phrase `WITHDRAW`.
- Launches are **dry runs** until you arm them at the Mac with `ARM LAUNCH`,
  and vault transfers are dry runs until `ARM VAULT`. A dry run builds and
  checks everything and sends nothing.
- Daily limits on launches and on SOL apply to you and to the agent alike. The
  agent cannot arm, cannot raise the limits, and cannot launch without an exit
  plan.

None of the real-money routes have run with real money. Each shows a "never
used with real money" flag until its first real success on your Mac. Start
small.
