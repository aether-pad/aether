/**
 * remote — the door from a phone to this Mac (docs/REMOTE.md).
 *
 * The daemon dials out to a relay (link.js) and never listens. Phones pair on
 * the Mac (pairing.js) and talk through end-to-end sealed sessions
 * (sessions.js). Every call a phone makes passes the allow-list (policy.js),
 * the owner's permission switches and, where the doc says so, an authenticator
 * code (totp.js). Notifications go out through the relay (push.js).
 *
 * Who may change anything here: the owner at the Mac (desktop, cli). The agent,
 * Telegram, voice and phones may only read remote.status (trimmed), and phones
 * may unlock with remote.otp.
 *
 * Secrets: the identity key (`remote_identity`) and the authenticator secret
 * (`totp`) live only in the Keychain through ctx.keys. Neither, nor any
 * session key, pairing code or authenticator code, is written to the
 * database, a log line, an event or an error message.
 */
import { requireMac, isMac, isRemote } from "../policy.js";
import { createAgentIdentity, loadAgentIdentity } from "./e2e.js";
import { createLink, normalizeRelayUrl, DEFAULT_RELAY_URL } from "./link.js";
import { createSessions } from "./sessions.js";
import { createPairing, cleanLabel } from "./pairing.js";
import { createPush, fromEvent } from "./push.js";
import { createTotp } from "./totp.js";
import { ruleFor, summary, safeMethod, trimResult, scrub, cleanTopics, topicMatch, NOT_ALLOWED } from "./policy.js";

export { DEFAULT_RELAY_URL };

/** Test hooks: a clock tests can move, and faster timers. Never set outside tests. */
export const _test = { now: null, linkTimers: null, sessionLimits: null };
const now = () => (_test.now ? _test.now() : Date.now());

export const PERM_NAMES = ["chat", "trade", "liveTrade", "cook", "vault", "approve"];
export const REMOTE_DEFAULTS = {
  enabled: false,
  relayUrl: DEFAULT_RELAY_URL,
  name: "Aether",
  perms: { chat: true, trade: true, liveTrade: false, cook: false, vault: false, approve: true },
  otp: { windowSec: 120, forLive: true },
  notify: { level: "full", trades: true, approvals: true, launches: true, errors: true },
};
const LOG_KEEP = 5000;
const ONE_SHOT_MS = 30_000; // otp.windowSec = 0: an unlock covers one gated call within this time

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);

