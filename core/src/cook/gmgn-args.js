/**
 * gmgn-args.js — the exact gmgn-cli argument arrays the cook module sends.
 * Written against gmgn-cli 1.7.1: skills/gmgn-cooking/SKILL.md and
 * dist/commands/cooking.js (create), skills/gmgn-swap/SKILL.md and
 * dist/commands/swap.js (swap, order get), skills/gmgn-market/SKILL.md (market
 * search), skills/gmgn-token/SKILL.md (token info), dist/commands/portfolio.js
 * (portfolio token-balance).
 *
 * Arrays only (gmgn.js spawns without a shell). Every value is checked again
 * here, whatever the caller did: a value never starts with "-", never holds a
 * control character, and every amount is a finite, capped, plain decimal.
 */
import { validName, validSymbol, isAddress, cleanUrl, cleanDescription, looksLikeInstructions } from "./text.js";
import { DEX_IDS, LIMITS } from "./settings.js";

export const WSOL = "So11111111111111111111111111111111111111112";
/** gmgn.js caps one argument at this many characters for --image (base64). Keep in step with gmgn.js LONG_ARGS. */
export const IMAGE_ARG_MAX = 700_000;
/** Largest picture that fits as --image under the macOS argument limit (1 MB for argv + env). */
export const IMAGE_BYTES_MAX = Math.floor((IMAGE_ARG_MAX * 3) / 4) - 16;

export class ArgError extends Error { constructor(m) { super(m); this.code = "E_BAD_REQUEST"; } }
const fail = (m) => { throw new ArgError(m); };

/** A SOL amount as a plain decimal string: no exponent, at most 9 decimals. */
export function solArg(v, what, max = LIMITS.buySol) {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || v > max) fail(`${what} must be more than 0 and at most ${max} SOL`);
  const s = v.toFixed(9).replace(/0+$/, "").replace(/\.$/, "");
  if (!/^\d+(\.\d{1,9})?$/.test(s) || s === "0") fail(`${what} is too small`);
  return s;
}
const feeArg = (v, what) => (typeof v === "number" && v > 0 ? solArg(v, what, LIMITS.feeSol) : null);

/**
 * The array must read: two command words, then flags. A flag that takes a value
 * is followed by exactly one value that does not start with "-"; a switch stands
 * alone. Anything else is refused, so no text can become a flag of its own.
 */
function guard(args) {
  for (const a of args) if (typeof a !== "string" || /[\0-\x1f\x7f]/.test(a)) fail("a launch value holds a character that is not allowed");
  if (!/^[a-z][a-z-]*$/.test(args[0]) || (args[1] !== undefined && !args[1].startsWith("-") && !/^[a-z][a-z-]*$/.test(args[1]))) fail("bad command");
  let i = args[1] && !args[1].startsWith("-") ? 2 : 1;
  while (i < args.length) {
    const f = args[i];
    if (SWITCHES.has(f)) { i++; continue; }
    if (!VALUE_FLAGS.has(f)) fail("a launch value may not start with - or stand where a setting name goes");
    const v = args[i + 1];
    if (v === undefined || v === "" || v.startsWith("-")) fail("a launch value may not start with -");
    i += 2;
  }
  return args;
}
const VALUE_FLAGS = new Set(["--chain", "--dex", "--from", "--name", "--symbol", "--buy-amt", "--image", "--image-url", "--slippage", "--priority-fee", "--tip-fee",
  "--description", "--website", "--twitter", "--telegram", "--buy-wallets", "--snip-buy-wallets", "--sell-configs", "--query", "--address", "--order-id", "--wallet", "--token",
  "--input-token", "--output-token", "--percent"]);
const SWITCHES = new Set(["--auto-slippage", "--anti-mev"]);

/**
 * `gmgn-cli cooking create` for one draft.
 *   draft     LaunchDraft (name, symbol, description, twitter, website, telegram, dex, buySol, exit, bundle)
 *   settings  CookSettings (slippagePct, priorityFeeSol, tipSol, antiMev)
 *   wallet    the trading wallet (trench.liveWallet)
 *   image     { base64 } | { url }
 */
