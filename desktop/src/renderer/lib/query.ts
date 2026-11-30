/**
 * query.ts — useRpc: load a method's result, optionally refresh it, and tell
 * the UI honestly when the daemon has no such module (E_NO_METHOD → offline).
 */
import { useEffect, useRef, useState, useCallback } from "react";
import { call, on, errCode, errMsg } from "./bridge.ts";
import { link, methods } from "./live.ts";
import { useCell } from "./store.ts";

export interface Q<T> { data: T | undefined; error: { code: string; message: string } | null; loading: boolean; offline: boolean; reload: () => void; set: (v: T) => void }

export function useRpc<T = any>(method: string, params: object = {}, opts: { refreshMs?: number; enabled?: boolean; deps?: unknown[] } = {}): Q<T> {
  const { refreshMs, enabled = true, deps = [] } = opts;
  const lk = useCell(link);
  const ms = useCell(methods);
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<Q<T>["error"]>(null);
  const [loading, setLoading] = useState(false);
  const pkey = JSON.stringify(params);
  const gen = useRef(0);
  const known = ms !== null;
  const missing = known && !ms!.has(method);

  const run = useCallback(async () => {
    if (!enabled || !lk.connected || missing) return;
    const g = ++gen.current;
    setLoading(true);
    try {
      const r = (await call(method, JSON.parse(pkey))) as T;
      if (g === gen.current) { setData(r); setError(null); }
    } catch (e) {
      if (g === gen.current) setError({ code: errCode(e), message: errMsg(e) });
    } finally {
      if (g === gen.current) setLoading(false);
    }
  }, [method, pkey, enabled, lk.connected, missing]); // eslint-disable-line

  useEffect(() => { run(); }, [run, ...deps]); // eslint-disable-line
  useEffect(() => {
    if (!refreshMs || !enabled) return;
    const t = setInterval(run, refreshMs);
    return () => clearInterval(t);
  }, [run, refreshMs, enabled]);

  const offline = missing || error?.code === "E_NO_METHOD";
  return { data, error, loading, offline, reload: run, set: setData };
}

/** Does the daemon have all of these methods? null while unknown. */
export function useHas(...names: string[]): boolean | null {
  const ms = useCell(methods);
  if (!ms) return null;
  return names.every((n) => ms.has(n));
}

/** One config namespace: its value (kept fresh by config.changed) and a writer that sends only the patch. */
export function useConfig<T extends object = Record<string, unknown>>(ns: string) {
  const q = useRpc<T>("sys.config.get", { ns });
  const [error, setError] = useState<string | null>(null);
  const { set, reload } = q;
  useEffect(() => on("config.changed", (c) => { if (c.ns === ns) set(c.value as T); }), [ns, set]);
  const patch = useCallback(async (p: Partial<T>) => {
    setError(null);
    try { set((await call("sys.config.set", { ns, patch: p as Record<string, unknown> })) as T); return true; }
    catch (e) { setError(errMsg(e)); reload(); return false; }
  }, [ns, set, reload]);
  return { value: q.data, patch, error, offline: q.offline };
}
