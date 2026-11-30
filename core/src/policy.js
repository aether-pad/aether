/**
 * policy.js — who is asking. Every RPC handler gets `meta.client`:
 *
 *   "desktop" | "cli"        the owner, at the Mac
 *   "agent"                  the model, through a tool
 *   "telegram" | "voice"     the owner, from a chat or by voice
 *   "remote"                 the owner's phone, through the relay (core/src/remote);
 *                            meta.device is the paired device, meta.otp is true
 *                            when an authenticator code is in force for this call
 *   "internal"               one module calling another
 *
 * Money and identity settings are decided at the Mac only. Use requireMac for
 * those; the remote module keeps its own allow-list on top (remote/policy.js).
 */
import { RpcError } from "./rpc.js";

export const MAC = new Set(["desktop", "cli"]);
export const isMac = (meta) => MAC.has(meta?.client);
export const isAgent = (meta) => meta?.client === "agent";
export const isRemote = (meta) => meta?.client === "remote";

/** Throws E_FORBIDDEN unless the call comes from the desktop app or the terminal. `what` finishes the sentence "… can only be done on the Mac". */
export function requireMac(meta, what) {
  if (!isMac(meta)) throw new RpcError("E_FORBIDDEN", `${what} can only be done on the Mac (the Aether app or the terminal)`);
}

/** Throws E_FORBIDDEN when the model itself is asking. */
export function refuseAgent(meta, what) {
  if (isAgent(meta)) throw new RpcError("E_FORBIDDEN", `the agent cannot ${what}`);
}
