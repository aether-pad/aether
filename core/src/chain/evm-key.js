/**
 * evm-key.js — EVM (BSC) keys from the vault's recovery phrase. Pure, no I/O.
 *
 *   BIP39 seed → BIP32 secp256k1 → m/44'/60'/0'/0/i   (the path MetaMask and
 *   most EVM wallets use, so the same 12 words open the same BSC address there)
 *
 * The address is keccak256(uncompressed public key without the 04 prefix),
 * last 20 bytes, shown with the EIP-55 checksum. Private keys are made when
 * needed and the caller drops them; nothing here keeps state or logs.
 */
import { createHmac } from "node:crypto";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";

const N = secp256k1.Point.CURVE().n;
const HARD = 0x80000000;
const hex = (b) => Buffer.from(b).toString("hex");
const toBig = (b) => BigInt("0x" + (hex(b) || "0"));
const to32 = (x) => Buffer.from(x.toString(16).padStart(64, "0"), "hex");

export const evmPath = (i = 0) => [44 + HARD, 60 + HARD, 0 + HARD, 0, i];

/** BIP32 master node. */
export function bip32Master(seed) {
  const I = createHmac("sha512", "Bitcoin seed").update(seed).digest();
  const key = I.subarray(0, 32);
  const k = toBig(key);
  if (k === 0n || k >= N) throw new Error("bad master key");
  return { key: Buffer.from(key), chain: Buffer.from(I.subarray(32)) };
}

/** One private child step (hardened when index ≥ 2^31). */
export function bip32Child({ key, chain }, index) {
  if (!Number.isInteger(index) || index < 0 || index > 0xffffffff) throw new Error("bad derivation index");
  const data = Buffer.alloc(37);
  if (index >= HARD) { data[0] = 0; Buffer.from(key).copy(data, 1); }
  else Buffer.from(secp256k1.getPublicKey(key, true)).copy(data, 0);
  data.writeUInt32BE(index >>> 0, 33);
  const I = createHmac("sha512", chain).update(data).digest();
  data.fill(0);
  const il = toBig(I.subarray(0, 32));
  if (il >= N) throw new Error("invalid child, use the next index");
  const child = (il + toBig(key)) % N;
  if (child === 0n) throw new Error("invalid child, use the next index");
  return { key: to32(child), chain: Buffer.from(I.subarray(32)) };
}

export function bip32Derive(seed, path) {
  let node = bip32Master(seed);
  for (const i of path) { const next = bip32Child(node, i); node.key.fill(0); node = next; }
  return node;
}

/** EIP-55 checksummed form of a 0x address. */
export function checksum(addr) {
  const a = String(addr).toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{40}$/.test(a)) throw new Error("not an EVM address");
  const h = hex(keccak_256(new TextEncoder().encode(a)));
  let out = "0x";
  for (let i = 0; i < 40; i++) out += parseInt(h[i], 16) >= 8 ? a[i].toUpperCase() : a[i];
  return out;
}

export const isEvmAddress = (a) => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);

/** 0x address of a 32-byte private key. */
export function addressOf(priv32) {
  const pub = secp256k1.getPublicKey(priv32, false); // 65 bytes, 04 || X || Y
  return checksum("0x" + hex(keccak_256(pub.subarray(1))).slice(-40));
}

/** { address, priv } for wallet i. The caller must zero `priv` when done. */
export function evmWalletKey(seed, i = 0) {
  const node = bip32Derive(seed, evmPath(i));
  node.chain.fill(0);
  return { address: addressOf(node.key), priv: node.key };
}
