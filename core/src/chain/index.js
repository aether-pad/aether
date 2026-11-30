/**
 * chain — which chain Aether trades on, and what changes with it.
 *
 *   bsc  BNB Smart Chain (the default): Four.meme and Flap bonding curves,
 *        amounts in BNB, explorer bscscan.com. Paper only for now.
 *   sol  Solana: pump.fun, amounts in SOL, explorer solscan.io.
 *
 * The engine keeps one trading chain at a time (one paper portfolio per chain,
 * so BNB and SOL never mix in one balance). The board can also watch the other
 * chain's launches (setting chain.watchOther); the trader only enters coins on
 * its own chain.
 *
 * Strategy parameters were tuned on pump.fun in SOL. On BSC every SOL-valued
 * parameter is scaled by `bnbPerSol` (how many BNB carry the meaning of one SOL
 * in these markets: a pump.fun curve raises ~85 SOL, a Four.meme curve ~18 BNB;
 * at late-2026 prices one SOL is ~0.2 BNB). Percentages, counts and seconds are
 * left alone.
 */

import { BASE } from "../trench/strategies.js";

export const CHAINS = {
  bsc: {
    id: "bsc", name: "BNB Chain", short: "BSC", native: "BNB", evm: true, chainId: 56,
    explorer: { tx: "https://bscscan.com/tx/", address: "https://bscscan.com/address/", token: "https://bscscan.com/token/" },
    venues: ["four", "flap"],
    live: false, // paper only on BSC for now (see docs/TRADING.md)
  },
  sol: {
    id: "sol", name: "Solana", short: "SOL", native: "SOL", evm: false,
    explorer: { tx: "https://solscan.io/tx/", address: "https://solscan.io/account/", token: "https://solscan.io/token/" },
    venues: ["pump"],
    live: true,
  },
};
export const CHAIN_IDS = Object.keys(CHAINS);
export const DEFAULT_CHAIN = "bsc";
export const isChain = (c) => typeof c === "string" && Object.hasOwn(CHAINS, c);
export const chainOf = (x) => (x && isChain(x.chain) ? x.chain : "sol"); // anything without a chain tag is from the Solana era
export const nativeOf = (c) => (CHAINS[c] || CHAINS.sol).native;

export const CHAIN_DEFAULTS = {
  trade: DEFAULT_CHAIN, // the chain the trader trades and the paper portfolio is kept in
  watchOther: false, // also show the other chain's launches on the board (watch only)
  bnbPerSol: 0.2, // BNB that carry the meaning of one SOL in the strategy parameters
  bscRpcPool: "", // extra BSC JSON-RPC URLs, comma separated, tried before the public pool
  migratedAt: 0, // when the chain setting was first written on this install
};

/** Keys whose value is an amount in the native coin (SOL-tuned). */
export const isAmountKey = (k) => /Sol(PerMin)?$|Sol[A-Z]|^startSol$/.test(k) || k.endsWith("Sol");

/** BSC transaction costs (gas ~150k × ~0.1 gwei ≈ 0.000015 BNB; no tips, no priority auction). */
const BSC_NETWORK = { baseFeeSol: 0.00002, priorityFeeSol: 0, tipSol: 0 };

/**
 * Params for `chain`. Idempotent: params already made for that chain come back
 * as they are; the raw (SOL-tuned) set is kept on `_raw` so a chain switch
 * starts from it again. `unit` (multiplier for the scorer's own SOL constants)
 * and `unitName` ride along.
 */
export function chainParams(p, chain = "sol", bnbPerSol = CHAIN_DEFAULTS.bnbPerSol) {
  if (!p) return p;
  // a BSC set copied with {...p} loses _raw but keeps unit/unitName: undo the scale to get the raw set back
  const raw = p._raw || (p.unitName === "BNB" && p.unit > 0 ? unscale(p) : p);
  if (chain !== "bsc") return raw;
  if (p._chain === "bsc" && p._scale === bnbPerSol) return p;
  const s = Number.isFinite(bnbPerSol) && bnbPerSol > 0 ? bnbPerSol : CHAIN_DEFAULTS.bnbPerSol;
  const out = {};
  for (const [k, v] of Object.entries(raw)) out[k] = typeof v === "number" && isAmountKey(k) ? v * s : v;
  Object.assign(out, BSC_NETWORK); // laneSet, lockRungs, milestoneRungs (USD) are copied as they are
  Object.defineProperty(out, "_raw", { value: raw, enumerable: false });
  Object.defineProperty(out, "_chain", { value: "bsc", enumerable: false });
  Object.defineProperty(out, "_scale", { value: s, enumerable: false });
  out.unit = s;
  out.unitName = "BNB";
  return out;
}

/**
 * One-time chain setting for this install (config namespace "chain").
 * New installs start on BSC. An install that already has Solana trading data
 * keeps all of it (rows without a chain tag are Solana's); it moves to BSC as
 * well, except when Solana positions are still open: then it stays on Solana
 * so those positions keep being managed, and the owner switches when ready.
 * → { chain, reason }
 */
export function migrateChainSetting({ config, db, now = Date.now() }) {
  config.define("chain", CHAIN_DEFAULTS);
  const c = config.get("chain");
  if (c.migratedAt) return { chain: isChain(c.trade) ? c.trade : DEFAULT_CHAIN, reason: "set" };
  let open = 0, any = 0;
  try { open = db.get("SELECT COUNT(*) AS n FROM trench_positions WHERE status = 'open'")?.n || 0; } catch { open = 0; }
  try { any = db.get("SELECT COUNT(*) AS n FROM trench_positions")?.n || 0; } catch { any = 0; }
  const chain = open > 0 ? "sol" : DEFAULT_CHAIN;
  config.set("chain", { trade: chain, migratedAt: now });
  return { chain, reason: open > 0 ? "open_solana_positions" : any > 0 ? "existing_install" : "new_install" };
}

/** The raw (SOL) set back from a BSC-scaled copy that lost its _raw link. */
function unscale(p) {
  const out = {};
  for (const [k, v] of Object.entries(p)) {
    if (k === "unit" || k === "unitName") continue;
    out[k] = typeof v === "number" && isAmountKey(k) && !(k in BSC_NETWORK) ? v / p.unit : v;
  }
  for (const k of Object.keys(BSC_NETWORK)) out[k] = BASE[k];
  return out;
}
