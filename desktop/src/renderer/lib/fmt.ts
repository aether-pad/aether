/** fmt.ts — number and time formatting. Missing data is a dash, never a fake zero. */
export const DASH = "—";
const ok = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

export const sol = (x?: number, d = 3) => (ok(x) ? x.toFixed(d) : DASH);
export const ssol = (x?: number, d = 3) => (ok(x) ? (x > 0 ? "+" : x < 0 ? "−" : "") + Math.abs(x).toFixed(d) : DASH);
export const pct = (x?: number, d = 1) => (ok(x) ? x.toFixed(d) + "%" : DASH);
export const spct = (x?: number, d = 1) => (ok(x) ? (x > 0 ? "+" : x < 0 ? "−" : "") + Math.abs(x).toFixed(d) + "%" : DASH);
export const int = (x?: number) => (ok(x) ? Math.round(x).toLocaleString("en-US") : DASH);
export const usd = (x?: number, d = 0) => (ok(x) ? "$" + x.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }) : DASH);
export const kusd = (x?: number) => {
  if (!ok(x)) return DASH;
  const a = Math.abs(x);
  if (a >= 1e6) return "$" + (x / 1e6).toFixed(2) + "M";
  if (a >= 1e3) return "$" + (x / 1e3).toFixed(a >= 1e5 ? 0 : 1) + "k";
  return "$" + x.toFixed(0);
};
export const compact = (x?: number, d = 1) => {
  if (!ok(x)) return DASH;
  const a = Math.abs(x);
  if (a >= 1e6) return (x / 1e6).toFixed(d) + "M";
  if (a >= 1e3) return (x / 1e3).toFixed(d) + "k";
  return a >= 100 ? x.toFixed(0) : a >= 10 ? x.toFixed(1) : x.toFixed(2);
};
export const mult = (x?: number) => (ok(x) ? x.toFixed(2) + "×" : DASH);
export const price = (x?: number) => {
  if (!ok(x)) return DASH;
  if (x === 0) return "0";
  const e = Math.floor(Math.log10(Math.abs(x)));
  return e < -4 ? (x / 10 ** e).toFixed(2) + "e" + e : x.toPrecision(3);
};

export function age(sec?: number) {
  if (!ok(sec)) return DASH;
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return s + "s";
  if (s < 3600) return Math.floor(s / 60) + "m" + (s < 600 ? String(s % 60).padStart(2, "0") : "");
  if (s < 86400) return Math.floor(s / 3600) + "h" + String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  return Math.floor(s / 86400) + "d";
}
export const ago = (at?: number, now = Date.now()) => (ok(at) ? age((now - at) / 1000) : DASH);
export const clock = (at?: number) => (ok(at) ? new Date(at).toLocaleTimeString("en-GB", { hour12: false }) : DASH);
export const hhmm = (at?: number) => (ok(at) ? new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false }) : DASH);
export const date = (at?: number) => (ok(at) ? new Date(at).toLocaleDateString("en-GB", { day: "2-digit", month: "short" }) : DASH);
export const countdown = (ms: number) => { const s = Math.max(0, Math.ceil(ms / 1000)); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); };
export const short = (a?: string, n = 4) => (a ? (a.length > n * 2 + 1 ? a.slice(0, n) + "…" + a.slice(-n) : a) : DASH);
export const tone = (x?: number) => (!ok(x) ? "" : x > 0 ? "pos" : x < 0 ? "neg" : "");
