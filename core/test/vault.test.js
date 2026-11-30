/**
 * The vault module end to end against a fake Solana (helpers/mock-solana.js):
 * the seed is made once and kept only in the Keychain, wallets, the TRADE_W
 * address, moves inside the fence from every caller type, dry runs, arming,
 * the agent's authority and daily cap, the recovery phrase screens, and that
 * no secret reaches the database, a log line, an event or a result.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorld, fakeAddress } from "./helpers/mock-solana.js";

const home = mkdtempSync(join(tmpdir(), "aether-vault-"));
process.env.AETHER_HOME = home;
process.env.AETHER_KEYCHAIN = "memory";
delete process.env.AETHER_KEY_RPC_URL;

const { startDaemon } = await import("../src/daemon.js");
const vaultMod = await import("../src/vault/index.js");
const { createSigner } = await import("../src/vault/signer.js");
const { mnemonicToSeed, walletKey, isMnemonic } = await import("../src/vault/seed.js");

const world = createWorld();
let d, rpc, keys, phrase, words;
const events = [], logs = [];
const MAC = { client: "cli" }, DESK = { client: "desktop" }, AGENT = { client: "agent" }, PHONE = { client: "remote", device: { id: "d1", name: "phone" } }, PHONE_OTP = { ...PHONE, otp: true };
const WEAK = [{ client: "telegram" }, { client: "voice" }, { client: "internal" }, {}];
const OUTSIDE = fakeAddress("outside");
const TRADE_W = fakeAddress("gmgn-wallet");
const code = (c) => (e) => e.code === c;

before(async () => {
  d = await startDaemon({ quiet: true, modules: ["sys"] });
  d.ctx.bus.on("*", (e) => { if (e.event.startsWith("vault.")) events.push(e); if (e.event === "log.line") logs.push(e.data.msg); });
  await vaultMod.register(d.ctx, { fetch: world.fetch, sleep: async () => {} });
  rpc = d.ctx.rpc; keys = d.ctx.keys;
  phrase = await keys.getSecret("master_seed");
  words = phrase.split(" ");
});
after(async () => { await d.stop(); rmSync(home, { recursive: true, force: true }); });

test("a 12-word recovery phrase is made on first start and kept in the Keychain", async () => {
  assert.ok(isMnemonic(phrase));
  assert.equal(words.length, 12);
  const s = await rpc.call("vault.status", {}, MAC);
  assert.equal(s.ready, true);
  assert.equal(s.seedBackedUp, false);
  assert.equal(s.armed, false);
  assert.equal(s.rpc, "public");
  assert.equal(s.maxWallets, 20);
  assert.equal(s.vault.address, walletKey(mnemonicToSeed(phrase), 0).address, "vault = m/44'/501'/0'/0'");
  assert.equal(s.vault.role, "vault");
  assert.equal(s.gmgn, null);
  assert.equal(d.ctx.services.vault.ready(), true);
  assert.equal(d.ctx.services.vault.vaultAddress(), s.vault.address);
});

test("the signer never makes a second phrase over one that is on record", async () => {
  const store = new Map();
  const fake = { getSecret: async (n) => store.get(n) ?? null, setSecret: async (n, v) => { store.set(n, v); }, hasSecret: async (n) => store.has(n) };
  const s = createSigner(fake);
  const first = await s.ensure();
  assert.equal(first.created, true);
  const again = await s.ensure({ known: first.vault });
  assert.equal(again.created, false);
  assert.equal(again.vault, first.vault);
  const saved = store.get("master_seed");
  store.delete("master_seed"); // the Keychain gives nothing back
  await assert.rejects(s.ensure({ known: first.vault }), /could not be read/);
  assert.equal(store.has("master_seed"), false, "no new phrase was written");
  store.set("master_seed", "legal winner thank year wave sausage worth useful legal winner thank yellow"); // a different phrase
  await assert.rejects(s.ensure({ known: first.vault }), /does not match/);
  store.set("master_seed", saved);
  await assert.rejects(s.sign([{ index: 1, address: first.vault }], new Uint8Array([1])), /does not match/, "an index must derive to its recorded address");
});

test("only the Mac or a phone with a code can make bundle wallets; never the agent", async () => {
  for (const meta of [AGENT, ...WEAK]) await assert.rejects(rpc.call("vault.wallet.create", {}, meta), code("E_FORBIDDEN"), JSON.stringify(meta));
  await assert.rejects(rpc.call("vault.wallet.create", {}, PHONE), code("E_OTP_REQUIRED"));
  let s = await rpc.call("vault.wallet.create", { label: "alpha" }, MAC);
  assert.equal(s.wallets.length, 1);
  assert.equal(s.wallets[0].label, "alpha");
  assert.equal(s.wallets[0].index, 1);
  assert.equal(s.wallets[0].address, walletKey(mnemonicToSeed(phrase), 1).address);
  s = await rpc.call("vault.wallet.create", { count: 2 }, DESK);
  s = await rpc.call("vault.wallet.create", {}, PHONE_OTP);
  assert.equal(s.wallets.length, 4);
  assert.deepEqual(s.wallets.map((w) => w.index), [1, 2, 3, 4]);
  assert.ok(s.wallets.every((w) => w.active && w.role === "bundle"));
  await assert.rejects(rpc.call("vault.wallet.create", { label: "ALPHA" }, MAC), /already has that label/);
  await assert.rejects(rpc.call("vault.wallet.create", { count: 17 }, MAC), code("E_LIMIT"));
  await assert.rejects(rpc.call("vault.wallet.create", { count: 0 }, MAC), code("E_BAD_REQUEST"));
  await assert.rejects(rpc.call("vault.wallet.create", { label: "x".repeat(40) }, MAC), code("E_BAD_REQUEST"));
});

test("labels and on/off: Mac, or a phone with a code; never the agent", async () => {
  const s0 = await rpc.call("vault.status", {}, MAC);
  const w4 = s0.wallets[3].address;
  await assert.rejects(rpc.call("vault.wallet.set", { address: w4, active: false }, AGENT), code("E_FORBIDDEN"));
  await assert.rejects(rpc.call("vault.wallet.set", { address: w4, active: false }, { client: "telegram" }), code("E_FORBIDDEN"));
  await assert.rejects(rpc.call("vault.wallet.set", { address: w4, active: false }, PHONE), code("E_OTP_REQUIRED"));
  let s = await rpc.call("vault.wallet.set", { address: w4, active: false }, PHONE_OTP);
  assert.equal(s.wallets[3].active, false);
  s = await rpc.call("vault.wallet.set", { address: w4, label: "spare" }, MAC);
  assert.equal(s.wallets[3].label, "spare");
  await assert.rejects(rpc.call("vault.wallet.set", { address: s.vault.address, active: false }, MAC), code("E_BAD_REQUEST"));
  await assert.rejects(rpc.call("vault.wallet.set", { address: OUTSIDE, active: true }, MAC), code("E_NOT_FOUND"));
  assert.equal(d.ctx.services.vault.activeWallets().length, 3);
  assert.equal(d.ctx.services.vault.wallets().length, 4);
});

test("the trading wallet is set on the Mac only, and lands in trench.liveWallet", async () => {
  for (const meta of [AGENT, PHONE_OTP, ...WEAK]) await assert.rejects(rpc.call("vault.gmgn.set", { address: TRADE_W }, meta), code("E_FORBIDDEN"));
  await assert.rejects(rpc.call("vault.gmgn.set", { address: "not-an-address" }, MAC), code("E_BAD_REQUEST"));
  const own = (await rpc.call("vault.status", {}, MAC)).wallets[0].address;
  await assert.rejects(rpc.call("vault.gmgn.set", { address: own }, MAC), /own wallets/);
  const s = await rpc.call("vault.gmgn.set", { address: TRADE_W }, MAC);
  assert.equal(s.gmgn.address, TRADE_W);
  assert.equal(s.gmgn.role, "gmgn");
  assert.equal(s.gmgn.index, -1);
  assert.equal(d.ctx.config.get("trench").liveWallet, TRADE_W);
  assert.equal(d.ctx.services.vault.gmgnAddress(), TRADE_W);
  assert.ok(d.ctx.services.vault.isInside(TRADE_W));
  assert.ok(!d.ctx.services.vault.isInside(OUTSIDE));
});

const setup = async () => {
  const s = await rpc.call("vault.status", {}, MAC);
  return { vault: s.vault.address, w: s.wallets.map((x) => x.address) };
};

test("a transfer inside the fence is a dry run while disarmed: signed, simulated, not sent", async () => {
  const { vault, w } = await setup();
  world.setBalance(vault, 2);
  const sentBefore = world.S.sent.length;
  const t = await rpc.call("vault.transfer", { from: vault, to: w[0], sol: 0.5 }, MAC);
  assert.equal(t.status, "dry_run");
  assert.equal(t.kind, "fund");
  assert.equal(t.sol, 0.5);
  assert.equal(t.by, "owner");
  assert.equal(t.via, "cli");
  assert.equal(t.error, undefined);
  assert.equal(t.sig, undefined);
  assert.equal(world.S.sent.length, sentBefore, "nothing sent");
  assert.ok(world.S.rpcCalls.includes("simulateTransaction"));
  assert.equal(world.balance(vault), 2, "no balance moved");
  assert.ok(events.some((e) => e.event === "vault.transfer" && e.data.id === t.id));
  const list = await rpc.call("vault.transfers", {}, PHONE);
  assert.equal(list[0].id, t.id);
  // to the trading wallet
  assert.equal((await rpc.call("vault.transfer", { from: vault, to: TRADE_W, sol: "all" }, MAC)).kind, "to_gmgn");
});

test("the fence holds for every caller: never from the trading wallet, never outside except a typed withdrawal on the Mac", async () => {
  const { vault, w } = await setup();
  const all = [MAC, DESK, AGENT, PHONE, PHONE_OTP, ...WEAK];
  await rpc.call("vault.authority", { on: true, dailySol: 100 }, MAC); // even an agent with authority
  for (const meta of all) {
    await assert.rejects(rpc.call("vault.transfer", { from: vault, to: OUTSIDE, sol: 0.1 }, meta), (e) => ["E_FORBIDDEN", "E_OTP_REQUIRED"].includes(e.code), "outside " + JSON.stringify(meta));
    await assert.rejects(rpc.call("vault.transfer", { from: TRADE_W, to: vault, sol: 0.1 }, meta), (e) => ["E_FORBIDDEN", "E_OTP_REQUIRED"].includes(e.code), "from gmgn " + JSON.stringify(meta));
    await assert.rejects(rpc.call("vault.transfer", { from: OUTSIDE, to: vault, sol: 0.1 }, meta), (e) => ["E_FORBIDDEN", "E_OTP_REQUIRED"].includes(e.code));
    await assert.rejects(rpc.call("vault.distribute", { solEach: 0.1, wallets: [OUTSIDE] }, meta), (e) => ["E_FORBIDDEN", "E_OTP_REQUIRED", "E_BAD_REQUEST"].includes(e.code));
    if (meta.client !== "cli" && meta.client !== "desktop") {
      await assert.rejects(rpc.call("vault.withdraw", { from: vault, to: OUTSIDE, sol: 0.1, confirm: "WITHDRAW" }, meta), code("E_FORBIDDEN"), "withdraw " + JSON.stringify(meta));
    }
  }
  await rpc.call("vault.authority", { on: false }, MAC);
  await assert.rejects(rpc.call("vault.withdraw", { from: vault, to: OUTSIDE, sol: 0.1 }, MAC), /WITHDRAW/);
  await assert.rejects(rpc.call("vault.withdraw", { from: vault, to: OUTSIDE, sol: 0.1, confirm: "withdraw" }, MAC), /WITHDRAW/);
  await assert.rejects(rpc.call("vault.withdraw", { from: TRADE_W, to: OUTSIDE, sol: 0.1, confirm: "WITHDRAW" }, MAC), /no key/);
  const wd = await rpc.call("vault.withdraw", { from: vault, to: OUTSIDE, sol: 0.1, confirm: "WITHDRAW" }, MAC);
  assert.equal(wd.kind, "withdraw");
  assert.equal(wd.status, "dry_run");
  // phone with a code: inside is fine
  assert.equal((await rpc.call("vault.transfer", { from: w[0], to: w[1], sol: 0.01 }, PHONE_OTP)).via, "remote");
  // bad amounts
  for (const sol of [0, -1, "x", null, Infinity]) await assert.rejects(rpc.call("vault.transfer", { from: vault, to: w[0], sol }, MAC), code("E_BAD_REQUEST"));
});

test("a trading wallet address changed outside the vault screen is no longer inside the fence", async () => {
  const { vault } = await setup();
  const other = fakeAddress("swapped-gmgn");
  d.ctx.config.set("trench", { liveWallet: other }); // e.g. through the generic settings call
  assert.equal(d.ctx.services.vault.gmgnAddress(), "");
  await assert.rejects(rpc.call("vault.transfer", { from: vault, to: other, sol: 0.1 }, MAC), /changed outside/);
  await assert.rejects(rpc.call("vault.transfer", { from: vault, to: TRADE_W, sol: 0.1 }, MAC), code("E_FORBIDDEN"));
  assert.equal((await rpc.call("vault.status", {}, MAC)).gmgn, null);
  await rpc.call("vault.gmgn.set", { address: TRADE_W }, MAC);
  assert.equal(d.ctx.services.vault.gmgnAddress(), TRADE_W);
});

test("dry runs report what a real transfer would refuse; amounts respect the fee and rent", async () => {
  const { vault, w } = await setup();
  world.setBalance(vault, 1);
  const tooMuch = await rpc.call("vault.transfer", { from: vault, to: w[0], sol: 1 }, MAC);
  assert.equal(tooMuch.status, "dry_run");
  assert.match(tooMuch.error, /Not enough SOL/);
  const dust = await rpc.call("vault.transfer", { from: vault, to: w[0], sol: 0.9995 }, MAC);
  assert.match(dust.error, /below the/);
  const tiny = await rpc.call("vault.transfer", { from: vault, to: w[1], sol: 0.0001 }, MAC);
  assert.match(tiny.error, /new wallet/);
  const all = await rpc.call("vault.transfer", { from: vault, to: w[0], sol: "all" }, MAC);
  assert.equal(all.sol, 0.999995);
  assert.equal(all.error, undefined);
  world.setBalance(w[2], 0);
  await assert.rejects(rpc.call("vault.transfer", { from: w[2], to: vault, sol: "all" }, MAC), /nothing to send/);
});

test("distribute is one transaction to each active bundle wallet; sweep brings them home", async () => {
  const { vault, w } = await setup();
  world.setBalance(vault, 5);
  const rows = await rpc.call("vault.distribute", { solEach: 0.2 }, MAC);
  assert.equal(rows.length, 3, "three active wallets");
  assert.ok(rows.every((r) => r.kind === "distribute" && r.status === "dry_run" && r.from === vault && r.sol === 0.2));
  assert.deepEqual(rows.map((r) => r.to), [w[0], w[1], w[2]]);
  const listed = await rpc.call("vault.distribute", { solEach: 0.1, wallets: [w[3]] }, MAC);
  assert.equal(listed.length, 1);
  await assert.rejects(rpc.call("vault.distribute", { solEach: 0.1, wallets: [TRADE_W] }, MAC), /bundle wallets/);
  await assert.rejects(rpc.call("vault.distribute", { solEach: "all" }, MAC), code("E_BAD_REQUEST"));
  for (const a of w) world.setBalance(a, 0.3);
  world.setBalance(w[3], 0);
  const swept = await rpc.call("vault.sweep", {}, MAC);
  assert.equal(swept.length, 3, "the empty wallet is skipped");
  assert.ok(swept.every((r) => r.kind === "sweep" && r.to === vault && r.sol === 0.299995));
});

test("arming needs the Mac, the typed phrase and a confirmed backup; a phone may disarm", async () => {
  for (const meta of [AGENT, PHONE_OTP, ...WEAK]) await assert.rejects(rpc.call("vault.arm", { on: true, confirm: "ARM VAULT" }, meta), code("E_FORBIDDEN"));
  await assert.rejects(rpc.call("vault.arm", { on: true }, MAC), /ARM VAULT/);
  await assert.rejects(rpc.call("vault.arm", { on: true, confirm: "ARM VAULT" }, MAC), code("E_CONFIG"));
  // recovery phrase: Mac only, typed phrase, and a code once an authenticator is enrolled
  for (const meta of [AGENT, PHONE_OTP, ...WEAK]) await assert.rejects(rpc.call("vault.seed.reveal", { confirm: "SHOW SEED" }, meta), code("E_FORBIDDEN"));
  await assert.rejects(rpc.call("vault.seed.reveal", { confirm: "show seed" }, MAC), /SHOW SEED/);
  const used = [];
  d.ctx.services.totp = { enrolled: () => true, verify: (c) => { used.push(c); return c === "123456" ? { ok: true } : { ok: false, reason: "bad" }; } };
  await assert.rejects(rpc.call("vault.seed.reveal", { confirm: "SHOW SEED" }, MAC), code("E_OTP_REQUIRED"));
  await assert.rejects(rpc.call("vault.seed.reveal", { confirm: "SHOW SEED", code: "000000" }, MAC), code("E_OTP_BAD"));
  const shown = await rpc.call("vault.seed.reveal", { confirm: "SHOW SEED", code: "123456" }, MAC);
  assert.deepEqual(shown.words, words);
  delete d.ctx.services.totp;
  // the backup check
  for (const meta of [AGENT, PHONE_OTP]) await assert.rejects(rpc.call("vault.seed.confirm", { words: { 1: words[0], 5: words[4], 9: words[8] } }, meta), code("E_FORBIDDEN"));
  await assert.rejects(rpc.call("vault.seed.confirm", { words: { 1: words[0], 5: words[4] } }, MAC), /at least three/);
  await assert.rejects(rpc.call("vault.seed.confirm", { words: { 1: words[0], 5: words[4], 9: "zoo" === words[8] ? "abandon" : "zoo" } }, MAC), /do not match/);
  const s = await rpc.call("vault.seed.confirm", { words: { 1: words[0], 5: words[4].toUpperCase(), 12: words[11] } }, MAC);
  assert.equal(s.seedBackedUp, true);
  // now arm
  const armed = await rpc.call("vault.arm", { on: true, confirm: "ARM VAULT" }, DESK);
  assert.equal(armed.armed, true);
  assert.equal(d.ctx.services.vault.armed(), true);
  for (const meta of [AGENT, ...WEAK]) await assert.rejects(rpc.call("vault.arm", { on: false }, meta), code("E_FORBIDDEN"));
  assert.equal((await rpc.call("vault.arm", { on: false }, PHONE)).armed, false);
  await rpc.call("vault.arm", { on: true, confirm: "ARM VAULT" }, MAC);
});

test("armed: a real transfer is sent with a valid signature, confirmed, and marks the vault exercised", async () => {
  const { vault, w } = await setup();
  world.setBalance(vault, 3);
  world.setBalance(w[0], 0);
  const before = (await rpc.call("vault.status", {}, MAC)).exercised;
  assert.equal(before, false);
  await assert.rejects(rpc.call("vault.transfer", { from: vault, to: w[0], sol: 5 }, MAC), /Not enough SOL/, "armed: problems are refused");
  const t = await rpc.call("vault.transfer", { from: vault, to: w[0], sol: 1 }, MAC);
  assert.equal(t.status, "confirmed");
  assert.ok(t.sig && world.S.sent.includes(t.sig), "the mock verified the signature before accepting it");
  assert.equal(world.balance(w[0]), 1);
  assert.equal(world.balance(vault), 3 - 1 - 0.000005);
  const s = await rpc.call("vault.status", {}, MAC);
  assert.equal(s.exercised, true);
  assert.equal(s.wallets[0].sol, 1, "balances refreshed after the move");
  // a sweep sends each bundle wallet home for real
  const swept = await rpc.call("vault.sweep", { wallets: [w[0]] }, MAC);
  assert.equal(swept[0].status, "confirmed");
  assert.equal(world.balance(w[0]), 0);
  await rpc.call("vault.arm", { on: false }, MAC);
});

test("the agent moves money only with authority, inside the daily cap (dry runs count)", async () => {
  const { vault, w } = await setup();
  world.setBalance(vault, 10);
  await assert.rejects(rpc.call("vault.transfer", { from: vault, to: w[0], sol: 0.1 }, AGENT), code("E_FORBIDDEN"));
  for (const meta of [AGENT, PHONE_OTP, ...WEAK]) await assert.rejects(rpc.call("vault.authority", { on: true, dailySol: 1 }, meta), code("E_FORBIDDEN"));
  await assert.rejects(rpc.call("vault.authority", { on: true, dailySol: 0 }, MAC), code("E_BAD_REQUEST"));
  let s = await rpc.call("vault.authority", { on: true, dailySol: 1 }, MAC);
  assert.deepEqual(s.agent, { authority: true, dailySol: 1, usedTodaySol: 0 });
  const t1 = await rpc.call("vault.transfer", { from: vault, to: w[0], sol: 0.6 }, AGENT);
  assert.equal(t1.by, "agent");
  assert.equal(t1.via, "agent");
  assert.equal(t1.status, "dry_run");
  await assert.rejects(rpc.call("vault.transfer", { from: vault, to: w[1], sol: 0.6 }, AGENT), code("E_LIMIT"));
  await assert.rejects(rpc.call("vault.distribute", { solEach: 0.2 }, AGENT), code("E_LIMIT"));
  assert.equal((await rpc.call("vault.transfer", { from: vault, to: TRADE_W, sol: 0.4 }, AGENT)).kind, "to_gmgn");
  s = await rpc.call("vault.status", {}, AGENT);
  assert.equal(s.agent.usedTodaySol, 1);
  for (const m of ["vault.wallet.create", "vault.seed.reveal", "vault.arm"]) await assert.rejects(rpc.call(m, { confirm: "SHOW SEED", on: true }, AGENT), code("E_FORBIDDEN"), m);
  await assert.rejects(rpc.call("vault.withdraw", { from: vault, to: OUTSIDE, sol: 0.1, confirm: "WITHDRAW" }, AGENT), code("E_FORBIDDEN"));
  await rpc.call("vault.authority", { on: false }, MAC);
  await assert.rejects(rpc.call("vault.transfer", { from: vault, to: w[0], sol: 0.01 }, AGENT), code("E_FORBIDDEN"));
});

test("telegram, voice and internal callers read only", async () => {
  const { vault, w } = await setup();
  for (const meta of WEAK) {
    assert.equal((await rpc.call("vault.status", {}, meta)).ready, true);
    assert.ok(Array.isArray(await rpc.call("vault.transfers", {}, meta)));
    await assert.rejects(rpc.call("vault.transfer", { from: vault, to: w[0], sol: 0.1 }, meta), code("E_FORBIDDEN"));
    await assert.rejects(rpc.call("vault.sweep", {}, meta), code("E_FORBIDDEN"));
    await assert.rejects(rpc.call("vault.distribute", { solEach: 0.1 }, meta), code("E_FORBIDDEN"));
    await assert.rejects(rpc.call("vault.wallet.set", { address: w[0], active: false }, meta), code("E_FORBIDDEN"));
  }
});

test("the service signs plain messages only with vault wallets, and refuses transaction bytes", async () => {
  const { vault, w } = await setup();
  const v = d.ctx.services.vault;
  const sig = await v.signMessage(w[0], new TextEncoder().encode("Sign in to V"));
  const { verifyBytes } = await import("../src/vault/seed.js");
  const { base58 } = await import("@scure/base");
  assert.ok(verifyBytes(base58.decode(w[0]), new TextEncoder().encode("Sign in to V"), sig));
  await assert.rejects(v.signMessage(OUTSIDE, new Uint8Array([1, 2])), /only the vault/);
  await assert.rejects(v.signMessage(TRADE_W, new Uint8Array([1, 2])), /only the vault/);
  const { compileLegacy, transferIx } = await import("../src/vault/tx.js");
  const txMsg = compileLegacy({ payer: vault, recentBlockhash: fakeAddress("bh"), instructions: [transferIx(vault, OUTSIDE, 1_000_000_000)] });
  await assert.rejects(v.signMessage(vault, txMsg), /read as a Solana transaction/);
  await assert.rejects(v.signMessage(vault, Uint8Array.from([...txMsg, 1, 2, 3])), /read as a Solana transaction/);
  world.setBalance(vault, 1.5);
  assert.equal(await v.solana.balance(vault), 1.5);
});

test("a network failure is a plain E_SOLANA error without the RPC address", async () => {
  const { vault, w } = await setup();
  await keys.setKey("rpc_url", "https://rpc.example.com/?api-key=SECRET123");
  world.S.failRpc = true;
  try {
    const s = await rpc.call("vault.status", {}, MAC);
    assert.equal(s.rpc, "custom");
    await assert.rejects(rpc.call("vault.status", { refresh: true }, MAC), (e) => e.code === "E_SOLANA" && !/SECRET123|example\.com/.test(e.message));
    await assert.rejects(rpc.call("vault.transfer", { from: vault, to: w[0], sol: 0.1 }, MAC), (e) => e.code === "E_SOLANA" && !/SECRET123/.test(e.message));
  } finally { world.S.failRpc = false; await keys.deleteKey("rpc_url"); }
  assert.ok(!world.S.requests.some((r) => /SECRET123/.test(r.body)));
});

test("no secret in the database, the log, events or results", async () => {
  await new Promise((r) => setTimeout(r, 100)); // let log file writes land
  const phraseRe = new RegExp(words.slice(0, 4).join("\\s+"));
  const dump = [];
  for (const t of d.ctx.db.all("SELECT name FROM sqlite_master WHERE type = 'table'")) dump.push(JSON.stringify(d.ctx.db.all(`SELECT * FROM "${t.name}"`)));
  const all = dump.join("\n");
  assert.ok(!all.includes(phrase) && !phraseRe.test(all), "database");
  for (const f of readdirSync(join(home, "logs"))) { const txt = readFileSync(join(home, "logs", f), "utf8"); assert.ok(!txt.includes(phrase) && !phraseRe.test(txt), "log file " + f); }
  assert.ok(!logs.some((l) => phraseRe.test(l)), "log events");
  assert.ok(!events.some((e) => phraseRe.test(JSON.stringify(e))), "vault events");
  assert.ok(!world.S.requests.some((r) => phraseRe.test(r.body) || r.body.includes(words.join(" "))), "requests");
  // the private key bytes of the vault never left either
  const seed = mnemonicToSeed(phrase);
  const { slip10Derive } = await import("../src/vault/seed.js");
  const priv = Buffer.from(slip10Derive(seed, [44, 501, 0, 0]).key).toString("base64");
  assert.ok(!all.includes(priv) && !world.S.requests.some((r) => r.body.includes(priv)));
});

test("after a restart with the phrase missing from the Keychain, the vault stays locked and makes no new phrase", async () => {
  const vaultAddr = d.ctx.services.vault.vaultAddress();
  await d.stop();
  await keys.deleteSecret("master_seed");
  d = await startDaemon({ quiet: true, modules: ["sys"] });
  await vaultMod.register(d.ctx, { fetch: world.fetch, sleep: async () => {} });
  rpc = d.ctx.rpc;
  assert.equal(await keys.getSecret("master_seed"), null, "no new phrase was written over the record");
  const s = await rpc.call("vault.status", {}, MAC);
  assert.equal(s.ready, false);
  assert.match(s.problem, /could not be read from the Keychain/);
  assert.equal(s.vault.address, vaultAddr, "the wallets on record are still listed");
  assert.equal(d.ctx.services.vault.ready(), false);
  await assert.rejects(rpc.call("vault.transfer", { from: vaultAddr, to: s.wallets[0].address, sol: 0.1 }, MAC), code("E_NOT_READY"));
  await assert.rejects(rpc.call("vault.transfer", { from: vaultAddr, to: s.wallets[0].address, sol: 0.1 }, AGENT), code("E_FORBIDDEN"), "who may ask is still checked first");
  await assert.rejects(rpc.call("vault.wallet.create", {}, MAC), code("E_NOT_READY"));
  // the phrase comes back: the vault opens again
  await keys.setSecret("master_seed", phrase);
  await d.stop();
  d = await startDaemon({ quiet: true, modules: ["sys"] });
  await vaultMod.register(d.ctx, { fetch: world.fetch, sleep: async () => {} });
  assert.equal((await d.ctx.rpc.call("vault.status", {}, MAC)).ready, true);
});
