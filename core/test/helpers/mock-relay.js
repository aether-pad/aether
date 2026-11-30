/**
 * mock-relay.js — an in-memory V relay for tests (docs/REMOTE.md 2.1 and
 * 2.3), plus a fake phone built on the real e2e functions.
 *
 * Listens on 127.0.0.1 with an ephemeral port. The daemon must run with
 * AETHER_REMOTE_INSECURE=1 to accept its ws:// address. Sign-in on the
 * client side is the dev form: token "dev:<name>" is account "dev_<name>".
 *
 *   import { startMockRelay, createFakePhone } from "./helpers/mock-relay.js";
 *   const relay = await startMockRelay();
 *   // remote.enable { on: true, relayUrl: relay.url } on the daemon, then:
 *   const phone = await createFakePhone({ url: relay.url });
 *   const { sas, done } = await phone.pair(code);      // compare sas with remote.status pairing.request.sas
 *   const s = await phone.open(agentId);                // a sealed session
 *   await s.call("sys.ping");
 *
 * Hostile-test hooks: relay.toAgent(agentId, frame) injects any frame into the
 * agent socket; relay.fromAgent records every frame the agent sent; a session
 * exposes sendRaw(d) and seal(obj) to craft replays and forgeries.
 *
 * Run as a script to keep one up for manual checks:
 *   node core/test/helpers/mock-relay.js [--port 0]
 */
