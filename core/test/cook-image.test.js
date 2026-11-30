/**
 * The coin picture fetch: https only, public addresses only (redirects too, and
 * at connect time), a size cap, real image bytes. The transport and DNS are
 * fakes; nothing goes on the network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchImage, isPrivateAddress, safeLookup, sniff, checkBytes, fromBase64, FETCH_MAX } from "../src/cook/image.js";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 1)]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 2)]);
const HTML = Buffer.from("<html><body>not an image</body></html>".padEnd(200, " "));

/** Fake DNS: public.example → 93.184.216.34, inside.example → 10.0.0.5, both.example → one of each. */
const DNS = { "pbs.twimg.com": ["151.101.0.0"], "public.example": ["93.184.216.34"], "inside.example": ["10.0.0.5"], "both.example": ["93.184.216.34", "192.168.1.9"], "v6.example": ["::1"], "mapped.example": ["::ffff:127.0.0.1"] };
const lookup = (host, opts, cb) => { const a = DNS[host]; if (!a) return cb(Object.assign(new Error("nx"), { code: "ENOTFOUND" })); cb(null, a.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }))); };

/** Fake transport: a table of url → response. Records every URL it was asked for. */
function transport(table) {
  const asked = [];
  const get = async (url, { lookup: lk }) => {
    asked.push(url);
    // like the real one: the socket's lookup runs and refuses private answers
    await new Promise((res, rej) => safeLookup(lk)(new URL(url).hostname, { all: true }, (e) => (e ? rej(e) : res())));
    const r = table[url];
    if (!r) return { status: 404, headers: {}, body: [], destroy() {} };
    const chunks = r.body ? (Array.isArray(r.body) ? r.body : [r.body]) : [];
    return { status: r.status ?? 200, headers: r.headers || {}, body: (async function* () { for (const c of chunks) yield c; })(), destroy() {} };
  };
  return { get, asked };
}

test("a public https PNG is fetched and checked", async () => {
  const t = transport({ "https://pbs.twimg.com/media/a.png": { headers: { "content-type": "image/png", "content-length": String(PNG.length) }, body: PNG } });
  const r = await fetchImage("https://pbs.twimg.com/media/a.png", { get: t.get, lookup });
  assert.equal(r.mime, "image/png"); assert.equal(r.bytes.length, PNG.length);
});

test("refuses http, logins, odd ports and non-URLs before asking anyone", async () => {
  const t = transport({});
  for (const [u, re] of [["http://pbs.twimg.com/a.png", /https/], ["https://u:p@public.example/a.png", /login/], ["https://public.example:8443/a.png", /port/], ["file:///etc/passwd", /https/], ["not a url", /web address/]]) {
    await assert.rejects(fetchImage(u, { get: t.get, lookup }), re, u);
  }
  assert.equal(t.asked.length, 0);
});

test("refuses private, loopback and link-local addresses, by name or by number", async () => {
  const t = transport({});
  for (const u of ["https://127.0.0.1/a.png", "https://[::1]/a.png", "https://10.1.2.3/a.png", "https://169.254.169.254/latest/meta-data", "https://100.64.0.1/a.png", "https://localhost/a.png",
    "https://inside.example/a.png", "https://both.example/a.png", "https://v6.example/a.png", "https://mapped.example/a.png", "https://[::ffff:192.168.0.1]/a.png"]) {
    await assert.rejects(fetchImage(u, { get: t.get, lookup }), /private network/, u);
  }
  assert.equal(t.asked.length, 0);
  assert.equal(isPrivateAddress("93.184.216.34"), false);
  assert.equal(isPrivateAddress("2606:4700::1111"), false);
  for (const ip of ["0.0.0.0", "172.16.5.4", "192.168.0.1", "fe80::1", "fc00::1", "::", "224.0.0.1", "garbage"]) assert.equal(isPrivateAddress(ip), true, ip);
});

