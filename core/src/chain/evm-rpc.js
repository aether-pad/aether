/**
 * evm-rpc.js — read-only JSON-RPC over a pool of public endpoints with
 * failover. Nothing here can send a transaction: the method allow-list below
 * has no eth_sendRawTransaction / eth_sendTransaction / personal_* / eth_sign*.
 *
 * Each endpoint keeps a health score. A call goes to the healthiest endpoint
 * first; on a network error, a timeout, HTTP 429/5xx or a JSON-RPC error that
 * means "this node will not do it" (limit exceeded, range too large, method
 * disabled) it moves to the next one. An endpoint that refuses eth_getLogs is
 * remembered as such and not asked for logs again for 10 minutes. An endpoint
 * that fails is cooled down for a while with backoff.
 *
 * Public endpoints come first, always. An endpoint marked `lastResort` (the owner's own or
 * paid node) is only asked when every public one that is ready has failed for this call.
 * With `rotate`, calls go round the ready public endpoints in turn instead of staying on
 * the one that answered last (the Elysium pool does this; the BSC launch feed stays on one
 * node because its log ranges differ per node).
 *
 * Public BSC endpoints checked read-only on 2026-11-27:
 *   bsc-rpc.publicnode.com   eth_getLogs ok (1000+ blocks), logs carry blockTimestamp, wss eth_subscribe ok
 *   bsc.drpc.org             eth_getLogs ok
 *   1rpc.io/bnb              eth_getLogs ≤ 50 blocks
 *   bsc-dataseed*.bnbchain.org, bsc-dataseed1.defibit.io   eth_getLogs refused ("limit exceeded"); calls ok
 */

export const BSC_HTTP_POOL = [
  { url: "https://bsc-rpc.publicnode.com", maxRange: 1000 },
  { url: "https://bsc.drpc.org", maxRange: 500 },
  { url: "https://1rpc.io/bnb", maxRange: 50 },
  { url: "https://bsc-dataseed.bnbchain.org", maxRange: 0 },
  { url: "https://bsc-dataseed1.defibit.io", maxRange: 0 },
];
export const BSC_WS_URL = "wss://bsc-rpc.publicnode.com";

/**
 * Elysium (Kinetiq's Hyperliquid Layer 2, chain id 99901, gas coin HYPE). Public endpoints
 * checked read-only on 2026-11-29: each answered eth_chainId with 0x1863d. Only these three
 * exist publicly today (the chain registry lists the first one only).
 */
export const ELYSIUM = { id: "elysium", name: "Elysium", native: "HYPE", chainId: 99901, chainIdHex: "0x1863d" };
export const ELYSIUM_HTTP_POOL = [
  { url: "https://rpc.elysium.kinetiq.xyz", maxRange: 500 },
  { url: "https://elysium-rpc.publicnode.com", maxRange: 500 },
  { url: "https://elysium.drpc.org", maxRange: 500 },
];

/** Public pool first, the owner's own endpoints after it, marked as the last resort. */
export const withOwnEndpoints = (pool, own = []) => [...pool, ...own.map((e) => ({ maxRange: 500, ...(typeof e === "string" ? { url: e } : e), lastResort: true }))];

const READ_METHODS = new Set(["eth_blockNumber", "eth_getLogs", "eth_call", "eth_getBalance", "eth_chainId", "eth_getBlockByNumber", "eth_getTransactionReceipt", "eth_getCode", "eth_gasPrice", "eth_getTransactionCount", "eth_estimateGas"]);

export class RpcPoolError extends Error {
  constructor(message, { code = "E_RPC", tried = [] } = {}) { super(message); this.code = code; this.tried = tried; }
}

/** Errors that say "ask someone else", not "your request is wrong". */
export function isNodeRefusal(err) {
  const m = String(err?.message || "").toLowerCase();
  return err?.code === -32005 || err?.code === -32601 || err?.code === 429 || /limit exceeded|range|too many|rate|not supported|disabled|unavailable|timeout|capacity|exceed|try again|block range|is limited/.test(m);
}
const isLogsRefusal = (err) => { const m = String(err?.message || "").toLowerCase(); return err?.code === -32005 || /limit exceeded|range|is limited|block range|too many/.test(m); };

/**
 * createEvmRpc({ endpoints, fetchImpl, timeoutMs, now })
 *   call(method, params)   → result (throws RpcPoolError when every endpoint failed)
 *   getLogs(filter)        → logs, split into chunks the chosen endpoint accepts
 *   blockNumber(), ethCall(to, data, block), balance(address)
 *   health()               → [{ url, ok, fails, cooldownMs, logs }]
 */
