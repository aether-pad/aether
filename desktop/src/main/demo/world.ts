/**
 * world.ts — the scripted world behind AETHER_DEMO=1. A small, seeded market of
 * made-up coins on two chains evolves every tick: Four.meme and Flap curves on
 * BNB Chain (amounts in BNB, the default trading chain) and pump.fun on Solana
 * (amounts in SOL). Each chain keeps its own paper book; a paper trader following the
 * owner's rules (10% sizing, −10% stop, 25% clip on a volume spike, runner on
 * a +10% floor, fee-stall exits) trades it, files memories and thinks out loud.
 * Everything here is fiction for screenshots and for seeing the interface
 * alive without keys; the real transport never uses it.
 */
import type {
  TokenSnap, Decision, Position, EquityPoint, Fill, Memory, MemoryLink,
  TrackedWallet, WalletSignal, Thought, AgentAction, AgentState, Ref, SegmentStat,
} from "../../../../shared/contract.ts";
import type { ChainId, CTokenSnap, CPosition, CPortfolio, CTrenchStatus } from "../../types/desktop.ts";

/* ── seeded randomness ─────────────────────────────────────────────────── */
export function rng(seed: number) {
  let a = seed >>> 0;
  const r = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    r,
    range: (lo: number, hi: number) => lo + (hi - lo) * r(),
    int: (lo: number, hi: number) => Math.floor(lo + (hi - lo + 1) * r()),
    pick: <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)],
    chance: (p: number) => r() < p,
    norm: () => { let u = 0, v = 0; while (!u) u = r(); while (!v) v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); },
  };
}
export const R = rng(0x6d1105);

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export const addr = (len = 44) => Array.from({ length: len }, () => B58[Math.floor(R.r() * 58)]).join("");
export const mintAddr = () => addr(40) + "pump";
const HEX = "0123456789abcdef";
/** A well-formed (made-up) BNB Chain address: 0x + 40 lowercase hex. */
export const evmAddr = () => "0x" + Array.from({ length: 40 }, () => HEX[Math.floor(R.r() * 16)]).join("");
export const uid = (p: string) => p + "_" + Math.floor(R.r() * 36 ** 8).toString(36).padStart(8, "0");

const ADJ = ["Sir", "Lil", "Based", "Cosmic", "Sleepy", "Turbo", "Tiny", "Mega", "Grumpy", "Lucky", "Neon", "Wobbly", "Feral", "Quantum", "Soggy", "Royal", "Pixel", "Crispy", "Velvet", "Haunted"];
const NOUN: [string, string][] = [
  ["Toad", "animal"], ["Capybara", "animal"], ["Otter", "animal"], ["Moth", "animal"], ["Goose", "animal"], ["Shiba", "animal"], ["Penguin", "animal"], ["Hamster", "animal"],
  ["Agent", "ai"], ["Oracle", "ai"], ["Neuron", "ai"], ["Bot", "ai"], ["Prompt", "ai"], ["Swarm", "ai"],
  ["Burger", "food"], ["Noodle", "food"], ["Taco", "food"], ["Pickle", "food"],
  ["Rocket", "tech"], ["Chip", "tech"], ["Rover", "tech"],
  ["Wizard", "culture"], ["Monk", "culture"], ["Cowboy", "culture"], ["Pirate", "culture"],
  ["Goalie", "sports"], ["Striker", "sports"],
  ["Boss", "gaming"], ["Speedrun", "gaming"], ["Respawn", "gaming"],
  ["Rock", "absurd"], ["Spoon", "absurd"], ["Brick", "absurd"], ["Chair", "absurd"],
];
export const SEGMENTS = ["animal", "ai", "food", "tech", "culture", "sports", "gaming", "absurd"];

export let SOL_USD = 187.4;
export let BNB_USD = 552.6;
const GOAL_USD = 100_000;

/**
 * Per chain: k scales every SOL-sized constant of the model (a Four.meme curve
 * raises far fewer BNB than a pump.fun curve raises SOL), start/bond are the
 * curve's market cap at launch and at migration, fees are the venue's cut.
 */
interface ChainModel { k: number; start: number; bond: number; feeBps: number; gas: number; unit: string; usd: () => number }
export const CHAIN: Record<ChainId, ChainModel> = {
  sol: { k: 1, start: 28, bond: 410, feeBps: 125, gas: 0.0007, unit: "SOL", usd: () => SOL_USD }, // protocol 95 + creator 30, priority + tip
  bsc: { k: 0.17, start: 5, bond: 70, feeBps: 100, gas: 0.00002, unit: "BNB", usd: () => BNB_USD }, // 1% curve fee, ~150k gas at 0.1 gwei
};
const START_SOL: Record<ChainId, number> = { bsc: 0.2, sol: 1 };
let bscBlock = 71_840_000;

/* ── token model ───────────────────────────────────────────────────────── */
type Fate = "moon" | "pump" | "flat" | "rug";
interface Tok {
  chain: ChainId;
  snap: CTokenSnap;
  fate: Fate;
  phase: number; // seconds of life
  peakAt: number; // seconds when the fate turns
  sec: { vol: Roll; buys: Roll; sells: Roll; fees: Roll; buyers: Roll }; // 1 s buckets with running window sums
  lastEmit: number;
  dead: boolean;
  dirty: boolean;
}

