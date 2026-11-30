/**
 * exits.js — when an exit rule of a launched coin is due. Pure: the cook
 * module reads prices and places sells, this only decides.
 *
 *   delay        delaySec after the launch, sell sellPct of what is held
 *   take_profit  when the price is at least entry × (1 + pct/100)
 *   stop         when the price is at most entry × (1 − pct/100)
 *
 * Each rule fires once. The entry is the first price Aether read for the
 * coin after it launched (the launch's own first-buy price is not returned by
 * Market data), so price rules are relative to that first reading.
 *
 * Where each rule is carried out (see index.js, runExits):
 *   Market data launches   delay rules are also handed to the market data source in the create call
 *                   (--sell-configs delay_sell, every wallet); Aether marks
 *                   them done without selling again. Price rules: Aether
 *                   sells the trading wallet's share with gmgn-cli swap.
 *   vault launches  every rule: the seed route's sell for the vault wallets.
 *   dry runs        nothing is held; rules are marked "simulated" when due.
 */

/** Fresh per-rule state for a launch. */
export function initExitState(rules, at) {
  return { at, entry: null, rules: (rules || []).map((r) => ({ ...r, done: false, firedAt: null, result: null })) };
}

/**
 * Which rules are due now. price may be null (unknown): only delay rules can fire then.
 * → array of rule indexes.
 */
export function dueRules(state, { now = Date.now(), price = null } = {}) {
  if (!state) return [];
  const out = [];
  const entry = state.entry;
  state.rules.forEach((r, i) => {
    if (r.done) return;
    if (r.type === "delay") { if (now - state.at >= r.delaySec * 1000) out.push(i); return; }
    if (!(price > 0) || !(entry > 0)) return;
    if (r.type === "take_profit" && price >= entry * (1 + r.pct / 100)) out.push(i);
    if (r.type === "stop" && price <= entry * (1 - r.pct / 100)) out.push(i);
  });
  return out;
}

/** True when no rule is left to fire. */
export const finished = (state) => !state || state.rules.every((r) => r.done);

/** A plain sentence for a rule. */
export function describeRule(r) {
  if (r.type === "delay") return `sell ${r.sellPct}% after ${r.delaySec >= 3600 ? Math.round(r.delaySec / 360) / 10 + " h" : r.delaySec >= 60 ? Math.round(r.delaySec / 6) / 10 + " min" : r.delaySec + " s"}`;
  if (r.type === "take_profit") return `sell ${r.sellPct}% at +${r.pct}%`;
  return `sell ${r.sellPct}% at -${r.pct}%`;
}
