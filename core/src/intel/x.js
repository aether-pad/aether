/**
 * x.js — X (Twitter) through the official API v2 with the owner's bearer token.
 *
 *   account(handle)        who is this: age, followers, which notable accounts follow it, a 0–100 score
 *   mentions(query, sec)   recent posts for a ticker, a mint or a phrase
 *   watches                handles / queries / lists polled on a timer; new posts → x.post events
 *
 * Everything returns null or [] without a key. Requests are counted per UTC
 * day and capped (config x.dailyBudget) so a watch list can never burn a plan.
 * A 429 pauses all calls until the reset time X gives.
 *
 * A second source works with the xAI key (Grok's live X search, Responses API,
 * tool x_search). Config x.source: auto (X API when x_bearer is set, else xAI
 * when xai is set), api, xai. xAI bills per post fetched, so it polls gently:
 * one call per tick for all handle watches (up to 20 handles), one per keyword
 * watch, a ten minute tick, and a daily cap on calls. Nothing is called when no
 * watch is on. What the model returns is untrusted: every field is checked and a
 * post counts only when its status link is among the citations xAI reports.
 */
import { randomUUID } from "node:crypto";

const API = "https://api.x.com/2";
const B58 = /\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g;
const CASHTAG = /\$[A-Za-z][A-Za-z0-9]{1,14}\b/g;
const HANDLE = /^[A-Za-z0-9_]{1,15}$/;
const XAI = "https://api.x.ai/v1/responses";
const TEXT_MAX = 1500;

export const X_DEFAULTS = {
  pollSec: 90, // watch poll interval
  dailyBudget: 600, // max API requests per UTC day
  notable: [], // handles whose follows matter, e.g. ["blknoiz06", "frankdegods"]; their following lists are cached
  notableRefreshHours: 12,
  accountTtlMin: 360,
  source: "auto", // auto | api | xai
  xaiModel: "grok-4.7",
  xaiPollSec: 600, // xAI watch poll interval (never below 300)
  xaiDailyCalls: 48, // max xAI searches per UTC day (each can fetch up to xaiMaxPosts posts at $5 per 1000)
  xaiMaxPosts: 15, // asked of the model per search, and the most kept
  xaiRequireCitations: true, // keep a post only when xAI cites its status link
};

/* ───────────── what comes back from outside is checked here ───────────── */

const SKIP_LINK_HOSTS = /(^|\.)(t\.co|x\.com|twitter\.com)$/i;
const IMAGE_HOST = /(^|\.)twimg\.com$/i;
const httpsUrl = (u, max = 400) => {
  try {
    const url = new URL(String(u));
    if (url.protocol !== "https:" || url.username || url.password || !url.hostname.includes(".") || String(u).length > max) return null;
    return url;
  } catch { return null; }
};
/** Outside links in a post: https, not t.co, not x.com / twitter.com. */
export function cleanLinks(list, max = 5) {
  const out = [];
  for (const u of Array.isArray(list) ? list : []) {
    const url = httpsUrl(u);
    if (!url || SKIP_LINK_HOSTS.test(url.hostname)) continue;
    const s = url.href;
    if (!out.includes(s)) out.push(s);
    if (out.length >= max) break;
  }
  return out;
}
/** Picture URLs of a post: https on twimg.com only. */
export function cleanMedia(list, max = 4) {
  const out = [];
  for (const u of Array.isArray(list) ? list : []) {
    const url = httpsUrl(u);
    if (!url || !IMAGE_HOST.test(url.hostname)) continue;
    if (!out.includes(url.href)) out.push(url.href);
    if (out.length >= max) break;
  }
  return out;
}
const cleanText = (t) => String(t ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, TEXT_MAX);
const count = (n) => (Number.isFinite(Number(n)) && Number(n) >= 0 && Number(n) < 1e10 ? Math.floor(Number(n)) : undefined);
const statusIds = (urls) => {
  const ids = new Set();
  for (const u of urls) {
    const url = httpsUrl(u, 600);
    const m = url && /^(www\.|mobile\.)?(x|twitter)\.com$/i.test(url.hostname) && url.pathname.match(/\/status(?:es)?\/(\d{1,25})(?:\/|$)/);
    if (m) ids.add(m[1]);
  }
  return ids;
};

