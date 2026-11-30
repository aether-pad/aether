/**
 * The audio helper's life cycle and the audio conversions, without a microphone:
 * a changed helper source is rebuilt (by rename, never in place) and the daemon does it
 * on start; Core Audio errors read as sentences; voice notes convert with the tools this
 * Mac has.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, copyFileSync, mkdirSync, chmodSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createEars, plainAudioError } from "../src/voice/ears.js";
import { decodeToPcm16k, encodeVoiceNote, ffmpegPath, pcmToWavFile } from "../src/voice/audio.js";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "voice", "helper", "main.swift");
const log = Object.assign(() => {}, { info() {}, warn() {}, error() {} });

function fakeSwiftc(dir) {
  // Writes a tiny "binary" whose content is the hash of the source it was given.
  const p = join(dir, "swiftc");
  writeFileSync(p, `#!/bin/sh\nsrc="$2"; out="$4"\n/usr/bin/shasum -a 256 "$src" | cut -c1-16 > "$out"\n`);
  chmodSync(p, 0o755);
  return p;
}

test("plain words for Core Audio failures", () => {
  assert.match(plainAudioError("The operation couldn’t be completed. (com.apple.coreaudio.avfaudio error -10875.)"), /^The microphone or speaker could not be started \(macOS audio error -10875\)\. Check System Settings → Sound/);
  assert.match(plainAudioError("the microphone or speaker could not be started (macOS audio error -10875)"), /-10875/);
  assert.match(plainAudioError("no microphone found"), /^No microphone found/);
  assert.match(plainAudioError("microphone permission is denied"), /Privacy & Security/);
  assert.equal(plainAudioError("something odd"), "Something odd");
});

test("a changed helper source is rebuilt, swapped in by rename", async () => {
  const home = mkdtempSync(join(tmpdir(), "aether-ears-"));
  try {
    const src = join(home, "main.swift");
    copyFileSync(SRC, src);
    const ears = createEars({ paths: { home }, log, src, swiftcPath: fakeSwiftc(home) });
    assert.equal(ears.built(), false);
    assert.equal(ears.stale(), false, "nothing installed is not stale, it is missing");
    await ears.build();
    assert.equal(ears.built(), true);
    const first = readFileSync(ears.bin, "utf8"), firstIno = statSync(ears.bin).ino;
    writeFileSync(src, readFileSync(src, "utf8") + "\n// a fix\n");
    assert.equal(ears.stale(), true, "the source changed under the installed helper");
    await ears.build();
    assert.equal(ears.built(), true);
    assert.notEqual(readFileSync(ears.bin, "utf8"), first, "rebuilt from the new source");
    assert.notEqual(statSync(ears.bin).ino, firstIno, "a new file, so a running helper keeps its own");
    assert.equal(existsSync(`${ears.bin}.new-${process.pid}`), false, "no leftovers");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("a failed compile leaves the old helper in place", async () => {
  const home = mkdtempSync(join(tmpdir(), "aether-ears-"));
  try {
    const src = join(home, "main.swift");
    copyFileSync(SRC, src);
    const good = fakeSwiftc(home);
    const ears = createEars({ paths: { home }, log, src, swiftcPath: good });
    await ears.build();
    const before = readFileSync(ears.bin, "utf8");
    writeFileSync(good, "#!/bin/sh\necho 'main.swift:1:1: error: nope' >&2\nexit 1\n");
    writeFileSync(src, readFileSync(src, "utf8") + "\n// broken\n");
    await assert.rejects(ears.build(), /audio helper did not compile: main.swift:1:1: error: nope/);
    assert.equal(readFileSync(ears.bin, "utf8"), before);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

const swiftc = existsSync("/usr/bin/swiftc") && spawnSync("/usr/bin/swiftc", ["--version"], { timeout: 20_000 }).status === 0;

test("the daemon rebuilds a stale helper on start (real compiler)", { skip: !swiftc && "no Swift compiler", timeout: 300_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "aether-earsd-"));
  const prev = process.env.AETHER_HOME;
  process.env.AETHER_HOME = home; process.env.AETHER_KEYCHAIN = "memory";
  try {
    // An old helper as the owner has it: a binary and a stamp of some older source.
    mkdirSync(join(home, "bin"), { recursive: true });
    writeFileSync(join(home, "bin", "aether-ears"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    writeFileSync(join(home, "bin", "aether-ears.sha"), createHash("sha256").update("older source").digest("hex"));
    const { startDaemon } = await import("../src/daemon.js");
    const d = await startDaemon({ quiet: true, modules: ["sys", "llm", "voice"] });
    try {
      const want = createEars({ paths: { home }, log });
      const end = Date.now() + 240_000;
      while (!want.built() && Date.now() < end) await new Promise((r) => setTimeout(r, 250));
      assert.equal(want.built(), true, "rebuilt from the current source without any call");
      const out = spawnSync(want.bin, ["--check"], { encoding: "utf8", timeout: 10_000 });
      assert.match(out.stdout, /^\{"mic":"\w+"\}/, "and it is a real helper");
    } finally { await d.stop(); }
  } finally { process.env.AETHER_HOME = prev; rmSync(home, { recursive: true, force: true }); }
});

const mac = process.platform === "darwin" && existsSync("/usr/bin/say") && existsSync("/usr/bin/afconvert");

test("voice notes: Mac speech → a note Telegram accepts → back to 16 kHz PCM", { skip: !mac && "needs macOS say and afconvert" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "aether-audio-"));
  try {
    const aiff = join(dir, "s.aiff");
    assert.equal(spawnSync("/usr/bin/say", ["-o", aiff], { input: "Two positions are open.", timeout: 20_000 }).status, 0);
    const note = await encodeVoiceNote(aiff, dir);
    assert.ok(existsSync(note.file) && statSync(note.file).size > 500);
    if (ffmpegPath()) assert.deepEqual([note.format, note.mime], ["ogg", "audio/ogg"], "OGG/Opus with ffmpeg");
    else assert.deepEqual([note.format, note.mime], ["m4a", "audio/mp4"], "M4A without it");
    const pcm = await decodeToPcm16k(note.file, dir);
    assert.ok(pcm.length > 16000 * 0.8, `about a second or more of audio (${pcm.length} samples)`);
    let peak = 0; for (const x of pcm) peak = Math.max(peak, Math.abs(x));
    assert.ok(peak > 1000, "and it is not silence");
    const mp3 = await encodeVoiceNote(join(dir, "x.mp3"), dir);
    assert.equal(mp3.format, "mp3", "an MP3 is sent as it is");
    const wav = pcmToWavFile(Buffer.alloc(4800), 24000, dir);
    assert.equal(readFileSync(wav).readUInt32LE(24), 24000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
