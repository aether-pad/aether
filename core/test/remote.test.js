/**
 * The remote module against a mock relay: who may change the phone link, the
 * pairing, what a phone may call, the authenticator gates, events, pushes,
 * and that no secret ends up in a log, the database, a relay frame or a phone.
 *
 * Only sys + remote are loaded. The other modules' methods a phone may call are
 * stood in for by fake handlers that record the meta they were called with.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "aether-remote-"));
process.env.AETHER_HOME = home;
process.env.AETHER_KEYCHAIN = "memory";
process.env.AETHER_REMOTE_INSECURE = "1";
process.env.AETHER_KEY_ANTHROPIC = "sk-ant-FAKEKEYVALUE-000111";
process.env.AETHER_KEY_GMGN_PRIVATE = "GMGNPRIVATEFAKEVALUE999";

const remote = await import("../src/remote/index.js");
const { startDaemon } = await import("../src/daemon.js");
const { startMockRelay, createFakePhone, pairFakePhone } = await import("./helpers/mock-relay.js");
const { totp, base32Decode } = await import("../src/remote/totp.js");
const { normalizeRelayUrl } = await import("../src/remote/link.js");
const { RULES, NEVER } = await import("../src/remote/policy.js");

const clock = { t: 1_800_000_000_000 };
remote._test.now = () => clock.t;
remote._test.linkTimers = { pingMs: 150, minBackoffMs: 50, maxBackoffMs: 200 };
remote._test.sessionLimits = { callsPerSec: 10_000 }; // the 30 a second limit has its own test in remote-frames.test.js

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 4000) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error("timed out"); await sleep(20); } };
const MAC = { client: "desktop" };
const CLI = { client: "cli" };

let d, rpc, relay, phone, agentId, s1, totpSecret;
const seen = []; // fake handlers: { method, params, meta }
const busLog = []; // every bus event, as JSON
const codesUsed = [];

function fake(method, result = { ok: true }) {
  rpc.handle(method, async (params, meta) => { seen.push({ method, params, meta }); return typeof result === "function" ? result(params, meta) : result; });
}
const lastSeen = (method) => [...seen].reverse().find((x) => x.method === method);
const code = (dt = 0) => { const c = totp(base32Decode(totpSecret), clock.t + dt); codesUsed.push(c); return c; };
const nextStep = () => { clock.t += 30_000; };

before(async () => {
  relay = await startMockRelay();
  d = await startDaemon({ quiet: true, modules: ["sys", "remote"] });
  rpc = d.ctx.rpc;
  d.ctx.bus.on("*", (e) => busLog.push(JSON.stringify(e)));
  // stand-ins for methods other agents are building
  fake("trade.buy", (p) => ({ id: "pos1", mint: p.mint, sizeSol: p.sol }));
  fake("trench.stop", { running: false });
  fake("chat.send", { sessionId: "c1", messageId: "m1", userMessageId: "u1" });
  fake("agent.approve");
  fake("vault.transfer", (p) => ({ id: "vt1", status: "dry_run", sol: p.sol }));
  fake("vault.withdraw");
  fake("vault.seed.reveal", { words: ["abandon"] });
  fake("trade.arm", { mode: "live" });
  fake("cook.arm");
  fake("cook.settings.set", { enabled: false });
  fake("cook.panic", { stopped: true, closed: 0, sold: 0, errors: [] });
  fake("cook.draft.get", (p) => ({ id: p.id, bundle: { route: p.id === "bundled" ? "seed" : "none", wallets: [], buySolEach: 0, snipe: false } }));
  fake("cook.launch", (p) => ({ id: "l1", draft: p.id }));
  fake("memory.stats", { total: 1, nested: { privateKey: "PRIVKEYFAKE", relayUrl: "ws://should-not-show", ok: 1 } });
});

after(async () => {
  try { phone?.close(); } catch { /* */ }
  await d?.stop();
  await relay?.close();
  rmSync(home, { recursive: true, force: true });
});

