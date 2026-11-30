/**
 * cook/seed — launch a pump.fun coin from the vault's own wallets.
 *
 * The vault wallet creates the coin and makes the creator's first buy; the
 * active bundle wallets buy in the same Jito bundle. Transactions come from
 * PumpPortal's local transaction API (trade-local: unsigned transactions, no
 * key ever leaves the Mac), are checked by check.js, signed inside the vault
 * module and sent to Jito's block engine. PumpPortal's Lightning API, which
 * holds keys for you, is not used.
 *
 * The coin's picture and details are pinned through Pinata (uploads.pinata.cloud/v3/files,
 * the `pinata` key as a bearer token, links on ipfs.io) as PumpPortal's creation page shows.
 * Without that key the old pump.fun upload is tried, and every screen says it is listed as
 * no longer supported. plan.metadataUri skips both. Dry runs upload nothing.
 *
 * A Jito bundle holds at most 5 transactions: the create plus 4 buys go in the
 * first bundle, more buys go in follow-up bundles right after it lands.
 * Bundles are built plainly: no random delays, no amount jitter.
 *
 * This route has never run for real on a Mac until exercised() says so.
 * The cook module (core/src/cook) imports this lazily and treats it as optional:
 *   const seed = await import("./seed/index.js").then((m) => m.createSeedRoute(ctx)).catch(() => null)
 */
import { internalsFor } from "../../vault/signer.js";
import { createSolana } from "../../vault/solana.js";
import { splitTx, serializeTx, placeSignature, b58, isAddress, toBase64, LAMPORTS } from "../../vault/tx.js";
import { base58 } from "@scure/base";
import { checkTx, CheckError } from "./check.js";

export const PUMPPORTAL_LOCAL = "https://pumpportal.fun/api/trade-local";
export const PUMP_IPFS = "https://pump.fun/api/ipfs"; // fallback only: PumpPortal lists it as no longer supported
export const PINATA_UPLOAD = "https://uploads.pinata.cloud/v3/files";
export const IPFS_GATEWAY = "https://ipfs.io/ipfs/"; // the gateway PumpPortal's creation page builds links with
const UPLOAD_TIMEOUT_MS = 30_000;
const UPLOAD_NOTE = {
  pinata: "The picture and details are uploaded through Pinata.",
  "pump.fun": "No Pinata key is set, so the picture and details would go to pump.fun's old upload, which PumpPortal lists as no longer supported. Add a Pinata key in the Keys app to fix this.",
  link: "The metadata link given is used; nothing is uploaded.",
};
export const JITO_BUNDLES = "https://mainnet.block-engine.jito.wtf/api/v1/bundles";
export const BUNDLE_MAX = 5;

const LIMITS = { name: 32, symbol: 10, description: 1000, link: 200, wallets: 20, buySol: 50, walletSol: 50, tipSol: 0.05, priorityFeeSol: 0.05, imageBytes: 4 * 1024 * 1024 };
const DEFAULTS = { slippagePct: 15, priorityFeeSol: 0.0005, tipSol: 0.001 };
const CREATE_RENT_SOL = 0.03; // mint, bonding curve, metadata and token accounts the create pays rent for (estimate)
const BUY_RENT_SOL = 0.004; // a buyer's token account and pump.fun volume record (estimate)
const SERVICE_FEE = 0.01; // PumpPortal documents 0.5% on local trades; the check allows up to 1%
const MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const lam = (sol) => Math.round(Number(sol) * LAMPORTS);
const solOf = (l) => Math.round(Number(l)) / LAMPORTS;
const short = (a) => (a ? a.slice(0, 4) + "…" + a.slice(-4) : "");

