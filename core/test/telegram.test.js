/**
 * The Telegram bot against a fake Bot API: the owner username lock, pairing,
 * lock-out, commands, the agent relay, notifications and approvals. No network
 * is used.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "aether-tg-"));
const TOKEN = "123456:TEST-TOKEN-do-not-leak";
process.env.AETHER_HOME = home;
process.env.AETHER_KEYCHAIN = "memory";
process.env.AETHER_KEY_TELEGRAM = TOKEN;

const { startDaemon } = await import("../src/daemon.js");
const { createTelegram, chunks, cleanUsername } = await import("../src/telegram/bot.js");

/** A Bot API that lives in memory. */
function fakeTelegram() {
  const sent = [], calls = [], queue = [];
  let waiter = null, updateId = 100, fail = null;
  const reply = (result, status = 200, extra = {}) => ({ status, ok: status === 200, json: async () => (status === 200 ? { ok: true, result } : { ok: false, description: "nope", ...extra }) });
  async function fetchFn(url, init) {
    const m = /^https:\/\/api\.telegram\.org\/bot([^/]+)\/(\w+)$/.exec(url);
    assert.ok(m, "only the Bot API is called: " + url.replace(TOKEN, "<token>"));
    assert.equal(m[1], TOKEN);
    const method = m[2], body = JSON.parse(init.body);
    calls.push({ method, body });
    if (fail?.[method]) return reply(null, fail[method]);
    switch (method) {
      case "getMe": return reply({ id: 1, is_bot: true, username: "aether_test_bot" });
      case "getUpdates": {
        if (body.offset === -1) return reply([]);
        if (!queue.length) await new Promise((resolve, reject) => { waiter = resolve; init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true }); });
        return reply(queue.splice(0));
      }
      case "sendMessage": sent.push(body); return reply({ message_id: sent.length });
      default: return reply(true);
    }
  }
  const push = (u) => { queue.push({ update_id: ++updateId, ...u }); const w = waiter; waiter = null; w?.(); };
  return {
    fetchFn, sent, calls,
    failWith: (f) => { fail = f; const w = waiter; waiter = null; w?.(); },
    // every account has a username of its own unless the test says otherwise
    message: (chatId, text, { type = "private", name = "Tee", username = USERNAMES[chatId] ?? "user" + Math.abs(chatId), from = chatId } = {}) => push({ message: { message_id: updateId, chat: { id: chatId, type }, from: { id: from, first_name: name, is_bot: false, ...(username ? { username } : {}) }, text } }),
    callback: (chatId, data, { username = USERNAMES[chatId] ?? "user" + Math.abs(chatId), from = chatId } = {}) => push({ callback_query: { id: "cb" + updateId, data, from: { id: from, is_bot: false, ...(username ? { username } : {}) }, message: { message_id: 7, chat: { id: chatId } } } }),
  };
}

const settle = async (cond, ms = 2000) => { const end = Date.now() + ms; while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 5)); await new Promise((r) => setTimeout(r, 15)); };

let d, tg, bot, asked, approvalsResolved, agentReply;
before(async () => {
  d = await startDaemon({ quiet: true, modules: ["sys"] });
  const { ctx } = d;
  ctx.config.define("agent", { telegramCanApprove: false });
  tg = fakeTelegram();
  asked = []; approvalsResolved = []; agentReply = "The portfolio is flat.";
  const agent = {
    busy: () => false, stop: (sid) => asked.push({ stop: sid }),
    ask: async (a) => { asked.push(a); return { text: typeof agentReply === "function" ? agentReply(a) : agentReply }; },
    approvals: { resolve: (...a) => { approvalsResolved.push(a); return true; } },
  };
  bot = createTelegram({ db: ctx.db, bus: ctx.bus, config: ctx.config, keys: ctx.keys, log: ctx.log.child("telegram"), rpc: ctx.rpc, services: { agent }, fetchFn: tg.fetchFn, pollTimeoutSec: 1 });
  await bot.start();
});
after(async () => { await bot.stop(); await d.stop(); rmSync(home, { recursive: true, force: true }); });