test("refuses a redirect to a private address, and too many redirects", async () => {
  const t = transport({
    "https://public.example/a.png": { status: 302, headers: { location: "https://inside.example/secret.png" } },
    "https://public.example/b.png": { status: 301, headers: { location: "http://public.example/b.png" } },
    "https://public.example/c.png": { status: 302, headers: { location: "/c.png" } },
  });
  await assert.rejects(fetchImage("https://public.example/a.png", { get: t.get, lookup }), /private network/);
  assert.deepEqual(t.asked, ["https://public.example/a.png"], "the private hop was never requested");
  await assert.rejects(fetchImage("https://public.example/b.png", { get: t.get, lookup }), /https/);
  await assert.rejects(fetchImage("https://public.example/c.png", { get: t.get, lookup }), /too many times/);
});

test("the socket's own lookup refuses a name that turns private after the first check", async () => {
  let n = 0;
  const flip = (host, opts, cb) => { n++; cb(null, [{ address: n === 1 ? "93.184.216.34" : "127.0.0.1", family: 4 }]); };
  const t = transport({ "https://public.example/a.png": { headers: { "content-type": "image/png" }, body: PNG } });
  await assert.rejects(fetchImage("https://public.example/a.png", { get: t.get, lookup: flip }), /private network/);
});

test("refuses oversized bodies, with or without a length header", async () => {
  const big = Buffer.concat([PNG, Buffer.alloc(FETCH_MAX)]);
  const t = transport({
    "https://public.example/declared.png": { headers: { "content-type": "image/png", "content-length": String(big.length) }, body: big },
    "https://public.example/streamed.png": { headers: { "content-type": "image/png" }, body: [PNG, Buffer.alloc(3 * 1024 * 1024), Buffer.alloc(3 * 1024 * 1024)] },
  });
  await assert.rejects(fetchImage("https://public.example/declared.png", { get: t.get, lookup }), /too large/);
  await assert.rejects(fetchImage("https://public.example/streamed.png", { get: t.get, lookup }), /too large/);
});

test("refuses what is not an image: wrong type, wrong bytes, a mismatch", async () => {
  const t = transport({
    "https://public.example/page": { headers: { "content-type": "text/html" }, body: HTML },
    "https://public.example/fake.png": { headers: { "content-type": "image/png" }, body: HTML },
    "https://public.example/svg": { headers: { "content-type": "image/svg+xml" }, body: Buffer.from("<svg/>") },
    "https://public.example/liar.png": { headers: { "content-type": "image/png" }, body: JPG },
  });
  await assert.rejects(fetchImage("https://public.example/page", { get: t.get, lookup }), /PNG, JPEG, GIF or WebP/);
  await assert.rejects(fetchImage("https://public.example/fake.png", { get: t.get, lookup }), /not a picture/);
  await assert.rejects(fetchImage("https://public.example/svg", { get: t.get, lookup }), /PNG, JPEG, GIF or WebP/);
  await assert.rejects(fetchImage("https://public.example/liar.png", { get: t.get, lookup }), /does not match/);
});

test("a slow server times out", async () => {
  const get = (url, { signal }) => new Promise((res, rej) => signal.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" }))));
  await assert.rejects(fetchImage("https://public.example/slow.png", { get, lookup, timeoutMs: 50 }), /too long/);
});

test("bytes handed in get the same checks", () => {
  assert.equal(sniff(PNG), "image/png"); assert.equal(sniff(JPG), "image/jpeg"); assert.equal(sniff(HTML), null);
  assert.equal(sniff(Buffer.from("GIF89a" + "x".repeat(20))), "image/gif");
  assert.equal(sniff(Buffer.from("RIFF0000WEBPVP8 ")), "image/webp");
  assert.equal(checkBytes(JPG, "image/jpg").mime, "image/jpeg");
  assert.throws(() => checkBytes(HTML, "image/png"), /not a picture/);
  assert.throws(() => checkBytes(Buffer.alloc(0)), /empty/);
  assert.throws(() => checkBytes(Buffer.concat([PNG, Buffer.alloc(3 * 1024 * 1024)])), /too large/);
  assert.equal(fromBase64(PNG.toString("base64"), "image/png").bytes.length, PNG.length);
  assert.equal(fromBase64("data:image/png;base64," + PNG.toString("base64")).mime, "image/png");
  assert.throws(() => fromBase64("$$$"), /base64/);
});
