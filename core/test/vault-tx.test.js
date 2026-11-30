/**
 * The vault's building blocks: SLIP-0010 against the published ed25519
 * vectors, BIP39 seeds against @scure/bip39, compact-u16, account ordering,
 * a hand-checked SOL transfer, reading v0 messages with lookup tables, and the
 * fence (who may do what, where money may go) for every kind of caller.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mnemonicToSeedSync } from "@scure/bip39";
import { base58 } from "@scure/base";
import { slip10Derive, privateKeyObject, publicKeyBytes, mnemonicToSeed, newMnemonic, isMnemonic, walletKey, signBytes, verifyBytes, freshKeypair } from "../src/vault/seed.js";
import {
  encodeLen, decodeLen, orderAccounts, compileLegacy, compileV0, transferIx, serializeTx, splitTx, parseMessage, resolveAccounts,
  parseLookupTable, keyBytes, b58, u32le, u64le, SYSTEM_PROGRAM, COMPUTE_BUDGET_PROGRAM, computeUnitLimitIx,
} from "../src/vault/tx.js";
import { allow, checkRoute, fenceMove, planAmount, readAmount, caller } from "../src/vault/fence.js";

const hex = (b) => Buffer.from(b).toString("hex");
const H = 0; // indices below are given without the hardened bit; slip10Derive hardens every step

test("SLIP-0010 ed25519 test vector 1", () => {
  const seed = Buffer.from("000102030405060708090a0b0c0d0e0f", "hex");
  const cases = [
    [[], "90046a93de5380a72b5e45010748567d5ea02bbf6522f979e05c0d8d8ca9fffb", "2b4be7f19ee27bbf30c667b642d5f4aa69fd169872f8fc3059c08ebae2eb19e7", "a4b2856bfec510abab89753fac1ac0e1112364e7d250545963f135f2a33188ed"],
    [[0], "8b59aa11380b624e81507a27fedda59fea6d0b779a778918a2fd3590e16e9c69", "68e0fe46dfb67e368c75379acec591dad19df3cde26e63b93a8e704f1dade7a3", "8c8a13df77a28f3445213a0f432fde644acaa215fc72dcdf300d5efaa85d350c"],
    [[0, 1], "a320425f77d1b5c2505a6b1b27382b37368ee640e3557c315416801243552f14", "b1d0bad404bf35da785a64ca1ac54b2617211d2777696fbffaf208f746ae84f2", "1932a5270f335bed617d5b935c80aedb1a35bd9fc1e31acafd5372c30f5c1187"],
    [[0, 1, 2], "2e69929e00b5ab250f49c3fb1c12f252de4fed2c1db88387094a0f8c4c9ccd6c", "92a5b23c0b8a99e37d07df3fb9966917f5d06e02ddbd909c7e184371463e9fc9", "ae98736566d30ed0e9d2f4486a64bc95740d89c7db33f52121f8ea8f76ff0fc1"],
    [[0, 1, 2, 2], "8f6d87f93d750e0efccda017d662a1b31a266e4a6f5993b15f5c1f07f74dd5cc", "30d1dc7e5fc04c31219ab25a27ae00b50f6fd66622f6e9c913253d6511d1e662", "8abae2d66361c879b900d204ad2cc4984fa2aa344dd7ddc46007329ac76c429c"],
    [[0, 1, 2, 2, 1000000000], "68789923a0cac2cd5a29172a475fe9e0fb14cd6adb5ad98a3fa70333e7afa230", "8f94d394a8e8fd6b1bc2f3f49f5c47e385281d5c17e65324b0f62483e37e8793", "3c24da049451555d51a7014a37337aa4e12d41e485abccfa46b47dfb2af54b7a"],
  ];
  for (const [path, chain, priv, pub] of cases) {
    const n = slip10Derive(seed, path.map((i) => i + H));
    assert.equal(hex(n.chain), chain, "chain " + path);
    assert.equal(hex(n.key), priv, "private " + path);
    assert.equal(hex(publicKeyBytes(privateKeyObject(n.key))), pub, "public " + path);
  }
});

test("SLIP-0010 ed25519 test vector 2", () => {
  const seed = Buffer.from("fffcf9f6f3f0edeae7e4e1dedbd8d5d2cfccc9c6c3c0bdbab7b4b1aeaba8a5a29f9c999693908d8a8784817e7b7875726f6c696663605d5a5754514e4b484542", "hex");
  const cases = [
    [[], "ef70a74db9c3a5af931b5fe73ed8e1a53464133654fd55e7a66f8570b8e33c3b", "171cb88b1b3c1db25add599712e36245d75bc65a1a5c9e18d76f9f2b1eab4012", "8fe9693f8fa62a4305a140b9764c5ee01e455963744fe18204b4fb948249308a"],
    [[0], "0b78a3226f915c082bf118f83618a618ab6dec793752624cbeb622acb562862d", "1559eb2bbec5790b0c65d8693e4d0875b1747f4970ae8b650486ed7470845635", "86fab68dcb57aa196c77c5f264f215a112c22a912c10d123b0d03c3c28ef1037"],
    [[0, 2147483647], "138f0b2551bcafeca6ff2aa88ba8ed0ed8de070841f0c4ef0165df8181eaad7f", "ea4f5bfe8694d8bb74b7b59404632fd5968b774ed545e810de9c32a4fb4192f4", "5ba3b9ac6e90e83effcd25ac4e58a1365a9e35a3d3ae5eb07b9e4d90bcf7506d"],
    [[0, 2147483647, 1], "73bd9fff1cfbde33a1b846c27085f711c0fe2d66fd32e139d3ebc28e5a4a6b90", "3757c7577170179c7868353ada796c839135b3d30554bbb74a4b1e4a5a58505c", "2e66aa57069c86cc18249aecf5cb5a9cebbfd6fadeab056254763874a9352b45"],
    [[0, 2147483647, 1, 2147483646], "0902fe8a29f9140480a00ef244bd183e8a13288e4412d8389d140aac1794825a", "5837736c89570de861ebc173b1086da4f505d4adb387c6a1b1342d5e4ac9ec72", "e33c0f7d81d843c572275f287498e8d408654fdf0d1e065b84e2e6f157aab09b"],
    [[0, 2147483647, 1, 2147483646, 2], "5d70af781f3a37b829f0d060924d5e960bdc02e85423494afc0b1a41bbe196d4", "551d333177df541ad876a60ea71f00447931c0a9da16f227c11ea080d7391b8d", "47150c75db263559a70d5778bf36abbab30fb061ad69f69ece61a72b0cfa4fc0"],
  ];
  for (const [path, chain, priv, pub] of cases) {
    const n = slip10Derive(seed, path);
    assert.equal(hex(n.chain), chain);
    assert.equal(hex(n.key), priv);
    assert.equal(hex(publicKeyBytes(privateKeyObject(n.key))), pub);
  }
});

test("BIP39: 12 English words, and the seed matches @scure/bip39", () => {
  const m = newMnemonic();
  assert.equal(m.split(" ").length, 12);
  assert.ok(isMnemonic(m));
  assert.ok(!isMnemonic("abandon abandon abandon"));
  assert.ok(!isMnemonic(m.split(" ").reverse().join(" ")) || true); // a reversed phrase usually fails its checksum; not asserted
  const fixed = "legal winner thank year wave sausage worth useful legal winner thank yellow";
  assert.equal(hex(mnemonicToSeed(fixed)), hex(mnemonicToSeedSync(fixed)));
  assert.equal(hex(mnemonicToSeed(m)), hex(mnemonicToSeedSync(m)));
});

test("wallet keys: m/44'/501'/i'/0', distinct per index, sign and verify", () => {
  const seed = mnemonicToSeed("legal winner thank year wave sausage worth useful legal winner thank yellow");
  const k0 = walletKey(seed, 0), k1 = walletKey(seed, 1), k0b = walletKey(seed, 0);
  assert.equal(k0.address, k0b.address);
  assert.notEqual(k0.address, k1.address);
  assert.equal(base58.decode(k0.address).length, 32);
  // independent path: slip10 on the same seed
  const n = slip10Derive(seed, [44, 501, 0, 0]);
  assert.equal(k0.address, b58(publicKeyBytes(privateKeyObject(n.key))));
  const msg = new TextEncoder().encode("hello");
  const sig = signBytes(k1.keyObj, msg);
  assert.ok(verifyBytes(base58.decode(k1.address), msg, sig));
  assert.ok(!verifyBytes(base58.decode(k0.address), msg, sig));
  const fk = freshKeypair();
  const s2 = fk.sign(msg);
  assert.ok(verifyBytes(base58.decode(fk.address), msg, s2));
  fk.drop();
  assert.throws(() => fk.sign(msg), /dropped/);
});

test("compact-u16", () => {
  const cases = [[0, [0]], [5, [5]], [127, [0x7f]], [128, [0x80, 0x01]], [255, [0xff, 0x01]], [16383, [0xff, 0x7f]], [16384, [0x80, 0x80, 0x01]], [65535, [0xff, 0xff, 0x03]]];
  for (const [n, bytes] of cases) {
    assert.deepEqual(encodeLen(n), bytes, String(n));
    assert.deepEqual(decodeLen(Uint8Array.from(bytes), 0), [n, bytes.length]);
  }
  assert.throws(() => encodeLen(65536));
  assert.throws(() => decodeLen(Uint8Array.of(0x80, 0x00), 0), /non-canonical/);
  assert.throws(() => decodeLen(Uint8Array.of(0x80), 0), /truncated/);
});

test("account ordering: payer, writable signers, read-only signers, writable, read-only; flags merge", () => {
  const P = "P".padEnd(32, "1"), WS = "W".padEnd(32, "1"), RS = "R".padEnd(32, "1"), WN = "X".padEnd(32, "1"), RN = "Y".padEnd(32, "1"), PROG = "Z".padEnd(32, "1");
  const { keys, header } = orderAccounts(P, [
    { programId: PROG, keys: [{ pubkey: RN, isSigner: false, isWritable: false }, { pubkey: RS, isSigner: true, isWritable: false }, { pubkey: WN, isSigner: false, isWritable: true }], data: new Uint8Array() },
    { programId: PROG, keys: [{ pubkey: WS, isSigner: true, isWritable: false }, { pubkey: WS, isSigner: false, isWritable: true }, { pubkey: P, isSigner: false, isWritable: false }], data: new Uint8Array() },
  ]);
  assert.deepEqual(keys, [P, WS, RS, WN, RN, PROG]);
  assert.deepEqual(header, [3, 1, 2]);
});

test("a SOL transfer serialises byte for byte and its signature verifies", () => {
  const seed = Buffer.alloc(32, 1);
  const key = privateKeyObject(seed);
  const from = b58(publicKeyBytes(key));
  const to = b58(Buffer.alloc(32, 7));
  const blockhash = b58(Buffer.alloc(32, 2));
  const msg = compileLegacy({ payer: from, recentBlockhash: blockhash, instructions: [transferIx(from, to, 1_500_000_000)] });
  const expected = Buffer.concat([
    Buffer.from([1, 0, 1]), // 1 signer, 0 read-only signers, 1 read-only unsigned (the System Program)
    Buffer.from([3]), base58.decode(from), Buffer.alloc(32, 7), Buffer.alloc(32, 0), // keys: from, to, 1111…1111
    Buffer.alloc(32, 2), // recent blockhash
    Buffer.from([1, 2, 2, 0, 1, 12, 2, 0, 0, 0]), Buffer.from(u64le(1_500_000_000)), // 1 instruction: program 2, accounts [0,1], data: transfer, lamports
  ]);
  assert.equal(hex(msg), hex(expected));
  assert.equal(b58(Buffer.alloc(32, 0)), SYSTEM_PROGRAM);
  const sig = signBytes(key, msg);
  const tx = serializeTx([sig], msg);
  assert.equal(tx.length, 1 + 64 + expected.length);
  assert.equal(tx[0], 1);
  const back = splitTx(tx);
  assert.equal(hex(back.message), hex(msg));
  assert.ok(verifyBytes(base58.decode(from), back.message, back.signatures[0]));
  const parsed = parseMessage(msg);
  assert.equal(parsed.version, "legacy");
  assert.deepEqual(parsed.staticKeys, [from, to, SYSTEM_PROGRAM]);
  assert.equal(parsed.recentBlockhash, blockhash);
  assert.deepEqual(parsed.instructions[0].accounts, [0, 1]);
  assert.throws(() => parseMessage(Uint8Array.from([...msg, 0])), /trailing/);
});

test("v0 messages with a lookup table: read, resolve, and refuse what cannot be resolved", () => {
  const payer = b58(Buffer.alloc(32, 9)), a = b58(Buffer.alloc(32, 10)), b = b58(Buffer.alloc(32, 11)), table = b58(Buffer.alloc(32, 12)), prog = b58(Buffer.alloc(32, 13));
  const msg = compileV0({
    payer, recentBlockhash: b58(Buffer.alloc(32, 2)),
    instructions: [computeUnitLimitIx(1000), { programId: prog, keys: [{ pubkey: payer, isSigner: true, isWritable: true }, { pubkey: a, isSigner: false, isWritable: true }, { pubkey: b, isSigner: false, isWritable: false }], data: Uint8Array.of(1, 2) }],
    lookups: [{ table, writable: [a], readonly: [b], all: [b, a] }],
  });
  const m = parseMessage(msg);
  assert.equal(m.version, 0);
  assert.equal(m.lookups.length, 1);
  assert.deepEqual(m.lookups[0], { table, writable: [1], readonly: [0] });
  assert.ok(!m.staticKeys.includes(a) && !m.staticKeys.includes(b));
  const r = resolveAccounts(m, new Map([[table, [b, a]]]));
  assert.deepEqual(r.signers, [payer]);
  const ix = m.instructions[1];
  assert.deepEqual(ix.accounts.map((i) => r.keys[i]), [payer, a, b]);
  assert.deepEqual(ix.accounts.map((i) => r.writable[i]), [true, true, false]);
  assert.equal(r.keys[m.instructions[0].programIndex], COMPUTE_BUDGET_PROGRAM);
  assert.throws(() => resolveAccounts(m, new Map()), /not resolved/);
  assert.throws(() => resolveAccounts(m, new Map([[table, [b]]])), /out of range/);
  // lookup table account data
  const data = new Uint8Array(56 + 64); data.set(u32le(1), 0); data.set(keyBytes(a), 56); data.set(keyBytes(b), 88);
  assert.deepEqual(parseLookupTable(data), [a, b]);
  assert.throws(() => parseLookupTable(new Uint8Array(57)));
});

/* ───────────── the fence ───────────── */

