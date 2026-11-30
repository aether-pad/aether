declare module "@aether/core/client" {
  export interface AetherClient {
    hello: unknown;
    call(method: string, params?: unknown, opts?: { timeoutMs?: number }): Promise<unknown>;
    subscribe(topics: string[], cb?: (evt: unknown) => void): Promise<unknown>;
    on(name: "open" | "close" | "event", fn: (arg?: unknown) => void): () => void;
    readonly connected: boolean;
    close(): void;
  }
  export function connect(opts?: { sockPath?: string; token?: string; client?: string; reconnect?: boolean; onEvent?: (evt: any) => void }): Promise<AetherClient>;
}
declare module "@aether/core/paths" {
  export const HOME: string;
  export const PATHS: { home: string; sock: string; token: string; db: string; memory: string; tapes: string; logs: string; skills: string; models: string; workspace: string };
}
