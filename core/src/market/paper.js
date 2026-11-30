/**
 * paper.js — paper trading on the chains Aether only sees through the relay (Base,
 * Ethereum, Robinhood Chain, Arbitrum, HyperEVM, Avalanche, Arc, Stable).
 *
 * Prices come from the relay's coin page (`priceUsd`, `liquidityUsd`), so
 * every fill here is "relay-priced": seconds old and slower than the engine's
 * on-chain fills on BSC and Solana. Amounts are in USD (paper dollars), one
 * account per chain. No order ever leaves the Mac: there is no live path in
 * this file at all.
 *
 * The fill model, kept simple and on the cautious side:
 *   - impact: the order against half the pool's liquidity (the quote side of
 *     a two-sided pool), size / (liquidity / 2), on top of the quoted price;
 *   - a flat cost of COST_BPS (swap fee plus gas, rounded up);
 *   - a price older than MAX_PRICE_AGE_MS is refused (fetched again first);
 *   - an order above MAX_SHARE of the pool's liquidity is refused: too thin
 *     for a relay price to mean anything.
 */

import { randomBytes } from "node:crypto";
import { marketChain, PAPER_CHAINS } from "./chains.js";

export const PAPER_DEFAULTS = { startUsd: 1000, costBps: 100, maxShare: 0.05, minLiquidityUsd: 2000, maxOpen: 10 };
export const MAX_PRICE_AGE_MS = 30_000;

export const PAPER_MIGRATIONS = [
  "CREATE TABLE market_paper (id TEXT PRIMARY KEY, chain TEXT NOT NULL, mint TEXT NOT NULL, status TEXT NOT NULL, opened_at INTEGER NOT NULL, closed_at INTEGER, json TEXT NOT NULL)",
  "CREATE INDEX market_paper_chain ON market_paper (chain, status)",
  "CREATE TABLE market_paper_acct (chain TEXT PRIMARY KEY, json TEXT NOT NULL)",
];

export class PaperError extends Error { constructor(code, message) { super(message); this.code = code; } }
const no = (code, m) => { throw new PaperError(code, m); };
const r2 = (x) => Math.round(x * 100) / 100;

/** The price and cost of an order from a relay coin row. Pure; exported for tests. → { fillPriceUsd, impactPct, costUsd } */
export function quoteFill({ priceUsd, liquidityUsd }, usd, side, o = PAPER_DEFAULTS) {
  if (!(priceUsd > 0)) no("E_NO_PRICE", "The relay has no price for this coin right now.");
  if (!(liquidityUsd >= o.minLiquidityUsd)) no("E_THIN", `Pool liquidity is ${liquidityUsd ? "$" + Math.round(liquidityUsd).toLocaleString("en-US") : "unknown"}; paper trades need at least $${o.minLiquidityUsd.toLocaleString("en-US")} so the relay price means something.`);
  if (usd > liquidityUsd * o.maxShare) no("E_THIN", `$${r2(usd)} is more than ${o.maxShare * 100}% of the pool ($${Math.round(liquidityUsd).toLocaleString("en-US")}). Try a smaller amount.`);
  const impact = usd / (liquidityUsd / 2);
  const fillPriceUsd = side === "buy" ? priceUsd * (1 + impact) : priceUsd * Math.max(0.01, 1 - impact);
  return { fillPriceUsd, impactPct: impact * 100, costUsd: (usd * o.costBps) / 1e4 };
}

/**
 * createPaperBook({ db, client, now?, bus?, opts? })
 * client: the market client (token() only). All amounts USD.
 */
