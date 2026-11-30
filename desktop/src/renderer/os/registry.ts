/** registry.ts — every app Aether can open: title, default size, palette words. */
import type { AppId } from "../../../../shared/contract.ts";

export interface AppMeta { id: AppId; title: string; size: [number, number]; min: [number, number]; words: string; dock: boolean; group: "fly" | "mind" | "intel" | "system" }

const m = (id: AppId, title: string, size: [number, number], min: [number, number], words: string, group: AppMeta["group"], dock = true): AppMeta => ({ id, title, size, min, words, group, dock });

export const APPS: Record<AppId, AppMeta> = {
  trenches: m("trenches", "Feed", [880, 640], [520, 300], "feed board departures tokens coins lanes pump fresh momentum bonding", "fly"),
  positions: m("positions", "Positions", [720, 560], [460, 300], "trades pnl equity goal portfolio close", "fly"),
  launch: m("launch", "Launch", [860, 680], [480, 360], "cook launch coin token create pump bonk bags proposals ledger dry run", "fly"),
  vault: m("vault", "Vault", [780, 640], [460, 340], "vault bundle wallets seed recovery phrase transfer fund sweep gmgn withdraw", "fly"),
  simlab: m("simlab", "Sim Lab", [920, 620], [560, 360], "simulation strategies backtest replay tapes", "fly"),
  brain: m("brain", "Brain", [880, 640], [480, 340], "memory graph cells neurons", "mind"),
  memory: m("memory", "Memory", [560, 640], [400, 300], "memory detail record", "mind"),
  chat: m("chat", "Chat", [560, 680], [380, 320], "talk ask agent conversation", "mind"),
  recorder: m("recorder", "Recorder", [640, 480], [420, 240], "flight recorder thoughts decisions logs", "mind"),
  x: m("x", "X", [460, 640], [340, 300], "twitter posts tracker watches", "intel"),
  kolscan: m("kolscan", "KOLscan", [620, 600], [420, 300], "kol leaderboard wallets profit", "intel"),
  wallets: m("wallets", "Wallets", [640, 560], [420, 300], "tracked wallets copy signals confidence", "intel"),
  voice: m("voice", "Voice", [780, 620], [360, 320], "microphone speech talk listen wake word push to talk whisper model", "system"),
  telegram: m("telegram", "Telegram", [460, 620], [360, 320], "telegram bot pair chat phone remote", "system"),
  remote: m("remote", "Remote", [700, 660], [420, 340], "phone remote pair relay devices permissions authenticator code notifications", "system"),
  skills: m("skills", "Skills", [620, 520], [420, 300], "tools abilities gmgn", "system"),
  keys: m("keys", "Keys", [520, 520], [400, 300], "api keys secrets keychain", "system"),
  settings: m("settings", "Settings", [640, 620], [440, 320], "config parameters engine models onboarding", "system"),
  security: m("security", "Security", [520, 520], [400, 300], "ports socket checks lock", "system"),
  files: m("files", "Files", [640, 520], [420, 300], "workspace documents reports", "system"),
  terminal: m("terminal", "Terminal", [600, 400], [400, 240], "terminal", "system", false),
};

export const DOCK_ORDER: AppId[] = ["trenches", "positions", "launch", "vault", "simlab", "brain", "memory", "chat", "recorder", "x", "kolscan", "wallets", "voice", "telegram", "remote", "skills", "keys", "settings", "security", "files"];