import { WebSocketServer, WebSocket } from "ws";
import * as e2e from "../../src/remote/e2e.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function startMockRelay({ port = 0, host = "127.0.0.1" } = {}) {
  const agents = new Map(); // agentId → { ws, signPub, name, owner: {id,label} | null, devices: Set, pair: {codeHash, expiresAt} | null }
  const clients = new Set(); // { ws, account: {id,label}, deviceId }
  const rids = new Map(); // rid → { client, agentId, deviceName }
  const fromAgent = []; // every frame an agent sent (tests read this)
  const pushes = [];
  const waiters = new Set();
  let ridSeq = 0;

  const send = (ws, obj) => { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); };
  const notify = () => { for (const w of [...waiters]) if (w.test()) { waiters.delete(w); w.resolve(); } };
  const agentOf = (ws) => [...agents.values()].find((a) => a.ws === ws);
  const agentsFor = (c) => [...agents.entries()].filter(([, a]) => a.owner?.id === c.account.id).map(([id, a]) => ({ id, name: a.name, online: !!a.ws && a.ws.readyState === WebSocket.OPEN, lastSeenAt: Date.now(), createdAt: 0, devices: a.devices.size, paired: a.devices.has(c.deviceId) }));

  const wss = new WebSocketServer({ host, port, maxPayload: 16 * 1024 * 1024 });
  wss.on("connection", (ws, req) => {
    ws.on("error", () => {}); // a peer that breaks the protocol just loses its socket
    const path = new URL(req.url, "http://x").pathname;
    if (path === "/api/agent") return onAgent(ws);
    if (path === "/api/client") return onClient(ws);
    ws.close(1008);
  });

  function onAgent(ws) {
    const challenge = e2e.nonce();
    let agentId = null;
    send(ws, { t: "challenge", nonce: challenge });
    ws.on("message", async (buf) => {
      let f; try { f = JSON.parse(String(buf)); } catch { return; }
      fromAgent.push({ at: Date.now(), agentId, f });
      notify();
      if (!agentId) {
        if (f.t !== "auth") return;
        const ok = typeof f.signPub === "string" && (await e2e.verifyChallenge(f.signPub, challenge, f.sig)) && (await e2e.keyId(f.signPub)) === f.agentId;
        if (!ok) { send(ws, { t: "error", code: "E_AUTH", message: "bad signature" }); ws.close(); return; }
        agentId = f.agentId;
        const prev = agents.get(agentId);
        if (prev?.ws && prev.ws !== ws) try { prev.ws.close(); } catch { /* */ }
        const a = prev || { owner: null, devices: new Set(), pair: null };
        Object.assign(a, { ws, signPub: f.signPub, name: String(f.name || "") });
        agents.set(agentId, a);
        send(ws, { t: "ready", paired: !!a.owner, ...(a.owner ? { owner: a.owner } : {}), devices: [...a.devices] });
        notify();
        return;
      }
      const a = agents.get(agentId);
      switch (f.t) {
        case "ping": send(ws, { t: "pong" }); return;
        case "pair.open": a.pair = { codeHash: f.codeHash, expiresAt: Math.min(Number(f.expiresAt) || 0, Date.now() + 5 * 60_000) }; send(ws, { t: "pair.opened", expiresAt: a.pair.expiresAt }); return;
        case "pair.close": a.pair = null; return;
        case "pair.key": { const r = rids.get(f.rid); if (r) send(r.client.ws, { t: "pair.key", rid: f.rid, agentId, signPub: f.signPub, dhPub: f.dhPub, nonce: f.nonce }); return; }
        case "pair.result": {
          const r = rids.get(f.rid); if (!r) return;
          rids.delete(f.rid);
          if (!f.ok) { send(r.client.ws, { t: "pair.result", rid: f.rid, ok: false, code: f.reason || "E_REJECTED" }); return; }
          if (a.owner && a.owner.id !== r.client.account.id) { send(ws, { t: "pair.stored", rid: f.rid, ok: false, code: "E_OWNED" }); send(r.client.ws, { t: "pair.result", rid: f.rid, ok: false, code: "E_OWNED" }); return; }
          a.owner = r.client.account;
          a.devices.add(f.deviceId);
          a.pair = null;
          send(ws, { t: "pair.stored", rid: f.rid, ok: true });
          send(r.client.ws, { t: "pair.result", rid: f.rid, ok: true, agent: { id: agentId, name: a.name } });
          return;
        }
        case "a": { for (const c of clients) if (c.sessions?.has(f.sid) && c.sessions.get(f.sid) === agentId) send(c.ws, { t: "a", agentId, sid: f.sid, d: f.d }); return; }
        case "push": pushes.push({ at: Date.now(), agentId, title: f.title, body: f.body, tag: f.tag, url: f.url }); notify(); return;
        case "device.remove": a.devices.delete(f.deviceId); return;
        case "unpair": a.owner = null; a.devices.clear(); return;
        default: return;
      }
    });
    ws.on("close", () => { const a = agentOf(ws); if (a) { a.ws = null; a.pair = null; for (const c of clients) for (const [sid, id] of c.sessions || []) if (agents.get(id) === a) send(c.ws, { t: "a.gone", agentId: id }); } notify(); });
  }

  function onClient(ws) {
    const c = { ws, account: null, deviceId: null, sessions: new Map() };
    ws.on("message", async (buf) => {
      let f; try { f = JSON.parse(String(buf)); } catch { return; }
      if (f.t === "auth") {
        const m = /^dev:([\w-]{1,40})$/.exec(String(f.token || ""));
        if (!m) { send(ws, { t: "error", code: "E_AUTH" }); ws.close(); return; }
        c.account = { id: "dev_" + m[1], label: m[1] + "@dev" };
        c.deviceId = typeof f.deviceId === "string" ? f.deviceId : null;
        clients.add(c);
        send(ws, { t: "ready", user: c.account, agents: agentsFor(c) });
        return;
      }
      if (!c.account) return;
      if (f.t === "pair.claim") {
        const hash = await e2e.pairCodeHash(f.code);
        const hit = [...agents.entries()].find(([, a]) => a.pair && a.pair.codeHash === hash && a.pair.expiresAt > Date.now() && a.ws);
        if (!hit) { send(ws, { t: "pair.error", code: "E_CODE" }); return; }
        const rid = "r" + ++ridSeq;
        rids.set(rid, { client: c, agentId: hit[0] });
        send(hit[1].ws, { t: "pair.request", rid, account: c.account, deviceName: String(f.deviceName || ""), commit: f.commit });
        return;
      }
      if (f.t === "pair.reveal") {
        const r = rids.get(f.rid); if (!r || r.client !== c) return;
        send(agents.get(r.agentId)?.ws, { t: "pair.reveal", rid: f.rid, devicePub: f.devicePub, nonce: f.nonce });
        return;
      }
      if (f.t === "c") {
        const a = agents.get(f.agentId);
        if (!a || a.owner?.id !== c.account.id || !a.devices.has(c.deviceId)) { send(ws, { t: "error", code: "E_NOT_FOUND" }); return; }
        c.sessions.set(f.sid, f.agentId);
        send(a.ws, { t: "c", sid: f.sid, deviceId: c.deviceId, d: f.d });
        return;
      }
    });
    ws.on("close", () => { clients.delete(c); for (const [sid, id] of c.sessions) send(agents.get(id)?.ws, { t: "c.gone", sid }); });
  }

  await new Promise((r) => wss.once("listening", r));
  const addr = wss.address();
  const url = `ws://${host}:${addr.port}`;

  return {
    url, port: addr.port, agents, pushes, fromAgent,
    /** Inject any frame into an agent's socket (hostile relay tests). */
    toAgent(agentId, frame) { send(agents.get(agentId)?.ws, frame); },
    online: (agentId) => { const a = agents.get(agentId); return !!a?.ws && a.ws.readyState === WebSocket.OPEN; },
    /** Wait until test() is true (it is re-checked on every frame), or time out. */
    waitFor(test, ms = 5000) {
      if (test()) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const w = { test, resolve };
        waiters.add(w);
        const tm = setTimeout(() => { waiters.delete(w); reject(new Error("mock relay: timed out waiting")); }, ms);
        w.resolve = () => { clearTimeout(tm); resolve(); };
        // also poll, for conditions that change outside frames
        const poll = setInterval(() => { if (!waiters.has(w)) return clearInterval(poll); if (test()) { waiters.delete(w); clearInterval(poll); w.resolve(); } }, 20);
      });
    },
    /** Drop the agent socket (the agent should reconnect). */
    kick(agentId) { try { agents.get(agentId)?.ws?.terminate(); } catch { /* */ } },
    async close() {
      for (const c of wss.clients) try { c.terminate(); } catch { /* */ }
      await new Promise((r) => wss.close(() => r()));
    },
  };
}

