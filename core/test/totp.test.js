/**
 * The authenticator: RFC 6238 SHA-1 vectors, one use per code, the lock after
 * five wrong codes (with an injected clock), and the secret staying in the
 * Keychain stand-in only.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { hotp, totp, base32Encode, base32Decode, createTotp, normalizeCode, LOCK_MS } from "../src/remote/totp.js";

const RFC_SECRET = Buffer.from("12345678901234567890", "ascii");

test("totp: RFC 6238 SHA-1 test vectors (8 digits and the 6-digit tails)", () => {
  const vectors = [[59, "94287082"], [1111111109, "07081804"], [1111111111, "14050471"], [1234567890, "89005924"], [2000000000, "69279037"], [20000000000, "65353130"]];
  for (const [sec, want] of vectors) {
    assert.equal(totp(RFC_SECRET, sec * 1000, 8), want, `t=${sec}`);
    assert.equal(totp(RFC_SECRET, sec * 1000), want.slice(2), `t=${sec} six digits`);
  }
  // RFC 4226 appendix D, HOTP counters 0 and 9
  assert.equal(hotp(RFC_SECRET, 0), "755224");
  assert.equal(hotp(RFC_SECRET, 9), "520489");
});

test("totp: base32 round trip and code normalising", () => {
  assert.equal(base32Encode(RFC_SECRET), "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  assert.deepEqual(base32Decode("gezd gnbv gy3t qojq gezd gnbv gy3t qojq"), RFC_SECRET);
  assert.equal(normalizeCode("123 456"), "123456");
  assert.equal(normalizeCode("12345"), null);
  assert.equal(normalizeCode("12a456"), null);
});

function harness(t0 = 1_800_000_000_000) {
  const store = new Map(), kv = new Map();
  const keys = {
    getSecret: async (n) => store.get(n) || null,
    setSecret: async (n, v) => { store.set(n, v); return true; },
    deleteSecret: async (n) => store.delete(n),
  };
  const state = { get: (k) => kv.get(k), set: (k, v) => kv.set(k, String(v)), del: (k) => kv.delete(k) };
  const clock = { t: t0 };
  const T = createTotp({ keys, state, now: () => clock.t });
  return { T, store, kv, clock, code: (dt = 0) => totp(base32Decode(store.get("totp")), clock.t + dt) };
}

async function enrolled() {
  const h = harness();
  const { secret, uri } = h.T.enrollStart();
  assert.match(uri, /^otpauth:\/\/totp\/Aether%3AAether\?secret=[A-Z2-7]{32}&issuer=Aether&algorithm=SHA1&digits=6&period=30$/);
  assert.equal(h.T.status().pending, true);
  assert.equal(h.store.has("totp"), false, "nothing stored before the first code");
  const r = await h.T.enrollConfirm(totp(base32Decode(secret), h.clock.t));
  assert.deepEqual(r, { ok: true });
  assert.equal(h.store.get("totp"), secret, "the secret is in the Keychain stand-in");
  for (const v of h.kv.values()) assert.ok(!v.includes(secret), "no secret in the state table");
  h.clock.t += 30_000; // next step, so the confirming code is behind us
  return h;
}

test("totp: enrolment needs a right code from the new secret; status never shows it", async () => {
  const h = harness();
  h.T.enrollStart();
  assert.equal((await h.T.enrollConfirm("000000")).ok, false);
  assert.equal(h.T.enrolled(), false);
  const h2 = await enrolled();
  assert.equal(h2.T.enrolled(), true);
  const st = h2.T.status();
  assert.deepEqual(Object.keys(st).sort(), ["enrolled", "enrolledAt", "pending"]);
  assert.throws(() => h2.T.enrollStart(), /already/);
});

test("totp: a code works once, drift of one step either way", async () => {
  const h = await enrolled();
  const c = h.code();
  assert.deepEqual(h.T.verify(c), { ok: true });
  assert.deepEqual(h.T.verify(c), { ok: false, reason: "used" });
  h.clock.t += 30_000;
  assert.deepEqual(h.T.verify(h.code(-30_000)), { ok: false, reason: "used" }, "the previous step is spent");
  assert.deepEqual(h.T.verify(h.code(30_000)), { ok: true }, "one step ahead is fine");
  h.clock.t += 120_000;
  assert.equal(h.T.verify(h.code(-90_000)).ok, false, "three steps old is too old");
});

test("totp: five wrong codes lock for 5 minutes; the sixth is refused even if right; the lock clears", async () => {
  const h = await enrolled();
  const wrong = (c) => String((Number(c) + 1) % 1_000_000).padStart(6, "0");
  for (let i = 0; i < 5; i++) assert.deepEqual(h.T.verify(wrong(h.code())), { ok: false, reason: "bad" }, `wrong ${i + 1}`);
  assert.equal(h.T.locked(), true);
  assert.deepEqual(h.T.verify(h.code()), { ok: false, reason: "locked" }, "the right code is refused while locked");
  h.clock.t += LOCK_MS - 1000;
  assert.deepEqual(h.T.verify(h.code()), { ok: false, reason: "locked" });
  h.clock.t += 2000;
  assert.deepEqual(h.T.verify(h.code()), { ok: true }, "after 5 minutes the right code works");
  // one wrong code no longer locks
  h.clock.t += 30_000;
  assert.equal(h.T.verify("000000").ok, false);
  assert.deepEqual(h.T.verify(h.code()), { ok: true });
});

test("totp: disabling needs a current code and removes the secret", async () => {
  const h = await enrolled();
  assert.equal((await h.T.disable("000000")).ok, false);
  assert.equal(h.T.enrolled(), true);
  assert.deepEqual(await h.T.disable(h.code()), { ok: true });
  assert.equal(h.T.enrolled(), false);
  assert.equal(h.store.has("totp"), false);
  assert.deepEqual(h.T.verify("123456"), { ok: false, reason: "not_enrolled" });
});

test("totp: a restart reads the secret back and remembers the last used step", async () => {
  const h = await enrolled();
  const c = h.code();
  assert.equal(h.T.verify(c).ok, true);
  const keys = { getSecret: async (n) => h.store.get(n) || null, setSecret: async () => true, deleteSecret: async () => true };
  const state = { get: (k) => h.kv.get(k), set: (k, v) => h.kv.set(k, String(v)), del: (k) => h.kv.delete(k) };
  const T2 = createTotp({ keys, state, now: () => h.clock.t });
  await T2.init();
  assert.equal(T2.enrolled(), true);
  assert.deepEqual(T2.verify(c), { ok: false, reason: "used" });
});