test("relay address: wss only; ws:// only for this Mac with the test flag", () => {
  assert.equal(normalizeRelayUrl("wss://relay.example/"), "wss://relay.example");
  assert.equal(normalizeRelayUrl("https://relay.example/api/agent"), "wss://relay.example");
  assert.equal(normalizeRelayUrl("relay.example"), "wss://relay.example");
  assert.throws(() => normalizeRelayUrl("ws://relay.example", {}), /wss/);
  assert.throws(() => normalizeRelayUrl("ws://127.0.0.1:9", {}), /wss/);
  assert.equal(normalizeRelayUrl("ws://127.0.0.1:9", { AETHER_REMOTE_INSECURE: "1" }), "ws://127.0.0.1:9");
  assert.throws(() => normalizeRelayUrl("ws://evil.example", { AETHER_REMOTE_INSECURE: "1" }), /wss/);
  assert.throws(() => normalizeRelayUrl("wss://user:pw@relay.example"), /password/);
  assert.throws(() => normalizeRelayUrl("wss://relay.example/?x=1"), /\?/);
  assert.throws(() => normalizeRelayUrl(""), /relay address/);
});

test("starts off with the documented defaults", async () => {
  const s = await rpc.call("remote.status", {}, MAC);
  assert.equal(s.enabled, false);
  assert.equal(s.state, "off");
  assert.deepEqual(s.perms, { chat: true, trade: true, liveTrade: false, cook: false, vault: false, approve: true });
  assert.deepEqual(s.otp, { enrolled: false, windowSec: 120, forLive: true });
  assert.equal(remote.DEFAULT_RELAY_URL, "");
  await assert.rejects(rpc.call("remote.enable", { on: true }, MAC), (e) => e.code === "E_CONFIG" && /relay address/.test(e.message));
});

test("the agent, Telegram, voice and a socket client calling itself remote cannot change the phone link or the authenticator", async () => {
  const calls = [
    ["remote.enable", { on: true, relayUrl: "wss://evil.example" }], ["remote.pair.start", {}], ["remote.pair.cancel", {}],
    ["remote.pair.confirm", { id: "r1", allow: true }], ["remote.perms", { patch: { vault: true } }], ["remote.settings", { patch: { otpWindowSec: 3600 } }],
    ["remote.device.remove", { id: "x" }], ["remote.unpair", {}], ["remote.notify.test", {}],
    ["totp.enroll.start", {}], ["totp.enroll.confirm", { code: "123456" }], ["totp.disable", { code: "123456" }],
  ];
  for (const client of ["agent", "telegram", "voice", "remote", "internal"]) {
    for (const [m, p] of calls) await assert.rejects(rpc.call(m, p, { client }), (e) => e.code === "E_FORBIDDEN", `${client} ${m}`);
    await assert.rejects(rpc.call("remote.otp", { code: "123456" }, { client }), (e) => e.code === "E_FORBIDDEN", `${client} remote.otp without a device`);
  }
  // the generic settings call is closed for this namespace too (sys module)
  await assert.rejects(rpc.call("sys.config.set", { ns: "remote", patch: { perms: { vault: true } } }, { client: "agent" }), (e) => e.code === "E_FORBIDDEN");
  const s = await rpc.call("remote.status", {}, MAC);
  assert.equal(s.enabled, false);
  assert.equal(s.perms.vault, false);
  // the agent may read the status, without the relay address or a pairing code
  const a = await rpc.call("remote.status", {}, { client: "agent" });
  assert.equal("relayUrl" in a, false);
  assert.equal("pairing" in a, false);
});

