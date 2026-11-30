/**
 * bridge.ts — typed access to window.aether (the preload bridge). This is the
 * only way the UI reaches the daemon (or, with AETHER_DEMO=1, the demo world).
 */
import type { Rpc, Events } from "../../../../shared/contract.ts";
import type { BridgeEvent, BridgeError, DesktopStatus, AetherBridge } from "../../types/desktop.ts";

declare global { interface Window { aether: AetherBridge } }

const bridge: AetherBridge = window.aether ?? {
  call: async () => { throw { code: "E_OFFLINE", message: "bridge missing" }; },
  on: () => () => {},
  status: async () => ({ connected: false, daemon: "down", demo: false, note: "bridge missing" }),
};

export type Method = keyof Rpc;
export type Params<M extends Method> = Rpc[M][0];
export type Result<M extends Method> = Rpc[M][1];

export function call<M extends Method>(method: M, params?: Params<M>): Promise<Result<M>>;
export function call(method: string, params?: Record<string, unknown>): Promise<unknown>;
export function call(method: string, params?: unknown) {
  return bridge.call(method, params ?? {});
}

export function on<E extends keyof Events>(topic: E, fn: (data: Events[E], evt: BridgeEvent<Events[E]>) => void): () => void;
export function on(prefix: string, fn: (data: any, evt: BridgeEvent) => void): () => void;
export function on(prefix: string, fn: (data: any, evt: BridgeEvent) => void) {
  return bridge.on(prefix, (evt) => fn(evt.data, evt));
}

export const status = (): Promise<DesktopStatus> => bridge.status();

export const errCode = (e: unknown) => (e && typeof e === "object" && "code" in e ? String((e as BridgeError).code) : "E_INTERNAL");
export const errMsg = (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as BridgeError).message) : String(e));
export const isNoMethod = (e: unknown) => errCode(e) === "E_NO_METHOD";
export const isOffline = (e: unknown) => errCode(e) === "E_OFFLINE";
