/**
 * mac.js — what the agent can do on this Mac, and the walls around it.
 *
 *  shell       runs under sandbox-exec: writes only inside the workspace, no
 *              network unless asked for and approved, no Keychain, and no reads
 *              of the usual secret folders or of Aether's own data.
 *  files       list / read / write / edit, confined to the workspace (realpath).
 *  open        apps, https URLs and workspace paths.
 *  applescript, typing  through osascript; always behind an approval.
 */
import { execFile, spawn } from "node:child_process";
import { mkdirSync, realpathSync, existsSync } from "node:fs";
import { readFile, writeFile, readdir, stat, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

const MAX_OUT = 24_000;
const SANDBOX = "/usr/bin/sandbox-exec";

const clip = (s, n = MAX_OUT) => (s.length > n ? s.slice(0, n * 0.6) + `\n… ${s.length - n} characters cut …\n` + s.slice(-n * 0.4) : s);
const q = (p) => '"' + p.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';

/** Seatbelt profile for the agent's shell. Last matching rule wins. */
export function sandboxProfile({ workspace, aetherHome, network = false }) {
  const home = homedir();
  const secretDirs = [".ssh", ".aws", ".gnupg", ".config/gcloud", ".config/solana", ".config/gh", ".docker", ".kube", ".netrc", ".npmrc",
    "Library/Keychains", "Library/Cookies", "Library/Application Support/Google/Chrome", "Library/Application Support/Firefox",
    "Library/Application Support/com.apple.TCC", "Library/Messages", "Library/Mail", "Library/Safari"].map((d) => path.join(home, d));
  return [
    "(version 1)",
    "(allow default)",
    network ? "" : "(deny network*)",
    // The login Keychain is reached through securityd, not through files.
    '(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd") (global-name "com.apple.secd") (global-name "com.apple.security.agent"))',
    "(deny file-write*)",
    `(allow file-write* (subpath ${q(workspace)}) (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (regex #"^/dev/tty") (regex #"^/dev/fd/"))`,
    `(deny file-read* ${secretDirs.map((d) => `(subpath ${q(d)})`).join(" ")} (subpath ${q(aetherHome)}) (regex #"/\\.env($|\\.)") (regex #"^/Users/.*\\.(pem|key|p12)$") (regex #"id_(rsa|ed25519|ecdsa)"))`,
    `(allow file-read* (subpath ${q(workspace)}))`,
    '(deny process-exec (literal "/usr/bin/security") (literal "/usr/bin/osascript") (literal "/usr/bin/sudo") (literal "/usr/bin/su"))',
  ].filter(Boolean).join("\n");
}

export function createMac({ paths, log }) {
  const workspace = realpathSync((mkdirSync(paths.workspace, { recursive: true, mode: 0o700 }), paths.workspace));
  const aetherHome = realpathSync(paths.home);
  for (const d of [".home", ".tmp"]) mkdirSync(path.join(workspace, d), { recursive: true, mode: 0o700 });

  /** Resolve a model-supplied path inside the workspace; throws when it escapes. */
  function inWorkspace(p = ".") {
    const target = path.resolve(workspace, String(p || "."));
    const rel = path.relative(workspace, target);
    if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) throw new Error("path is outside the workspace");
    // A symlink inside the workspace must not lead out of it.
    let probe = target;
    while (!existsSync(probe) && probe !== workspace) probe = path.dirname(probe);
    const real = realpathSync(probe);
    const rr = path.relative(workspace, real);
    if (rr === ".." || rr.startsWith(".." + path.sep) || path.isAbsolute(rr)) throw new Error("path is outside the workspace");
    return target;
  }

  function shellEnv() {
    const basePath = [path.dirname(process.execPath), "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
    return { PATH: basePath, HOME: path.join(workspace, ".home"), TMPDIR: path.join(workspace, ".tmp"), LANG: "en_US.UTF-8", TERM: "dumb", AETHER_SANDBOX: "1", npm_config_cache: path.join(workspace, ".home", ".npm") };
  }

  /** Run a command in the sandbox. Resolves { code, out, timedOut }; never rejects. */
  function shell({ command, cwd = ".", timeoutSec = 120, network = false, signal }) {
    return new Promise((resolve) => {
      let dir;
      try { dir = inWorkspace(cwd); mkdirSync(dir, { recursive: true }); } catch (e) { return resolve({ code: -1, out: String(e.message), timedOut: false }); }
      const profile = sandboxProfile({ workspace, aetherHome, network });
      const child = spawn(SANDBOX, ["-p", profile, "/bin/zsh", "-f", "-c", String(command)], { cwd: dir, env: shellEnv(), stdio: ["ignore", "pipe", "pipe"], detached: true });
      let out = "", done = false, timedOut = false;
      const add = (b) => { if (out.length < MAX_OUT * 4) out += b.toString("utf8"); };
      child.stdout.on("data", add); child.stderr.on("data", add);
      const kill = () => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } };
      const timer = setTimeout(() => { timedOut = true; kill(); }, Math.max(1, Math.min(1800, timeoutSec)) * 1000);
      signal?.addEventListener("abort", kill, { once: true });
      const finish = (code) => { if (done) return; done = true; clearTimeout(timer); resolve({ code, out: clip(out.trim()), timedOut }); };
      child.on("error", (e) => { out += String(e.message); finish(-1); });
      child.on("close", (code) => finish(code ?? -1));
    });
  }

  const files = {
    async list(p = ".") {
      const dir = inWorkspace(p);
      const names = (await readdir(dir)).filter((n) => n !== ".home" && n !== ".tmp").slice(0, 500);
      const entries = [];
      for (const name of names) {
        try { const s = await stat(path.join(dir, name)); entries.push({ name, dir: s.isDirectory(), size: s.size, mtime: Math.round(s.mtimeMs) }); } catch { /* raced */ }
      }
      entries.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
      return { path: path.relative(workspace, dir) || ".", entries };
    },
    async read(p, max = 200_000) {
      const f = inWorkspace(p);
      const s = await stat(f);
      if (s.isDirectory()) throw new Error("that is a folder");
      const buf = await readFile(f);
      if (buf.subarray(0, 8000).includes(0)) throw new Error("binary file");
      const text = buf.toString("utf8");
      return { path: path.relative(workspace, f), text: text.slice(0, max), truncated: text.length > max };
    },
    async write(p, text) {
      const f = inWorkspace(p);
      await mkdir(path.dirname(f), { recursive: true });
      await writeFile(f, String(text), { mode: 0o600 });
      return { path: path.relative(workspace, f), bytes: Buffer.byteLength(String(text)) };
    },
    async edit(p, oldText, newText) {
      const f = inWorkspace(p);
      const cur = await readFile(f, "utf8");
      const n = cur.split(oldText).length - 1;
      if (!oldText || n === 0) throw new Error("old text not found");
      if (n > 1) throw new Error(`old text appears ${n} times; make it unique`);
      await writeFile(f, cur.replace(oldText, () => newText), { mode: 0o600 });
      return { path: path.relative(workspace, f), replaced: 1 };
    },
  };

  const run = (cmd, args, { timeout = 20_000, input } = {}) => new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout, maxBuffer: 1 << 20 }, (err, stdout, stderr) => resolve({ ok: !err, out: clip(String(stdout || "").trim(), 8000), err: err ? clip(String(stderr || err.message).trim(), 2000) : "" }));
    if (input !== undefined) child.stdin?.end(input);
  });

  /** open({app}) | open({url}) | open({path, app?}) — path is inside the workspace. */
  async function open({ app, url, path: p }) {
    const args = [];
    if (app) { if (!/^[\w .+\-()&']{1,80}$/.test(app)) throw new Error("bad app name"); args.push("-a", app); }
    if (url) { let u; try { u = new URL(url); } catch { throw new Error("bad url"); } if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("only http(s) urls"); args.push(u.toString()); }
    if (p) args.push(inWorkspace(p));
    if (!args.length) throw new Error("nothing to open");
    const r = await run("/usr/bin/open", args);
    if (!r.ok) throw new Error(r.err || "open failed");
    return { ok: true };
  }

  /** Script goes in on stdin, so it never shows in a process list. */
  async function applescript(script, { timeoutSec = 30 } = {}) {
    const r = await run("/usr/bin/osascript", ["-"], { timeout: timeoutSec * 1000, input: String(script) });
    if (!r.ok) throw new Error(r.err || "script failed");
    return { out: r.out };
  }

  /** Type text into the frontmost app (needs Accessibility permission for Aether's host app). */
  async function type(text) {
    const esc = String(text).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const lines = esc.split("\n");
    const body = lines.map((l, i) => (l ? `keystroke "${l}"\n` : "") + (i < lines.length - 1 ? "key code 36\n" : "")).join("");
    return applescript(`tell application "System Events"\n${body}end tell`);
  }

  async function frontmost() {
    const r = await run("/usr/bin/osascript", ["-e", 'tell application "System Events" to get name of first application process whose frontmost is true']);
    return r.ok ? r.out : null;
  }

  log?.(`workspace ${workspace}`);
  return { workspace, inWorkspace, shell, files, open, applescript, type, frontmost };
}
