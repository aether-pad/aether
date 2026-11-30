/**
 * context.js — keeping what Claude re-reads every request small.
 *
 * Every request resends the whole API transcript. Cached tokens are cheap to read,
 * but the cache lives five minutes: a message after a pause rewrites the whole
 * transcript at 1.25 × the input price. So the transcript is kept short:
 *
 *   digestResult(text)    a large tool result → a short digest (counts, first rows, scalars)
 *   trimHistory(msgs)     every earlier turn: thinking blocks removed, large results digested.
 *                         Used only when the cache is cold anyway (or at compaction), so the
 *                         rewrite costs nothing extra. Removing *all* thinking blocks is one of
 *                         the edits the API's history check allows.
 *   splitTail(msgs, n)    where to cut for compaction: the last owner turns, whole
 *   estTokens(x)          a rough token count from characters
 */

export const DIGEST_OVER = 1_500; // characters; results longer than this are digested in older turns
const DIGEST_MAX = 700;

export const estTokens = (x) => Math.ceil((typeof x === "string" ? x : JSON.stringify(x ?? "")).length / 3);

const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** Shrink one JSON value: scalars kept, long strings clipped, arrays → count + first rows. */
function shrink(v, depth = 0) {
  if (v === null || typeof v !== "object") return typeof v === "string" ? clip(v, 80) : v;
  if (Array.isArray(v)) {
    const head = v.slice(0, depth ? 1 : 3).map((x) => shrink(x, depth + 1));
    return v.length > head.length ? [...head, `…${v.length - head.length} more`] : head;
  }
  if (depth > 2) return "{…}";
  const o = {};
  let n = 0;
  for (const [k, x] of Object.entries(v)) {
    if (n++ >= 14) { o["…"] = `${Object.keys(v).length - 14} more fields`; break; }
    o[k] = shrink(x, depth + 1);
  }
  return o;
}

/** A short stand-in for a long tool result. Short results come back unchanged. */
export function digestResult(text) {
  const s = String(text ?? "");
  if (s.length <= DIGEST_OVER) return s;
  let body;
  try {
    const j = JSON.parse(s);
    body = JSON.stringify(shrink(j));
    if (Array.isArray(j)) body = `${j.length} rows; first: ${body}`;
  } catch { body = s.replace(/\s+/g, " "); }
  return `[digest of an earlier result, ${s.length} characters; call the tool again for fresh data] ${clip(body, DIGEST_MAX)}`;
}

const blocksOf = (m) => (typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content || []);

/** One message with thinking removed and large tool results digested. */
export function trimMessage(m, { results = true } = {}) {
  const blocks = blocksOf(m);
  if (m.role === "assistant") {
    const kept = blocks.filter((b) => b.type !== "thinking" && b.type !== "redacted_thinking");
    return { role: m.role, content: kept.length ? kept : [{ type: "text", text: "(no visible reply)" }] };
  }
  if (!results) return { role: m.role, content: blocks };
  return {
    role: m.role,
    content: blocks.map((b) => {
      if (b.type !== "tool_result") return b;
      const t = typeof b.content === "string" ? b.content : Array.isArray(b.content) ? b.content.map((x) => x.text || "").join("\n") : JSON.stringify(b.content);
      if (t.length <= DIGEST_OVER) return b;
      return { ...b, content: digestResult(t) };
    }),
  };
}

/** Server-side tool results (web search, web fetch, code execution) inside an assistant turn. */
function trimServerResults(m) {
  if (m.role !== "assistant") return m;
  return {
    role: m.role,
    content: m.content.map((b) => {
      if (typeof b.type !== "string" || !b.type.endsWith("_tool_result") || b.type === "tool_result") return b;
      const s = JSON.stringify(b.content ?? "");
      if (s.length <= DIGEST_OVER * 2) return b;
      // Replace with a plain text note; the paired server_tool_use block must then go too.
      return { type: "text", text: `[${b.type.replace(/_tool_result$/, "")} results from earlier, ${s.length} characters, dropped from history]` };
    }).filter((b, i, arr) => !(b.type === "server_tool_use" && !arr.some((x) => x.tool_use_id === b.id))),
  };
}

/** Is message i the start of an owner turn (a user message carrying text, not only tool results)? */
export const isOwnerTurn = (m) => m.role === "user" && blocksOf(m).some((b) => b.type === "text");

/**
 * The whole transcript with thinking stripped everywhere and large results digested
 * in every turn before the newest owner turn (in every turn with keepLastTurn false). Returns { messages, saved } where saved
 * is the estimated tokens removed.
 */
export function trimHistory(messages, { keepLastTurn = true } = {}) {
  let lastTurn = -1;
  if (keepLastTurn) for (let i = messages.length - 1; i >= 0; i--) if (isOwnerTurn(messages[i])) { lastTurn = i; break; }
  const out = messages.map((m, i) => {
    const old = !keepLastTurn || lastTurn < 0 || i < lastTurn;
    return old ? trimServerResults(trimMessage(m)) : trimMessage(m, { results: false });
  });
  return { messages: out, saved: Math.max(0, estTokens(messages) - estTokens(out)) };
}

/** True when trimming would change anything (thinking present or a large result in an older turn). */
export function needsTrim(messages) {
  for (const m of messages) for (const b of blocksOf(m)) {
    if (b.type === "thinking" || b.type === "redacted_thinking") return true;
    if (b.type === "tool_result" && JSON.stringify(b.content ?? "").length > DIGEST_OVER + 40) return true;
  }
  return false;
}

/**
 * Index to cut at for compaction: the start of an owner turn such that the kept tail
 * is at most `keepTokens` (estimated) and at most `keepTurns` owner turns. -1 when no
 * clean cut exists (then everything is summarised).
 */
export function splitTail(messages, { keepTokens = 8_000, keepTurns = 2 } = {}) {
  let cut = -1, turns = 0, size = 0;
  for (let i = messages.length - 1; i > 0; i--) {
    size += estTokens(trimMessage(messages[i]));
    if (size > keepTokens) break;
    if (isOwnerTurn(messages[i])) { cut = i; if (++turns >= keepTurns) break; }
  }
  return cut;
}

/** Plain-text view of the API transcript, for the summariser. */
export function transcriptText(messages, max = 120_000) {
  const out = [];
  for (const m of messages) {
    for (const b of blocksOf(m)) {
      if (b.type === "text") out.push(`${m.role === "user" ? "OWNER" : "AETHER"}: ${b.text}`);
      else if (b.type === "tool_use") out.push(`AETHER used ${b.name}: ${clip(JSON.stringify(b.input), 300)}`);
      else if (b.type === "tool_result") out.push(`RESULT: ${clip(typeof b.content === "string" ? b.content : JSON.stringify(b.content), 500)}`);
    }
  }
  const s = out.join("\n");
  return s.length > max ? s.slice(0, max * 0.25) + "\n…\n" + s.slice(-max * 0.75) : s;
}