/**
 * A fake phone: signs in to the relay as `account`, keeps one device key, can
 * pair with a code and open sealed sessions.
 */
export async function createFakePhone({ url, account = "owner", deviceName = "Test phone", deviceKey, origin } = {}) {
  const key = deviceKey || (await e2e.createDeviceKey());
  // The real relay only takes a phone socket from its own page, so a test against it passes that page's origin.
  const ws = new WebSocket(url + "/api/client", { maxPayload: 16 * 1024 * 1024, ...(origin ? { origin } : {}) });
  ws.on("error", () => {});
  const inbox = [];
  const listeners = new Set();
  ws.on("message", (buf) => { let f; try { f = JSON.parse(String(buf)); } catch { return; } inbox.push(f); for (const l of [...listeners]) l(f); });
  await new Promise((r, j) => { ws.once("open", r); ws.once("error", j); });
  const send = (obj) => ws.send(JSON.stringify(obj));
  const next = (pred, ms = 5000) => new Promise((resolve, reject) => {
    const hit = inbox.find(pred);
    if (hit) { inbox.splice(inbox.indexOf(hit), 1); return resolve(hit); }
    const l = (f) => { if (pred(f)) { listeners.delete(l); clearTimeout(tm); inbox.splice(inbox.indexOf(f), 1); resolve(f); } };
    const tm = setTimeout(() => { listeners.delete(l); reject(new Error("fake phone: timed out")); }, ms);
    listeners.add(l);
  });
  send({ t: "auth", token: "dev:" + account, deviceId: key.deviceId });
  const ready = await next((f) => f.t === "ready" || f.t === "error");
  if (ready.t !== "ready") throw new Error("fake phone: sign-in refused");
  let sidSeq = 0;

  const phone = {
    key, deviceId: key.deviceId, ws, inbox, next, send,
    /** Type the code. → { sas, agentId, done: Promise<pair.result> } once both sides can show the digits. */
    async pair(code) {
      const deviceNonce = e2e.nonce();
      send({ t: "pair.claim", code, deviceName, commit: await e2e.pairCommit(key.pub, deviceNonce) });
      const k = await next((f) => f.t === "pair.key" || f.t === "pair.error" || (f.t === "pair.result" && f.ok === false));
      if (k.t !== "pair.key") throw Object.assign(new Error("pairing refused: " + (k.code || "")), { frame: k });
      send({ t: "pair.reveal", rid: k.rid, devicePub: key.pub, nonce: deviceNonce });
      const sas = await e2e.pairSas({ agentDhPub: k.dhPub, agentSignPub: k.signPub, devicePub: key.pub, agentNonce: k.nonce, deviceNonce });
      phone.agent = { id: k.agentId, signPub: k.signPub, dhPub: k.dhPub };
      return { sas, agentId: k.agentId, rid: k.rid, done: next((f) => f.t === "pair.result" && f.rid === k.rid, 20_000) };
    },
    /** Open a sealed session. → session { hello, call, sub, events, seal, sendRaw, close, sid } */
    async open(agentId = phone.agent?.id, { agentDhPub = phone.agent?.dhPub, sid } = {}) {
      sid = sid || e2e.b64u(e2e.random(16)) || "s" + ++sidSeq;
      const eph = await e2e.generateEphemeral();
      const deviceNonce = e2e.nonce();
      send({ t: "c", agentId, sid, d: { k: "open", eph: eph.pub, nonce: deviceNonce } });
      const acc = await next((f) => f.t === "a" && f.sid === sid && (f.d?.k === "accept" || f.d?.k === "reject" || f.d?.k === "close"));
      if (acc.d.k !== "accept") throw Object.assign(new Error("session refused: " + (acc.d.reason || acc.d.k)), { reason: acc.d.reason || acc.d.k });
      const S = await e2e.createSession({ role: "device", staticKey: key.pair.privateKey, theirStaticPub: agentDhPub, ephemeralKey: eph.key, theirEphemeralPub: acc.d.eph, agentNonce: acc.d.nonce, deviceNonce, sid });
      const first = await S.open({ n: acc.d.n, c: acc.d.c });
      const events = [];
      const pending = new Map();
      let closed = false, nextId = 1, chain = Promise.resolve();
      const l = (f) => {
        if (f.t !== "a" || f.sid !== sid) return;
        if (f.d?.k === "close" || f.d?.k === "reject") { closed = true; for (const p of pending.values()) p.reject(Object.assign(new Error("session closed"), { code: "CLOSED" })); pending.clear(); return; }
        if (f.d?.k !== "m") return;
        chain = chain.then(async () => {
          let m; try { m = await S.open({ n: f.d.n, c: f.d.c }); } catch { return; }
          if (m.event) { events.push(m); return; }
          if (m.hello && m.id === undefined) { session.hello = m.hello; return; } // the Mac changed a switch
          const p = pending.get(m.id); if (!p) return;
          pending.delete(m.id);
          if (m.error) p.reject(Object.assign(new Error(m.error.message), { code: m.error.code })); else p.resolve(m.result);
        });
      };
      listeners.add(l);
      let outChain = Promise.resolve();
      const session = {
        sid, hello: first.hello, events, crypto: S,
        get closed() { return closed; },
        async seal(obj) { return S.seal(obj); },
        sendRaw(d, extra = {}) { send({ t: "c", agentId, sid, d, ...extra }); },
        call(method, params = {}, { timeoutMs = 5000 } = {}) {
          const id = nextId++;
          const p = new Promise((resolve, reject) => {
            pending.set(id, { resolve, reject });
            setTimeout(() => { if (pending.delete(id)) reject(Object.assign(new Error("fake phone: call timed out: " + method), { code: "TIMEOUT" })); }, timeoutMs);
          });
          outChain = outChain.then(async () => { const f = await S.seal({ id, method, params }); send({ t: "c", agentId, sid, d: { k: "m", ...f } }); });
          return p;
        },
        sub: (topics) => session.call("sub", { topics }),
        close() { closed = true; listeners.delete(l); send({ t: "c", agentId, sid, d: { k: "close" } }); },
        waitClosed: async (ms = 3000) => { const t0 = Date.now(); while (!closed && Date.now() - t0 < ms) await sleep(20); return closed; },
      };
      return session;
    },
    close() { try { ws.close(); } catch { /* */ } },
  };
  return phone;
}

