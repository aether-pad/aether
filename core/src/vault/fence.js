/**
 * fence.js — the one place that decides who may touch the vault and where
 * money may go. Every vault call and every move goes through here; nothing
 * else in the module makes these decisions.
 *
 *   Who                      may
 *   Mac (desktop, cli)       everything
 *   phone (remote)           read; with an authenticator code in force (meta.otp === true):
 *                            new wallets, label and on/off, moves inside the vault set; disarm
 *   agent                    read; moves inside the vault set only while the owner gave it
 *                            authority, and inside the daily SOL cap
 *   telegram, voice,
 *   internal, anything else  read only
 *
 *   Where money may go: from the vault or a bundle wallet (never from the
 *   wallet: Aether holds no key for it), to the vault, a bundle wallet or the
 *   trading wallet. The only way out is a withdrawal, typed on the Mac.
 */
import { RpcError } from "../rpc.js";
import { isAddress } from "./tx.js";

export const WITHDRAW_PHRASE = "WITHDRAW";
export const ARM_PHRASE = "ARM VAULT";
export const SEED_PHRASE = "SHOW SEED";

/** "mac" | "phone" | "agent" | "weak" */
export function caller(meta) {
  const c = meta?.client;
  if (c === "desktop" || c === "cli") return "mac";
  if (c === "remote") return "phone";
  if (c === "agent") return "agent";
  return "weak";
}

const RULES = {
  read: { mac: true, phone: true, agent: true, weak: true },
  wallet: { mac: true, phone: "otp" }, // vault.wallet.create, vault.wallet.set
  move: { mac: true, phone: "otp", agent: "authority" }, // vault.transfer, vault.distribute, vault.sweep
  withdraw: { mac: true },
  arm: { mac: true },
  disarm: { mac: true, phone: true },
  authority: { mac: true },
  gmgn: { mac: true },
  seed: { mac: true },
};

const WHAT = {
  wallet: "change bundle wallets",
  move: "move vault money",
  withdraw: "withdraw money from the vault",
  arm: "turn on real vault transfers",
  disarm: "turn off real vault transfers",
  authority: "give the agent authority over the vault",
  gmgn: "set the trading wallet",
  seed: "show or check the recovery phrase",
};

/** Throws unless this caller may do `action`. `authority` = the owner's switch for the agent. */
export function allow(action, meta, { authority = false } = {}) {
  const rule = RULES[action];
  if (!rule) throw new RpcError("E_INTERNAL", "unknown vault action");
  const who = caller(meta);
  const r = rule[who];
  if (r === true) return who;
  if (r === "otp") {
    if (meta?.otp === true) return who;
    throw new RpcError("E_OTP_REQUIRED", "Enter a code from your authenticator app first.");
  }
  if (r === "authority") {
    if (authority) return who;
    throw new RpcError("E_FORBIDDEN", "The agent cannot move vault money. The owner can allow it on the Mac (Vault, agent authority).");
  }
  if (who === "agent") throw new RpcError("E_FORBIDDEN", `The agent cannot ${WHAT[action]}.`);
  if (who === "weak" && rule.phone) throw new RpcError("E_FORBIDDEN", `You can only ${WHAT[action]} on the Mac or your phone.`);
  throw new RpcError("E_FORBIDDEN", `You can only ${WHAT[action]} on the Mac (the Aether app or the terminal).`);
}

/**
 * Where may this money go? `set` = { vault, bundles: Set|Map of addresses, gmgn, gmgnConflict }.
 * → { kind } with kind "fund" | "sweep" | "to_gmgn" | "withdraw". Throws otherwise.
 */
