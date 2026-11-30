/**
 * sessions.js — end-to-end sessions with paired phones (docs/REMOTE.md section 3).
 *
 * The relay hands us `{t:"c", sid, deviceId, d}`. Everything in it is hostile
 * until a sealed frame opens with the session keys, which only the paired
 * device can make. Rules:
 *   - the device's static key comes from our own list, never from the relay;
 *   - an unknown device is answered with reject "unknown_device";
 *   - a frame that does not open (wrong key, changed, replayed, out of order,
 *     too large) ends the session; so does a frame whose deviceId does not
 *     match the session's;
 *   - at most 4 live sessions, plus at most 4 still waiting for their first
 *     frame (those expire after 60 s, so a relay cannot fill the slots);
 *   - 30 calls a second per session;
 *   - inbound frames are opened one at a time and outbound frames are sealed
 *     and sent one at a time, so counters always rise in order.
 */
import { createSession, generateEphemeral, nonce as newNonce } from "./e2e.js";

export const LIMITS = { sessions: 4, pending: 4, callsPerSec: 30, pendingMs: 60_000, maxC: Math.ceil(1024 * 1024 * 1.4), sendQueue: 256 };
const SID = /^[A-Za-z0-9_-]{8,64}$/;
const DEVICE_ID = /^[A-Za-z0-9_-]{22}$/;
const B64U = /^[A-Za-z0-9_-]+$/;
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * createSessions({ identity(), device(id), enabled(), hello(device), send(frame), call(session, msg), onChange(), onRefused(info), now, log, limits })
 *   device(id) → { id, pub, name } from our own list, or null
 *   call(session, msg) → Promise<reply object without id> (index.js runs the allow-list)
 */
