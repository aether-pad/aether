/**
 * approvals.js — the owner says yes before the agent does anything risky.
 *
 * Each risky tool belongs to a class (shell, shellNetwork, applescript, typing,
 * openApps). A class is "allow", "ask" or "deny" in config.agent. "ask" raises
 * an Approval, emits agent.approval and waits for agent.approve or a timeout.
 * Approving with always=true flips the class to "allow".
 *
 * autoApproveReadOnly: a sandboxed shell command that only reads inside the workspace
 * (ls, cat, grep …, with no redirection, chaining, variables, absolute or ".." paths,
 * or network) runs without asking. The sandbox
 * already confines it; nothing that moves money, launches, touches the vault or keys
 * goes through the shell, and those gates (live changes, launches, vault authority)
 * are not approval classes here, so this setting cannot reach them.
 */
import { randomUUID } from "node:crypto";

export const AGENT_DEFAULTS = {
  shell: "ask", // run a command in the sandbox
  shellNetwork: "ask", // …with network access
  applescript: "ask", // drive other apps
  typing: "ask", // type into the front app
  openApps: "allow", // open an app, a URL or a workspace file
  webSearch: true,
  maxSteps: 40,
  approvalTimeoutSec: 120,
  telegramCanApprove: false,
  autoApproveReadOnly: true, // read-only sandboxed shell commands run without asking
  // cost
  router: "auto", // auto | fast | chat: which model answers a turn
  dailyCapUsd: 0, // 0 = no cap; when reached, every turn uses the fast model
  compactAtTokens: 50_000, // condense the chat once a request carries this many input tokens
  trimHistory: true, // digest old tool results and drop old reasoning when the cache is cold
  // sandboxed worker (the delegate tool)
  sandbox: false,
  sandboxModel: "fast", // fast | chat
  sandboxBudgetTokens: 150_000,
  sandboxTimeSec: 300,
};

/** Settings shown in the desktop Settings app (config.describe). */
export const AGENT_SCHEMA = {
  title: "Agent", group: "Agent", order: 30,
  fields: [
    { key: "router", label: "Model for each message", type: "select", options: [{ value: "auto", label: "Auto: fast model for routine messages" }, { value: "fast", label: "Always the fast model" }, { value: "chat", label: "Always the chat model" }], help: "Auto sends short routine messages (status, balance, greetings, Telegram pings) to the fast model and anything about money, settings, launches, research or multi-step work to the chat model. If the fast model reaches for a money or settings tool, the chat model takes over." },
    { key: "dailyCapUsd", label: "Daily spend cap", type: "number", min: 0, max: 1000, step: 0.5, unit: "USD", help: "0 means no cap. When today's estimated spend reaches it, every message uses the fast model until midnight." },
    { key: "autoApproveReadOnly", label: "Run read-only shell commands without asking", type: "bool", help: "ls, cat, grep, head and similar commands with no redirection, chaining or network run in the sandbox without an approval. Commands that write, use the network, and everything that touches money still ask." },
    { key: "sandbox", label: "Sandboxed worker", type: "bool", help: "Lets the agent hand long reading, drafting or file jobs to a worker that can only use the workspace and read-only market, memory and skill tools. It cannot trade, move money, launch, run commands or see keys." },
    { key: "sandboxModel", label: "Worker model", type: "select", options: [{ value: "fast", label: "Fast model" }, { value: "chat", label: "Chat model" }], advanced: true },
    { key: "sandboxBudgetTokens", label: "Worker token budget", type: "number", min: 10_000, max: 1_000_000, step: 10_000, unit: "tokens", advanced: true },
    { key: "sandboxTimeSec", label: "Worker time limit", type: "number", min: 30, max: 1800, step: 30, unit: "s", advanced: true },
    { key: "compactAtTokens", label: "Condense the chat at", type: "number", min: 20_000, max: 400_000, step: 5_000, unit: "tokens", advanced: true, help: "Every request resends the chat. Past this size, older turns are summarised and only the recent ones kept." },
    { key: "trimHistory", label: "Trim old tool results", type: "bool", advanced: true, help: "After a pause, large results from earlier turns are replaced by short digests and earlier reasoning is dropped, so the next message re-sends less." },
  ],
};

