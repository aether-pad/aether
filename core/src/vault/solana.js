/**
 * solana.js — a small Solana JSON-RPC client over fetch.
 *
 * The endpoint is the `rpc_url` key when the owner set one (a websocket URL is
 * turned into its https twin), else the public mainnet endpoint. The URL may
 * carry an API key, so it never appears in a log line, an error or an event:
 * callers only ever see rpc: "custom" | "public".
 *
 * Reads time out and are retried once on a network error. A send is never
 * retried: it may have landed.
 */
import { LAMPORTS, toBase64, parseLookupTable, LOOKUP_TABLE_PROGRAM } from "./tx.js";

export const PUBLIC_RPC = "https://api.mainnet-beta.solana.com";

export class SolanaError extends Error {
  constructor(message, { code, data, network = false } = {}) { super(message); this.name = "SolanaError"; this.rpcCode = code; this.data = data; this.network = network; }
}

const httpUrl = (u) => String(u).trim().replace(/^wss:\/\//i, "https://").replace(/^ws:\/\//i, "http://");

export function createSolana({ keys, fetch = globalThis.fetch, timeoutMs = 15_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let nextId = 1;

  async function endpoint() {
    const custom = keys ? await keys.getKey("rpc_url") : null;
    if (custom && /^(https?|wss?):\/\//i.test(custom.trim())) return { url: httpUrl(custom), kind: "custom" };
    return { url: PUBLIC_RPC, kind: "public" };
  }

  async function once(url, body) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: ctl.signal });
    } catch (e) {
      throw new SolanaError(e?.name === "AbortError" ? "the Solana network did not answer in time" : "could not reach the Solana network", { network: true });
    } finally { clearTimeout(timer); }
    if (res.status === 429) throw new SolanaError("the Solana network is busy (rate limited), try again in a moment", { network: true });
    if (res.status >= 500) throw new SolanaError(`the Solana network had an error (${res.status})`, { network: true });
    let j;
    try { j = await res.json(); } catch { throw new SolanaError("the Solana network sent an answer that could not be read", { network: true }); }
    if (j?.error) throw new SolanaError(plain(j.error), { code: j.error.code, data: j.error.data });
    return j?.result;
  }

  /** call(method, params, { retry }) → result. */
  async function call(method, params = [], { retry = true } = {}) {
    const { url } = await endpoint();
    const body = { jsonrpc: "2.0", id: nextId++, method, params };
    try { return await once(url, body); } catch (e) {
      if (!retry || !e.network) throw e;
      await sleep(400);
      return once(url, { ...body, id: nextId++ });
    }
  }

  const api = {
    call,
    kind: async () => (await endpoint()).kind,
    async balanceLamports(address) { const r = await call("getBalance", [address, { commitment: "confirmed" }]); return Number(r?.value ?? r ?? 0); },
    async balance(address) { return (await api.balanceLamports(address)) / LAMPORTS; },
    /** Lamports for many addresses in one call (missing accounts are 0). */
    async balancesLamports(addresses) {
      const out = new Map();
      for (let i = 0; i < addresses.length; i += 100) {
        const chunk = addresses.slice(i, i + 100);
        const r = await call("getMultipleAccounts", [chunk, { commitment: "confirmed", encoding: "base64", dataSlice: { offset: 0, length: 0 } }]);
        chunk.forEach((a, k) => out.set(a, Number(r?.value?.[k]?.lamports ?? 0)));
      }
      return out;
    },
    async latestBlockhash() { const r = await call("getLatestBlockhash", [{ commitment: "confirmed" }]); return { blockhash: r.value.blockhash, lastValidBlockHeight: r.value.lastValidBlockHeight }; },
    async rentExemptMin(size = 0) { return Number(await call("getMinimumBalanceForRentExemption", [size])); },
    /** Fee in lamports for a message, or null when the node cannot say. */
    async feeForMessage(messageBytes) {
      try { const r = await call("getFeeForMessage", [toBase64(messageBytes), { commitment: "confirmed" }]); return r?.value == null ? null : Number(r.value); } catch { return null; }
    },
    /** Simulate a wire transaction. `accounts` = addresses whose state after the run should come back. */
    async simulate(txBytes, { accounts = [], sigVerify = false } = {}) {
      const cfg = { encoding: "base64", commitment: "confirmed", sigVerify, replaceRecentBlockhash: !sigVerify };
      if (accounts.length) cfg.accounts = { encoding: "base64", addresses: accounts };
      const r = await call("simulateTransaction", [toBase64(txBytes), cfg]);
      const v = r?.value || {};
      return {
        err: v.err ?? null,
        logs: Array.isArray(v.logs) ? v.logs.slice(-20) : [],
        unitsConsumed: v.unitsConsumed,
        accounts: (v.accounts || []).map((a, i) => ({ address: accounts[i], lamports: a ? Number(a.lamports) : 0 })),
      };
    },
    /** Send a signed wire transaction. Never retried. → signature */
    async send(txBytes) {
      return call("sendTransaction", [toBase64(txBytes), { encoding: "base64", preflightCommitment: "confirmed", maxRetries: 3 }], { retry: false });
    },
    async signatureStatuses(sigs) {
      const r = await call("getSignatureStatuses", [sigs, { searchTransactionHistory: false }]);
      return r?.value || [];
    },
    /** Wait until a signature is confirmed or failed. → "confirmed" | "failed" | "sent" (still unknown after the wait) */
    async waitFor(sig, { timeoutMs: wait = 45_000, everyMs = 1500 } = {}) {
      for (let tries = Math.max(1, Math.ceil(wait / everyMs)); tries > 0; tries--) {
        try {
          const [s] = await api.signatureStatuses([sig]);
          if (s?.err) return { status: "failed", err: s.err };
          if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return { status: "confirmed" };
        } catch { /* keep waiting */ }
        await sleep(everyMs);
      }
      return { status: "sent" };
    },
    /** Addresses in an address lookup table, from the chain. Throws when it is not one. */
    async lookupTable(address) {
      const r = await call("getAccountInfo", [address, { encoding: "base64", commitment: "confirmed" }]);
      const v = r?.value;
      if (!v) throw new SolanaError("an address lookup table this transaction uses does not exist");
      if (v.owner !== LOOKUP_TABLE_PROGRAM) throw new SolanaError("an account this transaction uses as a lookup table is not one");
      return parseLookupTable(Buffer.from(v.data[0], "base64"));
    },
    /** Token balance (UI units) an owner holds of one mint, summed over its token accounts. */
    async tokenBalance(owner, mint) {
      const r = await call("getTokenAccountsByOwner", [owner, { mint }, { encoding: "jsonParsed", commitment: "confirmed" }]);
      let n = 0;
      for (const a of r?.value || []) n += Number(a?.account?.data?.parsed?.info?.tokenAmount?.uiAmount || 0);
      return n;
    },
  };
  return api;
}

/** Plain words for a JSON-RPC error. Never includes the endpoint. */
function plain(err) {
  const m = String(err?.message || "error").slice(0, 200);
  if (/insufficient (funds|lamports)/i.test(m)) return "not enough SOL in the wallet for this";
  if (/blockhash not found/i.test(m)) return "the network moved on before the transfer was sent, try again";
  return "the Solana network refused it: " + m;
}