const OWNER = 5001, STRANGER = 6002;
const OWNER_NAME = "Tee_Owner"; // Telegram shows the case the account chose; V compares lower case
const USERNAMES = { [OWNER]: OWNER_NAME, [STRANGER]: "not_the_owner" };
const lastTo = (id) => tg.sent.filter((m) => m.chat_id === id).at(-1);
const countTo = (id) => tg.sent.filter((m) => m.chat_id === id).length;

test("chunks: long replies are split on paragraph and line breaks", () => {
  assert.deepEqual(chunks("short"), ["short"]);
  const long = Array.from({ length: 300 }, (_, i) => `line ${i} ${"x".repeat(30)}`).join("\n");
  const parts = chunks(long);
  assert.ok(parts.length >= 3 && parts.every((p) => p.length <= 3900));
  assert.equal(parts.join("\n"), long);
});

test("cleanUsername accepts the ways people write a username and nothing else", () => {
  assert.equal(cleanUsername("@Tee_Owner"), "tee_owner");
  assert.equal(cleanUsername("  https://t.me/Tee_Owner/ "), "tee_owner");
  assert.equal(cleanUsername("t.me/abcd"), "abcd");
  for (const bad of ["", "@", "abc", "1abcd", "tee owner", "tee-owner", "a".repeat(33), "@tee_owner; DROP", null, undefined, 42]) assert.equal(cleanUsername(bad), null, String(bad));
});

test("with no owner username set the bot answers nobody and shows no pairing code", async () => {
  const s = await bot.status();
  assert.equal(s.running, true);
  assert.equal(s.owner, undefined);
  assert.equal(s.pairCode, undefined, "nobody can pair yet");
  tg.message(OWNER, "hello"); tg.message(OWNER, "/pair 123456"); tg.message(OWNER, "/status");
  await settle(() => false, 150);
  assert.equal(tg.sent.length, 0, "nothing is sent to anyone");
  assert.equal(asked.length, 0);
  assert.deepEqual((await bot.status()).chats, []);
});

test("the owner username is set on the Mac, cleaned, and bad ones are refused", async () => {
  assert.throws(() => bot.setOwner("not a name"), /not a Telegram username/);
  assert.throws(() => bot.setOwner("abc"), /not a Telegram username/);
  assert.equal((await bot.status()).owner, undefined, "a refused name changes nothing");
  const s = await bot.setOwner("@" + OWNER_NAME);
  assert.equal(s.owner, "tee_owner");
  assert.equal(d.ctx.config.get("telegram").owner, "tee_owner");
});

test("status shows a six-digit pairing code once running", async () => {
  const s = await bot.status();
  assert.equal(s.running, true);
  assert.equal(s.username, "aether_test_bot");
  assert.match(s.pairCode, /^\d{6}$/);
  assert.deepEqual(s.chats, []);
  assert.ok(!JSON.stringify(s).includes(TOKEN));
});

test("another username gets no reply at all, even with the right code; groups get nothing", async () => {
  const code = (await bot.status()).pairCode;
  tg.message(STRANGER, "what is the balance?"); tg.message(STRANGER, "/status");
  tg.message(STRANGER, `/pair ${code}`);
  tg.message(8004, `/pair ${code}`, { username: "" }); // an account with no username
  tg.message(8005, `/pair ${code}`, { username: OWNER_NAME + "x" });
  tg.message(8006, `/pair ${code}`, { username: OWNER_NAME, from: 8007 }); // sender is not the chat
  tg.message(-1009, `/pair ${code}`, { type: "group", username: OWNER_NAME });
  await settle(() => false, 200);
  assert.equal(tg.sent.length, 0, "not one message went out");
  assert.equal(asked.length, 0, "nothing reached the agent");
  const s = await bot.status();
  assert.deepEqual(s.chats, [], "the code alone pairs nobody");
  assert.equal(s.pairCode, code, "and the code was not used up");
});

