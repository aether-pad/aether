/**
 * hints.js — help the recogniser hear trading talk, and fix what it still gets wrong.
 *
 * Whisper is a general model: out of the box "SOL" comes back as "soul", "BONK" as
 * "bank", "pump.fun" as "pump fun". Two things fix most of it:
 *
 *   1. a prompt (whisper's initial prompt, OpenRouter's provider prompt) that names
 *      the words likely to come up: the app's own vocabulary, the coins held and on
 *      the board right now, and the last thing Aether said (people answer what
 *      they were just told, so those words are the most likely of all);
 *   2. a correction pass over the transcript: fixed mishearings of the app's words,
 *      and coin tickers matched by sound ("bunk position" → "BONK position") — only
 *      for coins that are live right now, and only where the sentence is about coins
 *      or the heard word is not ordinary English.
 *
 * Pure functions; the voice module feeds them the live terms.
 */

// No "Solana" here: with it in the prompt, "half a sol" comes back as "half a Solana".
const BASE_TERMS = ["Aether", "BNB", "BSC", "Four.meme", "Flap", "SOL", "pump.fun", "PumpSwap", "gmgn", "KOLscan", "DEX Screener", "market cap", "bonding curve", "mint", "wallet", "rug", "Telegram"];

/** A short context prompt for the recogniser. `terms` = [{ symbol, name }], `said` = last spoken sentence. */
export function buildPrompt({ terms = [], said = "", wakeWord = "Aether", maxChars = 600 } = {}) {
  const coins = [];
  const seen = new Set();
  for (const t of terms) {
    const s = String(t?.symbol || "").trim();
    if (!s || s.length > 14 || seen.has(s.toUpperCase())) continue;
    seen.add(s.toUpperCase());
    coins.push(s.toUpperCase());
    if (coins.join(", ").length > 220) break;
  }
  const wake = wakeWord && !/^(v|attention|aether)$/i.test(wakeWord) ? `${wakeWord[0].toUpperCase()}${wakeWord.slice(1)}, ` : "";
  let p = `${wake}Aether, a BNB Chain and Solana trading agent: ${BASE_TERMS.slice(1).join(", ")}.`;
  if (coins.length) p += ` Coins: ${coins.join(", ")}.`;
  const last = String(said || "").replace(/\s+/g, " ").trim();
  if (last) p += ` ${last.length > 220 ? last.slice(-220).replace(/^\S*\s/, "") : last}`;
  return p.length > maxChars ? p.slice(0, maxChars).replace(/\s\S*$/, "") : p;
}

/** The words a cloud recogniser can be told about (no sentence, just terms). */
export function keyTerms(terms = []) {
  const out = new Set(["SOL", "Solana", "pump.fun", "PumpSwap", "gmgn", "Aether"]);
  for (const t of terms) { const s = String(t?.symbol || "").trim(); if (s && s.length <= 14) out.add(s.toUpperCase()); if (out.size >= 40) break; }
  return [...out];
}

/* ───────────── fixed mishearings ───────────── */

const NUM = "(?:\\d[\\d,.]*|a|one|two|three|four|five|six|seven|eight|nine|ten|twenty|thirty|forty|fifty|hundred|half|half a|quarter|point \\w+)";
const FIXES = [
  // SOL: after an amount, "how much soul", "soul balance"
  [new RegExp(`\\b(${NUM})\\s+(?:soul|souls|sole|soles|saul|sall|sowl|sol)\\b`, "gi"), "$1 SOL"],
  [/\b(how much|how many|in|of|more|less|some|any|my|the|your)\s+(?:soul|sole|saul)\b(?=\s+(?:balance|price|left|do i|did|is|in|on|have|has|are|wallet|now|today)\b|[?.!,]|$)/gi, "$1 SOL"],
  [/\b(?:soul|sole|saul)\s+(balance|price|wallet|left)\b/gi, "SOL $1"],
  [new RegExp(`\\b(${NUM})\\s+solana\\b(?=\\s+(?:of|in|into|on|worth|for)\\b|[.,!?]|$)`, "gi"), "$1 SOL"],
  [/\bsol\b/gi, "SOL"],
  [/\b(?:salana|solano|so lana|soul ana|soulana|sullana)\b/gi, "Solana"],
  [/\bpump\s*(?:dot\s*)?fun\b|\bpump\.\s?fun\b|\bpumpfun\b|\bpump phone\b/gi, "pump.fun"],
  [/\bpump\s+swap\b/gi, "PumpSwap"],
  [/\b(?:g\.?\s?m\.?\s?g\.?\s?n\.?|gmg n|gm gn|gee em gee en|g m g and)\b/gi, "gmgn"],
  [/\b(?:dex|decks|dix)\s*screener\b/gi, "DEX Screener"],
  [/\b(?:kol|coal|call|cole|k o l)\s*scan\b/gi, "KOLscan"],
  [/\bk\.?\s?o\.?\s?l\.?s\b/gi, "KOLs"],
  [/\bm\s?cap\b/gi, "market cap"],
  [/\bbonding\s+curb\b/gi, "bonding curve"],
];

/* ───────────── tickers by sound ───────────── */