function blankSnap(now: number, ageSec: number, chain: ChainId): CTokenSnap {
  const C = CHAIN[chain];
  const adj = R.pick(ADJ);
  const [noun, seg] = R.pick(NOUN);
  const sym = (R.chance(0.5) ? noun : adj.slice(0, 2) + noun).toUpperCase().replace(/[^A-Z]/g, "").slice(0, 8);
  const segs = [seg];
  if (R.chance(0.35)) segs.push(R.pick(SEGMENTS.filter((s) => s !== seg)));
  const gm = R.chance(0.55);
  const bsc = chain === "bsc";
  const mint = bsc ? evmAddr() : mintAddr();
  const hasTw = R.chance(0.7);
  const tag = bsc ? "_onbnb" : "_onsol";
  return {
    chain, mint, symbol: sym, name: `${adj} ${noun}`, creator: bsc ? evmAddr() : addr(), createdAt: now - ageSec * 1000, ageSec, pool: bsc ? (R.chance(0.64) ? "four" : "flap") : "pump", bonded: false, bondingPct: 0,
    priceSol: C.start / 1e9, mcapSol: C.start, mcapUsd: C.start * C.usd(),
    vol: { m1: 0, m5: 0, total: 0 }, txns: { buysM1: 0, sellsM1: 0, buysM5: 0, sellsM5: 0, total: 0 }, traders: { unique: 0, buyersM5: 0 },
    fees: { totalSol: 0, m1: 0, m5: 0, ratePct: C.feeBps / 100, growth: 1 },
    devPct: gm ? +R.range(0, 9).toFixed(1) : undefined,
    top10Pct: gm ? +R.range(14, 58).toFixed(1) : undefined,
    bundlePct: R.chance(0.8) ? +R.range(0, 62).toFixed(1) : undefined,
    sniperPct: gm ? +R.range(0, 22).toFixed(1) : undefined,
    insiderPct: gm ? +R.range(0, 18).toFixed(1) : undefined,
    phishingPct: gm ? +R.range(0, 6).toFixed(1) : undefined,
    freshWalletPct: gm ? +R.range(2, 40).toFixed(1) : undefined,
    devSold: R.chance(0.2),
    devPrior: gm ? { launched: R.int(0, 40), bonded: R.int(0, 3), rugged: R.int(0, 12) } : undefined,
    smart: { buys: 0, kolBuys: 0, trackedBuys: 0, wallets: [] },
    socials: hasTw ? { twitter: "https://x.com/" + sym.toLowerCase() + tag, telegram: R.chance(0.5) ? "https://t.me/" + sym.toLowerCase() : undefined, website: R.chance(0.3) ? "https://" + sym.toLowerCase() + (bsc ? ".bnb" : ".fun") : undefined } : {},
    x: hasTw && R.chance(0.6) ? { handle: sym.toLowerCase() + tag, followers: R.int(40, 9000), notableFollowers: R.chance(0.3) ? ["chartwatcher", "solsleuth"].slice(0, R.int(1, 2)) : [], renames: R.int(0, 3), mentionsM5: R.int(0, 30), score: R.int(10, 80) } : undefined,
    segments: segs, hype: 0, score: 0, lane: "fresh", flags: [], enriched: { gmgn: gm, x: !!hasTw }, updatedAt: now,
  };
}

/** 1-second buckets over 10 minutes with running sums: last 60 s, last 300 s, and the 60 s before that. */
class Roll {
  ring = new Float64Array(600);
  head = 0;
  sec = -1;
  s1 = 0; s5 = 0; sp = 0;
  private at(age: number) { return (this.head - age + 6000) % 600; }
  advance(nowSec: number) {
    if (this.sec < 0) { this.sec = nowSec; return; }
    const steps = Math.min(600, nowSec - this.sec);
    for (let i = 0; i < steps; i++) {
      this.head = (this.head + 1) % 600;
      this.ring[this.head] = 0;
      const a60 = this.ring[this.at(60)], a120 = this.ring[this.at(120)], a300 = this.ring[this.at(300)];
      this.s1 -= a60; this.sp += a60 - a120; this.s5 -= a300;
    }
    if (steps > 0) this.sec = nowSec;
  }
  add(x: number) { this.ring[this.head] += x; this.s1 += x; this.s5 += x; }
}
const newRolls = () => ({ vol: new Roll(), buys: new Roll(), sells: new Roll(), fees: new Roll(), buyers: new Roll() });

/* ── the world ─────────────────────────────────────────────────────────── */
export interface Emit { (event: string, data: unknown): void }

interface Book { pf: CPortfolio; equity: EquityPoint[]; closed: CPosition[] }
const newPf = (chain: ChainId, now: number): CPortfolio => {
  const C = CHAIN[chain], st = START_SOL[chain];
  return {
    mode: "paper", startSol: st, cashSol: st, equitySol: st, equityUsd: st * C.usd(), solUsd: C.usd(), goalUsd: GOAL_USD, goalPct: 0, cycle: 0,
    open: 0, trades: 0, wins: 0, losses: 0, winRate: 0, realizedSol: 0, feesSol: 0, bestPct: 0, worstPct: 0, updatedAt: now, chain, unit: C.unit,
  };
};

export class World {
  now = Date.now();
  toks = new Map<string, Tok>();
  decisions: Decision[] = [];
  positions = new Map<string, CPosition>();
  /** The trading chain; the other chain's coins are simulated too and shown when watchOther is on. */
  chain: ChainId = "bsc";
  watchOther = false;
  /** One paper book per chain: BNB and SOL never mix. pf/equity/closed are the trading chain's. */
  books: Record<ChainId, Book>;
  closed: CPosition[] = [];
  equity: EquityPoint[] = [];
  memories = new Map<string, Memory>();
  links: MemoryLink[] = [];
  wallets = new Map<string, TrackedWallet>();
  signals: WalletSignal[] = [];
  thoughts: Thought[] = [];
  state: { state: AgentState; detail: string } = { state: "watching", detail: "scanning the tape" };
  running = true;
  strategy = "balanced";
  pf: CPortfolio;
  evBy: Record<ChainId, number> = { bsc: 0, sol: 0 };
  rateBy: Record<ChainId, number> = { bsc: 0, sol: 0 };
  evCount = 0;
  evRate = 0;
  lagMs = 140;
  decisionTimes: number[] = [];
  emit: Emit = () => {};
  quiet = true; // during warm-up nothing is emitted
  private stateUntil = 0;
  private lastThought = 0;
  private lastAction = 0;

  constructor() {
    this.books = { bsc: { pf: newPf("bsc", this.now), equity: [], closed: [] }, sol: { pf: newPf("sol", this.now), equity: [], closed: [] } };
    this.pf = this.books.bsc.pf;
    this.equity = this.books.bsc.equity;
    this.closed = this.books.bsc.closed;
  }

  /** Point pf/equity/closed at a chain's book (callers make sure nothing is open). */
  useBook(c: ChainId) {
    const cur = this.books[this.chain];
    cur.pf = this.pf; cur.equity = this.equity; cur.closed = this.closed;
    this.chain = c;
    const b = this.books[c];
    this.pf = b.pf; this.equity = b.equity; this.closed = b.closed;
  }
  /** Shown on the board: the trading chain's coins, and the other chain's while watchOther is on. */
  visible(t: Tok) { return t.chain === this.chain || this.watchOther; }
  get unit() { return CHAIN[this.chain].unit; }