export function checkRoute({ from, to, withdraw = false, confirm }, set) {
  if (!isAddress(from)) throw new RpcError("E_BAD_REQUEST", "The wallet to send from is not a valid Solana address.");
  if (!isAddress(to)) throw new RpcError("E_BAD_REQUEST", "The wallet to send to is not a valid Solana address.");
  const ours = (a) => a === set.vault || set.bundles.has(a);
  if (set.gmgn && from === set.gmgn) throw new RpcError("E_FORBIDDEN", "Aether holds no key for your trading wallet. Money can go into it, but it cannot be moved out from here.");
  if (!ours(from)) throw new RpcError("E_FORBIDDEN", "Money can only be sent from the vault or one of its bundle wallets.");
  if (from === to) throw new RpcError("E_BAD_REQUEST", "The two wallets are the same.");
  if (withdraw) {
    if (confirm !== WITHDRAW_PHRASE) throw new RpcError("E_FORBIDDEN", `To withdraw, type ${WITHDRAW_PHRASE} to confirm.`);
    return { kind: "withdraw" };
  }
  if (to === set.vault) return { kind: "sweep" };
  if (set.bundles.has(to)) return { kind: "fund" };
  if (set.gmgn && to === set.gmgn) return { kind: "to_gmgn" };
  if (set.gmgnConflict && to === set.gmgnConflict) throw new RpcError("E_FORBIDDEN", "The trading wallet was changed outside the vault screen. Set it again on the Mac (Vault, trading wallet) before sending to it.");
  throw new RpcError("E_FORBIDDEN", "Money can only move between the vault, the bundle wallets and your trading wallet. To send it anywhere else, use Withdraw on the Mac.");
}

/** Read an amount: a finite number of SOL above 0, or "all". */
export function readAmount(sol) {
  if (sol === "all") return "all";
  const n = typeof sol === "string" && sol.trim() !== "" ? Number(sol) : sol;
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) throw new RpcError("E_BAD_REQUEST", 'The amount must be a number of SOL above 0, or "all".');
  if (n > 1_000_000) throw new RpcError("E_BAD_REQUEST", "That amount is too large.");
  const lam = Math.round(n * 1e9);
  if (lam < 1) throw new RpcError("E_BAD_REQUEST", "That amount is too small to send.");
  return lam;
}

/**
 * How many lamports actually move. All inputs in lamports.
 *   want         lamports or "all" (from readAmount); for a multi-send, the total
 *   balance      of the sending wallet
 *   fee          network fee of the transaction
 *   rentMin      the least a wallet must keep once it has any SOL
 *   destinations [{ balance, lamports? }] receivers and what each gets (for one send, lamports is filled in here)
 * → { lamports, problems: string[] }. A problem means a real transfer is refused; a dry run reports it.
 */
export function planAmount({ want, balance, fee, rentMin, destinations = [] }) {
  const fmt = (lam) => `${+(lam / 1e9).toFixed(9)} SOL`;
  const problems = [];
  const spendable = balance - fee;
  let lamports;
  if (want === "all") {
    if (spendable <= 0) throw new RpcError("E_BAD_REQUEST", `There is nothing to send: the wallet holds ${fmt(balance)}, and the network fee is ${fmt(fee)}.`);
    lamports = spendable;
  } else {
    lamports = want;
    if (lamports > spendable) problems.push(`Not enough SOL. The wallet holds ${fmt(balance)}; sending ${fmt(lamports)} plus the ${fmt(fee)} network fee needs more.`);
    else {
      const left = spendable - lamports;
      if (left > 0 && left < rentMin) problems.push(`This would leave ${fmt(left)} behind, below the ${fmt(rentMin)} a wallet must keep. Send "all" or a smaller amount.`);
    }
  }
  if (destinations.length === 1 && destinations[0].lamports == null) destinations[0].lamports = lamports;
  for (const d of destinations) {
    if (d.balance === 0 && d.lamports < rentMin) problems.push(`A new wallet must receive at least ${fmt(rentMin)}. Send more.`);
  }
  return { lamports, problems: [...new Set(problems)] };
}

/**
 * The fence for one move, used by every money path in the vault:
 * who is asking (allow) and where the money goes (checkRoute), together.
 * action: "move" (inside the vault set) | "withdraw" (Mac only, typed phrase).
 */
export function fenceMove({ action, meta, authority = false, from, to, confirm, set }) {
  if (action !== "move" && action !== "withdraw") throw new RpcError("E_INTERNAL", "unknown vault move");
  allow(action, meta, { authority });
  return checkRoute({ from, to, withdraw: action === "withdraw", confirm }, set);
}
