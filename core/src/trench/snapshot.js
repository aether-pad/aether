/**
 * snapshot.js — TokenSnap (shared/contract.ts) from a TokenState.
 * Fields the source does not have stay undefined (the UI shows a dash).
 */
const r = (x, d = 4) => (typeof x === "number" && Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : undefined);

/** Where a coin is in its life, as the board groups it: new | bonding (past half its curve) | migrated. */
export function stageOf(t) {
  if (t.migrated || t.complete) return "migrated";
  return t.bondingPct >= 50 ? "bonding" : "new";
}

export function tokenSnap(t, at, solUsd) {
  const s = t.signals(at);
  const g = t.gmgn || {};
  const feesTotal = typeof g.totalFeeSol === "number" ? g.totalFeeSol : s.feesTotal;
  const snap = {
    mint: t.mint,
    symbol: t.symbol || "",
    name: t.name || "",
    creator: t.creator || "",
    createdAt: Math.round(t.createdAt),
    ageSec: Math.max(0, Math.round(s.ageSec)),
    pool: t.pool,
    bonded: !!t.complete,
    bondingPct: r(s.bondingPct, 2),
    priceSol: s.priceSol,
    mcapSol: r(s.mcapSol, 3),
    mcapUsd: r(s.mcapSol * solUsd, 0),
    vol: { m1: r(s.volM1), m5: r(s.volM5), total: r(s.volTotal) },
    txns: { buysM1: s.buysM1, sellsM1: s.sellsM1, buysM5: s.buysM5, sellsM5: s.sellsM5, total: t.buys + t.sells },
    traders: { unique: s.uniq, buyersM5: s.buyersM5 },
    fees: { totalSol: r(feesTotal, 5), m1: r(s.feesM1, 5), m5: r(s.feesM5, 5), ratePct: r(s.feeRatePct, 3), growth: r(s.feeGrowth, 3) },
    smart: { buys: t.smart.buys, kolBuys: t.smart.kolBuys, trackedBuys: t.smart.trackedBuys, wallets: t.smart.wallets.slice() },
    socials: { ...t.socials },
    segments: t.segments.slice(),
    hype: Math.round(t.hype),
    score: Math.round(t.score * 10) / 10,
    lane: t.lane,
    flags: t.flags.slice(),
    enriched: { gmgn: !!t.enriched.gmgn, x: !!t.enriched.x },
    updatedAt: t.updatedAt,
    stage: stageOf(t),
    // beyond the contract: which chain the coin is on ("bsc": amounts are BNB, `mint` is the 0x token address)
    chain: t.chain || "sol",
  };
  if (s.trendRank > 0) snap.trendRank = s.trendRank;
  if (typeof t.dexPaid === "boolean") snap.dexPaid = t.dexPaid;
  if (typeof s.firstHoldPct === "number") snap.firstHoldPct = r(s.firstHoldPct, 1);
  if (t.image) snap.image = t.image;
  if (s.devPct !== undefined) snap.devPct = r(s.devPct, 2);
  if (s.top10Pct !== undefined) snap.top10Pct = r(s.top10Pct, 2);
  if (s.bundlePct !== undefined) snap.bundlePct = r(s.bundlePct, 2);
  if (s.sniperPct !== undefined) snap.sniperPct = r(s.sniperPct, 2);
  if (typeof g.insiderPct === "number") snap.insiderPct = r(g.insiderPct, 2);
  if (typeof g.phishingPct === "number") snap.phishingPct = r(g.phishingPct, 2);
  if (typeof g.freshWalletPct === "number") snap.freshWalletPct = r(g.freshWalletPct, 2);
  const devSold = typeof g.devSold === "boolean" ? g.devSold : s.devSold;
  if (typeof devSold === "boolean") snap.devSold = devSold;
  if (t.x) snap.x = { ...t.x };
  return snap;
}
