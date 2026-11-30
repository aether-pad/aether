/**
 * keychain.js — secrets live in the macOS login Keychain (service "aether.<name>",
 * account "aether"), never in files or the database. Items the app saved under an
 * earlier name (service "attention.<name>" / account "attention", and before that
 * "trencher.<name>" / "trencher") are copied across the first time each one is read;
 * the old item is left in place, untouched, as a backup.
 *
 * Writes go through `security -i` on stdin so a secret never appears in a
 * process argument list. Values are cached in memory for a short time so the
 * hot path does not spawn a process per call.
 *
 * Tests: AETHER_KEYCHAIN=memory uses an in-process map seeded from AETHER_KEY_<NAME>.
 */
import { execFile, spawn } from "node:child_process";
import { findKey } from "./hooks.js";

const SECURITY = "/usr/bin/security";
const ACCOUNT = "aether";
const SERVICE = "aether.";
/** Earlier names, newest first. Read only; an item is deleted from them only when the owner deletes that key. */
const OLD = [{ account: "attention", service: "attention." }, { account: "trencher", service: "trencher." }];
async function findOld(name, value = true) {
  for (const o of OLD) {
    const v = await run(["find-generic-password", "-a", o.account, "-s", o.service + name, ...(value ? ["-w"] : [])]);
    if (value ? v : v !== null) return value ? v : true;
  }
  return null;
}
const TTL_MS = 60_000;

export const KEY_NAMES = [
  "anthropic", // Anthropic API key
  "gmgn", // market data API key (read + quote)
  "gmgn_private", // Market data Ed25519 private key (signs live swaps)
  "x_bearer", // X API bearer token
  "xai", // xAI key (Grok x_search), optional
  "telegram", // Telegram bot token
  "rpc_url", // Solana RPC websocket/http URL with key, optional
  "bsc_rpc_url", // BSC JSON-RPC https (or wss) URL with key, optional
  "elysium_rpc_url", // Elysium JSON-RPC https URL with key, optional (used after the public nodes)
  "pumpportal", // PumpPortal API key, optional
  "elevenlabs", // optional cloud TTS
  "openrouter", // OpenRouter API key: a second model provider, optional
  "pinata", // Pinata JWT: uploads a coin's picture and details for vault-wallet launches, optional
];

/**
 * Secrets the daemon makes for itself. They are never listed, set or deleted
 * through sys.keys.*, and no RPC returns one except the two Mac-only calls
 * that show a backup (vault.seed.reveal) or an enrolment QR (totp.enroll.start).
 */
export const SECRET_NAMES = [
  "master_seed", // BIP39 phrase behind the vault and the bundle wallets (core/src/vault)
  "totp", // authenticator secret for remote actions (core/src/remote/totp.js)
  "remote_identity", // this agent's relay sign-in key and end-to-end key (core/src/remote)
];

const memory = process.env.AETHER_KEYCHAIN === "memory" ? new Map() : null;
if (memory) {
  for (const n of KEY_NAMES) {
    const v = process.env["AETHER_KEY_" + n.toUpperCase()];
    if (v) memory.set(n, v);
  }
}

const cache = new Map(); // name -> { v, at }
const valid = (name) => KEY_NAMES.includes(name) || SECRET_NAMES.includes(name);

export function run(args) {
  return new Promise((resolve) => {
    execFile(SECURITY, args, { timeout: 8000, maxBuffer: 1 << 20 }, (err, stdout) => {
      resolve(err ? null : String(stdout).replace(/\n$/, ""));
    });
  });
}

/** `replace: false` leaves out -U, so the Keychain itself refuses to overwrite an existing item. */
function write(name, value, { replace = true } = {}) {
  const q = (s) => '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
  const cmd = `add-generic-password ${replace ? "-U " : ""}-a ${ACCOUNT} -s ${SERVICE}${name} -l ${q("Aether " + name)} -w ${q(value)}\n`;
  return new Promise((resolve) => {
    const p = spawn(SECURITY, ["-i"], { stdio: ["pipe", "ignore", "ignore"] });
    p.on("error", () => resolve(false));
    p.on("close", (code) => resolve(code === 0));
    p.stdin.end(cmd);
  });
}

