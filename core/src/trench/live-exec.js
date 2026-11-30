/**
 * live-exec.js — LIVE ORDER EXECUTOR THROUGH THE MARKET DATA SOURCE.
 *
 * ┌──────────────────────────────────────────────────────────────────────┐
 * │ NEVER EXERCISED. Written against gmgn-cli 1.7.1's swap docs           │
 * │ (skills/gmgn-swap/SKILL.md) without a key; no real order has been     │
 * │ placed with it. It only runs when the app mode is "live", which       │
 * │ trade.arm grants only with both market data keys in the Keychain, a wallet   │
 * │ address in config and the exact phrase "ARM LIVE". Tests and sims     │
 * │ never construct it with a live mode.                                  │
 * └──────────────────────────────────────────────────────────────────────┘
 *
 * buy:  gmgn-cli swap --chain sol --from <wallet> --input-token <WSOL> --output-token <mint>
 *                     --amount <lamports> --slippage <pct> --priority-fee <sol> --tip-fee <sol> --anti-mev --raw
 * sell: gmgn-cli swap --chain sol --from <wallet> --input-token <mint> --output-token <WSOL>
 *                     --percent <pct> --slippage <pct> --priority-fee <sol> --tip-fee <sol> --anti-mev --raw
 * then poll: gmgn-cli order get --chain sol --order-id <id> --raw  until confirmed | failed | expired
 * Fill numbers come from the order report (input_amount, output_amount, gas_native).
 */
import { WSOL } from "./decode.js";

export const LIVE_EXECUTOR_EXERCISED = false;

export function createLiveExecutor({ gmgn, getMode, getConfig, RpcError = Error, log = () => {} }) {
  const err = (code, m) => new RpcError(code, m);

  async function guard(sol) {
    if (getMode() !== "live") throw err("E_DISARMED", "live trading is not armed");
    if (!(await gmgn.canTrade())) throw err("E_NO_KEY", "Solana trading keys missing");
    const cfg = getConfig();
    if (!cfg.liveWallet || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(cfg.liveWallet)) throw err("E_CONFIG", "trench.liveWallet not set");
    if (sol !== undefined && !(sol > 0 && sol <= cfg.liveMaxSol)) throw err("E_LIMIT", `order ${sol} SOL outside 0–${cfg.liveMaxSol} SOL`);
    return cfg;
  }

  async function settle(orderId, timeoutMs = 45_000) {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      const r = await gmgn.call(["order", "get", "--chain", "sol", "--order-id", String(orderId)], { timeoutMs: 10_000 });
      if (r?.status === "confirmed" || r?.status === "successful") return r;
      if (r?.status === "failed" || r?.status === "expired") throw err("E_LIVE_FAILED", `order ${r.status}: ${r.error_status || r.error_code || ""}`.trim());
      await new Promise((s) => setTimeout(s, 1200));
    }
    throw err("E_LIVE_TIMEOUT", "order did not settle in time");
  }

  return {
    exercised: LIVE_EXECUTOR_EXERCISED,
    async buy(mint, sol, p) {
      const cfg = await guard(sol);
      const lamports = Math.floor(sol * 1e9);
      const t0 = Date.now();
      const r = await gmgn.call(["swap", "--chain", "sol", "--from", cfg.liveWallet, "--input-token", WSOL, "--output-token", mint, "--amount", String(lamports), "--slippage", String(Math.round(p.buySlippagePct)), "--priority-fee", String(p.priorityFeeSol), "--tip-fee", String(p.tipSol), "--anti-mev"], { timeoutMs: 20_000 });
      const done = r?.report ? r : await settle(r?.order_id);
      const rep = done.report || {};
      const tokens = Number(rep.output_amount) / 10 ** Number(rep.output_token_decimals ?? 6);
      const spent = Number(rep.input_amount) / 1e9;
      return { ok: true, sig: done.hash, tokens, sol: spent, priceSol: spent / tokens, feeSol: Number(rep.gas_native) || 0, latencyMs: Date.now() - t0 };
    },
    async sell(mint, percent, p) {
      await guard();
      const cfg = getConfig();
      const t0 = Date.now();
      const r = await gmgn.call(["swap", "--chain", "sol", "--from", cfg.liveWallet, "--input-token", mint, "--output-token", WSOL, "--percent", String(Math.max(1, Math.min(100, Math.round(percent)))), "--slippage", String(Math.round(p.sellSlippagePct)), "--priority-fee", String(p.priorityFeeSol), "--tip-fee", String(p.tipSol), "--anti-mev"], { timeoutMs: 20_000 });
      const done = r?.report ? r : await settle(r?.order_id);
      const rep = done.report || {};
      const tokens = Number(rep.input_amount) / 10 ** Number(rep.input_token_decimals ?? 6);
      const got = Number(rep.output_amount) / 1e9;
      return { ok: true, sig: done.hash, tokens, sol: got, priceSol: got / tokens, feeSol: Number(rep.gas_native) || 0, latencyMs: Date.now() - t0 };
    },
  };
}