  private out(event: string, data: unknown) { if (!this.quiet) this.emit(event, data); }

  /* ── thoughts & actions ── */
  think(kind: Thought["kind"], text: string, refs: Ref[] = [], intensity = 0.5, source: Thought["source"] = "trench") {
    const t: Thought = { id: uid("th"), at: this.now, kind, text, source, refs, intensity };
    this.thoughts.push(t);
    if (this.thoughts.length > 400) this.thoughts.shift();
    this.out("agent.thought", t);
    this.lastThought = this.now;
    return t;
  }
  act(app: AgentAction["app"], verb: AgentAction["verb"], label: string, target?: string, params?: AgentAction["params"]) {
    const a: AgentAction = { id: uid("ac"), at: this.now, app, verb, label, target, params, status: "start" };
    this.out("agent.action", a);
    this.lastAction = this.now;
    return a;
  }
  setState(state: AgentState, detail: string, holdMs = 2500) {
    this.stateUntil = this.now + holdMs;
    if (this.state.state === state && this.state.detail === detail) return;
    this.state = { state, detail };
    this.out("agent.state", this.state);
  }

  /* ── token lifecycle ── */
  spawnToken(ageSec = 0, chain: ChainId = this.chain) {
    const snap = blankSnap(this.now, ageSec, chain);
    const roll = R.r();
    const fate: Fate = roll < 0.1 ? "moon" : roll < 0.34 ? "pump" : roll < 0.68 ? "flat" : "rug";
    const t: Tok = { chain, snap, fate, phase: 0, peakAt: R.range(60, fate === "moon" ? 600 : 300), sec: newRolls(), lastEmit: 0, dead: false, dirty: true };
    this.toks.set(snap.mint, t);
    return t;
  }

  private stepToken(t: Tok, dt: number) {
    const s = t.snap;
    const C = CHAIN[t.chain], k = C.k;
    t.phase += dt;
    const p = t.phase;
    let drift = 0, vol = 0.04, act = 1;
    switch (t.fate) {
      case "moon": drift = p < t.peakAt ? 0.0036 : -0.004; vol = 0.03; act = p < t.peakAt ? 2.2 + p / 300 : 1.2; break;
      case "pump": drift = p < t.peakAt ? 0.0024 : -0.0035; vol = 0.026; act = p < t.peakAt ? 1.6 : 0.8; break;
      case "flat": drift = -0.0004; vol = 0.016; act = Math.max(0.15, 1.1 - p / 500); break;
      case "rug": drift = p < t.peakAt ? 0.002 : -0.02; vol = 0.026; act = p < t.peakAt ? 1.3 : 1.8; break;
    }
    if (s.bonded) { drift *= 0.3; vol *= 0.6; }
    const before = s.mcapSol;
    // a bonding curve cannot trade below its starting price (~28 SOL on pump.fun, ~5 BNB on Four.meme and Flap)
    s.mcapSol = Math.max(C.start * 0.986, s.mcapSol * Math.exp(drift * dt + vol * R.norm() * Math.sqrt(dt)));
    if (!s.bonded && s.mcapSol >= C.bond) { s.bonded = true; s.pool = t.chain === "bsc" ? "pancake" : "pump-amm"; s.stage = "migrated"; }
    s.bondingPct = s.bonded ? 100 : Math.max(0, Math.min(100, ((s.mcapSol - C.start) / (C.bond - C.start)) * 100));
    s.priceSol = s.mcapSol / 1e9;
    s.mcapUsd = s.mcapSol * C.usd();
    const up = s.mcapSol >= before;
    // coin traded this tick: a little background flow plus what it takes to move the curve
    const v = Math.max(0, act * (0.008 * k + Math.abs(s.mcapSol - before) * 0.07 + R.r() * 0.02 * k) * (s.mcapSol / (60 * k)) ** 0.5) * dt;
    // fee-stall coins: price walked up by a few wallets, little real volume
    const walked = t.fate === "rug" && p < t.peakAt && p > t.peakAt * 0.5;
    const realVol = walked ? v * 0.25 : v;
    const buys = Math.round(act * dt * (up ? R.range(1, 3) : R.range(0.3, 1.2)));
    const sells = Math.round(act * dt * (up ? R.range(0.2, 1) : R.range(1, 2.6)));
    const fees = (realVol * C.feeBps) / 10_000;
    const nowSec = Math.floor(this.now / 1000);
    const R5 = t.sec;
    for (const k of ["vol", "buys", "sells", "fees", "buyers"] as const) R5[k].advance(nowSec);
    R5.vol.add(realVol); R5.buys.add(buys); R5.sells.add(sells); R5.fees.add(fees); R5.buyers.add(Math.max(0, buys - R.int(0, 1)));
    s.vol = { m1: R5.vol.s1, m5: R5.vol.s5, total: s.vol.total + realVol };
    s.txns = { buysM1: Math.round(R5.buys.s1), sellsM1: Math.round(R5.sells.s1), buysM5: Math.round(R5.buys.s5), sellsM5: Math.round(R5.sells.s5), total: s.txns.total + buys + sells };
    s.traders = { unique: s.traders.unique + Math.max(0, Math.round(buys * 0.7)), buyersM5: Math.round(R5.buyers.s5) };
    const fPrev = R5.fees.sp, fNow = R5.fees.s1;
    s.fees = { totalSol: s.fees.totalSol + fees, m1: fNow, m5: R5.fees.s5, ratePct: C.feeBps / 100, growth: fPrev > 0.0005 * k ? +Math.min(9.99, fNow / fPrev).toFixed(2) : 1 };
    s.ageSec = Math.round((this.now - s.createdAt) / 1000);
    if ((t.fate === "moon" || t.fate === "pump") && R.chance(0.012 * dt * act)) {
      s.smart.buys++;
      if (R.chance(0.35)) s.smart.kolBuys++;
      const w = [...this.wallets.values()];
      if (w.length && R.chance(0.12)) { const ww = R.pick(w); s.smart.trackedBuys++; if (!s.smart.wallets.includes(ww.address)) s.smart.wallets.push(ww.address); }
    }
    if (t.fate === "rug" && p > t.peakAt && !s.devSold && R.chance(0.1 * dt)) s.devSold = true;
    // hype grows with mentions and smart buys
    const mentions = (s.x?.mentionsM5 ?? 0) + (t.fate === "moon" ? p / 30 : 0);
    s.hype = Math.round(Math.max(0, Math.min(100, (t.fate === "moon" ? 45 : t.fate === "pump" ? 30 : 12) + mentions * 0.8 + s.smart.buys * 4 + R.norm() * 3)));
    // flags
    const f: string[] = [];
    if (s.fees.growth < 0.7 && up && s.vol.m1 > 0.3 * k) f.push("FEES_STALL");
    if ((s.bundlePct ?? 0) > 40) f.push("BUNDLE_HIGH");
    if (s.devSold) f.push("DEV_SOLD");
    if (!s.socials.twitter && !s.socials.telegram) f.push("NO_SOCIALS");
    if ((s.phishingPct ?? 0) > 4) f.push("PHISHING");
    if ((s.devPrior?.rugged ?? 0) > 8) f.push("RUG_DEV");
    s.flags = f;
    // score
    const accel = s.vol.m5 > 0 ? (s.vol.m1 * 5) / s.vol.m5 : 0;
    let sc = 24 + Math.min(20, (s.fees.totalSol / k) * 9) + Math.min(14, (s.fees.growth - 1) * 12) + Math.min(12, s.traders.buyersM5 / 5) + Math.min(10, s.smart.buys * 2.5) + s.hype * 0.12 + Math.min(8, (accel - 1) * 6);
    sc -= f.length * 6 + ((s.bundlePct ?? 0) > 50 ? 6 : 0);
    s.score = Math.round(Math.max(0, Math.min(99, sc)));
    s.lane = s.smart.trackedBuys > 1 ? "copy" : s.bondingPct > 55 && s.fees.totalSol > 0.6 * k ? "bonding" : s.ageSec < 240 ? "fresh" : accel > 1.4 && s.traders.buyersM5 > 12 ? "momentum" : "watch";
    s.updatedAt = this.now;
    if (!s.bonded) s.stage = s.bondingPct >= 50 ? "bonding" : "new";
    if (t.fate === "rug" && p > t.peakAt + 90 && s.mcapSol < C.start * 1.036) t.dead = true;
    if (s.ageSec > 1800 && !this.heldMint(s.mint)) t.dead = true;
    if (t.fate === "flat" && s.ageSec > 600 && s.vol.m5 < 3 * k && !this.heldMint(s.mint) && R.chance(0.01 * dt)) t.dead = true;
    t.dirty = true;
    this.evBy[t.chain] += buys + sells;
    if (this.visible(t)) this.evCount += buys + sells;
  }

