/**
 * pairing.js — linking a phone, the Mac side (docs/REMOTE.md sections 2.1 and 2.3).
 *
 *   remote.pair.start   a code (XXXX-XXXX, 5 minutes, one use); the relay only
 *                       gets its hash
 *   pair.request        a signed-in phone typed it; it has committed to its key
 *   pair.key            we send ours
 *   pair.reveal         it reveals its key; the commit must match; both screens
 *                       now show the same six digits
 *   remote.pair.confirm the owner compares the digits and says yes or no
 *   pair.stored         the relay saved the link; only then the device is ours
 *
 * One request at a time, at most 5 per code. A rejected or finished pairing
 * closes the code. Losing the relay closes it too.
 */
import { createPairCode, pairCodeHash, pairCommit, pairSas, keyId, nonce as newNonce, unb64u } from "./e2e.js";

export const PAIR_TTL_MS = 5 * 60_000;
export const PAIR_MAX_REQUESTS = 5;
const REQUEST_TTL_MS = 2 * 60_000;
const STORE_TIMEOUT_MS = 15_000;

const B64U = /^[A-Za-z0-9_-]+$/;
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
export const cleanLabel = (s, max = 48, fallback = "") => {
  const v = String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, "").replace(/\s+/g, " ").trim();
  return (v.length > max ? v.slice(0, max) : v) || fallback;
};
const okRid = (rid) => typeof rid === "string" && rid.length >= 1 && rid.length <= 64 && /^[\w-]+$/.test(rid);

/** An RpcError-like error the index turns into a plain RPC error. */
const fail = (code, message) => Object.assign(new Error(message), { code });

/**
 * createPairing({ send(frame) → bool, identity(), owner() → {id,label}|null, addDevice(dev), onChange(), now, log })
 */