export async function register(ctx) {
  const { rpc, config, bus, db, keys, RpcError } = ctx;
  const log = ctx.log.child("remote");
  const E = (code, message) => new RpcError(code, message);

  config.define("remote", REMOTE_DEFAULTS);
  db.migrate("remote", [
    "CREATE TABLE remote_devices (id TEXT PRIMARY KEY, pub TEXT NOT NULL, name TEXT NOT NULL, account TEXT NOT NULL, account_id TEXT NOT NULL, added_at INTEGER NOT NULL, last_seen_at INTEGER)",
    "CREATE TABLE remote_log (id TEXT PRIMARY KEY, at INTEGER NOT NULL, device TEXT NOT NULL, method TEXT NOT NULL, summary TEXT NOT NULL, ok INTEGER NOT NULL, code TEXT, otp INTEGER NOT NULL)",
    "CREATE INDEX remote_log_at ON remote_log (at)",
    "CREATE TABLE remote_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
  ]);

  /* ── settings ── */
  const cfg = () => {
    const c = config.get("remote");
    return {
      enabled: !!c.enabled,
      relayUrl: typeof c.relayUrl === "string" ? c.relayUrl : "",
      name: cleanLabel(c.name, 40, "Aether"),
      perms: { ...REMOTE_DEFAULTS.perms, ...(isObj(c.perms) ? c.perms : {}) },
      otp: { ...REMOTE_DEFAULTS.otp, ...(isObj(c.otp) ? c.otp : {}) },
      notify: { ...REMOTE_DEFAULTS.notify, ...(isObj(c.notify) ? c.notify : {}) },
    };
  };

  /* ── storage ── */
  const state = {
    get: (k) => db.get("SELECT v FROM remote_state WHERE k = ?", k)?.v,
    set: (k, v) => db.run("INSERT INTO remote_state (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, String(v)),
    del: (k) => db.run("DELETE FROM remote_state WHERE k = ?", k),
  };
  const getJson = (k, d) => { try { const v = state.get(k); return v ? JSON.parse(v) : d; } catch { return d; } };
  const devices = () => db.all("SELECT * FROM remote_devices ORDER BY added_at");
  const deviceRow = (id) => (typeof id === "string" ? db.get("SELECT * FROM remote_devices WHERE id = ?", id) : null);
  const owner = () => { const o = getJson("owner", null); return o && typeof o.id === "string" ? o : null; };
  let logCount = 0;

  /* ── identity: the private keys are loaded as non-extractable CryptoKeys ── */
  let identity = null;
  async function loadIdentity(create) {
    if (identity) return identity;
    let json = await keys.getSecret("remote_identity").catch(() => null);
    if (!json && create) {
      const fresh = await createAgentIdentity();
      await keys.setSecret("remote_identity", JSON.stringify(fresh));
      json = await keys.getSecret("remote_identity");
    }
    if (!json) return null;
    try { identity = await loadAgentIdentity(JSON.parse(json)); } catch { throw E("E_INTERNAL", "The phone link key in the Keychain could not be read."); }
    state.set("agent_id", identity.agentId); // public: a hash of the public key
    return identity;
  }

  /* ── authenticator ── */
  const totp = createTotp({ keys, state, now, label: () => cfg().name });
  await totp.init();
  const unlocks = new Map(); // deviceId → { at, oneShot, used }
  function unlockedUntil(deviceId) {
    const u = unlocks.get(deviceId);
    if (!u || !totp.enrolled()) return 0;
    const w = Math.max(0, Math.floor(Number(cfg().otp.windowSec) || 0));
    if (u.oneShot) return u.used ? 0 : u.at + ONE_SHOT_MS;
    return u.at + w * 1000;
  }
  const unlocked = (deviceId) => now() < unlockedUntil(deviceId);

  /* ── status ── */
  let emitQueued = false, closed = false;
  function status(meta) {
    const c = cfg();
    const online = sessions.onlineDevices();
    const s = {
      enabled: c.enabled,
      relayUrl: c.relayUrl,
      state: c.enabled ? link.state : "off",
      ...(identity || state.get("agent_id") ? { agentId: identity?.agentId || state.get("agent_id") } : {}),
      name: c.name,
      ...(owner() ? { owner: owner().label } : {}),
      devices: devices().map((d) => ({ id: d.id, name: d.name, account: d.account, addedAt: d.added_at, ...(d.last_seen_at ? { lastSeenAt: d.last_seen_at } : {}), online: online.has(d.id) })),
      sessions: sessions.count(),
      perms: c.perms,
      otp: { enrolled: totp.enrolled(), windowSec: c.otp.windowSec, forLive: c.otp.forLive },
      notify: c.notify,
      ...(pairing.view() ? { pairing: pairing.view() } : {}),
      ...(c.enabled && link.lastError ? { lastError: link.lastError } : {}),
    };
    // Only the owner at the Mac sees the pairing code and the relay address.
    if (!isMac(meta)) return trimResult("remote.status", s);
    return s;
  }
  function changed() {
    if (emitQueued || closed) return;
    emitQueued = true;
    // The event reaches local socket clients only (desktop, cli, the owner's token); a phone can never subscribe to it.
    setImmediate(() => { emitQueued = false; if (closed) return; bus.emit("remote.status", status({ client: "desktop" })); try { sessions.refreshHello(); } catch { /* a phone never breaks a change on the Mac */ } });
  }

  /* ── action log ── */
  function record({ device, method, ok, code, otp, params }) {
    if (closed) return null;
    const entry = {
      id: "rl_" + now().toString(36) + Math.random().toString(36).slice(2, 8),
      at: now(),
      device: cleanLabel(device, 48, "unknown device"),
      method: safeMethod(method),
      summary: summary(method, params),
      ok: !!ok,
      ...(code ? { code: String(code).replace(/[^A-Z_]/g, "").slice(0, 24) } : {}),
      otp: !!otp,
    };
    db.run("INSERT INTO remote_log (id, at, device, method, summary, ok, code, otp) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", entry.id, entry.at, entry.device, entry.method, entry.summary, entry.ok ? 1 : 0, entry.code || null, entry.otp ? 1 : 0);
    if (++logCount % 100 === 0) db.run(`DELETE FROM remote_log WHERE rowid <= (SELECT rowid FROM remote_log ORDER BY rowid DESC LIMIT 1 OFFSET ${LOG_KEEP})`);
    bus.emit("remote.action", entry);
    return entry;
  }
  const readLog = (limit) => db.all("SELECT * FROM remote_log ORDER BY at DESC, rowid DESC LIMIT ?", Math.max(1, Math.min(500, Math.floor(Number(limit) || 100))))
    .map((r) => ({ id: r.id, at: r.at, device: r.device, method: r.method, summary: r.summary, ok: !!r.ok, ...(r.code ? { code: r.code } : {}), otp: !!r.otp }));

  /* ── devices ── */
  function addDevice(d) {
    db.run("INSERT INTO remote_devices (id, pub, name, account, account_id, added_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET pub = excluded.pub, name = excluded.name, account = excluded.account, account_id = excluded.account_id",
      d.id, d.pub, d.name, d.account, d.accountId, now());
    if (!owner()) state.set("owner", JSON.stringify({ id: d.accountId, label: d.account }));
    log(`paired a phone (${d.name})`);
    changed();
  }
  function forgetDevice(id, { tellRelay }) {
    sessions.closeDevice(id);
    unlocks.delete(id);
    db.run("DELETE FROM remote_devices WHERE id = ?", id);
    if (tellRelay && !link.send({ t: "device.remove", deviceId: id })) {
      const pend = new Set(getJson("pending_removals", [])); pend.add(id); state.set("pending_removals", JSON.stringify([...pend].slice(-50)));
    }
    if (!devices().length) state.del("owner");
    changed();
  }
  function forgetAll({ tellRelay }) {
    sessions.closeAll();
    unlocks.clear();
    db.run("DELETE FROM remote_devices");
    state.del("owner");
    if (tellRelay && !link.send({ t: "unpair" })) state.set("pending_unpair", "1");
    pairing.cancel();
    changed();
  }
  let lastSeenWrite = new Map();
  function touch(deviceId) {
    if (closed) return;
    const t = now();
    if (t - (lastSeenWrite.get(deviceId) || 0) < 60_000) return;
    lastSeenWrite.set(deviceId, t);
    db.run("UPDATE remote_devices SET last_seen_at = ? WHERE id = ?", t, deviceId);
  }

  /* ── the relay link ── */
  const link = createLink({
    url: () => normalizeRelayUrl(cfg().relayUrl),
    identity: () => identity,
    name: () => cfg().name,
    version: ctx.version,
    timers: _test.linkTimers || undefined, // the link runs on the real clock
    log,
    onState: () => changed(),
    onReady: (f) => onReady(f),
    onDown: () => { sessions.closeAll({ tell: false }); pairing.lost(); changed(); },
    onFrame: (f) => onRelayFrame(f),
  });

  function onReady(f) {
    // The relay can only shrink trust: devices it no longer knows are forgotten here too.
    if (state.get("pending_unpair")) { if (link.send({ t: "unpair" })) state.del("pending_unpair"); }
    const pend = getJson("pending_removals", []);
    if (pend.length) { for (const id of pend) link.send({ t: "device.remove", deviceId: id }); state.del("pending_removals"); }
    if (f.paired === false && devices().length) { log.warn("the relay says this Mac is not paired any more; forgetting paired phones"); forgetAll({ tellRelay: false }); }
    else if (Array.isArray(f.devices)) {
      const known = new Set(f.devices.filter((x) => typeof x === "string"));
      for (const d of devices()) if (!known.has(d.id)) forgetDevice(d.id, { tellRelay: false });
    }
    changed();
  }

  async function onRelayFrame(f) {
    switch (f.t) {
      case "c": return sessions.frame(f);
      case "c.gone": if (typeof f.sid === "string") sessions.gone(f.sid); return;
      case "pair.request": case "pair.reveal": case "pair.stored": case "pair.opened": return pairing.frame(f);
      case "device.removed": if (typeof f.deviceId === "string" && deviceRow(f.deviceId)) { log("a phone was removed from the phone app"); forgetDevice(f.deviceId, { tellRelay: false }); } return;
      case "unpaired": if (devices().length || owner()) { log("this Mac was unpaired from the phone app"); forgetAll({ tellRelay: false }); } return;
      default: return; // unknown frames are ignored
    }
  }

  const pairing = createPairing({
    send: (frame) => link.send(frame),
    identity: () => identity,
    online: () => link.connected,
    owner,
    addDevice,
    onChange: () => changed(),
    now,
    log,
  });

  /* ── what a phone may call ── */
  let refusedLogAt = 0;
  const sessions = createSessions({
    identity: () => identity,
    device: (id) => { const d = deviceRow(id); return d ? { id: d.id, pub: d.pub, name: d.name } : null; },
    enabled: () => cfg().enabled,
    hello: (dev) => ({ version: ctx.version, name: cfg().name, mode: config.get("app")?.mode === "live" ? "live" : "paper", perms: cfg().perms, otp: { enrolled: totp.enrolled(), unlockedUntil: unlockedUntil(dev.id) } }),
    send: (frame) => link.send(frame),
    call: (s, msg) => phoneCall(s, msg),
    cleanTopics,
    trim: (data) => scrub(data),
    onChange: () => changed(),
    onSeen: (s) => touch(s.deviceId),
    onRefused: () => {
      // a session from a device we do not know: one log line at most every 10 s
      if (now() - refusedLogAt < 10_000) return;
      refusedLogAt = now();
      record({ device: "unknown device", method: "session.open", ok: false, code: "E_FORBIDDEN", otp: false });
    },
    log, // sessions run on the real clock (rate limits, expiry)
    limits: _test.sessionLimits || undefined,
  });

  const push = createPush({
    settings: () => cfg().notify,
    send: (frame) => link.send(frame),
    ready: () => link.connected && devices().length > 0,
    now,
    log,
  });

  const look = (meta) => ({
    mode: () => (config.get("app")?.mode === "live" ? "live" : "paper"),
    cookArmed: () => config.get("cook")?.armed === true || ctx.services.cook?.armed?.() === true,
    forLive: () => cfg().otp.forLive !== false,
    get: (method, params) => (rpc.has(method) ? rpc.call(method, params, meta) : null),
  });

  async function phoneCall(s, msg) {
    const method = msg.method;
    const params = msg.params === undefined || msg.params === null ? {} : msg.params;
    const device = { id: s.deviceId, name: s.device.name };
    const rule = ruleFor(method);
    const refuse = (code, message, { notify = false, otp = false } = {}) => {
      record({ device: device.name, method, ok: false, code, otp, params: isObj(params) ? params : {} });
      if (notify) push.notify({ kind: "refused", title: "A phone action was refused", body: `${device.name}: ${safeMethod(method)}`, tag: "refused" });
      return { error: { code, message } };
    };
    if (!rule) return refuse("E_FORBIDDEN", NOT_ALLOWED, { notify: true });
    if (!isObj(params)) return refuse("E_BAD_REQUEST", "That request was not understood.");
    const meta = { client: "remote", device, otp: unlocked(s.deviceId) };
    const lk = look(meta);
    try { rule.check?.(params, lk); } catch (e) { return refuse(e.code || "E_BAD_REQUEST", e.message, { notify: e.code === "E_FORBIDDEN" }); }
    const c = cfg();
    for (const p of rule.perms ? rule.perms(params, lk) : []) {
      if (!c.perms[p]) return refuse("E_PERM", `Your phone is not allowed to do this. Turn on "${p}" in the phone link settings on the Mac.`, { notify: true });
    }
    if (!rpc.has(method)) return refuse("E_NOT_READY", "That is not available on this Mac yet.");
    let needOtp = false;
    try { needOtp = rule.otp ? await rule.otp(params, lk) : false; } catch { needOtp = true; }
    if (needOtp) {
      if (!totp.enrolled()) {
        bus.emit("remote.otp.needed", { device: device.name, method: safeMethod(method) });
        return refuse("E_OTP_SETUP", "This needs an authenticator code, and none is set up yet. Add one on the Mac first.");
      }
      if (!unlocked(s.deviceId)) return refuse("E_OTP_REQUIRED", "Enter a code from your authenticator app first.");
      const u = unlocks.get(s.deviceId);
      if (u?.oneShot) u.used = true; // windowSec 0: this code is spent
      meta.otp = true;
    }
    const sent = rule.prep ? rule.prep(params) : params;
    let result;
    try {
      result = await rpc.call(method, sent, meta);
    } catch (e) {
      const code = typeof e?.code === "string" && /^E_[A-Z_]{2,30}$/.test(e.code) ? e.code : "E_INTERNAL";
      const message = e instanceof RpcError || code !== "E_INTERNAL" ? String(e?.message || "").slice(0, 300) : "Something went wrong on the Mac.";
      if (code === "E_INTERNAL" && !(e instanceof RpcError)) log.warn(`phone call ${safeMethod(method)} failed:`, e?.message || String(e));
      if (!rule.read || method === "remote.otp") record({ device: device.name, method, ok: false, code, otp: meta.otp, params });
      return { error: { code, message } };
    }
    if (!rule.read) record({ device: device.name, method, ok: true, otp: meta.otp, params });
    return { result: trimResult(method, result) };
  }

  /* ── events to phones and pushes ── */
  const offBus = bus.on("*", (evt) => {
    try {
      if (evt.event === "config.changed" && (evt.data?.ns === "app" || evt.data?.ns === "remote")) sessions.refreshHello(); // paper or live, switches
      sessions.event(evt, topicMatch);
      const n = fromEvent(evt);
      if (n) push.notify(n);
    } catch (e) { /* never let a phone break the bus */ }
  });

  /* ── RPC ── */
  const MAC_WHAT = "Changing the phone link";
  const asMac = (meta, what = MAC_WHAT) => requireMac(meta, what);
  const notOk = (r) => {
    if (r.reason === "locked") return E("E_OTP_BAD", "Too many wrong codes. Wait 5 minutes and try again.");
    if (r.reason === "used") return E("E_OTP_BAD", "That code was already used. Wait for the next one.");
    if (r.reason === "not_enrolled") return E("E_OTP_SETUP", "No authenticator is set up yet. Add one on the Mac first.");
    return E("E_OTP_BAD", "That code is not right. Check the time on your phone and try again.");
  };

  rpc.handle("remote.status", (_p, meta) => status(meta));

  rpc.handle("remote.enable", async (p, meta) => {
    asMac(meta);
    if (typeof p.on !== "boolean") throw E("E_BAD_REQUEST", "Say on or off.");
    const patch = {};
    if (p.name !== undefined) {
      const n = cleanLabel(p.name, 40, "");
      if (!n) throw E("E_BAD_REQUEST", "Give this Mac a name of up to 40 characters.");
      patch.name = n;
    }
    if (p.on) {
      let url;
      try { url = normalizeRelayUrl(p.relayUrl !== undefined ? p.relayUrl : cfg().relayUrl || DEFAULT_RELAY_URL); } catch (e) { throw E("E_CONFIG", e.message); }
      patch.relayUrl = url;
      await loadIdentity(true);
      patch.enabled = true;
      config.set("remote", patch);
      if (link.state === "off") link.start(); else link.restart();
    } else {
      patch.enabled = false;
      if (p.relayUrl !== undefined && p.relayUrl !== "") { try { patch.relayUrl = normalizeRelayUrl(p.relayUrl); } catch (e) { throw E("E_CONFIG", e.message); } }
      config.set("remote", patch);
      pairing.cancel();
      sessions.closeAll();
      link.stop();
    }
    changed();
    return status(meta);
  });

  rpc.handle("remote.pair.start", async (_p, meta) => {
    asMac(meta, "Pairing a phone");
    if (!cfg().enabled) throw E("E_NOT_READY", "Turn the phone link on first.");
    try { await pairing.start(); } catch (e) { throw E(e.code || "E_INTERNAL", e.message); }
    return status(meta);
  });
  rpc.handle("remote.pair.cancel", (_p, meta) => { asMac(meta, "Pairing a phone"); pairing.cancel(); return status(meta); });
  rpc.handle("remote.pair.confirm", async (p, meta) => {
    asMac(meta, "Pairing a phone");
    const allow = typeof p.allow === "boolean" ? p.allow : p.ok; // contract says allow; the brief says ok
    if (typeof p.id !== "string" || typeof allow !== "boolean") throw E("E_BAD_REQUEST", "Say which request and whether to allow it.");
    try { await pairing.confirm(p.id, allow); } catch (e) { throw E(e.code || "E_INTERNAL", e.message); }
    return status(meta);
  });
  rpc.handle("remote.device.remove", (p, meta) => {
    asMac(meta, "Removing a phone");
    if (!deviceRow(p.id)) throw E("E_NOT_FOUND", "That phone is not paired.");
    forgetDevice(p.id, { tellRelay: true });
    return status(meta);
  });
  rpc.handle("remote.unpair", (_p, meta) => { asMac(meta, "Unpairing"); forgetAll({ tellRelay: true }); return status(meta); });

  rpc.handle("remote.perms", (p, meta) => {
    asMac(meta, "Changing what your phone may do");
    if (!isObj(p.patch)) throw E("E_BAD_REQUEST", "Nothing to change.");
    const next = { ...cfg().perms };
    for (const [k, v] of Object.entries(p.patch)) {
      if (!PERM_NAMES.includes(k) || typeof v !== "boolean") throw E("E_BAD_REQUEST", `Unknown switch "${String(k).slice(0, 20)}". Use one of: ${PERM_NAMES.join(", ")}.`);
      next[k] = v;
    }
    config.set("remote", { perms: next });
    changed();
    return status(meta);
  });

  rpc.handle("remote.settings", (p, meta) => {
    asMac(meta);
    const patch = isObj(p.patch) ? p.patch : null;
    if (!patch) throw E("E_BAD_REQUEST", "Nothing to change.");
    const c = cfg();
    const otp = { ...c.otp }, notify = { ...c.notify };
    for (const k of Object.keys(patch)) if (!["otpWindowSec", "otpForLive", "notify"].includes(k)) throw E("E_BAD_REQUEST", `Unknown setting "${String(k).slice(0, 20)}".`);
    if (patch.otpWindowSec !== undefined) {
      const w = patch.otpWindowSec;
      if (!Number.isInteger(w) || w < 0 || w > 3600) throw E("E_BAD_REQUEST", "The code window is a whole number of seconds from 0 to 3600.");
      otp.windowSec = w;
    }
    if (patch.otpForLive !== undefined) { if (typeof patch.otpForLive !== "boolean") throw E("E_BAD_REQUEST", "otpForLive is on or off."); otp.forLive = patch.otpForLive; }
    if (patch.notify !== undefined) {
      if (!isObj(patch.notify)) throw E("E_BAD_REQUEST", "Notification settings were not understood.");
      for (const [k, v] of Object.entries(patch.notify)) {
        if (k === "level") { if (!["full", "private", "off"].includes(v)) throw E("E_BAD_REQUEST", "Notifications are full, private or off."); notify.level = v; }
        else if (["trades", "approvals", "launches", "errors"].includes(k)) { if (typeof v !== "boolean") throw E("E_BAD_REQUEST", `${k} is on or off.`); notify[k] = v; }
        else throw E("E_BAD_REQUEST", `Unknown notification setting "${String(k).slice(0, 20)}".`);
      }
    }
    config.set("remote", { otp, notify });
    changed();
    return status(meta);
  });

  rpc.handle("remote.log", (p, meta) => {
    if (!isMac(meta) && !isRemote(meta)) throw E("E_FORBIDDEN", "The phone log can be read on the Mac or from a paired phone.");
    return readLog(p.limit);
  });

  rpc.handle("remote.otp", (p, meta) => {
    // Only a phone in a live session: meta.device is set by this module, never by a socket client.
    if (!isRemote(meta) || !meta.device || !deviceRow(meta.device.id)) throw E("E_FORBIDDEN", "Authenticator codes are entered on your phone.");
    if (!totp.enrolled()) throw E("E_OTP_SETUP", "No authenticator is set up yet. Add one on the Mac first.");
    const r = totp.verify(p.code);
    if (!r.ok) {
      if (r.reason === "locked") push.notify({ kind: "refused", title: "Authenticator locked", body: "Too many wrong codes from a phone. Code entry is locked for 5 minutes.", tag: "otp-locked" });
      throw notOk(r);
    }
    const w = Math.max(0, Math.floor(Number(cfg().otp.windowSec) || 0));
    unlocks.set(meta.device.id, { at: now(), oneShot: w === 0, used: false });
    return { ok: true, until: unlockedUntil(meta.device.id) };
  });

  rpc.handle("remote.notify.test", (_p, meta) => { asMac(meta, "Sending a test notification"); return push.test(); });

  // authenticator: enrolment and removal at the Mac only
  rpc.handle("totp.status", () => totp.status());
  rpc.handle("totp.enroll.start", (_p, meta) => {
    asMac(meta, "Adding an authenticator");
    try { return totp.enrollStart(); } catch { throw E("E_BUSY", "An authenticator is already set up. Remove it first with a current code."); }
  });
  rpc.handle("totp.enroll.confirm", async (p, meta) => {
    asMac(meta, "Adding an authenticator");
    let r;
    try { r = await totp.enrollConfirm(p.code); } catch { throw E("E_INTERNAL", "The Keychain did not save the authenticator. Try again."); }
    if (!r.ok) {
      if (r.reason === "enrolled") throw E("E_BUSY", "An authenticator is already set up.");
      if (r.reason === "no_pending") throw E("E_NOT_READY", "Start adding the authenticator first. The QR code is valid for 10 minutes.");
      throw notOk(r);
    }
    log("authenticator added");
    changed();
    return totp.status();
  });
  rpc.handle("totp.disable", async (p, meta) => {
    asMac(meta, "Removing the authenticator");
    let r;
    try { r = await totp.disable(p.code); } catch { throw E("E_INTERNAL", "The Keychain did not remove the authenticator. Try again."); }
    if (!r.ok) throw notOk(r);
    unlocks.clear();
    log("authenticator removed");
    changed();
    return totp.status();
  });

  /* ── services for other modules ── */
  ctx.services.totp = { enrolled: () => totp.enrolled(), verify: (code) => { const r = totp.verify(code); return r.ok ? { ok: true } : { ok: false, reason: r.reason }; } };
  ctx.services.remote = {
    online: () => link.connected,
    notify: (n) => { try { push.notify(n); } catch { /* never throws into the caller */ } },
  };

  return {
    async start() {
      if (!cfg().enabled) return;
      try {
        if (!(await loadIdentity(false))) { log.warn("phone link is on but has no key yet; turn it on again on the Mac"); return; }
        normalizeRelayUrl(cfg().relayUrl);
      } catch (e) { log.warn("phone link not started:", e.message); return; }
      link.start();
    },
    async stop() {
      offBus();
      closed = true;
      push.stop();
      pairing.cancel();
      sessions.closeAll();
      link.stop();
    },
  };
}