  /** mint → when we last exited it; no re-entry for 10 minutes. */
  lastExit = new Map<string, number>();

  heldMint(mint: string) { for (const p of this.positions.values()) if (p.mint === mint) return p; return undefined; }

  /* ── decisions & trading ── */
  private decide(t: Tok) {
    const s = t.snap;
    const C = CHAIN[t.chain];
    const held = this.heldMint(s.mint);
    if (held) return;
    const reasons: string[] = [];
    const ms = +R.range(0.4, 3.2).toFixed(2);
    const signals: Decision["signals"] = {
      fees: +s.fees.totalSol.toFixed(3), feeGrowth: s.fees.growth, buyersM5: s.traders.buyersM5, volM1: +s.vol.m1.toFixed(2),
      bundlePct: s.bundlePct ?? "n/a", smart: s.smart.buys, hype: s.hype, ageSec: s.ageSec, mcapSol: +s.mcapSol.toFixed(1),
    };
    const cooling = this.now - (this.lastExit.get(s.mint) ?? -Infinity) < 600_000;
    const canEnter = !cooling && s.score >= 70 && this.positions.size < 4 && !s.flags.includes("FEES_STALL") && !s.flags.includes("DEV_SOLD") && s.lane !== "watch";
    let action: Decision["action"] = "skip";
    if (canEnter && R.chance(0.55)) {
      action = "enter";
      if (s.fees.totalSol > 1 * C.k) reasons.push(`fees ${s.fees.totalSol.toFixed(C.k < 1 ? 3 : 2)} ${C.unit} past tier 1`);
      reasons.push(`fees growing ${s.fees.growth.toFixed(2)}x`);
      reasons.push(`${s.traders.buyersM5} buyers in 5m`);
      if (s.smart.buys) reasons.push(`${s.smart.buys} smart buys`);
      if (s.lane === "copy") reasons.push("trusted wallet bought");
      if (s.lane === "bonding") reasons.push(`bonding ${s.bondingPct.toFixed(0)}%`);
      if ((s.bundlePct ?? 0) > 30) reasons.push(`bundle ${s.bundlePct}% accepted: segment pays`);
    } else {
      if (s.flags.includes("FEES_STALL")) reasons.push(`fees stalling ${s.fees.growth.toFixed(2)}x while price runs`);
      if (s.flags.includes("DEV_SOLD")) reasons.push("dev sold");
      if (s.flags.includes("BUNDLE_HIGH")) reasons.push(`bundle ${s.bundlePct}% without hype`);
      if (s.score < 70) reasons.push(`score ${s.score} < 70`);
      if (this.positions.size >= 4) reasons.push("4 open: no slot");
      if (cooling) reasons.push("exited < 10 min ago: cooling off");
      if (!reasons.length) reasons.push("read not clean enough");
    }
    const d: Decision = { id: uid("dc"), at: this.now, mint: s.mint, symbol: s.symbol, action, lane: s.lane, score: s.score, reasons, signals, ms };
    this.pushDecision(d);
    if (action === "enter") this.enter(t, d);
    else if (s.score > 62 && R.chance(0.4)) this.think("think", `Passing on $${s.symbol}: ${reasons[0]}`, [{ type: "token", id: s.mint, label: "$" + s.symbol }], 0.35);
  }

  private pushDecision(d: Decision) {
    this.decisions.push(d);
    if (this.decisions.length > 600) this.decisions.shift();
    this.decisionTimes.push(this.now);
    this.out("trench.decision", d);
  }