export function createPairing(o) {
  const now = o.now || Date.now;
  let win = null; // { code, expiresAt, requests, req, timer }

  function end(why) {
    if (!win) return;
    clearTimeout(win.timer);
    if (win.req?.storing) win.req.storing.reject(fail("E_UPSTREAM", why || "Pairing was stopped."));
    win = null;
    o.send({ t: "pair.close" });
    o.onChange();
  }

  async function start() {
    const id = o.identity();
    if (!id || !o.online()) throw fail("E_NOT_READY", "The Mac is not connected to the relay yet. Turn the phone link on and wait until it says online.");
    if (win) end();
    const code = createPairCode();
    const expiresAt = now() + PAIR_TTL_MS;
    const codeHash = await pairCodeHash(code);
    if (!o.send({ t: "pair.open", codeHash, expiresAt })) throw fail("E_NOT_READY", "The relay connection dropped. Try again.");
    win = { code, expiresAt, requests: 0, req: null, timer: setTimeout(() => end("The pairing code expired."), PAIR_TTL_MS) };
    win.timer.unref?.();
    o.onChange();
  }

  const refuse = (rid, reason) => o.send({ t: "pair.result", rid, ok: false, reason });

  async function onRequest(f) {
    if (!okRid(f.rid)) return;
    if (!win || now() >= win.expiresAt) return refuse(f.rid, "closed");
    if (win.req && now() - win.req.at < REQUEST_TTL_MS) return refuse(f.rid, "busy");
    const account = isObj(f.account) ? f.account : {};
    const accountId = typeof account.id === "string" && account.id.length <= 128 ? account.id : "";
    if (!accountId || typeof f.commit !== "string" || f.commit.length !== 43 || !B64U.test(f.commit)) return refuse(f.rid, "bad");
    win.requests++;
    const owner = o.owner();
    if (owner && owner.id !== accountId) { refuse(f.rid, "owned"); if (win.requests >= PAIR_MAX_REQUESTS) end("Too many tries. Start pairing again."); return; }
    if (win.requests > PAIR_MAX_REQUESTS) { refuse(f.rid, "limit"); return end("Too many tries. Start pairing again."); }
    const id = o.identity();
    const agentNonce = newNonce();
    win.req = { rid: f.rid, at: now(), accountId, account: cleanLabel(account.label, 80, "your account"), deviceName: cleanLabel(f.deviceName, 48, "Phone"), commit: f.commit, agentNonce, sas: null, devicePub: null, storing: null };
    o.send({ t: "pair.key", rid: f.rid, signPub: id.signPub, dhPub: id.dhPub, nonce: agentNonce });
    o.onChange();
  }

  async function onReveal(f) {
    const r = win?.req;
    if (!r || f.rid !== r.rid || r.sas) return;
    let good = typeof f.devicePub === "string" && f.devicePub.length === 87 && B64U.test(f.devicePub) && typeof f.nonce === "string" && f.nonce.length >= 16 && f.nonce.length <= 64 && B64U.test(f.nonce);
    if (good) {
      try {
        const raw = unb64u(f.devicePub);
        good = raw.length === 65 && raw[0] === 4
          && (await pairCommit(f.devicePub, f.nonce)) === r.commit
          && !!(await globalThis.crypto.subtle.importKey("raw", raw, { name: "ECDH", namedCurve: "P-256" }, false, []));
      } catch { good = false; }
    }
    if (!good) {
      refuse(r.rid, "bad");
      win.req = null;
      if (win.requests >= PAIR_MAX_REQUESTS) return end("Too many tries. Start pairing again.");
      return o.onChange();
    }
    const id = o.identity();
    r.devicePub = f.devicePub;
    r.deviceId = await keyId(f.devicePub);
    r.sas = await pairSas({ agentDhPub: id.dhPub, agentSignPub: id.signPub, devicePub: f.devicePub, agentNonce: r.agentNonce, deviceNonce: f.nonce });
    o.onChange();
  }

  /** The owner's answer. Resolves when the relay has stored the link (or rejects). */
  async function confirm(rid, allow) {
    const r = win?.req;
    if (!r || r.rid !== rid || !r.sas) throw fail("E_NOT_FOUND", "There is no phone waiting to be paired.");
    if (r.storing) throw fail("E_BUSY", "This pairing is already being saved.");
    if (!allow) { refuse(r.rid, "rejected"); end(); return { ok: false }; }
    const done = new Promise((resolve, reject) => { r.storing = { resolve, reject }; });
    const timer = setTimeout(() => { if (win?.req === r) { r.storing.reject(fail("E_UPSTREAM", "The relay did not answer. Start pairing again.")); r.storing = null; end(); } }, STORE_TIMEOUT_MS);
    timer.unref?.();
    if (!o.send({ t: "pair.result", rid: r.rid, ok: true, deviceId: r.deviceId })) { clearTimeout(timer); r.storing = null; end(); throw fail("E_NOT_READY", "The relay connection dropped. Start pairing again."); }
    try { return await done; } finally { clearTimeout(timer); }
  }

  function onStored(f) {
    const r = win?.req;
    if (!r || f.rid !== r.rid || !r.storing) return;
    const storing = r.storing; r.storing = null;
    if (f.ok === true) {
      o.addDevice({ id: r.deviceId, pub: r.devicePub, name: r.deviceName, account: r.account, accountId: r.accountId });
      end();
      storing.resolve({ ok: true, deviceId: r.deviceId });
      return;
    }
    const code = typeof f.code === "string" ? f.code : "";
    const msg = code === "E_LIMIT" ? "That account already has 5 Macs linked. Remove one on your phone first."
      : code === "E_OWNED" ? "This Mac is linked to another account. Unpair it on the Mac first."
      : "The relay could not save the link. Start pairing again.";
    end();
    storing.reject(fail(code === "E_LIMIT" ? "E_LIMIT" : code === "E_OWNED" ? "E_FORBIDDEN" : "E_UPSTREAM", msg));
  }

  return {
    start, confirm, cancel: () => end(), lost: () => { if (win) { const w = win; win = null; clearTimeout(w.timer); w.req?.storing?.reject(fail("E_UPSTREAM", "The relay connection dropped. Start pairing again.")); o.onChange(); } },
    frame(f) {
      if (f.t === "pair.request") return onRequest(f);
      if (f.t === "pair.reveal") return onReveal(f);
      if (f.t === "pair.stored") return onStored(f);
      if (f.t === "pair.opened") return; // nothing to do
    },
    /** For remote.status (Mac only). */
    view() {
      if (!win) return undefined;
      const r = win.req;
      return { code: win.code, expiresAt: win.expiresAt, ...(r?.sas ? { request: { id: r.rid, account: r.account, deviceName: r.deviceName, sas: r.sas } } : {}) };
    },
    get open() { return !!win; },
  };
}
