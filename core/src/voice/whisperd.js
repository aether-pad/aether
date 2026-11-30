/**
 * whisperd.js — builds and runs aether-whisper (helper/whisper.c), whisper.cpp
 * with the speech model kept loaded between utterances. Compiled on this Mac with
 * clang against the whisper-cpp that Homebrew installed (the same library
 * whisper-cli uses), and rebuilt whenever the source or the library changes.
 *
 * Pipes only: no port, no socket, no file. When it cannot be built (no clang, no
 * headers) or it dies, stt.js simply goes back to one whisper-cli per utterance.
 * It quits after a while without work so the model's memory is given back.
 */
import { spawn, execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, renameSync, rmSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "helper", "whisper.c");
const PREFIXES = ["/opt/homebrew", "/usr/local"];

/** Where whisper.h and libwhisper live (Homebrew on Apple silicon or Intel). */
export function findWhisperLib(prefixes = PREFIXES) {
  for (const p of prefixes) {
    if (existsSync(join(p, "include", "whisper.h")) && existsSync(join(p, "include", "ggml-backend.h")) && existsSync(join(p, "lib", "libwhisper.dylib"))) return p;
  }
  return null;
}

export function createWhisperd({ paths, log, idleMs = 10 * 60_000, clang = "/usr/bin/clang", prefixes = PREFIXES, src = SRC }) {
  const binDir = join(paths.home, "bin");
  const bin = join(binDir, "aether-whisper");
  const stamp = bin + ".sha";
  let broken = null;      // why it cannot be used (build failed); cleared by a new source/library
  let building = null;
  let proc = null;        // { child, model, ready, jobs: Map, buf }
  let idleTimer = null;

  const libStamp = (p) => { try { return String(statSync(join(p, "lib", "libwhisper.dylib")).mtimeMs); } catch { return ""; } };
  const hash = (p) => createHash("sha256").update(readFileSync(src)).update(p || "").update(libStamp(p)).digest("hex");
  const built = () => { const p = findWhisperLib(prefixes); try { return !!p && existsSync(bin) && readFileSync(stamp, "utf8").trim() === hash(p); } catch { return false; } };
  /** Could it run here at all? */
  const possible = () => !!findWhisperLib(prefixes) && (built() || existsSync(clang));

  function build() {
    if (built()) return Promise.resolve(bin);
    if (building) return building;
    building = (async () => {
      const p = findWhisperLib(prefixes);
      if (!p) throw new Error("whisper-cpp headers not found (brew install whisper-cpp)");
      if (!existsSync(clang)) throw new Error("clang is missing (xcode-select --install)");
      const h = hash(p);
      if (broken?.hash === h) throw new Error(broken.msg);
      mkdirSync(binDir, { recursive: true, mode: 0o700 });
      const next = `${bin}.new-${process.pid}`;
      log?.info?.("building the fast speech helper");
      try {
        await new Promise((resolve, reject) => execFile(clang, ["-O2", "-o", next, src, `-I${p}/include`, `-L${p}/lib`, "-lwhisper", "-lggml", "-lggml-base", `-Wl,-rpath,${p}/lib`], { timeout: 120_000 }, (e, _o, se) => (e ? reject(Object.assign(e, { stderr: se })) : resolve())));
        chmodSync(next, 0o700);
        renameSync(next, bin);
        writeFileSync(stamp, h, { mode: 0o600 });
        broken = null;
        return bin;
      } catch (e) {
        rmSync(next, { force: true });
        const msg = "fast speech helper did not compile: " + String(e.stderr || e.message).split("\n").filter((l) => /error/.test(l)).slice(0, 2).join(" ").slice(0, 200);
        broken = { hash: h, msg };
        throw new Error(msg);
      }
    })().finally(() => { building = null; });
    return building;
  }

  function stop() {
    clearTimeout(idleTimer); idleTimer = null;
    const p = proc; proc = null;
    if (!p) return;
    for (const j of p.jobs.values()) j.reject(Object.assign(new Error("speech helper stopped"), { code: "E_STOPPED" }));
    p.jobs.clear();
    try { p.child.stdin.end(); } catch {}
    setTimeout(() => { try { p.child.kill("SIGKILL"); } catch {} }, 1500).unref?.();
  }

  function touch() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { if (proc && !proc.jobs.size) { log?.info?.("speech model unloaded (idle)"); stop(); } }, idleMs);
    idleTimer.unref?.();
  }

  async function ensure(model, threads) {
    if (proc && proc.model === model && !proc.dead) return proc;
    stop();
    const exe = await build();
    const child = spawn(exe, [model, String(threads)], { stdio: ["pipe", "pipe", "ignore"] });
    let readyResolve, readyReject;
    const p = { child, model, jobs: new Map(), buf: "", dead: false, ready: new Promise((r, j) => { readyResolve = r; readyReject = j; }) };
    p.ready.catch(() => {});
    child.stdin.on("error", () => {});
    child.stdout.on("data", (d) => {
      p.buf += d;
      let nl;
      while ((nl = p.buf.indexOf("\n")) >= 0) {
        const line = p.buf.slice(0, nl); p.buf = p.buf.slice(nl + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        if ("ready" in m) { if (m.ready) readyResolve(m); else readyReject(new Error(m.error || "the speech model did not load")); continue; }
        const job = p.jobs.get(m.id);
        if (!job) continue;
        p.jobs.delete(m.id);
        if (m.error) job.reject(Object.assign(new Error(m.error === "aborted" ? "aborted" : m.error), { code: m.error === "aborted" ? "ABORTED" : "E_STT" }));
        else job.resolve({ text: String(m.text || "").trim(), conf: m.conf, nsp: m.nsp, ms: m.ms });
      }
    });
    const died = (why) => {
      if (p.dead) return;
      p.dead = true;
      readyReject(new Error(why));
      for (const j of p.jobs.values()) j.reject(new Error(why));
      p.jobs.clear();
      if (proc === p) proc = null;
    };
    child.on("error", (e) => died(e.message));
    child.on("close", (code) => died(`speech helper exited (${code})`));
    proc = p;
    await Promise.race([p.ready, new Promise((_, j) => setTimeout(() => j(new Error("the speech model took too long to load")), 60_000).unref?.())]);
    return p;
  }

  /**
   * PCM (Int16Array, 16 kHz mono) → { text, conf, nsp, ms }.
   * opts: { model (path), threads, beam, language, prompt, signal }
   */
  async function transcribe(pcm, { model, threads = 4, beam = false, language = "en", prompt = "", signal } = {}) {
    if (signal?.aborted) throw Object.assign(new Error("aborted"), { code: "ABORTED" });
    const p = await ensure(model, threads);
    if (signal?.aborted) throw Object.assign(new Error("aborted"), { code: "ABORTED" }); // given up while the model loaded
    touch();
    const id = randomUUID().slice(0, 12);
    const lang = /^[a-z]{2,3}$|^auto$/.test(language || "") ? language : "en";
    const p64 = prompt ? Buffer.from(String(prompt).slice(0, 1200), "utf8").toString("base64") : "-";
    return new Promise((resolve, reject) => {
      const onAbort = () => { try { p.child.stdin.write(`X ${id}\n`); } catch {} };
      const timer = setTimeout(() => { onAbort(); p.jobs.delete(id); reject(new Error("transcription timed out")); }, Math.max(20_000, (pcm.length / 16000) * 6000));
      timer.unref?.();
      const done = (fn) => (v) => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); touch(); fn(v); };
      p.jobs.set(id, { resolve: done(resolve), reject: done(reject) });
      signal?.addEventListener("abort", onAbort, { once: true });
      const bytes = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
      p.child.stdin.write(`T ${id} ${pcm.length} ${beam ? 1 : 0} ${lang} ${p64}\n`);
      p.child.stdin.write(bytes);
    });
  }

  return {
    build, built, possible, transcribe, stop,
    running: () => !!proc && !proc.dead,
    warm: (model, threads) => ensure(model, threads).then(() => true, () => false),
    error: () => broken?.msg || null,
  };
}