  private fill(side: Fill["side"], s: CTokenSnap, sol: number, tokens: number, reason: string): Fill {
    const C = CHAIN[s.chain ?? "sol"];
    const slip = +R.range(0.3, 4.5).toFixed(2);
    const feeSol = +(sol * C.feeBps / 10_000 + C.gas).toFixed(6);
    return { id: uid("fl"), at: this.now, side, sol: +sol.toFixed(5), tokens: Math.round(tokens), priceSol: s.priceSol * (side === "buy" ? 1 + slip / 100 : 1 - slip / 100), feeSol, slipPct: slip, latencyMs: R.int(280, 900), reason };
  }

  private enter(t: Tok, d: Decision) {
    const s = t.snap;
    const size = +(this.pf.equitySol * 0.1).toFixed(4);
    if (size > this.pf.cashSol) return;
    const f = this.fill("buy", s, size, (size / s.priceSol) * 0.97, "entry");
    const p: CPosition = {
      id: uid("pos"), chain: t.chain, mint: s.mint, symbol: s.symbol, name: s.name, mode: "paper", lane: s.lane, status: "open", openedAt: this.now,
      sizeSol: size, tokens: f.tokens, avgEntry: size / f.tokens, priceSol: s.priceSol, valueSol: size * 0.97, realizedSol: 0, pnlSol: -size * 0.03, pnlPct: -3, peakPct: 0,
      state: "probing", segments: s.segments, entryScore: s.score, fills: [f], decisionIds: [d.id],
    };
    this.positions.set(p.id, p);
    this.pf.cashSol -= size;
    this.pf.feesSol += f.feeSol;
    const tag = { type: "token" as const, id: s.mint, label: "$" + s.symbol };
    this.setState("trading", `buying $${s.symbol}`, 3000);
    this.think("decide", `Entering $${s.symbol} with ${size.toFixed(3)} ${this.unit}: ${d.reasons.slice(0, 2).join(", ")}`, [tag, { type: "position", id: p.id, label: "$" + s.symbol }], 0.9);
    this.act("trenches", "buy", `BUY ${size.toFixed(3)} ${this.unit}  $${s.symbol}`, "token:" + s.mint, { sol: size, symbol: s.symbol });
    this.out("trade.open", p);
  }

  private sell(p: Position, pct: number, reason: string, s: TokenSnap) {
    const tok = Math.round(p.tokens * pct);
    const gross = tok * s.priceSol * 0.985;
    const f = this.fill("sell", s, gross, tok, reason);
    p.fills.push(f);
    p.tokens -= tok;
    p.realizedSol += gross - f.feeSol;
    this.pf.cashSol += gross - f.feeSol;
    this.pf.feesSol += f.feeSol;
    const action: Decision["action"] = pct < 1 ? "clip" : "exit";
    const d: Decision = {
      id: uid("dc"), at: this.now, mint: p.mint, symbol: p.symbol, action, lane: p.lane, score: s.score,
      reasons: [reason === "clip25" ? `volume spike ${(s.vol.m1 * 5 / Math.max(0.01, s.vol.m5)).toFixed(1)}x on the up side: clip 25%` : reason === "stop" ? "hard stop −10%" : reason === "floor" ? "runner fell back to +10% floor" : reason === "fee_stall" ? `fees stalled ${s.fees.growth.toFixed(2)}x while held` : reason === "manual" ? "closed by owner" : reason],
      signals: { pnlPct: +p.pnlPct.toFixed(1), peakPct: +p.peakPct.toFixed(1), feeGrowth: s.fees.growth }, ms: +R.range(0.3, 1.5).toFixed(2),
    };
    p.decisionIds.push(d.id);
    this.pushDecision(d);
    this.mark(p, s);
    const tag: Ref[] = [{ type: "position", id: p.id, label: "$" + p.symbol }, { type: "token", id: p.mint, label: "$" + p.symbol }];
    this.setState("trading", `${action === "clip" ? "clipping" : "selling"} $${p.symbol}`, 2500);
    this.think(action === "clip" ? "act" : "decide", `${action === "clip" ? "Clipped 25%" : "Out"} of $${p.symbol} at ${p.pnlPct >= 0 ? "+" : ""}${p.pnlPct.toFixed(1)}%: ${d.reasons[0]}`, tag, 0.85);
    this.act("positions", "sell", `SELL ${Math.round(pct * 100)}%  $${p.symbol}  ${p.pnlPct >= 0 ? "+" : ""}${p.pnlPct.toFixed(1)}%`, "position:" + p.id, { pct, symbol: p.symbol });
    if (pct < 1) {
      p.state = "runner";
      p.runnerUntil = this.now + 20 * 60_000;
      this.out("trade.update", p);
    } else this.close(p, reason);
  }

  private close(p: Position, reason: string) {
    p.status = "closed";
    p.closedAt = this.now;
    p.exitReason = reason;
    p.state = "exiting";
    this.lastExit.set(p.mint, this.now);
    this.positions.delete(p.id);
    this.closed.unshift(p);
    if (this.closed.length > 300) this.closed.pop();
    this.pf.trades++;
    if (p.pnlSol > 0) this.pf.wins++; else this.pf.losses++;
    this.pf.realizedSol += p.pnlSol;
    this.pf.bestPct = Math.max(this.pf.bestPct, p.pnlPct);
    this.pf.worstPct = Math.min(this.pf.worstPct, p.pnlPct);
    const m = this.fileTrade(p);
    p.memoryId = m.id;
    this.out("trade.close", p);
  }

  mark(p: Position, s: TokenSnap) {
    p.priceSol = s.priceSol;
    p.valueSol = p.tokens * s.priceSol * 0.985;
    p.pnlSol = p.realizedSol + p.valueSol - p.sizeSol;
    p.pnlPct = (p.pnlSol / p.sizeSol) * 100;
    p.peakPct = Math.max(p.peakPct, p.pnlPct);
  }

