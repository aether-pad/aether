/**
 * check.js — read a transaction PumpPortal built for us and refuse it unless
 * it does only what we asked. Nothing is signed before this passes.
 *
 * What is checked, per transaction:
 *   - it reads cleanly (legacy or v0); every lookup table is resolved from the chain;
 *   - the fee payer is the wallet we asked for, and the signers are exactly the
 *     wallets we expect (plus the new coin's mint key on the create);
 *   - every program it calls is on the allow-list, and every instruction of
 *     those programs is one we expect, aimed at our wallet and our coin;
 *   - SOL it can take: pump.fun buy limits, Jito tips and other transfers,
 *     priority fees, each under a cap from the plan.
 *
 * Program ids and instruction layouts: the pump.fun program IDL
 * (github.com/pump-fun/pump-public-docs, idl/pump.json), the SPL Token,
 * Token-2022, Associated Token and Compute Budget programs, and the Jito
 * tip accounts listed in Jito's low-latency transaction docs.
 */
import { parseMessage, splitTx, resolveAccounts, readU32, readU64, b58, SYSTEM_PROGRAM, COMPUTE_BUDGET_PROGRAM } from "../../vault/tx.js";

export const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const JITO_TIP_ACCOUNTS = [
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
  "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
  "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
  "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
  "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
  "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
  "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
  "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
];
const TIPS = new Set(JITO_TIP_ACCOUNTS);
export const ALLOWED_PROGRAMS = new Set([SYSTEM_PROGRAM, COMPUTE_BUDGET_PROGRAM, TOKEN_PROGRAM, TOKEN_2022_PROGRAM, ATA_PROGRAM, PUMP_PROGRAM]);

/** pump.fun instruction discriminators (first 8 bytes), from the program IDL. */
export const PUMP_IX = {
  create: "181ec828051c0777",
  create_v2: "d6904cec5f8b31b4",
  buy: "66063d1201daebea",
  buy_exact_sol_in: "38fc74089edfcd5f",
  sell: "33e685a4017f83ad",
  extend_account: "ea66c2cb96483ee5",
  init_user_volume_accumulator: "5e06ca73ff60e8b7",
  collect_creator_fee: "1416567bc61cdb84",
  collect_creator_fee_v2: "cf118af204221338",
};
const PUMP_BY_HEX = new Map(Object.entries(PUMP_IX).map(([k, v]) => [v, k]));
const STEP_IX = {
  create: new Set(["create", "create_v2", "buy", "buy_exact_sol_in", "extend_account", "init_user_volume_accumulator"]),
  buy: new Set(["buy", "buy_exact_sol_in", "extend_account", "init_user_volume_accumulator"]),
  sell: new Set(["sell", "extend_account", "init_user_volume_accumulator"]),
  claim: new Set(["collect_creator_fee", "collect_creator_fee_v2"]),
};
const DEFAULT_UNITS = 200_000;

export class CheckError extends Error {}
const no = (msg) => { throw new CheckError(msg); };
const hex = (b) => Buffer.from(b).toString("hex");

/** Borsh string at `o` → [string, next offset]. */
function str(d, o) {
  if (o + 4 > d.length) no("a coin name or ticker in the create could not be read");
  const n = readU32(d, o);
  if (n > 400 || o + 4 + n > d.length) no("a coin name or ticker in the create could not be read");
  return [Buffer.from(d.subarray(o + 4, o + 4 + n)).toString("utf8"), o + 4 + n];
}

/**
 * Check one wire transaction.
 *   expect = {
 *     step: "create" | "buy" | "sell" | "claim",
 *     payer,                 our wallet that pays and signs
 *     signers: [addresses],  exactly who must sign (payer included; the mint key on the create)
 *     mint?,                 the coin (create, buy, sell)
 *     ours: Set,             every wallet of the vault (for "is this our wallet" questions)
 *     maxBuyLamports?,       most a buy in this transaction may spend (plan × slippage)
 *     maxFeeLamports,        most the tip plus the priority fee may cost (what we asked PumpPortal to use)
 *     maxOtherLamports,      most other SOL transfers may take (PumpPortal's fee)
 *     meta?: { name, symbol, uri, creator }   what the create must say
 *   }
 *   lookup(table) → Promise<string[]>  addresses of an address lookup table, from the chain
 * → { message, msg, keys, signers, spend: { buy, tip, priority, other, base } } (lamports)
 */
