/**
 * turn.js — the judgement calls of a voice conversation, as pure functions:
 * was that for me (wake word), are they finished or still thinking, is that my
 * own voice coming back, and is the transcript real speech at all.
 */

const words = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9' ]+/g, " ").split(/\s+/).filter(Boolean);
export const normalize = (s) => words(s).join(" ");

/** Whisper writes sounds as [BLANK_AUDIO], (music), *sigh* … none of that is speech. */
export function cleanTranscript(text) {
  return String(text || "")
    .replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*|♪[^♪]*♪?/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// What Whisper tends to invent from noise or a cough.
const PHANTOMS = new Set([
  "", "you", "thank you", "thanks", "thanks for watching", "thank you for watching", "bye", "bye bye", "okay", "ok",
  "so", "oh", "uh", "um", "hmm", "mm", "mhm", "ah", "the", "i", "yeah", "subtitles by the amara org community", "please subscribe",
]);

/** True when a transcript should be thrown away. `voicedMs` is how much real sound backed it. */
export function isPhantom(text, voicedMs = 1000) {
  const n = normalize(cleanTranscript(text));
  if (!n) return true;
  if (/thanks? (you )?for watching|subscribe|amara org/.test(n)) return true;
  // A real short answer ("yeah", "okay") has clear voiced sound behind it; a phantom rides on almost none.
  if (PHANTOMS.has(n)) return voicedMs < 260 || n === "" || n === "you" || n === "the" || n === "i";
  // Far more words than the sound could carry (≈ 7 words per second is already fast).
  if (words(n).length > Math.max(4, (voicedMs / 1000) * 9)) return true;
  // One token repeated over and over.
  const w = words(n);
  if (w.length >= 6 && new Set(w).size <= 2) return true;
  return false;
}

/* ───────────── wake word ───────────── */

// What speech recognition writes for the name, and other names it still answers to.
const AETHER = ["aether", "ether", "eather", "aither", "ather", "e ther", "ethar", "aethor", "ethor", "eether"];
const VARIANTS = {
  aether: AETHER,
  // a wake word saved under an earlier name answers to the new one
  attention: AETHER,
  v: AETHER,
};
// Common words that, right before the name, mean it is the ordinary word ("into the ether"), not a call.
const NOT_A_CALL = new Set(["pay", "pays", "paying", "paid", "my", "your", "his", "her", "their", "our", "the", "some", "any", "no", "more", "less", "full", "of", "for", "attract", "attracts", "get", "gets", "getting", "got", "need", "needs", "draw", "draws", "much", "close", "special", "media", "own", "careful", "into", "in", "to", "thin", "through"]);
// One-letter names are too easy to hear by accident: "v" alone counts only after a greeting
// ("hey Aether …"), or when the name stands apart ("Aether, …", "…, Aether?", just "Aether").
const SHORT = new Set(["v", "vee", "vi", "veee"]);

// Words that may come before the name without changing who is being spoken to.
const FILLERS = new Set(["hey", "hi", "hello", "ok", "okay", "yo", "so", "and", "well", "um", "uh", "oh", "alright", "right", "now", "please", "thanks", "thank", "you", "good", "morning", "evening"]);

/**
 * Was Aether addressed? → { woke, rest } where rest is the utterance without the
 * name ("hey Aether, what's the balance" → "What's the balance"). The name has to
 * open the sentence or close it ("what's the balance, Aether?"); a sentence that
 * merely mentions it ("I told Aether yesterday that…") is not a request.
 */
export function wake(text, word = "aether") {
  const w = String(word || "aether").toLowerCase();
  const variants = (VARIANTS[w] || [w]).map((v) => v.replace(/[^a-z0-9 ]/g, " ").trim()).filter(Boolean);
  const raw = cleanTranscript(text);
  const lower = raw.toLowerCase();
  for (const v of variants.sort((a, b) => b.length - a.length)) {
    const re = new RegExp(`(^|[^a-z0-9])((hey|hi|ok|okay|yo)[ ,]+)?${v.replace(/ /g, "[ -]?")}(?=$|[^a-z0-9])[,.!?:; ]*`, "i");
    const m = re.exec(lower);
    if (!m) continue;
    if (SHORT.has(v) && !m[3] && !/[,.!?:;]/.test(m[0].slice(m[1].length)) && raw.slice(m.index + m[0].length).trim()) continue;
    const start = m.index + m[1].length;
    const before = raw.slice(0, start).trim();
    const after = raw.slice(m.index + m[0].length).trim();
    const lead = words(before);
    const opens = lead.length <= 3 && lead.every((x) => FILLERS.has(x));
    if (!opens && after) continue; // mentioned in passing
    if (!opens && NOT_A_CALL.has(lead[lead.length - 1])) continue; // "the ether": the word, not the name
    const rest = (opens ? after : before.replace(/[,;:]+$/, "")).trim();
    return { woke: true, rest: rest ? rest[0].toUpperCase() + rest.slice(1) : "" };
  }
  return { woke: false, rest: raw };
}

/* ───────────── finished, or still thinking? ───────────── */

const TRAILING = new Set([
  "and", "but", "or", "so", "because", "cause", "then", "if", "when", "while", "that", "which", "who", "to", "of", "for", "with", "in", "on", "at",
  "the", "a", "an", "my", "your", "our", "is", "are", "was", "like", "um", "uh", "er", "hmm", "well", "also", "plus", "about", "into", "from", "than", "as", "by", "i", "we",
]);
const STARTERS = /^(can|could|would|will|what|whats|what's|how|why|when|where|who|is|are|do|does|did|should|show|open|close|start|stop|buy|sell|tell|give|check|run|write|read|find|search|make|build|create|set|turn|play|send|list)\b/;

// Ends that mean "still thinking": a filler, or a phrase people say while they look for the next words.
const THINKING_END = /(^| )(um+|uh+|uhm+|er+|erm+|hmm+|mm+|ah+|you know|i mean|let me think|let me see|let's see|lemme see|what's it called|whats it called|what was it|what is it called|how do i put it|how do i say|kind of|sort of)$/;

/**
 * How finished does this sound?
 *   "complete"   a whole request — answer after a short pause
 *   "likely"     probably whole
 *   "unsure"     can't tell from the words
 *   "incomplete" trails off mid-sentence ("open the trenches and") — keep listening
 *   "thinking"   ends on a filler ("buy the, um") — give them the longest pause
 */
export function completeness(text) {
  const raw = cleanTranscript(text);
  const w = words(raw);
  if (!w.length) return "incomplete";
  const last = w[w.length - 1];
  if (THINKING_END.test(w.join(" ").replace(/[.,!?…]+$/, ""))) return "thinking";
  if (/(\.\.\.|…|,|-|—)\s*$/.test(raw)) return "incomplete";
  if (/[?!]\s*$/.test(raw)) return "complete"; // "What is it at?" is a whole question
  if (TRAILING.has(last)) return "incomplete";
  if (w.length <= 2) return /^(yes|no|yeah|yep|nope|stop|cancel|thanks|okay|ok|sure|go|continue|pause|resume|quiet)$/.test(w.join(" ")) || /^(yes|no|stop)\b/.test(w[0]) ? "complete" : "unsure";
  if (/\.\s*$/.test(raw)) return STARTERS.test(w.join(" ")) || w.length >= 5 ? "complete" : "likely";
  return w.length >= 6 ? "likely" : "unsure";
}

/**
 * How long a silence means "done" for each verdict, in ms.
 * `adapt` (optional) bends it to the speaker: { typicalGapMs, gaps } where typicalGapMs is how long
 * this person usually pauses mid-sentence before going on (see createPauseModel), and gaps are the
 * pauses inside the current utterance. Someone who habitually stops for 900 ms between phrases is
 * not cut off at 700 ms, and pauses that keep getting longer ("rising") mean they are searching for words.
 */
export function waitFor(verdict, { endSilenceMs = 700, maxWaitMs = 2200, thinkWaitMs = 3500 } = {}, adapt = null) {
  let ms;
  if (verdict === "complete") ms = endSilenceMs;
  else if (verdict === "likely") ms = Math.min(maxWaitMs, endSilenceMs + 300);
  else if (verdict === "unsure") ms = Math.min(maxWaitMs, endSilenceMs + 700);
  else if (verdict === "thinking") ms = Math.max(maxWaitMs, thinkWaitMs);
  else ms = maxWaitMs;
  if (!adapt) return ms;
  const cap = verdict === "thinking" ? Math.max(maxWaitMs, thinkWaitMs) : maxWaitMs;
  const typical = adapt.typicalGapMs;
  if (typical > 0) {
    // A finished-sounding sentence still waits a little past this speaker's usual pause, never much.
    if (verdict === "complete") ms = Math.max(ms, Math.min(Math.round(endSilenceMs * 1.6), typical + 120));
    else ms = Math.max(ms, Math.min(cap, typical + 300));
  }
  const g = adapt.gaps || [];
  if (verdict !== "complete" && g.length >= 2 && g[g.length - 1] >= 400 && g[g.length - 1] > g[g.length - 2] * 1.2) ms = Math.min(cap, ms + 300);
  return Math.round(ms);
}

/**
 * The speaker's pause habits, learned from pauses that turned out to be mid-sentence (speech
 * came back after them). Feed it each frame's `loud`; it reports closed gaps.
 */
export function createPauseModel({ minGapMs = 200, maxGapMs = 3000, keep = 24, frameMs = 20 } = {}) {
  let silent = 0, history = [];
  return {
    /** One frame inside an utterance. → the gap (ms) that just closed, or 0. */
    frame(loud) {
      if (!loud) { silent += frameMs; return 0; }
      const gap = silent; silent = 0;
      if (gap >= minGapMs && gap <= maxGapMs) { history.push(gap); if (history.length > keep) history.shift(); return gap; }
      return 0;
    },
    /** A new utterance starts: the silence before it is not a mid-sentence pause. */
    reset() { silent = 0; },
    /** 75th percentile of recent mid-sentence pauses; 0 until there are three. */
    typical() {
      if (history.length < 3) return 0;
      const s = [...history].sort((a, b) => a - b);
      return s[Math.min(s.length - 1, Math.floor(s.length * 0.75))];
    },
    get history() { return [...history]; },
  };
}

/* ───────────── talking over each other ───────────── */

// What people say while listening: it means "go on", not "stop".
const BACKCHANNEL = /^((yeah|yea|yes|yep|yup|mhm|mm hmm|mmhmm|mm|hmm|uh huh|uhuh|right|ok|okay|sure|got it|i see|cool|nice|great|alright|all right|true|exactly|totally|wow|oh|ah|ha|haha|go on|interesting|makes sense|fair|fair enough)( |$))+$/;

/** "yeah", "mhm", "right, okay" … */
export function isBackchannel(text) {
  const n = normalize(cleanTranscript(text));
  return !!n && n.split(" ").length <= 4 && BACKCHANNEL.test(n);
}

/**
 * Something heard while Aether was talking. → "echo" (its own voice), "backchannel" (keep going),
 * "interrupt" (stop now), or "speech" (a real turn: finish the sentence, then follow up).
 * `askedQuestion`: the sentence being spoken is a question, so a "yes" is an answer.
 */
export function overlapKind(text, spoken = [], { askedQuestion = false } = {}) {
  if (isInterrupt(text)) return "interrupt";
  if (isEcho(text, spoken)) return "echo";
  if (isBackchannel(text) && !(askedQuestion && yesNo(text) !== null)) return "backchannel";
  return "speech";
}

/* ───────────── own voice ───────────── */

const INTERRUPTS = /^(stop|stop it|stop talking|be quiet|quiet|shut up|cancel|never ?mind|enough|hold on|wait|pause|that's enough|ok stop|okay stop)$/;

/** "stop", "be quiet", "never mind" … said to cut Aether off. */
export function isInterrupt(text) {
  const { rest } = wake(text);
  return INTERRUPTS.test(normalize(rest || text)) || INTERRUPTS.test(normalize(text));
}

/**
 * Is what the microphone heard just Aether's own speech leaking back?
 * `spoken` is the text Aether has said in the last few seconds.
 */
export function isEcho(heard, spoken) {
  const h = words(cleanTranscript(heard));
  const s = words(Array.isArray(spoken) ? spoken.join(" ") : spoken);
  if (!h.length || !s.length) return false;
  if (isInterrupt(heard)) return false; // a bare "stop" always gets through
  const sText = " " + s.join(" ") + " ";
  if (h.length <= 3) return sText.includes(" " + h.join(" ") + " ");
  // Share of heard word pairs that also occur in what was spoken.
  const pairs = new Set();
  for (let i = 0; i + 1 < s.length; i++) pairs.add(s[i] + " " + s[i + 1]);
  let hit = 0;
  for (let i = 0; i + 1 < h.length; i++) if (pairs.has(h[i] + " " + h[i + 1])) hit++;
  return hit / (h.length - 1) >= 0.6;
}

/** Spoken yes / no for approvals (only used when the owner enables voice approvals). */
export function yesNo(text) {
  const n = normalize(wake(text).rest || text);
  // A few agreeing (or refusing) phrases in a row and nothing else: "yes, go ahead", "no, don't".
  if (/^((yes|yeah|yep|yup|sure|allow it|allow|approved|approve|go ahead|do it|go for it|confirm|okay|ok|please)( |$))+$/.test(n) && n !== "please") return true;
  if (/^(no|nope|nah|deny|denied|don't|do not|cancel|stop|reject)\b/.test(n) && /^((no|nope|nah|deny it|deny|denied|don't|do not|cancel it|cancel|stop|reject it|reject|thanks|thank you)( |$))+$/.test(n)) return false;
  return null;
}