test("guessing codes locks a chat out, even with the right code afterwards", async () => {
  const code = (await bot.status()).pairCode;
  for (let i = 0; i < 5; i++) tg.message(7003, "/pair 000000", { username: OWNER_NAME });
  await settle(() => countTo(7003) === 1);
  assert.match(lastTo(7003).text, /private/, "the owner account is told how to pair, once");
  tg.message(7003, `/pair ${code}`, { username: OWNER_NAME });
  await settle(() => false, 120);
  assert.equal(countTo(7003), 1);
  assert.deepEqual((await bot.status()).chats, [], "the locked-out chat is not paired");
});

test("the code shown on the Mac pairs a private chat, once", async () => {
  const events = [];
  const off = d.ctx.bus.on("telegram.paired", (e) => events.push(e.data));
  const code = (await bot.status()).pairCode;
  tg.message(OWNER, `/pair ${code}`);
  await settle(() => countTo(OWNER) === 1);
  off();
  assert.match(lastTo(OWNER).text, /^Paired\./);
  assert.deepEqual((await bot.status()).chats, [{ id: OWNER, name: "Tee", username: "tee_owner", served: true }]);
  assert.deepEqual(events, [{ id: OWNER, name: "Tee" }]);
  const next = (await bot.status()).pairCode;
  assert.notEqual(next, code, "a used code is replaced");
  tg.message(8004, `/pair ${code}`, { username: OWNER_NAME });
  await settle(() => false, 120);
  assert.equal((await bot.status()).chats.length, 1, "the old code no longer works");
});

test("plain text goes to the agent with its own conversation, and the answer comes back", async () => {
  tg.message(OWNER, "how are we doing?");
  await settle(() => asked.length === 1 && lastTo(OWNER).text === "The portfolio is flat.");
  assert.equal(asked[0].text, "how are we doing?");
  assert.equal(asked[0].via, "telegram");
  assert.match(asked[0].sessionId, /^tg-5001-/);
  assert.equal(lastTo(OWNER).text, "The portfolio is flat.");
  const sid = asked[0].sessionId;
  tg.message(OWNER, "and now?");
  await settle(() => asked.length === 2);
  assert.equal(asked[1].sessionId, sid, "the conversation continues");
  tg.message(OWNER, "/new"); await settle(() => lastTo(OWNER).text === "Fresh conversation.");
  tg.message(OWNER, "again");
  await settle(() => asked.length === 3);
  assert.notEqual(asked[2].sessionId, sid, "/new starts a fresh one");
});

test("a paired chat is ignored and gets no notifications once its username is no longer the owner's", async () => {
  const n = countTo(OWNER), a = asked.length;
  tg.message(OWNER, "sell everything", { username: "sold_account" });
  tg.message(OWNER, "/go", { username: "" });
  await settle(() => false, 150);
  assert.equal(asked.length, a, "nothing reached the agent");
  assert.equal(countTo(OWNER), n, "and nothing was sent back");
  assert.equal((await bot.status()).chats[0].served, false);
  d.ctx.bus.emit("trade.open", { symbol: "OWL", sizeSol: 0.1, lane: "fresh", entryScore: 70, mode: "paper", mint: "Owl" });
  d.ctx.bus.emit("agent.approval", { id: "99999999-2222-3333-4444-555555555555", status: "pending", risk: "high", title: "Run a command", detail: "ls", via: "desktop" });
  await settle(() => false, 120);
  assert.equal(countTo(OWNER), n, "no trade or approval notice either");
  tg.message(OWNER, "back again"); // the owner username is on the account again
  await settle(() => asked.length === a + 1 && countTo(OWNER) === n + 1);
  assert.equal(asked.at(-1).text, "back again");
  assert.deepEqual((await bot.status()).chats, [{ id: OWNER, name: "Tee", username: "tee_owner", served: true }]);
});

