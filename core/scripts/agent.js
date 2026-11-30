#!/usr/bin/env node
/**
 * agent.js — look at, check or stop the background agent without opening the desktop.
 *
 * The agent (aetherd) keeps running after the desktop window closes, so the trader, the
 * Telegram bot and the phone link stay up. This is how you see it and shut it down.
 *
 *   node core/scripts/agent.js status     is it running, since when, which keys are set
 *   node core/scripts/agent.js security   the same checks as the Security app; exit 1 on a failure
 *   node core/scripts/agent.js stop       ask it to exit (open positions stay as they are)
 *
 * It talks to the agent over its local socket like the desktop does. It never starts one.
 */
import { existsSync } from "node:fs";
import { connect } from "../src/client.js";
import { PATHS } from "../src/paths.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cmd = process.argv[2] || "status";

async function link() {
  if (!existsSync(PATHS.token)) return null;
  try { return await connect({ client: "cli" }); } catch { return null; }
}

function span(sec) {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
  return h ? `${h} h ${m} min` : `${m} min`;
}

const m = await link();
if (!m) {
  console.log("The agent is not running. Open V (npm run app) to start it.");
  process.exit(cmd === "stop" ? 0 : 1);
}

try {
  if (cmd === "status") {
    const s = await m.call("sys.status");
    const set = Object.entries(s.keys).filter(([, v]) => v).map(([k]) => k);
    console.log(`Agent ${s.version} is running (pid ${s.pid}, up ${span(s.uptimeSec)}, ${s.rssMb} MB).`);
    console.log(`Trading mode: ${s.mode}`);
    console.log(`Modules: ${s.modules.join(", ")}`);
    console.log(`Keys set: ${set.length ? set.join(", ") : "none"}`);
    m.close();
  } else if (cmd === "security") {
    const r = await m.call("sys.security");
    for (const c of r.checks) console.log(`${c.ok ? "pass" : c.soft ? "note" : "FAIL"}  ${c.label}${c.detail ? " — " + c.detail : ""}`);
    console.log(r.ports.length ? `Listening ports: ${r.ports.join(", ")}` : "Listening ports: none");
    m.close();
    process.exit(r.ok ? 0 : 1);
  } else if (cmd === "stop") {
    const { pid } = await m.call("sys.status");
    m.close();
    process.kill(pid, "SIGTERM");
    let gone = false;
    for (let i = 0; i < 40 && !gone; i++) { await sleep(150); try { process.kill(pid, 0); } catch { gone = true; } }
    console.log(gone ? "The agent has stopped." : `The agent (pid ${pid}) has not exited yet. Check again in a moment.`);
    process.exit(gone ? 0 : 1);
  } else {
    m.close();
    console.error("Use: status, security or stop");
    process.exit(2);
  }
} catch (e) {
  console.error(String(e?.message || e));
  process.exit(1);
}