/**
 * Run the whole pairing from both ends: the Mac side through rpc.call as the
 * desktop app, the phone side with a fake phone. The daemon must already be
 * enabled and online against `relay`. → { phone, agentId, deviceId, sas }
 */
export async function pairFakePhone({ rpc, relay, account = "owner", deviceName = "Test phone", allow = true } = {}) {
  const mac = { client: "desktop" };
  const st = await rpc.call("remote.pair.start", {}, mac);
  const phone = await createFakePhone({ url: relay.url, account, deviceName });
  const p = await phone.pair(st.pairing.code);
  let req;
  for (let i = 0; i < 250 && !req; i++) { req = (await rpc.call("remote.status", {}, mac)).pairing?.request; if (!req) await sleep(20); }
  if (!req) throw new Error("pairFakePhone: the Mac never showed the request");
  if (req.sas !== p.sas) throw new Error("pairFakePhone: the six digits differ");
  await rpc.call("remote.pair.confirm", { id: req.id, allow }, mac);
  const result = await p.done;
  return { phone, agentId: p.agentId, deviceId: phone.deviceId, sas: p.sas, result };
}

if (import.meta.main) {
  const i = process.argv.indexOf("--port");
  const relay = await startMockRelay({ port: i > 0 ? Number(process.argv[i + 1]) || 0 : 0 });
  console.log(relay.url);
  process.on("SIGTERM", async () => { await relay.close(); process.exit(0); });
  process.on("SIGINT", async () => { await relay.close(); process.exit(0); });
}
