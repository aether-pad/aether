/**
 * Hostile frames from the relay and from phones: unknown devices, replays,
 * tampering, oversized frames, frames that claim another device, strangers
 * holding a paired device id, session and rate limits, forged pairing frames,
 * and a relay that skips the sign-in steps.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";

const home = mkdtempSync(join(tmpdir(), "aether-remote-frames-"));
process.env.AETHER_HOME = home;
process.env.AETHER_KEYCHAIN = "memory";
process.env.AETHER_REMOTE_INSECURE = "1";

const remote = await import("../src/remote/index.js");
const { startDaemon } = await import("../src/daemon.js");
const { startMockRelay, createFakePhone, pairFakePhone } = await import("./helpers/mock-relay.js");
const e2e = await import("../src/remote/e2e.js");
const { createLink } = await import("../src/remote/link.js");

remote._test.linkTimers = { pingMs: 200, minBackoffMs: 50, maxBackoffMs: 200 };
remote._test.sessionLimits = { pendingMs: 400 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 4000) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error("timed out"); await sleep(15); } };
const MAC = { client: "desktop" };

let d, rpc, relay, phone, agentId, pings = 0;
const framesTo = (sid) => relay.fromAgent.filter((x) => x.f.t === "a" && x.f.sid === sid).map((x) => x.f.d);

before(async () => {
  relay = await startMockRelay();
  d = await startDaemon({ quiet: true, modules: ["sys", "remote"] });
  rpc = d.ctx.rpc;
  rpc.handle("memory.stats", async () => { pings++; return { total: pings }; });
  const s = await rpc.call("remote.enable", { on: true, relayUrl: relay.url }, MAC);
  agentId = s.agentId;
  await until(async () => (await rpc.call("remote.status", {}, MAC)).state === "online");
  ({ phone } = await pairFakePhone({ rpc, relay }));
});
after(async () => { phone?.close(); await d?.stop(); await relay?.close(); rmSync(home, { recursive: true, force: true }); });

async function freshOpen(deviceId, { eph, nonce } = {}) {
  const sid = e2e.b64u(e2e.random(16));
  const ek = await e2e.generateEphemeral();
  relay.toAgent(agentId, { t: "c", sid, deviceId, d: { k: "open", eph: eph ?? ek.pub, nonce: nonce ?? e2e.nonce() } });
  await relay.waitFor(() => framesTo(sid).length > 0);
  return { sid, reply: framesTo(sid)[0] };
}

test("a device the Mac never paired is rejected, and the refusal is logged", async () => {
  const stranger = await e2e.createDeviceKey();
  const { reply } = await freshOpen(stranger.deviceId);
  assert.deepEqual(reply, { k: "reject", reason: "unknown_device" });
  const log = await rpc.call("remote.log", { limit: 10 }, MAC);
  assert.ok(log.some((x) => x.method === "session.open" && x.device === "unknown device" && !x.ok));
});

test("malformed opens are rejected without touching anything", async () => {
  assert.deepEqual((await freshOpen(phone.deviceId, { eph: "not base64!" })).reply, { k: "reject", reason: "bad" });
  assert.deepEqual((await freshOpen(phone.deviceId, { eph: e2e.b64u(e2e.random(65)) })).reply, { k: "reject", reason: "bad" }, "not a point on the curve");
  assert.deepEqual((await freshOpen(phone.deviceId, { nonce: "x" })).reply, { k: "reject", reason: "bad" });
});

test("a replayed frame closes the session and is not run twice", async () => {
  const s = await phone.open(agentId);
  const before = pings;
  const f = await s.seal({ id: 1001, method: "memory.stats" });
  s.sendRaw({ k: "m", ...f });
  await until(() => pings === before + 1);
  s.sendRaw({ k: "m", ...f }); // the relay sends it again
  assert.equal(await s.waitClosed(), true);
  await sleep(100);
  assert.equal(pings, before + 1, "the replay did not run");
  await assert.rejects(s.call("sys.ping"), () => true);
});

test("an out-of-order frame closes the session", async () => {
  const s = await phone.open(agentId);
  const a = await s.seal({ id: 1, method: "sys.ping" });
  const b = await s.seal({ id: 2, method: "sys.ping" });
  s.sendRaw({ k: "m", ...b });
  await sleep(50);
  s.sendRaw({ k: "m", ...a });
  assert.equal(await s.waitClosed(), true);
});

test("a changed frame closes the session", async () => {
  const s = await phone.open(agentId);
  const f = await s.seal({ id: 1, method: "sys.ping" });
  const c = f.c.slice(0, 10) + (f.c[10] === "A" ? "B" : "A") + f.c.slice(11);
  s.sendRaw({ k: "m", n: f.n, c });
  assert.equal(await s.waitClosed(), true);
});

test("an oversized frame is dropped and closes the session", async () => {
  const s = await phone.open(agentId);
  s.sendRaw({ k: "m", n: 0, c: "A".repeat(1024 * 1024 * 1.5) });
  assert.equal(await s.waitClosed(), true);
  // above the relay frame cap the frame is not even parsed, and the daemon carries on
  const s2 = await phone.open(agentId);
  s2.sendRaw({ k: "m", n: 0, c: "A".repeat(9 * 1024 * 1024) });
  await sleep(300);
  assert.ok((await s2.call("sys.ping")).pong > 0);
  s2.close();
  await sleep(50);
});

test("a frame that names another device for an open session closes it", async () => {
  const s = await phone.open(agentId);
  const other = await e2e.createDeviceKey();
  const f = await s.seal({ id: 1, method: "sys.ping" });
  relay.toAgent(agentId, { t: "c", sid: s.sid, deviceId: other.deviceId, d: { k: "m", ...f } });
  assert.equal(await s.waitClosed(), true);
});

test("a stranger holding a paired device id gets nothing: the hello does not open and its frames end the session", async () => {
  const stranger = await e2e.createDeviceKey();
  const sid = e2e.b64u(e2e.random(16));
  const eph = await e2e.generateEphemeral();
  const dn = e2e.nonce();
  relay.toAgent(agentId, { t: "c", sid, deviceId: phone.deviceId, d: { k: "open", eph: eph.pub, nonce: dn } });
  await relay.waitFor(() => framesTo(sid).length > 0);
  const acc = framesTo(sid)[0];
  assert.equal(acc.k, "accept"); // the agent cannot tell yet
  const S = await e2e.createSession({ role: "device", staticKey: stranger.pair.privateKey, theirStaticPub: phone.agent.dhPub, ephemeralKey: eph.key, theirEphemeralPub: acc.eph, agentNonce: acc.nonce, deviceNonce: dn, sid });
  await assert.rejects(S.open({ n: acc.n, c: acc.c }), "the hello does not open with the wrong key");
  const before = pings;
  const forged = await S.seal({ id: 1, method: "memory.stats" });
  relay.toAgent(agentId, { t: "c", sid, deviceId: phone.deviceId, d: { k: "m", ...forged } });
  await relay.waitFor(() => framesTo(sid).some((x) => x.k === "close"));
  assert.equal(pings, before);
});

test("a session that never sends a frame expires; an open for an existing session id is ignored and leaves it alone", async () => {
  const { sid, reply } = await freshOpen(phone.deviceId);
  assert.equal(reply.k, "accept");
  await relay.waitFor(() => framesTo(sid).some((x) => x.k === "close"), 2000);
  const s = await phone.open(agentId);
  assert.ok((await s.call("sys.ping")).pong > 0);
  const n = framesTo(s.sid).length;
  const ek = await e2e.generateEphemeral();
  relay.toAgent(agentId, { t: "c", sid: s.sid, deviceId: phone.deviceId, d: { k: "open", eph: ek.pub, nonce: e2e.nonce() } });
  await sleep(100);
  assert.equal(framesTo(s.sid).length, n, "no answer on that session id");
  assert.ok((await s.call("sys.ping")).pong > 0, "the existing session still works");
  s.close();
  await sleep(50);
});

test("at most 4 live sessions; the fifth is busy", async () => {
  await sleep(50);
  const open = [];
  for (let i = 0; i < 4; i++) { const s = await phone.open(agentId); await s.call("sys.ping"); open.push(s); }
  await assert.rejects(phone.open(agentId), (e) => e.reason === "busy");
  open[0].close();
  await sleep(100);
  const s5 = await phone.open(agentId);
  await s5.call("sys.ping");
  for (const s of [...open.slice(1), s5]) s.close();
  await sleep(100);
});

test("30 calls a second per session", async () => {
  const s = await phone.open(agentId);
  const results = await Promise.allSettled(Array.from({ length: 45 }, () => s.call("sys.ping")));
  const limited = results.filter((r) => r.status === "rejected" && r.reason.code === "E_LIMIT").length;
  const ok = results.filter((r) => r.status === "fulfilled").length;
  assert.ok(ok <= 30 && ok >= 25, `ok ${ok}`);
  assert.equal(limited, 45 - ok);
  await sleep(1100);
  assert.ok((await s.call("sys.ping")).pong > 0, "fine again a second later");
  s.close();
});

test("garbage from the relay is ignored and the link stays up", async () => {
  for (const f of [{ t: "c" }, { t: "c", sid: "short" }, { t: "c", sid: "x".repeat(30), deviceId: phone.deviceId, d: "nope" }, { t: "c", sid: "y".repeat(30), deviceId: phone.deviceId, d: { k: "m", n: 0, c: "AA" } },
    { t: "pair.stored", rid: "r1", ok: true }, { t: "pair.reveal", rid: "r1", devicePub: phone.key.pub, nonce: e2e.nonce() }, { t: "pair.request", rid: "r9", account: { id: "dev_evil", label: "evil" }, deviceName: "x", commit: "A".repeat(43) },
    { t: "device.removed", deviceId: "nope" }, { t: "whatever" }, { t: "ready", paired: true, devices: [phone.deviceId, "planted"] }, [], 5, "x"]) {
    relay.toAgent(agentId, f);
  }
  await sleep(150);
  const st = await rpc.call("remote.status", {}, MAC);
  assert.equal(st.state, "online");
  assert.deepEqual(st.devices.map((x) => x.id), [phone.deviceId], "nothing was added by forged frames");
  assert.equal(st.pairing, undefined);
  assert.ok(relay.fromAgent.some((x) => x.f.t === "pair.result" && x.f.rid === "r9" && x.f.ok === false), "a request with no open code is refused");
  // an unknown session id gets a close back
  assert.ok(framesTo("y".repeat(30)).some((x) => x.k === "close"));
});

test("pairing: a reveal that does not match the commit shows no digits and pairs nothing", async () => {
  const st = await rpc.call("remote.pair.start", {}, MAC);
  const evil = await createFakePhone({ url: relay.url, account: "owner", deviceName: "Evil" });
  const dn = e2e.nonce();
  evil.send({ t: "pair.claim", code: st.pairing.code, deviceName: "Evil", commit: await e2e.pairCommit(evil.key.pub, dn) });
  const k = await evil.next((f) => f.t === "pair.key");
  const swapped = await e2e.createDeviceKey(); // reveal a different key than the one committed to
  evil.send({ t: "pair.reveal", rid: k.rid, devicePub: swapped.pub, nonce: dn });
  await relay.waitFor(() => relay.fromAgent.some((x) => x.f.t === "pair.result" && x.f.rid === k.rid));
  const res = relay.fromAgent.find((x) => x.f.t === "pair.result" && x.f.rid === k.rid).f;
  assert.equal(res.ok, false);
  const s = await rpc.call("remote.status", {}, MAC);
  assert.equal(s.pairing?.request, undefined);
  assert.equal(s.devices.length, 1);
  // a stored frame the owner never confirmed adds nothing
  relay.toAgent(agentId, { t: "pair.stored", rid: k.rid, ok: true });
  await sleep(50);
  assert.equal((await rpc.call("remote.status", {}, MAC)).devices.length, 1);
  // confirm with a wrong id is refused
  await assert.rejects(rpc.call("remote.pair.confirm", { id: k.rid, allow: true }, MAC), (e) => e.code === "E_NOT_FOUND");
  await rpc.call("remote.pair.cancel", {}, MAC);
  evil.close();
});

test("pairing: a request from another account is refused when the Mac already has an owner", async () => {
  const st = await rpc.call("remote.pair.start", {}, MAC);
  const other = await createFakePhone({ url: relay.url, account: "someoneelse", deviceName: "Other" });
  await assert.rejects(other.pair(st.pairing.code), /pairing refused/);
  assert.equal((await rpc.call("remote.status", {}, MAC)).pairing?.request, undefined);
  await rpc.call("remote.pair.cancel", {}, MAC);
  other.close();
});

test("the relay can only shrink trust: a ready without our device forgets it", async () => {
  relay.agents.get(agentId).devices.clear();
  relay.kick(agentId);
  await until(async () => (await rpc.call("remote.status", {}, MAC)).devices.length === 0, 5000);
  assert.equal((await rpc.call("remote.status", {}, MAC)).state, "online");
});

test("link: a relay that skips the challenge, sends a bad one, or refuses sign-in never gets the link online", async () => {
  const id = await e2e.loadAgentIdentity(await e2e.createAgentIdentity());
  for (const mode of ["ready-first", "bad-nonce", "error"]) {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise((r) => wss.once("listening", r));
    const got = [];
    wss.on("connection", (ws) => {
      ws.on("message", (b) => got.push(JSON.parse(String(b))));
      if (mode === "ready-first") ws.send(JSON.stringify({ t: "ready", paired: true, devices: [] }));
      if (mode === "bad-nonce") ws.send(JSON.stringify({ t: "challenge", nonce: "bad nonce!" }));
      if (mode === "error") { ws.send(JSON.stringify({ t: "challenge", nonce: e2e.nonce() })); setTimeout(() => ws.send(JSON.stringify({ t: "error", code: "E_AUTH", message: "<script>" })), 30); }
    });
    const states = [];
    const frames = [];
    const link = createLink({ url: () => `ws://127.0.0.1:${wss.address().port}`, identity: () => id, name: () => "T", version: "0", timers: { minBackoffMs: 5000 }, onState: (s) => states.push(s), onFrame: (f) => frames.push(f) });
    link.start();
    await sleep(250);
    assert.equal(link.connected, false, mode);
    assert.equal(states.some((s) => s.state === "online"), false, mode);
    if (mode === "error") { assert.equal(link.state, "error"); assert.equal(link.lastError.includes("<script>"), false); }
    if (mode === "ready-first") assert.equal(got.some((f) => f.t === "auth"), false, "no auth without a challenge");
    assert.equal(link.send({ t: "push", title: "x", body: "y" }), false, "nothing is sent before sign-in");
    link.stop();
    for (const c of wss.clients) c.terminate();
    await new Promise((r) => wss.close(r));
  }
});
