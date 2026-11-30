/**
 * vault — the master seed, the vault wallet, the bundle wallets and the moves
 * between them.
 *
 *   - The recovery phrase (12 words) is made on first start and kept only in
 *     the macOS Keychain (secret "master_seed"). Wallet i is m/44'/501'/i'/0':
 *     0 is the vault, 1 and up are bundle wallets (at most 20).
 *   - The database holds metadata only: index, address, label, on/off, last balance.
 *   - Money moves between the vault, the bundle wallets and the owner's
 *     wallet (an address; Aether holds no key for it). It leaves that set only
 *     through a withdrawal typed on the Mac. Who may do what, and where money
 *     may go, is decided in fence.js and nowhere else.
 *   - Not armed: every move is a dry run (built, signed, simulated, not sent).
 *
 *   ctx.services.vault  { ready, armed, vaultAddress, gmgnAddress, wallets, activeWallets, isInside, signMessage, solana }
 */
import { randomUUID } from "node:crypto";
import { allow, fenceMove, caller, readAmount, planAmount, ARM_PHRASE, SEED_PHRASE } from "./fence.js";
import { createSigner, setInternals, SeedError } from "./signer.js";
import { createSolana } from "./solana.js";
import { compileLegacy, transferIx, serializeTx, parseMessage, isAddress, b58, LAMPORTS, MAX_TX_BYTES } from "./tx.js";

export const MAX_WALLETS = 20;
const LABEL_MAX = 24;
const DEFAULT_FEE = 5000; // lamports per signature

const MIGRATIONS = [
  "CREATE TABLE vault_wallets (idx INTEGER PRIMARY KEY, address TEXT NOT NULL UNIQUE, label TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, lamports INTEGER NOT NULL DEFAULT 0, balance_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)",
  "CREATE TABLE vault_transfers (id TEXT PRIMARY KEY, at INTEGER NOT NULL, by TEXT NOT NULL, json TEXT NOT NULL)",
  "CREATE INDEX vault_transfers_at ON vault_transfers(at)",
  "CREATE TABLE vault_state (key TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at INTEGER NOT NULL)",
];