test("turning it on makes the identity, dials out and signs in", async () => {
  const s = await rpc.call("remote.enable", { on: true, relayUrl: relay.url, name: "Test Mac" }, CLI);
  assert.equal(s.enabled, true);
  assert.equal(s.relayUrl, relay.url);
  agentId = s.agentId;
  assert.equal(agentId.length, 22);
  await until(async () => (await rpc.call("remote.status", {}, MAC)).state === "online");
  assert.equal(relay.agents.get(agentId).name, "Test Mac");
  // The mock relay runs in this test process, so its own port shows up; nothing else may.
  const sec = await rpc.call("sys.security", {}, MAC);
  assert.deepEqual(sec.ports.filter((p) => !p.includes(":" + relay.port + " ")), [], "the remote module listens on nothing");
});

test("pairing: code, matching six digits, confirm on the Mac; a refused request adds nothing", async () => {
  // a wrong code reaches nobody
  const st = await rpc.call("remote.pair.start", {}, MAC);
  assert.match(st.pairing.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  const stranger = await createFakePhone({ url: relay.url, account: "owner", deviceName: "Wrong" });
  await assert.rejects(stranger.pair("AAAA-BBBB"), /pairing refused/);
  // the owner says no
  const p0 = await stranger.pair(st.pairing.code);
  const req0 = await until(async () => (await rpc.call("remote.status", {}, MAC)).pairing?.request);
  assert.equal(req0.sas, p0.sas);
  assert.equal(req0.deviceName, "Wrong");
  await rpc.call("remote.pair.confirm", { id: req0.id, allow: false }, MAC);
  assert.equal((await p0.done).ok, false);
  let s = await rpc.call("remote.status", {}, MAC);
  assert.equal(s.devices.length, 0);
  assert.equal(s.pairing, undefined, "a refused pairing closes the code");
  stranger.close();

  const r = await pairFakePhone({ rpc, relay, account: "owner", deviceName: "My phone" });
  phone = r.phone;
  assert.equal(r.result.ok, true);
  s = await rpc.call("remote.status", {}, MAC);
  assert.equal(s.devices.length, 1);
  assert.equal(s.devices[0].id, phone.deviceId);
  assert.equal(s.devices[0].name, "My phone");
  assert.equal(s.owner, "owner@dev");
  assert.equal(s.pairing, undefined);
  // stored: public key and names only
  const row = d.ctx.db.get("SELECT * FROM remote_devices WHERE id = ?", phone.deviceId);
  assert.deepEqual(Object.keys(row).sort(), ["account", "account_id", "added_at", "id", "last_seen_at", "name", "pub"]);
  assert.equal(row.pub, phone.key.pub);
});

test("a phone opens a session and gets the hello", async () => {
  s1 = await phone.open(agentId);
  assert.equal(s1.hello.name, "Test Mac");
  assert.equal(s1.hello.mode, "paper");
  assert.equal(s1.hello.otp.enrolled, false);
  assert.equal(s1.hello.perms.vault, false);
  assert.ok((await s1.call("sys.ping")).pong > 0);
  await until(async () => (await rpc.call("remote.status", {}, MAC)).sessions === 1);
});

test("results to a phone are trimmed: no host details, relay address, pairing code or key values", async () => {
  const st = await s1.call("sys.status");
  for (const k of ["host", "pid", "clients"]) assert.equal(k in st, false, k);
  assert.equal(st.keys.anthropic, true, "which keys are set is fine, their values are not");
  const rs = await s1.call("remote.status");
  assert.equal("relayUrl" in rs, false);
  assert.equal("pairing" in rs, false);
  assert.equal(rs.devices.length, 1);
  const m = await s1.call("memory.stats");
  assert.deepEqual(m.nested, { ok: 1 }, "secret-named fields are removed at any depth");
  // while a pairing code is open the phone still cannot see it
  const open = await rpc.call("remote.pair.start", {}, MAC);
  const code = open.pairing.code;
  const rs2 = await s1.call("remote.status");
  const log = await s1.call("remote.log", { limit: 50 });
  await rpc.call("remote.pair.cancel", {}, MAC);
  const text = JSON.stringify([st, rs, m, rs2, log]);
  for (const bad of ["sk-ant-FAKEKEYVALUE", "GMGNPRIVATEFAKEVALUE", relay.url, String(process.pid), code, code.replace("-", "")]) assert.equal(text.includes(bad), false, bad);
});

test("a phone cannot call anything on the never list, or anything unknown, even by name", async () => {
  const never = ["sys.keys.set", "sys.keys.status", "sys.keys.delete", "sys.config.get", "sys.config.set", "sys.config.reset", "trade.arm", "cook.arm", "vault.arm",
    "vault.authority", "vault.gmgn.set", "vault.withdraw", "vault.seed.reveal", "vault.seed.confirm", "totp.enroll.start", "totp.enroll.confirm", "totp.disable",
    "telegram.owner", "telegram.status", "voice.say", "skills.toggle", "files.read", "memory.add", "memory.delete", "sim.run", "x.watch.add", "wallets.track",
    "wallets.untrack", "portfolio.reset", "remote.enable", "remote.pair.start", "remote.pair.confirm", "remote.perms", "remote.settings", "remote.device.remove",
    "remote.unpair", "remote.notify.test", "sys.security", "sys.methods", "hello", "nope.nothing", "__proto__", "constructor", "toString"];
  const msgs = new Set();
  for (const m of never) {
    await assert.rejects(s1.call(m, { name: "anthropic", value: "x", on: true, confirm: "ARM VAULT", patch: { vault: true } }), (e) => { msgs.add(e.message); return e.code === "E_FORBIDDEN"; }, m);
  }
  assert.equal(msgs.size, 1, "the same answer whether or not the method exists");
  for (const m of ["trade.arm", "cook.arm", "vault.withdraw", "vault.seed.reveal"]) assert.equal(lastSeen(m), undefined, `${m} never ran`);
  assert.equal((await rpc.call("remote.status", {}, MAC)).perms.vault, false);
  // the allow-list and the never list do not overlap
  for (const m of Object.keys(RULES)) assert.equal(NEVER.some((p) => (p.endsWith(".") ? m.startsWith(p) : m === p)), false, m);
  const logged = await rpc.call("remote.log", { limit: 500 }, MAC);
  assert.ok(logged.some((x) => x.method === "vault.withdraw" && !x.ok && x.code === "E_FORBIDDEN"), "refusals are in the action log");
});

test("permission switches: off is refused, on is allowed, calls carry client remote and the device", async () => {
  await rpc.call("remote.perms", { patch: { trade: false } }, MAC);
  await assert.rejects(s1.call("trade.buy", { mint: "So11111111111111111111111111111111111111112", sol: 0.1 }), (e) => e.code === "E_PERM");
  assert.equal(lastSeen("trade.buy"), undefined);
  await rpc.call("remote.perms", { patch: { trade: true } }, MAC);
  const pos = await s1.call("trade.buy", { mint: "So11111111111111111111111111111111111111112", sol: 0.1 });
  assert.equal(pos.sizeSol, 0.1);
  const call = lastSeen("trade.buy");
  assert.equal(call.meta.client, "remote");
  assert.deepEqual(call.meta.device, { id: phone.deviceId, name: "My phone" });
  assert.equal(call.meta.otp, false);
  // chat goes in as "remote" whatever the phone says
  await s1.call("chat.send", { text: "hello", via: "desktop" });
  assert.equal(lastSeen("chat.send").params.via, "remote");
  await rpc.call("remote.perms", { patch: { chat: false } }, MAC);
  await assert.rejects(s1.call("chat.send", { text: "hi" }), (e) => e.code === "E_PERM");
  // an open session hears about the change at once, so the phone can grey the buttons out
  for (let i = 0; i < 100 && s1.hello.perms.chat !== false; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(s1.hello.perms.chat, false);
  await rpc.call("remote.perms", { patch: { chat: true } }, MAC);
  for (let i = 0; i < 100 && s1.hello.perms.chat !== true; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(s1.hello.perms.chat, true);
  // bad switch names and values are refused on the Mac
  await assert.rejects(rpc.call("remote.perms", { patch: { admin: true } }, MAC), (e) => e.code === "E_BAD_REQUEST");
  await assert.rejects(rpc.call("remote.perms", { patch: { vault: "yes" } }, MAC), (e) => e.code === "E_BAD_REQUEST");
  // a missing module is "not available", not forbidden
  await assert.rejects(s1.call("trench.status"), (e) => e.code === "E_NOT_READY");
});

test("cooking: turning it off is always allowed, arming and Mac-only fields never", async () => {
  assert.equal((await rpc.call("remote.status", {}, MAC)).perms.cook, false);
  await s1.call("cook.settings.set", { patch: { enabled: false } });
  await assert.rejects(s1.call("cook.settings.set", { patch: { enabled: true } }), (e) => e.code === "E_PERM");
  await s1.call("cook.panic");
  await rpc.call("remote.perms", { patch: { cook: true } }, MAC);
  for (const patch of [{ armed: true }, { budgets: { solPerDay: 99 } }, { agentLaunch: "auto" }, { bundle: { gmgnWallets: ["x"] } }]) {
    await assert.rejects(s1.call("cook.settings.set", { patch }), (e) => e.code === "E_FORBIDDEN", JSON.stringify(patch));
  }
  // a plain launch from a draft without bundle wallets, cooking not armed: no code
  assert.equal((await s1.call("cook.launch", { id: "plain" })).draft, "plain");
  // bundle wallets need a code, and none is enrolled yet
  await assert.rejects(s1.call("cook.launch", { id: "bundled" }), (e) => e.code === "E_OTP_SETUP");
  await rpc.call("remote.perms", { patch: { cook: false } }, MAC);
});

test("vault: switch, then no authenticator (E_OTP_SETUP + remote.otp.needed), then a code for the window and not after", async () => {
  const to = "So11111111111111111111111111111111111111112";
  await assert.rejects(s1.call("vault.transfer", { from: to, to, sol: 0.1 }), (e) => e.code === "E_PERM");
  await rpc.call("remote.perms", { patch: { vault: true } }, MAC);
  const before = busLog.length;
  await assert.rejects(s1.call("vault.transfer", { from: to, to, sol: 0.1 }), (e) => e.code === "E_OTP_SETUP");
  assert.ok(busLog.slice(before).some((e) => JSON.parse(e).event === "remote.otp.needed"));
  assert.equal(lastSeen("vault.transfer"), undefined);

  // enrol on the Mac
  const en = await rpc.call("totp.enroll.start", {}, MAC);
  totpSecret = en.secret;
  assert.match(en.uri, /^otpauth:\/\/totp\//);
  assert.equal((await rpc.call("totp.status", {}, MAC)).pending, true);
  await assert.rejects(rpc.call("totp.enroll.confirm", { code: "000000" }, MAC), (e) => e.code === "E_OTP_BAD");
  const st = await rpc.call("totp.enroll.confirm", { code: code() }, MAC);
  assert.equal(st.enrolled, true);
  nextStep();

  await assert.rejects(s1.call("vault.transfer", { from: to, to, sol: 0.1 }), (e) => e.code === "E_OTP_REQUIRED");
  await assert.rejects(s1.call("remote.otp", { code: "000000" }), (e) => e.code === "E_OTP_BAD");
  const c = code();
  const u = await s1.call("remote.otp", { code: c });
  assert.equal(u.ok, true);
  assert.equal(u.until, clock.t + 120_000);
  await assert.rejects(s1.call("remote.otp", { code: c }), (e) => e.code === "E_OTP_BAD" && /already used/.test(e.message));
  const r = await s1.call("vault.transfer", { from: to, to, sol: 0.1 });
  assert.equal(r.status, "dry_run");
  assert.equal(lastSeen("vault.transfer").meta.otp, true);

  clock.t += 121_000; // past the window
  await assert.rejects(s1.call("vault.transfer", { from: to, to, sol: 0.1 }), (e) => e.code === "E_OTP_REQUIRED");
  // agent.approve always needs a code; "always" is refused from a phone
  await assert.rejects(s1.call("agent.approve", { id: "ap1", allow: true, always: true }), (e) => e.code === "E_FORBIDDEN");
  await assert.rejects(s1.call("agent.approve", { id: "ap1", allow: true }), (e) => e.code === "E_OTP_REQUIRED");
  // the log has the code-gated calls, and never a code
  const logged = await rpc.call("remote.log", { limit: 50 }, MAC);
  assert.ok(logged.some((x) => x.method === "vault.transfer" && x.ok && x.otp));
  assert.ok(logged.some((x) => x.method === "remote.otp" && x.ok === false));
});

test("authenticator lock: five wrong codes from a phone, the sixth is refused even if right, then clears after 5 minutes", async () => {
  nextStep();
  for (let i = 0; i < 5; i++) await assert.rejects(s1.call("remote.otp", { code: "000001" }), (e) => e.code === "E_OTP_BAD");
  await assert.rejects(s1.call("remote.otp", { code: code() }), (e) => e.code === "E_OTP_BAD" && /5 minutes/.test(e.message));
  clock.t += 5 * 60_000 + 1000;
  assert.equal((await s1.call("remote.otp", { code: code() })).ok, true);
});

test("live mode: trading needs liveTrade and a code (otp.forLive); window 0 means one code per action", async () => {
  d.ctx.config.set("app", { mode: "live" });
  const buy = () => s1.call("trade.buy", { mint: "So11111111111111111111111111111111111111112", sol: 0.2 });
  await assert.rejects(buy(), (e) => e.code === "E_PERM" && /liveTrade/.test(e.message));
  await rpc.call("remote.perms", { patch: { liveTrade: true } }, MAC);
  clock.t += 200_000; // let the last unlock run out
  await assert.rejects(buy(), (e) => e.code === "E_OTP_REQUIRED");
  await rpc.call("remote.settings", { patch: { otpWindowSec: 0 } }, MAC);
  nextStep();
  await s1.call("remote.otp", { code: code() });
  assert.equal((await buy()).sizeSol, 0.2);
  assert.equal(lastSeen("trade.buy").meta.otp, true);
  await assert.rejects(buy(), (e) => e.code === "E_OTP_REQUIRED", "the code was spent on one action");
  await rpc.call("remote.settings", { patch: { otpForLive: false } }, MAC);
  assert.equal((await buy()).sizeSol, 0.2, "with otp.forLive off, live trading needs only the switches");
  await rpc.call("remote.settings", { patch: { otpWindowSec: 120, otpForLive: true } }, MAC);
  await assert.rejects(rpc.call("remote.settings", { patch: { otpWindowSec: -1 } }, MAC), (e) => e.code === "E_BAD_REQUEST");
  await assert.rejects(rpc.call("remote.settings", { patch: { notify: { level: "loud" } } }, MAC), (e) => e.code === "E_BAD_REQUEST");
  d.ctx.config.set("app", { mode: "paper" });
});

test("events: a phone only gets the allowed topics", async () => {
  await s1.sub(["*"]);
  const bus = d.ctx.bus;
  bus.emit("log.line", { level: "info", scope: "x", msg: "secret log line", ts: 1 });
  bus.emit("config.changed", { ns: "remote", value: {} });
  bus.emit("sys.keys", { anthropic: true });
  bus.emit("voice.transcript", { text: "hi" });
  bus.emit("telegram.state", { running: true });
  bus.emit("remote.otp.needed", { device: "x", method: "y" });
  bus.emit("trade.open", { id: "p9", symbol: "DOG", sizeSol: 0.5, mode: "paper", mint: "So11111111111111111111111111111111111111112" });
  bus.emit("vault.status", { ready: true, secret: "SHOULDNOTSHOW" });
  await until(() => s1.events.some((e) => e.event === "vault.status"));
  await sleep(100);
  const names = s1.events.map((e) => e.event);
  assert.ok(names.includes("trade.open"));
  for (const bad of ["log.line", "config.changed", "sys.keys", "voice.transcript", "telegram.state", "remote.status", "remote.otp.needed"]) assert.equal(names.includes(bad), false, bad);
  assert.equal(JSON.stringify(s1.events).includes("SHOULDNOTSHOW"), false);
  await s1.sub(["trade."]);
  const n = s1.events.length;
  bus.emit("vault.status", { ready: true });
  bus.emit("trade.close", { id: "p9", symbol: "DOG", pnlSol: 0.1, pnlPct: 20, mode: "paper" });
  await until(() => s1.events.length > n);
  await sleep(100);
  assert.deepEqual(s1.events.slice(n).map((e) => e.event), ["trade.close"]);
});

test("pushes: trade notifications through the relay, private mode, off, no addresses", async () => {
  relay.pushes.length = 0;
  const mint = "So11111111111111111111111111111111111111112";
  d.ctx.bus.emit("trade.open", { id: "p10", symbol: "CAT " + mint, sizeSol: 0.25, mode: "paper", mint });
  await relay.waitFor(() => relay.pushes.some((x) => /^Bought CAT/.test(x.title)), 6000);
  const p = relay.pushes.find((x) => /^Bought CAT/.test(x.title));
  assert.match(p.title, /^Bought CAT/);
  assert.equal(JSON.stringify(p).includes(mint), false, "no addresses in a push");
  assert.ok((p.title + p.body).length <= 300);

  await rpc.call("remote.settings", { patch: { notify: { level: "private" } } }, MAC);
  relay.pushes.length = 0;
  d.ctx.bus.emit("trade.close", { id: "p10", symbol: "CAT", pnlSol: 1, pnlPct: 400, mode: "paper" });
  await relay.waitFor(() => relay.pushes.length > 0, 6000);
  assert.ok(relay.pushes.every((x) => x.body === "Aether has an update" && x.title === "Aether"));
  assert.equal(JSON.stringify(relay.pushes).includes("CAT"), false);

  await rpc.call("remote.settings", { patch: { notify: { level: "off" } } }, MAC);
  relay.pushes.length = 0;
  d.ctx.services.remote.notify({ kind: "vault", title: "Vault move", body: "1 SOL" });
  d.ctx.bus.emit("trade.open", { id: "p11", symbol: "X", sizeSol: 1, mode: "paper" });
  await sleep(3500);
  assert.equal(relay.pushes.length, 0);
  await rpc.call("remote.settings", { patch: { notify: { level: "full" } } }, MAC);
  const t = await rpc.call("remote.notify.test", {}, MAC);
  assert.deepEqual(t, { ok: true, sent: 1 });
  assert.equal(d.ctx.services.remote.online(), true);
});

test("services: totp.verify consumes a code; remote.notify never throws", async () => {
  nextStep();
  const c = code();
  assert.deepEqual(d.ctx.services.totp.verify(c), { ok: true });
  assert.deepEqual(d.ctx.services.totp.verify(c), { ok: false, reason: "used" });
  assert.equal(d.ctx.services.totp.enrolled(), true);
  d.ctx.services.remote.notify(null);
  d.ctx.services.remote.notify({ kind: "nonsense" });
});

test("reconnects after the relay drops it, and keeps pinging", async () => {
  const pings = () => relay.fromAgent.filter((x) => x.f.t === "ping").length;
  await relay.waitFor(() => pings() > 0, 3000);
  relay.kick(agentId);
  await until(async () => (await rpc.call("remote.status", {}, MAC)).state !== "online", 3000).catch(() => {});
  await until(async () => (await rpc.call("remote.status", {}, MAC)).state === "online", 5000);
  assert.equal(relay.online(agentId), true);
  // sessions died with the socket; a new one works
  s1 = await phone.open(agentId);
  assert.ok((await s1.call("sys.ping")).pong > 0);
});

test("removing a device on the Mac ends its sessions at once and tells the relay", async () => {
  const s2 = await phone.open(agentId);
  await s2.call("sys.ping");
  await rpc.call("remote.device.remove", { id: phone.deviceId }, MAC);
  assert.equal(await s2.waitClosed(), true);
  assert.equal(await s1.waitClosed(), true);
  assert.ok(relay.fromAgent.some((x) => x.f.t === "device.remove" && x.f.deviceId === phone.deviceId));
  assert.equal((await rpc.call("remote.status", {}, MAC)).devices.length, 0);
  // the device is gone for the agent even though this mock relay would still route it
  relay.agents.get(agentId).devices.add(phone.deviceId);
  await assert.rejects(phone.open(agentId), (e) => e.reason === "unknown_device");
  await assert.rejects(rpc.call("remote.device.remove", { id: phone.deviceId }, MAC), (e) => e.code === "E_NOT_FOUND");
});

test("nothing logged, stored, sent to the relay or put on the bus holds the identity key, the authenticator secret or a code", async () => {
  const idJson = await d.ctx.keys.getSecret("remote_identity");
  const id = JSON.parse(idJson);
  const privParts = [id.signJwk.d, id.dhJwk.d];
  const totpStored = await d.ctx.keys.getSecret("totp");
  assert.equal(totpStored, totpSecret);
  const forbidden = [...privParts, totpSecret, ...new Set(codesUsed)];

  const logs = readdirSync(join(home, "logs")).map((f) => readFileSync(join(home, "logs", f), "utf8")).join("\n");
  const dbDump = JSON.stringify(["remote_devices", "remote_log", "remote_state", "config"].map((t) => d.ctx.db.all(`SELECT * FROM ${t}`)));
  const relayFrames = JSON.stringify(relay.fromAgent.map((x) => x.f));
  const busText = busLog.join("\n");
  for (const s of forbidden) {
    assert.equal(logs.includes(s), false, "log file");
    assert.equal(dbDump.includes(s), false, "database");
    assert.equal(relayFrames.includes(s), false, "relay frames");
  }
  for (const s of [...privParts, totpSecret]) assert.equal(busText.includes(s), false, "bus events");
  // codes are 6 digits; on the bus they could only show up next to a code-ish field
  for (const c of new Set(codesUsed)) assert.equal(/"code":"\d{6}"/.test(busText) && busText.includes(`"code":"${c}"`), false, "no code on the bus");
  assert.equal(dbDump.includes("FAKEKEYVALUE"), false);
});

test("unpair forgets everything and tells the relay; turning off closes the link", async () => {
  const r = await pairFakePhone({ rpc, relay, account: "owner", deviceName: "Second" });
  assert.equal((await rpc.call("remote.status", {}, MAC)).devices.length, 1);
  const s = await r.phone.open(agentId);
  await s.call("sys.ping");
  await rpc.call("remote.unpair", {}, MAC);
  assert.equal(await s.waitClosed(), true);
  const st = await rpc.call("remote.status", {}, MAC);
  assert.equal(st.devices.length, 0);
  assert.equal(st.owner, undefined);
  assert.ok(relay.fromAgent.some((x) => x.f.t === "unpair"));
  r.phone.close();
  const off = await rpc.call("remote.enable", { on: false }, MAC);
  assert.equal(off.state, "off");
  await until(() => !relay.online(agentId));
  // the authenticator can be removed on the Mac with a current code only
  nextStep();
  await assert.rejects(rpc.call("totp.disable", { code: "000002" }, MAC), (e) => e.code === "E_OTP_BAD");
  nextStep();
  assert.equal((await rpc.call("totp.disable", { code: code() }, MAC)).enrolled, false);
  assert.equal(await d.ctx.keys.getSecret("totp"), null);
});
