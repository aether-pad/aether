/**
 * Approval.tsx — a risky tool call waiting for the owner. Shows the exact
 * command or script, the risk, and a countdown to expiry; answered in one click.
 */
import { useState } from "react";
import type { Approval } from "../../../../shared/contract.ts";
import { call, errMsg } from "../lib/bridge.ts";
import { approvals } from "../lib/live.ts";
import { countdown } from "../lib/fmt.ts";
import { useNow } from "./kit.tsx";

const TOOL: Record<string, string> = { shell: "Shell", applescript: "AppleScript", mac_type: "Type into app", fs_write: "Write file" };

export function ApprovalCard({ a, compact }: { a: Approval; compact?: boolean }) {
  const now = useNow(500);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const left = a.expiresAt - now;
  const answer = async (allow: boolean, always = false) => {
    setBusy(true); setErr(null);
    try {
      await call("agent.approve", { id: a.id, allow, always });
      approvals.update((xs) => xs.filter((x) => x.id !== a.id));
    } catch (e) { setErr(errMsg(e)); setBusy(false); }
  };
  const riskTone = a.risk === "high" ? "neg" : a.risk === "medium" ? "cau" : "solid";
  return (
    <div className="appr" data-aether-target={"approval:" + a.id}>
      <div className="t">
        <span className="chip cau">Approve?</span>
        <span className="ttl">{a.title}</span>
      </div>
      <div className="meta">
        <span className="chip solid">{TOOL[a.tool] ?? a.tool}</span>
        <span className={"chip " + riskTone}>{a.risk} risk</span>
        {a.via ? <span className="chip">via {a.via}</span> : null}
        <span className="grow" />
        <span className={"cd" + (left < 20_000 ? " low" : "")}>{left > 0 ? "expires " + countdown(left) : "expired"}</span>
      </div>
      <pre style={compact ? { maxHeight: 90 } : undefined}>{a.detail}</pre>
      {err ? <div className="neg" style={{ fontSize: 11 }}>{err}</div> : null}
      <div className="acts">
        <button className="btn allow" disabled={busy || left <= 0} onClick={() => answer(true)}>Allow once</button>
        <button className="btn danger" disabled={busy || left <= 0} onClick={() => answer(false)}>Deny</button>
        <span className="grow" />
        {a.risk !== "high" ? <button className="btn ghost sm" disabled={busy || left <= 0} onClick={() => answer(true, true)} title="Allow this tool without asking again">Always allow {TOOL[a.tool] ?? a.tool}</button> : null}
      </div>
    </div>
  );
}