const READ_CMDS = new Set(["ls", "cat", "head", "tail", "wc", "grep", "egrep", "rg", "find", "pwd", "echo", "file", "stat", "du", "tree", "sort", "uniq", "cut", "diff", "cmp", "md5", "shasum", "which", "date", "whoami", "uname", "basename", "dirname", "realpath", "jq", "git"]);
const GIT_READ = new Set(["status", "log", "diff", "show", "branch", "ls-files", "rev-parse", "blame"]);

/**
 * True for one simple command that only reads inside the workspace: a known read-only
 * program, no shell operators, variables or escapes (; & | > < ` $ \\ newline), no
 * absolute, home or ".." paths, and no flags that write or run things.
 */
export function isReadOnlyCommand(cmd) {
  const c = String(cmd ?? "").trim();
  if (!c || c.length > 400) return false;
  if (/[;&|<>`$\\\n\r]/.test(c)) return false;
  const words = c.split(/\s+/);
  // Only the workspace: no absolute paths, no home, no climbing out.
  if (words.some((w) => /^["']?[\/~]/.test(w) || /(^|[\/"'=])\.\.([\/"']|$)/.test(w))) return false;
  const prog = words[0];
  if (!READ_CMDS.has(prog)) return false;
  if (prog === "find" && words.some((w) => /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/.test(w))) return false;
  if (prog === "git") return GIT_READ.has(words[1]) && !words.some((w) => /^--?(output|ext-diff|exec)/.test(w));
  if (prog === "sort" && words.some((w) => /^-o|^--output/.test(w))) return false;
  if (prog === "rg" && words.some((w) => /^--pre/.test(w))) return false;
  return true;
}

const CLASSES = ["shell", "shellNetwork", "applescript", "typing", "openApps"];

export function createApprovals({ bus, config, log }) {
  const pending = new Map(); // id → { approval, resolve, timer, cls }
  const recent = []; // resolved, newest last

  const publish = (a) => bus.emit("agent.approval", { ...a });

  function settle(id, status, always = false) {
    const p = pending.get(id);
    if (!p) return false;
    pending.delete(id);
    clearTimeout(p.timer);
    p.approval.status = status;
    recent.push(p.approval); if (recent.length > 40) recent.shift();
    if (status === "allowed" && always && CLASSES.includes(p.cls)) {
      config.set("agent", { [p.cls]: "allow" });
      log?.(`approvals: ${p.cls} is now always allowed`);
    }
    publish(p.approval);
    p.resolve(status === "allowed");
    return true;
  }

  /**
   * request({ cls, tool, title, detail, risk, via, signal, force }) → Promise<{ ok, reason }>
   * ok=false carries the reason the model is told. force=true always asks, whatever the setting.
   */
  function request({ cls, tool, title, detail, risk = "medium", via, signal, force = false }) {
    const policy = force ? "ask" : config.get("agent")[cls] ?? "ask";
    if (policy === "allow") return Promise.resolve({ ok: true, reason: "allowed by setting" });
    if (policy === "deny") return Promise.resolve({ ok: false, reason: `The owner has turned ${cls} off in Settings.` });
    const timeoutSec = Math.max(10, Math.min(900, Number(config.get("agent").approvalTimeoutSec) || 120));
    const approval = {
      id: randomUUID(), at: Date.now(), tool, title: String(title).slice(0, 200), detail: String(detail).slice(0, 6000),
      risk, via, expiresAt: Date.now() + timeoutSec * 1000, status: "pending",
    };
    return new Promise((resolve) => {
      const done = (ok) => resolve({ ok, reason: ok ? "approved by the owner" : approval.status === "expired" ? "The owner did not answer in time. Do not retry; say what you wanted to do and wait." : "The owner said no. Do not retry or work around it." });
      const timer = setTimeout(() => settle(approval.id, "expired"), timeoutSec * 1000);
      timer.unref?.();
      pending.set(approval.id, { approval, resolve: done, timer, cls });
      signal?.addEventListener("abort", () => settle(approval.id, "denied"), { once: true });
      publish(approval);
    });
  }

  return {
    request,
    /** resolve(id, allow, always) → boolean (false when unknown or already settled) */
    resolve: (id, allow, always = false) => settle(String(id), allow ? "allowed" : "denied", !!always),
    list: () => [...pending.values()].map((p) => ({ ...p.approval })),
    recent: () => recent.map((a) => ({ ...a })),
    cancelAll() { for (const id of [...pending.keys()]) settle(id, "denied"); },
  };
}
