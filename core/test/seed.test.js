/**
 * The seed bundle route (core/src/cook/seed) against a fake PumpPortal,
 * pump.fun upload, Jito block engine and Solana RPC (helpers/mock-solana.js).
 * Nothing real is sent anywhere.
 */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorld, fakeAddress } from "./helpers/mock-solana.js";

const home = mkdtempSync(join(tmpdir(), "aether-seed-"));
process.env.AETHER_HOME = home;
process.env.AETHER_KEYCHAIN = "memory";
delete process.env.AETHER_KEY_RPC_URL;

const { startDaemon } = await import("../src/daemon.js");
const vaultMod = await import("../src/vault/index.js");
const { createSeedRoute, BUNDLE_MAX } = await import("../src/cook/seed/index.js");
const { mnemonicToSeed, slip10Derive } = await import("../src/vault/seed.js");

const world = createWorld();
let d, route, vault, wallets, phrase;
const logs = [], allEvents = [];
const MAC = { client: "cli" };

const plan = (n, extra = {}) => ({
  dex: "pump", name: "Test Dog", symbol: "TDOG", description: "a test coin", image: { bytes: new Uint8Array([137, 80, 78, 71, 1, 2, 3]), mime: "image/png" },
  twitter: "https://x.com/someone/status/1", website: "https://example.com",
  buySol: 0.5, wallets: wallets.slice(0, n).map((address) => ({ address, sol: 0.2 })), slippagePct: 10, priorityFeeSol: 0.0005, tipSol: 0.001, ...extra,
});

before(async () => {
  d = await startDaemon({ quiet: true, modules: ["sys"] });
  d.ctx.bus.on("log.line", (e) => logs.push(e.data.msg));
  d.ctx.bus.on("*", (e) => { if (e.event !== "log.line") allEvents.push(e); });
  await vaultMod.register(d.ctx, { fetch: world.fetch, sleep: async () => {} });
  route = createSeedRoute(d.ctx, { fetch: world.fetch, sleep: async () => {}, jitoGapMs: 0, landWaitMs: 3000 });
  const s = await d.ctx.rpc.call("vault.wallet.create", { count: 8 }, MAC);
  vault = s.vault.address;
  wallets = s.wallets.map((w) => w.address);
  phrase = await d.ctx.keys.getSecret("master_seed");
});
after(async () => { await d.stop(); rmSync(home, { recursive: true, force: true }); });
beforeEach(() => {
  world.S.evil = {}; world.S.pinataStatus = 200; world.S.deferFollowUps = false; world.S.sendLands = true; world.S.sellProceedsLamports = 50_000_000;
  world.setBalance(vault, 5);
  for (const w of wallets) world.setBalance(w, 1);
});

const jitoCalls = () => world.S.requests.filter((r) => r.url.includes("block-engine.jito.wtf"));

test("available, supports pump only, and has never run for real", () => {
  assert.equal(route.available().ok, true);
  assert.equal(route.supports("pump"), true);
  assert.equal(route.supports("bonk"), false);
  assert.equal(route.exercised(), false);
});

test("quote: costs per wallet, and a warning when the buys need more than one bundle", async () => {
  const q = await route.quote(plan(7));
  assert.equal(q.buySol, 0.5);
  assert.equal(q.bundleSol, 1.4);
  assert.equal(q.perWallet.length, 8);
  assert.equal(q.perWallet[0].address, vault);
  assert.ok(q.perWallet.every((w) => w.enough));
  assert.ok(q.feesSol > 0 && q.totalSol > 1.9);
  assert.ok(q.warnings.some((w) => /never run for real/.test(w)));
  assert.ok(q.warnings.some((w) => /holds 5 transactions/.test(w) && /3 buys follow in 1 more bundle/.test(w)), q.warnings.join(" | "));
  const small = await route.quote(plan(4));
  assert.ok(!small.warnings.some((w) => /holds 5/.test(w)));
  world.setBalance(wallets[0], 0.01);
  const poor = await route.quote(plan(2));
  assert.equal(poor.perWallet[1].enough, false);
  assert.ok(poor.warnings.some((w) => /needs about/.test(w)));
});

