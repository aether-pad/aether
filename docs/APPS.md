# App tour

The Aether desktop is laid out as a small operating system. Every tool is an
app in its own window. You arrange the windows, or let a workspace do it.

All pictures here come from demo mode (`npm run demo`): the coins, wallets,
posts and numbers are scripted, and nothing in them is real.

The desktop opens in the day theme. A night theme is in Settings. This page
describes what each app does, not how it is drawn.

- [The desk](#the-desk)
- [Trading deck](#trading-deck)
- [Brain and Memory](#brain-and-memory)
- [Research](#research)
- [Sim Lab](#sim-lab)
- [Chat and approvals](#chat-and-approvals)
- [Positions and Wallets](#positions-and-wallets)
- [Launch and Vault](#launch-and-vault)
- [Remote, Telegram and Voice](#remote-telegram-and-voice)
- [Keys, Security and Settings](#keys-security-and-settings)
- [Skills, Files and KOLscan](#skills-files-and-kolscan)

## The desk

![Switching between the four workspaces](media/workspaces.gif)

**The strip** runs along the top. It shows the mode (paper or live), the chain
the trader works on, the link to the agent, feed speed and lag, a lock with the
count of listening ports (it should read 0), the trader's equity in BNB or SOL
and in dollars, progress toward the goal, open positions, a row of warning
lamps, and the Engine and Voice switches.
The lamps light when fees stall on a held coin, the feed falls behind, a key
is missing, an approval is waiting, or a security check fails.

**The dock** runs along the bottom. Icons open apps, grouped as trading, mind,
intel and system. On the right are the four workspaces.

**The orb** in the middle of the dock is the agent. The label beside it says
what it is doing: watching, thinking, acting. Click it or press `⌘J` to talk. When the
agent works on the desk you see its pointer move, open windows and click, and
a label says what it is doing.

**Workspaces.** `⌥1` trading deck, `⌥2` brain, `⌥3` research, `⌥4` sim lab.
The agent has a workspace of its own, so it does not move your windows while
you use them. `⌘⇧A` shows its workspace and takes you back.

**The palette.** `⌘K` finds any app, layout or command by name.

## Trading deck

![The trading deck: Feed, Positions, Wallets and X, with the agent's thinking panel open](media/deck.png)

`⌥1`. Four windows:

- **Feed** is the board. A dropdown at the top picks the chain, from the same
  list of fifteen everywhere: Elysium, BNB Chain, HyperEVM, Solana, Base,
  Ethereum, Robinhood Chain, Arbitrum, Avalanche, Arc, Monad, X Layer, Stable,
  MegaETH, Tron. It opens on **Elysium**.
  - On Elysium, HyperEVM, Base, Ethereum, Robinhood Chain, Arbitrum, Avalanche,
    Arc and Stable the board is the relay's, from aether-app.xyz: trending,
    new, near migration, migrated, search, a coin page with top holders, and a
    Paper tab for relay-priced paper trades in paper dollars. The data is a few
    seconds old. These chains are watch and paper only; the board says so.
  - On Monad, X Layer, MegaETH and Tron there are search and coin pages only.
  - On BNB Chain and Solana the board is Aether's own feed, read from the chain
    trade by trade: Four.meme and Flap coins on BNB Chain, pump.fun coins on
    Solana. Each coin carries its chain and venue. Columns: age, market cap,
    volume, fees with their growth, holders, the score, and flags such as
    `BUNDLE`, `DEV SOLD`, `NO SOCIALS`, `PHISHING`. Views along the top filter
    by stage (all, new, near migration, migrated, trending, held). The line at
    the bottom is the trader's latest decision. A coin also has "More from the
    relay": holders, liquidity, moves per time window.
- **Positions** shows equity, the result since the start, the win rate, and
  each open position with its state (probing, runner), entry, current price
  and result.
- **Wallets** lists the wallets you track with a confidence score, hit rate
  and recent result.
- **X** shows posts from your watch lists, with the coins they mention.

The panel on the left of the picture is the orb opened up: what the agent is
thinking right now, with links to the coins it mentions.

![The agent buying and selling a coin in the Feed](media/hero.gif)

## Brain and Memory

![The Brain app: the agent's memory as a map](media/brain.png)

`⌥2`.

- **Brain** draws the agent's memory as a map. Each dot is something it filed:
  a trade, a lesson, a token, a wallet, a note. Dots cluster by segment
  (animal, AI, food, sports and so on) and lines join things that belong
  together. Green is a win, red a loss. The table beside it gives the win rate
  and result per segment.
- **Memory** is the same store as a searchable list. Open any entry to read
  what was filed and what it links to.
- **Recorder** is the running log: thoughts, decisions and actions, each with
  its reason. Filter by source, action or level, or pause it to read.

Every closed trade is filed automatically with its reasons. The agent also
writes lessons when it sees a pattern, and recalls them when a similar coin
appears.

## Research

![The research workspace: X, KOLscan, Wallets and Chat](media/research.png)

`⌥3`. X on the left, KOLscan and Wallets in the middle, Chat on the right:
read what is being posted, see who is making money, track a wallet, and ask
the agent about any of it without leaving the screen.

## Sim Lab

![Sim Lab: strategies compared on one tape](media/lab.png)

`⌥4`.

- **Sim Lab** races strategies on a recorded tape. Tick strategies on the left,
  choose a tape and a length, press Run. The chart draws each strategy's
  equity; the table ranks them by result, with trades, win rate and drawdown.
  Rec records a new tape from the live feed.
- **Settings** sits beside it so you can change a value and run again.
- **Recorder** shows what the engine decided while you test.

[Trading](TRADING.md#sim-lab) explains how to read the results.

## Chat and approvals

![Chat with an approval waiting](media/chat-approval.png)

**Chat** keeps your conversations with the agent as sessions. Each answer
shows the tools it used: here it read memory stats and the trader's status,
then changed a setting when asked.

When the agent wants to do something risky (run a shell command, drive another
app with AppleScript, type into another app, give its shell network access) it
stops and asks. The request shows exactly what will run. **Allow once** runs
it; **Deny** refuses. Requests expire after two minutes. The agent cannot
answer its own request.

## Positions and Wallets

![The Positions and Wallets apps](media/positions-wallets.png)

- **Positions** has the trader's equity curve, the goal bar, open and closed
  positions, and Paper money for topping up or restarting the paper account.
  Relay-priced paper positions live in the Feed's Paper tab, per chain.
- **Wallets** shows each tracked wallet's confidence, hits and misses and
  result, with a live column of what those wallets are buying and selling now.
  Trust a wallet and the copy lane may follow it. Mute one to stop hearing
  about it.

## Launch and Vault

![The Launch and Vault apps](media/launch-vault.png)

- **Launch** drafts and launches coins on Pump.fun, on Solana. Start an empty
  draft or start from a post on X. Proposals from the agent wait here for your
  yes. The bar at the top shows today's launches and SOL against your daily
  limits. Until you arm launching, every launch is a dry run.
- **On Elysium** coins launch on the Aether contracts at
  [aether-app.xyz/launch](https://aether-app.xyz/launch), not from the Mac.
  The contracts are being deployed; launching opens on the site when they are
  live. The app lists the sixteen launch types and links there. Every other
  chain is marked Coming soon, and Tron is trading only.
- **Vault** holds the wallets made from your recovery phrase: the vault
  wallet, your bundle wallets and the pinned trading wallet, all on Solana.
  The same phrase gives one EVM address, the same on every EVM chain. The
  Vault shows its HYPE balance on Elysium, or its BNB balance on BNB Chain.
  That address can receive and hold; Aether cannot send from it. Tabs:
  wallets, move money, history, recovery phrase, agent. The Agent tab sets how
  much SOL a day the agent may move inside the vault, if any.

Both show a "never used with real money" flag until the first real success.
See [Launching and the vault](TRADING.md#launching-and-the-vault).

## Remote, Telegram and Voice

![The Remote, Telegram and Voice apps](media/remote-telegram-voice.png)

Three ways to reach the agent when you are not at the keyboard.

- **Remote** links this Mac to your phone through a relay. Tabs: link, phones,
  permissions, authenticator, alerts, log. The Mac dials out; nothing listens
  on it. The log records every request from a phone, allowed or refused.
- **Telegram** runs your own bot. It answers one account: the owner username
  you set here, paired with a six-digit code. The list at the bottom is what
  the bot understands.
- **Voice** listens for the wake word, "aether", and reads answers aloud. It shows the
  input level, the microphone permission, the speech model, the voice it
  speaks with, and a transcript of what it heard.

Setup for each is in [Getting started](GETTING-STARTED.md#7-voice-optional).

## Keys, Security and Settings

![The Keys, Security and Settings apps](media/keys-security-settings.png)

- **Keys** lists every key Aether can use, what it turns on, and whether it
  is set. Set, replace or delete. Values go to the macOS Keychain and are
  never shown again.
- **Security** runs the checks: no listening ports, the socket and data folder
  readable by you alone, a fresh session token, secrets only in the Keychain,
  live trading disarmed. Below it are the rules the desktop itself follows.
  Re-check runs them again.
- **Settings** has a section per area: launching, real money, model, trader
  (with the chain under Trading),
  agent, app, Telegram, voice, X. Trading settings are sliders with their
  ranges.

## Skills, Files and KOLscan

![The Skills, Files and KOLscan apps](media/skills-files-kolscan.png)

- **Skills** are instructions the agent can load for a kind of task: reading
  the feed, scouting wallets, coaching a sim, driving the Mac. Switch each
  on or off. The ones that could trade through the market data source are locked off. Your own
  skills go in the skills folder inside the data folder.
- **Files** shows the agent's workspace, the one folder it may write to:
  exports, notes and reports. Read-only from here.
- **KOLscan** shows the daily, weekly and monthly boards of profitable
  Solana wallets. Track one and it joins your Wallets list.