export function createArgs({ draft, settings, wallet, image }) {
  if (!DEX_IDS.includes(draft.dex)) fail("the launchpad must be Pump.fun, Bonk or BAGS");
  if (!isAddress(wallet)) fail("the trading wallet is not a valid Solana address");
  if (!validName(draft.name)) fail("the coin needs a name of at most 32 plain characters");
  if (!validSymbol(draft.symbol)) fail("the ticker must be 1 to 10 letters A to Z or digits");
  const args = ["cooking", "create", "--chain", "sol", "--dex", draft.dex, "--from", wallet, "--name", draft.name, "--symbol", draft.symbol, "--buy-amt", solArg(draft.buySol, "the first buy")];

  if (image?.base64) {
    if (typeof image.base64 !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.base64)) fail("the picture is not valid base64");
    if (image.base64.length > IMAGE_ARG_MAX) fail(`the picture is too large to send to the launch service. Use one under ${Math.floor(IMAGE_BYTES_MAX / 1024)} KB`);
    args.push("--image", image.base64);
  } else if (image?.url) {
    const u = cleanUrl(image.url);
    if (!u) fail("the picture address must be an https link");
    args.push("--image-url", u);
  } else fail("the coin needs a picture");

  if (settings.slippagePct > 0) args.push("--slippage", String(Math.max(1, Math.min(100, Math.round(settings.slippagePct)))));
  else args.push("--auto-slippage");
  const pf = feeArg(settings.priorityFeeSol, "the priority fee"); if (pf) args.push("--priority-fee", pf);
  const tip = feeArg(settings.tipSol, "the tip"); if (tip) args.push("--tip-fee", tip);
  if (settings.antiMev) args.push("--anti-mev");

  if (draft.description) {
    const d = cleanDescription(draft.description);
    if (looksLikeInstructions(d)) fail("the description reads like instructions to a program; reword it");
    if (d) args.push("--description", d);
  }
  for (const [flag, v] of [["--website", draft.website], ["--twitter", draft.twitter], ["--telegram", draft.telegram]]) {
    if (!v) continue;
    const u = cleanUrl(v);
    if (!u) fail(`the ${flag.slice(2)} link must be an https link of at most 300 characters`);
    args.push(flag, u);
  }

  // Bundle through the market data source: extra wallets that buy in the create call.
  const wallets = draft.bundle?.route === "gmgn" ? (draft.bundle.wallets || []) : [];
  if (wallets.length) {
    for (const w of wallets) if (!isAddress(w) || w === wallet) fail("every bundle wallet must be a Solana address other than the trading wallet");
    const each = solArg(draft.bundle.buySolEach, "the bundle buy per wallet");
    const snipe = draft.bundle.snipe || draft.dex !== "pump"; // bonk and bags take sniper wallets only
    const cap = snipe ? LIMITS.gmgnSnipeWallets : LIMITS.gmgnBuyWallets;
    if (wallets.length > cap) fail(`The launch service takes at most ${cap} ${snipe ? "sniper" : "bundle"} wallets`);
    args.push(snipe ? "--snip-buy-wallets" : "--buy-wallets", JSON.stringify(wallets.map((a) => ({ from_address: a, buy_amt: each }))));
  }

  // Timed sells placed with the launch. the market data source's auto-sell takes delay_sell (seconds after the buy) for every wallet;
  // price rules are kept by Aether's own exit watcher (exits.js), because the market data source's limit_order is a USD market cap.
  const delays = (draft.exit || []).filter((r) => r.type === "delay");
  if (delays.length) {
    const all = [wallet, ...wallets];
    args.push("--sell-configs", JSON.stringify(delays.map((r) => ({ sell_type: "delay_sell", delay_sec: Math.round(r.delaySec), sell_ratio: String(Math.round(r.sellPct * 100) / 10000), wallet_addresses: all }))));
  }
  return guard(args);
}

/** `gmgn-cli market search` for a ticker or a name on Solana. */
export function searchArgs(query) {
  const q = String(query || "");
  if (!q || q.length > 32 || q.startsWith("-") || /[\0-\x1f\x7f]/.test(q)) fail("search text must be 1 to 32 plain characters");
  return guard(["market", "search", "--query", q, "--chain", "sol"]);
}

/** `gmgn-cli order get` for a create or swap order id. */
export function orderArgs(orderId) {
  const id = String(orderId || "");
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(id) || id.startsWith("-")) fail("not an order id");
  return guard(["order", "get", "--chain", "sol", "--order-id", id]);
}

export function tokenInfoArgs(mint) {
  if (!isAddress(mint)) fail("not a coin address");
  return guard(["token", "info", "--chain", "sol", "--address", mint]);
}

export function balanceArgs(wallet, mint) {
  if (!isAddress(wallet) || !isAddress(mint)) fail("not a wallet or coin address");
  return guard(["portfolio", "token-balance", "--chain", "sol", "--wallet", wallet, "--token", mint]);
}

/** A sell of `pct` percent of what the trading wallet holds of `mint`, the way trench/live-exec.js sells. */
export function sellArgs({ wallet, mint, pct, settings }) {
  if (!isAddress(wallet) || !isAddress(mint)) fail("not a wallet or coin address");
  const p = Math.max(1, Math.min(100, Math.round(Number(pct) || 0)));
  const args = ["swap", "--chain", "sol", "--from", wallet, "--input-token", mint, "--output-token", WSOL, "--percent", String(p)];
  if (settings.slippagePct > 0) args.push("--slippage", String(Math.max(1, Math.min(100, Math.round(settings.slippagePct)))));
  else args.push("--slippage", "30");
  const pf = feeArg(settings.priorityFeeSol, "the priority fee"); if (pf) args.push("--priority-fee", pf);
  const tip = feeArg(settings.tipSol, "the tip"); if (tip) args.push("--tip-fee", tip);
  if (settings.antiMev) args.push("--anti-mev");
  return guard(args);
}

/** The dry-run preview of a command: the arguments as text, the picture's base64 replaced by its size. */
export function previewOf(args) {
  return "gmgn-cli " + args.map((a, i) => (args[i - 1] === "--image" ? `<picture, ${Math.round((a.length * 3) / 4 / 1024)} KB>` : /^[A-Za-z0-9_.:/@=,+-]+$/.test(a) ? a : JSON.stringify(a))).join(" ");
}
