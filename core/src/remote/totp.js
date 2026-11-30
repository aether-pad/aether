/**
 * totp.js — the authenticator (RFC 6238 / RFC 4226): SHA-1, 6 digits, 30 second
 * steps, a 20-byte secret, one step of clock drift either way.
 *
 * Rules (docs/REMOTE.md section 5):
 *   - enrolment is Mac only: enrollStart() hands the secret out once, it stays
 *     pending in memory until a code from the new authenticator confirms it;
 *   - the confirmed secret lives only in the Keychain (`aether.totp`) and in
 *     this process's memory, never in a file, the database, a log or an event;
 *   - a code is accepted once: a step at or below the last accepted one is "used";
 *   - five wrong codes in a row lock code entry for five minutes. While locked
 *     every code is refused, the right one too.
 *
 * Nothing here prints or returns a code or the secret, except enrollStart().
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const STEP_SEC = 30;
export const DIGITS = 6;
export const MAX_FAILS = 5;
export const LOCK_MS = 5 * 60_000;
export const PENDING_MS = 10 * 60_000;

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(bytes) {
  let bits = 0, value = 0, out = "";
  for (const b of bytes) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(str) {
  const s = String(str || "").toUpperCase().replace(/[\s=-]/g, "");
  let bits = 0, value = 0; const out = [];
  for (const ch of s) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error("bad base32");
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

/** RFC 4226 HOTP. `secret` is raw bytes. */
export function hotp(secret, counter, digits = DIGITS) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac("sha1", secret).update(msg).digest();
  const o = h[h.length - 1] & 0x0f;
  const bin = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(bin % 10 ** digits).padStart(digits, "0");
}

export const stepAt = (ms) => Math.floor(ms / 1000 / STEP_SEC);
/** RFC 6238 TOTP at a time in milliseconds. */
export const totp = (secret, ms, digits = DIGITS) => hotp(secret, stepAt(ms), digits);

/** "123 456", "123-456" → "123456"; anything that is not six digits → null. */
export function normalizeCode(code) {
  const s = String(code ?? "").replace(/[\s-]/g, "");
  return /^\d{6}$/.test(s) ? s : null;
}

const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * createTotp({ keys, state, now, label })
 *   keys   ctx.keys (getSecret/setSecret/deleteSecret)
 *   state  { get(k), set(k, v), del(k) } for non-secret bookkeeping (enrolled at, last used step)
 *   now    clock in ms (tests inject one)
 * → { init, enrolled, status, verify, enrollStart, enrollConfirm, disable, locked }
 */
export function createTotp({ keys, state, now = Date.now, label = () => "Aether" }) {
  let secret = null; // Buffer, the enrolled secret
  let pending = null; // { bytes, until }
  let fails = 0, lockedUntil = 0;

  const lastStep = () => { const v = Number(state.get("totp_last_step")); return Number.isSafeInteger(v) ? v : -1; };

  async function init() {
    // Only touch the Keychain when an authenticator was ever enrolled.
    if (!state.get("totp_enrolled_at")) { secret = null; return; }
    const v = await keys.getSecret("totp").catch(() => null);
    try { secret = v ? base32Decode(v) : null; } catch { secret = null; }
    if (!secret || secret.length < 10) { secret = null; }
  }

  /** Shared by unlocks and enrolment: one lock for every way a code is typed. */
  function attempt(bytes, code, last) {
    const t = now();
    if (lockedUntil) {
      if (t < lockedUntil) return { ok: false, reason: "locked" };
      lockedUntil = 0; fails = 0;
    }
    const c = normalizeCode(code);
    const cur = stepAt(t);
    let hit = null;
    if (c) for (const s of [cur - 1, cur, cur + 1]) if (same(hotp(bytes, s), c)) hit = s;
    if (hit === null) {
      fails++;
      if (fails >= MAX_FAILS) lockedUntil = t + LOCK_MS;
      return { ok: false, reason: "bad" };
    }
    if (hit <= last) return { ok: false, reason: "used" };
    fails = 0;
    return { ok: true, step: hit };
  }

  return {
    init,
    enrolled: () => !!secret,
    locked: () => !!lockedUntil && now() < lockedUntil,
    status() {
      const at = Number(state.get("totp_enrolled_at")) || undefined;
      return { enrolled: !!secret, ...(secret && at ? { enrolledAt: at } : {}), pending: !!pending && now() < pending.until };
    },

    /** Check a code against the enrolled secret and use it up. → { ok, reason? } */
    verify(code) {
      if (!secret) return { ok: false, reason: "not_enrolled" };
      const r = attempt(secret, code, lastStep());
      if (!r.ok) return r;
      state.set("totp_last_step", String(r.step));
      return { ok: true };
    },

    /** Mac only. A fresh secret for the QR code; kept in memory until confirmed. */
    enrollStart() {
      if (secret) { const e = new Error("already enrolled"); e.reason = "enrolled"; throw e; }
      pending = { bytes: randomBytes(20), until: now() + PENDING_MS };
      const b32 = base32Encode(pending.bytes);
      const issuer = "Aether";
      const name = String(label() || "Aether").replace(/[^\w .@-]/g, "").slice(0, 40) || "Aether";
      const uri = `otpauth://totp/${encodeURIComponent(issuer + ":" + name)}?secret=${b32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${STEP_SEC}`;
      return { secret: b32, uri };
    },

    /** Mac only. The first code from the new authenticator turns it on. → { ok, reason? } */
    async enrollConfirm(code) {
      if (secret) return { ok: false, reason: "enrolled" };
      if (!pending || now() >= pending.until) { pending = null; return { ok: false, reason: "no_pending" }; }
      const r = attempt(pending.bytes, code, -1);
      if (!r.ok) return r;
      await keys.setSecret("totp", base32Encode(pending.bytes));
      secret = Buffer.from(pending.bytes);
      pending = null;
      state.set("totp_enrolled_at", String(now()));
      state.set("totp_last_step", String(r.step)); // the confirming code cannot be used again
      return { ok: true };
    },

    /** Mac only, with a current code. → { ok, reason? } */
    async disable(code) {
      if (!secret) return { ok: false, reason: "not_enrolled" };
      const r = attempt(secret, code, lastStep());
      if (!r.ok) return r;
      await keys.deleteSecret("totp");
      secret = null; pending = null;
      state.del("totp_enrolled_at");
      state.del("totp_last_step");
      return { ok: true };
    },
  };
}
