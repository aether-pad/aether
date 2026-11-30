/**
 * telegram — talk to Aether from your phone. See bot.js for the security model:
 * outbound polling only, private chats only, one owner username, pairing by a
 * one-time code.
 */
import { join } from "node:path";
import { createTelegram } from "./bot.js";

export async function register(ctx) {
  const { rpc, RpcError, config, bus, keys } = ctx;
  const log = ctx.log.child("telegram");
  const bot = createTelegram({ db: ctx.db, bus, config, keys, log, rpc, services: ctx.services, tmpDir: ctx.paths?.home ? join(ctx.paths.home, "tmp", "telegram") : null });
  ctx.services.telegram = { send: bot.send, broadcast: bot.broadcast, status: bot.status };

  const guard = (fn) => async (p, meta) => { try { return await fn(p || {}, meta); } catch (e) { if (e instanceof RpcError) throw e; throw new RpcError("E_TELEGRAM", e.message); } };
  /** Who the bot answers is decided on the Mac, never by the agent or from a chat. */
  const NOT_THE_OWNER = new Set(["agent", "telegram", "voice"]);
  rpc.handle("telegram.status", () => bot.status());
  rpc.handle("telegram.start", guard(() => bot.start()));
  rpc.handle("telegram.stop", guard(() => bot.stop()));
  rpc.handle("telegram.unpair", guard(({ id }) => bot.unpair(id)));
  rpc.handle("telegram.owner", guard(({ username }, meta) => {
    if (NOT_THE_OWNER.has(meta?.client)) throw new RpcError("E_FORBIDDEN", "the Telegram owner username can only be changed on the Mac, in the Telegram app");
    if (typeof username !== "string") throw new RpcError("E_BAD_REQUEST", "username required (an empty string locks the bot)");
    return bot.setOwner(username);
  }));

  const auto = async () => { if (config.get("telegram").enabled && !bot.isRunning() && (await keys.hasKey("telegram"))) bot.start().catch((e) => log.warn("not started:", e.message)); };
  // A token saved while the daemon is up starts the bot straight away.
  const off = bus.on("sys.keys", ({ data }) => { if (data?.telegram) auto(); else bot.stop(); });
  return { start: auto, stop: async () => { off(); await bot.stop(); } };
}