export async function checkTx(bytes, expect, lookup) {
  let parts, msg;
  try { parts = splitTx(bytes); msg = parseMessage(parts.message); } catch (e) { no("PumpPortal sent a transaction that could not be read (" + e.message + ")"); }
  if (parts.signatures.length !== msg.header[0]) no("the transaction's signature slots do not match its signers");

  const tables = new Map();
  for (const l of msg.lookups) {
    if (tables.has(l.table)) continue;
    let list;
    try { list = await lookup(l.table); } catch { no("an address lookup table in the transaction could not be read, so it cannot be fully checked"); }
    if (!Array.isArray(list)) no("an address lookup table in the transaction could not be read, so it cannot be fully checked");
    tables.set(l.table, list);
  }
  let acc;
  try { acc = resolveAccounts(msg, tables); } catch (e) { no("the transaction's accounts could not be fully resolved (" + e.message + ")"); }
  const { keys, signers } = acc;

  if (signers[0] !== expect.payer) no("the transaction is paid by a different wallet than the one asked for");
  const want = new Set(expect.signers);
  if (signers.length !== want.size || signers.some((s) => !want.has(s))) no("the transaction asks for a signature from a wallet that was not expected");

  const signer = (i) => i < signers.length;
  const at = (ix, i) => keys[ix.accounts[i]];
  const spend = { buy: 0, tip: 0, priority: 0, other: 0, base: 5000 * signers.length };
  let cuLimit = null, cuPrice = 0, mainCount = 0, buyCount = 0, nonBudget = 0;

  for (const ix of msg.instructions) {
    const program = keys[ix.programIndex];
    if (!ALLOWED_PROGRAMS.has(program)) no(`the transaction calls a program that is not on the allow-list (${program})`);
    const d = ix.data;
    if (program !== COMPUTE_BUDGET_PROGRAM) nonBudget++;

    if (program === COMPUTE_BUDGET_PROGRAM) {
      if (d[0] === 2 && d.length === 5) cuLimit = readU32(d, 1);
      else if (d[0] === 3 && d.length === 9) cuPrice = Number(readU64(d, 1));
      else if ((d[0] === 1 && d.length === 5) || (d[0] === 4 && d.length === 5)) { /* heap frame, loaded data limit: no cost */ }
      else no("the transaction has an unexpected compute budget instruction");
      continue;
    }

    if (program === SYSTEM_PROGRAM) {
      if (d.length !== 12 || readU32(d, 0) !== 2) no("the transaction has a System instruction other than a plain transfer");
      const to = at(ix, 1);
      if (!signer(ix.accounts[0])) no("a transfer in the transaction is not from a signer");
      const lam = Number(readU64(d, 4));
      if (TIPS.has(to)) spend.tip += lam;
      else if (expect.ours.has(to)) { /* between our own wallets: not a cost */ }
      else spend.other += lam;
      continue;
    }

    if (program === TOKEN_PROGRAM || program === TOKEN_2022_PROGRAM) {
      if (d[0] === 17 && d.length === 1) continue; // SyncNative
      if (d[0] === 9 && d.length === 1) { // CloseAccount: rent goes back to our signer, closed by our signer
        if (!expect.ours.has(at(ix, 1)) || !signer(ix.accounts[2])) no("the transaction closes a token account to a wallet that is not ours");
        continue;
      }
      no("the transaction has a token instruction that could move tokens or change who controls them");
    }

    if (program === ATA_PROGRAM) {
      if (!(d.length === 0 || (d.length === 1 && (d[0] === 0 || d[0] === 1)))) no("the transaction has an unexpected token account instruction");
      if (!signer(ix.accounts[0])) no("a token account in the transaction is paid by a wallet that is not signing");
      if (!expect.ours.has(at(ix, 2))) no("the transaction makes a token account for a wallet that is not ours");
      continue;
    }

    // pump.fun
    const name = PUMP_BY_HEX.get(hex(d.subarray(0, 8)));
    if (!name || !STEP_IX[expect.step].has(name)) no(`the transaction has a pump.fun instruction that was not expected here (${name || hex(d.subarray(0, 8))})`);
    const cap = Math.max(0, Number(expect.maxBuyLamports || 0));
    switch (name) {
      case "create": case "create_v2": {
        mainCount++;
        if (at(ix, 0) !== expect.mint) no("the create is for a different coin than the one made here");
        const userIdx = name === "create" ? 7 : 5;
        if (at(ix, userIdx) !== expect.payer) no("the create is paid by a different wallet");
        let o = 8, nm, sy, uri;
        [nm, o] = str(d, o); [sy, o] = str(d, o); [uri, o] = str(d, o);
        if (o + 32 > d.length) no("the create could not be read");
        if (b58(d.subarray(o, o + 32)) !== expect.meta?.creator) no("the create names someone else as the creator, who would get the creator fees");
        if (expect.meta && (nm !== expect.meta.name || sy !== expect.meta.symbol || uri !== expect.meta.uri)) no("the create's name, ticker or picture link differ from what was asked");
        o += 32;
        if (name === "create_v2" && d[o] === 1) no("the create turns on a pump.fun mode that was not asked for");
        break;
      }
      case "buy": case "buy_exact_sol_in": {
        buyCount++; if (expect.step !== "create") mainCount++;
        if (at(ix, 2) !== expect.mint) no("a buy in the transaction is for a different coin");
        if (at(ix, 6) !== expect.payer) no("a buy in the transaction is for a different wallet");
        if (d.length < 24) no("a buy in the transaction could not be read");
        const lam = Number(name === "buy" ? readU64(d, 16) : readU64(d, 8)); // buy: amount, max_sol_cost · buy_exact_sol_in: spendable_sol_in, min_tokens_out
        spend.buy += lam;
        break;
      }
      case "sell":
        mainCount++;
        if (at(ix, 2) !== expect.mint) no("the sell is for a different coin");
        if (at(ix, 6) !== expect.payer) no("the sell is for a different wallet");
        break;
      case "collect_creator_fee": case "collect_creator_fee_v2":
        mainCount++;
        if (at(ix, 0) !== expect.payer) no("the fee claim is for a different wallet");
        break;
      case "extend_account":
        if (!expect.ours.has(at(ix, 1))) no("the transaction pays to extend an account for a wallet that is not ours");
        break;
      case "init_user_volume_accumulator":
        if (!expect.ours.has(at(ix, 0)) || !expect.ours.has(at(ix, 1))) no("the transaction sets up pump.fun records for a wallet that is not ours");
        break;
    }
    if (spend.buy > cap && (name === "buy" || name === "buy_exact_sol_in")) no("a buy in the transaction could spend more SOL than planned");
  }

  if (expect.step === "create" && mainCount !== 1) no("the create transaction does not create exactly one coin");
  if (expect.step === "create" && expect.maxBuyLamports > 0 && buyCount !== 1) no("the create transaction does not carry the creator's buy");
  if (expect.step === "buy" && (mainCount !== 1 || buyCount !== 1)) no("the transaction does not hold exactly one buy");
  if ((expect.step === "sell" || expect.step === "claim") && mainCount !== 1) no(`the transaction does not hold exactly one ${expect.step === "sell" ? "sell" : "fee claim"}`);

  spend.priority = Math.ceil((cuPrice * (cuLimit ?? Math.min(1_400_000, DEFAULT_UNITS * Math.max(1, nonBudget)))) / 1e6);
  if (spend.tip + spend.priority > expect.maxFeeLamports) no("the tip and priority fee in the transaction are higher than asked");
  if (spend.other > expect.maxOtherLamports) no("the transaction sends more SOL to someone else than the expected service fee");

  return { message: parts.message, msg, keys, signers, spend };
}
