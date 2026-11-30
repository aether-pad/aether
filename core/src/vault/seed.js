/**
 * seed.js — the recovery phrase and the keys it makes. Pure functions, no I/O.
 *
 *   BIP39 (English, 12 words)  →  64-byte seed (PBKDF2-HMAC-SHA512, 2048 rounds)
 *   SLIP-0010 ed25519          →  m/44'/501'/i'/0'   (what Phantom uses)
 *   i = 0 is the vault, 1 and up are bundle wallets.
 *
 * Every derivation is hardened (SLIP-0010 allows nothing else for ed25519).
 * Private keys are made when a signature is needed and dropped after; nothing
 * here keeps state.
 */
import { createHmac, createPrivateKey, createPublicKey, pbkdf2Sync, sign as edSign, verify as edVerify, generateKeyPairSync } from "node:crypto";
import { generateMnemonic as genMnemonic, validateMnemonic as valMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { base58 } from "@scure/base";

export const HARDENED = 0x80000000;
const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex"); // RFC 8410 private key prefix
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex"); // RFC 8410 public key prefix

export const newMnemonic = () => genMnemonic(wordlist, 128); // 12 words
export const isMnemonic = (m) => typeof m === "string" && valMnemonic(m.trim(), wordlist);
export const words = (m) => m.trim().split(/\s+/);
export const WORDLIST = wordlist;

/** BIP39 seed, empty passphrase. node:crypto PBKDF2 is the same function @scure/bip39 implements (tested). */
export function mnemonicToSeed(mnemonic) {
  const m = Buffer.from(mnemonic.trim().normalize("NFKD"), "utf8");
  return pbkdf2Sync(m, Buffer.from("mnemonic", "utf8"), 2048, 64, "sha512");
}

/** SLIP-0010 master key for ed25519. → { key: 32 bytes, chain: 32 bytes } */
export function slip10Master(seed) {
  const I = createHmac("sha512", "ed25519 seed").update(seed).digest();
  return { key: I.subarray(0, 32), chain: I.subarray(32) };
}

/** One hardened child step. `index` is the raw index without the hardened bit. */
export function slip10Child({ key, chain }, index) {
  if (!Number.isInteger(index) || index < 0 || index >= HARDENED) throw new Error("bad derivation index");
  const data = Buffer.alloc(37);
  data[0] = 0;
  Buffer.from(key).copy(data, 1);
  data.writeUInt32BE((index + HARDENED) >>> 0, 33);
  const I = createHmac("sha512", chain).update(data).digest();
  data.fill(0);
  return { key: I.subarray(0, 32), chain: I.subarray(32) };
}

/** Path of hardened indices, e.g. [44, 501, 3, 0]. */
export function slip10Derive(seed, path) {
  let node = slip10Master(seed);
  for (const i of path) node = slip10Child(node, i);
  return node;
}

export const solanaPath = (i) => [44, 501, i, 0];

/** ed25519 key object from a 32-byte private seed. */
export function privateKeyObject(priv32) {
  return createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, Buffer.from(priv32)]), format: "der", type: "pkcs8" });
}

export function publicKeyBytes(privKeyObj) {
  const der = createPublicKey(privKeyObj).export({ format: "der", type: "spki" });
  return new Uint8Array(der.subarray(der.length - 32));
}

export const signBytes = (privKeyObj, msg) => new Uint8Array(edSign(null, Buffer.from(msg), privKeyObj));

export function verifyBytes(pub32, msg, sig) {
  const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(pub32)]), format: "der", type: "spki" });
  return edVerify(null, Buffer.from(msg), key, Buffer.from(sig));
}

/** Key for wallet `i` from a 64-byte BIP39 seed: → { address, keyObj } */
export function walletKey(seed64, i) {
  const node = slip10Derive(seed64, solanaPath(i));
  const keyObj = privateKeyObject(node.key);
  node.key.fill(0); node.chain.fill(0);
  return { address: base58.encode(publicKeyBytes(keyObj)), keyObj };
}

/** A fresh random keypair (the mint of a new coin). The secret stays inside the returned closure. */
export function freshKeypair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ format: "der", type: "spki" });
  const pub = new Uint8Array(der.subarray(der.length - 32));
  let key = privateKey;
  return {
    address: base58.encode(pub),
    sign(msg) { if (!key) throw new Error("this key was already dropped"); return signBytes(key, msg); },
    drop() { key = null; },
  };
}
