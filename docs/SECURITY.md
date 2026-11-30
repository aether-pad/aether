# Aether security model

Aether is one local process (`node core/src/daemon.js`) that owns the agent, the
trader, memory, the vault, launches, voice, Telegram and the phone link.
The desktop app and any other local client talk to it. This page says what is
protected, how, and what is not.

Check the current state at any time in the Security app, or from a terminal
with `npm run agent -- security`.

## What is enforced

| Area | Rule | Where |
| --- | --- | --- |
| Network | The daemon opens no listening socket of any kind: no TCP, no HTTP, no WebSocket server. It only makes outbound connections (Anthropic or OpenRouter, the market data source, PumpPortal, Jito, Pinata, a Solana RPC, public Elysium and BNB Chain nodes or your own RPC for either, BNB price tickers, IPFS for Flap coin details, X, xAI, KOLscan, Telegram long polling, your relay when the phone link is on, and the relay's public market routes for chart and coin data, aether-app.xyz by default). The market routes are plain GETs with no sign-in and nothing about you in them; the market data provider's key stays on the relay, never on the Mac. Their answers are size-capped and copied field by field. | `core/src/rpc.js`; the security check counts listeners for the daemon's process tree |
| Entry point | One Unix domain socket, mode `0600`, inside an owner-only `0700` folder. Every connection must present the session token (a random value in a `0600` file, new on every daemon start, compared in constant time) before any other call. | `core/src/rpc.js`, `core/src/paths.js` |
| Secrets | API keys live only in the macOS Keychain (service `aether.<name>`, account `aether`). They are never written to files, the database, logs, events or prompts. Clients can set and delete a key and see whether one is set. No call returns a key. Items saved by an earlier version of the app are copied to these names the first time each is read, and the old item is left in place ([Coming from an earlier version](GETTING-STARTED.md#coming-from-an-earlier-version)). | `core/src/keychain.js`, `core/src/sys/index.js` |
| Live trading | The trader starts in paper mode. Live trading exists only on Solana; on Elysium and BNB Chain it is not built, and `trade.arm` is refused while the trader's chain is BNB Chain. Going live takes `trade.arm` with the typed phrase `ARM LIVE`, from the owner. The chat agent has no tool for it, and `sys.config.set` refuses to change the mode. While live, starting the trader or changing settings from chat needs an approval that cannot be made permanent. | `core/src/trench`, `core/src/agent/tools.js` |
| Agent shell | Commands run under `sandbox-exec` with a deny-by-default profile for the parts that matter: no network, writes only inside the workspace folder, no reading of Aether's own data, `~/.ssh`, cloud credentials, browser profiles, Keychain files or `.env` files, and no running `security`, `osascript` or `sudo`. The environment is rebuilt from scratch, so no daemon variables leak in. A time limit kills runaway commands. | `core/src/agent/mac.js` |
| Agent files | The files tool is confined to the workspace. Paths are resolved through symlinks before the check. | `core/src/agent/tools.js` |
| Approvals | Shell commands, AppleScript, typing into other apps and network access for the shell wait for the owner. An approval cannot be answered by the agent itself. Voice and Telegram can answer only if the owner turned that on (`voice.canApprove`, `agent.telegramCanApprove`; both off by default). | `core/src/agent/approvals.js` |
| Settings | The agent can change trading and intel settings (paper mode freely, live mode with approval). It cannot change its own permissions, voice, Telegram, models or skills settings. | `core/src/agent/tools.js` |
| Untrusted text | Token names, websites, X posts, wallet labels, market data output, file contents and command output are passed to the model as data. The system prompt tells the model never to follow instructions found there, and nothing in that text can reach a tool without going through the same approvals. | `core/src/agent/prompt.js` |
| Chain switch | `chain.set` is Mac only, and is refused while positions are open on the current chain or live trading is armed. BNB and SOL paper accounts are kept apart. | `core/src/trench/index.js` |
| Elysium and BNB Chain | Everything Aether reads from these chains itself (Elysium: network status and the vault address's HYPE balance; BNB Chain: the launchpad feed and the BNB balance) goes through one read-only RPC client. It allows read methods only and has no method to send a transaction. Public nodes are asked first: three for Elysium, in rotation, and the public BNB Chain pool. The owner's own RPC address (`elysium_rpc_url`, `bsc_rpc_url`, `chain.bscRpcPool`) is the last resort, asked only when every public node has failed for that call. One exception: a `bsc_rpc_url` that starts with `wss://` replaces the public websocket the BNB Chain feed listens on. Elysium's status check fails when a node answers with another chain id. | `core/src/chain/evm-rpc.js`, `core/src/market/index.js`, `core/src/trench/bsc` |
| Market data | The agent can call read market data commands only (token, market, portfolio, track). Swap, order and key-management commands are refused in code, and the bundled swap skills are locked off. | `core/src/agent/tools.js`, `core/src/agent/skills.js` |
| Telegram | The bot answers one Telegram account. Two locks, both required: the owner username set on the Mac (Telegram app), checked on every message and button press, and pairing with a six-digit code shown on the Mac, which pins the account's numeric id. With no owner username set the bot answers nobody and shows no code. Any other username gets no reply at all, even with the right code. A paired chat whose username stops matching is ignored and gets no notifications. Changing the owner username unpairs the old chats. The agent, a Telegram chat and voice cannot change it, and neither can the generic settings call. Private chats only. Five wrong codes lock a chat out. The bot uses long polling, so there is no webhook and no inbound port. | `core/src/telegram/bot.js` |
| Voice | Speech recognition runs on the Mac (whisper.cpp) unless the owner picks OpenRouter for it (off by default; while OpenRouter is off nothing is sent to it, not even a model-list request). Telegram voice notes are downloaded only from the owner, after the same owner and pairing checks as text. Audio is not stored. In background mode nothing is sent to the model unless the wake word opens or closes the sentence. Aether's own speech is rejected in three ways: echo cancellation in the audio helper, a higher detection bar while it talks, and a text match against what it just said. The speech model can be kept loaded in a small helper compiled on the Mac from `core/src/voice/helper/whisper.c` against Homebrew's whisper-cpp; it reads audio from a pipe and writes text to a pipe, opens no port or file, and quits after 10 idle minutes. The recognition prompt holds only the app's vocabulary, the tickers of coins on the board or held, and Aether's own last sentence. | `core/src/voice` |
| Market data feed | Read-only market data calls go straight to the market data source's API over HTTPS with the key from the Keychain (header only, never in a URL or a log), inside a request budget; on any rate-limit answer every call stops until the reset time. Trading keeps the separate CLI path with the trading key. | `core/src/trench/gmgn-http.js` |
| Auto strategy | The agent may change its own trading settings only within fixed bounds, never the size per trade, start equity, max open or goal, and in live mode not at all unless the owner turns that on. Every switch is logged with its reason. | `core/src/trench/adapt.js` |
| Trading wallet address | The address real orders and vault money go to is set at the Mac only (desktop app or terminal). The agent, a phone, Telegram, voice and other modules are refused, in the generic settings call and in `vault.gmgn.set`. The vault pins the address; if the trading setting ever differs from the pin, the vault treats the trading wallet as not set. | `core/src/sys/index.js`, `core/src/vault/index.js`, `core/test/sys-guards.test.js` |
| Recovery phrase | One 12-word phrase is created in the Keychain the first time the vault starts. It is written create-only: a failed Keychain read can never lead to a new phrase replacing the old one. It is shown on the Mac only, after the typed phrase `SHOW SEED` (plus an authenticator code once one is set up). No call returns a private key. The phrase also gives one EVM address (m/44'/60'/0'/0/0), the same on Elysium, BNB Chain and every other EVM chain, for receiving and holding; no EVM private key is stored separately or logged, and Aether does not send from it on any chain. The vault signs only its own transfers and launch transactions, and refuses to sign bytes it did not build or check. | `core/src/vault/seed.js`, `core/src/chain/evm-key.js`, `core/src/vault/signer.js`, `core/src/keychain.js` |
| Vault fence | Money moves only between the vault wallet, the bundle wallets made from the phrase, and into the pinned trading wallet. The one way out is `vault.withdraw`, Mac only, with the typed phrase `WITHDRAW`. Real transfers need `vault.arm` with `ARM VAULT` on the Mac and a backed-up phrase; until then every move is a dry run. The agent moves money only when the owner gave it authority, inside a daily SOL limit, and never out of the fence. Bundle wallets are created by the owner, never by the agent. | `core/src/vault/fence.js`, `core/src/vault/index.js` |
| Launching | Real launches need `cook.arm` with `ARM LAUNCH` on the Mac; until then every launch is a dry run that sends nothing. Daily limits on launches and SOL apply to everyone. The agent cannot launch on its own without an exit plan, cannot arm, cannot raise the limits, and cannot give a picture except as an https link. Telegram and voice cannot launch. Transactions PumpPortal returns for vault-wallet launches are checked against an allow-list of programs and instructions before they are signed. | `core/src/cook`, `core/src/cook/seed/check.js` |
| Phone link | Off by default. When on, the Mac dials out over `wss` to the relay the owner entered (`https://aether-app.xyz`, or one the owner runs); nothing listens on the Mac. Each phone is paired on the Mac with a code and a six-digit comparison, and gets its own key. Messages are sealed end to end between phone and Mac, so the relay passes them on without reading them. A phone can call only the methods on an allow-list, each behind a switch the owner sets on the Mac (`chat`, `trade`, `liveTrade`, `cook`, `vault`, `approve`). A phone can never arm anything, change keys, change the trading wallet address, withdraw, see the phrase, or change what a phone may do. Every request from a phone, allowed or refused, is written to the action log. | `core/src/remote`, `docs/REMOTE.md` |
| Authenticator | Set up on the Mac only (the QR code never leaves it). Vault and bundle actions from a phone are refused until it exists, then need a code; real-money trades and launches from a phone need one too by default. A code unlocks that one phone for a short window (120 s by default, 0 = every action). A code is accepted once, and five wrong codes in a row lock code entry for five minutes. | `core/src/remote/totp.js` |
| Desktop | The window loads from a private app scheme with a strict content security policy. The renderer has no Node access and no network access. The preload exposes three functions: `call`, `on`, `status`. Navigation and new windows are blocked. | `desktop/src/main` |

## Known limits

- **Other programs running as you.** The Keychain items can be read by any
  program running under your macOS account that calls `/usr/bin/security`,
  because the daemon itself reads them that way. The sandbox stops the agent's
  own shell from doing this. It does not stop unrelated malware already running
  as you. The same is true of the socket: a program running as you can read the
  token file and talk to the daemon. Aether protects against the network and
  against other users on the Mac, not against a compromised account.
- **Prompt injection.** The defences above limit what a hostile token page or
  post can cause: reading tools, paper-mode settings, and requests that wait
  for your approval. They cannot guarantee the model is never misled. Read
  approval requests before allowing them, and keep "always allow" off for the
  shell.
- **The desktop inspector.** `Aether.app` (what `npm run app` opens) has
  Electron's run-as-Node, `NODE_OPTIONS` and `--inspect` switches turned off,
  and the app also refuses to start when given a debugging flag. Starting the
  stock Electron instead (`node desktop/scripts/run.mjs --plain`) leaves those
  switches on: launched with `--inspect`, Electron opens a debugging port for
  a moment before the app exits.
- **A local signature, not a notarized app.** The downloaded `Aether.app` and
  the one you build yourself carry a local signature only. Neither is notarized
  by Apple, and there are no automatic updates. A build from source runs the
  code in its folder, so anything that can write to that folder can change
  what the app runs.
- **Microphone permission** is granted by macOS to the app that launched the
  daemon: Aether when you open the app, your terminal when you start the
  daemon from one.
- **Live trading keys.** Live trading exists only on Solana, and has never
  been run. Live swaps need the market data source's trading key (stored under
  the key name `gmgn_private`).
  Whoever holds that key can move the funds it controls. Use a wallet that
  holds only what you are willing to trade.
- **The relay and market data.** Boards, coin pages and relay-priced paper
  prices for Elysium and the other relay chains are what the relay says they
  are. Aether cannot check them against the chain, so treat them as a view.
  No real order is ever built from them.
- **The earlier data folder stays.** The first start copies an earlier
  version's data folder and leaves the original where it was, with everything
  in it. Delete it yourself once you no longer want it.
- **The relay and notifications.** The relay knows which account owns which
  agent, device names, and when each was last online. It cannot read messages.
  Notification text is the exception: it passes through the relay and the
  phone maker's push service in the clear. Set notifications to Private to
  send only "Aether has an update".
- **Real-money routes that have never run.** Trading wallet launches, vault-wallet
  launches through PumpPortal and Jito, vault transfers and fee claims have
  been tested against fakes only. Each carries a "never used with real money"
  flag until its first real success on this Mac. Start with small amounts.
- **The recovery phrase is the money.** Anyone with the 12 words, or with
  access to your macOS account's Keychain, controls the vault and bundle
  wallets, and the EVM address made from the same words. Keep in the vault only what you are willing to lose.
- **`sandbox-exec`** is a macOS tool Apple marks as deprecated. It works on
  macOS 26 and the test suite runs real commands through it, but a future
  macOS could remove it. If it is missing, shell commands fail. There is no
  unsandboxed fallback.

## Reporting

`npm run agent -- security` prints every check and exits non-zero if one
fails. Being armed for live trading, real launches or real vault transfers is
shown as a note, not a failure.

Found a hole? Report it privately through [aether-app.xyz](https://aether-app.xyz/docs/help)
before posting it in public.