/**
 * Turn the model's answer into posts. Anything that does not parse is dropped.
 * `cited` is the set of status ids xAI reported as sources (null: not required).
 */
export function parseXaiPosts(raw, { cited = null, now = Date.now(), maxAgeMs = 24 * 3_600_000, watch, max = 15 } = {}) {
  let list = raw;
  if (typeof raw === "string") { try { list = JSON.parse(raw); } catch { return []; } }
  list = Array.isArray(list) ? list : Array.isArray(list?.posts) ? list.posts : [];
  const out = [], seen = new Set();
  for (const r of list.slice(0, 60)) {
    if (!r || typeof r !== "object") continue;
    const id = String(r.id ?? "");
    const handle = String(r.handle ?? "").replace(/^@/, "");
    if (!/^\d{1,25}$/.test(id) || !HANDLE.test(handle) || seen.has(id)) continue;
    if (cited && !cited.has(id)) continue;
    const text = cleanText(r.text);
    if (!text) continue;
    const at = Date.parse(r.created_at);
    if (!Number.isFinite(at) || at > now + 5 * 60_000 || now - at > maxAgeMs) continue;
    seen.add(id);
    const name = typeof r.name === "string" ? cleanText(r.name).slice(0, 60) : "";
    const likes = count(r.likes), reposts = count(r.reposts);
    const links = cleanLinks(r.links), media = cleanMedia(r.media);
    out.push({
      id, at, handle, ...(name ? { name } : {}), text, url: `https://x.com/${handle}/status/${id}`,
      ...(likes !== undefined ? { likes } : {}), ...(reposts !== undefined ? { reposts } : {}),
      mints: extractMints(text + " " + links.join(" ")), cashtags: extractCashtags(text),
      ...(watch ? { watch } : {}), media, links, source: "xai",
    });
    if (out.length >= max) break;
  }
  return out;
}

const XAI_SCHEMA = {
  type: "object", additionalProperties: false, required: ["posts"],
  properties: { posts: { type: "array", items: {
    type: "object", additionalProperties: false,
    required: ["id", "handle", "name", "text", "created_at", "likes", "reposts", "media", "links"],
    properties: {
      id: { type: "string" }, handle: { type: "string" }, name: { type: "string" }, text: { type: "string" },
      created_at: { type: "string" }, likes: { type: "integer" }, reposts: { type: "integer" },
      media: { type: "array", items: { type: "string" } }, links: { type: "array", items: { type: "string" } },
    } } } },
};

export const extractMints = (text) => [...new Set((String(text || "").match(B58) || []).filter((m) => m.length >= 43 || m.endsWith("pump")))].slice(0, 6);
export const extractCashtags = (text) => [...new Set((String(text || "").match(CASHTAG) || []).map((c) => c.toUpperCase()))].slice(0, 10);

/** 0–100: older, larger, followed by notable accounts. A fresh, tiny, unfollowed account scores near 0. */
export function accountScore({ created, followers = 0, notable = 0, now = Date.now() }) {
  const ageDays = created ? Math.max(0, (now - created) / 86_400_000) : 0;
  const age = Math.min(1, ageDays / 365) * 25;
  const size = Math.min(1, Math.log10(1 + followers) / 5) * 35; // 100k followers → full
  const social = Math.min(1, notable / 3) * 40;
  return Math.round(age + size + social);
}

