// The chain layer through a real in-process daemon: a new install trades on BSC (paper
// only), BSC events reach the board, the chain switch is Mac-only and keeps one paper
// account per chain.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeBscLog, SEL, FOUR_HELPER, FLAP_PORTAL, callData, parseFourInfo, parseFlapV5 } from "../src/trench/bsc/decode.js";
import { createAssembler } from "../src/trench/bsc/assemble.js";

const home = mkdtempSync(join(tmpdir(), "v-chain-rpc-"));
process.env.AETHER_HOME = home;
process.env.AETHER_KEYCHAIN = "memory";
const { startDaemon } = await import("../src/daemon.js");
const { connect } = await import("../src/client.js");

const F = JSON.parse(readFileSync(new URL("./fixtures/bsc-logs.json", import.meta.url), "utf8"));
let d, test1, cli, svc;

before(async () => {
  d = await startDaemon({ quiet: true, modules: ["sys", "memory", "trench"] });
  svc = d.ctx.services.trench;
  test1 = await connect({ client: "test" });
  cli = await connect({ client: "cli" });
  await test1.call("sys.config.set", { ns: "trench", patch: { tapeSource: "none" } });
});
after(async () => { test1?.close(); cli?.close(); await d?.stop(); rmSync(home, { recursive: true, force: true }); });

test("a new install trades on BSC in BNB, and live trading is refused there", async () => {
  const c = await test1.call("chain.get");
  assert.equal(c.trade, "bsc");
  assert.ok(c.chains.some((x) => x.id === "bsc" && x.native === "BNB" && x.live === false));
  const s = await test1.call("trench.start", { strategy: "balanced" });
  assert.equal(s.chain, "bsc");
  assert.equal(s.unit, "BNB");
  assert.equal(s.liveAllowed, false);
  const pf = await test1.call("portfolio.get");
  assert.equal(pf.chain, "bsc");
  assert.equal(pf.startSol, 0.2);
  await assert.rejects(test1.call("trade.arm", { mode: "live", confirm: "ARM LIVE" }), (e) => e.code === "E_FORBIDDEN" && /paper only on BSC/.test(e.message));
});

test("BSC events from real logs reach the board with chain, venue and BNB-priced market caps", async () => {
  const evs = [];
  const a = createAssembler({
    lookup: async (venue, token) => {
      const key = venue === "four" ? FOUR_HELPER + ":" + callData(SEL.fourInfo, token) : FLAP_PORTAL + ":" + callData(SEL.flapV5, token);
      const r = F.calls[key];
      return !r || r.error ? null : venue === "four" ? parseFourInfo(r) : parseFlapV5(r);
    },
    emit: (e) => evs.push(e), now: () => Date.now(),
  });
  await a.ingest(F.logs.map(decodeBscLog).filter(Boolean));
  const t0 = Date.now() - 5000;
  evs.forEach((e, i) => svc._feed({ ...e, at: t0 + i }));
  await test1.call("sys.config.set", { ns: "feedview", patch: { enabled: false } });
  await test1.call("sys.config.set", { ns: "trench", patch: { feedMinScore: 0 } });
  const feed = await test1.call("trench.feed", { limit: 50, sort: "new" });
  const list = feed.tokens || feed;
  assert.ok(list.length > 0);
  for (const t of list) {
    assert.equal(t.chain, "bsc");
    assert.ok(["four", "flap", "pancake"].includes(t.pool));
    if (t.mcapSol > 0) assert.ok(Math.abs(t.mcapUsd / t.mcapSol - svc._market.bnbUsd) < 1, "USD from the BNB price");
  }
  const one = await test1.call("trench.token", { mint: "0x" + list[0].mint.slice(2).toUpperCase() });
  assert.equal(one.token.mint, list[0].mint, "a checksummed or upper-case address finds the coin");
});

test("the chain switch is Mac-only, keeps one paper account per chain, and Solana is still there", async () => {
  await assert.rejects(test1.call("chain.set", { trade: "sol" }), (e) => e.code === "E_FORBIDDEN");
  await cli.call("portfolio.deposit", { sol: 0.3 });
  const bsc = await cli.call("portfolio.get");
  assert.equal(bsc.chain, "bsc");
  assert.ok(Math.abs(bsc.cashSol - 0.5) < 1e-9);
  const r = await cli.call("chain.set", { trade: "sol" });
  assert.equal(r.trade, "sol");
  const s = await cli.call("trench.status");
  assert.equal(s.chain, "sol");
  assert.equal(s.running, true, "the engine came back on the new chain");
  const sol = await cli.call("portfolio.get");
  assert.equal(sol.chain, "sol");
  assert.equal(sol.unit, "SOL");
  assert.equal(sol.startSol, 1, "Solana's own account, in SOL");
  const back = await cli.call("chain.set", { trade: "bsc" });
  assert.equal(back.trade, "bsc");
  const again = await cli.call("portfolio.get");
  assert.ok(Math.abs(again.cashSol - 0.5) < 1e-9, "the BSC account was kept while away");
  await cli.call("trench.stop");
});
