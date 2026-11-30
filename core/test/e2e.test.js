import test from "node:test";
import assert from "node:assert/strict";
import * as e2e from "../src/remote/e2e.js";

test("e2e: relay sign-in signature", async () => {
  const id = await e2e.loadAgentIdentity(await e2e.createAgentIdentity());
  const n = e2e.nonce();
  const sig = await e2e.signChallenge(id.signKey, n);
  assert.equal(await e2e.verifyChallenge(id.signPub, n, sig), true);
  assert.equal(await e2e.verifyChallenge(id.signPub, e2e.nonce(), sig), false);
  assert.equal(id.agentId.length, 22);
});

test("e2e: pairing digits match on both sides and change with any key", async () => {
  const agent = await e2e.createAgentIdentity();
  const dev = await e2e.createDeviceKey();
  const other = await e2e.createDeviceKey();
  const an = e2e.nonce(), dn = e2e.nonce();
  const a = await e2e.pairSas({ agentDhPub: agent.dhPub, agentSignPub: agent.signPub, devicePub: dev.pub, agentNonce: an, deviceNonce: dn });
  const b = await e2e.pairSas({ agentDhPub: agent.dhPub, agentSignPub: agent.signPub, devicePub: dev.pub, agentNonce: an, deviceNonce: dn });
  const c = await e2e.pairSas({ agentDhPub: agent.dhPub, agentSignPub: agent.signPub, devicePub: other.pub, agentNonce: an, deviceNonce: dn });
  assert.match(a, /^\d{3} \d{3}$/); assert.equal(a, b); assert.notEqual(a, c);
  assert.equal(await e2e.pairCommit(dev.pub, dn), await e2e.pairCommit(dev.pub, dn));
  assert.notEqual(await e2e.pairCommit(dev.pub, dn), await e2e.pairCommit(other.pub, dn));
});

test("e2e: pair codes", async () => {
  const code = e2e.createPairCode();
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(await e2e.pairCodeHash(code), await e2e.pairCodeHash(code.toLowerCase().replace("-", " ")));
});

async function pairOfSessions() {
  const agent = await e2e.loadAgentIdentity(await e2e.createAgentIdentity());
  const dev = await e2e.createDeviceKey();
  const ae = await e2e.generateEphemeral(), de = await e2e.generateEphemeral();
  const agentNonce = e2e.nonce(), deviceNonce = e2e.nonce(), sid = "s1";
  const A = await e2e.createSession({ role: "agent", staticKey: agent.dhKey, theirStaticPub: dev.pub, ephemeralKey: ae.key, theirEphemeralPub: de.pub, agentNonce, deviceNonce, sid });
  const D = await e2e.createSession({ role: "device", staticKey: dev.pair.privateKey, theirStaticPub: agent.dhPub, ephemeralKey: de.key, theirEphemeralPub: ae.pub, agentNonce, deviceNonce, sid });
  return { A, D, agent, dev, ae, de, agentNonce, deviceNonce };
}

test("e2e: session round trip, replay and tamper refused", async () => {
  const { A, D } = await pairOfSessions();
  const f1 = await D.seal({ id: 1, method: "sys.ping" });
  assert.deepEqual(await A.open(f1), { id: 1, method: "sys.ping" });
  await assert.rejects(() => A.open(f1), /replayed/);
  const f2 = await D.seal({ id: 2 });
  await assert.rejects(() => A.open({ n: f2.n, c: f2.c.slice(0, -2) + (f2.c.endsWith("AA") ? "BB" : "AA") }));
  assert.deepEqual(await A.open(f2), { id: 2 });
  const back = await A.seal({ id: 1, result: { pong: 1 } });
  assert.deepEqual(await D.open(back), { id: 1, result: { pong: 1 } });
  // a frame sealed for one direction does not open in the other
  const own = await D.seal({ x: 1 });
  await assert.rejects(() => D.open(own));
});

test("e2e: a device the agent never paired cannot open a session", async () => {
  const { agent, ae, de, agentNonce, deviceNonce } = await pairOfSessions();
  const stranger = await e2e.createDeviceKey();
  const known = await e2e.createDeviceKey();
  const A = await e2e.createSession({ role: "agent", staticKey: agent.dhKey, theirStaticPub: known.pub, ephemeralKey: ae.key, theirEphemeralPub: de.pub, agentNonce, deviceNonce, sid: "s" });
  const S = await e2e.createSession({ role: "device", staticKey: stranger.pair.privateKey, theirStaticPub: agent.dhPub, ephemeralKey: de.key, theirEphemeralPub: ae.pub, agentNonce, deviceNonce, sid: "s" });
  const forged = await S.seal({ id: 1, method: "vault.transfer" });
  await assert.rejects(() => A.open(forged));
});