export function createX({ db, bus, config, keys, log, think, fetchFn = globalThis.fetch }) {
  config.define("x", X_DEFAULTS);
  db.migrate("intel.x", [
    "CREATE TABLE x_watches (id TEXT PRIMARY KEY, kind TEXT NOT NULL, value TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, since_id TEXT, created_at INTEGER NOT NULL, UNIQUE (kind, value))",
    "CREATE TABLE x_posts (id TEXT PRIMARY KEY, at INTEGER NOT NULL, handle TEXT NOT NULL, name TEXT, text TEXT NOT NULL, url TEXT, likes INTEGER, reposts INTEGER, followers INTEGER, mints TEXT NOT NULL, cashtags TEXT NOT NULL, watch TEXT)",
    "CREATE INDEX x_posts_at ON x_posts (at DESC)",
    "CREATE TABLE x_accounts (handle TEXT PRIMARY KEY, user_id TEXT, json TEXT NOT NULL, at INTEGER NOT NULL)",
    "CREATE TABLE x_following (notable TEXT NOT NULL, target_id TEXT NOT NULL, PRIMARY KEY (notable, target_id))",
    "CREATE TABLE x_following_meta (notable TEXT PRIMARY KEY, user_id TEXT, at INTEGER NOT NULL, count INTEGER NOT NULL)",
    "CREATE TABLE x_usage (day TEXT PRIMARY KEY, n INTEGER NOT NULL)",
    "ALTER TABLE x_posts ADD COLUMN media TEXT",
    "ALTER TABLE x_posts ADD COLUMN links TEXT",
    "ALTER TABLE x_posts ADD COLUMN source TEXT",
  ]);

  let lastError = null, lastOkAt = 0, pausedUntil = 0, timer = null, polling = false;
  const searchCache = new Map(); // query → { at, value }

  const day = () => new Date().toISOString().slice(0, 10);
  const requestsToday = () => db.get("SELECT n FROM x_usage WHERE day = ?", day())?.n || 0;
  const xaiToday = () => db.get("SELECT n FROM x_usage WHERE day = ?", "xai:" + day())?.n || 0;
  let xaiPausedUntil = 0, lastXaiAt = 0, lastSource = null;

  /** Which source reads posts now: "x" (the API), "xai", or null (no usable key). */
  async function source() {
    const want = config.get("x").source;
    const [b, g] = await Promise.all([keys.hasKey("x_bearer"), keys.hasKey("xai")]);
    if (want === "api") return b ? "x" : null;
    if (want === "xai") return g ? "xai" : null;
    return b ? "x" : g ? "xai" : null;
  }
  const available = async () => (lastSource = await source()) !== null;

  /** GET a v2 endpoint. Returns parsed JSON, or null (no key, over budget, paused, error). */
  async function get(path, params = {}) {
    const token = await keys.getKey("x_bearer");
    if (!token) return null;
    if (Date.now() < pausedUntil) return null;
    if (requestsToday() >= (Number(config.get("x").dailyBudget) || 600)) { lastError = "daily request budget reached"; return null; }
    const url = new URL(API + path);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    db.run("INSERT INTO x_usage (day, n) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET n = n + 1", day());
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 12_000);
    try {
      const res = await fetchFn(url, { headers: { authorization: `Bearer ${token}` }, signal: ctl.signal });
      if (res.status === 429) {
        const reset = Number(res.headers?.get?.("x-rate-limit-reset")) * 1000;
        pausedUntil = Number.isFinite(reset) && reset > Date.now() ? Math.min(reset, Date.now() + 16 * 60_000) : Date.now() + 5 * 60_000;
        lastError = "rate limited by X"; return null;
      }
      if (!res.ok) { lastError = res.status === 401 ? "X rejected the token (401)" : res.status === 403 ? "this X plan does not include that endpoint (403)" : `X answered ${res.status}`; return null; }
      lastError = null; lastOkAt = Date.now();
      return await res.json();
    } catch (e) { lastError = e?.name === "AbortError" ? "X timed out" : "could not reach X"; return null; } finally { clearTimeout(t); }
  }

  const toPost = (tw, users, watch, mediaMap = new Map()) => {
    const u = users.get(tw.author_id) || {};
    const handle = u.username || "unknown";
    return {
      id: String(tw.id), at: Date.parse(tw.created_at) || Date.now(), handle, ...(u.name ? { name: u.name } : {}),
      text: String(tw.text || ""), url: `https://x.com/${handle}/status/${tw.id}`,
      likes: tw.public_metrics?.like_count, reposts: tw.public_metrics?.retweet_count, followers: u.public_metrics?.followers_count,
      mints: extractMints(tw.text + " " + (tw.entities?.urls || []).map((x) => x.expanded_url || "").join(" ")), cashtags: extractCashtags(tw.text),
      ...(watch ? { watch } : {}),
      media: cleanMedia((tw.attachments?.media_keys || []).map((k) => { const m = mediaMap.get(k); return m ? (m.type === "photo" ? m.url : m.preview_image_url || m.url) : null; })),
      links: cleanLinks((tw.entities?.urls || []).map((x) => x.expanded_url || x.unwound_url)),
      source: "x",
    };
  };
  const parseList = (j) => { try { const v = JSON.parse(j); return Array.isArray(v) ? v : []; } catch { return []; } };
  const rowToPost = (r) => ({ id: r.id, at: r.at, handle: r.handle, ...(r.name ? { name: r.name } : {}), text: r.text, ...(r.url ? { url: r.url } : {}), ...(r.likes != null ? { likes: r.likes } : {}), ...(r.reposts != null ? { reposts: r.reposts } : {}), ...(r.followers != null ? { followers: r.followers } : {}), mints: JSON.parse(r.mints), cashtags: JSON.parse(r.cashtags), ...(r.watch ? { watch: r.watch } : {}), ...(r.media ? { media: parseList(r.media) } : {}), ...(r.links ? { links: parseList(r.links) } : {}), ...(r.source ? { source: r.source } : {}) });

  async function search(query, { sinceId, startTime, max = 20, watch } = {}) {
    const j = await get("/tweets/search/recent", {
      query, max_results: Math.max(10, Math.min(100, max)), since_id: sinceId, start_time: sinceId ? undefined : startTime,
      "tweet.fields": "created_at,public_metrics,author_id,entities,attachments", expansions: "author_id,attachments.media_keys", "user.fields": "username,name,public_metrics,created_at", "media.fields": "type,url,preview_image_url",
    });
    if (!j) return null;
    const users = new Map((j.includes?.users || []).map((u) => [u.id, u]));
    const mediaMap = new Map((j.includes?.media || []).map((m) => [m.media_key, m]));
    return { posts: (j.data || []).map((tw) => toPost(tw, users, watch, mediaMap)), newestId: j.meta?.newest_id, count: j.meta?.result_count ?? (j.data || []).length };
  }

  /** One xAI live search of X. `handles` (max 20) or `query`. → { posts } | null (no key, over the daily cap, paused, error) */
  async function xaiSearch({ handles, query, watch, sinceMs = 6 * 3_600_000 }) {
    const key = await keys.getKey("xai");
    if (!key) return null;
    const cfg = config.get("x");
    if (Date.now() < xaiPausedUntil) return null;
    if (xaiToday() >= (Number(cfg.xaiDailyCalls) || 48)) { lastError = "daily xAI search cap reached"; return null; }
    const maxPosts = Math.max(1, Math.min(30, Number(cfg.xaiMaxPosts) || 15));
    const tool = { type: "x_search", from_date: new Date(Date.now() - sinceMs).toISOString().slice(0, 10), enable_image_understanding: false, enable_video_understanding: false };
    if (handles?.length) tool.allowed_x_handles = handles.filter((h) => HANDLE.test(h)).slice(0, 20);
    const what = handles?.length ? `the most recent posts (not replies, not reposts) from these accounts: ${tool.allowed_x_handles.join(", ")}` : `the most recent posts (not reposts) matching this search: ${JSON.stringify(String(query).slice(0, 300))}`;
    const body = {
      model: String(cfg.xaiModel || "grok-4.7").slice(0, 60),
      input: [{ role: "user", content: `Use x_search to find ${what}. Return at most ${maxPosts} posts from the last ${Math.round(sinceMs / 3_600_000)} hours, newest first. For each post give its numeric id, author handle without @, display name, the exact text, created_at as an ISO 8601 UTC time, like and repost counts (0 if unknown), the https image URLs attached to it (pbs.twimg.com), and the outside links in it fully expanded (never t.co). Never invent a post. If there is none, return an empty list.` }],
      tools: [tool], max_turns: 2,
      text: { format: { type: "json_schema", name: "posts", strict: true, schema: XAI_SCHEMA } },
    };
    db.run("INSERT INTO x_usage (day, n) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET n = n + 1", "xai:" + day());
    lastXaiAt = Date.now();
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 120_000);
    try {
      const res = await fetchFn(XAI, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body), signal: ctl.signal });
      if (res.status === 429) { const ra = Number(res.headers?.get?.("retry-after")); xaiPausedUntil = Date.now() + (Number.isFinite(ra) && ra > 0 ? Math.min(ra, 3600) * 1000 : 10 * 60_000); lastError = "rate limited by xAI"; return null; }
      if (!res.ok) { lastError = res.status === 401 ? "xAI rejected the key (401)" : res.status === 403 ? "this xAI key may not use live X search (403)" : `xAI answered ${res.status}`; return null; }
      const j = await res.json();
      const items = Array.isArray(j?.output) ? j.output : [];
      const parts = items.filter((i) => i?.type === "message").flatMap((i) => (Array.isArray(i.content) ? i.content : [])).filter((c) => c?.type === "output_text");
      const textOut = parts.map((c) => String(c.text ?? "")).join("");
      const urls = [...parts.flatMap((c) => (Array.isArray(c.annotations) ? c.annotations : [])).map((a) => a?.url), ...(Array.isArray(j?.citations) ? j.citations : []).map((c) => (typeof c === "string" ? c : c?.url))].filter((u) => typeof u === "string");
      let parsed = null;
      try { parsed = JSON.parse(textOut); } catch { const m = textOut.match(/\{[\s\S]*\}/); try { parsed = m ? JSON.parse(m[0]) : null; } catch { parsed = null; } }
      if (!parsed) { lastError = "xAI answered, but not in a form Aether can read"; return null; }
      lastError = null; lastOkAt = Date.now();
      const cited = cfg.xaiRequireCitations === false ? null : statusIds(urls);
      return { posts: parseXaiPosts(parsed, { cited, watch, max: maxPosts, maxAgeMs: Math.max(sinceMs, 3_600_000) + 3_600_000 }) };
    } catch (e) { lastError = e?.name === "AbortError" ? "xAI timed out" : "could not reach xAI"; return null; } finally { clearTimeout(t); }
  }

  /** Recent posts matching a ticker, mint or phrase. → { count, posts } | null */
  async function mentions(query, sinceSec = 300) {
    const src = await source();
    if (!src) return null;
    const q = String(query || "").trim().slice(0, 400);
    if (!q) return null;
    const hit = searchCache.get(src + q);
    if (hit && Date.now() - hit.at < (src === "xai" ? 600_000 : 45_000)) return hit.value;
    const r = src === "xai"
      ? await xaiSearch({ query: q, sinceMs: Math.max(60, Math.min(86_400, sinceSec)) * 1000 })
      : await search(`${q} -is:retweet`, { startTime: new Date(Date.now() - Math.max(60, Math.min(7 * 86400, sinceSec)) * 1000).toISOString(), max: 25 });
    if (!r) return null;
    const value = { count: r.count ?? r.posts.length, posts: r.posts };
    searchCache.set(src + q, { at: Date.now(), value });
    if (searchCache.size > 200) searchCache.delete(searchCache.keys().next().value);
    return value;
  }

  /** Refresh one notable account's following list (first page: their most recent follows). */
  async function refreshNotable(handle) {
    const meta = db.get("SELECT * FROM x_following_meta WHERE notable = ?", handle);
    const ttl = (Number(config.get("x").notableRefreshHours) || 12) * 3_600_000;
    if (meta && Date.now() - meta.at < ttl) return;
    let uid = meta?.user_id;
    if (!uid) { const u = await get(`/users/by/username/${handle}`); uid = u?.data?.id; if (!uid) { db.run("INSERT OR REPLACE INTO x_following_meta (notable, user_id, at, count) VALUES (?, ?, ?, 0)", handle, null, Date.now()); return; } }
    const j = await get(`/users/${uid}/following`, { max_results: 1000 });
    const ids = (j?.data || []).map((u) => String(u.id));
    db.tx(() => {
      if (ids.length) { db.run("DELETE FROM x_following WHERE notable = ?", handle); for (const id of ids) db.run("INSERT OR IGNORE INTO x_following (notable, target_id) VALUES (?, ?)", handle, id); }
      db.run("INSERT OR REPLACE INTO x_following_meta (notable, user_id, at, count) VALUES (?, ?, ?, ?)", handle, uid, Date.now(), ids.length);
    });
  }

  /** → { handle, name?, followers?, created?, notableFollowers, score } | null */
  async function account(handle) {
    handle = String(handle || "").replace(/^@/, "").trim();
    if (!HANDLE.test(handle)) return null;
    const key = handle.toLowerCase();
    const ttl = (Number(config.get("x").accountTtlMin) || 360) * 60_000;
    const cached = db.get("SELECT * FROM x_accounts WHERE handle = ?", key);
    let base = cached && Date.now() - cached.at < ttl ? { ...JSON.parse(cached.json), userId: cached.user_id } : null;
    if (!base) {
      if (!(await available())) return null;
      const j = await get(`/users/by/username/${handle}`, { "user.fields": "created_at,public_metrics,verified,description" });
      const u = j?.data;
      if (!u) return cached ? { ...JSON.parse(cached.json), ...notableFor(cached.user_id) } : null;
      base = { handle: u.username, name: u.name, followers: u.public_metrics?.followers_count, created: Date.parse(u.created_at) || undefined, userId: String(u.id) };
      const { userId, ...store } = base;
      db.run("INSERT OR REPLACE INTO x_accounts (handle, user_id, json, at) VALUES (?, ?, ?, ?)", key, userId, JSON.stringify(store), Date.now());
    }
    const { userId, ...out } = base;
    return { ...out, ...notableFor(userId, out) };
  }
  function notableFor(userId, base = {}) {
    const notableFollowers = userId ? db.all("SELECT notable FROM x_following WHERE target_id = ? ORDER BY notable", String(userId)).map((r) => r.notable) : [];
    return { notableFollowers, score: accountScore({ created: base.created, followers: base.followers, notable: notableFollowers.length }) };
  }

  /* ───────────── watches ───────────── */

  const watchQuery = (w) => (w.kind === "handle" ? `from:${w.value} -is:retweet` : w.kind === "list" ? `list:${w.value} -is:retweet` : `${w.value} -is:retweet`);
  const watchLabel = (w) => (w.kind === "handle" ? "@" + w.value : w.kind === "list" ? "list " + w.value : w.value);

  function store(post) {
    const r = db.run("INSERT OR IGNORE INTO x_posts (id, at, handle, name, text, url, likes, reposts, followers, mints, cashtags, watch, media, links, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      post.id, post.at, post.handle, post.name ?? null, post.text, post.url ?? null, post.likes ?? null, post.reposts ?? null, post.followers ?? null, JSON.stringify(post.mints), JSON.stringify(post.cashtags), post.watch ?? null, JSON.stringify(post.media || []), JSON.stringify(post.links || []), post.source ?? null);
    return Number(r.changes) > 0;
  }

  function announce(p) {
    bus.emit("x.post", p);
    think?.("observe", `@${p.handle}: ${p.text.replace(/\s+/g, " ").slice(0, 150)}`, { source: "intel", refs: [{ type: "post", id: p.id, label: "@" + p.handle }, ...p.mints.slice(0, 2).map((m) => ({ type: "token", id: m }))], intensity: p.mints.length ? 0.6 : 0.3 });
  }

  /** xAI: all handle watches in one search, each keyword watch in its own. Nothing is called when nothing is watched. */
  async function pollXai() {
    const watches = db.all("SELECT * FROM x_watches WHERE enabled = 1 AND kind IN ('handle', 'query') ORDER BY created_at");
    if (!watches.length) return 0;
    if (Date.now() - lastXaiAt < 60_000) { lastError = "waiting before the next xAI search"; return 0; }
    let fresh = 0;
    const handles = watches.filter((w) => w.kind === "handle");
    const jobs = [];
    for (let i = 0; i < handles.length; i += 20) { const g = handles.slice(i, i + 20); jobs.push({ handles: g.map((w) => w.value), label: (h) => "@" + h }); }
    for (const w of watches.filter((x) => x.kind === "query")) jobs.push({ query: w.value, label: () => w.value });
    for (const job of jobs) {
      const r = await xaiSearch({ handles: job.handles, query: job.query, watch: job.query ? job.label() : undefined });
      if (!r) break;
      for (const p of r.posts.sort((a, b) => a.at - b.at)) {
        // A handle search covers several watches: the post is filed under the watch of its author.
        const post = job.handles ? { ...p, watch: "@" + (job.handles.find((h) => h.toLowerCase() === p.handle.toLowerCase()) || p.handle) } : p;
        if (job.handles && !job.handles.some((h) => h.toLowerCase() === p.handle.toLowerCase())) continue; // not from a watched account
        if (!store(post)) continue;
        fresh++; announce(post);
      }
    }
    db.run("DELETE FROM x_posts WHERE at < ?", Date.now() - 7 * 86_400_000);
    return fresh;
  }

  async function pollOnce() {
    if (polling) return 0;
    const src = await source();
    lastSource = src;
    if (!src) return 0;
    polling = true;
    if (src === "xai") { try { return await pollXai(); } catch (e) { log?.warn?.("xai poll failed:", e?.message || e); return 0; } finally { polling = false; } }
    let fresh = 0;
    try {
      const watches = db.all("SELECT * FROM x_watches WHERE enabled = 1 ORDER BY created_at");
      for (const w of watches) {
        const r = await search(watchQuery(w), { sinceId: w.since_id || undefined, startTime: new Date(Date.now() - 30 * 60_000).toISOString(), max: 20, watch: watchLabel(w) });
        if (!r) break; // paused, over budget or failing: try again next tick
        if (r.newestId) db.run("UPDATE x_watches SET since_id = ? WHERE id = ?", r.newestId, w.id);
        for (const p of r.posts.sort((a, b) => a.at - b.at)) {
          if (!store(p)) continue;
          fresh++;
          announce(p);
        }
      }
      for (const h of (config.get("x").notable || []).slice(0, 40)) { if (HANDLE.test(h)) await refreshNotable(h.toLowerCase()); }
      db.run("DELETE FROM x_posts WHERE at < ?", Date.now() - 7 * 86_400_000);
    } catch (e) { log?.warn?.("x poll failed:", e?.message || e); } finally { polling = false; }
    return fresh;
  }

  function schedule() {
    clearTimeout(timer);
    const c = config.get("x");
    const sec = lastSource === "xai" ? Math.max(300, Math.min(86_400, Number(c.xaiPollSec) || 600)) : Math.max(20, Math.min(3600, Number(c.pollSec) || 90));
    timer = setTimeout(async () => { await pollOnce(); schedule(); }, sec * 1000);
    timer.unref?.();
  }

  return {
    available, source, account, mentions, pollOnce,
    start() { source().then((s) => { lastSource = s; }).catch(() => {}).finally(schedule); },
    stop() { clearTimeout(timer); timer = null; },
    feed({ limit = 50, watch } = {}) {
      const n = Math.max(1, Math.min(300, Number(limit) || 50));
      const rows = watch ? db.all("SELECT * FROM x_posts WHERE watch = ? ORDER BY at DESC LIMIT ?", String(watch), n) : db.all("SELECT * FROM x_posts ORDER BY at DESC LIMIT ?", n);
      return rows.map(rowToPost);
    },
    watches: () => db.all("SELECT id, kind, value, enabled FROM x_watches ORDER BY created_at").map((w) => ({ id: w.id, kind: w.kind, value: w.value, enabled: !!w.enabled })),
    addWatch({ kind, value }) {
      if (!["handle", "query", "list"].includes(kind)) throw new Error("kind must be handle, query or list");
      value = String(value || "").trim().replace(kind === "handle" ? /^@/ : /^$/, "");
      if (kind === "handle" && !HANDLE.test(value)) throw new Error("that is not a valid X handle");
      if (kind === "list" && !/^\d{1,25}$/.test(value)) throw new Error("a list watch takes the numeric list id");
      if (!value || value.length > 300) throw new Error("value is empty or too long");
      const old = db.get("SELECT id FROM x_watches WHERE kind = ? AND value = ?", kind, value);
      if (old) return { id: old.id };
      const id = randomUUID();
      db.run("INSERT INTO x_watches (id, kind, value, enabled, created_at) VALUES (?, ?, ?, 1, ?)", id, kind, value, Date.now());
      return { id };
    },
    removeWatch(id) { db.run("DELETE FROM x_watches WHERE id = ?", String(id)); return { ok: true }; },
    async status() {
      const configured = await available();
      const used = lastSource === "xai" ? xaiToday() : requestsToday();
      return { configured, ok: configured && !lastError && (lastOkAt > 0 || used === 0), ...(lastError ? { lastError } : {}), requestsToday: used, watches: db.get("SELECT COUNT(*) AS n FROM x_watches WHERE enabled = 1").n };
    },
  };
}
