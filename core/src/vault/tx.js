/**
 * tx.js — Solana transactions by hand: build and sign legacy SOL transfers,
 * and read any transaction (legacy or v0) well enough to check it before
 * signing. No dependencies beyond base58.
 *
 * Wire format (https://solana.com/docs/core/transactions):
 *   transaction = compact-u16 n, n × 64-byte signature, message
 *   legacy message = header[3] (numRequiredSignatures, numReadonlySigned, numReadonlyUnsigned),
 *                    compact keys × 32, recent blockhash 32, compact instructions
 *                    (programIdIndex u8, compact account indexes, compact data)
 *   v0 message     = 0x80 prefix, then the same, then compact address table lookups
 *                    (table key 32, compact writable indexes, compact readonly indexes)
 */
import { base58 } from "@scure/base";

export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
export const LOOKUP_TABLE_PROGRAM = "AddressLookupTab1e1111111111111111111111111";
export const LAMPORTS = 1_000_000_000;
export const MAX_TX_BYTES = 1232;

export function isAddress(a) {
  if (typeof a !== "string" || a.length < 32 || a.length > 44 || !/^[1-9A-HJ-NP-Za-km-z]+$/.test(a)) return false;
  try { return base58.decode(a).length === 32; } catch { return false; }
}
export const keyBytes = (a) => { const b = base58.decode(a); if (b.length !== 32) throw new Error("not a 32-byte address"); return b; };
export const b58 = (bytes) => base58.encode(bytes);

/* ───────────── compact-u16 ───────────── */

export function encodeLen(n) {
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw new Error("compact-u16 out of range");
  const out = [];
  let v = n;
  for (;;) {
    let b = v & 0x7f; v >>= 7;
    if (v === 0) { out.push(b); return out; }
    out.push(b | 0x80);
  }
}

export function decodeLen(buf, off) {
  let n = 0, size = 0;
  for (;;) {
    if (off + size >= buf.length) throw new Error("truncated length");
    const b = buf[off + size];
    n |= (b & 0x7f) << (7 * size);
    size++;
    if ((b & 0x80) === 0) break;
    if (size >= 3) throw new Error("bad compact-u16");
  }
  if (size > 1 && buf[off + size - 1] === 0) throw new Error("non-canonical compact-u16");
  if (n > 0xffff) throw new Error("compact-u16 out of range");
  return [n, size];
}

/* ───────────── little-endian ints ───────────── */

export function u64le(n) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n), true);
  return b;
}
export function u32le(n) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n >>> 0, true); return b; }
export const readU32 = (d, o) => new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(o, true);
export const readU64 = (d, o) => new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(o, true);

/* ───────────── instructions we make ───────────── */

/** System Program transfer (instruction 2: u32 LE 2, u64 LE lamports). */
export function transferIx(from, to, lamports) {
  const data = new Uint8Array(12);
  data.set(u32le(2), 0); data.set(u64le(lamports), 4);
  return { programId: SYSTEM_PROGRAM, keys: [{ pubkey: from, isSigner: true, isWritable: true }, { pubkey: to, isSigner: false, isWritable: true }], data };
}
export const computeUnitLimitIx = (units) => ({ programId: COMPUTE_BUDGET_PROGRAM, keys: [], data: Uint8Array.from([2, ...u32le(units)]) });
export const computeUnitPriceIx = (microLamports) => ({ programId: COMPUTE_BUDGET_PROGRAM, keys: [], data: Uint8Array.from([3, ...u64le(microLamports)]) });

/* ───────────── compile ───────────── */

/**
 * Order the accounts the way the runtime expects: the fee payer first, then
 * writable signers, read-only signers, writable non-signers, read-only
 * non-signers. A key used twice gets the union of its flags. Program ids are
 * read-only non-signers. Within a group, first use wins.
 */
export function orderAccounts(payer, instructions) {
  const metas = new Map();
  const touch = (pubkey, isSigner, isWritable) => {
    const m = metas.get(pubkey);
    if (m) { m.isSigner ||= isSigner; m.isWritable ||= isWritable; } else metas.set(pubkey, { pubkey, isSigner, isWritable });
  };
  touch(payer, true, true);
  for (const ix of instructions) {
    for (const k of ix.keys) touch(k.pubkey, !!k.isSigner, !!k.isWritable);
    touch(ix.programId, false, false);
  }
  const all = [...metas.values()];
  const group = (s, w) => all.filter((m) => m.pubkey !== payer && m.isSigner === s && m.isWritable === w);
  const ordered = [metas.get(payer), ...group(true, true), ...group(true, false), ...group(false, true), ...group(false, false)];
  return {
    keys: ordered.map((m) => m.pubkey),
    header: [1 + group(true, true).length + group(true, false).length, group(true, false).length, group(false, false).length],
  };
}

