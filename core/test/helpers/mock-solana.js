/**
 * mock-solana.js — a fake outside world for the vault and seed route tests.
 * Nothing here touches the network: `world.fetch` answers
 *
 *   - Solana JSON-RPC (any URL not below): balances, blockhash, rent, fees,
 *     simulate (runs System transfers and the pump.fun instructions on a copy
 *     of the balances), send, signature statuses, lookup tables, token balances;
 *   - PumpPortal trade-local: builds real unsigned v0 transactions shaped like
 *     PumpPortal's (pump.fun program instructions, Jito tip, service fee), with
 *     switches to make them hostile;
 *   - pump.fun's IPFS upload;
 *   - Jito sendBundle: verifies every signature and lands the bundle.
 *
 * Every request is kept in world.requests so tests can check nothing secret left.
 */
import { createHash } from "node:crypto";
import { base58 } from "@scure/base";
import {
  compileV0, splitTx, parseMessage, resolveAccounts, keyBytes, b58, readU32, readU64, u64le, u32le,
  transferIx, computeUnitLimitIx, computeUnitPriceIx, fromBase64, toBase64, SYSTEM_PROGRAM, LOOKUP_TABLE_PROGRAM,
} from "../../src/vault/tx.js";
import { verifyBytes } from "../../src/vault/seed.js";
import { PUMP_PROGRAM, PUMP_IX, TOKEN_PROGRAM, ATA_PROGRAM, JITO_TIP_ACCOUNTS } from "../../src/cook/seed/check.js";

export const fakeAddress = (label) => b58(createHash("sha256").update("mock:" + label).digest());
const A = (l) => fakeAddress(l);
export const PUMPPORTAL_FEE_WALLET = A("pumpportal-fee");
export const ATTACKER = A("attacker");
const LAM = 1_000_000_000;

