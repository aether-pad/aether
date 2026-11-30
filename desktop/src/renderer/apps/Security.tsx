/**
 * Security.tsx — the daemon's own security self-check (sys.security), its
 * open-port list, and what this desktop shell enforces (stated from the
 * shell's code: src/main/main.ts, src/main/protocol.ts, src/preload/preload.ts).
 */
import { useEffect, useState, type ReactNode } from "react";
import type { SecurityReport } from "../../../../shared/contract.ts";
import { useRpc, useHas } from "../lib/query.ts";
import { useCell } from "../lib/store.ts";
import { security, link } from "../lib/live.ts";
import * as f from "../lib/fmt.ts";
import { Gate, Empty } from "../ui/kit.tsx";
import { Icon } from "../ui/icons.tsx";
import { TitleSlot } from "../os/Window.tsx";
import { Way } from "./sx.tsx";
import "./security.css";

const M = ({ c }: { c: string }) => <span className="mono sc-code">{c}</span>;
const SHELL: [string, ReactNode][] = [
  ["Private app scheme", "The interface loads only from the built files, over its own standard and secure scheme. No dev server, no file://."],
  ["No listening port", <>No HTTP, websocket or debug server. Starting with <M c="--inspect" /> or <M c="--remote-debugging-port" /> makes the app refuse to start.</>],
  ["Isolated renderer", "contextIsolation and sandbox on, nodeIntegration off (also in workers and subframes), webviews off."],
  ["Strict CSP", <><M c="default-src 'none'" />; scripts, styles and fonts from <M c="'self'" /> only; <M c="connect-src 'none'" />; no frames, workers, objects or forms.</>],
  ["Request filter", "A session webRequest filter cancels every renderer request that is not the app scheme (plus data:/blob: images)."],
  ["Nothing navigates", "Navigation, redirects, window.open, webview attach and downloads are blocked; every permission request and check is denied."],
  ["Narrow bridge", <>The page sees only <M c="call" /> <M c="on" /> <M c="status" />. Each call is checked to come from this window's top frame on the app scheme; method names are pattern-checked and the socket handshake methods are refused.</>],
  ["Main process holds the socket", "Only the main process talks to the background service over its owner-only Unix socket with the session token; the page never sees either."],
  ["Token image proxy", "The image proxy fetches https only, refuses IPs, localhost and private names, passes PNG, JPEG, GIF, WebP and AVIF only (no SVG), caps at 1.5 MB with a 6 s timeout."],
  ["One instance, own profile", "Single-instance lock; the Chromium profile lives in the Aether home folder (owner-only), never the default."],
];

export default function Security() {
  const ok = useHas("sys.security");
  return (
    <Gate ok={ok} module="Security check" methods={["sys.security"]}>
      <Body />
    </Gate>
  );
}

function Body() {
  const q = useRpc<SecurityReport>("sys.security", {}, { refreshMs: 30_000 });
  const cached = useCell(security);
  const lk = useCell(link);
  const [at, setAt] = useState<number | undefined>(undefined);
  useEffect(() => { if (q.data) { security.set(q.data); setAt(Date.now()); } }, [q.data]);
  const r = q.data ?? cached;
  const fails = r ? r.checks.filter((c) => !c.ok) : [];
  const nonLive = fails.filter((c) => !(c.soft || c.id === "live"));

  const tone = !r ? "" : nonLive.length ? " bad" : " ok";
  return (
    <div className="sc col" style={{ flex: 1 }}>
      <TitleSlot>
        <span className="grow" />
        <button className="sx-fac sm" onClick={q.reload} disabled={q.loading}><Icon name="refresh" size={11} />{q.loading ? "Checking" : "Check again"}</button>
      </TitleSlot>
      <div className="scroll col">
        <div className={"sx-board sc-head" + tone}>
          <Icon name={nonLive.length ? "warn" : "security"} size={24} />
          <div className="grow">
            <div className="sx-board-t">{!r ? "Not checked yet" : nonLive.length ? `${nonLive.length} check${nonLive.length > 1 ? "s" : ""} failing` : "All checks pass"}</div>
            <div className="sx-board-s">{r ? `${r.checks.length} checks · checked ${f.clock(at)}${lk.demo ? " · demo" : ""}` : "Waiting for the background service"}</div>
          </div>
          <div className="sc-ports">
            <span className="sx-pass-k">Open ports</span>
            <span className={"num " + (r && r.ports.length ? "neg" : "pos")}>{r ? r.ports.length : f.DASH}</span>
          </div>
        </div>
        <Way count={r ? `${r.checks.filter((c) => c.ok).length}/${r.checks.length}` : undefined} hint="checked every 30 seconds">Background service</Way>
        <div className="sx-group">
          {r ? r.checks.map((c) => {
            const soft = c.soft || c.id === "live";
            return (
              <div key={c.id} className="sx-row sc-row">
                <span className={"sx-gate " + (c.ok ? "pos" : soft ? "cau" : "neg")}>{c.ok ? "PASS" : soft ? (c.id === "remote_otp" ? "NOTE" : "ARMED") : "FAIL"}</span>
                <span className="sc-label grow">{c.label}</span>
                <span className="mono sc-detail ellipsis" title={c.detail ?? ""}>{c.detail ?? f.DASH}</span>
              </div>
            );
          }) : <Empty title={q.loading ? "Checking" : "No report"}>{q.error?.message}</Empty>}
        </div>
        {r && r.ports.length ? (
          <>
            <Way hint="Nothing should listen">Open ports</Way>
            <div className="sx-group">{r.ports.map((p) => <div key={p} className="sx-row mono neg" style={{ fontSize: 12 }}>{p}</div>)}</div>
          </>
        ) : null}
        <Way hint="enforced in code, not checked at runtime">This desktop app</Way>
        <div className="sx-group">
          {SHELL.map(([t, d]) => (
            <div key={t} className="sx-row sc-shell">
              <Icon name="lock" size={13} />
              <div className="grow">
                <div className="sc-label">{t}</div>
                <div className="sx-desc">{d}</div>
              </div>
            </div>
          ))}
        </div>
        <div className="sx-pad" />
      </div>
    </div>
  );
}
