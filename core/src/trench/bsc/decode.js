/**
 * bsc/decode.js — Four.meme and Flap bonding-curve events from BSC logs.
 *
 * Contracts (checked read-only against BSC mainnet on 2026-11-27; see
 * docs/TRADING.md "BSC sources" and test/fixtures/bsc-*.json):
 *
 *   Four.meme TokenManager2  0x5c952063c7fc8610FFDB798152D69F0B9550762b
 *     TokenCreate(address creator, address token, uint256 requestId, string name, string symbol, uint256 totalSupply, uint256 launchTime, uint256 launchFee)
 *     TokenPurchase(address token, address account, uint256 price, uint256 amount, uint256 cost, uint256 fee, uint256 offers, uint256 funds)
 *     TokenSale(...same fields...)
 *     Every topic0 below is keccak256 of the signature and matched the live logs.
 *   Four.meme TokenManagerHelper3  0xF251F83e40a78868FcfA3FA4599Dad6494E46034
 *     getTokenInfo(address) → (version, tokenManager, quote, lastPrice, tradingFeeRate, minTradingFee, launchTime, offers, maxOffers, funds, maxFunds, liquidityAdded)
 *     Used to learn a coin's quote (zero address = BNB; Four.meme also has USDT and other quotes) and its curve size.
 *
 *   Flap Portal  0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0  (docs.flap.sh deployed contracts, BNB Chain)
 *     TokenCreated(uint256 ts, address creator, uint256 nonce, address token, string name, string symbol, string meta)
 *     TokenBought(uint256 ts, address token, address buyer, uint256 amount, uint256 eth, uint256 fee, uint256 postPrice)
 *     TokenSold(uint256 ts, address token, address seller, uint256 amount, uint256 eth, uint256 fee, uint256 postPrice)
 *     TokenCurveSetV2(address token, uint256 r, uint256 h, uint256 k)
 *     TokenDexSupplyThreshSet(address token, uint256 dexSupplyThresh)
 *     TokenQuoteSet(address token, address quoteToken)
 *     FlapTokenCirculatingSupplyChanged(address token, uint256 newSupply)
 *     FlapTokenProgressChanged(address token, uint256 progress)
 *     LaunchedToDEX(address token, address pool, uint256 amount, uint256 eth)
 *     getTokenV5(address) → (status, reserve, circulatingSupply, price, tokenVersion, r, h, k, dexSupplyThresh, quoteTokenAddress, nativeToQuoteSwapEnabled, extensionID)
 *     Curve, checked on live coins: (reserve + r) · (1e9 + h − circulating) = k, price = (reserve + r) / (1e9 + h − circulating).
 *
 * All amounts on BSC have 18 decimals. Raw values are BigInt here; the
 * assembler (bsc/assemble.js) turns them into the engine's events.
 */

import { keccak_256 } from "@noble/hashes/sha3.js";

const kec = (s) => "0x" + Buffer.from(keccak_256(new TextEncoder().encode(s))).toString("hex");

export const FOUR_MANAGER = "0x5c952063c7fc8610ffdb798152d69f0b9550762b";
export const FOUR_HELPER = "0xf251f83e40a78868fcfa3fa4599dad6494e46034";
export const FLAP_PORTAL = "0xe2ce6ab80874fa9fa2aae65d277dd6b8e65c9de0";
export const WATCHED = [FOUR_MANAGER, FLAP_PORTAL];
export const ZERO = "0x0000000000000000000000000000000000000000";

export const TOPIC = {
  fourCreate: "0x396d5e902b675b032348d3d2e9517ee8f0c4a926603fbc075d3d282ff00cad20",
  fourBuy: "0x7db52723a3b2cdd6164364b3b766e65e540d7be48ffa89582956d8eaebe62942",
  fourSell: "0x0a5575b3648bae2210cee56bf33254cc1ddfbc7bf637c0af2ac18b14fb1bae19",
  flapCreate: "0x504e7f360b2e5fe33cbaaae4c593bc55305328341bf79009e43e0e3b7f699603",
  flapBuy: "0xa800a2038683844fac66747f771bfdfae862eb28b16bcfa387afa9fbacce8ff7",
  flapSell: "0x03a4693e592f5e75dc7c136acb39b146d2b4966c0e509c34f362dee02b3b861a",
  flapCurve: "0x71a10912a55f73d3cced0d1515c2b33c396c80342522bad0e295ccbede556f37",
  flapThresh: "0x6f10bbe11587431707df676556a0551025a4f66551acdddc5793389e20f0d46e",
  flapQuote: "0x3ceb902d3c555c21c3415b6aa839104b18e4825b2f8324011ff979089a507a8c",
  flapCirc: "0x115c78ad17c4763fb97bca94f3e59dc8cb2e59c9d3862f24a694ec401200f562",
  flapProgress: "0x4c35e20d1e9bce377c7d9ec1572d934e46d62961f4da8af5beb8002d5906742d",
  // keccak256("LaunchedToDEX(address,address,uint256,uint256)"): from the published ABI, not yet seen in a captured log (graduations are rare)
  flapLaunched: kec("LaunchedToDEX(address,address,uint256,uint256)"),
};

/** Selectors for the read-only lookups. */
export const SEL = {
  fourInfo: "0x1f69565f", // getTokenInfo(address)
  flapV5: kec("getTokenV5(address)").slice(0, 10),
  name: "0x06fdde03", // ERC-20 name()
  symbol: "0x95d89b41", // ERC-20 symbol()
};

const KIND = new Map(Object.entries(TOPIC).map(([k, v]) => [v, k]));