// Ordinary words that sound like coin tickers: replaced only when the sentence is about coins.
const COMMON = new Set(("a about after again all also am an and any are as ask at back bad bag bank be been before being best big bit bone book both bought bring bunk buy by call came can car cat check cool could cut day did do does dog done down each end even ever far fast few find fine first for from fun get give go gone good got great had has have he her here him his hit hold home hot how i if in into is it its just keep kind know last left let life like line little look lot low made make man many may me mean might more most move much must my need new next nice no not now of off oh ok old on once one only or other our out over own part pay people pick place play point put quite rather really right run said same saw say see sell send set she should show side since so some something soon still stop such sure take talk tell than thank that the their them then there these they thing think this those though three through time to today too took top try turn two up us use very want was watch way we well went were what when where which while who why will win with work would yeah year yes yet you your").split(" "));
const CONTEXT = /\b(position|positions|coin|coins|token|tokens|buy|bought|sell|sold|chart|price|bag|bags|holders?|mint|pump|pumped|dump|dumped|market cap|ape|aped|ticker|entry|exit|stop|take profit|up|down|percent|x|sol|trade|trades|trading|long|short|hold|holding|held|chart|volume|rug|rugged|migrat\w*|bond\w*)\b/i;

// For "one sound off" matches the sentence has to be clearly about a coin (not just "buy" or "up").
const STRONG = /\b(position|positions|coin|coins|token|tokens|bag|bags|chart|ticker|mint|holders|market cap|pumped|dumped|rugged)\b/i;

/** A rough sound key: first letter, then consonants, similar ones merged. "bonk", "bank", "bunk" → "bnk". */
export function soundKey(word) {
  let w = String(word || "").toLowerCase().replace(/[^a-z]/g, "");
  if (!w) return "";
  w = w.replace(/^wh/, "w").replace(/ph/g, "f").replace(/ck/g, "k").replace(/q/g, "k").replace(/c(?=[eiy])/g, "s").replace(/c/g, "k").replace(/z/g, "s").replace(/x/g, "ks").replace(/gh/g, "g");
  const first = w[0];
  const rest = w.slice(1).replace(/[aeiouyhw]/g, "");
  return (first + rest).replace(/(.)\1+/g, "$1");
}

/** A word is a fair match for a ticker when the sound keys agree and the lengths are close. */
function sounds(word, ticker) {
  const a = soundKey(word), b = soundKey(ticker);
  if (a.length < 2 || a !== b) return false;
  return Math.abs(word.replace(/\s/g, "").length - ticker.length) <= 2;
}

/** One sound off ("bond" for BONK, "WIT" for WIF): same first letter, same length, one consonant different. */
function nearly(word, ticker) {
  const a = soundKey(word), b = soundKey(ticker);
  if (a.length !== b.length || a[0] !== b[0] || a === b) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff++;
  if (diff !== 1) return false;
  if (Math.abs(word.length - ticker.length) > 1) return false;
  // Two-sound keys are too easy to hit; only when the recogniser itself wrote the word as a ticker.
  return a.length >= 3 || (word.length >= 3 && word === word.toUpperCase());
}

/**
 * Fix a transcript. `terms` = [{ symbol, name, held }] coins that are live now.
 * → { text, fixes: [{ from, to }] }
 */
export function correct(text, terms = []) {
  let out = String(text || "");
  const fixes = [];
  for (const [re, to] of FIXES) {
    out = out.replace(re, (m, ...g) => {
      const r = to.replace(/\$(\d)/g, (_, i) => g[Number(i) - 1] ?? "");
      if (r !== m) fixes.push({ from: m, to: r });
      return r;
    });
  }
  const coins = [];
  const seen = new Set();
  for (const t of terms) {
    const s = String(t?.symbol || "").trim();
    if (!/^[A-Za-z][A-Za-z0-9]{2,11}$/.test(s) || seen.has(s.toUpperCase())) continue;
    seen.add(s.toUpperCase());
    // A ticker that is itself a word ("CAT", "TOP") cannot be told apart from the word.
    if (COMMON.has(s.toLowerCase())) continue;
    coins.push({ symbol: s.toUpperCase(), held: !!t.held, name: String(t.name || "").toLowerCase().replace(/[^a-z0-9]/g, "") });
  }
  if (!coins.length) return { text: out, fixes };
  const about = CONTEXT.test(out);
  // Words with their positions, so one- and two-word stretches can be swapped in place.
  const toks = [...out.matchAll(/[A-Za-z][A-Za-z']*/g)].map((m) => ({ w: m[0], i: m.index }));
  const edits = [];
  for (let k = 0; k < toks.length; k++) {
    const one = toks[k].w, two = k + 1 < toks.length && toks[k + 1].i === toks[k].i + one.length + 1 ? `${one} ${toks[k + 1].w}` : null;
    for (const c of coins) {
      if (one.toUpperCase() === c.symbol) { if (one !== c.symbol) edits.push({ from: toks[k].i, to: toks[k].i + one.length, text: c.symbol }); break; }
      if (two && c.name && two.toLowerCase().replace(/[^a-z0-9]/g, "") === c.name) { edits.push({ from: toks[k].i, to: toks[k + 1].i + toks[k + 1].w.length, text: c.symbol }); k++; break; }
      const common = COMMON.has(one.toLowerCase());
      if (sounds(one, c.symbol) && (!common || about || c.held) && (about || c.held || one.length >= 4)) { edits.push({ from: toks[k].i, to: toks[k].i + one.length, text: c.symbol }); break; }
      if (two && sounds(two, c.symbol) && (about || c.held)) { edits.push({ from: toks[k].i, to: toks[k + 1].i + toks[k + 1].w.length, text: c.symbol }); k++; break; }
      if (!common && (STRONG.test(out) || (one.length >= 3 && one === one.toUpperCase())) && nearly(one, c.symbol)) { edits.push({ from: toks[k].i, to: toks[k].i + one.length, text: c.symbol }); break; }
    }
  }
  for (const e of edits.sort((a, b) => b.from - a.from)) {
    const from = out.slice(e.from, e.to);
    if (from === e.text) continue;
    fixes.push({ from, to: e.text });
    out = out.slice(0, e.from) + e.text + out.slice(e.to);
  }
  return { text: out, fixes };
}