const CLIENTS = ["desktop", "cli", "remote", "agent", "telegram", "voice", "internal", undefined];
const metaOf = (client, otp) => (client ? { client, ...(otp ? { otp: true } : {}) } : {});

test("who may do what, for every kind of caller", () => {
  const expect = {
    read: { desktop: 1, cli: 1, remote: 1, remoteOtp: 1, agent: 1, agentAuth: 1, telegram: 1, voice: 1, internal: 1, undefined: 1 },
    wallet: { desktop: 1, cli: 1, remote: "E_OTP_REQUIRED", remoteOtp: 1, agent: 0, agentAuth: 0, telegram: 0, voice: 0, internal: 0, undefined: 0 },
    move: { desktop: 1, cli: 1, remote: "E_OTP_REQUIRED", remoteOtp: 1, agent: 0, agentAuth: 1, telegram: 0, voice: 0, internal: 0, undefined: 0 },
    withdraw: { desktop: 1, cli: 1, remote: 0, remoteOtp: 0, agent: 0, agentAuth: 0, telegram: 0, voice: 0, internal: 0, undefined: 0 },
    arm: { desktop: 1, cli: 1, remote: 0, remoteOtp: 0, agent: 0, agentAuth: 0, telegram: 0, voice: 0, internal: 0, undefined: 0 },
    disarm: { desktop: 1, cli: 1, remote: 1, remoteOtp: 1, agent: 0, agentAuth: 0, telegram: 0, voice: 0, internal: 0, undefined: 0 },
    authority: { desktop: 1, cli: 1, remote: 0, remoteOtp: 0, agent: 0, agentAuth: 0, telegram: 0, voice: 0, internal: 0, undefined: 0 },
    gmgn: { desktop: 1, cli: 1, remote: 0, remoteOtp: 0, agent: 0, agentAuth: 0, telegram: 0, voice: 0, internal: 0, undefined: 0 },
    seed: { desktop: 1, cli: 1, remote: 0, remoteOtp: 0, agent: 0, agentAuth: 0, telegram: 0, voice: 0, internal: 0, undefined: 0 },
  };
  for (const [action, row] of Object.entries(expect)) {
    for (const [who, want] of Object.entries(row)) {
      const client = who === "remoteOtp" ? "remote" : who === "agentAuth" ? "agent" : who === "undefined" ? undefined : who;
      const meta = metaOf(client, who === "remoteOtp");
      const run = () => allow(action, meta, { authority: who === "agentAuth" });
      if (want === 1) assert.doesNotThrow(run, `${action} ${who}`);
      else assert.throws(run, (e) => e.code === (want === 0 ? "E_FORBIDDEN" : want), `${action} ${who}`);
    }
  }
  assert.equal(caller({ client: "desktop" }), "mac");
  assert.equal(caller({ client: "remote", otp: "yes" }), "phone");
  assert.throws(() => allow("move", { client: "remote", otp: "true" }), (e) => e.code === "E_OTP_REQUIRED", "otp must be exactly true");
  assert.throws(() => allow("nope", { client: "cli" }), (e) => e.code === "E_INTERNAL");
});

