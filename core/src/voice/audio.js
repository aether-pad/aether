/**
 * audio.js — converting audio files for voice notes, with what this Mac has.
 *
 *   decode  any file → 16 kHz mono 16-bit PCM (for Whisper)
 *           ffmpeg when installed; otherwise afconvert. afconvert reads MP3, M4A/AAC, WAV, AIFF,
 *           CAF and, on macOS 26, Ogg/Opus too (checked: Telegram-style OGG/Opus decodes and
 *           transcribes). Older macOS cannot read Opus without ffmpeg.
 *   encode  WAV/AIFF → a Telegram voice note. Telegram's sendVoice takes OGG/Opus, MP3 or M4A.
 *           ffmpeg (libopus) makes OGG/Opus; without it afconvert makes M4A/AAC (afconvert
 *           cannot write Ogg/Opus: it fails with 'pck?').
 *
 * Files go in the caller's temp folder and are the caller's to delete.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { readWav, wavBytes } from "./stt.js";

const FFMPEG = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"];
const AFCONVERT = "/usr/bin/afconvert";

export const ffmpegPath = () => FFMPEG.find((p) => existsSync(p)) || null;

function run(cmd, args, { timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`${cmd.split("/").pop()} timed out`)); }, timeoutMs);
    child.stderr.on("data", (d) => { err += d; if (err.length > 4000) err = err.slice(-4000); });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`${cmd.split("/").pop()} exited ${code}: ${err.trim().split("\n").slice(-1)[0]?.slice(0, 160) || ""}`)); });
  });
}

/** Audio file → Int16Array at 16 kHz mono. */
export async function decodeToPcm16k(file, tmpDir) {
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const out = join(tmpDir, `dec-${randomUUID()}.wav`);
  try {
    const ff = ffmpegPath();
    if (ff) await run(ff, ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", file, "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-f", "wav", out]);
    else {
      try { await run(AFCONVERT, ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", file, out]); }
      catch (e) { throw new Error(`this Mac cannot read that audio without ffmpeg (brew install ffmpeg): ${e.message}`); }
    }
    return readWav(readFileSync(out));
  } finally { rmSync(out, { force: true }); }
}

/**
 * A WAV/AIFF/MP3 file → a voice note Telegram plays as one. → { file, mime, name, format }
 * An MP3 is sent as it is (sendVoice accepts MP3).
 */
export async function encodeVoiceNote(file, tmpDir, { kind } = {}) {
  if (kind === "mp3" || /\.mp3$/i.test(file)) return { file, mime: "audio/mpeg", name: "reply.mp3", format: "mp3", owned: false };
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const ff = ffmpegPath();
  if (ff) {
    const out = join(tmpDir, `vn-${randomUUID()}.ogg`);
    await run(ff, ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", file, "-ac", "1", "-ar", "48000", "-c:a", "libopus", "-b:a", "32k", "-application", "voip", out]);
    return { file: out, mime: "audio/ogg", name: "reply.ogg", format: "ogg", owned: true };
  }
  const out = join(tmpDir, `vn-${randomUUID()}.m4a`);
  await run(AFCONVERT, ["-f", "m4af", "-d", "aac", "-c", "1", "-b", "48000", file, out]);
  return { file: out, mime: "audio/mp4", name: "reply.m4a", format: "m4a", owned: true };
}

/** Raw 16-bit little-endian mono PCM at `rate` → a WAV file. */
export function pcmToWavFile(pcmBytes, rate, tmpDir) {
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const out = join(tmpDir, `pcm-${randomUUID()}.wav`);
  const even = pcmBytes.length - (pcmBytes.length % 2);
  const copy = Buffer.from(pcmBytes.subarray(0, even));
  writeFileSync(out, wavBytes(new Int16Array(copy.buffer, copy.byteOffset, even / 2), rate), { mode: 0o600 });
  return out;
}

/** Any audio file → mono float 22.05 kHz WAV, the one format the audio helper plays. */
export async function toHelperWav(file, tmpDir) {
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const out = join(tmpDir, `s-${randomUUID()}.wav`);
  await run(AFCONVERT, ["-f", "WAVE", "-d", "LEF32@22050", "-c", "1", file, out]);
  return out;
}
