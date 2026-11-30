// Market data client: argv array, minimal env, key at call time, sandbox, queue, 429 cooldown, timeouts.
// Uses a fake gmgn-cli script; no network, no real key.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGmgn, checkArgs } from "../src/trench/gmgn.js";

const dir = mkdtempSync(join(tmpdir(), "aether-gmgn-"));
const sandbox = join(dir, "sandbox");
const fake = join(dir, "fake-gmgn.js");
const marker = join(dir, "pwned");
class RpcError extends Error { constructor(code, m) { super(m); this.code = code; } }

before(() => {
  writeFileSync(fake, `
    const args = process.argv.slice(2);
    const out = (o) => process.stdout.write(JSON.stringify(o));
    const mode = args[1];
    if (args[0] === "slow") { setTimeout(() => out({ late: true }), 10000); }
    else if (args[0] === "rate") { process.stderr.write("[gmgn-cli] GET /v1/token/info failed: HTTP 429 error=RATE_LIMIT_EXCEEDED. Rate limit resets at x (~2s remaining). key=" + process.env.GMGN_API_KEY); process.exit(1); }
    else if (args[0] === "boom") { process.stderr.write("[gmgn-cli] failed for key " + process.env.GMGN_API_KEY); process.exit(1); }
    else if (args[0] === "notjson") { process.stdout.write("hello"); }
    else if (args[0] === "token" && mode === "info") out({ stat: { top_10_holder_rate: "0.31", creator_hold_rate: 0.05, fresh_wallet_rate: 0.2, top_bundler_trader_percentage: 0.4 }, holder_count: 321, wallet_tags_stat: { smart_wallets: 2, renowned_wallets: 1 }, dev: { creator_token_status: "sell", creator_open_count: 7 }, link: { twitter_username: "cat_coin" } });
    else if (args[0] === "token" && mode === "security") out({ suspected_insider_hold_rate: 0.03, sniper_count: 4, rug_ratio: 0.12 });
    else { const t0 = Date.now(); setTimeout(() => out({ args, env: process.env, cwd: process.cwd(), t0, t1: Date.now() }), 60); }
  `);
});
after(() => rmSync(dir, { recursive: true, force: true }));

function keysWith(map) {
  const reads = [];
  return { reads, getKey: async (n) => { reads.push(n); return map[n] || null; }, hasKey: async (n) => !!map[n] };
}
const mk = (keys, o = {}) => createGmgn({ keys, RpcError, sandbox, binPath: fake, minGapMs: 0, ...o });

test("argv array, no shell: metacharacters arrive literally, --raw appended", async () => {
  const g = mk(keysWith({ gmgn: "test-gmgn-key-123" }));
  const r = await g.call(["track", "kol", "--chain", "sol", "--note", `$(touch ${marker}); echo hi`]);
  assert.deepEqual(r.args, ["track", "kol", "--chain", "sol", "--note", `$(touch ${marker}); echo hi`, "--raw"]);
  assert.equal(existsSync(marker), false);
});

test("minimal environment, key read at call time, sandbox HOME and cwd", async () => {
  process.env.AETHER_TEST_SECRET = "must-not-leak";
  const keys = keysWith({ gmgn: "test-gmgn-key-123" });
  const g = mk(keys);
  assert.equal(keys.reads.length, 0, "nothing read before a call");
  const r = await g.call(["portfolio", "info"]);
  assert.deepEqual(keys.reads, ["gmgn"]);
  const names = Object.keys(r.env).filter((k) => k !== "__CF_USER_TEXT_ENCODING");
  assert.deepEqual(names.sort(), ["GMGN_API_KEY", "HOME", "LANG", "NODE_NO_WARNINGS", "PATH"]);
  assert.equal(r.env.GMGN_API_KEY, "test-gmgn-key-123");
  assert.equal(r.env.AETHER_TEST_SECRET, undefined);
  assert.equal(r.env.GMGN_PRIVATE_KEY, undefined, "read-only commands never see the trading key");
  assert.equal(r.env.HOME, sandbox);
  assert.equal(r.cwd.replace(/^\/private/, ""), sandbox.replace(/^\/private/, ""));
  assert.equal(statSync(sandbox).mode & 0o777, 0o700);
  delete process.env.AETHER_TEST_SECRET;
});