export function createEvmRpc({ endpoints = BSC_HTTP_POOL, fetchImpl = (...a) => globalThis.fetch(...a), timeoutMs = 6000, now = Date.now, rotate = false } = {}) {
  const eps = endpoints.map((e) => (typeof e === "string" ? { url: e, maxRange: 500 } : { maxRange: 500, ...e })).map((e) => ({ ...e, lastResort: !!e.lastResort, fails: 0, okAt: 0, failAt: 0, usedAt: 0, coolUntil: 0, logsOffUntil: e.maxRange === 0 ? Infinity : 0, calls: 0 }));
  let tick = 0;
  let id = 1;

  const order = (needLogs) => {
    const t = now();
    const usable = eps.filter((e) => !needLogs || e.logsOffUntil <= t);
    const last = (a, b) => Number(a.lastResort) - Number(b.lastResort);
    const ready = usable.filter((e) => e.coolUntil <= t).sort((a, b) => last(a, b) || a.fails - b.fails || (rotate ? a.usedAt - b.usedAt : b.okAt - a.okAt));
    const cooling = usable.filter((e) => e.coolUntil > t).sort((a, b) => last(a, b) || a.coolUntil - b.coolUntil);
    return [...ready, ...cooling]; // a cooling endpoint is asked after every ready one, not never
  };
  const fail = (e) => { e.fails++; e.failAt = now(); e.coolUntil = now() + Math.min(60_000, 1000 * 2 ** Math.min(6, e.fails)); };
  const ok = (e) => { e.fails = 0; e.okAt = now(); e.coolUntil = 0; };

  async function once(e, method, params) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    e.calls++;
    e.usedAt = ++tick;
    try {
      const r = await fetchImpl(e.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: id++, method, params }), signal: ac.signal });
      if (!r.ok) { const err = new Error("HTTP " + r.status); err.code = r.status === 429 ? 429 : -32000; err.http = r.status; throw err; }
      const j = await r.json();
      if (j?.error) { const err = new Error(String(j.error.message || "rpc error")); err.code = j.error.code; err.rpc = true; throw err; }
      if (!j || !("result" in j)) { const err = new Error("no result"); err.code = -32000; throw err; }
      return j.result;
    } catch (err) {
      if (err?.name === "AbortError") { const t = new Error("timeout"); t.code = -32000; throw t; }
      throw err;
    } finally { clearTimeout(timer); }
  }

  async function call(method, params = [], { logs = false } = {}) {
    if (!READ_METHODS.has(method)) throw new RpcPoolError("method not allowed here: " + method, { code: "E_FORBIDDEN" });
    const tried = [];
    for (const e of order(logs || method === "eth_getLogs")) {
      try {
        const res = await once(e, method, params);
        ok(e);
        return res;
      } catch (err) {
        tried.push({ url: e.url, error: String(err.message || err).slice(0, 120) });
        if (method === "eth_getLogs" && isLogsRefusal(err)) { e.logsOffUntil = now() + 600_000; continue; }
        // a plain JSON-RPC error that is about the request (bad params, execution reverted) is the answer
        if (err?.rpc && !isNodeRefusal(err)) { ok(e); throw new RpcPoolError(err.message, { code: "E_RPC_ERROR", tried }); }
        fail(e);
      }
    }
    throw new RpcPoolError("every RPC endpoint failed for " + method, { code: "E_RPC_DOWN", tried });
  }

  /** eth_getLogs over [from, to], chunked to what the endpoints accept. */
  async function getLogs({ fromBlock, toBlock, address, topics }) {
    const from = Number(fromBlock), to = Number(toBlock);
    if (!(to >= from)) return [];
    const out = [];
    let b = from;
    while (b <= to) {
      const best = order(true)[0];
      const span = Math.max(1, Math.min(best?.maxRange || 50, to - b + 1));
      const filter = { fromBlock: "0x" + b.toString(16), toBlock: "0x" + (b + span - 1).toString(16), address };
      if (topics) filter.topics = topics;
      out.push(...((await call("eth_getLogs", [filter], { logs: true })) || []));
      b += span;
    }
    return out;
  }

  return {
    call,
    getLogs,
    blockNumber: async () => Number.parseInt(await call("eth_blockNumber", []), 16),
    ethCall: (to, data, block = "latest") => call("eth_call", [{ to, data }, block]),
    balance: async (address) => BigInt(await call("eth_getBalance", [address, "latest"])),
    health: () => eps.map((e) => ({ url: e.url, lastResort: e.lastResort, ok: e.coolUntil <= now() && e.fails === 0, fails: e.fails, calls: e.calls, cooldownMs: Math.max(0, e.coolUntil - now()), logs: e.logsOffUntil <= now() })),
  };
}