  private manage(p: Position) {
    const t = this.toks.get(p.mint);
    if (!t) { this.close(p, "dropped"); return; }
    const s = t.snap;
    this.mark(p, s);
    if (p.state === "probing" && p.pnlPct > 4) p.state = "running";
    const spike = s.vol.m5 > 0 ? (s.vol.m1 * 5) / s.vol.m5 : 0;
    if (p.pnlPct <= -10) return this.sell(p, 1, "stop", s);
    if (p.state !== "runner" && p.pnlPct >= 22 && spike > 1.6) return this.sell(p, 0.25, "clip25", s);
    if (p.state === "runner" && p.pnlPct <= 10) return this.sell(p, 1, "floor", s);
    if (p.state === "runner" && p.runnerUntil && this.now > p.runnerUntil) return this.sell(p, 1, "timeout", s);
    if (s.fees.growth < 0.55 && p.pnlPct > 0 && this.now - p.openedAt > 60_000) return this.sell(p, 1, "fee_stall", s);
    if (s.flags.includes("DEV_SOLD") && p.pnlPct < 5 && R.chance(0.3)) return this.sell(p, 1, "dev_sold", s);
  }

  /** A manual buy by the owner (trade.buy): filled by the simulator against the scripted market. */
  buyManual(mint: string, sol: number): Position | null {
    const t = this.toks.get(mint);
    if (!t || t.dead) return null;
    const s = t.snap;
    const size = +sol.toFixed(4);
    const f = this.fill("buy", s, size, (size / s.priceSol) * 0.97, "manual");
    const p: CPosition = {
      id: uid("pos"), chain: t.chain, mint: s.mint, symbol: s.symbol, name: s.name, mode: this.pf.mode, lane: s.lane, status: "open", openedAt: this.now,
      sizeSol: size, tokens: f.tokens, avgEntry: size / f.tokens, priceSol: s.priceSol, valueSol: size * 0.97, realizedSol: 0, pnlSol: -size * 0.03, pnlPct: -3, peakPct: 0,
      state: "probing", segments: s.segments, entryScore: s.score, fills: [f], decisionIds: [],
    };
    this.positions.set(p.id, p);
    this.pf.cashSol -= size;
    this.pf.feesSol += f.feeSol;
    this.think("act", `The owner bought $${s.symbol} by hand: ${size.toFixed(3)} ${this.unit}. I will manage the exit like my own entries.`, [{ type: "token", id: s.mint, label: "$" + s.symbol }, { type: "position", id: p.id, label: "$" + s.symbol }], 0.7, "system");
    this.out("trade.open", p);
    return p;
  }

  closeManual(id: string, pct = 1) {
    const p = this.positions.get(id);
    if (!p) return null;
    const t = this.toks.get(p.mint);
    if (!t) { this.close(p, "manual"); return p; }
    this.sell(p, Math.max(0.05, Math.min(1, pct)), "manual", t.snap);
    return p;
  }

  /* ── memory ── */
  addMemory(m: Omit<Memory, "id" | "recalls"> & { id?: string }, linkTo = true): Memory {
    const mem: Memory = { recalls: 0, ...m, id: m.id || uid("mem") };
    this.memories.set(mem.id, mem);
    this.out("memory.new", mem);
    if (linkTo) {
      const others = [...this.memories.values()].filter((o) => o.id !== mem.id);
      let n = 0;
      for (let i = others.length - 1; i >= 0 && n < 4; i--) {
        const o = others[i];
        const shared = o.segments.find((s) => mem.segments.includes(s));
        let rel: MemoryLink["rel"] | null = null;
        if (mem.mint && o.mint === mem.mint) rel = "token";
        else if (o.kind === "lesson" && shared) rel = "lesson";
        else if (shared && R.chance(0.35)) rel = n === 0 ? "follows" : "segment";
        else if (R.chance(0.012)) rel = "similar";
        if (!rel) continue;
        const l: MemoryLink = { a: mem.id, b: o.id, rel, weight: +R.range(0.3, 1).toFixed(2) };
        this.links.push(l);
        this.out("memory.link", l);
        n++;
      }
    }
    return mem;
  }

  fileTrade(p: Position): Memory {
    const d = this.decisions.find((x) => x.id === p.decisionIds[0]);
    const win = p.pnlSol > 0;
    const lesson = win
      ? p.exitReason === "floor" ? "Runner floor kept the gain; the clip paid for the ride." : "Fees kept growing the whole way; trust the fee read on this segment."
      : p.exitReason === "stop" ? "Entered on score alone; fee growth was thin. Wait for a second minute of fee growth." : "Fees stalled while price ran; the exit was right, the entry was early.";
    const body = [
      `# ${win ? "Win" : "Loss"} on $${p.symbol} (${p.name})`,
      ``,
      `**Result:** ${p.pnlSol >= 0 ? "+" : ""}${p.pnlSol.toFixed(4)} ${CHAIN[(p as CPosition).chain ?? "sol"].unit} (${p.pnlPct >= 0 ? "+" : ""}${p.pnlPct.toFixed(1)}%), peak ${p.peakPct.toFixed(1)}%, exit \`${p.exitReason}\``,
      `**Lane:** ${p.lane} · **Segments:** ${p.segments.join(", ")} · **Entry score:** ${p.entryScore}`,
      ``,
      `## Why it entered`,
      ...(d ? d.reasons.map((r) => `- ${r}`) : ["- (decision not kept)"]),
      ``,
      `## Signals at entry`,
      "| signal | value |", "| --- | --- |",
      ...(d ? Object.entries(d.signals).map(([k, v]) => `| ${k} | ${v} |`) : []),
      ``,
      `## Fills`,
      `| time | side | ${CHAIN[(p as CPosition).chain ?? "sol"].unit} | price | fee | slip | reason |`, "| --- | --- | --- | --- | --- | --- | --- |",
      ...p.fills.map((f) => `| ${new Date(f.at).toISOString().slice(11, 19)} | ${f.side} | ${f.sol.toFixed(4)} | ${f.priceSol.toExponential(3)} | ${f.feeSol.toFixed(6)} | ${f.slipPct}% | ${f.reason} |`),
      ``,
      `## Lesson`,
      lesson,
    ].join("\n");
    const m = this.addMemory({
      kind: "trade", title: `${win ? "Win" : "Loss"} $${p.symbol} ${p.pnlPct >= 0 ? "+" : ""}${p.pnlPct.toFixed(1)}%`,
      summary: `${p.lane} entry at score ${p.entryScore}; out on ${p.exitReason} at ${p.pnlPct >= 0 ? "+" : ""}${p.pnlPct.toFixed(1)}%. ${lesson}`,
      body, segments: p.segments, tags: [p.lane, p.exitReason || "exit"], importance: Math.min(1, 0.3 + Math.abs(p.pnlPct) / 60),
      valence: Math.max(-1, Math.min(1, p.pnlPct / 40)), mint: p.mint, symbol: p.symbol, positionId: p.id, pnlSol: p.pnlSol, pnlPct: p.pnlPct,
      createdAt: this.now, file: `memory/${new Date(this.now).toISOString().slice(0, 10)}/${p.id}.md`,
    });
    if (!this.quiet) {
      this.think("recall", `Filed $${p.symbol} as a ${win ? "win" : "loss"}: ${lesson}`, [{ type: "memory", id: m.id, label: m.title }, { type: "position", id: p.id, label: "$" + p.symbol }], 0.6);
      this.act("brain", "read", `FILE MEMORY  ${m.title}`, "memory:" + m.id);
    }
    if (R.chance(0.25)) {
      this.addMemory({
        kind: "lesson", title: `Lesson: ${p.segments[0]} ${win ? "pays on fee growth" : "punishes thin fees"}`, summary: lesson, body: `# Lesson\n\n${lesson}\n\nFrom $${p.symbol} (${p.pnlPct.toFixed(1)}%).`,
        segments: p.segments.slice(0, 1), tags: ["lesson"], importance: 0.7, valence: win ? 0.5 : -0.5, createdAt: this.now,
      });
    }
    return m;
  }