test("a long answer arrives in several messages", async () => {
  agentReply = Array.from({ length: 200 }, (_, i) => `Trade ${i}: ${"detail ".repeat(8).trim()}`).join("\n");
  const beforeCount = countTo(OWNER);
  tg.message(OWNER, "list every trade");
  await settle(() => countTo(OWNER) >= beforeCount + 3);
  const parts = tg.sent.filter((m) => m.chat_id === OWNER).slice(beforeCount).map((m) => m.text);
  assert.ok(parts.length >= 3 && parts.every((p) => p.length <= 3900));
  assert.equal(parts.join("\n"), agentReply);
  agentReply = "ok";
});

test("commands read the engine through the same RPC as the app", async () => {
  tg.message(OWNER, "/status");
  await settle(() => /not loaded/.test(lastTo(OWNER).text));
  assert.equal(lastTo(OWNER).text, "The trading engine is not loaded.");
  const started = [];
  d.ctx.rpc.handle("portfolio.get", () => ({ mode: "paper", equitySol: 1.234, equityUsd: 185.1, goalUsd: 100000, goalPct: 0.19, cycle: 0, trades: 12, wins: 7, losses: 5, realizedSol: 0.234, open: 2 }));
  d.ctx.rpc.handle("trench.status", () => ({ running: true, strategy: "trench-v1", tracked: 41 }));
  d.ctx.rpc.handle("trade.positions", () => [{ symbol: "<DOG>", pnlPct: 31.4, pnlSol: 0.031, sizeSol: 0.1, state: "runner", openedAt: Date.now() - 95_000 }]);
  d.ctx.rpc.handle("trench.start", (p, meta) => { started.push(meta.client); return { mode: "paper", strategy: "trench-v1" }; });
  tg.message(OWNER, "/status");
  await settle(() => /1\.234 SOL/.test(lastTo(OWNER).text));
  assert.match(lastTo(OWNER).text, /<b>1\.234 SOL<\/b> · \$185 · paper/);
  assert.match(lastTo(OWNER).text, /12 trades · 7W 5L · realized \+0\.234 SOL · 2 open/);
  assert.match(lastTo(OWNER).text, /Aether running · trench-v1 · 41 coins watched/);
  tg.message(OWNER, "/positions");
  await settle(() => /DOG/.test(lastTo(OWNER).text));
  assert.match(lastTo(OWNER).text, /<b>&lt;DOG&gt;<\/b> \+31\.4% \(\+0\.031 SOL\)/, "names from the chain are escaped");
  tg.message(OWNER, "/go");
  await settle(() => /V running/.test(lastTo(OWNER).text));
  assert.deepEqual(started, ["telegram"], "the engine sees who asked");
});

test("trades are announced, unless the chat is muted", async () => {
  const n = countTo(OWNER);
  d.ctx.bus.emit("trade.open", { symbol: "CAT", sizeSol: 0.1, lane: "fresh", entryScore: 81.6, mode: "paper", mint: "CatMint111" });
  await settle(() => countTo(OWNER) === n + 1);
  assert.match(lastTo(OWNER).text, /BUY CAT<\/b> · 0\.100 SOL · fresh · score 82 · paper/);
  assert.equal(lastTo(OWNER).parse_mode, "HTML");
  d.ctx.bus.emit("trade.close", { symbol: "CAT", pnlSol: -0.012, pnlPct: -12, exitReason: "stop", openedAt: Date.now() - 61_000, closedAt: Date.now() });
  await settle(() => countTo(OWNER) === n + 2);
  assert.match(lastTo(OWNER).text, /SOLD CAT<\/b> · -0\.012 SOL \(-12\.0%\) · stop · held 1m01s/);
  tg.message(OWNER, "/mute"); await settle(() => /off/.test(lastTo(OWNER).text));
  const m = countTo(OWNER);
  d.ctx.bus.emit("trade.open", { symbol: "FOX", sizeSol: 0.1, lane: "fresh", entryScore: 70, mode: "paper", mint: "Fox" });
  await settle(() => false, 100);
  assert.equal(countTo(OWNER), m, "muted chats stay quiet");
  tg.message(OWNER, "/unmute"); await settle(() => /on\.$/.test(lastTo(OWNER).text));
});

