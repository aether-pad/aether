/**
 * ears.js — builds and runs the small native audio helper (helper/main.swift).
 * The helper is compiled on this Mac from the source in this repo the first
 * time voice is used, and rebuilt whenever that source changes. It talks to
 * the daemon over pipes only.
 */
import { spawn, execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, renameSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { frames } from "./vad.js";

const SRC_DEFAULT = join(dirname(fileURLToPath(import.meta.url)), "helper", "main.swift");
const PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>app.aether.ears</string>
<key>CFBundleName</key><string>Aether</string>
<key>NSMicrophoneUsageDescription</key><string>Aether listens when you turn voice on, so you can talk to your agent. Audio is transcribed on this Mac and never recorded.</string>
</dict></plist>
`;

const exec = (cmd, args, opts = {}) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout: 180_000, ...opts }, (err, stdout, stderr) => (err ? reject(Object.assign(err, { stderr })) : resolve(stdout)));
});

/**
 * Core Audio errors as the helper (or an older build of it) reports them → a sentence for the owner.
 * "The operation couldn't be completed. (com.apple.coreaudio.avfaudio error -10875.)" →
 * "The microphone or speaker could not be started (macOS audio error -10875). …"
 */
export function plainAudioError(msg) {
  const s = String(msg || "").trim();
  const m = /error (-?\d+)/.exec(s);
  const code = m ? Number(m[1]) : null;
  const tip = "Check System Settings → Sound (input and output), unplug and replug a headset, or turn echo cancellation off in Voice settings.";
  if (code === -10875 || /-10875/.test(s)) return `The microphone or speaker could not be started (macOS audio error -10875). ${tip}`;
  if (code === -10868) return `The audio device does not support the format Aether asked for (macOS audio error -10868). ${tip}`;
  if (code === -10851) return `The audio device refused a setting (macOS audio error -10851). ${tip}`;
  if (/no microphone/i.test(s)) return "No microphone found. Connect one or pick an input in System Settings → Sound.";
  if (/permission/i.test(s)) return "Aether is not allowed to use the microphone (System Settings → Privacy & Security → Microphone).";
  if (/^the operation couldn.t be completed/i.test(s) && code !== null) return `macOS audio error ${code}. ${tip}`;
  return s ? s[0].toUpperCase() + s.slice(1) : "The audio helper failed.";
}

export function createEars({ paths, log, src = SRC_DEFAULT, swiftcPath = null }) {
  const SRC = src;
  const binDir = join(paths.home, "bin");
  const bin = join(binDir, "aether-ears");
  const stamp = bin + ".sha";
  const swiftc = () => [swiftcPath, "/usr/bin/swiftc"].filter(Boolean).find((p) => existsSync(p)) || null;
  const srcHash = () => createHash("sha256").update(readFileSync(SRC)).update(PLIST).digest("hex");
  const built = () => { try { return existsSync(bin) && readFileSync(stamp, "utf8").trim() === srcHash(); } catch { return false; } };
  /** A helper is installed but was built from older source: it must be rebuilt before use. */
  const stale = () => existsSync(bin) && !built();
  let building = null;

  /** Compile the helper if needed. → path of the binary. */
  function build() {
    if (built()) return Promise.resolve(bin);
    if (building) return building;
    building = (async () => {
      const sc = swiftc();
      if (!sc) throw new Error("the Swift compiler is missing — install Xcode Command Line Tools (xcode-select --install)");
      mkdirSync(binDir, { recursive: true, mode: 0o700 });
      const plist = join(binDir, "aether-ears.plist");
      writeFileSync(plist, PLIST, { mode: 0o600 });
      const hash = srcHash();
      log.info(existsSync(bin) ? "rebuilding the audio helper (its source changed)" : "building the audio helper");
      // Built next to the old one and swapped in by rename, so a helper that is running keeps its file.
      const next = `${bin}.new-${process.pid}`;
      try {
        await exec(sc, ["-O", SRC, "-o", next, "-Xlinker", "-sectcreate", "-Xlinker", "__TEXT", "-Xlinker", "__info_plist", "-Xlinker", plist]);
        chmodSync(next, 0o700);
        renameSync(next, bin);
      } catch (e) {
        rmSync(next, { force: true });
        throw new Error("audio helper did not compile: " + String(e.stderr || e.message).split("\n").filter((l) => l && !/warning:|^\s*[|`]/.test(l)).slice(-3).join(" "));
      }
      writeFileSync(stamp, hash, { mode: 0o600 });
      return bin;
    })().finally(() => { building = null; });
    return building;
  }

  /** Microphone permission as macOS sees it: authorized | denied | restricted | notDetermined | unknown. */
  async function permission({ request = false } = {}) {
    try { return JSON.parse(await exec(await build(), [request ? "--request" : "--check"], { timeout: request ? 120_000 : 10_000 })).mic; }
    catch { return "unknown"; }
  }

  /**
   * Start the helper. → { speak, play, stop, pause, resume, volume, close, ready (promise → {echoCancel}) }
   * onFrame(Int16Array of 320 samples), onEvent({ev, …}), onExit(code).
   */
  async function open({ mic = true, echoCancel = true, onFrame, onEvent, onExit }) {
    const exe = await build();
    const args = [];
    if (!mic) args.push("--no-mic"); else if (!echoCancel) args.push("--raw");
    const child = spawn(exe, args, { stdio: ["pipe", "pipe", "pipe"] });
    let rest = new Int16Array(0), errBuf = "", closed = false, odd = null;
    let readyResolve, readyReject;
    const ready = new Promise((r, j) => { readyResolve = r; readyReject = j; });
    ready.catch(() => {});

    child.stdout.on("data", (chunk) => {
      // Bytes → whole 16-bit samples → whole 20 ms frames.
      if (odd) { chunk = Buffer.concat([odd, chunk]); odd = null; }
      if (chunk.length % 2) { odd = chunk.subarray(chunk.length - 1); chunk = chunk.subarray(0, chunk.length - 1); }
      const samples = new Int16Array(rest.length + chunk.length / 2);
      samples.set(rest);
      for (let i = 0, j = rest.length; i < chunk.length; i += 2, j++) samples[j] = chunk.readInt16LE(i);
      const [fs, remainder] = frames(samples);
      rest = remainder.slice();
      for (const f of fs) onFrame?.(f);
    });
    child.stderr.on("data", (d) => {
      errBuf += d;
      let nl;
      while ((nl = errBuf.indexOf("\n")) >= 0) {
        const line = errBuf.slice(0, nl).trim(); errBuf = errBuf.slice(nl + 1);
        if (!line.startsWith("{")) continue; // system audio chatter
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        if (ev.ev === "ready") readyResolve(ev);
        if (ev.ev === "warn") log.warn("audio helper:", ev.msg);
        if (ev.ev === "error") {
          log.warn("audio helper:", ev.msg + (ev.detail && ev.detail !== ev.msg ? ` [${ev.detail}]` : ""));
          if (ev.code !== "voice_processing") readyReject(Object.assign(new Error(plainAudioError(ev.msg)), { code: ev.code, raw: ev.msg }));
        }
        onEvent?.(ev);
      }
    });
    child.on("error", (e) => { readyReject(e); });
    child.on("close", (code) => { closed = true; readyReject(new Error(`audio helper exited (${code})`)); onExit?.(code); });
    child.stdin.on("error", () => {});
    const send = (line) => { if (!closed && child.stdin.writable) child.stdin.write(line + "\n"); };

    return {
      ready,
      /** Speak with the built-in voice, synthesised inside the helper. */
      speak: (id, text, { voice = "", rate = 0.5, pitch = 1, pauseMs = 0 } = {}) => send(`say\t${id}\t${Buffer.from(String(text), "utf8").toString("base64")}\t${voice}\t${rate}\t${pitch}\t${Math.round(pauseMs)}`),
      play: (id, file) => send(`play\t${id}\t${file}`),
      stop: () => send("stop"),
      /** Let the sentence that is playing finish, drop the rest; the helper answers with cut_done. */
      cut: () => send("cut"),
      pause: () => send("pause"),
      resume: () => send("resume"),
      volume: (v) => send(`volume\t${v}`),
      close: () => { if (closed) return; closed = true; try { child.stdin.end(); } catch {} setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 800).unref(); },
      get closed() { return closed; },
    };
  }

  /** Installed macOS voices: { default, voices: [{ name, id, lang, quality }] }. */
  async function voices() {
    try { return JSON.parse(await exec(await build(), ["--voices"], { timeout: 15_000 })); }
    catch { return { default: "", voices: [] }; }
  }

  /** Set the audio up like a live session and report how it went, without capturing anything. */
  async function probe({ echoCancel = true } = {}) {
    const exe = await build();
    return new Promise((resolve) => {
      execFile(exe, ["--probe", ...(echoCancel ? [] : ["--raw"])], { timeout: 15_000 }, (err, _out, stderr) => {
        const evs = String(stderr || "").split("\n").filter((l) => l.startsWith("{")).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
        const p = evs.find((e) => e.ev === "probe"), e = evs.find((x) => x.ev === "error"), w = evs.find((x) => x.ev === "warn");
        if (p) resolve({ ok: true, echoCancel: !!p.echoCancel, inRate: p.inRate, outRate: p.outRate, ...(w ? { warning: w.msg } : {}) });
        else resolve({ ok: false, error: plainAudioError(e?.msg || err?.message), code: e?.code || null });
      });
    });
  }

  return { build, built, stale, permission, open, voices, probe, canBuild: () => built() || !!swiftc(), bin };
}