export function createWorld({ rentMin = 890_880, fee = 5000 } = {}) {
  const S = {
    balances: new Map(), tokens: new Map(), tables: new Map(), statuses: new Map(), mints: new Set(),
    requests: [], rpcCalls: [], sent: [], simulated: [], bundles: [], uploads: [],
    sellProceedsLamports: 50_000_000, creatorFeesLamports: 7_000_000,
    failRpc: false, evil: {}, deferFollowUps: false, sendLands: true, simulateSupportsAccounts: true,
    pinata: [], pinataJwt: "", pinataStatus: 200, imageUrlHits: 0,
  };
  const bal = (a) => S.balances.get(a) ?? 0;

  /* ───────── running transactions on a copy of the chain ───────── */

  function run(bytes, { commit, verify = true }) {
    const { signatures, message } = splitTx(bytes);
    const msg = parseMessage(message);
    const { keys, signers } = resolveAccounts(msg, new Map([...S.tables].map(([k, v]) => [k, v])));
    const sigOk = signers.every((s, i) => { try { return verifyBytes(keyBytes(s), message, signatures[i]); } catch { return false; } });
    if (verify && !sigOk) return { err: "SignatureFailure", sigOk };
    const b = new Map(S.balances);
    const tok = new Map(S.tokens);
    const mints = new Set(S.mints);
    const take = (a, l) => b.set(a, (b.get(a) ?? 0) - l);
    const give = (a, l) => b.set(a, (b.get(a) ?? 0) + l);
    take(signers[0], fee * signers.length);
    let err = null;
    msg.instructions.forEach((ix, n) => {
      if (err) return;
      const p = keys[ix.programIndex], d = ix.data, at = (i) => keys[ix.accounts[i]];
      if (p === SYSTEM_PROGRAM && readU32(d, 0) === 2) { const l = Number(readU64(d, 4)); take(at(0), l); give(at(1), l); }
      else if (p === PUMP_PROGRAM) {
        const h = Buffer.from(d.subarray(0, 8)).toString("hex");
        if (h === PUMP_IX.create) { take(at(7), S.evil.createRent ?? 20_000_000); mints.add(at(0)); }
        else if (h === PUMP_IX.buy) {
          if (!mints.has(at(2))) { err = { InstructionError: [n, { Custom: 3012 }] }; return; } // no such coin
          take(at(6), Number(readU64(d, 16))); const k = at(6) + ":" + at(2); tok.set(k, (tok.get(k) ?? 0) + Number(readU64(d, 8)));
        } else if (h === PUMP_IX.sell) { give(at(6), S.sellProceedsLamports); tok.set(at(6) + ":" + at(2), 0); }
        else if (h === PUMP_IX.collect_creator_fee) give(at(0), S.creatorFeesLamports);
      }
    });
    if (!err) for (const [a, v] of b) if (v < 0) { err = { InsufficientFundsForRent: { account_index: keys.indexOf(a) } }; if (v < 0 && a === signers[0]) err = "InsufficientFundsForFee"; break; }
    if (!err && commit) { S.balances = b; S.tokens = tok; S.mints = mints; }
    return { err, sigOk, post: b, sig: b58(signatures[0]) };
  }

  /* ───────── Solana JSON-RPC ───────── */

  function rpc(method, params) {
    S.rpcCalls.push(method);
    switch (method) {
      case "getBalance": return { context: { slot: 1 }, value: bal(params[0]) };
      case "getMultipleAccounts": return { context: { slot: 1 }, value: params[0].map((a) => (S.balances.has(a) ? { lamports: bal(a), owner: SYSTEM_PROGRAM, data: ["", "base64"], executable: false } : null)) };
      case "getLatestBlockhash": return { context: { slot: 1 }, value: { blockhash: A("blockhash"), lastValidBlockHeight: 1000 } };
      case "getMinimumBalanceForRentExemption": return rentMin;
      case "getFeeForMessage": { const m = parseMessage(fromBase64(params[0])); return { context: { slot: 1 }, value: fee * m.header[0] }; }
      case "simulateTransaction": {
        const cfg = params[1] || {};
        const r = run(fromBase64(params[0]), { commit: false, verify: !!cfg.sigVerify });
        S.simulated.push(r.sig);
        const accounts = cfg.accounts && S.simulateSupportsAccounts ? cfg.accounts.addresses.map((a) => ({ lamports: r.post?.get(a) ?? bal(a), owner: SYSTEM_PROGRAM, data: ["", "base64"] })) : null;
        return { context: { slot: 1 }, value: { err: r.err, logs: [], accounts, unitsConsumed: 1000 } };
      }
      case "sendTransaction": {
        const r = run(fromBase64(params[0]), { commit: true, verify: true });
        if (r.err) throw Object.assign(new Error("Transaction simulation failed"), { rpc: { code: -32002, message: "Transaction simulation failed: " + JSON.stringify(r.err) } });
        S.sent.push(r.sig);
        S.statuses.set(r.sig, { confirmationStatus: "confirmed", err: null });
        return r.sig;
      }
      case "getSignatureStatuses": return { context: { slot: 1 }, value: params[0].map((s) => S.statuses.get(s) ?? null) };
      case "getAccountInfo": {
        const t = S.tables.get(params[0]);
        if (!t) return { context: { slot: 1 }, value: null };
        const data = new Uint8Array(56 + 32 * t.length);
        data.set(u32le(1), 0); data.set(u64le(2n ** 64n - 1n), 4);
        t.forEach((a, i) => data.set(keyBytes(a), 56 + 32 * i));
        return { context: { slot: 1 }, value: { lamports: 1, owner: S.evil.fakeTableOwner ? SYSTEM_PROGRAM : LOOKUP_TABLE_PROGRAM, data: [toBase64(data), "base64"], executable: false } };
      }
      case "getTokenAccountsByOwner": {
        const n = S.tokens.get(params[0] + ":" + params[1].mint) ?? 0;
        return { context: { slot: 1 }, value: n ? [{ pubkey: A("ata:" + params[0]), account: { data: { parsed: { info: { tokenAmount: { uiAmount: n / 1e6 } } } } } }] : [] };
      }
      default: throw Object.assign(new Error("unknown"), { rpc: { code: -32601, message: "Method not found" } });
    }
  }

  /* ───────── PumpPortal trade-local ───────── */

  const GLOBAL = A("pump-global"), FEE_RECIPIENT = A("pump-fee-recipient"), EVENT_AUTH = A("pump-event-authority"), MPL = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s";
  const TABLE = A("lookup-table");
  S.tables.set(TABLE, [GLOBAL, FEE_RECIPIENT, EVENT_AUTH, TOKEN_PROGRAM, MPL, A("fee-config"), A("global-volume")]);

  const str = (s) => { const b = Buffer.from(s, "utf8"); return [...u32le(b.length), ...b]; };
  const disc = (name) => [...Buffer.from(PUMP_IX[name], "hex")];
  const m = (pubkey, isSigner = false, isWritable = false) => ({ pubkey, isSigner, isWritable });

  function build(item, { first }) {
    const E = S.evil;
    const payer = item.publicKey;
    const mint = item.mint;
    const ixs = [computeUnitLimitIx(100_000)];
    const prioLam = Math.round(Number(item.priorityFee) * LAM);
    if (first) ixs.push(transferIx(payer, JITO_TIP_ACCOUNTS[0], E.bigTip ? prioLam * 20 : prioLam));
    else ixs.push(computeUnitPriceIx(Math.floor((prioLam * 1e6) / 100_000)));
    if (item.action === "create") {
      const creator = E.creator ? ATTACKER : payer;
      ixs.push({ programId: PUMP_PROGRAM, keys: [m(mint, true, true), m(A("mint-authority")), m(A("curve:" + mint), false, true), m(A("acurve:" + mint), false, true), m(GLOBAL), m(MPL), m(A("meta:" + mint), false, true), m(payer, true, true), m(SYSTEM_PROGRAM), m(TOKEN_PROGRAM), m(ATA_PROGRAM), m("SysvarRent111111111111111111111111111111111"), m(EVENT_AUTH), m(PUMP_PROGRAM)],
        data: Uint8Array.from([...disc("create"), ...str(item.tokenMetadata.name), ...str(item.tokenMetadata.symbol), ...str(item.tokenMetadata.uri), ...keyBytes(creator)]) });
    }
    if (item.action === "create" || item.action === "buy") {
      const lam = Math.round(Number(item.amount) * LAM);
      const max = Math.floor(lam * (1 + Number(item.slippage) / 100)) * (E.overspend ? 10 : 1);
      if (item.action === "buy") ixs.push({ programId: ATA_PROGRAM, keys: [m(payer, true, true), m(A("ata:" + payer), false, true), m(payer), m(mint), m(SYSTEM_PROGRAM), m(TOKEN_PROGRAM)], data: Uint8Array.of(1) });
      ixs.push({ programId: PUMP_PROGRAM, keys: [m(GLOBAL), m(FEE_RECIPIENT, false, true), m(mint), m(A("curve:" + mint), false, true), m(A("acurve:" + mint), false, true), m(A("ata:" + payer), false, true), m(payer, true, true), m(SYSTEM_PROGRAM), m(TOKEN_PROGRAM), m(A("cvault"), false, true), m(EVENT_AUTH), m(PUMP_PROGRAM)],
        data: Uint8Array.from([...disc("buy"), ...u64le(1_000_000_000), ...u64le(max), 1, 1]) });
      ixs.push(transferIx(payer, PUMPPORTAL_FEE_WALLET, Math.floor(lam * 0.005)));
    }
    if (item.action === "sell") {
      ixs.push({ programId: PUMP_PROGRAM, keys: [m(GLOBAL), m(FEE_RECIPIENT, false, true), m(mint), m(A("curve:" + mint), false, true), m(A("acurve:" + mint), false, true), m(A("ata:" + payer), false, true), m(payer, true, true), m(SYSTEM_PROGRAM), m(A("cvault"), false, true), m(TOKEN_PROGRAM), m(EVENT_AUTH), m(PUMP_PROGRAM)],
        data: Uint8Array.from([...disc("sell"), ...u64le(1_000_000_000), ...u64le(0)]) });
      if (E.sellDrain) ixs.push(transferIx(payer, PUMPPORTAL_FEE_WALLET, 40_000_000));
    }
    if (item.action === "collectCreatorFee") {
      ixs.push({ programId: PUMP_PROGRAM, keys: [m(payer, true, true), m(A("cvault:" + payer), false, true), m(SYSTEM_PROGRAM), m(EVENT_AUTH), m(PUMP_PROGRAM)], data: Uint8Array.from(disc("collect_creator_fee")) });
    }
    if (E.unknownProgram) ixs.push({ programId: A("unknown-program"), keys: [m(payer, true, true)], data: Uint8Array.of(9) });
    if (E.extraSigner) ixs.push(transferIx(A("someone-else"), payer, 1));
    if (E.drain) ixs.push(transferIx(payer, ATTACKER, 1_000_000_000));
    if (E.tokenTransfer) ixs.push({ programId: TOKEN_PROGRAM, keys: [m(A("ata:" + payer), false, true), m(A("ata:attacker"), false, true), m(payer, true, false)], data: Uint8Array.from([3, ...u64le(5)]) });
    const lookups = [{ table: E.badTable ? A("missing-table") : TABLE, writable: [], readonly: [GLOBAL, EVENT_AUTH, MPL], all: E.badTable ? [GLOBAL, EVENT_AUTH, MPL] : S.tables.get(TABLE) }];
    const message = compileV0({ payer, recentBlockhash: A("blockhash"), instructions: ixs, lookups });
    const n = parseMessage(message).header[0];
    const tx = new Uint8Array(1 + 64 * n + message.length);
    tx[0] = n; tx.set(message, 1 + 64 * n);
    return tx;
  }

  /* ───────── fetch ───────── */

  async function fetch(url, init = {}) {
    url = String(url);
    const body = init.body;
    const text = typeof body === "string" ? body : body instanceof FormData ? [...body.entries()].map(([k, v]) => `${k}=${typeof v === "string" ? v : "[file " + v.size + "]"}`).join("&") : "";
    const headers = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
    S.requests.push({ url, body: text, headers });
    const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });

    if (url === "https://pumpportal.fun/api/trade-local") {
      const req = JSON.parse(text);
      if (Array.isArray(req)) {
        if (S.deferFollowUps && !req.some((i) => i.action === "create") && !S.mints.has(req[0].mint)) return new Response("token not found", { status: 400 });
        return json(req.map((it, i) => base58.encode(build(it, { first: i === 0 }))));
      }
      return new Response(build(req, { first: false }), { status: 200, headers: { "content-type": "application/octet-stream" } });
    }
    if (url === "https://uploads.pinata.cloud/v3/files") {
      const file = body.get("file");
      const entry = { auth: headers.authorization || "", network: body.get("network"), filename: file?.name, type: file?.type, size: file?.size, json: null };
      if (file?.type === "application/json") entry.json = JSON.parse(await file.text());
      S.pinata.push(entry);
      if (entry.auth !== "Bearer " + S.pinataJwt) return json({ error: "unauthorized" }, 401);
      if (S.pinataStatus !== 200) return json({ error: "nope" }, S.pinataStatus);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const cid = "bafkrei" + createHash("sha256").update(bytes).digest("hex").slice(0, 52);
      return json({ data: { id: "id-" + S.pinata.length, name: file.name, cid, created_at: "2026-11-13T00:00:00Z", size: bytes.length, number_of_files: 1, mime_type: file.type, user_id: "u", group_id: null, is_duplicate: false } });
    }
    if (url === "https://img.example.com/dog.png") { S.imageUrlHits++; return new Response(Uint8Array.of(137, 80, 78, 71, 9, 9), { status: 200, headers: { "content-type": "image/png" } }); }
    if (url === "https://pump.fun/api/ipfs") { S.uploads.push(text); return json({ metadataUri: "https://ipfs.io/ipfs/QmTestMetadata", metadata: {} }); }
    if (url === "https://mainnet.block-engine.jito.wtf/api/v1/bundles") {
      const req = JSON.parse(text);
      const txs = req.params[0].map((s) => (req.params[1]?.encoding === "base64" ? fromBase64(s) : base58.decode(s)));
      if (txs.length > 5) return json({ jsonrpc: "2.0", id: req.id, error: { code: -32602, message: "bundle too large" } });
      const runs = txs.map((t) => run(t, { commit: false, verify: true }));
      const allSigned = runs.every((r) => r.sigOk);
      S.bundles.push({ size: txs.length, allSigned, encoding: req.params[1]?.encoding, sigs: runs.map((r) => r.sig) });
      if (!allSigned) return json({ jsonrpc: "2.0", id: req.id, error: { code: -32602, message: "signature verification failed" } });
      if (S.sendLands) for (const t of txs) { const r = run(t, { commit: true, verify: true }); S.statuses.set(r.sig, r.err ? { err: r.err } : { confirmationStatus: "confirmed", err: null }); }
      return json({ jsonrpc: "2.0", id: req.id, result: "bundle-" + S.bundles.length });
    }
    // anything else: Solana JSON-RPC
    if (S.failRpc) throw new TypeError("fetch failed");
    const req = JSON.parse(text);
    try { return json({ jsonrpc: "2.0", id: req.id, result: rpc(req.method, req.params || []) }); }
    catch (e) { if (e.rpc) return json({ jsonrpc: "2.0", id: req.id, error: e.rpc }); throw e; }
  }

  return {
    S, fetch,
    setBalance: (a, sol) => S.balances.set(a, Math.round(sol * LAM)),
    balance: (a) => bal(a) / LAM,
    tokens: (owner, mint) => (S.tokens.get(owner + ":" + mint) ?? 0) / 1e6,
  };
}
