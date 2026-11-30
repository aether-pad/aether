/**
 * signer.js — the only code that touches the recovery phrase.
 *
 * The phrase lives in the macOS Keychain (secret "master_seed"). It is read
 * when a key is needed, the key is derived, used and dropped. Nothing here is
 * exported through ctx.services: the vault module and the seed bundle route
 * (core/src/cook/seed) reach it through `internalsFor(ctx)`, a module-private
 * import between files of this project.
 */
import { newMnemonic, isMnemonic, mnemonicToSeed, walletKey, signBytes, freshKeypair } from "./seed.js";
import { evmWalletKey } from "../chain/evm-key.js";

const registry = new WeakMap(); // ctx → vault internals
export const internalsFor = (ctx) => registry.get(ctx) || null;
export const setInternals = (ctx, v) => registry.set(ctx, v);

export class SeedError extends Error {}

export function createSigner(keys) {
  async function phrase() {
    const p = await keys.getSecret("master_seed");
    if (!p) throw new SeedError("The recovery phrase is not in the Keychain.");
    if (!isMnemonic(p)) throw new SeedError("The recovery phrase in the Keychain is not valid.");
    return p;
  }

  /**
   * Make sure a phrase exists. Never replaces one: when `known` (a vault
   * address is on record) and the Keychain gives nothing back, this reports
   * the problem instead of making a new phrase.
   * → { created: boolean, vault: address }
   */
  async function ensure({ known = null } = {}) {
    let p = await keys.getSecret("master_seed");
    let created = false;
    if (!p) {
      if (known) throw new SeedError("The recovery phrase could not be read from the Keychain. The wallets stay locked until it can be read again.");
      p = newMnemonic();
      // createSecret (when the Keychain module has it) refuses to replace an existing item.
      if (typeof keys.createSecret === "function") await keys.createSecret("master_seed", p);
      else await keys.setSecret("master_seed", p);
      const back = await keys.getSecret("master_seed");
      if (back !== p) throw new SeedError("The new recovery phrase could not be saved in the Keychain.");
      created = true;
    }
    if (!isMnemonic(p)) throw new SeedError("The recovery phrase in the Keychain is not valid. Nothing was changed.");
    const seed = mnemonicToSeed(p);
    try {
      const { address } = walletKey(seed, 0);
      if (known && known !== address) throw new SeedError("The recovery phrase in the Keychain does not match the vault on record. The wallets stay locked.");
      return { created, vault: address };
    } finally { seed.fill(0); }
  }

  /** Public addresses for wallet indexes. */
  async function addresses(indexes) {
    const seed = mnemonicToSeed(await phrase());
    try { return indexes.map((i) => walletKey(seed, i).address); } finally { seed.fill(0); }
  }

  /**
   * Sign one message with several wallets. `who` = [{ index, address }]: the
   * address must be what the index derives to, or nothing is signed.
   * → Map address → 64-byte signature
   */
  async function sign(who, message) {
    const seed = mnemonicToSeed(await phrase());
    try {
      const out = new Map();
      for (const { index, address } of who) {
        const k = walletKey(seed, index);
        if (k.address !== address) throw new SeedError("A wallet on record does not match the recovery phrase. Nothing was signed.");
        out.set(address, signBytes(k.keyObj, message));
      }
      return out;
    } finally { seed.fill(0); }
  }

  /**
   * EVM (BSC) addresses from the same phrase, m/44'/60'/0'/0/i. Only the
   * address leaves this function; the private key is zeroed before it returns.
   */
  async function evmAddresses(indexes = [0]) {
    const seed = mnemonicToSeed(await phrase());
    try {
      return indexes.map((i) => { const k = evmWalletKey(seed, i); const a = k.address; k.priv.fill(0); return a; });
    } finally { seed.fill(0); }
  }

  /** The words, for the Mac-only backup screen. */
  async function reveal() { return (await phrase()).trim().split(/\s+/); }

  return { ensure, addresses, evmAddresses, sign, reveal, freshKeypair };
}