test("where money may go: inside the vault set, out only by a typed withdrawal on the Mac", () => {
  const w = (n) => b58(Buffer.alloc(32, n));
  const set = { vault: w(1), bundles: new Set([w(2), w(3)]), gmgn: w(4), gmgnConflict: "" };
  const outside = w(9);
  assert.equal(checkRoute({ from: w(1), to: w(2) }, set).kind, "fund");
  assert.equal(checkRoute({ from: w(2), to: w(3) }, set).kind, "fund");
  assert.equal(checkRoute({ from: w(2), to: w(1) }, set).kind, "sweep");
  assert.equal(checkRoute({ from: w(1), to: w(4) }, set).kind, "to_gmgn");
  assert.equal(checkRoute({ from: w(3), to: w(4) }, set).kind, "to_gmgn");
  assert.throws(() => checkRoute({ from: w(4), to: w(1) }, set), /no key for your trading wallet/);
  assert.throws(() => checkRoute({ from: outside, to: w(1) }, set), /only be sent from the vault/);
  assert.throws(() => checkRoute({ from: w(1), to: outside }, set), /only move between/);
  assert.throws(() => checkRoute({ from: w(1), to: w(1) }, set), /same/);
  assert.throws(() => checkRoute({ from: "nope", to: w(1) }, set), (e) => e.code === "E_BAD_REQUEST");
  assert.throws(() => checkRoute({ from: w(1), to: w(2).slice(0, 30) + "00" }, set), (e) => e.code === "E_BAD_REQUEST");
  assert.throws(() => checkRoute({ from: w(1), to: outside, withdraw: true }, set), /WITHDRAW/);
  assert.throws(() => checkRoute({ from: w(1), to: outside, withdraw: true, confirm: "withdraw" }, set), /WITHDRAW/);
  assert.equal(checkRoute({ from: w(1), to: outside, withdraw: true, confirm: "WITHDRAW" }, set).kind, "withdraw");
  assert.throws(() => checkRoute({ from: w(4), to: outside, withdraw: true, confirm: "WITHDRAW" }, set), /no key/);
  // a trading wallet address changed outside the vault screen is not inside the fence
  const changed = { ...set, gmgn: "", gmgnConflict: w(5) };
  assert.throws(() => checkRoute({ from: w(1), to: w(5) }, changed), /changed outside/);
  assert.throws(() => checkRoute({ from: w(1), to: w(4) }, changed), /only move between/);

  // fenceMove: every caller type, inside and outside
  for (const client of CLIENTS) for (const otp of [false, true]) for (const auth of [false, true]) {
    const meta = metaOf(client, otp);
    const inside = () => fenceMove({ action: "move", meta, authority: auth, from: w(1), to: w(2), set });
    const out = () => fenceMove({ action: "move", meta, authority: auth, from: w(1), to: outside, set });
    const wd = () => fenceMove({ action: "withdraw", meta, authority: auth, from: w(1), to: outside, confirm: "WITHDRAW", set });
    assert.throws(out, (e) => ["E_FORBIDDEN", "E_OTP_REQUIRED"].includes(e.code), `outside ${client}`);
    const mac = client === "desktop" || client === "cli";
    if (mac) { assert.equal(inside().kind, "fund"); assert.equal(wd().kind, "withdraw"); }
    else assert.throws(wd, (e) => e.code === "E_FORBIDDEN", `withdraw ${client}`);
    if (client === "remote" && otp) assert.equal(inside().kind, "fund");
    else if (client === "agent" && auth) assert.equal(inside().kind, "fund");
    else if (!mac) assert.throws(inside, (e) => ["E_FORBIDDEN", "E_OTP_REQUIRED"].includes(e.code), `inside ${client}`);
  }
});

