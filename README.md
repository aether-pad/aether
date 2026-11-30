<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/lockup-night.png">
    <img src="brand/lockup-day.png" alt="Aether" width="320">
  </picture>
</p>

<p align="center">
  <b>Aether</b><br>
  Trade above the clouds.<br>
  An AI trading agent that runs on your Mac. It watches coins as they trade, trades paper money by rules you set, remembers every trade, and shows you its work.
</p>

<p align="center">
  <a href="https://aether-app.xyz">aether-app.xyz</a> ·
  <a href="docs/GETTING-STARTED.md">Getting started</a> ·
  <a href="docs/APPS.md">App tour</a> ·
  <a href="docs/TRADING.md">Trading</a> ·
  <a href="docs/SECURITY.md">Security</a>
</p>

![Aether buying and selling a coin in the Feed](docs/media/hero.gif)

> **Paper money first.** Aether trades paper money until you arm live trading
> with a typed phrase at the Mac. On Elysium, the default chain, and on BNB Chain
> it is paper only: live trading there is not built. On Solana the paper
> results so far are losses, and live trading has never been run. Read
> [the paper results](docs/TRADING.md#paper-results) before you put real money
> anywhere near it. Nothing here is financial advice.

## What it is

Aether is two parts that run on your own machine:

- **The agent**, a background process. It shows the market on fifteen chains,
  Elysium first, through the relay at aether-app.xyz. For its rule-based trader
  it reads two chains itself: every pump.fun trade through a Solana RPC, or
  every new coin on the BNB Chain launchpads (Four.meme and Flap) through
  public nodes. It scores coins, runs the trader, keeps the memory, and talks
  to the model, Telegram, your voice and your phone.
- **The desktop**, a window onto the agent. It is laid out as a small operating
  system: every tool is an app in a window, and the orb at the bottom is
  the agent itself. When the agent works, you see its pointer open windows and
  click through them. The desktop opens in a day theme; a night theme is in
  Settings.

Everything stays on the Mac. The agent opens no network ports: it only makes
outgoing connections. Keys are kept in the macOS Keychain and nowhere else.

## What you get

| | |
| --- | --- |
| **Feed** | Opens on Elysium: trending coins, launchpad lanes (new, near migration, migrated), a page per coin with its top holders, and search, read through the aether-app.xyz relay and a few seconds old. One dropdown switches the board to any of the fifteen chains. |
| **Paper trading on the relay chains** | On BNB Chain, HyperEVM, Base, Ethereum, Robinhood Chain, Arbitrum, Avalanche, Arc and Stable you place paper trades in paper dollars, priced from relay data and marked "relay-priced". Monad, X Layer, MegaETH and Tron have coin pages and search only. |
| **Two chains read directly** | BNB Chain (Four.meme, Flap) and Solana (pump.fun), trade by trade: age, market cap, volume, fees, holders, a score and the flags that count against each coin. One switch picks which of the two the trader works on; each keeps its own paper account, in BNB or SOL. |
| **A rule-based trader** | On BNB Chain or Solana, not yet on Elysium. Fourteen strategies (one adjusts itself), a hard stop, a clip on a volume spike, a timed runner, fee checks, and no entries while the feed runs behind the chain. |
| **Sim Lab** | Record the live feed to a tape, then race every strategy on it. The same tape, seed and settings always give the same result. |
| **Memory and Brain** | Every closed trade is filed with its reasons. The Brain app draws what the agent has learned as a map you can walk. |
| **An agent you can talk to** | Chat, voice with a wake word, and Telegram. Risky actions wait for your approval. |
| **Intel** | Wallet tracking, KOLscan boards and an X watcher feed the trader and the chat. |
| **Launch and Vault** | Launch on Pump.fun (Solana) from wallets that come from one recovery phrase, a dry run until you arm it. Launching on Elysium and BNB Chain happens at [aether-app.xyz/launch](https://aether-app.xyz/launch), on the Aether contracts (live on both), not from the Mac. The same phrase gives one EVM address; the app shows its HYPE balance on Elysium and can only read it. |
| **Phone remote** | Reach your agent from a phone through [aether-app.xyz/agent](https://aether-app.xyz/agent). End-to-end encrypted, and still no open port on the Mac. |

![Switching between the four workspaces](docs/media/workspaces.gif)

## Chains

Aether lists fifteen chains, always in this order: Elysium, BNB Chain,
HyperEVM, Solana, Base, Ethereum, Robinhood Chain, Arbitrum, Avalanche, Arc,
Monad, X Layer, Stable, MegaETH and Tron.

**Elysium is the default.** It is where Aether's launchpad contracts are live. The
board, the lanes, trending, coin pages and search open on it. That data comes from
the relay at [aether-app.xyz](https://aether-app.xyz), which holds the market data
key, so the Mac never does. It is a few seconds behind the chain. You can paper
trade Elysium in paper dollars, priced from the relay.

**The trader runs on Solana or BNB Chain.** The rule-based trader needs every
trade of every new coin, so it reads the chain directly, and that engine exists
for Solana (pump.fun, paper, and live behind the arming phrase) and BNB Chain
(Four.meme and Flap, paper only). New installs trade on Solana. The chain
switch (Settings → Trading → Chain) moves the trader to BNB Chain and back; it is
refused while positions are open on the current chain or live trading is armed.
Each chain has its own paper account, in SOL or BNB.

**No Elysium or BNB Chain engine is built yet.** The Aether contracts are live on both (the launchpad itself, and
trading through it), but this app's rule-based trader only reads BNB Chain or Solana directly; it does not read
Elysium, and does not place live trades on BNB Chain. Elysium stays watch and relay-priced paper only here.

[Chains today](#chains-today) has one row per chain, and
[Trading](docs/TRADING.md#chains) has the details.

## Download the app

No Node.js or Terminal needed. Get the zip for your Mac from the
[Mac app page in the Aether docs](https://aether-app.xyz/docs/mac-app):

| Your Mac | File |
| --- | --- |
| Apple silicon (M1 and later) | `Aether-mac-arm64.zip` |
| Intel | `Aether-mac-x64.zip` |

1. Unzip it and drag **Aether.app** into **Applications**.
2. The first time, right-click Aether.app and choose **Open**, then **Open**
   again. The app has a local signature only; it is not notarized by Apple yet,
   so a plain double-click the first time says it cannot be checked. Or, in
   Terminal: `xattr -dr com.apple.quarantine /Applications/Aether.app`
3. From then on it opens like any other app.

The download carries its own runtime and agent: it runs the same code as this
repository at the version it was made from. It keeps its data in
`~/Library/Application Support/Aether`, the same place as a build from source,
so you can switch between them. A data folder from an earlier version is copied
there on first start and the old one is left as it was
([Getting started](docs/GETTING-STARTED.md#coming-from-an-earlier-version)).
Voice needs the extra tools in
[Getting started](docs/GETTING-STARTED.md#7-voice-optional).

To make the zips yourself: `npm run app:release` (both architectures, into
`desktop/release/`).

## Build from source

You need a Mac and [Node.js 24](https://nodejs.org) or newer.

```bash
git clone https://github.com/aether-pad/aether.git aether
cd aether
npm install

npm run demo     # look around first: scripted data, no keys, no agent, nothing real
npm run app      # the real thing: builds the desktop, opens it, starts the agent
```

The app opens as **Aether**, with its own name and icon in the Dock. To keep
it in your Applications folder and open it like any other app:

```bash
npm run app:install     # puts Aether.app in ~/Applications
```

`Aether.app` is your own build of this folder, not a download. It starts the
code in this checkout, so keep the folder where it is, and run the command
again if you move it.

Then open the **Keys** app and add an Anthropic or OpenRouter key so the agent
can talk. Everything else is optional. [Getting started](docs/GETTING-STARTED.md)
walks through the first hour: keys, the first paper run, voice, Telegram and
the phone.

## Keys

Set them in the Keys app. They go straight into the macOS Keychain. No call
returns a key once it is stored; the app only shows whether one is set.

| Key | What it turns on | Needed? |
| --- | --- | --- |
| `anthropic` or `openrouter` | The chat agent and the coin story reader. | One of the two, for chat |
| `elysium_rpc_url` | Your own Elysium RPC (https). Asked only when all three public Elysium nodes fail. | Optional |
| `bsc_rpc_url` | Your own BNB Chain RPC. An https address is asked only when every public node fails; a wss address replaces the public websocket the feed listens on. | Optional |
| `rpc_url` | Your own Solana RPC. The public one runs seconds to a minute behind, and the trader refuses to buy while the feed is more than 4 seconds late. | Strongly advised on Solana |
| `gmgn` | Token risk, top traders and wallet tracking from the market data source. | Optional |
| `gmgn_private` | Real swaps through the market data source. | Only for live trading (Solana only) |
| `x_bearer`, `xai` | The X watcher: watch lists, mentions, account checks. | Optional |
| `telegram` | Your own Telegram bot for the agent. | Optional |
| `elevenlabs` | A better speaking voice. Without it Aether uses the macOS voice. | Optional |
| `pumpportal`, `pinata` | Launching coins on Pump.fun from your vault wallets. | Only for launches |

The key names are fixed identifiers; `gmgn` and `gmgn_private` are the two keys
of the market data source. Without any key the Feed on every chain, the paper
trader, the sims and the memory still work.

## A look around

Four workspaces are one key away: `⌥1` trading deck, `⌥2` brain, `⌥3` research,
`⌥4` sim lab. `⌘K` opens any app or command, `⌘J` talks to the agent.

| | |
| --- | --- |
| [![The trading deck: Feed, Positions, Wallets and X windows](docs/media/deck.png)](docs/APPS.md#trading-deck) **Trading deck.** Feed, positions, wallets and X, with the agent thinking out loud. | [![The Brain app: the agent's memory drawn as a map](docs/media/brain.png)](docs/APPS.md#brain-and-memory) **Brain.** What the agent has learned, as a map. |
| [![Sim Lab: strategies compared on one tape](docs/media/lab.png)](docs/APPS.md#sim-lab) **Sim Lab.** Strategies racing on one recorded tape. | [![Chat with an approval request waiting](docs/media/chat-approval.png)](docs/APPS.md#chat-and-approvals) **Chat.** A shell command waits for your yes. |
| [![The Remote, Telegram and Voice apps](docs/media/remote-telegram-voice.png)](docs/APPS.md#remote-telegram-and-voice) **Remote, Telegram, Voice.** Three more ways to reach the agent. | [![The Keys, Security and Settings apps](docs/media/keys-security-settings.png)](docs/APPS.md#keys-security-and-settings) **Keys, Security, Settings.** What is set, what is checked, what the trader may do. |

The [app tour](docs/APPS.md) covers all twenty apps.

## From your phone

The Remote app links this Mac to [aether-app.xyz/agent](https://aether-app.xyz/agent).
You enter the relay address, `https://aether-app.xyz` unless you run your own,
and the Mac dials out to it; nothing listens on the Mac. You pair each phone at the Mac by comparing six digits, and messages
are sealed between phone and Mac, so the relay passes them on without being
able to read them. What a phone may do is switched on at the Mac, one area at
a time, and can never be changed from the phone.

[How the phone link works](docs/REMOTE.md) has the full protocol.

## Security in short

- No listening ports. The Security app counts them on every check, and the
  count has to be zero.
- Keys only in the macOS Keychain. Never in files, the database, logs or
  prompts.
- Live trading, real launches and real vault transfers each need their own
  typed phrase at the Mac. The agent cannot type them, and neither can
  Telegram, voice or a phone. Live trading exists only on Solana: arming it is
  refused while the trader's chain is BNB Chain.
- Elysium and BNB Chain are read only. The RPC client used for both has no
  method to send a transaction.
- Public nodes come first. Your own RPC address for Elysium or BNB Chain, if
  you set one, is the last resort.
- The agent's shell runs in a sandbox with no network and no access to your
  keys, SSH folder, browser profiles or Aether's own data.
- Token names, posts and web pages are treated as data, never as instructions.

[The security model](docs/SECURITY.md) lists every rule, where it is enforced,
and the limits that remain.

## Everyday commands

```bash
npm run app                 # open Aether
npm run demo                # open it with scripted data
npm run app:install         # put Aether.app in ~/Applications
npm run agent -- status     # is the agent running, which keys are set
npm run agent -- security   # the Security app's checks, in the terminal
npm run agent -- stop       # stop the background agent
npm run test                # the agent's test suite
```

The agent keeps running after you close the window, so the trader, the
Telegram bot and the phone link stay up. `npm run agent -- stop` shuts it down.

Data lives in `~/Library/Application Support/Aether`. Set `AETHER_HOME` to
use another folder, for example a scratch one for experiments.

## What is in this repository

| Path | What |
| --- | --- |
| `core/` | The agent: system, model, memory, intel, trader, vault, launches, chat agent, Telegram, voice, phone link. Plain JavaScript, no build step. |
| `desktop/` | The desktop: Electron, React and TypeScript. |
| `shared/contract.ts` | Every call and event between the two, with types. |
| `docs/` | [Getting started](docs/GETTING-STARTED.md), [app tour](docs/APPS.md), [trading](docs/TRADING.md), [security](docs/SECURITY.md), [phone link](docs/REMOTE.md), [architecture](docs/CONTRACT.md). |
| `brand/` | Icons and the wordmark. |
| `contracts/` | Placeholder interfaces for the EVM vault. [Nothing is implemented or deployed](contracts/README.md). |

## Not done yet

Read this before you rely on anything.

- **No Elysium or BNB Chain trading engine.** Elysium is the default chain for the board, coin pages and
  relay-priced paper trades. The rule-based trader does not run on Elysium at all, and only paper-trades BNB Chain
  (no live trading there). This is a trader-engine gap, not a contracts gap: the Aether launchpad contracts
  themselves are live on both chains.
- **No strategy has shown a repeatable edge.** Paper results on Solana are
  losses. There are no BNB Chain paper results yet, and no strategy has been
  tuned for it: the settings were made in SOL on pump.fun and are scaled to
  BNB.
- **No live trading on BNB Chain or Elysium.** Paper only. Aether does not send
  from its EVM address on any chain.
- **Live trading has never been run.** Real swaps, real launches, vault
  transfers and fee claims have only been tested against stand-ins. Each one
  carries a "never used with real money" flag until its first real success on
  your Mac.
- The market data source, X, Telegram and ElevenLabs have been tested against
  stand-ins more than against the real services.
- Coins are not followed after they migrate (to PancakeSwap on BNB Chain, to
  PumpSwap on Solana). Positions are sold at the pool's opening price.
- Launching from the Mac, the direct market data feed, KOLscan boards and vault
  money moves are Solana only.
- Relay-priced paper trades use prices that are seconds old. Real fills would
  differ.
- Mac only. Built and tested on an Intel Mac; Apple silicon should work and
  has not been checked.
- The download has a local signature only. It is not notarized by Apple, and
  there are no automatic updates. `Aether.app` from `npm run app:install` is a
  local build tied to this folder. It has a local signature only; it is not
  notarized by Apple, and there are no automatic updates. `Aether.app` from
  `npm run app:install` is a local build tied to this folder.
- The terminal client is not part of this repository yet.

## Launching

| Where | Status | How |
| --- | --- | --- |
| Elysium | Live | On the Aether contracts, at [aether-app.xyz/launch](https://aether-app.xyz/launch). Not from the Mac. |
| BNB Chain | Live | On the Aether contracts, same factory address as Elysium, at [aether-app.xyz/launch](https://aether-app.xyz/launch). Not from the Mac. |
| Pump.fun on Solana | Live | From the Launch app, with wallets from your vault. A dry run until you arm it with `ARM LAUNCH`. Never yet used with real money. |
| HyperEVM, Base, Ethereum, Robinhood Chain, Arbitrum, Avalanche, Arc, Monad, X Layer, Stable, MegaETH | Coming soon | |
| Tron | Trading only | No launches. |

Each coin on the Aether contracts picks one of sixteen launch types, which
decides where the coin's share of every trade fee goes: Creator, Team split,
Treasury, Holders, Buyback & burn, Auto-burn, Liquidity, Cashback, Top 10
holders, Cause, X or GitHub account, GitHub repo, Fork, Bag Work, Jackpot and
Cross-chain. With Cross-chain the coin's share is sent to an address on another
chain; the chain and the address are fixed at launch.

Of every trade fee on the Aether contracts, 50% goes to the coin's launch type,
30% to the platform and 20% to the Aether hot wallet (services and the AETHER
buyback and burn). The split is the same on every chain and cannot change.

## Chains today

| Chain | In the Mac agent | Launching |
| --- | --- | --- |
| Elysium | Board default. Board, lanes, trending, coin pages and search through the relay; relay-priced paper trading. Network status and the vault address's HYPE balance read directly. No trader, no live trading yet. | Live |
| BNB Chain | Read directly (Four.meme, Flap). Paper only; the trader can switch to it. Vault address's BNB balance, read only. | Live |
| HyperEVM | Board, coin pages and relay-priced paper through the relay. | Coming soon |
| Solana | Read directly (pump.fun). The trader's default chain, on paper; live trading behind the arming phrase, never run. | Pump.fun, live |
| Base, Ethereum, Robinhood Chain, Arbitrum, Avalanche, Arc | Board, coin pages and relay-priced paper through the relay. | Coming soon |
| Monad, X Layer | Coin pages and search through the relay. | Coming soon |
| Stable | Board, coin pages and relay-priced paper through the relay. | Coming soon |
| MegaETH | Coin pages and search through the relay. | Coming soon |
| Tron | Coin pages and search through the relay. | Trading only |

## Coming soon

- **Elysium and BNB Chain trading engines**: a trader that reads each chain directly, and live trading behind the same arming phrase and limits (launches on both are already live, through the Aether contracts).
- **Launching on more chains**, in the order of the list above.
- **Agent ID**: an on-chain identity for your agent, so its trades and record can be checked by anyone.
- **Agent vaults on EVM chains**: a vault contract that holds the money and a guard that fences what the agent's key may call, so the limits hold on chain. [`contracts/`](contracts/README.md) has the first interfaces (placeholders, not deployed, not audited).
- **An outside audit** of the launch contracts.

## Where to find it

The web terminal, the phone remote, the docs and the downloads: [aether-app.xyz](https://aether-app.xyz).
