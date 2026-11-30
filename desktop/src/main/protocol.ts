/**
 * protocol.ts — the private trencher:// scheme. The UI is served from the built
 * files on disk under trencher://app/…; there is no server and no port. Token
 * images go through trencher://app/img?u=<https url>: https only, image types only,
 * size-capped, no SVG, cached in memory.
 */
import { readFile } from "node:fs/promises";
import { join, normalize, sep, extname } from "node:path";
import { isIP } from "node:net";

export const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self' data: blob:",
  "connect-src 'none'",
  "media-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "child-src 'none'",
  "worker-src 'none'",
  "manifest-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
};

const IMG_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);
const IMG_MAX = 1_500_000;
const imgCache = new Map<string, { body: Uint8Array; type: string } | null>();

const base = (status: number, type = "text/plain; charset=utf-8") => ({
  status,
  headers: {
    "content-type": type,
    "content-security-policy": CSP,
    "x-content-type-options": "nosniff",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    "referrer-policy": "no-referrer",
    "cache-control": "no-store",
  },
});

function blockedHost(host: string) {
  const h = host.toLowerCase();
  return !h || isIP(h.replace(/^\[|\]$/g, "")) !== 0 || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || !h.includes(".");
}

async function image(u: URL): Promise<Response> {
  const raw = u.searchParams.get("u") || "";
  let target: URL;
  try { target = new URL(raw); } catch { return new Response("bad url", base(400)); }
  if (target.protocol !== "https:" || target.username || target.password || blockedHost(target.hostname)) return new Response("refused", base(403));
  const key = target.href;
  if (imgCache.has(key)) {
    const hit = imgCache.get(key);
    return hit ? new Response(hit.body as BodyInit, base(200, hit.type)) : new Response("refused", base(404));
  }
  const remember = (v: { body: Uint8Array; type: string } | null) => {
    imgCache.set(key, v);
    if (imgCache.size > 300) imgCache.delete(imgCache.keys().next().value as string);
  };
  try {
    // Node's own fetch (not the Chromium session, whose filter blocks everything but trencher://).
    const res = await fetch(target, { redirect: "follow", signal: AbortSignal.timeout(6000), headers: { accept: "image/*" } });
    const final = new URL(res.url || target.href);
    const type = String(res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    const len = Number(res.headers.get("content-length") || 0);
    if (!res.ok || final.protocol !== "https:" || blockedHost(final.hostname) || !IMG_TYPES.has(type) || len > IMG_MAX || !res.body) {
      remember(null);
      return new Response("refused", base(404));
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > IMG_MAX) { reader.cancel().catch(() => {}); remember(null); return new Response("too large", base(413)); }
      chunks.push(value);
    }
    const body = new Uint8Array(size);
    let o = 0;
    for (const c of chunks) { body.set(c, o); o += c.byteLength; }
    remember({ body, type });
    return new Response(body as BodyInit, base(200, type));
  } catch {
    remember(null);
    return new Response("unavailable", base(502));
  }
}

export function makeHandler(rendererDir: string) {
  const rootDir = normalize(rendererDir) + sep;
  return async (req: Request): Promise<Response> => {
    let u: URL;
    try { u = new URL(req.url); } catch { return new Response("bad", base(400)); }
    if (u.host !== "app" || req.method !== "GET") return new Response("not found", base(404));
    if (u.pathname === "/img") return image(u);
    let p = decodeURIComponent(u.pathname);
    if (p === "/" || p === "") p = "/index.html";
    const file = normalize(join(rootDir, p));
    if (!file.startsWith(rootDir)) return new Response("not found", base(404));
    const type = MIME[extname(file).toLowerCase()];
    if (!type) return new Response("not found", base(404));
    try {
      const body = await readFile(file);
      return new Response(body as unknown as BodyInit, base(200, type));
    } catch {
      return new Response("not found", base(404));
    }
  };
}