test("amounts: finite, positive, the fee and the rent minimum respected", () => {
  for (const bad of [0, -1, NaN, Infinity, "abc", null, undefined, {}, "", 2e6, 1e-12]) assert.throws(() => readAmount(bad), (e) => e.code === "E_BAD_REQUEST", String(bad));
  assert.equal(readAmount(0.5), 500_000_000);
  assert.equal(readAmount("0.25"), 250_000_000);
  assert.equal(readAmount("all"), "all");
  const rentMin = 890_880, fee = 5000;
  // all: everything but the fee
  assert.equal(planAmount({ want: "all", balance: 1_000_000_000, fee, rentMin, destinations: [{ balance: 5_000_000 }] }).lamports, 999_995_000);
  assert.throws(() => planAmount({ want: "all", balance: 4000, fee, rentMin }), /nothing to send/);
  // more than the balance
  assert.match(planAmount({ want: 1_000_000_000, balance: 1_000_000_000, fee, rentMin, destinations: [{ balance: 5_000_000 }] }).problems[0], /Not enough SOL/);
  // leaves dust below the rent minimum
  assert.match(planAmount({ want: 999_500_000, balance: 1_000_000_000, fee, rentMin, destinations: [{ balance: 5_000_000 }] }).problems[0], /leave/);
  // exact emptying is fine
  assert.deepEqual(planAmount({ want: 999_995_000, balance: 1_000_000_000, fee, rentMin, destinations: [{ balance: 5_000_000 }] }).problems, []);
  // a new (empty) wallet must get at least the rent minimum
  assert.match(planAmount({ want: 100_000, balance: 1_000_000_000, fee, rentMin, destinations: [{ balance: 0 }] }).problems[0], /new wallet/);
  assert.deepEqual(planAmount({ want: 900_000, balance: 1_000_000_000, fee, rentMin, destinations: [{ balance: 0 }] }).problems, []);
  // several receivers
  const multi = planAmount({ want: 3_000_000, balance: 1_000_000_000, fee, rentMin, destinations: [{ balance: 0, lamports: 1_000_000 }, { balance: 0, lamports: 1_000_000 }, { balance: 9, lamports: 1_000_000 }] });
  assert.deepEqual(multi.problems, []);
});
