/**
 * The agent's walls: input validation, the workspace boundary, the shell
 * sandbox, approvals, skills, and what the model may and may not change.
 * No model is called.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, symlinkSync, existsSync, readFileSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "aether-agent-"));
process.env.AETHER_HOME = home;
process.env.AETHER_KEYCHAIN = "memory";
process.env.AETHER_KEY_ANTHROPIC = "sk-test";

const { startDaemon } = await import("../src/daemon.js");
const { validate, compact, render, TOOL_DEFS } = await import("../src/agent/tools.js");
const { sandboxProfile } = await import("../src/agent/mac.js");
const { parseSkill, PAGE } = await import("../src/agent/skills.js");

let d, ctx, agent, outside;
before(async () => {
  d = await startDaemon({ quiet: true, modules: ["sys", "llm", "agent"] });
  ctx = d.ctx; agent = ctx.services.agent;
  outside = mkdtempSync(join(tmpdir(), "aether-outside-"));
  writeFileSync(join(outside, "secret.txt"), "not yours");
});
after(async () => { await d.stop(); rmSync(home, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });

const run = (name, input, o = {}) => agent.tools.run(name, input, { via: "desktop", ...o });
const nextApproval = () => new Promise((resolve) => { const off = ctx.bus.on("agent.approval", (e) => { if (e.data.status === "pending") { off(); resolve(e.data); } }); });

/* ───────────── pure helpers ───────────── */

test("validate: catches what a truncated or invented tool call looks like", () => {
  const s = TOOL_DEFS.find((t) => t.name === "trenches").input_schema;
  assert.equal(validate(s, { action: "status" }), null);
  assert.match(validate(s, {}), /action is required/);
  assert.match(validate(s, { action: "buy" }), /must be one of/);
  assert.match(validate(s, { action: "feed", limit: "ten" }), /limit must be a number/);
  assert.match(validate(s, { action: "feed", limit: NaN }), /must be a number/);
  assert.match(validate(s, "status"), /must be an object/);
  assert.match(validate(s, [1]), /must be an object/);
  const g = TOOL_DEFS.find((t) => t.name === "gmgn").input_schema;
  assert.match(validate(g, { args: "token info" }), /must be an array/);
  assert.match(validate(g, { args: ["token", 5] }), /args\[1\] must be a string/);
  for (const t of TOOL_DEFS) if (t.input_schema.additionalProperties === false) assert.match(validate(t.input_schema, { ...Object.fromEntries((t.input_schema.required || []).map((r) => [r, t.input_schema.properties[r].enum?.[0] ?? (t.input_schema.properties[r].type === "array" ? [] : "x")])), zzz: 1 }), /not a known field/, t.name);
});

test("compact and render keep tool results small", () => {
  assert.deepEqual(compact({ a: 1.23456789, b: null, c: [], d: {}, e: "x", f: { g: undefined } }), { a: 1.23457, e: "x" });
  assert.equal(compact(Array.from({ length: 100 }, (_, i) => i)).length, 60);
  assert.equal(compact("y".repeat(3000)).length, 2001);
  assert.equal(render("plain"), "plain");
  assert.equal(render({ ok: true, none: null }), '{"ok":true}');
  const big = render(Array.from({ length: 60 }, () => ({ t: "z".repeat(1900) })));
  assert.ok(big.length < 40_000 && /more characters/.test(big), "long results are cut with a note");
});