/** hooks (tests): { fetch, sleep, now } */
export async function register(ctx, hooks = {}) {
  const { db, bus, keys, rpc, config, RpcError } = ctx;
  const log = ctx.log.child("vault");
  const now = hooks.now || Date.now;
  const sleep = hooks.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const fetch = hooks.fetch || ((...a) => globalThis.fetch(...a));
  db.migrate("vault", MIGRATIONS);
  const solana = createSolana({ keys, fetch, sleep });
  const signer = createSigner(keys);

  /* ───────────── state ───────────── */

  const getState = (k, d) => { const r = db.get("SELECT json FROM vault_state WHERE key = ?", k); if (!r) return d; try { return JSON.parse(r.json); } catch { return d; } };
  const setState = (k, v) => db.run("INSERT INTO vault_state (key, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at", k, JSON.stringify(v), now());
  const S = { ready: false, problem: "", vault: "", evm: "", rpcKind: "public", bootAt: 0 };

  async function boot() {
    S.bootAt = now();
    const known = db.get("SELECT address FROM vault_wallets WHERE idx = 0")?.address || null;
    try {
      const r = await signer.ensure({ known });
      if (!known) db.run("INSERT INTO vault_wallets (idx, address, label, active, created_at) VALUES (0, ?, 'Vault', 1, ?)", r.vault, now());
      S.ready = true; S.problem = ""; S.vault = r.vault;
      try { S.evm = (await signer.evmAddresses([0]))[0]; } catch { S.evm = ""; }
      if (r.created) log("made a new recovery phrase and saved it in the Keychain");
    } catch (e) {
      S.ready = false;
      S.problem = e instanceof SeedError ? e.message : "The vault could not reach the Keychain.";
      log.warn("not ready: " + S.problem);
    }
    try { S.rpcKind = await solana.kind(); } catch { /* */ }
  }
  await boot();

  const needReady = async () => {
    if (!S.ready && now() - S.bootAt > 15_000) await boot();
    if (!S.ready) throw new RpcError("E_NOT_READY", S.problem || "The vault is not ready yet.");
  };

  /* ───────────── wallets ───────────── */

  const rows = () => db.all("SELECT * FROM vault_wallets ORDER BY idx");
  const rowOf = (address) => db.get("SELECT * FROM vault_wallets WHERE address = ?", String(address || ""));
  const toWallet = (r) => ({ address: r.address, role: r.idx === 0 ? "vault" : "bundle", index: r.idx, label: r.label, active: r.idx === 0 ? true : !!r.active, sol: r.lamports / LAMPORTS, balanceAt: r.balance_at });
  const bundles = () => rows().filter((r) => r.idx > 0).map(toWallet);

  /** The trading wallet: pinned here by vault.gmgn.set (Mac only) and stored in trench.liveWallet. Both must agree. */
  const liveWallet = () => String(config.get("trench")?.liveWallet || "");
  const gmgn = () => { const pin = getState("gmgn", ""); return pin && pin === liveWallet() ? pin : ""; };
  const fenceSet = () => {
    const pin = getState("gmgn", ""), live = liveWallet(), ok = !!pin && pin === live;
    const v = db.get("SELECT address FROM vault_wallets WHERE idx = 0")?.address || "";
    return { vault: v, bundles: new Set(rows().filter((r) => r.idx > 0).map((r) => r.address)), gmgn: ok ? pin : "", gmgnConflict: ok ? "" : (live || pin) };
  };
  const isInside = (a) => { const f = fenceSet(); return !!a && (a === f.vault || f.bundles.has(a) || (!!f.gmgn && a === f.gmgn)); };

  const dayStart = () => { const d = new Date(now()); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const usedToday = () => {
    let n = 0;
    for (const r of db.all("SELECT json FROM vault_transfers WHERE by = 'agent' AND at >= ?", dayStart())) {
      try { const t = JSON.parse(r.json); if (t.status !== "failed" && !t.error) n += t.sol; } catch { /* */ }
    }
    return Math.round(n * 1e9) / 1e9;
  };

  function status() {
    const all = rows();
    const v = all.find((r) => r.idx === 0);
    const g = gmgn();
    const gb = getState("gmgnBalance", null);
    const auth = getState("authority", { on: false, dailySol: 0 });
    const out = {
      ready: S.ready,
      seedBackedUp: !!getState("seedBackedUp", false),
      armed: !!getState("armed", false),
      vault: v ? toWallet(v) : { address: "", role: "vault", index: 0, label: "Vault", active: true, sol: 0, balanceAt: 0 },
      gmgn: g ? { address: g, role: "gmgn", index: -1, label: "Trading wallet", active: false, sol: gb?.address === g ? gb.lamports / LAMPORTS : 0, balanceAt: gb?.address === g ? gb.at : 0 } : null,
      wallets: all.filter((r) => r.idx > 0).map(toWallet),
      agent: { authority: !!auth.on, dailySol: auth.dailySol || 0, usedTodaySol: usedToday() },
      rpc: S.rpcKind,
      exercised: !!getState("exercised", false),
      maxWallets: MAX_WALLETS,
      // beyond the contract: the BSC wallet from the same phrase (m/44'/60'/0'/0/0). Receive and hold only for now.
      evm: S.evm ? { address: S.evm, chain: "bsc", bnb: getState("evmBalance", null)?.address === S.evm ? getState("evmBalance", null).bnb : 0, balanceAt: getState("evmBalance", null)?.address === S.evm ? getState("evmBalance", null).at : 0 } : null,
    };
    if (!S.ready) out.problem = S.problem;
    return out;
  }
  const emitStatus = () => { const s = status(); bus.emit("vault.status", s); return s; };

  async function refreshBalances() {
    const all = rows(), g = gmgn();
    const list = [...all.map((r) => r.address), ...(g ? [g] : [])];
    if (!list.length) return;
    const m = await solana.balancesLamports(list);
    const t = now();
    db.tx(() => { for (const r of all) db.run("UPDATE vault_wallets SET lamports = ?, balance_at = ? WHERE idx = ?", m.get(r.address) ?? 0, t, r.idx); });
    if (g) setState("gmgnBalance", { address: g, lamports: m.get(g) ?? 0, at: t });
  }

  /* ───────────── one money operation at a time ───────────── */

  let chain = Promise.resolve();
  const lock = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };

  let rentCache = 0;
  const rentMin = async () => (rentCache ||= await solana.rentExemptMin(0));

  const solanaError = (e) => (e instanceof RpcError ? e : new RpcError("E_SOLANA", e?.message || "The Solana network could not be reached."));
  const simText = (err) => (typeof err === "string" ? err : JSON.stringify(err)).slice(0, 160);
  const fmt = (lam) => `${+(lam / LAMPORTS).toFixed(9)} SOL`;

  /**
   * Build, sign and (when armed) send one transaction from `from` paying each
   * of `outs` = [{ to, want: lamports | "all", kind }]. The fence was already
   * checked by the caller (fenceMove). → VaultTransfer[]
   */
  async function sendFrom(meta, from, outs) {
    const fromRow = rowOf(from);
    if (!fromRow) throw new RpcError("E_FORBIDDEN", "Money can only be sent from the vault or one of its bundle wallets.");
    const armed = !!getState("armed", false);
    let rent, bh, bal;
    try {
      [rent, bh, bal] = await Promise.all([rentMin(), solana.latestBlockhash(), solana.balancesLamports([from, ...outs.map((o) => o.to)])]);
    } catch (e) { throw solanaError(e); }
    const draft = compileLegacy({ payer: from, recentBlockhash: bh.blockhash, instructions: outs.map((o) => transferIx(from, o.to, 1)) });
    const fee = (await solana.feeForMessage(draft)) ?? DEFAULT_FEE;

    let amounts, plan;
    if (outs.length === 1) {
      plan = planAmount({ want: outs[0].want, balance: bal.get(from) ?? 0, fee, rentMin: rent, destinations: [{ balance: bal.get(outs[0].to) ?? 0 }] });
      amounts = [plan.lamports];
    } else {
      amounts = outs.map((o) => o.want);
      plan = planAmount({ want: amounts.reduce((s, x) => s + x, 0), balance: bal.get(from) ?? 0, fee, rentMin: rent, destinations: outs.map((o, i) => ({ balance: bal.get(o.to) ?? 0, lamports: amounts[i] })) });
    }
    const total = amounts.reduce((s, x) => s + x, 0);

    const who = caller(meta);
    if (who === "agent") {
      const auth = getState("authority", { on: false, dailySol: 0 });
      const used = usedToday();
      if (used * LAMPORTS + total > (auth.dailySol || 0) * LAMPORTS + 0.5) {
        throw new RpcError("E_LIMIT", `That is over the agent's daily vault limit: ${auth.dailySol || 0} SOL a day, ${used} SOL used today, this move is ${fmt(total)}.`);
      }
    }
    if (armed && plan.problems.length) throw new RpcError("E_BAD_REQUEST", plan.problems.join(" "));

    const message = compileLegacy({ payer: from, recentBlockhash: bh.blockhash, instructions: outs.map((o, i) => transferIx(from, o.to, amounts[i])) });
    const sigs = await signer.sign([{ index: fromRow.idx, address: from }], message).catch((e) => { throw new RpcError("E_NOT_READY", e instanceof SeedError ? e.message : "The wallet key could not be made."); });
    const sig = sigs.get(from);
    const tx = serializeTx([sig], message);
    if (tx.length > MAX_TX_BYTES) throw new RpcError("E_BAD_REQUEST", "Too many wallets for one transfer. Pick fewer.");
    const sigB58 = b58(sig);

    let status = null, error, sent = false;
    if (!armed) {
      status = "dry_run";
      if (plan.problems.length) error = "Dry run. A real transfer would be refused: " + plan.problems.join(" ");
      else {
        try { const sim = await solana.simulate(tx); if (sim.err) error = "Dry run. The network says this would fail: " + simText(sim.err); }
        catch (e) { error = "Dry run. The network could not check it: " + (e?.message || "no answer"); }
      }
    } else {
      try { await solana.send(tx); sent = true; } catch (e) {
        if (e?.network) { status = "sent"; sent = true; error = "The network did not answer. The transfer may still go through: check the wallet before trying again."; }
        else { status = "failed"; error = e?.message || "The network refused the transfer."; }
      }
      if (!status) {
        const w = await solana.waitFor(sigB58);
        status = w.status;
        if (w.status === "failed") error = "The network rejected the transfer. No SOL moved except the network fee.";
      }
    }

    const by = who === "agent" ? "agent" : "owner";
    const via = ["desktop", "cli", "agent", "remote"].includes(meta?.client) ? meta.client : "agent";
    const at = now();
    const out = outs.map((o, i) => ({
      id: randomUUID(), at, by, via, from, to: o.to, sol: amounts[i] / LAMPORTS, kind: o.kind, status,
      ...(sent ? { sig: sigB58 } : {}), ...(error ? { error } : {}),
    }));
    db.tx(() => { for (const t of out) db.run("INSERT INTO vault_transfers (id, at, by, json) VALUES (?, ?, ?, ?)", t.id, t.at, t.by, JSON.stringify(t)); });
    for (const t of out) bus.emit("vault.transfer", t);
    if (status === "confirmed" && !getState("exercised", false)) { setState("exercised", true); log("first real vault transfer confirmed"); }
    if (armed) { try { await refreshBalances(); } catch { /* balances stay as they were */ } }
    emitStatus();

    const what = `${fmt(total)} ${outs.length > 1 ? `to ${outs.length} wallets` : out[0].kind === "to_gmgn" ? "to the trading wallet" : out[0].kind === "withdraw" ? "withdrawn" : "moved"}`;
    if (status !== "dry_run" || by === "agent") ctx.services.remote?.notify?.({ kind: "vault", title: "Vault", body: `${what} (${status === "dry_run" ? "dry run" : status})` });
    if (by === "agent") ctx.think?.("act", `Vault: ${what}${status === "dry_run" ? " (dry run)" : ""}`, { source: "wallets", intensity: 0.6 });
    log(`${out[0].kind} ${what}: ${status}${error ? " (" + error.slice(0, 80) + ")" : ""}`);
    return out;
  }

  const authority = () => !!getState("authority", { on: false }).on;

  /* ───────────── RPC ───────────── */

  rpc.handle("vault.status", async ({ refresh } = {}, meta) => {
    allow("read", meta);
    if (!S.ready && now() - S.bootAt > 15_000) await boot();
    try { S.rpcKind = await solana.kind(); } catch { /* */ }
    if (refresh && S.ready) { try { await refreshBalances(); } catch (e) { throw solanaError(e); } }
    return refresh ? emitStatus() : status();
  });

  /**
   * The EVM wallet (one address on every EVM chain, from the same recovery phrase): its address and
   * its balance on Elysium (HYPE, the default) or BNB Chain (BNB), read through the public nodes.
   * Nothing here can send.
   */
  const EVM_READ = {
    elysium: { native: "HYPE", name: "Elysium", explorer: "https://elysium.kinetiq.xyz/address/", pool: () => ctx.services.elysium?.rpc?.() },
    bsc: { native: "BNB", name: "BNB Chain", explorer: "https://bscscan.com/address/", pool: () => ctx.services.bsc?.rpc?.() },
  };
  rpc.handle("vault.evm", async ({ refresh, chain = "elysium" } = {}, meta) => {
    allow("read", meta);
    await needReady();
    const net = EVM_READ[chain];
    if (!net) throw new RpcError("E_BAD_REQUEST", "chain must be elysium or bsc");
    if (!S.evm) S.evm = (await signer.evmAddresses([0]))[0];
    const key = chain === "bsc" ? "evmBalance" : "evmBalance:" + chain; // the BNB Chain entry keeps the name it was saved under
    if (refresh) {
      const pool = await net.pool();
      if (!pool) throw new RpcError("E_NOT_READY", `The ${net.name} connection is not up yet.`);
      try {
        const wei = await pool.balance(S.evm);
        setState(key, { address: S.evm, amount: Number(wei / 1_000_000_000n) / 1e9, bnb: chain === "bsc" ? Number(wei / 1_000_000_000n) / 1e9 : undefined, at: now() });
      } catch (e) { throw new RpcError("E_UPSTREAM", `Could not read the ${net.name} balance: ` + String(e?.message || e).slice(0, 120)); }
      emitStatus();
    }
    const b = getState(key, null);
    const mine = b?.address === S.evm;
    const amount = mine ? (b.amount ?? b.bnb ?? 0) : 0;
    return { address: S.evm, chain, native: net.native, amount, ...(chain === "bsc" ? { bnb: amount } : {}), balanceAt: mine ? b.at : 0, explorer: net.explorer + S.evm, canSend: false };
  });

  rpc.handle("vault.transfers", ({ limit } = {}, meta) => {
    allow("read", meta);
    const n = Math.max(1, Math.min(500, Math.floor(Number(limit) || 50)));
    return db.all("SELECT json FROM vault_transfers ORDER BY at DESC, rowid DESC LIMIT ?", n).map((r) => JSON.parse(r.json));
  });

  rpc.handle("vault.gmgn.set", async ({ address } = {}, meta) => {
    allow("gmgn", meta);
    address = String(address ?? "").trim();
    if (!isAddress(address)) throw new RpcError("E_BAD_REQUEST", "That is not a valid Solana address.");
    if (rowOf(address)) throw new RpcError("E_BAD_REQUEST", "That is one of the vault's own wallets. Enter the address of your trading wallet.");
    const live = liveWallet();
    if (live && live !== address && config.get("app")?.mode === "live") throw new RpcError("E_BUSY", "Live trading is on with the current trading wallet. Switch the trader back to paper first.");
    setState("gmgn", address);
    if (live !== address) config.set("trench", { liveWallet: address });
    log("trading wallet set on the Mac");
    return emitStatus();
  });

  rpc.handle("vault.wallet.create", async ({ label, count } = {}, meta) => {
    allow("wallet", meta);
    await needReady();
    const n = count === undefined ? 1 : Number(count);
    if (!Number.isInteger(n) || n < 1) throw new RpcError("E_BAD_REQUEST", "Count must be a whole number of wallets, 1 or more.");
    const have = rows().filter((r) => r.idx > 0);
    if (have.length + n > MAX_WALLETS) throw new RpcError("E_LIMIT", `You can have at most ${MAX_WALLETS} bundle wallets. You have ${have.length}.`);
    let name = label === undefined || label === null || label === "" ? null : cleanLabel(label);
    if (name && n > 1) throw new RpcError("E_BAD_REQUEST", "A label can only be given when making one wallet.");
    if (name) uniqueLabel(name);
    return lock(async () => {
      const start = (db.get("SELECT MAX(idx) AS m FROM vault_wallets")?.m ?? 0) + 1;
      const idxs = Array.from({ length: n }, (_, i) => start + i);
      let addrs;
      try { addrs = await signer.addresses(idxs); } catch (e) { throw new RpcError("E_NOT_READY", e instanceof SeedError ? e.message : "The wallet keys could not be made."); }
      db.tx(() => idxs.forEach((idx, i) => {
        let l = name || `Bundle ${idx}`;
        if (!name && db.get("SELECT 1 FROM vault_wallets WHERE lower(label) = lower(?)", l)) l = `Bundle ${idx}-${addrs[i].slice(0, 4)}`;
        db.run("INSERT INTO vault_wallets (idx, address, label, active, created_at) VALUES (?, ?, ?, 1, ?)", idx, addrs[i], l, now());
      }));
      log(`made ${n} bundle wallet(s)`);
      return emitStatus();
    });
  });

  function cleanLabel(label) {
    const l = String(label).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
    if (!l) throw new RpcError("E_BAD_REQUEST", "The label is empty.");
    if (l.length > LABEL_MAX) throw new RpcError("E_BAD_REQUEST", `Keep the label to ${LABEL_MAX} characters or fewer.`);
    if (/^\d+$/.test(l)) throw new RpcError("E_BAD_REQUEST", "A label cannot be only a number (numbers name wallets by their place).");
    return l;
  }
  function uniqueLabel(l, except) {
    const r = db.get("SELECT address FROM vault_wallets WHERE lower(label) = lower(?)", l);
    if (r && r.address !== except) throw new RpcError("E_BAD_REQUEST", "Another wallet already has that label.");
  }

  rpc.handle("vault.wallet.set", async ({ address, active, label } = {}, meta) => {
    allow("wallet", meta);
    const r = rowOf(address);
    if (!r) throw new RpcError("E_NOT_FOUND", "That wallet is not one of the vault's.");
    if (active !== undefined) {
      if (typeof active !== "boolean") throw new RpcError("E_BAD_REQUEST", "active must be true or false.");
      if (r.idx === 0) throw new RpcError("E_BAD_REQUEST", "The vault itself cannot be switched off.");
      db.run("UPDATE vault_wallets SET active = ? WHERE idx = ?", active ? 1 : 0, r.idx);
    }
    if (label !== undefined) {
      const l = cleanLabel(label);
      uniqueLabel(l, r.address);
      db.run("UPDATE vault_wallets SET label = ? WHERE idx = ?", l, r.idx);
    }
    return emitStatus();
  });

  /** Every move: the fence first, then one at a time. */
  const move = async (meta, { action, from, to, sol, confirm, kind }) => {
    if (!S.ready) { allow(action, meta, { authority: authority() }); await needReady(); }
    const route = fenceMove({ action, meta, authority: authority(), from, to, confirm, set: fenceSet() });
    const want = readAmount(sol);
    return lock(async () => { await needReady(); return sendFrom(meta, from, [{ to, want, kind: kind || route.kind }]); });
  };

  rpc.handle("vault.transfer", async ({ from, to, sol } = {}, meta) => (await move(meta, { action: "move", from, to, sol }))[0]);

  rpc.handle("vault.withdraw", async ({ from, to, sol, confirm } = {}, meta) => (await move(meta, { action: "withdraw", from, to, sol, confirm }))[0]);

  rpc.handle("vault.distribute", async ({ solEach, wallets } = {}, meta) => {
    allow("move", meta, { authority: authority() });
    await needReady();
    const each = readAmount(solEach);
    if (each === "all") throw new RpcError("E_BAD_REQUEST", "Give an amount of SOL for each wallet.");
    let targets;
    if (wallets !== undefined) {
      if (!Array.isArray(wallets) || !wallets.length) throw new RpcError("E_BAD_REQUEST", "wallets must be a list of bundle wallet addresses.");
      targets = [...new Set(wallets.map(String))];
    } else targets = bundles().filter((w) => w.active).map((w) => w.address);
    if (!targets.length) throw new RpcError("E_BAD_REQUEST", "No bundle wallets are switched on. Make one or switch one on first.");
    const set = fenceSet();
    for (const to of targets) {
      fenceMove({ action: "move", meta, authority: authority(), from: S.vault, to, set });
      if (!set.bundles.has(to)) throw new RpcError("E_BAD_REQUEST", "Spreading only goes to bundle wallets.");
    }
    return lock(() => sendFrom(meta, S.vault, targets.map((to) => ({ to, want: each, kind: "distribute" }))));
  });

  rpc.handle("vault.sweep", async ({ wallets } = {}, meta) => {
    allow("move", meta, { authority: authority() });
    await needReady();
    let list = bundles().map((w) => w.address);
    if (wallets !== undefined) {
      if (!Array.isArray(wallets) || !wallets.length) throw new RpcError("E_BAD_REQUEST", "wallets must be a list of bundle wallet addresses.");
      list = [...new Set(wallets.map(String))];
    }
    const set = fenceSet();
    for (const from of list) {
      fenceMove({ action: "move", meta, authority: authority(), from, to: S.vault, set });
      if (from === S.vault) throw new RpcError("E_BAD_REQUEST", "Sweeping moves money from bundle wallets into the vault.");
    }
    return lock(async () => {
      let bal;
      try { bal = await solana.balancesLamports(list); } catch (e) { throw solanaError(e); }
      const out = [];
      let firstError = null;
      for (const from of list) {
        if ((bal.get(from) ?? 0) <= DEFAULT_FEE) continue; // nothing worth sending
        try { out.push(...(await sendFrom(meta, from, [{ to: S.vault, want: "all", kind: "sweep" }]))); } catch (e) { firstError ||= e; if (e?.code === "E_LIMIT") break; }
      }
      if (!out.length && firstError) throw firstError;
      return out;
    });
  });

  rpc.handle("vault.arm", async ({ on, confirm } = {}, meta) => {
    if (on === true) {
      allow("arm", meta);
      if (confirm !== ARM_PHRASE) throw new RpcError("E_FORBIDDEN", `To turn on real transfers, type ${ARM_PHRASE} to confirm.`);
      await needReady();
      if (!getState("seedBackedUp", false)) throw new RpcError("E_CONFIG", "Back up the recovery phrase first (Vault, recovery phrase), then turn on real transfers.");
      setState("armed", true);
      log.warn("real vault transfers turned on");
    } else if (on === false) {
      allow("disarm", meta);
      setState("armed", false);
      log("real vault transfers turned off");
    } else throw new RpcError("E_BAD_REQUEST", "on must be true or false.");
    return emitStatus();
  });

  rpc.handle("vault.authority", async ({ on, dailySol } = {}, meta) => {
    allow("authority", meta);
    if (typeof on !== "boolean") throw new RpcError("E_BAD_REQUEST", "on must be true or false.");
    const cur = getState("authority", { on: false, dailySol: 0 });
    let cap = cur.dailySol || 0;
    if (dailySol !== undefined) {
      const n = Number(dailySol);
      if (!Number.isFinite(n) || n < 0 || n > 1000) throw new RpcError("E_BAD_REQUEST", "The daily limit must be a number of SOL from 0 to 1000.");
      cap = n;
    }
    if (on && !(cap > 0)) throw new RpcError("E_BAD_REQUEST", "Give the agent a daily limit above 0 SOL.");
    setState("authority", { on, dailySol: cap });
    log(`agent vault authority ${on ? "on, " + cap + " SOL a day" : "off"}`);
    return emitStatus();
  });

  rpc.handle("vault.seed.reveal", async ({ confirm, code } = {}, meta) => {
    allow("seed", meta);
    if (confirm !== SEED_PHRASE) throw new RpcError("E_FORBIDDEN", `To show the recovery phrase, type ${SEED_PHRASE} to confirm.`);
    await needReady();
    const totp = ctx.services.totp;
    if (totp?.enrolled?.()) {
      if (!code) throw new RpcError("E_OTP_REQUIRED", "Enter a code from your authenticator app as well.");
      const v = totp.verify(String(code).trim());
      if (!v?.ok) throw new RpcError("E_OTP_BAD", v?.reason === "locked" ? "Too many wrong codes. Wait a few minutes and try again." : v?.reason === "used" ? "That code was already used. Wait for the next one." : "That authenticator code is not right.");
    }
    let words;
    try { words = await signer.reveal(); } catch (e) { throw new RpcError("E_NOT_READY", e instanceof SeedError ? e.message : "The recovery phrase could not be read."); }
    log("the recovery phrase was shown on the Mac");
    return { words };
  });

  rpc.handle("vault.seed.confirm", async ({ words } = {}, meta) => {
    allow("seed", meta);
    await needReady();
    const lockUntil = getState("confirmLock", 0);
    if (lockUntil > now()) throw new RpcError("E_BUSY", "Too many wrong tries. Wait 10 minutes, then show the recovery phrase again and check it.");
    if (!words || typeof words !== "object" || Array.isArray(words)) throw new RpcError("E_BAD_REQUEST", "Give the words asked for, by their place in the phrase.");
    const entries = Object.entries(words).map(([k, v]) => [Number(k), String(v ?? "").trim().toLowerCase()]);
    if (entries.length < 3 || entries.some(([k]) => !Number.isInteger(k) || k < 1 || k > 24) || new Set(entries.map(([k]) => k)).size !== entries.length) throw new RpcError("E_BAD_REQUEST", "Give at least three words, each with its place in the phrase (1 to 12).");
    let real;
    try { real = await signer.reveal(); } catch (e) { throw new RpcError("E_NOT_READY", e instanceof SeedError ? e.message : "The recovery phrase could not be read."); }
    const ok = entries.every(([k, w]) => k <= real.length && real[k - 1] === w);
    real.fill?.("");
    if (!ok) {
      const fails = getState("confirmFails", 0) + 1;
      if (fails >= 5) { setState("confirmFails", 0); setState("confirmLock", now() + 10 * 60_000); }
      else setState("confirmFails", fails);
      throw new RpcError("E_BAD_REQUEST", "Those words do not match the recovery phrase. Check your written copy and try again.");
    }
    setState("confirmFails", 0);
    setState("seedBackedUp", true);
    log("the owner confirmed the recovery phrase backup");
    return emitStatus();
  });

  /* ───────────── service ───────────── */

  ctx.services.vault = {
    ready: () => S.ready,
    armed: () => !!getState("armed", false),
    vaultAddress: () => S.vault,
    gmgnAddress: () => gmgn(),
    wallets: () => bundles(),
    activeWallets: () => bundles().filter((w) => w.active),
    isInside,
    /**
     * An ed25519 signature by the vault or a bundle wallet over `bytes`. Async: the key comes
     * from the Keychain. Refuses bytes that read as a Solana transaction message, so this
     * can never be used to move money around the fence.
     */
    async signMessage(address, bytes) {
      const r = rowOf(address);
      if (!r) throw new Error("only the vault and its bundle wallets can sign");
      const msg = Uint8Array.from(bytes || []);
      if (!msg.length || msg.length > 4096) throw new Error("message must be 1 to 4096 bytes");
      let tx = false;
      try { parseMessage(msg, { exact: false }); tx = true; } catch { /* not a transaction: fine */ }
      if (tx) throw new Error("refused: those bytes read as a Solana transaction");
      const sigs = await signer.sign([{ index: r.idx, address: r.address }], msg);
      return sigs.get(r.address);
    },
    solana: { call: (method, params) => solana.call(method, params), balance: (address) => solana.balance(address) },
  };

  // For the seed bundle route (core/src/cook/seed): module-private, never on ctx.services.
  setInternals(ctx, {
    ready: () => S.ready,
    problem: () => S.problem,
    vaultAddress: () => S.vault,
    wallet: (address) => { const r = rowOf(address); return r ? toWallet(r) : null; },
    wallets: () => rows().map(toWallet),
    /** Sign `message` with each of `who` (addresses of the vault or bundle wallets; anything else is refused). */
    sign: (who, message) => {
      const list = who.map((w) => ({ row: rowOf(w), address: w }));
      if (list.some((x) => !x.row)) return Promise.reject(new SeedError("Only the vault and its bundle wallets can sign."));
      return signer.sign(list.map((x) => ({ index: x.row.idx, address: x.address })), message);
    },
    freshKeypair: () => signer.freshKeypair(),
    lock,
    getState, setState,
    refresh: async () => { try { await refreshBalances(); } catch { /* */ } emitStatus(); },
    log: log.child("seed"),
  });

  const offKeys = bus.on("sys.keys", () => { solana.kind().then((k) => { S.rpcKind = k; }).catch(() => {}); });
  return { stop() { offKeys(); } };
}
