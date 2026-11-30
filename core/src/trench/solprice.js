/**
 * solprice.js — SOL/USD (and BNB/USD for BSC) from keyless public tickers,
 * first answer wins in order: Coinbase, Kraken, Binance. Falls back to the
 * last good value, then to the configured default. Refreshed every `refreshMs`.
 */
const sources = (sym) => [
  ["coinbase", `https://api.coinbase.com/v2/prices/${sym}-USD/spot`, (j) => Number(j?.data?.amount)],
  ["kraken", `https://api.kraken.com/0/public/Ticker?pair=${sym}USD`, (j) => Number(Object.values(j?.result || {})[0]?.c?.[0])],
  ["binance", `https://api.binance.com/api/v3/ticker/price?symbol=${sym}USDT`, (j) => Number(j?.price)],
];

export async function fetchSolUsd({ fetchImpl = fetch, timeoutMs = 4000, symbol = "SOL" } = {}) {
  for (const [source, url, pick] of sources(symbol)) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const r = await fetchImpl(url, { signal: ac.signal });
      if (!r.ok) continue;
      const v = pick(await r.json());
      if (Number.isFinite(v) && v > 1 && v < 100_000) return { usd: v, source, at: Date.now() };
    } catch { /* next */ } finally { clearTimeout(t); }
  }
  return null;
}

export function createSolPrice({ defaultUsd = 150, refreshMs = 60_000, onChange = () => {}, log = () => {}, fetchImpl, symbol = "SOL" } = {}) {
  let cur = { usd: defaultUsd, source: "default", at: 0 };
  let timer = null;
  const refresh = async () => {
    const r = await fetchSolUsd({ fetchImpl, symbol });
    if (r) {
      const changed = Math.abs(r.usd - cur.usd) / cur.usd > 0.0005 || cur.source === "default";
      cur = r;
      if (changed) onChange(cur);
    } else if (cur.source !== "default") {
      log.warn?.(symbol.toLowerCase() + " price: all sources failed, keeping last value");
    }
    return cur;
  };
  return {
    get: () => cur,
    usd: () => cur.usd,
    set(usd, source = "tape") { if (Number.isFinite(usd) && usd > 0) cur = { usd, source, at: Date.now() }; },
    refresh,
    start() { if (timer) return; refresh(); timer = setInterval(refresh, refreshMs); timer.unref?.(); },
    stop() { clearInterval(timer); timer = null; },
  };
}