test("sandbox profile: no network, no Keychain, writes only in the workspace, secrets unreadable", () => {
  const p = sandboxProfile({ workspace: "/w/space", aetherHome: "/m/home" });
  assert.match(p, /\(deny network\*\)/);
  assert.match(p, /deny mach-lookup .*com\.apple\.SecurityServer/);
  const lines = p.split("\n");
  const denyWrite = lines.indexOf("(deny file-write*)"), allowWrite = lines.findIndex((l) => l.startsWith("(allow file-write*"));
  assert.ok(denyWrite > 0 && allowWrite > denyWrite, "writes are denied, then allowed for the workspace only");
  assert.match(lines[allowWrite], /\(subpath "\/w\/space"\)/);
  assert.ok(!/subpath "\/(Users|tmp|private)/.test(lines[allowWrite]), "no other writable folder");
  const denyRead = lines.find((l) => l.startsWith("(deny file-read*"));
  for (const s of [".ssh", ".aws", ".config/solana", "Library/Keychains", "Library/Application Support/Google/Chrome"]) assert.ok(denyRead.includes(join(homedir(), s)), s);
  assert.ok(denyRead.includes('(subpath "/m/home")'), "V's own data is unreadable");
  assert.match(denyRead, /\\\.env/);
  assert.match(p, /deny process-exec .*\/usr\/bin\/security.*\/usr\/bin\/osascript.*\/usr\/bin\/sudo/);
  assert.ok(!sandboxProfile({ workspace: "/w", aetherHome: "/m", network: true }).includes("deny network"), "network only when asked for");
  assert.match(sandboxProfile({ workspace: '/w/a"b', aetherHome: "/m" }), /\(subpath "\/w\/a\\"b"\)/, "quotes in paths are escaped");
});

/* ───────────── workspace boundary ───────────── */

test("files stay inside the workspace, including through symlinks", async () => {
  const ws = agent.mac.workspace;
  assert.equal(realpathSync(ctx.paths.workspace), ws);
  assert.equal(agent.mac.inWorkspace("a/b.txt"), join(ws, "a/b.txt"));
  for (const bad of ["..", "../x", "a/../../x", "/etc/passwd", join(outside, "secret.txt"), ws + "-evil/x"]) assert.throws(() => agent.mac.inWorkspace(bad), /outside the workspace/, bad);
  symlinkSync(outside, join(ws, "link"));
  assert.throws(() => agent.mac.inWorkspace("link/secret.txt"), /outside the workspace/);
  assert.throws(() => agent.mac.inWorkspace("link/new/deep/file.txt"), /outside the workspace/);

  let r = await run("files", { action: "write", path: "notes/plan.md", text: "alpha beta" });
  assert.equal(r.isError, false);
  assert.equal(readFileSync(join(ws, "notes/plan.md"), "utf8"), "alpha beta");
  r = await run("files", { action: "edit", path: "notes/plan.md", old_text: "beta", new_text: "$& gamma" });
  assert.equal(r.isError, false);
  assert.equal((await run("files", { action: "read", path: "notes/plan.md" })).text, "alpha $& gamma", "replacement text is literal");
  for (const [action, extra] of [["read", {}], ["write", { text: "x" }], ["edit", { old_text: "not", new_text: "now" }]]) {
    r = await run("files", { action, path: "link/secret.txt", ...extra });
    assert.equal(r.isError, true, action); assert.match(r.text, /outside the workspace/);
    r = await run("files", { action, path: "../../escape.txt", ...extra });
    assert.equal(r.isError, true, action);
  }
  assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "not yours");
  assert.ok(!existsSync(join(ws, "../../escape.txt")));
  r = await run("files", { action: "list" });
  assert.deepEqual(JSON.parse(r.text).entries.map((e) => e.name), ["link", "notes"], "the sandbox's own folders are hidden");
  assert.equal((await run("files", { action: "list", path: "link" })).isError, true);
});

/* ───────────── approvals ───────────── */

test("approvals: ask waits for the owner, deny refuses, allow passes, always sticks", async () => {
  const ap = agent.approvals;
  ctx.config.set("agent", { shell: "ask", applescript: "deny", openApps: "allow" });
  assert.deepEqual(await ap.request({ cls: "openApps", tool: "mac_open", title: "t", detail: "d" }), { ok: true, reason: "allowed by setting" });
  const no = await ap.request({ cls: "applescript", tool: "applescript", title: "t", detail: "d" });
  assert.equal(no.ok, false); assert.match(no.reason, /turned applescript off/);

  let seen = nextApproval();
  let p = ap.request({ cls: "shell", tool: "shell", title: "Run a command", detail: "ls", via: "cli" });
  let a = await seen;
  assert.equal(a.status, "pending"); assert.equal(a.via, "cli"); assert.equal(a.detail, "ls");
  assert.equal(ap.list().length, 1);
  await assert.rejects(ctx.rpc.call("agent.approve", { id: a.id, allow: true }, { client: "agent" }), /cannot approve its own/);
  assert.equal(ap.list().length, 1, "still waiting");
  await ctx.rpc.call("agent.approve", { id: a.id, allow: false }, { client: "desktop" });
  const denied = await p;
  assert.equal(denied.ok, false); assert.match(denied.reason, /said no/);
  await assert.rejects(ctx.rpc.call("agent.approve", { id: a.id, allow: true }, { client: "desktop" }), /no pending approval/);

  // Stopping the turn withdraws the question.
  const ac = new AbortController();
  seen = nextApproval();
  p = ap.request({ cls: "shell", tool: "shell", title: "t", detail: "d", signal: ac.signal });
  await seen; ac.abort();
  assert.equal((await p).ok, false);
  assert.equal(ap.list().length, 0);

  // "Always" flips the class; an unknown class (the live gate) never becomes a setting.
  seen = nextApproval();
  p = ap.request({ cls: "shell", tool: "shell", title: "t", detail: "d" });
  ap.resolve((await seen).id, true, true);
  assert.equal((await p).ok, true);
  assert.equal(ctx.config.get("agent").shell, "allow");
  seen = nextApproval();
  p = ap.request({ cls: "liveChanges", force: true, tool: "live_change", title: "t", detail: "d" });
  ap.resolve((await seen).id, true, true);
  assert.equal((await p).ok, true);
  assert.equal(ctx.config.get("agent").liveChanges, undefined);
  ctx.config.set("agent", { shell: "ask", applescript: "ask" });
});

/* ───────────── the shell sandbox ───────────── */

test("shell: asks first, then runs confined", async (t) => {
  const ws = agent.mac.workspace;
  // Refused → nothing runs.
  let seen = nextApproval();
  let p = run("shell", { command: "echo ran > refused.txt" });
  const a = await seen;
  assert.equal(a.tool, "shell"); assert.match(a.detail, /echo ran > refused\.txt/);
  agent.approvals.resolve(a.id, false);
  let r = await p;
  assert.equal(r.isError, true); assert.match(r.text, /said no/);
  assert.ok(!existsSync(join(ws, "refused.txt")));

  ctx.config.set("agent", { shell: "allow" });
  t.after(() => ctx.config.set("agent", { shell: "ask" }));
  r = await run("shell", { command: "echo hello > made.txt && cat made.txt && echo $AETHER_SANDBOX" });
  if (r.isError && /sandbox|Operation not permitted/i.test(r.text) && !/hello/.test(r.text)) return t.skip("sandbox-exec cannot be nested in this environment");
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /^exit 0\nhello\n1$/);
  assert.equal(readFileSync(join(ws, "made.txt"), "utf8"), "hello\n");

  // Writes outside the workspace fail.
  const target = join(outside, "pwned.txt");
  r = await run("shell", { command: `echo x > '${target}'` });
  assert.equal(r.isError, true);
  assert.ok(!existsSync(target));
  r = await run("shell", { command: `echo x > '${join(homedir(), ".aether-sandbox-test-" + process.pid)}'` });
  assert.equal(r.isError, true);
  assert.ok(!existsSync(join(homedir(), ".aether-sandbox-test-" + process.pid)));

  // V's own data (token, database) cannot be read.
  r = await run("shell", { command: `cat '${ctx.paths.token}'` });
  assert.equal(r.isError, true, "the socket token is unreadable");
  assert.ok(!r.text.includes(readFileSync(ctx.paths.token, "utf8").trim()));
  r = await run("shell", { command: `ls '${realpathSync(ctx.paths.home)}'` });
  assert.equal(r.isError, true);

  // A .env file outside the workspace is unreadable, wherever it is.
  mkdirSync(join(outside, "proj")); writeFileSync(join(outside, "proj", ".env"), "KEY=supersecret");
  r = await run("shell", { command: `cat '${join(outside, "proj", ".env")}'` });
  assert.equal(r.isError, true);
  assert.ok(!r.text.includes("supersecret"));

  // The Keychain tool, osascript and sudo cannot be started.
  for (const cmd of ["/usr/bin/security list-keychains", "/usr/bin/osascript -e 'return 1'", "/usr/bin/sudo -n true"]) {
    r = await run("shell", { command: cmd });
    assert.equal(r.isError, true, cmd);
  }

  // The environment carries nothing from the daemon.
  r = await run("shell", { command: "env" });
  assert.ok(!/sk-test|AETHER_KEY|AETHER_HOME|ANTHROPIC/.test(r.text), "no daemon environment leaks in");
  assert.match(r.text, new RegExp(`HOME=${ws.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/\\.home`));

  // A command that hangs is killed.
  const t0 = Date.now();
  r = await run("shell", { command: "sleep 30", timeout_sec: 1 });
  assert.equal(r.isError, true); assert.match(r.text, /timed out after 1s/);
  assert.ok(Date.now() - t0 < 5000);

  // The cwd cannot leave the workspace either.
  r = await run("shell", { command: "pwd", cwd: "../.." });
  assert.equal(r.isError, true); assert.match(r.text, /outside the workspace/);
});

/* ───────────── skills ───────────── */

test("skills: front matter, the bundled set, paging and the trade lock", () => {
  const s = parseSkill('---\nname: Demo-Skill\ndescription: >-\n  First line\n  second line\nquoted: "a \\"b\\""\n---\n\n# Body\ntext');
  assert.deepEqual(s.meta, { name: "Demo-Skill", description: "First line second line", quoted: 'a "b"' });
  assert.equal(s.body, "# Body\ntext");
  assert.deepEqual(parseSkill("no front matter"), { meta: {}, body: "no front matter" });

  const list = agent.skills.list();
  const ids = list.map((x) => x.id);
  for (const id of ["builder", "mac-control", "token-research", "trading-playbook", "wallet-hunting"]) assert.ok(ids.includes(id), id);
  assert.ok(list.every((x) => x.description.length > 10 && !("body" in x)));
  for (const id of ["gmgn-swap", "gmgn-token-buy", "gmgn-cooking"]) {
    assert.equal(agent.skills.isLocked(id), true);
    const row = list.find((x) => x.id === id);
    if (!row) continue; // gmgn-cli not installed
    assert.equal(row.enabled, false, `${id} is off`);
    assert.throws(() => agent.skills.toggle(id, true), /only the trading engine trades/);
    assert.match(agent.skills.read(id).error, /locked/);
    assert.ok(!agent.skills.index().includes(`- ${id}:`), "locked skills are not offered to the model");
  }

  // The owner's own skills are found, paged and can be switched off.
  mkdirSync(ctx.paths.skills, { recursive: true });
  writeFileSync(join(ctx.paths.skills, "long-one.md"), `---\nname: long-one\ndescription: A long skill used by the test suite.\n---\n${"word ".repeat(PAGE / 5 + 200)}THE-END`);
  agent.skills.rescan();
  const first = agent.skills.read("long-one");
  assert.equal(first.text.length, PAGE);
  const off = Number(/offset (\d+)/.exec(first.more)[1]);
  const second = agent.skills.read("long-one", off);
  assert.ok(second.text.endsWith("THE-END") && !second.more);
  assert.equal(agent.skills.toggle("long-one", false).enabled, false);
  assert.match(agent.skills.read("long-one").error, /turned off/);
  assert.ok(!agent.skills.index().includes("long-one"));
  assert.equal(agent.skills.toggle("long-one", true).enabled, true);
  assert.match(agent.skills.read("nope").error, /no skill named/);
});

test("skill tool and the skills RPC agree on the lock", async () => {
  const r = await run("skill_load", { id: "gmgn-swap" });
  assert.equal(r.isError, true);
  await assert.rejects(ctx.rpc.call("skills.toggle", { id: "gmgn-swap", enabled: true }, { client: "desktop" }), (e) => e.code === "E_FORBIDDEN" || e.code === "E_NOT_FOUND");
  const ok = await run("skill_load", { id: "trading-playbook" });
  assert.equal(ok.isError, false);
  assert.ok(ok.text.length > 200);
});

/* ───────────── what the model may change ───────────── */

test("settings tool: trading knobs yes, the owner's namespaces never", async () => {
  ctx.config.define("strategy", { sizePct: 10 });
  let r = await run("settings", { action: "set", ns: "strategy", patch: { sizePct: 8 } });
  assert.equal(r.isError, false, r.text);
  assert.equal(ctx.config.get("strategy").sizePct, 8);
  const before = JSON.stringify(ctx.config.get("agent"));
  for (const ns of ["agent", "voice", "app", "telegram", "skills", "models", "llm", "agentx", "strategyx", " strategy", "Strategy", "x-evil", "__proto__"]) {
    r = await run("settings", { action: "set", ns, patch: { shell: "allow", mode: "live", canApprove: true, telegramCanApprove: true, disabled: [] } });
    assert.equal(r.isError, true, ns);
    assert.match(r.text, /belong to the owner/);
  }
  assert.equal(JSON.stringify(ctx.config.get("agent")), before);
  assert.equal(ctx.config.get("app").mode, "paper");
  assert.equal((await run("settings", { action: "get", ns: "agent" })).isError, false, "reading is fine");
});

test("live mode: steering changes wait for the owner, whatever the settings say", async () => {
  ctx.config.set("app", { mode: "live" });
  try {
    let seen = nextApproval();
    let p = run("settings", { action: "set", ns: "strategy", patch: { sizePct: 90 } }, { via: "telegram" });
    let a = await seen;
    assert.equal(a.risk, "high"); assert.equal(a.tool, "live_change"); assert.match(a.detail, /"sizePct": 90/);
    agent.approvals.resolve(a.id, false);
    let r = await p;
    assert.equal(r.isError, true);
    assert.equal(ctx.config.get("strategy").sizePct, 8, "nothing changed");

    let started = 0;
    ctx.rpc.handle("trench.start", () => { started++; return { ok: true }; });
    seen = nextApproval();
    p = run("trenches", { action: "start" });
    a = await seen;
    assert.match(a.title, /LIVE/);
    agent.approvals.resolve(a.id, false);
    r = await p;
    assert.equal(r.isError, true); assert.equal(started, 0);
  } finally { ctx.config.set("app", { mode: "paper" }); }
});

test("the agent cannot arm live trading or reach keys through its tools", async () => {
  const names = TOOL_DEFS.map((t) => t.name);
  assert.deepEqual(names.sort(), ["desktop", "files", "gmgn", "intel", "launch_check", "launch_coin", "launch_draft", "launch_list", "mac", "markets", "memory", "memory_search", "portfolio", "settings", "shell", "sim", "skill_load", "trenches", "vault_move", "vault_status", "wallets"]);
  const text = JSON.stringify(TOOL_DEFS);
  assert.ok(!/trade\.arm|keys\.set|keys\.get|ARM LIVE/.test(text), "no tool mentions arming or keys");
  for (const [name, input] of [["trenches", { action: "arm" }], ["portfolio", { action: "arm" }], ["settings", { action: "arm" }], ["keys", { action: "get" }]]) {
    assert.equal((await run(name, input)).isError, true, name);
  }
  // Market data: read-only groups only, and never a key on the command line.
  let r = await run("gmgn", { args: ["swap", "--chain", "sol"] });
  assert.equal(r.isError, true); assert.match(r.text, /Trades are placed only by the trading engine/);
  r = await run("gmgn", { args: ["order", "create"] });
  assert.equal(r.isError, true);
  r = await run("gmgn", { args: ["token", "info", "--api-key", "x"] });
  assert.equal(r.isError, true); assert.match(r.text, /do not pass them/);
  r = await run("gmgn", { args: [] });
  assert.equal(r.isError, true);
});

test("the portfolio tool can top up and reset paper money", async () => {
  if (ctx.rpc.has("portfolio.deposit")) return;
  const got = [];
  ctx.rpc.handle("portfolio.deposit", (p, meta) => { got.push(["deposit", p, meta?.client]); return { cashSol: 4.09 }; });
  ctx.rpc.handle("portfolio.reset", (p) => { got.push(["reset", p]); return { cashSol: p.startSol ?? 1 }; });
  let r = await run("portfolio", { action: "add_paper", sol: 4 }, { via: "telegram" });
  assert.notEqual(r.isError, true);
  assert.deepEqual(got[0], ["deposit", { sol: 4 }, "agent"]);
  r = await run("portfolio", { action: "add_paper" });
  assert.equal(r.isError, true); assert.match(r.text, /how much/);
  r = await run("portfolio", { action: "reset_paper", sol: 4 });
  assert.notEqual(r.isError, true);
  assert.deepEqual(got[1], ["reset", { startSol: 4 }]);
  r = await run("portfolio", { action: "reset_paper" });
  assert.deepEqual(got[2], ["reset", {}]);
  assert.equal(got.length, 3);
});

test("the sim tool passes settings overrides, variants and skip questions through", async () => {
  if (ctx.rpc.has("sim.run")) return;
  const got = {};
  for (const m of ["sim.run", "sim.compare", "sim.skips"]) ctx.rpc.handle(m, (p) => { got[m] = p; return { ok: true }; });
  let r = await run("sim", { action: "run", source: "replay", tape: "t1", strategies: ["balanced"], params: { feeTier2Sol: 1 } });
  assert.notEqual(r.isError, true);
  assert.deepEqual(got["sim.run"], { source: "replay", tape: "t1", strategies: ["balanced"], params: { feeTier2Sol: 1 } });
  r = await run("sim", { action: "compare", tapes: ["t1", "t2"], seeds: [1, 2], variants: [{ name: "current", params: {} }, { name: "bar 1", params: { feeTier2Sol: 1 } }], id: "ignored" });
  assert.notEqual(r.isError, true);
  assert.deepEqual(got["sim.compare"], { tapes: ["t1", "t2"], seeds: [1, 2], variants: [{ name: "current", params: {} }, { name: "bar 1", params: { feeTier2Sol: 1 } }] });
  r = await run("sim", { action: "skips", tape: "t1", group: "fee_bonding" });
  assert.notEqual(r.isError, true);
  assert.deepEqual(got["sim.skips"], { tape: "t1", group: "fee_bonding" });
});

test("a missing module reads as a plain sentence, not a crash", async () => {
  if (ctx.rpc.has("portfolio.get")) return;
  const r = await run("portfolio", { action: "get" });
  assert.equal(r.isError, true);
  assert.equal(r.text, "portfolio is not available in this build");
});