  segmentStats(): SegmentStat[] {
    const by = new Map<string, SegmentStat & { hold: number }>();
    for (const m of this.memories.values()) {
      if (m.kind !== "trade" || m.pnlPct === undefined) continue;
      for (const seg of m.segments) {
        const s = by.get(seg) || { segment: seg, trades: 0, wins: 0, winRate: 0, pnlSol: 0, avgPct: 0, avgHoldSec: 0, lastAt: 0, hold: 0 };
        s.trades++; if (m.pnlPct > 0) s.wins++; s.pnlSol += m.pnlSol ?? 0; s.avgPct += m.pnlPct; s.hold += R.range(60, 900); s.lastAt = Math.max(s.lastAt, m.createdAt);
        by.set(seg, s);
      }
    }
    return [...by.values()].map(({ hold, ...s }) => ({ ...s, winRate: s.wins / s.trades, avgPct: s.avgPct / s.trades, avgHoldSec: Math.round(hold / s.trades), pnlSol: +s.pnlSol.toFixed(4) })).sort((a, b) => b.trades - a.trades);
  }

  /* ── wallets ── */
  seedWallets() {
    const names = ["early.ape", "fee.reader", "cupsey-ish", "slot0", "quiet.whale", "bondhunter", "frogtrader", "night.shift", "gm.wallet", "dust.collector", "copy.me", "alpha.box", "cloud.rat", "late.exit", "mint.sniffer", "ten.x", "tiny.size", "steady.eddie"];
    for (const n of names) {
      const hits = R.int(1, 22), misses = R.int(0, 14);
      const conf = Math.round(Math.min(98, 30 + hits * 3 - misses * 2 + R.range(-6, 6)));
      const w: TrackedWallet = {
        address: addr(), label: n, source: R.pick(["top_trader", "kolscan", "smart_money", "manual"] as const), tags: R.chance(0.4) ? ["early"] : R.chance(0.5) ? ["bonding"] : [],
        addedAt: this.now - R.int(1, 9) * 86_400_000, lastActiveAt: this.now - R.int(1, 400) * 60_000, pnl12hSol: +R.range(-3, 28).toFixed(2), winRate: +R.range(0.32, 0.81).toFixed(2), trades12h: R.int(2, 140),
        confidence: Math.max(5, conf), status: conf > 75 ? "trusted" : R.chance(0.1) ? "muted" : "watching", hits, misses,
      };
      this.wallets.set(w.address, w);
    }
  }

  private walletTick() {
    const w = R.pick([...this.wallets.values()].filter((x) => x.status !== "muted"));
    const toks = [...this.toks.values()].filter((t) => !t.dead && t.chain === "sol");
    if (!w || !toks.length) return;
    const t = R.pick(toks);
    const sig: WalletSignal = { at: this.now, address: w.address, label: w.label, side: R.chance(0.7) ? "buy" : "sell", mint: t.snap.mint, symbol: t.snap.symbol, sol: +R.range(0.2, 12).toFixed(2), confidence: w.confidence };
    this.signals.unshift(sig);
    if (this.signals.length > 300) this.signals.pop();
    w.lastActiveAt = this.now;
    this.out("wallet.signal", sig);
    if (sig.side === "buy" && w.status === "trusted" && !this.quiet && this.visible(t)) {
      this.think("observe", `Trusted wallet ${w.label} bought ${sig.sol} SOL of $${sig.symbol} (confidence ${w.confidence})`, [{ type: "wallet", id: w.address, label: w.label }, { type: "token", id: t.snap.mint, label: "$" + t.snap.symbol }], 0.7, "wallets");
    }
  }