export function createSessions(o) {
  const L = { ...LIMITS, ...(o.limits || {}) };
  const now = o.now || Date.now;
  const map = new Map(); // sid → session

  const live = () => [...map.values()].filter((s) => s.confirmed);
  const waiting = () => [...map.values()].filter((s) => !s.confirmed);
  const reject = (sid, reason) => o.send({ t: "a", sid, d: { k: "reject", reason } });

  function close(s, { tell = true, why } = {}) {
    if (map.get(s.sid) !== s) return;
    map.delete(s.sid);
    s.closed = true;
    clearTimeout(s.timer);
    if (tell) o.send({ t: "a", sid: s.sid, d: { k: "close" } });
    if (why) o.log?.warn?.(`phone session closed: ${why}`);
    o.onChange?.();
  }

  async function onOpen(sid, deviceId, d) {
    if (map.has(sid)) return; // never touch a session that already exists, and do not answer on its id
    const dev = o.device(deviceId);
    if (!dev) { o.onRefused?.({ deviceId, why: "unknown_device" }); return reject(sid, "unknown_device"); }
    if (!o.enabled()) return reject(sid, "disabled");
    if (typeof d.eph !== "string" || d.eph.length > 120 || !B64U.test(d.eph) || typeof d.nonce !== "string" || d.nonce.length < 16 || d.nonce.length > 64 || !B64U.test(d.nonce)) return reject(sid, "bad");
    if (live().length >= L.sessions) return reject(sid, "busy");
    const w = waiting();
    if (w.length >= L.pending) close(w.sort((a, b) => a.openedAt - b.openedAt)[0], { why: "too many sessions waiting" });

    const s = { sid, deviceId, device: dev, confirmed: false, closed: false, openedAt: now(), topics: null, calls: [], inQ: Promise.resolve(), outQ: Promise.resolve(), queued: 0, crypto: null, timer: null };
    map.set(sid, s); // hold the slot while the keys are made
    try {
      const id = o.identity();
      if (!id) throw new Error("no identity");
      const eph = await generateEphemeral();
      const agentNonce = newNonce();
      s.crypto = await createSession({ role: "agent", staticKey: id.dhKey, theirStaticPub: dev.pub, ephemeralKey: eph.key, theirEphemeralPub: d.eph, agentNonce, deviceNonce: d.nonce, sid });
      if (map.get(sid) !== s) return;
      const h0 = o.hello(dev);
      s.helloKey = JSON.stringify(h0);
      const first = await s.crypto.seal({ hello: h0 });
      if (map.get(sid) !== s) return;
      s.timer = setTimeout(() => { if (!s.confirmed) close(s, { why: "no first frame" }); }, L.pendingMs);
      s.timer.unref?.();
      o.send({ t: "a", sid, d: { k: "accept", eph: eph.pub, nonce: agentNonce, n: first.n, c: first.c } });
    } catch {
      if (map.get(sid) === s) map.delete(sid);
      reject(sid, "bad");
    }
  }

  function onSealed(s, d) {
    if (!Number.isSafeInteger(d.n) || d.n < 0 || typeof d.c !== "string" || d.c.length > L.maxC || !B64U.test(d.c)) return close(s, { why: "bad or oversized frame" });
    s.inQ = s.inQ.then(async () => {
      if (s.closed || !s.crypto) return;
      let msg;
      try { msg = await s.crypto.open({ n: d.n, c: d.c }); } catch { return close(s, { why: "a frame did not open" }); }
      if (!s.confirmed) { s.confirmed = true; clearTimeout(s.timer); o.onConfirm?.(s); o.onChange?.(); }
      o.onSeen?.(s);
      handle(s, msg); // not awaited: a slow call must not hold up the next frame
    });
  }

  async function handle(s, msg) {
    if (!isObj(msg)) return;
    const id = msg.id;
    if (!(typeof id === "number" && Number.isFinite(id)) && !(typeof id === "string" && id.length <= 64)) return; // no id, nothing to answer
    const t = now();
    s.calls = s.calls.filter((x) => t - x < 1000);
    if (s.calls.length >= L.callsPerSec) return reply(s, { id, error: { code: "E_LIMIT", message: "Too many requests from your phone. Wait a moment." } });
    s.calls.push(t);
    if (msg.method === "sub") { s.topics = o.cleanTopics(msg.params?.topics); return reply(s, { id, result: { ok: true, topics: s.topics } }); }
    if (msg.method === "unsub") { s.topics = null; return reply(s, { id, result: { ok: true } }); }
    let out;
    try { out = await o.call(s, msg); } catch { out = { error: { code: "E_INTERNAL", message: "Something went wrong on the Mac." } }; }
    reply(s, { id, ...out });
  }

  /** Seal and send in order. Replies are always queued; events are dropped when a phone falls far behind. */
  function sendSealed(s, obj, { event = false } = {}) {
    if (s.closed) return;
    if (event && s.queued >= L.sendQueue) return;
    s.queued++;
    s.outQ = s.outQ.then(async () => {
      s.queued--;
      if (s.closed) return;
      let f;
      try { f = await s.crypto.seal(obj); }
      catch {
        if (obj.id === undefined) return; // an event too large to send is skipped
        f = await s.crypto.seal({ id: obj.id, error: { code: "E_LIMIT", message: "That answer is too big for your phone. Ask for fewer rows." } });
      }
      if (!s.closed) o.send({ t: "a", sid: s.sid, d: { k: "m", n: f.n, c: f.c } });
    }).catch(() => close(s, { why: "could not seal a frame" }));
  }
  const reply = (s, obj) => sendSealed(s, obj);

  return {
    /** A `{t:"c"}` frame from the relay. */
    async frame(f) {
      const { sid, deviceId, d } = f || {};
      if (typeof sid !== "string" || !SID.test(sid)) return;
      const s = map.get(sid);
      if (typeof deviceId !== "string" || !DEVICE_ID.test(deviceId) || !isObj(d) || typeof d.k !== "string") { if (s) close(s, { why: "malformed frame" }); return; }
      if (d.k === "open") return onOpen(sid, deviceId, d);
      if (!s) { if (d.k !== "close") o.send({ t: "a", sid, d: { k: "close" } }); return; }
      if (s.deviceId !== deviceId) return close(s, { why: "frame from another device" });
      if (d.k === "m") return onSealed(s, d);
      if (d.k === "close") return close(s, { tell: false });
      close(s, { why: "unknown frame kind" });
    },
    gone(sid) { const s = map.get(sid); if (s) close(s, { tell: false }); },
    /** Forward a bus event to every live session subscribed to it. */
    event(evt, allowed) {
      let data; // trimmed once, and only when some phone wants this event
      for (const s of map.values()) {
        if (!s.confirmed || !s.topics || !allowed(s.topics, evt.event)) continue;
        if (data === undefined) data = o.trim ? o.trim(evt.data) : evt.data;
        sendSealed(s, { event: evt.event, data, ts: evt.ts }, { event: true });
      }
    },
    /** Send the hello again to every live session whose copy is out of date (the Mac changed a switch, the mode or the authenticator). */
    refreshHello() {
      for (const s of map.values()) {
        if (!s.confirmed || s.closed) continue;
        const h = o.hello(s.device), key = JSON.stringify(h);
        if (key === s.helloKey) continue;
        s.helloKey = key;
        sendSealed(s, { hello: h });
      }
    },
    closeDevice(deviceId) { for (const s of [...map.values()]) if (s.deviceId === deviceId) close(s); },
    closeAll({ tell = true } = {}) { for (const s of [...map.values()]) close(s, { tell }); },
    count: () => live().length,
    onlineDevices: () => new Set(live().map((s) => s.deviceId)),
    has: (sid) => map.has(sid),
    get: (sid) => map.get(sid),
  };
}
