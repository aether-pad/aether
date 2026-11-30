# Getting started

From a fresh Mac to an agent that trades paper money, talks, and answers on
your phone. Each step works without the ones after it, so stop wherever you
have what you need.

## 1. What you need

| | |
| --- | --- |
| A Mac | Built and tested on macOS 26 on an Intel Mac. Apple silicon should work and has not been checked. |
| Node.js 24 or newer | Only to build from source: [nodejs.org](https://nodejs.org) or `nvm install 24`. The downloaded app brings its own. |
| An Anthropic or OpenRouter key | For the chat agent. The Feed, the paper trader and the sims run without it. |
| Optional | A paid Solana RPC address, your own Elysium or BNB Chain RPC address, a market data key, an X key, a Telegram bot token. See [Keys](../README.md#keys). |

Voice needs two more things, covered in step 7.

## 2. Install and look around

**The quick way: download the app.** From the
[Mac app page in the Aether docs](https://aether-app.xyz/docs/mac-app), get
`Aether-mac-arm64.zip` (Apple silicon) or `Aether-mac-x64.zip` (Intel). Unzip
it, drag **Aether.app** into **Applications**, and the first time right-click
it and choose **Open** (it is not notarized by Apple yet; or run
`xattr -dr com.apple.quarantine /Applications/Aether.app` in Terminal). It
needs no Node.js. Skip to step 4. If you used an earlier version of the app,
read [Coming from an earlier version](#coming-from-an-earlier-version) first.

**From source** (Node.js 24 needed):

```bash
git clone https://github.com/aether-pad/aether.git aether
cd aether
npm install
npm run demo
```

`npm run demo` opens the desktop with scripted data. No agent starts, no key
is read, nothing is real. Use it to learn where things are:

- The **strip** along the top shows the mode (paper or live), the chain the
  trader works on, the link to the agent, feed speed and lag, equity, warning
  lamps, and the Engine and Voice switches.
- The **dock** along the bottom opens apps. The four buttons on the right are
  workspaces: Deck, Brain, Research, Lab.
- The **orb** in the middle of the dock is the agent. Click it, or press `⌘J`,
  to talk.

| Keys | What they do |
| --- | --- |
| `⌘K` | Open any app or run any command |
| `⌘J` | Talk to Aether |
| `⌥1` `⌥2` `⌥3` `⌥4` | Trading deck, brain, research, sim lab |
| `⌥←` `⌥→` `⌥↑` `⌥↓` | Snap the focused window to a half |
| `⌥U` `⌥I` `⌥J` `⌥K` | Snap it to a quarter |
| `⌥↵` | Maximise it |
| `⌥0` | Clear the desk |
| `⌘W` `⌘M` | Close or minimise a window |
| `⌃Tab` | Next window |
| `⌘⇧A` | Watch the agent's workspace, or go back to yours |

## 3. Start the real thing

```bash
npm run app
```

The first run builds the desktop, makes `Aether.app` inside
`desktop/out/`, opens it and starts the agent in the background. From then on
the Dock, the menu bar and Activity Monitor all say Aether.

To open it without a terminal:

```bash
npm run app:install
```

That puts `Aether.app` in `~/Applications`. Drag it to the Dock if you like.
It is your own build of this folder and starts the code in it, so:

- keep the folder where it is, and run `npm run app:install` again if you move
  it or pull new code;
- macOS asks once for each permission (microphone, controlling other apps) the
  first time a feature needs it, under the name Aether.

The agent keeps running when you close the window. That is on purpose: the
trader, Telegram and the phone link stay up. To stop it:

```bash
npm run agent -- stop
```

## 4. Add a model key

Open **Keys** (`⌘K`, type "keys"). Next to Anthropic or OpenRouter, press Set
and paste the key. It goes into the macOS Keychain. The row turns green and the
orb can answer.

No chain needs a key to start. The Feed opens on Elysium through the relay at
aether-app.xyz. The trader starts on BNB Chain and reads public nodes. If you
have RPC addresses of your own, add them as `elysium_rpc_url` or `bsc_rpc_url`:
the public nodes are still asked first, and yours only when they all fail.

If you trade on Solana, add `rpc_url` too if you have a paid Solana RPC. On the
public Solana RPC the feed falls seconds to a minute behind, and the trader
will not buy while it is more than 4 seconds late.

## 5. The first paper run

There are two kinds of paper trading. Start with either.

**By hand, on Elysium.** This is what the Feed shows when it opens.

1. Press `⌥1` for the trading deck. **Feed** lists Elysium's trending coins
   and its launchpad lanes: new, near migration, migrated. The data comes from
   the relay and is a few seconds old.
2. Open a coin for its page: price, liquidity, top holders.
3. Use the Paper tab to buy with paper dollars. Each relay chain starts with
   $1,000 of them. The position is marked "relay-priced", because the fill
   comes from the relay's last price and not from the chain.
4. The chain dropdown at the top of the Feed switches to any other chain. They
   need no key on your Mac.

**By the trader, on BNB Chain or Solana.** The rule-based trader reads the
chain itself, so it runs only where Aether has an engine. Elysium is not one of
those chains yet.

1. Switch the Feed's dropdown to BNB Chain. It fills with new coins on
   Four.meme and Flap as they trade. To trade Solana instead, change
   Settings → Trading → Chain.
2. Open **Settings** → Trading and pick a strategy.
   [Trading](TRADING.md) explains each one and every setting.
3. Turn on the **Engine** switch in the strip. The trader starts on 0.2 BNB
   of paper money on BNB Chain, or 1 SOL on Solana. Each chain has its own
   paper account.
4. Watch **Positions** for entries and exits, and **Recorder** for every
   decision with its reason, including the coins it turned down.
5. Ask the agent what it is doing. `⌘J`, then "why did you skip that one?"

To add paper money for the trader, use Paper money in the Positions app, or
ask: "add 1 BNB paper money" (or SOL on Solana). Turning the Engine off stops
new entries; open positions run to their exits.

Expect to lose paper money. See [the paper results](TRADING.md#paper-results).
No strategy has been tuned or tested on BNB Chain yet; the settings were made
for pump.fun and are scaled to BNB. On BNB Chain and on Elysium Aether is paper
only.

## 6. Test before you trust

Open the lab with `⌥4`.

1. In **Sim Lab**, press Rec to record the live feed to a tape. Twenty minutes
   is a useful length.
2. Tick the strategies to race and press Run. Every strategy trades the same
   tape, with modelled fees and slippage.
3. Change a setting, run again, compare. The same tape, seed and settings
   always give the same result, so a difference comes from your change.

## 7. Voice (optional)

Speech is recognised on the Mac with whisper.cpp. Audio is not stored and is
not sent anywhere.

```bash
xcode-select --install       # Apple's command line tools, for the small audio helper
brew install whisper-cpp     # the speech recogniser
```

Then open **Voice** and follow its setup panel. It builds the helper and
downloads the speech model. Press Start, and allow the microphone when macOS
asks.

In background mode Aether acts only on sentences that begin or end with its
wake word, "aether": "Aether, how are we doing?" The recogniser often writes
the name as "ether", and that is accepted too. Push-to-talk is the other mode.

## 8. Telegram (optional)

You run your own bot, so nobody else's server sits in between.

1. In Telegram, open @BotFather, send `/newbot` and follow it. It ends with a
   bot token.
2. In **Keys**, set `telegram` to that token.
3. In the **Telegram** app, set the owner username: your own @name. The bot
   answers that account and no other. Until it is set the bot answers nobody.
4. Press Start. The app shows a six-digit code. Send `/pair <code>` to your bot
   from your account.

Commands: `/status`, `/positions`, `/go`, `/halt`, `/stop`, `/mute`,
`/unmute`, `/new`, `/unpair`. Or just write to it as you would in Chat.

If you change your username on Telegram, change it in the app as well.

## 9. Your phone (optional)

1. Open **Remote**. Enter the relay address, `https://aether-app.xyz`, and turn
   the link on. The Mac dials out; no port opens.
2. On the phone, go to [aether-app.xyz/agent](https://aether-app.xyz/agent) and
   sign in.
3. Press Pair a phone in the Remote app and type the code on the phone. Both
   screens then show six digits. If they match, approve on the Mac.
4. In the Permissions tab, switch on what this phone may do: chat, trade,
   approve, and so on. Everything is off until you turn it on.
5. In the Authenticator tab, add an authenticator app. Vault and real-money
   actions from a phone need its code.

A phone can never arm live trading, change keys, change where money goes,
withdraw, see the recovery phrase, or change its own permissions. Those stay
at the Mac.

## 10. Check your setup

Open **Security**. Every row should pass: no listening ports, files readable
by you alone, secrets only in the Keychain, live trading disarmed. The same
from a terminal:

```bash
npm run agent -- security
npm run agent -- status
```

## When something is off

| What you see | What to do |
| --- | --- |
| The strip says the link is down | The agent did not start. Run `npm run agent -- status`, then look at the newest file in `~/Library/Application Support/Aether/logs`. |
| "Aether is not built here" on opening the app | The folder moved or was never built. In the folder: `npm install`, then `npm run app`. |
| The RPC lag lamp is amber or red | The trader's feed is behind the chain. On Solana, add a paid RPC as `rpc_url` in Keys. On BNB Chain the public nodes are tried in turn; your own `bsc_rpc_url` is asked when they all fail. |
| The Feed shows stale relay data, or none | Lists keep their last copy for up to 10 minutes and the app tries again by itself. Check your connection, and Settings → Trading → Market data if you set a relay of your own. |
| The orb says it has no model key | Add an Anthropic or OpenRouter key in Keys. |
| Voice hears nothing | System Settings → Privacy & Security → Microphone: allow Aether. Then Stop and Start in the Voice app. |
| The bot does not reply | The owner username in the Telegram app must match the account you write from, and that account must have sent `/pair` with the current code. |
| You want a clean slate for experiments | `AETHER_HOME=/some/empty/folder npm run app` runs a separate agent with its own data. |

## Coming from an earlier version

Before version 0.5 the app had other names. Nothing you saved is lost, and
nothing old is changed.

- **Data.** On its first start Aether looks for the earlier data folder,
  `~/Library/Application Support/Attention` or, older still,
  `~/Library/Application Support/Trencher`, and copies it to
  `~/Library/Application Support/Aether`: settings, memory, trade history,
  tapes and the desktop profile. It is a copy (a clone on APFS, so it takes
  almost no extra space). The old folder is never changed or deleted. If the
  old app is still running, Aether asks it to quit first; if it will not, quit
  it yourself and start Aether again.
- **Keys.** Keychain items saved by the earlier app (service
  `attention.<name>`, account `attention`, or `trencher.<name>`, account
  `trencher`) are copied to `aether.<name>`, account `aether`, the first time
  each one is read. The old item stays where it is. Deleting a key in the Keys
  app removes the old item as well, so it cannot come back.
- **Settings in your shell.** The data folder is set with `AETHER_HOME`. The
  older names `ATTENTION_HOME` and `TRENCHER_HOME` are still read.
- **The phone link.** A Mac that was paired through an earlier relay address
  keeps that address and keeps working. The address is a setting in the Remote
  app.
- **The wake word.** A wake word saved by an earlier version keeps working: it
  now answers to "aether".

Help and docs: [aether-app.xyz/docs](https://aether-app.xyz/docs).
