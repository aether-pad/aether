/** words.ts — plain words for method names, error codes and pieces of the contract, for screens about the phone, the vault and launches. */
export const ACTION: Record<string, string> = {
  "chat.send": "send a chat message", "chat.stop": "stop a reply",
  "trench.start": "start the trader", "trench.stop": "stop the trader", "trade.buy": "buy a coin", "trade.close": "sell a position", "portfolio.deposit": "add paper money",
  "agent.approve": "answer an approval",
  "cook.draft": "start a launch", "cook.draft.update": "edit a launch", "cook.draft.image": "change a launch picture", "cook.draft.discard": "discard a launch",
  "cook.settings.set": "change launch settings", "cook.decide": "answer a launch proposal", "cook.refresh": "refresh a launch",
  "cook.launch": "launch a coin", "cook.claim": "claim creator fees", "cook.sweep": "sweep a launch", "cook.panic": "stop everything",
  "vault.wallet.create": "make a bundle wallet", "vault.wallet.set": "change a bundle wallet", "vault.transfer": "move money in the vault",
  "vault.distribute": "fund the bundle wallets", "vault.sweep": "sweep the bundle wallets", "remote.pair": "pair", "remote.notify.test": "send a test notification",
};
export const actionWords = (m: string) => ACTION[m] ?? m;

export const CODE: Record<string, string> = {
  E_PERM: "not allowed from a phone", E_OTP_REQUIRED: "needed a code", E_OTP_SETUP: "no authenticator yet", E_OTP_BAD: "wrong code",
  E_FORBIDDEN: "refused", E_DISARMED: "switched off", E_LIMIT: "over a limit", E_CONFIG: "something missing",
};
export const codeWords = (c?: string) => (c ? CODE[c] ?? c.replace(/^E_/, "").toLowerCase().replace(/_/g, " ") : "");

export const DEX_NAME: Record<string, string> = { pump: "Pump.fun", bonk: "Bonk", bags: "BAGS" };
export const ROUTE_NAME: Record<string, string> = { none: "No bundle", gmgn: "Trading wallets", seed: "Vault wallets" };
