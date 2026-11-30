/**
 * image.js — a coin's picture, fetched or handed in, checked before it is kept.
 *
 *   fetchImage(url)        https only; every hop (redirects included) must resolve
 *                          to public addresses, checked again at connect time by
 *                          the socket's own lookup so a DNS answer cannot change
 *                          in between; ≤ 5 MB, read as a stream and cut off past
 *                          the cap; content type and magic bytes must agree on
 *                          PNG, JPEG, GIF or WebP; a timeout for the whole fetch.
 *   checkBytes(buf, mime)  the same content checks for bytes the owner hands in.
 *
 * Nothing here listens. The transport and the resolver are injectable for tests.
 */
import https from "node:https";
import dns from "node:dns";
import net from "node:net";

export const FETCH_MAX = 5 * 1024 * 1024;
export const UPLOAD_MAX = 2 * 1024 * 1024; // what cook.draft.image accepts (contract), also the market data source's cap for --image
export const MAX_REDIRECTS = 3;
export const TIMEOUT_MS = 10_000;

export const EXT = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

/** What the bytes are, from their first bytes alone. */
export function sniff(b) {
  if (!b || b.length < 12) return null;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return "image/gif";
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  return null;
}

const normMime = (m) => { const t = String(m || "").split(";")[0].trim().toLowerCase(); return t === "image/jpg" || t === "image/pjpeg" ? "image/jpeg" : t; };

export class ImageError extends Error { constructor(msg) { super(msg); this.code = "E_BAD_REQUEST"; } }

/** Bytes the owner hands in: size and content checks. → { bytes: Buffer, mime } */
export function checkBytes(bytes, mime, { max = UPLOAD_MAX } = {}) {
  const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  if (!b.length) throw new ImageError("The picture is empty.");
  if (b.length > max) throw new ImageError(`The picture is too large. Use one under ${Math.round(max / 1024 / 1024)} MB.`);
  const real = sniff(b);
  if (!real) throw new ImageError("That file is not a picture Aether can use. Use a PNG, JPEG, GIF or WebP.");
  const said = normMime(mime);
  if (said && said !== real) throw new ImageError("The picture's type does not match its contents.");
  return { bytes: b, mime: real };
}

/** base64 from a call → bytes, with the same checks. */
export function fromBase64(b64, mime) {
  const s = String(b64 || "").replace(/^data:[^,]*,/, "").replace(/\s+/g, "");
  if (!s || !/^[A-Za-z0-9+/]+={0,2}$/.test(s)) throw new ImageError("The picture was not sent as base64.");
  if (s.length > Math.ceil((UPLOAD_MAX * 4) / 3) + 4) throw new ImageError("The picture is too large. Use one under 2 MB.");
  return checkBytes(Buffer.from(s, "base64"), mime);
}

/* ───────────── addresses ───────────── */

const blocked = new net.BlockList();
for (const [a, p] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24],
  ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4], ["255.255.255.255", 32],
]) blocked.addSubnet(a, p, "ipv4");
for (const [a, p] of [
  ["::", 128], ["::1", 128], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 32], ["2001:db8::", 32],
  ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
]) blocked.addSubnet(a, p, "ipv6");

/** True for loopback, private, link-local, carrier-grade NAT, multicast, documentation and other non-public addresses. */
export function isPrivateAddress(ip) {
  const s = String(ip || "").replace(/^\[|\]$/g, "");
  const v = net.isIP(s);
  if (!v) return true;
  if (v === 6) {
    const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(s); // IPv4-mapped
    if (m) return isPrivateAddress(m[1]);
    return blocked.check(s, "ipv6");
  }
  return blocked.check(s, "ipv4");
}

/** dns.lookup that refuses private answers. Works for both the single and the `all: true` form net.connect uses. */
export function safeLookup(lookup = dns.lookup) {
  return function (hostname, options, cb) {
    if (typeof options === "function") { cb = options; options = {}; }
    const opts = typeof options === "number" ? { family: options } : { ...(options || {}) };
    lookup(hostname, { ...opts, all: true }, (err, addrs) => {
      if (err) return cb(err);
      const list = (Array.isArray(addrs) ? addrs : [{ address: addrs, family: net.isIP(addrs) }]).filter((a) => a && a.address);
      if (!list.length) return cb(Object.assign(new Error("no address"), { code: "ENOTFOUND" }));
      if (list.some((a) => isPrivateAddress(a.address))) return cb(Object.assign(new Error("private address"), { code: "E_PRIVATE" }));
      if (opts.all) return cb(null, list.map((a) => ({ address: a.address, family: a.family || net.isIP(a.address) })));
      return cb(null, list[0].address, list[0].family || net.isIP(list[0].address));
    });
  };
}

