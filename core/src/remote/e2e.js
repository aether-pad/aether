/**
 * e2e.js — pairing and end-to-end encryption between the Mac agent and a
 * paired phone or browser. The relay in the middle only routes sealed frames.
 *
 * WebCrypto only, no imports: this exact file runs in the daemon (Node 24) and
 * in the remote web app. The web app's copy must stay byte-identical
 * (docs/REMOTE.md). Everything binary travels as base64url text.
 *
 *   identity   the agent holds an ECDSA P-256 key (signs the relay's challenge)
 *              and an ECDH P-256 key; a device holds one ECDH P-256 key.
 *   pairing    commit → key → reveal, then both screens show the same six
 *              digits (sas). A relay that swaps keys cannot make them match.
 *   session    static-static ECDH (who you are) + ephemeral ECDH (fresh every
 *              connection) → HKDF → one AES-256-GCM key per direction, with a
 *              counter that must rise on every frame.
 */
const subtle = globalThis.crypto.subtle;
const te = new TextEncoder();
const td = new TextDecoder();
const P256 = { name: "ECDH", namedCurve: "P-256" };
const SIG = { name: "ECDSA", namedCurve: "P-256" };

export const VERSION = 1;

/* ── bytes ── */
export function b64u(bytes) {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function unb64u(str) {
  if (typeof str !== "string" || !/^[A-Za-z0-9_-]*$/.test(str)) throw new Error("bad base64url");
  const s = atob(str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4));
  const u = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
  return u;
}
export function concat(...parts) {
  const arr = parts.map((p) => (typeof p === "string" ? te.encode(p) : p instanceof Uint8Array ? p : new Uint8Array(p)));
  const out = new Uint8Array(arr.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of arr) { out.set(a, o); o += a.length; }
  return out;
}
export const random = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));
export const nonce = () => b64u(random(16));
const sha256 = async (...parts) => new Uint8Array(await subtle.digest("SHA-256", concat(...parts)));

/** Short stable id of a public key: the first 16 bytes of its SHA-256, as 22 base64url characters. */
export async function keyId(pubB64u) { return b64u((await sha256(unb64u(pubB64u))).subarray(0, 16)); }

/* ── identity ── */

/** The agent's keys, as plain JSON for the Keychain: { v, signPub, signJwk, dhPub, dhJwk }. */
export async function createAgentIdentity() {
  const sign = await subtle.generateKey(SIG, true, ["sign", "verify"]);
  const dh = await subtle.generateKey(P256, true, ["deriveBits"]);
  return {
    v: VERSION,
    signPub: b64u(await subtle.exportKey("raw", sign.publicKey)), signJwk: await subtle.exportKey("jwk", sign.privateKey),
    dhPub: b64u(await subtle.exportKey("raw", dh.publicKey)), dhJwk: await subtle.exportKey("jwk", dh.privateKey),
  };
}
/** → { agentId, signPub, dhPub, signKey, dhKey } with private CryptoKeys that cannot be exported again. */
export async function loadAgentIdentity(json) {
  if (!json || json.v !== VERSION) throw new Error("unknown identity version");
  return {
    agentId: await keyId(json.signPub), signPub: json.signPub, dhPub: json.dhPub,
    signKey: await subtle.importKey("jwk", json.signJwk, SIG, false, ["sign"]),
    dhKey: await subtle.importKey("jwk", json.dhJwk, P256, false, ["deriveBits"]),
  };
}
/** A device key pair. The browser keeps the CryptoKeyPair itself in IndexedDB; with extractable=false the private half never leaves it. */
export async function createDeviceKey(extractable = false) {
  const pair = await subtle.generateKey(P256, extractable, ["deriveBits"]);
  const pub = b64u(await subtle.exportKey("raw", pair.publicKey));
  return { pair, pub, deviceId: await keyId(pub) };
}
export async function generateEphemeral() {
  const pair = await subtle.generateKey(P256, false, ["deriveBits"]);
  return { key: pair.privateKey, pub: b64u(await subtle.exportKey("raw", pair.publicKey)) };
}
const importDh = (pubB64u) => subtle.importKey("raw", unb64u(pubB64u), P256, false, []);

/* ── relay sign-in (agent ↔ relay) ── */
const CHALLENGE = "trencher-agent-v1:";
export async function signChallenge(signKey, nonceB64u) {
  return b64u(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signKey, concat(CHALLENGE, unb64u(nonceB64u))));
}
export async function verifyChallenge(signPubB64u, nonceB64u, sigB64u) {
  try {
    const key = await subtle.importKey("raw", unb64u(signPubB64u), SIG, false, ["verify"]);
    return await subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, unb64u(sigB64u), concat(CHALLENGE, unb64u(nonceB64u)));
  } catch { return false; }
}