test("approvals are announced but cannot be answered from Telegram unless the owner allows it", async () => {
  const id = "11111111-2222-3333-4444-555555555555";
  d.ctx.bus.emit("agent.approval", { id, status: "pending", risk: "high", title: "Run a command", detail: "rm -rf <build>", via: "desktop" });
  await settle(() => /Waiting for a yes/.test(lastTo(OWNER).text));
  assert.match(lastTo(OWNER).text, /Answer it on the Mac/);
  assert.match(lastTo(OWNER).text, /rm -rf &lt;build&gt;/);
  assert.equal(lastTo(OWNER).reply_markup, undefined, "no buttons");
  tg.callback(OWNER, `ap:allow:${id}`);
  await settle(() => tg.calls.some((c) => c.method === "answerCallbackQuery"));
  assert.deepEqual(approvalsResolved, [], "a forged button press does nothing");
  assert.match(tg.calls.findLast((c) => c.method === "answerCallbackQuery").body.text, /off/);

  d.ctx.config.set("agent", { telegramCanApprove: true });
  d.ctx.bus.emit("agent.approval", { id, status: "pending", risk: "high", title: "Run a command", detail: "ls", via: "telegram" });
  await settle(() => !!lastTo(OWNER).reply_markup);
  assert.deepEqual(lastTo(OWNER).reply_markup.inline_keyboard[0].map((b) => b.callback_data), [`ap:allow:${id}`, `ap:deny:${id}`]);
  tg.callback(STRANGER, `ap:allow:${id}`);
  tg.callback(OWNER, `ap:allow:${id}`, { username: "someone_else" });
  tg.callback(OWNER, `ap:allow:${id}`, { from: STRANGER });
  await settle(() => false, 80);
  assert.deepEqual(approvalsResolved, [], "only the owner account in its paired chat can approve");
  tg.callback(OWNER, `ap:deny:${id}`);
  await settle(() => approvalsResolved.length === 1);
  assert.deepEqual(approvalsResolved, [[id, false, false]]);
  d.ctx.config.set("agent", { telegramCanApprove: false });
});

test("changing the owner username unpairs the chats of the old one and replaces the code", async () => {
  const code = (await bot.status()).pairCode;
  const n = countTo(OWNER), a = asked.length;
  const s = await bot.setOwner("t.me/New_Owner1");
  assert.equal(s.owner, "new_owner1");
  assert.deepEqual(s.chats, [], "the old owner's chat is gone");
  assert.notEqual(s.pairCode, code);
  tg.message(OWNER, "still there?");
  d.ctx.bus.emit("trade.open", { symbol: "EEL", sizeSol: 0.1, lane: "fresh", entryScore: 70, mode: "paper", mint: "Eel" });
  await settle(() => false, 150);
  assert.equal(countTo(OWNER), n); assert.equal(asked.length, a);
  // clearing it locks the bot; setting it back needs a fresh pairing
  assert.equal((await bot.setOwner("")).owner, undefined);
  assert.equal((await bot.status()).pairCode, undefined);
  const back = await bot.setOwner(OWNER_NAME);
  tg.message(OWNER, "hello");
  await settle(() => countTo(OWNER) === n + 1);
  assert.match(lastTo(OWNER).text, /private/, "the chat has to pair again");
  tg.message(OWNER, `/pair ${back.pairCode}`);
  await settle(() => /^Paired\./.test(lastTo(OWNER).text));
  assert.equal((await bot.status()).chats.length, 1);
});

test("the token never appears in anything sent, and a rejected token stops the bot", async () => {
  assert.ok(!JSON.stringify(tg.sent).includes(TOKEN));
  tg.message(OWNER, "/unpair");
  await settle(() => /Unpaired/.test(lastTo(OWNER).text));
  assert.deepEqual((await bot.status()).chats, []);
  tg.failWith({ getUpdates: 401 });
  await settle(() => !bot.isRunning(), 3000);
  assert.equal(bot.isRunning(), false);
  const s = await bot.status();
  assert.ok(!JSON.stringify(s).includes(TOKEN));
  assert.equal(s.pairCode, undefined);
});
