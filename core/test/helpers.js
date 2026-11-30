/**
 * helpers.js — synthetic pump curves for tests. Trades keep the virtual and
 * real reserves consistent with the constant-product curve, with the 95 bps
 * protocol fee and 30 bps creator fee seen on live coins.
 */
export const LAMPORTS = 1e9;
export const T0 = 1_794_000_000_000; // fixed clock for deterministic tests

// base58 alphabet-only fake addresses of realistic length
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function addr(seed) {
  let s = "", x = 2166136261 ^ seed;
  for (let i = 0; i < 44; i++) { x = Math.imul(x ^ (x >>> 13), 16777619) >>> 0; s += B58[x % 58]; }
  return s;
}

export function newCurve() {
  return { vs: 30 * LAMPORTS, vt: 1_073_000_000e6, rs: 0, rt: 793_100_000e6 };
}

/** A create event at `at` for `mint` by `creator`. */
export function createEv(mint, creator, at, { slot = 1000, name = "Test Dog", symbol = "TDOG", uri = "https://example.com/m.json" } = {}) {
  const c = newCurve();
  return { k: "C", at, ts: Math.floor(at / 1000), slot, mint, name, symbol, uri, curve: addr(9999), user: creator, creator, vt: c.vt, vs: c.vs, rt: c.rt, supply: 1_000_000_000e6, mayhem: 0, cashback: 0 };
}

/** Apply a buy of `sol` SOL (to the curve) and return the trade event. */
export function buy(c, mint, user, sol, at, { slot = 1001, creator = addr(1), fbps = 95, cbps = 30 } = {}) {
  const lam = Math.round(sol * LAMPORTS);
  const tok = Math.floor(c.vt - (c.vs * c.vt) / (c.vs + lam));
  c.vs += lam; c.vt -= tok; c.rs += lam; c.rt -= tok;
  return { k: "T", at, ts: Math.floor(at / 1000), slot, sig: "s" + at + user.slice(0, 4), mint, user, buy: 1, sol: lam, tok, vs: c.vs, vt: c.vt, rs: c.rs, rt: c.rt, fbps, fee: Math.ceil((lam * fbps) / 1e4), cbps, cfee: Math.ceil((lam * cbps) / 1e4), xfee: 0, creator, ix: "buy", mayhem: 0 };
}

/** Sell `tok` raw token units. */
export function sell(c, mint, user, tok, at, { slot = 1001, creator = addr(1), fbps = 95, cbps = 30 } = {}) {
  const lam = Math.floor(c.vs - (c.vs * c.vt) / (c.vt + tok));
  c.vs -= lam; c.vt += tok; c.rs -= lam; c.rt += tok;
  return { k: "T", at, ts: Math.floor(at / 1000), slot, sig: "x" + at + user.slice(0, 4), mint, user, buy: 0, sol: lam, tok, vs: c.vs, vt: c.vt, rs: c.rs, rt: c.rt, fbps, fee: Math.ceil((lam * fbps) / 1e4), cbps, cfee: Math.ceil((lam * cbps) / 1e4), xfee: 0, creator, ix: "sell", mayhem: 0 };
}

/** Sell enough tokens to move price to `targetPrice` (SOL per token), roughly. */
export function sellToPrice(c, mint, user, targetPrice, at, opts) {
  // price = (vs/1e9)/(vt/1e6); with k = vs*vt constant: vt' = sqrt(k / (target*1e3))
  const k = c.vs * c.vt;
  const vt2 = Math.sqrt(k / (targetPrice * 1e3));
  const tok = Math.max(1, Math.floor(vt2 - c.vt));
  return sell(c, mint, user, tok, at, opts);
}
export function buyToPrice(c, mint, user, targetPrice, at, opts) {
  const k = c.vs * c.vt;
  const vs2 = Math.sqrt(k * targetPrice * 1e3);
  const sol = Math.max(0.000001, (vs2 - c.vs) / LAMPORTS);
  return buy(c, mint, user, sol, at, opts);
}
export const priceOf = (c) => (c.vs / LAMPORTS) / (c.vt / 1e6);

/**
 * A busy, healthy fresh coin: many distinct buyers, growing volume and fees.
 * Returns the events (create + trades) and the curve.
 */
export function busyCoin(mint, start, { seconds = 90, buyersPerSec = 2, sol = 0.4, sellEvery = 4, creator = addr(1), seed = 7 } = {}) {
  const c = newCurve();
  const evs = [createEv(mint, creator, start, { slot: 1000 })];
  let n = 0, x = seed;
  const rnd = () => { x = Math.imul(x ^ (x >>> 15), 2246822507) >>> 0; x ^= x >>> 13; return (x >>> 0) / 4294967296; };
  for (let s = 1; s <= seconds; s++) {
    for (let b = 0; b < buyersPerSec; b++) {
      const at = start + s * 1000 + b * 100;
      evs.push(buy(c, mint, addr(100 + n++), sol * (0.6 + rnd() * 0.8) * (1 + s / seconds), at, { slot: 1000 + s * 3 + b, creator }));
    }
    if (s % sellEvery === 0) {
      const at = start + s * 1000 + 500;
      evs.push(sell(c, mint, addr(100 + Math.floor(rnd() * n)), Math.floor(c.vt * 0.002), at, { slot: 1000 + s * 3 + 2, creator }));
    }
  }
  return { evs, curve: c };
}

/** Params that let any token in (for testing fills and sizing, not the scorer). */
export const OPEN_PARAMS = {
  entryFresh: 0, entryMomentum: 0, entryBonding: 0, entryCopy: 0, minMcapSol: 0, maxMcapSol: 1e9, minBuyersM5: 0, freshMinFeesSol: 0, copyMinFeesSol: 0,
  feeTier1Sol: 0, feeTier2Sol: 0, minFeeGrowth: 0, maxImpactPct: 100, maxParabolicPct: 1e9, stallPricePct: 1e9, maxIdleSec: 1e9, failRate: 0, recallMaxAdj: 0,
  lanes: "fresh,momentum,bonding,copy,watch",
};