function compileBody(keys, header, recentBlockhash, instructions) {
  const index = new Map(keys.map((k, i) => [k, i]));
  const parts = [Uint8Array.from(header), Uint8Array.from(encodeLen(keys.length))];
  for (const k of keys) parts.push(keyBytes(k));
  parts.push(keyBytes(recentBlockhash));
  parts.push(Uint8Array.from(encodeLen(instructions.length)));
  for (const ix of instructions) {
    parts.push(Uint8Array.of(index.get(ix.programId)));
    parts.push(Uint8Array.from(encodeLen(ix.keys.length)));
    parts.push(Uint8Array.from(ix.keys.map((k) => index.get(k.pubkey))));
    parts.push(Uint8Array.from(encodeLen(ix.data.length)));
    parts.push(Uint8Array.from(ix.data));
  }
  return parts;
}
const concat = (parts) => { const n = parts.reduce((s, p) => s + p.length, 0); const out = new Uint8Array(n); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };

/** Legacy message bytes. */
export function compileLegacy({ payer, recentBlockhash, instructions }) {
  const { keys, header } = orderAccounts(payer, instructions);
  if (keys.length > 255) throw new Error("too many accounts");
  return concat(compileBody(keys, header, recentBlockhash, instructions));
}

/**
 * v0 message bytes. `lookups` = [{ table, writable: [addresses], readonly: [addresses], all: [addresses in table order] }]:
 * those addresses are taken out of the static keys and referenced through the table.
 * Used by tests to make realistic PumpPortal-style transactions.
 */
export function compileV0({ payer, recentBlockhash, instructions, lookups = [] }) {
  const { keys: allKeys, header } = orderAccounts(payer, instructions);
  const loadedW = [], loadedR = [], tables = [];
  const viaTable = new Set();
  for (const t of lookups) {
    const w = t.writable.filter((a) => allKeys.includes(a)), r = t.readonly.filter((a) => allKeys.includes(a));
    tables.push({ table: t.table, w: w.map((a) => t.all.indexOf(a)), r: r.map((a) => t.all.indexOf(a)) });
    loadedW.push(...w); loadedR.push(...r); for (const a of [...w, ...r]) viaTable.add(a);
  }
  const progs = new Set(instructions.map((i) => i.programId));
  for (const a of viaTable) if (progs.has(a) || allKeys.indexOf(a) < header[0]) throw new Error("signers and programs cannot come from a lookup table");
  const statics = allKeys.filter((a) => !viaTable.has(a));
  const roUnsigned = statics.slice(header[0]).filter((a) => !isWritableLegacy(allKeys, header, allKeys.indexOf(a))).length;
  const h = [header[0], header[1], roUnsigned];
  const full = [...statics, ...loadedW, ...loadedR];
  const index = new Map(full.map((k, i) => [k, i]));
  const parts = [Uint8Array.of(0x80), Uint8Array.from(h), Uint8Array.from(encodeLen(statics.length))];
  for (const k of statics) parts.push(keyBytes(k));
  parts.push(keyBytes(recentBlockhash));
  parts.push(Uint8Array.from(encodeLen(instructions.length)));
  for (const ix of instructions) {
    parts.push(Uint8Array.of(index.get(ix.programId)));
    parts.push(Uint8Array.from(encodeLen(ix.keys.length)));
    parts.push(Uint8Array.from(ix.keys.map((k) => index.get(k.pubkey))));
    parts.push(Uint8Array.from(encodeLen(ix.data.length)));
    parts.push(Uint8Array.from(ix.data));
  }
  parts.push(Uint8Array.from(encodeLen(tables.length)));
  for (const t of tables) {
    parts.push(keyBytes(t.table));
    parts.push(Uint8Array.from(encodeLen(t.w.length)), Uint8Array.from(t.w));
    parts.push(Uint8Array.from(encodeLen(t.r.length)), Uint8Array.from(t.r));
  }
  return concat(parts);
}

const isWritableLegacy = (keys, header, i) => {
  const [nSig, nRoSig, nRoUnsig] = header;
  if (i < nSig) return i < nSig - nRoSig;
  return i < keys.length - nRoUnsig;
};

/* ───────────── transactions ───────────── */

/** Wire bytes: compact n, signatures, message. `signatures` are 64-byte arrays (zeros for a missing one). */
export function serializeTx(signatures, message) {
  return concat([Uint8Array.from(encodeLen(signatures.length)), ...signatures.map((s) => { if (s.length !== 64) throw new Error("signature must be 64 bytes"); return s; }), message]);
}

/** Split a wire transaction into its signatures and message bytes. */
export function splitTx(bytes) {
  bytes = Uint8Array.from(bytes);
  const [n, s] = decodeLen(bytes, 0);
  let o = s;
  const signatures = [];
  for (let i = 0; i < n; i++) { if (o + 64 > bytes.length) throw new Error("truncated signatures"); signatures.push(bytes.slice(o, o + 64)); o += 64; }
  return { signatures, message: bytes.slice(o) };
}

/**
 * Read a message. → { version: "legacy" | 0, header, staticKeys, recentBlockhash, instructions: [{ programIndex, accounts: number[], data }], lookups: [{ table, writable, readonly }], size }
 * Throws on anything malformed. With `exact` (default) trailing bytes are an error.
 */