test("bad plans are refused before anything happens", async () => {
  await assert.rejects(route.quote(plan(1, { dex: "bonk" })), /Pump\.fun only/);
  await assert.rejects(route.quote(plan(1, { symbol: "BAD TK!" })), /letters and numbers/);
  await assert.rejects(route.quote(plan(1, { name: "x".repeat(40) })), /32 characters/);
  await assert.rejects(route.quote(plan(1, { buySol: -1 })), /creator's buy/);
  await assert.rejects(route.quote(plan(1, { buySol: Infinity })), /creator's buy/);
  await assert.rejects(route.quote(plan(1, { wallets: [{ address: fakeAddress("stranger"), sol: 0.1 }] })), /bundle wallets/);
  await assert.rejects(route.quote(plan(1, { wallets: [{ address: vault, sol: 0.1 }] })), /bundle wallets/);
  await assert.rejects(route.quote(plan(1, { wallets: [{ address: wallets[0], sol: 0.1 }, { address: wallets[0], sol: 0.1 }] })), /twice/);
  await assert.rejects(route.quote(plan(1, { website: "http://plain.example" })), /https/);
  await assert.rejects(route.quote(plan(1, { tipSol: 5 })), /tip/);
});

test("a dry run checks and signs everything and sends nothing", async () => {
  const before = world.S.requests.length;
  const r = await route.launch(plan(3), { dryRun: true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.dryRun, true);
  assert.equal(r.creator, vault);
  assert.ok(r.mint && r.mint.length >= 32);
  assert.deepEqual(r.signatures, []);
  assert.deepEqual(r.bundleIds, []);
  assert.equal(r.wallets.length, 4);
  assert.ok(r.wallets.every((w) => w.status === "dry_run"));
  assert.match(r.preview, /Bundle 1 to Jito/);
  assert.match(r.preview, /create \$TDOG and buy 0\.5 SOL from the vault/);
  assert.match(r.preview, /nothing was sent/);
  const reqs = world.S.requests.slice(before);
  assert.equal(reqs.filter((q) => q.url.includes("jito")).length, 0, "no bundle sent");
  assert.equal(reqs.filter((q) => q.url.includes("pump.fun/api/ipfs")).length, 0, "nothing uploaded in a dry run");
  assert.equal(reqs.filter((q) => q.url.includes("pumpportal")).length, 1);
  const body = JSON.parse(reqs.find((q) => q.url.includes("pumpportal")).body);
  assert.equal(body.length, 4);
  assert.equal(body[0].action, "create");
  assert.equal(body[0].publicKey, vault);
  assert.equal(body[0].priorityFee, 0.001, "the first transaction's priority fee is the Jito tip");
  assert.ok(body.slice(1).every((b) => b.action === "buy" && b.mint === r.mint));
  assert.ok(world.S.rpcCalls.includes("simulateTransaction"));
  assert.equal(world.S.mints.has(r.mint), false, "no coin was made");
});

test("a real run uploads, posts one bundle of the right size with valid signatures, and lands", async () => {
  const before = jitoCalls().length;
  const r = await route.launch(plan(3), { dryRun: false });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.dryRun, false);
  assert.equal(jitoCalls().length - before, 1);
  const b = world.S.bundles.at(-1);
  assert.equal(b.size, 4, "create + 3 buys");
  assert.equal(b.allSigned, true, "every signature verified by the fake block engine");
  assert.equal(b.encoding, "base64");
  assert.equal(r.bundleIds.length, 1);
  assert.equal(r.signatures.length, 4);
  assert.deepEqual(r.signatures, b.sigs);
  assert.ok(r.wallets.every((w) => w.status === "landed"));
  assert.ok(world.S.uploads.at(-1).includes("name=Test Dog") && world.S.uploads.at(-1).includes("file=[file 7]"));
  assert.ok(world.S.mints.has(r.mint));
  assert.equal(route.exercised(), true);
  const h = await route.holdings({ mint: r.mint, wallets: [vault, wallets[0], wallets[5]] });
  assert.ok(h[0].tokens > 0 && h[1].tokens > 0);
  assert.equal(h[2].tokens, 0);
});

test("seven bundle wallets: the create and 4 buys, then a second bundle of 3", async () => {
  const before = world.S.bundles.length;
  const r = await route.launch(plan(7), { dryRun: false });
  assert.equal(r.ok, true, r.error);
  const sent = world.S.bundles.slice(before);
  assert.deepEqual(sent.map((b) => b.size), [BUNDLE_MAX, 3]);
  assert.ok(sent.every((b) => b.allSigned));
  assert.equal(r.bundleIds.length, 2);
  assert.equal(r.wallets.length, 8);
  // the dry run of the same plan checks both bundles
  const dry = await route.launch(plan(7), { dryRun: true });
  assert.equal(dry.ok, true, dry.error);
  assert.match(dry.preview, /Bundle 2 to Jito/);
});

test("follow-up buys PumpPortal can only build once the coin exists are fetched after the first bundle lands", async () => {
  world.S.deferFollowUps = true;
  const before = world.S.bundles.length;
  const r = await route.launch(plan(6), { dryRun: false });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(world.S.bundles.slice(before).map((b) => b.size), [5, 2]);
  const dry = await route.launch(plan(6), { dryRun: true });
  assert.equal(dry.ok, false);
  assert.match(dry.preview, /only build these buys once the coin exists/);
  assert.ok(dry.wallets.some((w) => w.status === "not_checked"));
});

test("when the first bundle does not land, nothing else is sent", async () => {
  world.S.sendLands = false;
  const before = world.S.bundles.length;
  const r = await route.launch(plan(6), { dryRun: false });
  assert.equal(r.ok, false);
  assert.match(r.error, /has not landed/);
  assert.equal(world.S.bundles.length - before, 1);
  assert.ok(r.wallets.filter((w) => w.status === "not_sent").length === 2);
});

const HOSTILE = {
  unknownProgram: /not on the allow-list/,
  extraSigner: /signature from a wallet that was not expected/,
  overspend: /more SOL than planned/,
  bigTip: /tip and priority fee/,
  drain: /more SOL to someone else/,
  creator: /someone else as the creator/,
  tokenTransfer: /token instruction/,
  badTable: /lookup table/,
  fakeTableOwner: /lookup table/,
};
for (const [evil, why] of Object.entries(HOSTILE)) {
  test(`a transaction that is not what was asked is refused: ${evil}`, async () => {
    world.S.evil = { [evil]: true };
    const before = { jito: jitoCalls().length, sent: world.S.sent.length };
    for (const dryRun of [true, false]) {
      const r = await route.launch(plan(2), { dryRun });
      assert.equal(r.ok, false, evil);
      assert.match(r.error, /^Refused: /);
      assert.match(r.error, why);
      assert.deepEqual(r.signatures, []);
    }
    assert.equal(jitoCalls().length, before.jito, "nothing reached the block engine");
    assert.equal(world.S.sent.length, before.sent);
  });
}

test("a create that takes more from the vault in a test run than planned is refused", async () => {
  world.S.evil = { createRent: 1_500_000_000 };
  const before = jitoCalls().length;
  const r = await route.launch(plan(1), { dryRun: false });
  assert.equal(r.ok, false);
  assert.match(r.error, /in a test run the create took/);
  assert.equal(jitoCalls().length, before);
});

test("sell: checked, tested, then sent; a sell that loses SOL or pays out too much is refused", async () => {
  const mint = (await route.launch(plan(2), { dryRun: false })).mint;
  const dry = await route.sell({ mint, wallets: [wallets[0], wallets[1]], pct: 100, dryRun: true });
  assert.equal(dry.ok, true, JSON.stringify(dry));
  assert.ok(dry.results.every((x) => x.soldSol > 0.04 && !x.signature));
  const sentBefore = world.S.sent.length;
  const real = await route.sell({ mint, wallets: [wallets[0]], pct: 50, dryRun: false });
  assert.equal(real.ok, true, JSON.stringify(real));
  assert.ok(real.results[0].signature);
  assert.equal(world.S.sent.length, sentBefore + 1);
  const body = JSON.parse(world.S.requests.filter((r) => r.url.includes("pumpportal")).at(-1).body);
  assert.deepEqual([body.action, body.amount, body.denominatedInSol, body.pool], ["sell", "50%", "false", "pump"]);
  world.S.evil = { sellDrain: true }; world.S.sellProceedsLamports = 0;
  const bad = await route.sell({ mint, wallets: [wallets[1]], pct: 100, dryRun: false });
  assert.equal(bad.ok, false);
  assert.match(bad.results[0].error, /Refused: in a test run the sell took SOL/);
  world.S.evil = { unknownProgram: true };
  assert.match((await route.sell({ mint, wallets: [wallets[1]], dryRun: true })).results[0].error, /allow-list/);
  await assert.rejects(route.sell({ mint, wallets: [fakeAddress("x")], dryRun: true }), /vault or one of its bundle wallets/);
  await assert.rejects(route.sell({ mint: "nope", wallets: [wallets[0]], dryRun: true }), /coin address/);
  await assert.rejects(route.sell({ mint, wallets: [wallets[0]], pct: 0, dryRun: true }), /1 to 100/);
});

test("claim creator fees to the vault: dry run, then real", async () => {
  const dry = await route.claimFees({ dryRun: true });
  assert.equal(dry.ok, true, JSON.stringify(dry));
  assert.ok(Math.abs(dry.sol - 0.007) < 0.0001);
  const real = await route.claimFees({ dryRun: false });
  assert.equal(real.ok, true, JSON.stringify(real));
  assert.ok(real.signature);
  world.S.evil = { drain: true };
  const bad = await route.claimFees({ dryRun: true });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /Refused/);
});

/* ───────────── picture and details upload: Pinata, the pump.fun fallback, or a given link ───────────── */

const JWT = "pinata-test-jwt.eyJTOPSECRET.sig-123";
const ppBodies = () => world.S.requests.filter((r) => r.url.includes("pumpportal")).map((r) => JSON.parse(r.body));
const createUri = () => { const b = ppBodies().at(-1); return (Array.isArray(b) ? b : [b]).find((i) => i.action === "create")?.tokenMetadata?.uri; };
const outputs = [];

test("without a Pinata key: the fallback is named plainly in available(), quote() and the dry run", async () => {
  await d.ctx.keys.deleteKey("pinata");
  const q = await route.quote(plan(1));
  assert.equal(q.upload, "pump.fun");
  assert.ok(q.warnings.some((w) => /no longer supported/.test(w) && /Pinata key in the Keys app/.test(w)));
  const a = route.available();
  assert.equal(a.upload, "pump.fun");
  assert.match(a.note, /no longer supported/);
  const dry = await route.launch(plan(1), { dryRun: true });
  assert.match(dry.preview, /pump\.fun's old upload \(PumpPortal lists it as no longer supported; a Pinata key is the fix\) \(skipped in a dry run\)/);
  const before = { p: world.S.pinata.length, u: world.S.uploads.length };
  const real = await route.launch(plan(1), { dryRun: false });
  assert.equal(real.ok, true, real.error);
  assert.equal(world.S.uploads.length, before.u + 1, "pump.fun upload used");
  assert.equal(world.S.pinata.length, before.p, "Pinata not used");
  assert.equal(createUri(), "https://ipfs.io/ipfs/QmTestMetadata");
});

test("with a Pinata key: picture, then details JSON, pinned publicly with the key as a bearer token; the link is built from the CID", async () => {
  await d.ctx.keys.setKey("pinata", JWT);
  world.S.pinataJwt = JWT;
  const q = await route.quote(plan(1));
  assert.equal(q.upload, "pinata");
  assert.ok(!q.warnings.some((w) => /no longer supported/.test(w)));
  assert.equal(route.available().upload, "pinata");
  outputs.push(q, route.available());
  const before = { p: world.S.pinata.length, u: world.S.uploads.length };
  const r = await route.launch(plan(1), { dryRun: false });
  outputs.push(r);
  assert.equal(r.ok, true, r.error);
  assert.equal(world.S.uploads.length, before.u, "the pump.fun upload was not used");
  const pins = world.S.pinata.slice(before.p);
  assert.equal(pins.length, 2);
  const [img, meta] = pins;
  assert.deepEqual([img.auth, img.network, img.filename, img.type, img.size], ["Bearer " + JWT, "public", "image.png", "image/png", 7]);
  assert.deepEqual([meta.auth, meta.network, meta.filename, meta.type], ["Bearer " + JWT, "public", "file", "application/json"]);
  const imgCid = meta.json.image.replace("https://ipfs.io/ipfs/", "");
  assert.match(imgCid, /^bafkrei[0-9a-f]{52}$/);
  assert.deepEqual(meta.json, { name: "Test Dog", symbol: "TDOG", description: "a test coin", image: "https://ipfs.io/ipfs/" + imgCid, twitter: "https://x.com/someone/status/1", website: "https://example.com" });
  assert.match(createUri(), /^https:\/\/ipfs\.io\/ipfs\/bafkrei[0-9a-f]{52}$/);
  assert.notEqual(createUri(), meta.json.image, "the coin's link is the details JSON, not the picture");
  // the picture can also come from an https link
  const before2 = world.S.pinata.length, hits = world.S.imageUrlHits;
  const r2 = await route.launch(plan(1, { image: { url: "https://img.example.com/dog.png" }, telegram: "https://t.me/dog" }), { dryRun: false });
  outputs.push(r2);
  assert.equal(r2.ok, true, r2.error);
  assert.equal(world.S.imageUrlHits, hits + 1);
  const [img2, meta2] = world.S.pinata.slice(before2);
  assert.equal(img2.size, 6);
  assert.equal(meta2.json.telegram, "https://t.me/dog");
});

test("with a Pinata key, a dry run uploads nothing and says Pinata would be used", async () => {
  const before = { p: world.S.pinata.length, u: world.S.uploads.length, img: world.S.imageUrlHits };
  const r = await route.launch(plan(2, { image: { url: "https://img.example.com/dog.png" } }), { dryRun: true });
  outputs.push(r);
  assert.equal(r.ok, true, r.error);
  assert.match(r.preview, /Upload the picture and details through Pinata \(skipped in a dry run\)/);
  assert.deepEqual([world.S.pinata.length, world.S.uploads.length, world.S.imageUrlHits], [before.p, before.u, before.img]);
});

test("a given metadata link wins over both uploads", async () => {
  const link = "https://ipfs.io/ipfs/bafkreigivenlink";
  const before = { p: world.S.pinata.length, u: world.S.uploads.length };
  assert.equal((await route.quote(plan(1, { metadataUri: link }))).upload, "link");
  const r = await route.launch(plan(1, { metadataUri: link }), { dryRun: false });
  assert.equal(r.ok, true, r.error);
  assert.equal(createUri(), link);
  assert.deepEqual([world.S.pinata.length, world.S.uploads.length], [before.p, before.u]);
  const dry = await route.launch(plan(1, { metadataUri: link }), { dryRun: true });
  assert.match(dry.preview, /Use the metadata link given; nothing is uploaded/);
});

test("a failed upload refuses the launch before anything is asked for, signed or sent", async () => {
  for (const [status, why] of [[500, /Pinata answered 500/], [401, /Pinata refused the key \(401\)/]]) {
    world.S.pinataStatus = status === 500 ? 500 : 200;
    world.S.pinataJwt = status === 401 ? "a-different-key" : JWT; // 401: the key set on the Mac is not the one Pinata knows
    const before = { pp: ppBodies().length, jito: jitoCalls().length, sent: world.S.sent.length, pins: world.S.pinata.length };
    const r = await route.launch(plan(2), { dryRun: false });
    outputs.push(r);
    assert.equal(r.ok, false);
    assert.match(r.error, why);
    assert.deepEqual(r.signatures, []);
    assert.deepEqual(r.bundleIds, []);
    assert.equal(ppBodies().length, before.pp, "PumpPortal was not asked");
    assert.equal(jitoCalls().length, before.jito);
    assert.equal(world.S.sent.length, before.sent);
    assert.equal(world.S.pinata.length, before.pins + 1, "one try, no retry");
  }
  world.S.pinataJwt = JWT;
});

test("the Pinata key never shows up in results, previews, errors, logs, events or other requests", async () => {
  const blob = JSON.stringify(outputs) + "\n" + logs.join("\n") + "\n" + JSON.stringify(allEvents);
  assert.ok(!blob.includes("TOPSECRET"), "outputs, logs, events");
  for (const r of world.S.requests) {
    assert.ok(!r.body.includes("TOPSECRET"), "body " + r.url);
    if (r.url !== "https://uploads.pinata.cloud/v3/files") assert.ok(!JSON.stringify(r.headers).includes("TOPSECRET"), "headers " + r.url);
  }
  await d.ctx.keys.deleteKey("pinata");
});


test("no secret in any request, result or log line", async () => {
  const r = await route.launch(plan(2), { dryRun: true });
  const words = phrase.split(" ");
  const re = new RegExp(words.slice(0, 3).join("\\s+"));
  const blob = JSON.stringify(r) + "\n" + logs.join("\n") + "\n" + world.S.requests.map((q) => q.body).join("\n");
  assert.ok(!blob.includes(phrase) && !re.test(blob));
  const seed = mnemonicToSeed(phrase);
  for (const i of [0, 1, 2]) {
    const priv = Buffer.from(slip10Derive(seed, [44, 501, i, 0]).key);
    for (const enc of ["hex", "base64"]) assert.ok(!blob.includes(priv.toString(enc)), `key ${i} ${enc}`);
  }
  // PumpPortal and Jito only ever saw public keys and signed transactions
  for (const q of world.S.requests.filter((x) => x.url.includes("pumpportal"))) {
    const body = JSON.parse(q.body);
    for (const item of Array.isArray(body) ? body : [body]) {
      const allowed = new Set(["publicKey", "action", "mint", "denominatedInSol", "amount", "slippage", "priorityFee", "pool", "tokenMetadata"]);
      assert.ok(Object.keys(item).every((k) => allowed.has(k)), Object.keys(item).join(","));
      if (item.mint) assert.ok(item.mint.length <= 44, "the mint is a public key, never a secret key");
    }
  }
});
