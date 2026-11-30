/** log.js — line logger to stderr and a daily file; also mirrored on the bus as "log.line". */
import { appendFile } from "node:fs";
import { join } from "node:path";

export function createLog(dir, bus, { quiet = false } = {}) {
  const write = (level, scope, parts) => {
    const ts = new Date();
    const msg = parts.map((p) => (typeof p === "string" ? p : p instanceof Error ? p.stack || p.message : JSON.stringify(p))).join(" ");
    const line = `${ts.toISOString()} ${level.toUpperCase().padEnd(5)} ${scope} ${msg}`;
    if (!quiet) process.stderr.write(line + "\n");
    if (dir) appendFile(join(dir, `aether-${ts.toISOString().slice(0, 10)}.log`), line + "\n", { mode: 0o600 }, () => {});
    bus?.emit("log.line", { level, scope, msg, ts: ts.getTime() });
  };
  const scoped = (scope) => {
    const f = (...a) => write("info", scope, a);
    f.info = f; f.warn = (...a) => write("warn", scope, a); f.error = (...a) => write("error", scope, a);
    f.child = (s) => scoped(scope + "/" + s);
    return f;
  };
  return scoped("aether");
}