export function createSeedRoute(ctx, { fetch = (...a) => globalThis.fetch(...a), now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), jitoGapMs = 1100, landWaitMs = 45_000 } = {}) {
  const { RpcError } = ctx;
  const solana = createSolana({ keys: ctx.keys, fetch, sleep });
  const V = () => internalsFor(ctx);
  const L = () => V()?.log || ctx.log?.child?.("seed") || null;
  const log = (...a) => L()?.(...a);
  const warn = (...a) => { const l = L(); (l?.warn || l)?.(...a); };
  const bad = (m) => { throw new RpcError("E_BAD_REQUEST", m); };

  /* ───────────── input ───────────── */

  function readPlan(plan) {
    const v = V();
    if (!v?.ready()) throw new RpcError("E_NOT_READY", v?.problem?.() || "The vault is not ready.");
    if (!plan || typeof plan !== "object") bad("No launch plan was given.");
    if ((plan.dex || "pump") !== "pump") bad("Launching from the vault's wallets works on Pump.fun only for now.");
    const text = (s, max, what, req = false) => {
      const t = String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
      if (req && !t) bad(`The coin needs a ${what}.`);
      if (t.length > max) bad(`Keep the ${what} to ${max} characters or fewer.`);
      return t;
    };
    const name = text(plan.name, LIMITS.name, "name", true);
    const symbol = text(plan.symbol, LIMITS.symbol, "ticker", true).replace(/^\$/, "").toUpperCase();
    if (!/^[A-Z0-9]+$/.test(symbol)) bad("The ticker can only have letters and numbers.");
    const description = text(plan.description, LIMITS.description, "description");
    const link = (s, what) => { const t = text(s, LIMITS.link, what); if (t && !/^https:\/\/[^\s]+$/.test(t)) bad(`The ${what} must be an https link.`); return t; };
    const twitter = link(plan.twitter, "X link"), telegram = link(plan.telegram, "Telegram link"), website = link(plan.website, "website");
    const num = (x, d, lo, hi, what) => { const n = x === undefined || x === null || x === "" ? d : Number(x); if (!Number.isFinite(n) || n < lo || n > hi) bad(`The ${what} must be between ${lo} and ${hi}.`); return n; };
    const buySol = num(plan.buySol, undefined, 0.001, LIMITS.buySol, "creator's buy (SOL)");
    const slippagePct = num(plan.slippagePct, DEFAULTS.slippagePct, 0.5, 99, "slippage (%)");
    const priorityFeeSol = num(plan.priorityFeeSol, DEFAULTS.priorityFeeSol, 0, LIMITS.priorityFeeSol, "priority fee (SOL)");
    const tipSol = num(plan.tipSol, DEFAULTS.tipSol, 0.000001, LIMITS.tipSol, "Jito tip (SOL)");
    const list = plan.wallets ?? [];
    if (!Array.isArray(list) || list.length > LIMITS.wallets) bad(`Use at most ${LIMITS.wallets} bundle wallets.`);
    const seen = new Set();
    const wallets = list.map((w) => {
      const address = String(w?.address || "");
      const info = v.wallet(address);
      if (!info || info.role !== "bundle") bad("Every buying wallet must be one of the vault's bundle wallets.");
      if (seen.has(address)) bad("A bundle wallet is listed twice.");
      seen.add(address);
      return { address, sol: num(w.sol, undefined, 0.001, LIMITS.walletSol, "buy of each bundle wallet (SOL)"), label: info.label };
    });
    let image = null;
    if (plan.metadataUri) { if (!/^https:\/\/[^\s]+$/.test(String(plan.metadataUri))) bad("The metadata link must be https."); }
    else if (plan.image?.bytes) {
      const bytes = plan.image.bytes instanceof Uint8Array ? plan.image.bytes : bad("The picture must be bytes.");
      if (!bytes.length || bytes.length > LIMITS.imageBytes) bad("The picture must be at most 4 MB.");
      if (!MIMES.has(String(plan.image.mime))) bad("The picture must be png, jpg, gif or webp.");
      image = { bytes, mime: String(plan.image.mime) };
    } else if (plan.image?.url) {
      if (!/^https:\/\/[^\s]+$/.test(String(plan.image.url))) bad("The picture link must be https.");
      image = { url: String(plan.image.url) };
    }
    return { name, symbol, description, twitter, telegram, website, buySol, slippagePct, priorityFeeSol, tipSol, wallets, image, metadataUri: plan.metadataUri ? String(plan.metadataUri) : "", vault: v.vaultAddress() };
  }

  /** Split the buyers: the first bundle carries the create and 4 buys, each later bundle 5 buys. */
  const groupsOf = (p) => {
    const g = [p.wallets.slice(0, BUNDLE_MAX - 1)];
    for (let i = BUNDLE_MAX - 1; i < p.wallets.length; i += BUNDLE_MAX) g.push(p.wallets.slice(i, i + BUNDLE_MAX));
    return g;
  };

  /** Most a wallet can spend on one transaction, in SOL: its buy with slippage, the fees we asked for, rent, and the service fee. */
  const budget = (p, sol, { create = false, first = false } = {}) => sol * (1 + p.slippagePct / 100) + (first ? p.tipSol : p.priorityFeeSol) + (create ? 0.00001 : 0.000005) + (create ? CREATE_RENT_SOL : BUY_RENT_SOL) + sol * SERVICE_FEE;

  /* ───────────── outside services ───────────── */

  async function post(url, body, { json = true, what }) {
    let res;
    try { res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); }
    catch { throw new Error(`${what} could not be reached.`); }
    if (!res.ok) {
      let t = ""; try { t = (await res.text()).replace(/\s+/g, " ").slice(0, 160); } catch { /* */ }
      throw new Error(`${what} refused the request (${res.status}${t ? ": " + t : ""}).`);
    }
    if (!json) return new Uint8Array(await res.arrayBuffer());
    try { return await res.json(); } catch { throw new Error(`${what} sent an answer that could not be read.`); }
  }

  /** PumpPortal local transactions for one bundle. → wire transactions (Uint8Array[]) in the same order. */
  async function pumpportalBundle(items) {
    const r = await post(PUMPPORTAL_LOCAL, items, { what: "PumpPortal" });
    if (!Array.isArray(r) || r.length !== items.length) throw new Error("PumpPortal sent back a different number of transactions than asked for.");
    return r.map((s) => { try { return base58.decode(String(s)); } catch { throw new Error("PumpPortal sent a transaction that could not be read."); } });
  }
  const pumpportalOne = (item) => post(PUMPPORTAL_LOCAL, item, { json: false, what: "PumpPortal" });

  /** Which upload a launch of this plan would use: "link" (plan.metadataUri), "pinata" (key set) or "pump.fun" (fallback). */
  let pinataSet = null; // last known: is the pinata key set (refreshed from the Keychain and sys.keys events)
  const refreshPinata = async () => { try { pinataSet = !!(await ctx.keys?.hasKey?.("pinata")); } catch { pinataSet = false; } return pinataSet; };
  refreshPinata();
  ctx.bus?.on?.("sys.keys", (e) => { if (e?.data && "pinata" in e.data) pinataSet = !!e.data.pinata; else refreshPinata(); });
  async function uploadMode(p) { if (p?.metadataUri) return "link"; return (await refreshPinata()) ? "pinata" : "pump.fun"; }

  /** The picture as bytes, from the plan or its https link (same checks as before). → { bytes, mime } | null */
  async function pictureOf(p) {
    if (p.image?.bytes) return { bytes: p.image.bytes, mime: p.image.mime };
    if (!p.image?.url) return null;
    let res;
    try { res = await timed(p.image.url, { redirect: "follow" }); } catch { throw new Error("The picture could not be downloaded."); }
    const mime = String(res.headers?.get?.("content-type") || "").split(";")[0].trim();
    if (!res.ok || !MIMES.has(mime)) throw new Error("The picture link did not give a png, jpg, gif or webp image.");
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (!bytes.length || bytes.length > LIMITS.imageBytes) throw new Error("The picture must be at most 4 MB.");
    return { bytes, mime };
  }

  /** fetch with a time limit. Never retried: a repeat could pin twice or upload twice. */
  async function timed(url, init = {}) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), UPLOAD_TIMEOUT_MS);
    try { return await fetch(url, { ...init, signal: ctl.signal }); } finally { clearTimeout(timer); }
  }

  /** One file to Pinata's public IPFS network. → CID. The key goes only into the Authorization header. */
  async function pinataPin(jwt, blob, filename, what) {
    const form = new FormData();
    form.append("network", "public");
    form.append("file", blob, filename);
    let res;
    try { res = await timed(PINATA_UPLOAD, { method: "POST", headers: { Authorization: `Bearer ${jwt}` }, body: form }); }
    catch { throw new Error(`The coin's ${what} could not be uploaded (Pinata did not answer).`); }
    if (res.status === 401 || res.status === 403) throw new Error(`Pinata refused the key (${res.status}). Check the Pinata key in the Keys app.`);
    if (!res.ok) throw new Error(`The coin's ${what} could not be uploaded (Pinata answered ${res.status}).`);
    let j; try { j = await res.json(); } catch { throw new Error("Pinata's answer could not be read."); }
    const cid = String(j?.data?.cid || "");
    if (!/^[A-Za-z0-9]{40,100}$/.test(cid)) throw new Error("Pinata did not give back a usable file id.");
    return cid;
  }

  async function uploadPinata(p, jwt) {
    const pic = await pictureOf(p);
    const meta = { name: p.name, symbol: p.symbol, description: p.description };
    if (pic) {
      const ext = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" }[pic.mime] || "img";
      meta.image = IPFS_GATEWAY + (await pinataPin(jwt, new Blob([pic.bytes], { type: pic.mime }), "image." + ext, "picture"));
    }
    if (p.twitter) meta.twitter = p.twitter;
    if (p.telegram) meta.telegram = p.telegram;
    if (p.website) meta.website = p.website;
    const cid = await pinataPin(jwt, new Blob([JSON.stringify(meta)], { type: "application/json" }), "file", "details");
    return IPFS_GATEWAY + cid;
  }

  async function uploadPumpFun(p) {
    const pic = await pictureOf(p);
    const form = new FormData();
    if (pic) form.append("file", new Blob([pic.bytes], { type: pic.mime }), "image");
    for (const [k, v] of Object.entries({ name: p.name, symbol: p.symbol, description: p.description, twitter: p.twitter, telegram: p.telegram, website: p.website })) form.append(k, v || "");
    form.append("showName", "true");
    let res;
    try { res = await timed(PUMP_IPFS, { method: "POST", body: form }); } catch { throw new Error("The coin's picture and details could not be uploaded (pump.fun did not answer). PumpPortal lists this upload as no longer supported: add a Pinata key (aether keys set pinata)."); }
    if (!res.ok) throw new Error(`The coin's picture and details could not be uploaded (pump.fun answered ${res.status}). PumpPortal lists this upload as no longer supported: add a Pinata key (aether keys set pinata).`);
    let j; try { j = await res.json(); } catch { throw new Error("The upload answer could not be read."); }
    const uri = String(j?.metadataUri || "");
    if (!/^https:\/\/[^\s]+$/.test(uri) || uri.length > 200) throw new Error("The upload did not give back a usable metadata link.");
    return uri;
  }

  /** → the metadata link. Pinata when its key is set, else the pump.fun fallback. */
  async function uploadMetadata(p) {
    let jwt = null;
    try { jwt = await ctx.keys?.getKey?.("pinata"); } catch { jwt = null; }
    if (jwt) return uploadPinata(p, jwt);
    return uploadPumpFun(p);
  }

  async function sendBundle(txs) {
    const r = await post(JITO_BUNDLES, { jsonrpc: "2.0", id: 1, method: "sendBundle", params: [txs.map(toBase64), { encoding: "base64" }] }, { what: "The Jito block engine" });
    if (r?.error) throw new Error("The Jito block engine refused the bundle: " + String(r.error.message || "").slice(0, 160));
    if (typeof r?.result !== "string") throw new Error("The Jito block engine sent an answer that could not be read.");
    return r.result;
  }

  /* ───────────── signing ───────────── */

  /** Check, then sign. `extra` = local keypairs (the mint) that sign too. → { tx, sig, check } */
  async function checkAndSign(bytes, expect, extra = []) {
    const c = await checkTx(bytes, expect, (t) => solana.lookupTable(t));
    const sigs = splitTx(bytes).signatures.map((s) => Uint8Array.from(s));
    const ours = c.signers.filter((s) => !extra.some((k) => k.address === s));
    const made = await V().sign(ours, c.message);
    for (const [addr, sig] of made) placeSignature(sigs, c.msg, addr, sig);
    for (const k of extra) placeSignature(sigs, c.msg, k.address, k.sign(c.message));
    const tx = serializeTx(sigs, c.message);
    return { tx, sig: b58(sigs[0]), check: c };
  }

  const ourSet = () => new Set(V().wallets().map((w) => w.address));

  /* ───────────── the route ───────────── */

  const route = {
    available() {
      const v = V();
      if (!v) return { ok: false, reason: "The vault module is not loaded." };
      if (!v.ready()) return { ok: false, reason: v.problem() || "The vault is not ready." };
      if (!ctx.services.vault) return { ok: false, reason: "The vault module is not loaded." };
      const upload = pinataSet ? "pinata" : "pump.fun";
      return { ok: true, upload, note: UPLOAD_NOTE[upload] };
    },
    supports: (dex) => dex === "pump",
    exercised: () => !!V()?.getState("seedExercised", false),

    async quote(plan) {
      const p = readPlan(plan);
      const groups = groupsOf(p);
      const addrs = [p.vault, ...p.wallets.map((w) => w.address)];
      let bal = new Map();
      let balanceError = "";
      try { bal = await solana.balancesLamports(addrs); } catch (e) { balanceError = e?.message || "balances could not be read"; }
      const perWallet = [];
      const need = (address, sol, opts) => {
        const n = budget(p, sol, opts);
        const has = solOf(bal.get(address) ?? 0);
        perWallet.push({ address, sol: +n.toFixed(6), has, enough: !balanceError && has >= n });
        return n;
      };
      let total = need(p.vault, p.buySol, { create: true, first: true });
      groups.forEach((g, gi) => g.forEach((w, wi) => { total += need(w.address, w.sol, { first: gi > 0 && wi === 0 }); }));
      const bundleSol = p.wallets.reduce((s, w) => s + w.sol, 0);
      const warnings = [];
      const upload = await uploadMode(p);
      if (upload === "pump.fun") warnings.push(UPLOAD_NOTE["pump.fun"]);
      if (!route.exercised()) warnings.push("This way of launching has never run for real on this Mac.");
      if (groups.length > 1) warnings.push(`A Jito bundle holds 5 transactions: the create and ${groups[0].length} buys go first, the other ${p.wallets.length - groups[0].length} buys follow in ${groups.length - 1} more bundle${groups.length > 2 ? "s" : ""} after the first lands, so they may buy at a higher price.`);
      if (balanceError) warnings.push("Balances could not be read: " + balanceError);
      else for (const w of perWallet) if (!w.enough) warnings.push(`${w.address === p.vault ? "The vault" : "Bundle wallet " + short(w.address)} needs about ${w.sol} SOL and has ${+w.has.toFixed(6)} SOL.`);
      const feesSol = total - p.buySol - bundleSol;
      return { buySol: p.buySol, bundleSol: +bundleSol.toFixed(9), feesSol: +feesSol.toFixed(6), totalSol: +total.toFixed(6), perWallet, warnings, upload };
    },

    async launch(plan, { dryRun = true } = {}) {
      const p = readPlan(plan);
      dryRun = dryRun !== false;
      return V().lock(async () => {
        const groups = groupsOf(p);
        const ours = ourSet();
        const mint = V().freshKeypair();
        const result = { ok: false, dryRun, mint: mint.address, creator: p.vault, signatures: [], bundleIds: [], wallets: [] };
        const steps = [];
        try {
          // 1. balances (a real launch needs enough in every wallet)
          const q = await route.quote(plan);
          if (!dryRun) { const short_ = q.perWallet.filter((w) => !w.enough); if (short_.length) throw new Error("Not enough SOL: " + q.warnings.filter((w) => /needs about|could not be read/.test(w)).join(" ")); }

          // 2. picture and details
          const upload = await uploadMode(p);
          const where = upload === "pinata" ? "through Pinata" : "to pump.fun's old upload (PumpPortal lists it as no longer supported; a Pinata key is the fix)";
          let uri = p.metadataUri;
          if (!uri && !dryRun) uri = await uploadMetadata(p); // fails here, before anything is asked for, checked or signed
          if (!uri) { uri = IPFS_GATEWAY + "dry-run"; steps.push(`Upload the picture and details ${where} (skipped in a dry run).`); }
          else steps.push(p.metadataUri ? "Use the metadata link given; nothing is uploaded." : `Upload the picture and details ${where}.`);

          // 3. ask PumpPortal for every transaction, check each, sign
          const meta = { name: p.name, symbol: p.symbol, uri, creator: p.vault };
          const signed = []; // per group: [{ address, sol, tx, sig }]
          const deferred = [];
          for (let gi = 0; gi < groups.length; gi++) {
            const buyers = groups[gi];
            const items = [];
            if (gi === 0) items.push({ publicKey: p.vault, action: "create", tokenMetadata: { name: p.name, symbol: p.symbol, uri }, mint: mint.address, denominatedInSol: "true", amount: p.buySol, slippage: p.slippagePct, priorityFee: p.tipSol, pool: "pump" });
            buyers.forEach((w, wi) => items.push({ publicKey: w.address, action: "buy", mint: mint.address, denominatedInSol: "true", amount: w.sol, slippage: p.slippagePct, priorityFee: gi > 0 && wi === 0 ? p.tipSol : p.priorityFeeSol, pool: "pump" }));
            let raw;
            try { raw = await pumpportalBundle(items); } catch (e) {
              if (gi === 0) throw e;
              deferred.push({ gi, items, reason: e.message }); signed.push(null); continue; // asked again once the coin exists
            }
            signed.push(await signGroup(p, gi, items, raw, mint, meta, ours));
          }

          // 4. the create is simulated: the vault must not lose more than the plan allows
          const first = signed[0][0];
          let sim = null;
          try { sim = await solana.simulate(first.tx, { accounts: [p.vault] }); } catch (e) { sim = { err: "no answer: " + (e?.message || "") }; }
          const pre = await solana.balanceLamports(p.vault).catch(() => null);
          const allowed = lam(budget(p, p.buySol, { create: true, first: true }));
          let simNote = "";
          if (sim?.err) simNote = "The network could not run the create in a test: " + (typeof sim.err === "string" ? sim.err : JSON.stringify(sim.err)).slice(0, 160);
          else if (pre != null && sim.accounts?.[0]) {
            const spent = pre - sim.accounts[0].lamports;
            if (spent > allowed) throw new CheckError(`in a test run the create took ${solOf(spent)} SOL from the vault, more than the ${solOf(allowed)} SOL planned`);
          }

          const describe = (g, gi) => {
            const lines = g.map((t) => `${t.create ? "create $" + p.symbol + " and buy" : "buy"} ${t.sol} SOL from ${t.create ? "the vault" : (t.label || "bundle wallet")} ${short(t.address)}`);
            return `Bundle ${gi + 1} to Jito (tip ${p.tipSol} SOL): ` + lines.join("; ") + ".";
          };

          if (dryRun) {
            signed.forEach((g, gi) => { if (g) steps.push(describe(g, gi)); });
            for (const d of deferred) steps.push(`Bundle ${d.gi + 1}: PumpPortal would only build these buys once the coin exists (${d.reason}). They are not checked in this dry run.`);
            if (simNote) steps.push(simNote);
            steps.push("Dry run: every transaction was checked and signed, nothing was sent.");
            result.wallets = signed.flatMap((g) => (g || []).map((t) => ({ address: t.address, sol: t.sol, status: "dry_run" })));
            for (const d of deferred) for (const it of d.items) result.wallets.push({ address: it.publicKey, sol: it.amount, status: "not_checked" });
            result.preview = steps.map((s, i) => `${i + 1}. ${s}`).join("\n");
            result.ok = !simNote && !deferred.length;
            if (simNote) result.error = simNote;
            else if (deferred.length) result.error = "Some buys could not be prepared in the dry run.";
            log(`dry run: $${p.symbol} with ${p.wallets.length} bundle wallet(s), ${signed.filter(Boolean).length} bundle(s) checked`);
            return result;
          }
          if (simNote) throw new Error(simNote);

          // 5. send: the first bundle, wait for the create to land, then the rest
          for (let gi = 0; gi < groups.length; gi++) {
            if (gi > 0) {
              await sleep(jitoGapMs); // the block engine allows about one request a second
              if (!signed[gi]) {
                const d = deferred.find((x) => x.gi === gi);
                try { signed[gi] = await signGroup(p, gi, d.items, await pumpportalBundle(d.items), mint, meta, ours); }
                catch (e) { for (const it of d.items) result.wallets.push({ address: it.publicKey, sol: it.amount, status: "failed" }); result.error = (result.error ? result.error + " " : "") + `Bundle ${gi + 1} was not sent: ${e.message}`; continue; }
              }
            }
            const g = signed[gi];
            let id;
            try { id = await sendBundle(g.map((t) => t.tx)); } catch (e) {
              for (const t of g) result.wallets.push({ address: t.address, sol: t.sol, status: "failed" });
              if (gi === 0) throw e;
              result.error = (result.error ? result.error + " " : "") + `Bundle ${gi + 1}: ${e.message}`;
              continue;
            }
            result.bundleIds.push(id);
            for (const t of g) result.signatures.push(t.sig);
            const landed = await solana.waitFor(g[0].sig, { timeoutMs: landWaitMs });
            const st = landed.status === "confirmed" ? "landed" : landed.status === "failed" ? "failed" : "sent";
            for (const t of g) result.wallets.push({ address: t.address, sol: t.sol, signature: t.sig, status: st });
            if (gi === 0 && st !== "landed") {
              for (const g2 of groups.slice(1)) for (const w of g2) result.wallets.push({ address: w.address, sol: w.sol, status: "not_sent" });
              result.error = st === "failed" ? "The first bundle failed on chain. Nothing else was sent." : "The first bundle has not landed yet. The other bundles were not sent. Check the vault before trying again.";
              log(`launch $${p.symbol}: first bundle ${st}`);
              return result;
            }
            if (gi === 0) { V().setState("seedExercised", true); }
          }
          result.ok = !result.error;
          log(`launched $${p.symbol} (${short(mint.address)}) from the vault with ${p.wallets.length} bundle wallet(s), ${result.bundleIds.length} bundle(s)`);
          return result;
        } catch (e) {
          result.ok = false;
          result.error = e instanceof CheckError ? `Refused: ${e.message}. Nothing was signed and sent.` : (e?.message || "The launch failed.");
          if (e instanceof CheckError) { result.signatures = []; result.wallets = []; }
          if (dryRun) result.preview = steps.map((s, i) => `${i + 1}. ${s}`).join("\n");
          warn(`launch $${p.symbol} stopped: ${result.error}`);
          return result;
        } finally {
          mint.drop();
          if (!dryRun) V().refresh?.();
        }
      });
    },

    async sell({ mint, wallets, pct = 100, dryRun = true, slippagePct = DEFAULTS.slippagePct, priorityFeeSol = DEFAULTS.priorityFeeSol } = {}) {
      dryRun = dryRun !== false;
      if (!route.available().ok) throw new RpcError("E_NOT_READY", route.available().reason);
      if (!isAddress(mint)) bad("That is not a valid coin address.");
      const n = Number(pct);
      if (!Number.isFinite(n) || n <= 0 || n > 100) bad("The share to sell must be from 1 to 100 percent.");
      const sl = Number(slippagePct), pf = Number(priorityFeeSol);
      if (!Number.isFinite(sl) || sl < 0.5 || sl > 99) bad("Slippage must be between 0.5 and 99 percent.");
      if (!Number.isFinite(pf) || pf < 0 || pf > LIMITS.priorityFeeSol) bad("The priority fee is out of range.");
      const list = wallets === undefined ? V().wallets().filter((w) => w.role === "bundle").map((w) => w.address) : wallets;
      if (!Array.isArray(list) || !list.length) bad("Name the wallets to sell from.");
      for (const a of list) if (!V().wallet(a)) bad("Every wallet must be the vault or one of its bundle wallets.");
      return V().lock(async () => {
        const results = [];
        const ours = ourSet();
        for (const address of [...new Set(list)]) {
          const r = { address };
          try {
            const pre = await solana.balanceLamports(address);
            const item = { publicKey: address, action: "sell", mint, denominatedInSol: "false", amount: `${+n.toFixed(2)}%`, slippage: sl, priorityFee: pf, pool: "pump" };
            const raw = await pumpportalOne(item);
            const s = await checkAndSign(raw, { step: "sell", payer: address, signers: [address], mint, ours, maxFeeLamports: lam(pf) + 10_000, maxOtherLamports: lam(0.05) }, []);
            const sim = await solana.simulate(s.tx, { accounts: [address] });
            if (sim.err) throw new Error("The network says this sell would fail: " + (typeof sim.err === "string" ? sim.err : JSON.stringify(sim.err)).slice(0, 120));
            const post_ = sim.accounts?.[0]?.lamports;
            if (post_ == null) throw new Error("The sell could not be tested, so it was not sent.");
            const fees = s.check.spend.base + s.check.spend.priority + s.check.spend.tip + lam(BUY_RENT_SOL);
            if (pre - post_ > fees) throw new CheckError("in a test run the sell took SOL out of the wallet instead of bringing it in");
            r.soldSol = Math.max(0, solOf(post_ - pre));
            if (!dryRun) {
              await solana.send(s.tx);
              const w = await solana.waitFor(s.sig, { timeoutMs: landWaitMs });
              r.signature = s.sig;
              if (w.status === "failed") r.error = "The sell failed on chain.";
              else if (w.status === "sent") r.error = "The sell was sent but has not confirmed yet.";
            }
          } catch (e) { r.error = e instanceof CheckError ? `Refused: ${e.message}.` : (e?.message || "The sell failed."); }
          results.push(r);
        }
        if (!dryRun) V().refresh?.();
        return { ok: results.every((r) => !r.error), dryRun, results };
      });
    },

    async claimFees({ dryRun = true, priorityFeeSol = DEFAULTS.priorityFeeSol } = {}) {
      dryRun = dryRun !== false;
      if (!route.available().ok) throw new RpcError("E_NOT_READY", route.available().reason);
      const pf = Number(priorityFeeSol);
      if (!Number.isFinite(pf) || pf < 0 || pf > LIMITS.priorityFeeSol) bad("The priority fee is out of range.");
      const vault = V().vaultAddress();
      return V().lock(async () => {
        try {
          const pre = await solana.balanceLamports(vault);
          const raw = await pumpportalOne({ publicKey: vault, action: "collectCreatorFee", priorityFee: pf, pool: "pump" });
          const s = await checkAndSign(raw, { step: "claim", payer: vault, signers: [vault], ours: ourSet(), maxFeeLamports: lam(pf) + 10_000, maxOtherLamports: 0 }, []);
          const sim = await solana.simulate(s.tx, { accounts: [vault] });
          if (sim.err) return { ok: false, dryRun, error: "The network says this claim would fail (there may be no fees to collect)." };
          const post_ = sim.accounts?.[0]?.lamports;
          if (post_ == null) return { ok: false, dryRun, error: "The claim could not be tested, so it was not sent." };
          if (pre - post_ > s.check.spend.base + s.check.spend.priority + lam(0.003)) return { ok: false, dryRun, error: "Refused: in a test run the claim took SOL out of the vault." };
          const sol = Math.max(0, solOf(post_ - pre));
          if (dryRun) return { ok: true, dryRun, sol };
          await solana.send(s.tx);
          const w = await solana.waitFor(s.sig, { timeoutMs: landWaitMs });
          V().refresh?.();
          return { ok: w.status === "confirmed", dryRun, signature: s.sig, sol, ...(w.status !== "confirmed" ? { error: w.status === "failed" ? "The claim failed on chain." : "The claim was sent but has not confirmed yet." } : {}) };
        } catch (e) {
          return { ok: false, dryRun, error: e instanceof CheckError ? `Refused: ${e.message}.` : (e?.message || "The claim failed.") };
        }
      });
    },

    async holdings({ mint, wallets } = {}) {
      if (!isAddress(mint)) bad("That is not a valid coin address.");
      const list = wallets === undefined ? V().wallets().map((w) => w.address) : wallets;
      if (!Array.isArray(list)) bad("wallets must be a list.");
      const out = [];
      for (const address of list) {
        if (!isAddress(address)) bad("A wallet address is not valid.");
        out.push({ address, tokens: await solana.tokenBalance(address, mint) });
      }
      return out;
    },
  };

  /** Check and sign one bundle's transactions (in PumpPortal's order). */
  async function signGroup(p, gi, items, raw, mint, meta, ours) {
    const out = [];
    for (let i = 0; i < raw.length; i++) {
      const it = items[i];
      const create = it.action === "create";
      const expect = {
        step: create ? "create" : "buy",
        payer: it.publicKey,
        signers: create ? [it.publicKey, mint.address] : [it.publicKey],
        mint: mint.address,
        ours,
        maxBuyLamports: Math.ceil(lam(it.amount) * (1 + p.slippagePct / 100) * 1.02) + 10_000,
        maxFeeLamports: Math.ceil(lam(it.priorityFee) * 1.05) + 10_000,
        maxOtherLamports: Math.ceil(lam(it.amount) * SERVICE_FEE) + 5_000,
        meta: create ? meta : undefined,
      };
      let s;
      try { s = await checkAndSign(raw[i], expect, create ? [mint] : []); }
      catch (e) { if (e instanceof CheckError) throw new CheckError(`bundle ${gi + 1}, ${create ? "the create" : "buy " + i}: ${e.message}`); throw e; }
      const w = p.wallets.find((x) => x.address === it.publicKey);
      out.push({ address: it.publicKey, sol: it.amount, label: w?.label, create, tx: s.tx, sig: s.sig });
    }
    return out;
  }

  return route;
}
