/**
 * vad.js — is somebody talking? Pure functions over 20 ms frames of 16 kHz
 * mono PCM, so it can be tested without a microphone.
 *
 * Energy against an adaptive noise floor. The floor drops quickly and climbs
 * slowly, so a fan or traffic becomes "silence" within a few seconds while a
 * voice never does. Speech only starts after enough loud frames in a short
 * window that also look voiced (low zero-crossing rate), which rejects key
 * clicks, door slams and hiss. While Aether itself is speaking the bar is higher.
 */
export const RATE = 16000;
export const FRAME_MS = 20;
export const FRAME = (RATE * FRAME_MS) / 1000; // 320 samples

export const VAD_DEFAULTS = {
  marginDb: 9,          // how far above the noise floor counts as voice
  minDb: -52,           // never treat anything quieter than this as voice
  onsetFrames: 6,       // loud frames needed…
  onsetWindow: 10,      // …within this many frames to call it speech
  voicedFrames: 2,      // of which this many must look voiced
  prerollMs: 400,       // audio kept from before the onset
  speakingMarginDb: 7,  // extra margin while Aether's own voice is playing
  speakingOnsetFrames: 11,
  speakingOnsetWindow: 15,
};

/** RMS level of a frame in dBFS (0 = full scale; silence ≈ -96). */
export function rmsDb(frame) {
  let sum = 0;
  for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
  const rms = Math.sqrt(sum / (frame.length || 1)) / 32768;
  return rms > 0 ? Math.max(-96, 20 * Math.log10(rms)) : -96;
}

/** Fraction of adjacent samples that change sign: low for vowels, high for hiss. */
export function zcr(frame) {
  let n = 0;
  for (let i = 1; i < frame.length; i++) if ((frame[i] >= 0) !== (frame[i - 1] >= 0)) n++;
  return n / (frame.length || 1);
}

/** 0..1 meter value for the UI. */
export const levelOf = (db) => Math.max(0, Math.min(1, (db + 60) / 50));

export function createVad(options = {}) {
  const o = { ...VAD_DEFAULTS, ...options };
  const prerollLen = Math.ceil(o.prerollMs / FRAME_MS);
  let floor = -60, inSpeech = false, speaking = false, silenceMs = 0, speechMs = 0, voicedMs = 0;
  let recent = [];   // [{loud, voiced}] for the onset window
  let window = [];   // levels of the last two seconds
  let preroll = [];  // last frames before speech

  function push(frame) {
    const db = rmsDb(frame);
    // Floor: follow drops at once, creep up 1 dB/s in silence and 0.1 dB/s during speech.
    if (db < floor) floor += (db - floor) * 0.25;
    else floor += Math.min(db - floor, inSpeech ? 0.002 : 0.02);
    // A new steady sound (fan, hum, engine) never dips; speech does, between syllables. So when
    // the quietest moment of the last two seconds sits well above the floor, the room got louder.
    window.push(db); if (window.length > 100) window.shift();
    if (window.length === 100) { let lo = 0; for (const x of window) if (x < lo) lo = x; if (lo > floor + 3) floor += (lo - floor) * 0.1; }
    floor = Math.max(-90, Math.min(-20, floor));

    const margin = o.marginDb + (speaking ? o.speakingMarginDb : 0);
    // Staying in speech is easier than starting it (hysteresis), so soft word endings are kept.
    const threshold = Math.max(floor + (inSpeech ? margin - 3 : margin), o.minDb);
    const loud = db > threshold;
    const voiced = loud && zcr(frame) < 0.3;
    let onset = false;

    if (!inSpeech) {
      preroll.push(frame); if (preroll.length > prerollLen) preroll.shift();
      const win = speaking ? o.speakingOnsetWindow : o.onsetWindow;
      recent.push({ loud, voiced }); while (recent.length > win) recent.shift();
      const need = speaking ? o.speakingOnsetFrames : o.onsetFrames;
      if (recent.filter((r) => r.loud).length >= need && recent.filter((r) => r.voiced).length >= o.voicedFrames) {
        inSpeech = true; onset = true; silenceMs = 0; speechMs = 0; voicedMs = recent.filter((r) => r.loud).length * FRAME_MS; recent = [];
      }
    } else {
      speechMs += FRAME_MS;
      if (loud) { silenceMs = 0; voicedMs += FRAME_MS; } else silenceMs += FRAME_MS;
    }
    return { db, floorDb: floor, thresholdDb: threshold, loud, inSpeech, onset, silenceMs, speechMs, voicedMs, level: levelOf(db) };
  }

  return {
    push,
    /** Frames from just before the onset; call once when `onset` is true. */
    takePreroll() { const p = preroll; preroll = []; return p; },
    /** The turn logic decides when an utterance is over. */
    end() { inSpeech = false; silenceMs = 0; speechMs = 0; voicedMs = 0; recent = []; preroll = []; },
    setSpeaking(v) { speaking = !!v; },
    get inSpeech() { return inSpeech; },
    get floorDb() { return floor; },
  };
}

/** Split a PCM buffer (Int16Array) into whole frames; returns [frames, remainder]. */
export function frames(pcm) {
  const out = [];
  let i = 0;
  for (; i + FRAME <= pcm.length; i += FRAME) out.push(pcm.subarray(i, i + FRAME));
  return [out, pcm.subarray(i)];
}

/**
 * Clean a clip up before recognition: remove DC offset and rumble below about 80 Hz,
 * then raise a quiet voice so its peaks reach about -3 dBFS (never more than 18 dB of
 * gain, never quieter than it came in). Whisper hears soft or distant speech far better
 * at a normal level. → a new Int16Array; the input is not changed.
 */
export function condition(pcm, { rate = RATE, cutHz = 80, targetPeak = 0.7, maxGain = 8 } = {}) {
  const n = pcm.length;
  const out = new Int16Array(n);
  if (!n) return out;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += pcm[i];
  mean /= n;
  // One-pole high-pass: y[i] = a * (y[i-1] + x[i] - x[i-1]).
  const a = 1 / (1 + (2 * Math.PI * cutHz) / rate);
  const y = new Float32Array(n);
  let px = 0, py = 0, peak = 0;
  for (let i = 0; i < n; i++) {
    const x = pcm[i] - mean;
    py = a * (py + x - px); px = x;
    y[i] = py;
    const v = Math.abs(py);
    if (v > peak) peak = v;
  }
  // The peak of a clip is often one click; use the 99.9th percentile of the loudest samples instead.
  let ref = peak;
  if (n > 2000) {
    const step = Math.max(1, Math.floor(n / 8000));
    const s = [];
    for (let i = 0; i < n; i += step) s.push(Math.abs(y[i]));
    s.sort((p, q) => p - q);
    ref = Math.max(s[Math.floor(s.length * 0.999)] || 0, peak * 0.5);
  }
  const gain = ref > 0 ? Math.max(1, Math.min(maxGain, (targetPeak * 32767) / ref)) : 1;
  for (let i = 0; i < n; i++) {
    let v = y[i] * gain;
    // Soft limit instead of hard clipping where a click overshoots.
    if (v > 29000) v = 29000 + (v - 29000) / (1 + (v - 29000) / 3767);
    else if (v < -29000) v = -29000 + (v + 29000) / (1 - (v + 29000) / 3767);
    out[i] = Math.max(-32768, Math.min(32767, Math.round(v)));
  }
  return out;
}
