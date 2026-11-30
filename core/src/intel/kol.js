/**
 * kol.js — KOLscan leaderboard. The public page (kolscan.io/leaderboard) ships
 * its rows inside the page's own script data as `initLeaderboard`: one array
 * holding the daily (timeframe 1), weekly (7) and monthly (30) boards. Aether
 * reads that page a couple of times an hour, keeps the rows in SQLite and
 * serves them to the KOLscan app, the wallet tracker and the agent.
 */
const URL_ = "https://kolscan.io/leaderboard";
const FRAMES = { 1: "daily", 7: "weekly", 30: "monthly" };
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** The page streams its data as many `self.__next_f.push([1,"…"])` script chunks; join them back into one text. */
export function flightText(html) {
  const re = /self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g;
  let out = "", m;
  while ((m = re.exec(html))) { try { out += JSON.parse('"' + m[1] + '"'); } catch { /* skip a chunk that is not a plain string */ } }
  return out;
}

/** Cut the JSON array that follows `key` out of `text` (bracket matching that respects strings). */
function arrayAfter(text, key) {
  const at = text.indexOf(key);
  if (at < 0) return null;
  const start = text.indexOf("[", at);
  if (start < 0 || start - at > key.length + 8) return null;
  let depth = 0, inStr = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") { i++; continue; }
    if (c === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (c === "[") depth++;
    else if (c === "]" && --depth === 0) { try { const a = JSON.parse(text.slice(start, i + 1)); return Array.isArray(a) ? a : null; } catch { return null; } }
  }
  return null;
}

/** Pull the initLeaderboard rows out of the page. Returns [] when the page has no such data. */
export function parseLeaderboard(html) {
  return arrayAfter(flightText(html), '"initLeaderboard"') || arrayAfter(html, '"initLeaderboard"') || [];
}

const handleOf = (url) => { const m = /(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})/.exec(String(url || "")); return m ? m[1] : undefined; };
const cleanUrl = (u) => { try { const x = new URL(String(u)); return x.protocol === "https:" ? x.toString() : undefined; } catch { return undefined; } };

/** Raw page rows → KolRow-shaped rows (without `tracked`), ranked per timeframe. */
export function toRows(raw) {
  const by = { daily: [], weekly: [], monthly: [] };
  for (const r of raw) {
    const tf = FRAMES[r?.timeframe];
    if (!tf || typeof r.wallet_address !== "string" || !B58.test(r.wallet_address)) continue;
    const profit = Number(r.profit);
    if (!Number.isFinite(profit)) continue;
    by[tf].push({
      address: r.wallet_address, name: String(r.name || "").slice(0, 60) || r.wallet_address.slice(0, 6),
      twitter: handleOf(r.twitter), telegram: cleanUrl(r.telegram),
      profitSol: profit, wins: Math.max(0, Math.round(Number(r.wins) || 0)), losses: Math.max(0, Math.round(Number(r.losses) || 0)), timeframe: tf,
    });
  }
  const out = [];
  for (const tf of Object.keys(by)) by[tf].sort((a, b) => b.profitSol - a.profitSol).forEach((r, i) => out.push({ rank: i + 1, ...r }));
  return out;
}

export function createKol({ db, bus, log, think, fetchFn = globalThis.fetch, trackedSet = async () => new Set() }) {
  db.migrate("intel.kol", [
    "CREATE TABLE kol_rows (timeframe TEXT NOT NULL, rank INTEGER NOT NULL, address TEXT NOT NULL, name TEXT NOT NULL, twitter TEXT, telegram TEXT, profit_sol REAL NOT NULL, wins INTEGER NOT NULL, losses INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (timeframe, address))",
  ]);
  let lastError = null;
  let inflight = null;

  const lastAt = () => db.get("SELECT MAX(at) AS at FROM kol_rows")?.at || 0;
  const fromRow = (r) => ({ rank: r.rank, address: r.address, name: r.name, ...(r.twitter ? { twitter: r.twitter } : {}), ...(r.telegram ? { telegram: r.telegram } : {}), profitSol: r.profit_sol, wins: r.wins, losses: r.losses, timeframe: r.timeframe });

  async function refresh() {
    if (inflight) return inflight;
    inflight = (async () => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 20_000);
      try {
        const res = await fetchFn(URL_, { headers: { "user-agent": UA, accept: "text/html" }, signal: ctl.signal, redirect: "follow" });
        if (!res.ok) throw new Error(`kolscan answered ${res.status}`);
        const rows = toRows(parseLeaderboard(await res.text()));
        if (!rows.length) throw new Error("no leaderboard data in the page (layout may have changed)");
        const at = Date.now();
        db.tx(() => {
          db.run("DELETE FROM kol_rows");
          for (const r of rows) db.run("INSERT OR REPLACE INTO kol_rows (timeframe, rank, address, name, twitter, telegram, profit_sol, wins, losses, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", r.timeframe, r.rank, r.address, r.name, r.twitter ?? null, r.telegram ?? null, r.profitSol, r.wins, r.losses, at);
        });
        lastError = null;
        bus.emit("kol.update", { rows: rows.length, at });
        const top = rows.find((r) => r.timeframe === "daily" && r.rank === 1);
        if (top) think?.("observe", `KOLscan refreshed: ${rows.length} rows. Top today is ${top.name} at +${top.profitSol.toFixed(1)} SOL.`, { source: "intel", refs: [{ type: "app", id: "kolscan" }, { type: "wallet", id: top.address, label: top.name }], intensity: 0.3 });
        return { rows: rows.length, at };
      } catch (e) {
        lastError = e?.name === "AbortError" ? "timed out" : String(e?.message || e).slice(0, 160);
        log?.warn?.("kolscan refresh failed:", lastError);
        throw new Error(lastError);
      } finally { clearTimeout(timer); inflight = null; }
    })();
    return inflight;
  }

  async function leaderboard({ timeframe = "daily", limit = 100 } = {}) {
    const tf = ["daily", "weekly", "monthly"].includes(timeframe) ? timeframe : "daily";
    const rows = db.all("SELECT * FROM kol_rows WHERE timeframe = ? ORDER BY rank LIMIT ?", tf, Math.max(1, Math.min(500, Number(limit) || 100)));
    let tracked = new Set();
    try { tracked = await trackedSet(); } catch { /* tracker not loaded */ }
    return rows.map((r) => ({ ...fromRow(r), tracked: tracked.has(r.address) }));
  }

  return {
    refresh, leaderboard, lastAt, lastError: () => lastError,
    /** For the wallet tracker: every wallet on any board, best timeframe first. */
    wallets: () => db.all("SELECT * FROM kol_rows ORDER BY CASE timeframe WHEN 'daily' THEN 0 WHEN 'weekly' THEN 1 ELSE 2 END, rank").map(fromRow).map(({ rank, telegram, ...r }) => r),
    get: (address) => { const r = db.get("SELECT * FROM kol_rows WHERE address = ? ORDER BY CASE timeframe WHEN 'daily' THEN 0 WHEN 'weekly' THEN 1 ELSE 2 END LIMIT 1", String(address)); return r ? fromRow(r) : null; },
  };
}