  /* ── tick ── */
  tick(dt: number) {
    this.now += dt * 1000;
    SOL_USD = Math.max(120, SOL_USD * Math.exp(R.norm() * 0.0004 * Math.sqrt(dt)));
    BNB_USD = Math.max(300, BNB_USD * Math.exp(R.norm() * 0.0003 * Math.sqrt(dt)));
    bscBlock += dt / 0.75; // ~0.75 s blocks
    // both chains live all the time, so a switch or watchOther shows a warm board at once
    for (const c of ["bsc", "sol"] as ChainId[]) {
      const alive = [...this.toks.values()].filter((t) => !t.dead && t.chain === c).length;
      if (alive < (c === this.chain ? 72 : 44) && R.chance((c === "bsc" ? 0.75 : 0.6) * dt)) this.spawnToken(0, c);
    }
    for (const t of this.toks.values()) if (!t.dead) this.stepToken(t, dt);
    for (const [mint, t] of this.toks) if (t.dead) { this.toks.delete(mint); if (this.visible(t)) this.out("trench.drop", { mint, reason: t.snap.mcapSol < CHAIN[t.chain].start * 1.036 ? "rugged" : "aged out" }); }
    if (this.running) {
      const cands = [...this.toks.values()].filter((t) => t.chain === this.chain && (t.snap.score > 55 || R.chance(0.02)));
      for (let i = 0; i < Math.min(3, cands.length); i++) if (R.chance(0.35 * dt)) this.decide(R.pick(cands));
    }
    for (const p of [...this.positions.values()]) this.manage(p);
    // portfolio
    let openVal = 0;
    for (const p of this.positions.values()) openVal += p.valueSol;
    this.pf.equitySol = this.pf.cashSol + openVal;
    this.pf.solUsd = CHAIN[this.chain].usd();
    this.pf.equityUsd = this.pf.equitySol * this.pf.solUsd;
    this.pf.goalPct = (this.pf.equityUsd / GOAL_USD) * 100;
    this.pf.open = this.positions.size;
    this.pf.winRate = this.pf.trades ? this.pf.wins / this.pf.trades : 0;
    this.pf.updatedAt = this.now;
    const last = this.equity[this.equity.length - 1];
    if (!last || this.now - last.at >= 10_000) { this.equity.push({ at: this.now, equitySol: +this.pf.equitySol.toFixed(5) }); if (this.equity.length > 5000) this.equity.shift(); }
    if (R.chance(0.15 * dt)) this.walletTick();
    if (!this.quiet) this.narrate();
    this.decisionTimes = this.decisionTimes.filter((x) => this.now - x < 60_000);
    this.evRate = this.evRate * 0.8 + (this.evCount / dt) * 0.2 * 6; // tape is ~6x busier than our sampled coins
    this.evCount = 0;
    for (const c of ["bsc", "sol"] as ChainId[]) { this.rateBy[c] = this.rateBy[c] * 0.8 + (this.evBy[c] / dt) * 0.2 * 6; this.evBy[c] = 0; }
    this.lagMs = Math.max(60, Math.round(this.lagMs * 0.9 + R.range(80, 260) * 0.1));
  }

  private narrate() {
    if (this.now > this.stateUntil) this.setState(this.positions.size ? "watching" : "watching", this.positions.size ? `${this.positions.size} open · scanning` : "scanning the tape", 0);
    if (this.now - this.lastThought > 1400 && R.chance(0.5)) {
      const hot = [...this.toks.values()].filter((t) => !t.dead && t.chain === this.chain).sort((a, b) => b.snap.score - a.snap.score).slice(0, 8);
      if (!hot.length) return;
      const t = R.pick(hot).snap;
      const ref: Ref = { type: "token", id: t.mint, label: "$" + t.symbol };
      const roll = R.r();
      if (roll < 0.4) {
        this.setState("thinking", `reading $${t.symbol}`, 1800);
        this.think("observe", `$${t.symbol}: fees ${t.fees.totalSol.toFixed(this.chain === "bsc" ? 3 : 2)} ${this.unit}, ${t.fees.growth.toFixed(2)}x growth, ${t.traders.buyersM5} buyers in 5m, score ${t.score}`, [ref], 0.45);
      } else if (roll < 0.62) {
        const mems = [...this.memories.values()].filter((m) => m.segments.some((s) => t.segments.includes(s))).slice(-3);
        if (mems.length) {
          const wins = mems.filter((m) => (m.pnlPct ?? 0) > 0).length;
          for (const m of mems) { m.recalls++; m.lastRecallAt = this.now; this.out("memory.recall", { id: m.id, by: "trench" }); }
          this.setState("thinking", `recalling ${t.segments[0]}`, 1800);
          this.think("recall", `Recalled ${mems.length} ${t.segments[0]} trades for $${t.symbol}: ${wins} won`, [ref, ...mems.map((m): Ref => ({ type: "memory", id: m.id, label: m.title }))], 0.55);
        }
      } else if (roll < 0.72 && t.flags.length) {
        this.think("warn", `$${t.symbol} flagged ${t.flags.join(", ").toLowerCase().replace(/_/g, " ")}`, [ref], 0.6);
      } else if (roll < 0.86) {
        const p = [...this.positions.values()][0];
        if (p) this.think("think", `Holding $${p.symbol} ${p.pnlPct >= 0 ? "+" : ""}${p.pnlPct.toFixed(1)}% (${p.state}); fees still ${this.toks.get(p.mint)?.snap.fees.growth.toFixed(2)}x`, [{ type: "position", id: p.id, label: "$" + p.symbol }, { type: "token", id: p.mint, label: "$" + p.symbol }], 0.5);
      }
    }
    if (this.now - this.lastAction > 5200 && R.chance(0.4)) {
      const hot = [...this.toks.values()].filter((t) => !t.dead && t.chain === this.chain).sort((a, b) => b.snap.score - a.snap.score).slice(0, 6);
      if (hot.length) { const t = R.pick(hot).snap; this.act("trenches", "scan", `SCAN $${t.symbol}`, "token:" + t.mint); }
    }
  }

  status(): CTrenchStatus {
    const on = (c: ChainId) => c === this.chain || this.watchOther;
    const solLag = this.lagMs, bscLag = Math.max(40, Math.round(this.lagMs * 0.8));
    return {
      running: this.running, mode: this.pf.mode, strategy: this.strategy,
      sources: { tape: "live", rpc: true, pumpportal: on("sol"), gmgn: false, x: true }, tracked: [...this.toks.values()].filter((t) => !t.dead && this.visible(t)).length,
      eventsPerSec: Math.round(this.evRate), lagMs: this.chain === "bsc" ? bscLag : solLag, decisionsPerMin: this.decisionTimes.length, since: this.now - 3 * 3600_000,
      chain: this.chain, unit: this.unit, watchOther: this.watchOther, liveAllowed: this.chain !== "bsc",
      chains: {
        bsc: { on: on("bsc"), rpc: "public pool", source: on("bsc") ? "ws" : "off", eventsPerSec: on("bsc") ? Math.round(this.rateBy.bsc) : 0, lagMs: bscLag, lastBlock: Math.floor(bscBlock) },
        sol: { on: on("sol"), rpc: "public", eventsPerSec: on("sol") ? Math.round(this.rateBy.sol) : 0, lagMs: solLag },
      },
    };
  }

  /** Emit changed tokens, throttled to one event per mint per second. */
  flushTokens() {
    for (const t of this.toks.values()) {
      if (!t.dirty || this.now - t.lastEmit < 1000 || !this.visible(t)) continue;
      t.dirty = false; t.lastEmit = this.now;
      this.out("trench.token", t.snap);
    }
  }
}