/* ── pairing ── */

/** A pairing code: 8 characters from an alphabet without look-alikes, shown as XXXX-XXXX (40 bits, 5 minutes, one use). */
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // 31 symbols
export function createPairCode() {
  let out = "";
  while (out.length < 8) { const b = random(1)[0]; if (b < 248) out += ALPHABET[b % 31]; } // 248 = 8 × 31, no modulo bias
  return out.slice(0, 4) + "-" + out.slice(4);
}
export const normalizePairCode = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
/** What the relay stores and compares instead of the code itself. */
export async function pairCodeHash(code) { return b64u(await sha256("trencher-pair-code-v1:", normalizePairCode(code))); }

/** The device commits to its key before it sees the agent's, so neither side (nor the relay) can pick a key to steer the six digits. */
export async function pairCommit(devicePub, deviceNonce) { return b64u(await sha256("trencher-pair-commit-v1:", unb64u(devicePub), unb64u(deviceNonce))); }
/** The six digits both screens show, as "482 913". */
export async function pairSas({ agentDhPub, agentSignPub, devicePub, agentNonce, deviceNonce }) {
  const h = await sha256("trencher-pair-sas-v1:", unb64u(agentSignPub), unb64u(agentDhPub), unb64u(devicePub), unb64u(agentNonce), unb64u(deviceNonce));
  const n = ((h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3]) >>> 0;
  const d = String(n % 1_000_000).padStart(6, "0");
  return d.slice(0, 3) + " " + d.slice(3);
}

/* ── sessions ── */
const MAX_FRAME = 1024 * 1024; // sealed frames above this are refused

async function ecdh(privKey, theirPubB64u) {
  return new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: await importDh(theirPubB64u) }, privKey, 256));
}
function iv(counter) {
  const b = new Uint8Array(12);
  new DataView(b.buffer).setBigUint64(4, BigInt(counter));
  return b;
}

/**
 * Derive the two direction keys of one session.
 *   role            "agent" | "device"
 *   staticKey       my long-term ECDH private key          theirStaticPub   theirs
 *   ephemeralKey    my key for this connection              theirEphemeralPub
 *   agentNonce, deviceNonce, sid   fresh values both sides sent in the open/accept frames
 * → { seal(obj) → {n, c}, open({n, c}) → obj }
 */
export async function createSession({ role, staticKey, theirStaticPub, ephemeralKey, theirEphemeralPub, agentNonce, deviceNonce, sid }) {
  if (role !== "agent" && role !== "device") throw new Error("role");
  const secret = concat(await ecdh(staticKey, theirStaticPub), await ecdh(ephemeralKey, theirEphemeralPub));
  const base = await subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
  const bits = new Uint8Array(await subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: concat(unb64u(deviceNonce), unb64u(agentNonce)), info: te.encode("trencher-e2e-v1:" + sid) }, base, 512));
  const mk = (raw, use) => subtle.importKey("raw", raw, "AES-GCM", false, [use]);
  const d2a = bits.subarray(0, 32), a2d = bits.subarray(32, 64);
  const sendKey = await mk(role === "device" ? d2a : a2d, "encrypt");
  const recvKey = await mk(role === "device" ? a2d : d2a, "decrypt");
  const aad = te.encode(sid);
  let sent = 0, seen = -1;
  return {
    async seal(obj) {
      const plain = te.encode(JSON.stringify(obj));
      if (plain.length > MAX_FRAME) throw new Error("frame too large");
      const n = sent++;
      return { n, c: b64u(await subtle.encrypt({ name: "AES-GCM", iv: iv(n), additionalData: aad }, sendKey, plain)) };
    },
    async open(frame) {
      const n = frame?.n;
      if (!Number.isSafeInteger(n) || n <= seen) throw new Error("replayed or out-of-order frame");
      if (typeof frame.c !== "string" || frame.c.length > MAX_FRAME * 1.4) throw new Error("frame too large");
      const plain = await subtle.decrypt({ name: "AES-GCM", iv: iv(n), additionalData: aad }, recvKey, unb64u(frame.c)); // throws on a wrong key or a changed frame
      seen = n;
      return JSON.parse(td.decode(plain));
    },
  };
}
