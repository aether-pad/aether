/**
 * fill.js — the paper engine's fill model. Pure maths, no clock, no I/O.
 *
 * pump.fun bonding curve: constant product on VIRTUAL reserves (vs lamports,
 * vt raw tokens). A buy of `solToCurve` lamports returns
 *   tokens = vt − vs·vt / (vs + solToCurve)        (capped at the real tokens left)
 * and the trader pays solToCurve plus the fee on top (protocol + creator + any
 * extra legs, in bps of solToCurve). A sell of `tokens` returns
 *   gross = vs − vs·vt / (vt + tokens),  net = gross − fee(gross).
 * Each transaction also pays a base fee, a priority fee and a tip.
 *
 * What this cannot capture is listed in LIMITS and returned with every sim.
 */

const LAMPORTS = 1e9;
const TOKEN_UNIT = 1e6;

export const LIMITS = [
  "Our orders do not move the recorded tape: later prints ignore our own buys and sells (≈0.3% price effect per 0.1 SOL on a 30 SOL curve, more on thin curves and as size compounds).",
  "Fill time is decision time + latency + the measured feed lag; real landing time varies with leader, congestion and priority fee, and can miss blocks.",
  "Failures are a flat random rate; real failures cluster when the coin is busiest, which is when we most want to trade.",
  "No MEV: sandwiches and front-runs on our buys are not modelled (anti-MEV routing would reduce, not remove, this).",
  "Priority fee and tip are fixed per transaction; their effect on landing speed is not modelled. Fees other traders paid in priority and tips are not on the tape.",
  "After migration the coin trades on PumpSwap, which the tape does not follow: positions are closed at the pool's opening price (or the last curve price if the migration event is missed).",
  "Token-account rent (~0.002 SOL per new mint, refundable when closed) is ignored.",
  "Holder, bundle and sniper figures are estimates from trades we saw, not from token balances; transfers between wallets are invisible.",
  "The public RPC feed runs 1–8 s behind the chain; a paid RPC would change both what the agent sees and when it would fill.",
  "BSC (Four.meme, Flap): the curve's virtual reserves are rebuilt from each trade's price and the curve's size, read once per coin (Four.meme getTokenInfo, Flap getTokenV5). Fills use the same constant-product maths; Flap tax tokens' extra tax is not modelled.",
  "BSC: when a curve sells out the coin moves to PancakeSwap, which the feed does not follow: positions are closed at the pool's opening price (Flap: the LaunchedToDEX amounts; Four.meme: the raised BNB against the 200M tokens kept for the pool).",
  "BSC: coins quoted in anything other than BNB (USDT, USD1 and other tokens) are left out. Gas is a flat 0.00002 BNB per transaction.",
  "BSC: the strategy amounts are the SOL settings × chain.bnbPerSol (default 0.2); no strategy has been tuned on BSC yet.",
];

/** Deterministic PRNG (mulberry32). */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/** Mid price in SOL per whole token. */
export const midPrice = (vs, vt) => (vt > 0 ? (vs / LAMPORTS) / (vt / TOKEN_UNIT) : 0);

/**
 * Quote a buy that spends `budgetSol` in total on the curve (fee included,
 * network fees excluded). Returns tokens (whole units) and the effective price.
 */
export function quoteBuy(curve, budgetSol, feeBps) {
  const { vs, vt, rt } = curve;
  if (!(vs > 0 && vt > 0) || !(budgetSol > 0)) return null;
  const fee = feeBps / 10000;
  const toCurve = (budgetSol * LAMPORTS) / (1 + fee);
  let tokRaw = vt - (vs * vt) / (vs + toCurve);
  if (Number.isFinite(rt) && rt >= 0 && tokRaw > rt) tokRaw = rt; // cannot buy past the real reserve
  if (!(tokRaw > 0)) return null;
  const tokens = tokRaw / TOKEN_UNIT;
  const mid = midPrice(vs, vt);
  const avg = budgetSol / tokens; // SOL per token incl. curve fee
  return { tokens, curveFeeSol: budgetSol - toCurve / LAMPORTS, avgPrice: avg, midPrice: mid, impactPct: (avg / mid - 1) * 100, newVs: vs + toCurve, newVt: vt - tokRaw };
}

/** Quote selling `tokens` (whole units). Returns net SOL after the curve fee. */
export function quoteSell(curve, tokens, feeBps) {
  const { vs, vt } = curve;
  if (!(vs > 0 && vt > 0) || !(tokens > 0)) return null;
  const tokRaw = tokens * TOKEN_UNIT;
  const grossLam = vs - (vs * vt) / (vt + tokRaw);
  const gross = grossLam / LAMPORTS;
  const curveFee = gross * (feeBps / 10000);
  const net = gross - curveFee;
  const mid = midPrice(vs, vt);
  const avg = net / tokens;
  return { sol: net, gross, curveFeeSol: curveFee, avgPrice: avg, midPrice: mid, impactPct: (1 - avg / mid) * 100 };
}

/** Constant-product AMM quote (PumpSwap at migration). reserves in whole units. */
export function quoteAmmSell(poolSol, poolTok, tokens, feeBps = 125) {
  if (!(poolSol > 0 && poolTok > 0 && tokens > 0)) return null;
  const inAfterFee = tokens * (1 - feeBps / 10000);
  const out = poolSol - (poolSol * poolTok) / (poolTok + inAfterFee);
  return { sol: out, avgPrice: out / tokens, midPrice: poolSol / poolTok, curveFeeSol: tokens * (feeBps / 10000) * (poolSol / poolTok) };
}

export const networkFeeSol = (p) => (p.baseFeeSol || 0) + (p.priorityFeeSol || 0) + (p.tipSol || 0);

/**
 * Execute a pending order against the curve as it stands now (the engine calls
 * this once the clock reaches the order's fill time). `rand` is the strategy's
 * seeded PRNG. Returns { ok, ... } — a rejected or failed order still pays the
 * base and priority fee (the tip is not paid on a failed bundle).
 */
export function executeOrder(order, curve, feeBps, p, rand) {
  const failFee = (p.baseFeeSol || 0) + (p.priorityFeeSol || 0);
  if (rand() < p.failRate) return { ok: false, reason: "tx_failed", feeSol: failFee };
  if (order.side === "buy") {
    const q = quoteBuy(curve, order.sizeSol - networkFeeSol(p), feeBps);
    if (!q) return { ok: false, reason: "no_liquidity", feeSol: failFee };
    const slip = (q.avgPrice / order.expectPrice - 1) * 100;
    if (slip > p.buySlippagePct) return { ok: false, reason: "slippage", slipPct: slip, feeSol: failFee };
    return { ok: true, tokens: q.tokens, sol: order.sizeSol, priceSol: q.avgPrice, feeSol: q.curveFeeSol + networkFeeSol(p), slipPct: slip, impactPct: q.impactPct };
  }
  const q = order.amm ? quoteAmmSell(order.amm.sol, order.amm.tok, order.tokens, order.amm.feeBps) : quoteSell(curve, order.tokens, feeBps);
  if (!q) return { ok: false, reason: "no_liquidity", feeSol: failFee };
  const slip = (order.expectPrice / q.avgPrice - 1) * 100;
  if (slip > p.sellSlippagePct && !order.force) return { ok: false, reason: "slippage", slipPct: slip, feeSol: failFee };
  const net = q.sol - networkFeeSol(p);
  return { ok: true, tokens: order.tokens, sol: Math.max(0, net), priceSol: q.avgPrice, feeSol: q.curveFeeSol + networkFeeSol(p), slipPct: slip, impactPct: q.impactPct ?? 0 };
}