export function createPaperBook({ db, client, now = Date.now, bus = null, opts = () => PAPER_DEFAULTS, log = null }) {
  const o = () => ({ ...PAPER_DEFAULTS, ...(opts() || {}) });
  const chainOk = (chain) => {
    if (!PAPER_CHAINS.includes(chain)) {
      if (chain === "bsc" || chain === "sol") no("E_BAD_REQUEST", `${marketChain(chain).name} trades through the Aether engine (fast on-chain fills). Use the Feed or the trade tools for it.`);
      no("E_BAD_REQUEST", `${marketChain(chain)?.name || "That chain"} has no relay price list, so it cannot be paper traded.`);
    }
    return chain;
  };
  const acct = (chain) => {
    const row = db.get("SELECT json FROM market_paper_acct WHERE chain = ?", chain);
    if (row) { try { return JSON.parse(row.json); } catch { /* reset below */ } }
    const a = { chain, unit: "USD", startUsd: o().startUsd, cashUsd: o().startUsd, realizedUsd: 0, costsUsd: 0, trades: 0, wins: 0, losses: 0, createdAt: now() };
    saveAcct(a);
    return a;
  };
  const saveAcct = (a) => db.run("INSERT INTO market_paper_acct (chain, json) VALUES (?, ?) ON CONFLICT(chain) DO UPDATE SET json = excluded.json", a.chain, JSON.stringify(a));
  const save = (p) => db.run("INSERT INTO market_paper (id, chain, mint, status, opened_at, closed_at, json) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, closed_at = excluded.closed_at, json = excluded.json", p.id, p.chain, p.mint, p.status, p.openedAt, p.closedAt ?? null, JSON.stringify(p));
  const load = (id) => { const r = db.get("SELECT json FROM market_paper WHERE id = ?", id); return r ? JSON.parse(r.json) : null; };
  const openOn = (chain) => db.all("SELECT json FROM market_paper WHERE chain = ? AND status = 'open' ORDER BY opened_at DESC", chain).map((r) => JSON.parse(r.json));
  const mark = (p, priceUsd, at) => {
    p.lastPriceUsd = priceUsd; p.lastPricedAt = at;
    p.valueUsd = r2(p.tokens * priceUsd);
    p.pnlUsd = r2(p.valueUsd + p.realizedUsd - p.costUsd);
    p.pnlPct = p.costUsd > 0 ? +(((p.valueUsd + p.realizedUsd) / p.costUsd - 1) * 100).toFixed(2) : 0;
  };
  const emit = (topic, data) => { try { bus?.emit?.(topic, data); } catch { /* */ } };

  /** A fresh relay price (≤ MAX_PRICE_AGE_MS old; refetched otherwise). */
  async function price(chain, mint) {
    let r = await client.token({ chain, address: mint });
    if (r.source?.stale || now() - (r.source?.at || 0) > MAX_PRICE_AGE_MS) r = await client.token({ chain, address: mint, fresh: true });
    if (r.source?.stale) no("E_STALE", "The relay is not answering, and the last price is too old to trade on (paper or not).");
    return { t: r.token, at: r.source?.at || now() };
  }

  return {
    account(chain) { chainOk(chain); const a = acct(chain); const open = openOn(chain); const valueUsd = open.reduce((s, p) => s + (p.valueUsd || 0), 0); return { ...a, equityUsd: r2(a.cashUsd + valueUsd), openValueUsd: r2(valueUsd), open: open.length, pricing: "relay" }; },
    positions({ chain, status = "open", limit = 50 } = {}) {
      const lim = Math.max(1, Math.min(200, Number(limit) || 50));
      const w = [], a = [];
      if (chain && chain !== "all") { chainOk(chain); w.push("chain = ?"); a.push(chain); }
      if (status === "open" || status === "closed") { w.push("status = ?"); a.push(status); }
      return db.all(`SELECT json FROM market_paper ${w.length ? "WHERE " + w.join(" AND ") : ""} ORDER BY opened_at DESC LIMIT ?`, ...a, lim).map((r) => JSON.parse(r.json));
    },
    get: (id) => load(String(id)),
    async buy({ chain, mint, usd, by = "owner" } = {}) {
      chainOk(chain);
      const amount = Number(usd);
      if (typeof usd !== "number" || !Number.isFinite(amount) || amount <= 0) no("E_BAD_REQUEST", "The amount must be a number of paper dollars above zero.");
      const a = acct(chain);
      if (amount > a.cashUsd) no("E_LIMIT", `Not enough paper cash on ${marketChain(chain).name}: $${r2(a.cashUsd)} free.`);
      if (openOn(chain).length >= o().maxOpen) no("E_LIMIT", `Already ${o().maxOpen} open paper positions on ${marketChain(chain).name}.`);
      const { t, at } = await price(chain, mint);
      if (openOn(chain).some((p) => p.mint === t.mint)) no("E_BUSY", "You already hold this coin on paper. Sell it first, or hold.");
      const q = quoteFill(t, amount, "buy", o());
      const tokens = (amount - q.costUsd) / q.fillPriceUsd;
      const p = {
        id: "rp_" + randomBytes(6).toString("hex"), chain, mint: t.mint, symbol: t.symbol, name: t.name, image: t.image,
        status: "open", pricing: "relay", unit: "USD", openedAt: now(), by,
        costUsd: r2(amount), tokens, avgPriceUsd: amount / tokens, realizedUsd: 0, feesUsd: r2(q.costUsd),
        entryPriceUsd: t.priceUsd, entryImpactPct: +q.impactPct.toFixed(3), priceAtMs: at,
        fills: [{ at: now(), side: "buy", usd: r2(amount), tokens, priceUsd: q.fillPriceUsd, quotedUsd: t.priceUsd, impactPct: +q.impactPct.toFixed(3), costUsd: r2(q.costUsd), priceAgeMs: Math.max(0, now() - at) }],
      };
      mark(p, t.priceUsd, at);
      a.cashUsd = r2(a.cashUsd - amount); a.costsUsd = r2(a.costsUsd + q.costUsd);
      saveAcct(a); save(p);
      emit("market.paper", { kind: "open", position: p });
      return p;
    },
    async sell({ id, pct = 100 } = {}) {
      const p = load(String(id || ""));
      if (!p || p.status !== "open") no("E_NOT_FOUND", "No open relay-priced paper position with that id.");
      const frac = Math.max(1, Math.min(100, Number(pct) || 100)) / 100;
      const { t, at } = await price(p.chain, p.mint);
      const tok = frac >= 0.999 ? p.tokens : p.tokens * frac;
      if (!(t.priceUsd > 0)) no("E_NO_PRICE", "The relay has no price for this coin right now, so the paper sell cannot be priced.");
      // selling is always allowed, however thin the pool got; impact grows with the share of the pool
      const gross = tok * t.priceUsd;
      const liq = t.liquidityUsd > 0 ? t.liquidityUsd : 0;
      const impact = liq ? Math.min(0.99, gross / (liq / 2)) : 0.5;
      const q = { fillPriceUsd: t.priceUsd * (1 - impact), impactPct: impact * 100, costUsd: (gross * o().costBps) / 1e4 };
      const usd = Math.max(0, tok * q.fillPriceUsd - q.costUsd);
      const a = acct(p.chain);
      p.tokens -= tok; p.realizedUsd = r2(p.realizedUsd + usd); p.feesUsd = r2(p.feesUsd + q.costUsd);
      p.fills.push({ at: now(), side: "sell", usd: r2(usd), tokens: tok, priceUsd: q.fillPriceUsd, quotedUsd: t.priceUsd, impactPct: +q.impactPct.toFixed(3), costUsd: r2(q.costUsd), priceAgeMs: Math.max(0, now() - at) });
      a.cashUsd = r2(a.cashUsd + usd); a.costsUsd = r2(a.costsUsd + q.costUsd);
      mark(p, t.priceUsd, at);
      if (p.tokens <= 1e-12 || frac >= 0.999) {
        p.tokens = 0; p.status = "closed"; p.closedAt = now();
        mark(p, t.priceUsd, at);
        a.trades++; a.realizedUsd = r2(a.realizedUsd + p.realizedUsd - p.costUsd);
        if (p.pnlUsd >= 0) a.wins++; else a.losses++;
      }
      saveAcct(a); save(p);
      emit("market.paper", { kind: p.status === "closed" ? "close" : "sell", position: p });
      return p;
    },
    /** Re-price open positions from the relay (a few per call). → how many were updated. */
    async refresh({ max = 8 } = {}) {
      const open = db.all("SELECT json FROM market_paper WHERE status = 'open' ORDER BY json_extract(json, '$.lastPricedAt') ASC LIMIT ?", max).map((r) => JSON.parse(r.json));
      let k = 0;
      for (const p of open) {
        try {
          const r = await client.token({ chain: p.chain, address: p.mint });
          if (r.token.priceUsd > 0) { mark(p, r.token.priceUsd, r.source?.at || now()); p.stale = !!r.source?.stale; save(p); k++; }
        } catch (e) { log?.debug?.(`market paper refresh ${p.symbol}: ${e.message}`); }
      }
      if (k) emit("market.paper", { kind: "marks", n: k });
      return k;
    },
    reset(chain, startUsd) {
      chainOk(chain);
      const s = Number(startUsd) > 0 ? Math.min(1e7, Number(startUsd)) : o().startUsd;
      db.run("DELETE FROM market_paper WHERE chain = ?", chain);
      db.run("DELETE FROM market_paper_acct WHERE chain = ?", chain);
      const a = { chain, unit: "USD", startUsd: s, cashUsd: s, realizedUsd: 0, costsUsd: 0, trades: 0, wins: 0, losses: 0, createdAt: now() };
      saveAcct(a);
      emit("market.paper", { kind: "reset", chain });
      return this.account(chain);
    },
    hasOpen: () => (db.get("SELECT COUNT(*) AS n FROM market_paper WHERE status = 'open'")?.n || 0) > 0,
  };
}