test("trading commands get the private key; without it they refuse", async () => {
  const both = mk(keysWith({ gmgn: "k-api-000000", gmgn_private: "k-private-000000" }));
  const r = await both.call(["swap", "--chain", "sol"]);
  assert.equal(r.env.GMGN_PRIVATE_KEY, "k-private-000000");
  const apiOnly = mk(keysWith({ gmgn: "k-api-000000" }));
  await assert.rejects(apiOnly.call(["swap", "--chain", "sol"]), (e) => e.code === "E_NO_KEY");
  assert.equal(await apiOnly.canTrade(), false);
  assert.equal(await both.canTrade(), true);
});

test("no key: available() is false and calls fail with E_NO_KEY", async () => {
  const g = mk(keysWith({}));
  assert.equal(await g.available(), false);
  await assert.rejects(g.call(["token", "info", "--chain", "sol", "--address", "x"]), (e) => e.code === "E_NO_KEY");
});

test("timeout kills the child", async () => {
  const g = mk(keysWith({ gmgn: "k-api-000000" }));
  const t0 = Date.now();
  await assert.rejects(g.call(["slow"], { timeoutMs: 300 }), (e) => e.code === "E_GMGN_TIMEOUT");
  assert.ok(Date.now() - t0 < 2000);
});

test("429 starts a cooldown; errors never echo the key", async () => {
  const g = mk(keysWith({ gmgn: "secret-api-key-xyz" }));
  await assert.rejects(g.call(["rate"]), (e) => e.code === "E_GMGN_RATE" && !e.message.includes("secret-api-key-xyz"));
  assert.ok(g.status().coolingDownMs > 1000);
  await assert.rejects(g.call(["portfolio", "info"]), (e) => e.code === "E_GMGN_RATE" && /cooling down/.test(e.message));
  const h = mk(keysWith({ gmgn: "secret-api-key-xyz" }));
  await assert.rejects(h.call(["boom"]), (e) => e.code === "E_GMGN" && e.message.includes("[redacted]") && !e.message.includes("secret-api-key-xyz"));
  await assert.rejects(h.call(["notjson"]), (e) => e.code === "E_GMGN" && /non-JSON/.test(e.message));
});

test("one global queue: calls never overlap", async () => {
  const g = mk(keysWith({ gmgn: "k-api-000000" }), { minGapMs: 20 });
  const rs = await Promise.all([1, 2, 3].map((i) => g.call(["portfolio", "info", "--n", String(i)])));
  for (let i = 1; i < rs.length; i++) assert.ok(rs[i].t0 >= rs[i - 1].t1, "next call starts after the previous one ended");
  assert.equal(g.status().calls >= 3, true);
});

test("argument checks", () => {
  assert.throws(() => checkArgs([]), /non-empty/);
  assert.throws(() => checkArgs(["token", 5]), /strings/);
  assert.throws(() => checkArgs(["token", "a\nb"]), /bad argument/);
  assert.throws(() => checkArgs(["--evil"]), /bad command/);
  assert.equal(checkArgs(["token", "info"]), true);
});

test("tokenRisk maps the market data source ratios to the TokenSnap percent fields", async () => {
  const g = mk(keysWith({ gmgn: "k-api-000000" }));
  const r = await g.tokenRisk("Mint1111111111111111111111111111111111111");
  assert.equal(r.top10Pct, 31);
  assert.equal(r.devPct, 5);
  assert.equal(r.insiderPct, 3);
  assert.equal(r.freshWalletPct, 20);
  assert.equal(r.sniperCount, 4);
  assert.equal(r.devSold, true);
  assert.equal(r.twitter, "https://x.com/cat_coin");
});