export async function getKey(name) {
  if (!valid(name)) return null;
  if (memory) return memory.get(name) || null;
  const c = cache.get(name);
  if (c && Date.now() - c.at < TTL_MS) return c.v;
  let v = await run(["find-generic-password", "-a", ACCOUNT, "-s", SERVICE + name, "-w"]);
  if (!v) {
    // Saved under the app's earlier name: copy it across once (the old item stays as a backup).
    const old = await findOld(name);
    if (old) { v = old; await write(name, old, { replace: false }).catch(() => {}); }
  }
  if (!v) {
    // A hook of a private checkout may know another place the key is kept: copy it across once.
    const old = await findKey(name);
    if (old) { v = old; write(name, old).catch(() => {}); }
  }
  // A missing internal secret is never remembered: a Keychain that was locked for a moment
  // must not read as "there is no recovery phrase" for the next minute.
  if (v || !SECRET_NAMES.includes(name)) cache.set(name, { v: v || null, at: Date.now() });
  return v || null;
}

export async function hasKey(name) {
  return !!(await getKey(name));
}

export async function setKey(name, value) {
  if (!valid(name)) throw new Error("unknown key name: " + name);
  value = String(value || "").trim();
  if (!value || value.length > 8192 || /[\0\r\n]/.test(value)) throw new Error("invalid key value");
  if (memory) { memory.set(name, value); return true; }
  const ok = await write(name, value);
  cache.delete(name);
  if (!ok || (await getKey(name)) !== value) throw new Error("keychain write failed");
  return true;
}

export async function deleteKey(name) {
  if (!valid(name)) return false;
  if (memory) return memory.delete(name);
  await run(["delete-generic-password", "-a", ACCOUNT, "-s", SERVICE + name]);
  for (const o of OLD) await run(["delete-generic-password", "-a", o.account, "-s", o.service + name]); // or it would be copied back on the next read
  cache.delete(name);
  return true;
}

/** Which keys are present. Never returns values. */
export async function keyStatus() {
  const out = {};
  for (const n of KEY_NAMES) out[n] = await hasKey(n);
  return out;
}

/** Internal secrets (SECRET_NAMES). Same storage and rules as keys; kept apart so no key screen can touch them. */
const secret = (name) => { if (!SECRET_NAMES.includes(name)) throw new Error("unknown secret name: " + name); return name; };
export const getSecret = (name) => getKey(secret(name));
export const hasSecret = (name) => hasKey(secret(name));
export const setSecret = (name, value) => setKey(secret(name), value);
export const deleteSecret = (name) => deleteKey(secret(name));

/**
 * Stores an internal secret only when none exists yet. Unlike setSecret it can
 * never replace one: the Keychain refuses the write when the item is already
 * there, even if an earlier read of it failed. The vault uses this for the
 * recovery phrase.
 */
export async function createSecret(name, value) {
  secret(name);
  value = String(value || "").trim();
  if (!value || value.length > 8192 || /[\0\r\n]/.test(value)) throw new Error("invalid secret value");
  if (memory) {
    if (memory.has(name)) throw new Error("secret exists");
    memory.set(name, value);
    return true;
  }
  // One saved under the app's earlier name counts as existing too, even when it could not be read just now.
  if ((await findOld(name, false)) !== null) throw new Error("secret exists (saved by the previous version)");
  const ok = await write(name, value, { replace: false });
  cache.delete(name);
  if (!ok) throw new Error("keychain write failed (the secret may already exist)");
  if ((await getKey(name)) !== value) throw new Error("keychain write failed");
  return true;
}
