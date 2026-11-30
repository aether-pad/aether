/**
 * fake-market-relay.js — a local stand-in for the relay's public market routes
 * (the site's artifacts/api-server/src/market/routes.ts), answering the
 * shapes of lib/terminal/src/terminal.ts: TrendingAnswer, LanesAnswer,
 * TokenDetail, HoldersAnswer, TradersAnswer, CandlesAnswer, SearchAnswer,
 * OfficialAnswer. Errors are `{ error: { code, message } }` like the relay's.
 *
 * relay.mode: "ok" | "down" (500) | "rate" (429 + Retry-After) | "slow" (answers after relay.delayMs) | "notsetup" (503 E_NOT_SET_UP)
 * relay.hits: every path asked for, in order. relay.prices: address → priceUsd (change it to move the market).
 */
import { createServer } from "node:http";

export const BASE_COIN = "0x4ed4e862860bed51a9570b96d89af5e1b0efefed"; // a Base address (the shape only; no data is real)
export const ETH_COIN = "0x6982508145454ce325ddbe47a25d4ec3d2311933";
export const THIN_COIN = "0x1111111111111111111111111111111111111111";

const coin = (mint, chain, o = {}) => ({
  mint, name: o.name ?? "Degen Test", symbol: o.symbol ?? "DGT", image: o.image ?? "https://example.com/dgt.png",
  priceUsd: o.priceUsd ?? 0.01, mcapUsd: o.mcapUsd ?? 10_000_000, liquidityUsd: o.liquidityUsd ?? 400_000, volumeUsd: 250_000, changePct: 4.2,
  buys: 900, sells: 700, holders: 12_000, createdAt: 1_790_000_000_000, venue: "other", curvePct: null, top10Pct: 22.5, devPct: 0, snipers: 3, bundlerPct: 0,
  socials: { x: "https://x.com/degen", website: "javascript:alert(1)" }, chain, launchpad: "clanker", quote: "ETH", kols: 12, smartMoney: 30, dexPaid: true, devStatus: "sold",
  ...o.extra,
});

export async function startFakeRelay() {
  const relay = { mode: "ok", delayMs: 0, hits: [], prices: new Map([[BASE_COIN, 0.01], [ETH_COIN, 0.000012], [THIN_COIN, 0.5]]) };
  const send = (res, status, body, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
  const server = createServer(async (req, res) => {
    const u = new URL(req.url, "http://x");
    relay.hits.push(u.pathname + u.search);
    if (relay.mode === "slow") await new Promise((r) => setTimeout(r, relay.delayMs));
    if (relay.mode === "down") return send(res, 500, { error: { code: "E_UPSTREAM", message: "The market data source did not answer." } });
    if (relay.mode === "rate") return send(res, 429, { error: { code: "E_RATE", message: "Too many requests. Wait a moment and try again." } }, { "retry-after": "7" });
    if (relay.mode === "notsetup") return send(res, 503, { error: { code: "E_NOT_SET_UP", message: "Market data is not set up on this server yet." } });
    const chain = u.searchParams.get("chain") || "sol";
    const p = u.pathname;
    const price = (a) => relay.prices.get(a) ?? 0.01;
    if (p === "/api/market/trending") {
      return send(res, 200, { window: u.searchParams.get("window") || "1h", chain, ts: Date.now(), coins: [
        coin(chain === "eth" ? ETH_COIN : BASE_COIN, chain, { priceUsd: price(chain === "eth" ? ETH_COIN : BASE_COIN) }),
        coin(THIN_COIN, chain, { symbol: "THIN", liquidityUsd: 900, priceUsd: price(THIN_COIN), image: "http://insecure.example/x.png", extra: { priceUsd: "NaN-as-text" } }),
        { mint: "", name: "no address" },
      ] });
    }
    if (p === "/api/market/lanes") {
      const lane = (sym) => [coin(BASE_COIN, chain, { symbol: sym, extra: { curvePct: 40 } })];
      return send(res, 200, { fresh: lane("FRSH"), soon: lane("SOON"), graduated: lane("GRAD"), ts: Date.now(), chain });
    }
    if (p === "/api/market/search") return send(res, 200, { coins: [coin(BASE_COIN, "base"), coin(ETH_COIN, "eth", { symbol: "PEPE" })] });
    if (p === "/api/market/official") return send(res, 200, { show: true, name: "Aether", symbol: "AETHER", mint: "0x00000000000000000000000000000000000ae7e1", status: "", note: null, image: null, coin: null, ts: Date.now(), chain: "bsc" });
    if (p === "/api/market/overview") return send(res, 200, { solUsd: 150, ts: Date.now(), live: false });
    const m = p.match(/^\/api\/market\/token\/([^/]+)(?:\/(holders|traders|candles))?$/);
    if (m) {
      const a = decodeURIComponent(m[1]);
      if (!relay.prices.has(a)) return send(res, 404, { error: { code: "E_NOT_FOUND", message: "Market data has nothing on that coin." } });
      if (m[2] === "holders") return send(res, 200, { holders: [{ address: "0xaaaa000000000000000000000000000000000001", pct: 4.1, amount: 1e9, valueUsd: 41_000, tags: ["whale"], boughtUsd: 1000, soldUsd: 0, pnlUsd: 40_000 }, { nope: true }] });
      if (m[2] === "traders") return send(res, 200, { traders: [{ address: "0xbbbb000000000000000000000000000000000002", tags: ["smart"], boughtUsd: 5000, soldUsd: 9000, pnlUsd: 4000, pnlPct: 80, holdsPct: 0.2, buys: 4, sells: 6 }] });
      if (m[2] === "candles") return send(res, 200, { res: u.searchParams.get("res") || "1m", candles: [{ t: 1_790_000_000, o: 1, h: 2, l: 0.5, c: 1.5, v: 100 }, { t: "bad" }] });
      const pr = price(a);
      return send(res, 200, {
        ...coin(a, chain, { priceUsd: pr, liquidityUsd: a === THIN_COIN ? 900 : 400_000, symbol: a === THIN_COIN ? "THIN" : "DGT" }),
        description: "a test coin", supply: 1e9, decimals: 18, creator: null, pool: { address: null, venue: "other", quoteSymbol: "ETH", quoteReserve: 100 }, athMcapUsd: 2e7,
        stats: { "1h": { changePct: 3, volumeUsd: 1000, buys: 10, sells: 5, buyVolumeUsd: 600, sellVolumeUsd: 400 } },
        safety: { mintRenounced: true, freezeRenounced: null, lpBurnedPct: 100, top10Pct: 22, devPct: 0, insidersPct: 1, bundlersPct: 0, snipersPct: 0, rugRatio: 0.1, honeypot: false },
        dev: { address: null, created: 3, graduated: 1, holdsPct: 0 }, ts: Date.now(),
      });
    }
    send(res, 404, { error: { code: "E_NOT_FOUND", message: "No such route." } });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  relay.url = `http://127.0.0.1:${server.address().port}`;
  relay.close = () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); });
  return relay;
}