export function parseMessage(bytes, { exact = true } = {}) {
  bytes = Uint8Array.from(bytes);
  let o = 0;
  const need = (n) => { if (o + n > bytes.length) throw new Error("truncated message"); };
  let version = "legacy";
  need(1);
  if (bytes[0] & 0x80) { version = bytes[0] & 0x7f; o = 1; if (version !== 0) throw new Error("unsupported message version " + version); }
  need(3);
  const header = [bytes[o], bytes[o + 1], bytes[o + 2]]; o += 3;
  let [nKeys, s] = decodeLen(bytes, o); o += s;
  need(nKeys * 32);
  const staticKeys = [];
  for (let i = 0; i < nKeys; i++) { staticKeys.push(b58(bytes.subarray(o, o + 32))); o += 32; }
  need(32);
  const recentBlockhash = b58(bytes.subarray(o, o + 32)); o += 32;
  let nIx; [nIx, s] = decodeLen(bytes, o); o += s;
  const instructions = [];
  for (let i = 0; i < nIx; i++) {
    need(1);
    const programIndex = bytes[o++];
    let nAcc; [nAcc, s] = decodeLen(bytes, o); o += s;
    need(nAcc);
    const accounts = [...bytes.subarray(o, o + nAcc)]; o += nAcc;
    let nData; [nData, s] = decodeLen(bytes, o); o += s;
    need(nData);
    const data = bytes.slice(o, o + nData); o += nData;
    instructions.push({ programIndex, accounts, data });
  }
  const lookups = [];
  if (version === 0) {
    let nL; [nL, s] = decodeLen(bytes, o); o += s;
    for (let i = 0; i < nL; i++) {
      need(32);
      const table = b58(bytes.subarray(o, o + 32)); o += 32;
      let nw; [nw, s] = decodeLen(bytes, o); o += s; need(nw);
      const writable = [...bytes.subarray(o, o + nw)]; o += nw;
      let nr; [nr, s] = decodeLen(bytes, o); o += s; need(nr);
      const readonly = [...bytes.subarray(o, o + nr)]; o += nr;
      lookups.push({ table, writable, readonly });
    }
  }
  if (exact && o !== bytes.length) throw new Error("trailing bytes after the message");
  const [nSig, nRoSig, nRoUnsig] = header;
  if (nSig === 0 || nSig > nKeys || nRoSig >= nSig || nRoUnsig > nKeys - nSig) throw new Error("bad message header");
  return { version, header, staticKeys, recentBlockhash, instructions, lookups, size: o };
}

/**
 * Every account of a parsed message in index order: static keys, then the
 * writable and the read-only addresses loaded from lookup tables.
 * `tables` maps table address → array of addresses (from the chain).
 */
export function resolveAccounts(msg, tables = new Map()) {
  const w = [], r = [];
  for (const l of msg.lookups) {
    const list = tables.get(l.table);
    if (!list) throw new Error("lookup table not resolved: " + l.table);
    for (const i of l.writable) { if (i >= list.length) throw new Error("lookup index out of range"); w.push(list[i]); }
    for (const i of l.readonly) { if (i >= list.length) throw new Error("lookup index out of range"); r.push(list[i]); }
  }
  const keys = [...msg.staticKeys, ...w, ...r];
  const nStatic = msg.staticKeys.length;
  const [nSig, nRoSig, nRoUnsig] = msg.header;
  const writable = keys.map((_, i) => {
    if (i < nSig) return i < nSig - nRoSig;
    if (i < nStatic) return i < nStatic - nRoUnsig;
    return i < nStatic + w.length;
  });
  for (const ix of msg.instructions) {
    if (ix.programIndex >= keys.length || ix.accounts.some((a) => a >= keys.length)) throw new Error("instruction points past the account list");
    if (ix.programIndex >= nStatic) throw new Error("a program id cannot come from a lookup table");
  }
  return { keys, writable, signers: msg.staticKeys.slice(0, nSig) };
}

/** Parse the on-chain data of an address lookup table account (56-byte header, then 32-byte addresses). */
export function parseLookupTable(data) {
  data = Uint8Array.from(data);
  if (data.length < 56 || (data.length - 56) % 32 !== 0) throw new Error("not a lookup table");
  if (readU32(data, 0) !== 1) throw new Error("lookup table not initialised");
  const out = [];
  for (let o = 56; o < data.length; o += 32) out.push(b58(data.subarray(o, o + 32)));
  return out;
}

/** Put `sig` at the signer slot of `address`. Throws when the address does not sign this message. */
export function placeSignature(signatures, msg, address, sig) {
  const i = msg.staticKeys.slice(0, msg.header[0]).indexOf(address);
  if (i < 0) throw new Error("that wallet does not sign this transaction");
  signatures[i] = sig;
}

export const toBase64 = (bytes) => Buffer.from(bytes).toString("base64");
export const fromBase64 = (s) => new Uint8Array(Buffer.from(String(s), "base64"));
export const lamports = (sol) => Math.round(Number(sol) * LAMPORTS);
export const sol = (lam) => Number(lam) / LAMPORTS;