/* ───────────── ABI words ───────────── */
export function words(data) {
  const h = String(data || "0x").slice(2);
  const out = [];
  for (let i = 0; i + 64 <= h.length; i += 64) out.push(h.slice(i, i + 64));
  return out;
}
export const big = (w) => (w ? BigInt("0x" + w) : 0n);
export const addrOf = (w) => "0x" + String(w || "").slice(24).toLowerCase();
/** Dynamic string at byte offset `off` (from a head word) in the data. */
export function strAt(data, offWord, max = 200) {
  try {
    const h = String(data).slice(2);
    const off = Number(big(offWord)) * 2;
    const len = Number(BigInt("0x" + h.slice(off, off + 64)));
    if (!(len >= 0) || len > 4096) return "";
    const bytes = Buffer.from(h.slice(off + 64, off + 64 + len * 2), "hex");
    return bytes.toString("utf8").replace(/[\u0000-\u001f\u007f]/g, "").slice(0, max);
  } catch { return ""; }
}
export const callData = (sel, address) => sel + String(address).toLowerCase().replace(/^0x/, "").padStart(64, "0");

/**
 * Decode one log from a watched contract. → raw event or null.
 * Logs from any other address are ignored: a token contract can emit
 * look-alike events, so the emitter must be the launchpad itself.
 */
export function decodeBscLog(log) {
  if (!log || log.removed) return null;
  const from = String(log.address || "").toLowerCase();
  if (from !== FOUR_MANAGER && from !== FLAP_PORTAL) return null;
  const kind = KIND.get(String(log.topics?.[0] || "").toLowerCase());
  if (!kind) return null;
  if ((from === FOUR_MANAGER) !== kind.startsWith("four")) return null;
  const w = words(log.data);
  const base = {
    kind, venue: from === FOUR_MANAGER ? "four" : "flap",
    block: Number.parseInt(log.blockNumber, 16) || 0,
    ts: log.blockTimestamp ? Number.parseInt(log.blockTimestamp, 16) : 0,
    tx: String(log.transactionHash || ""), ix: Number.parseInt(log.logIndex, 16) || 0,
  };
  switch (kind) {
    case "fourCreate":
      if (w.length < 8) return null;
      return { ...base, creator: addrOf(w[0]), token: addrOf(w[1]), name: strAt(log.data, w[3], 64), symbol: strAt(log.data, w[4], 24), totalSupply: big(w[5]), launchTime: Number(big(w[6])) };
    case "fourBuy":
    case "fourSell":
      if (w.length < 8) return null;
      return { ...base, buy: kind === "fourBuy", token: addrOf(w[0]), user: addrOf(w[1]), price: big(w[2]), amount: big(w[3]), cost: big(w[4]), fee: big(w[5]), offers: big(w[6]), funds: big(w[7]) };
    case "flapCreate":
      if (w.length < 7) return null;
      return { ...base, ts: base.ts || Number(big(w[0])), creator: addrOf(w[1]), token: addrOf(w[3]), name: strAt(log.data, w[4], 64), symbol: strAt(log.data, w[5], 24), meta: strAt(log.data, w[6], 200) };
    case "flapBuy":
    case "flapSell":
      if (w.length < 7) return null;
      return { ...base, ts: base.ts || Number(big(w[0])), buy: kind === "flapBuy", token: addrOf(w[1]), user: addrOf(w[2]), amount: big(w[3]), eth: big(w[4]), fee: big(w[5]), price: big(w[6]) };
    case "flapCurve":
      if (w.length < 4) return null;
      return { ...base, token: addrOf(w[0]), r: big(w[1]), h: big(w[2]), k: big(w[3]) };
    case "flapThresh":
      return w.length < 2 ? null : { ...base, token: addrOf(w[0]), thresh: big(w[1]) };
    case "flapQuote":
      return w.length < 2 ? null : { ...base, token: addrOf(w[0]), quote: addrOf(w[1]) };
    case "flapCirc":
      return w.length < 2 ? null : { ...base, token: addrOf(w[0]), circ: big(w[1]) };
    case "flapProgress":
      return w.length < 2 ? null : { ...base, token: addrOf(w[0]), progress: big(w[1]) };
    case "flapLaunched":
      return w.length < 4 ? null : { ...base, token: addrOf(w[0]), pool: addrOf(w[1]), amount: big(w[2]), eth: big(w[3]) };
    default:
      return null;
  }
}

/** Four.meme getTokenInfo result → { manager, quote, maxOffers, maxFunds, offers, funds, done } */
export function parseFourInfo(hexResult) {
  const w = words(hexResult);
  if (w.length < 12) return null;
  return { version: Number(big(w[0])), manager: addrOf(w[1]), quote: addrOf(w[2]), lastPrice: big(w[3]), offers: big(w[7]), maxOffers: big(w[8]), funds: big(w[9]), maxFunds: big(w[10]), done: big(w[11]) !== 0n };
}

/** Flap getTokenV5 result → { status, reserve, circ, price, r, h, k, thresh, quote, n2q } */
export function parseFlapV5(hexResult) {
  const w = words(hexResult);
  if (w.length < 11) return null;
  return { status: Number(big(w[0])), reserve: big(w[1]), circ: big(w[2]), price: big(w[3]), version: Number(big(w[4])), r: big(w[5]), h: big(w[6]), k: big(w[7]), thresh: big(w[8]), quote: addrOf(w[9]), n2q: big(w[10]) !== 0n };
}

/** An ABI-encoded `string` return value (eth_call result) → text, or "" when it is not one. */
export function abiString(hexResult, max = 64) {
  const w = words(hexResult);
  if (w.length < 2) return "";
  return strAt(hexResult, w[0], max);
}