/** Resolve a host and refuse it when any answer is private. Literal IPs are checked directly. */
async function checkHost(host, lookup) {
  const h = host.replace(/^\[|\]$/g, "");
  if (net.isIP(h)) { if (isPrivateAddress(h)) throw new ImageError("That picture address points inside a private network."); return; }
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal|.*\.home\.arpa)$/i.test(h)) throw new ImageError("That picture address points inside a private network.");
  await new Promise((resolve, reject) => safeLookup(lookup)(h, { all: true }, (err) => {
    if (err?.code === "E_PRIVATE") return reject(new ImageError("That picture address points inside a private network."));
    if (err) return reject(new ImageError("The picture's address could not be found."));
    resolve();
  }));
}

/** Default transport: node:https with the safe lookup on the socket. → { status, headers, body: AsyncIterable<Buffer>, destroy() } */
function httpsGet(url, { lookup, signal, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { lookup: safeLookup(lookup), signal, timeout: timeoutMs, headers: { "user-agent": "Aether/1 (coin image fetch)", accept: "image/png,image/jpeg,image/gif,image/webp" } }, (res) => {
      resolve({ status: res.statusCode, headers: res.headers, body: res, destroy: () => res.destroy() });
    });
    req.on("timeout", () => req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
    req.on("error", reject);
  });
}

/**
 * Fetch a picture. → { bytes: Buffer, mime, url } (url = the final address after redirects).
 * Throws ImageError with a plain sentence.
 */
export async function fetchImage(url, { get = httpsGet, lookup = dns.lookup, max = FETCH_MAX, timeoutMs = TIMEOUT_MS } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    let current = String(url || "");
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      let u;
      try { u = new URL(current); } catch { throw new ImageError("That picture address is not a web address."); }
      if (u.protocol !== "https:") throw new ImageError("Pictures are only fetched over https.");
      if (u.username || u.password) throw new ImageError("That picture address carries a login, which is not allowed.");
      if (u.port && u.port !== "443") throw new ImageError("Pictures are only fetched from the normal https port.");
      await checkHost(u.hostname, lookup);
      let res;
      try { res = await get(u.href, { lookup, signal: ctl.signal, timeoutMs }); } catch (e) {
        if (e instanceof ImageError) throw e;
        if (e?.code === "E_PRIVATE" || e?.cause?.code === "E_PRIVATE") throw new ImageError("That picture address points inside a private network.");
        if (ctl.signal.aborted || e?.code === "ETIMEDOUT" || e?.name === "AbortError") throw new ImageError("The picture took too long to download.");
        throw new ImageError("The picture could not be downloaded.");
      }
      const status = Number(res.status);
      if (status >= 300 && status < 400) {
        res.destroy?.();
        const loc = res.headers?.location;
        if (!loc) throw new ImageError("The picture's address redirected nowhere.");
        current = new URL(String(loc), u).href;
        continue;
      }
      if (status !== 200) { res.destroy?.(); throw new ImageError(`The picture could not be downloaded (the site answered ${status}).`); }
      const said = normMime(res.headers?.["content-type"]);
      if (!EXT[said]) { res.destroy?.(); throw new ImageError("That address does not serve a PNG, JPEG, GIF or WebP picture."); }
      const len = Number(res.headers?.["content-length"]);
      if (Number.isFinite(len) && len > max) { res.destroy?.(); throw new ImageError(`The picture is too large. Use one under ${Math.round(max / 1024 / 1024)} MB.`); }
      const parts = []; let total = 0;
      try {
        for await (const chunk of res.body) {
          const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += b.length;
          if (total > max) { res.destroy?.(); throw new ImageError(`The picture is too large. Use one under ${Math.round(max / 1024 / 1024)} MB.`); }
          parts.push(b);
        }
      } catch (e) {
        if (e instanceof ImageError) throw e;
        if (ctl.signal.aborted) throw new ImageError("The picture took too long to download.");
        throw new ImageError("The picture could not be downloaded.");
      }
      const { bytes, mime } = checkBytes(Buffer.concat(parts), said, { max });
      return { bytes, mime, url: u.href };
    }
    throw new ImageError("The picture's address redirected too many times.");
  } finally { clearTimeout(timer); }
}
