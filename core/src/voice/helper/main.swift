// aether-ears — V's microphone and speaker.
//
// One AVAudioEngine does both directions so macOS voice processing can cancel
// V's own voice out of the microphone and suppress steady background noise.
//
//   stdout  raw PCM, 16 kHz mono signed 16-bit little-endian (what Whisper wants)
//   stderr  one JSON object per line: ready, play_start, play_end, play_stop, cut_done, warn, error, reconfig
//   stdin   commands, tab separated:
//             say <id> <base64 text> [voice] [rate 0..1] [pitch 0.5..2] [pause ms]
//                                                   speak with the macOS voice (synthesised in-process);
//                                                   pause = the breath of silence after the sentence
//             play <id> <wav>                               play a clip (mono float 22.05 kHz WAV)
//             stop | cut | pause | resume | volume <0..1> | quit
//           `cut` lets the sentence that is playing finish, drops everything queued after it,
//           then reports cut_done (used when the owner talks over V).
//
// No sockets, no files written. Exits when stdin closes, so it can never outlive aetherd.
//
//   aether-ears --check     print microphone permission without asking for it
//   aether-ears --request   ask for microphone permission (shows the macOS prompt once)
//   aether-ears --no-mic    speaker only (no capture, no permission needed)
//   aether-ears --voices    list the installed voices as JSON
//   aether-ears --raw       capture without voice processing
//   aether-ears --probe     set the audio up exactly like a live session, print the result as JSON, exit
//                             (never asks for permission; with permission denied the microphone just reads silence)
//
// Robustness (macOS audio error -10875, kAudioUnitErr_FailedInitialization): with voice
// processing on, the output node reports a 0 Hz format until the engine runs, and an
// implicitly wired main mixer then makes engine.start() fail with -10875 on some Macs and
// devices (seen on a Mac with a wired headset: "External Microphone" + "External
// Headphones", 48 kHz). So the mixer is wired to the output explicitly at the output
// device's real rate; if voice processing still cannot start, capture falls back to plain
// (no echo cancellation) and says so; a device change rebuilds the engine in place.

import AVFoundation
import CoreAudio
import Foundation

let args = Set(CommandLine.arguments.dropFirst())
let errLock = NSLock()

func emit(_ obj: [String: Any]) {
  guard let d = try? JSONSerialization.data(withJSONObject: obj), var s = String(data: d, encoding: .utf8) else { return }
  s += "\n"
  errLock.lock(); FileHandle.standardError.write(s.data(using: .utf8)!); errLock.unlock()
}

func micStatus() -> String {
  switch AVCaptureDevice.authorizationStatus(for: .audio) {
  case .authorized: return "authorized"
  case .denied: return "denied"
  case .restricted: return "restricted"
  case .notDetermined: return "notDetermined"
  @unknown default: return "unknown"
  }
}

/// A Core Audio failure in words a person can act on. The number stays in for support.
func plain(_ error: Error) -> String {
  let e = error as NSError
  switch e.code {
  case -10875: return "the microphone or speaker could not be started (macOS audio error -10875)"
  case -10868: return "the audio device does not support the format V asked for (macOS audio error -10868)"
  case -10851: return "the audio device refused a setting (macOS audio error -10851)"
  case -10877, -10878: return "the audio device is not available right now (macOS audio error \(e.code))"
  case 560557684: return "another app took over the audio device"           // '!int'
  case 561017449: return "another app has priority on the audio device"     // '!pri'
  case 1852797029: return "no audio device is connected"                     // 'nodv'
  default:
    if let s = error as? SetupError { return s.message }
    return "\(e.localizedDescription) (\(e.domain) \(e.code))"
  }
}

enum SetupError: Error {
  case noInput, converter
  var message: String { self == .noInput ? "no microphone found" : "cannot convert microphone audio" }
}

if args.contains("--check") {
  print("{\"mic\":\"\(micStatus())\"}")
  exit(0)
}
if args.contains("--request") {
  let sem = DispatchSemaphore(value: 0)
  AVCaptureDevice.requestAccess(for: .audio) { _ in sem.signal() }
  sem.wait()
  print("{\"mic\":\"\(micStatus())\"}")
  exit(0)
}

if args.contains("--voices") {
  let list = AVSpeechSynthesisVoice.speechVoices().map { v -> [String: Any] in
    ["name": v.name, "id": v.identifier, "lang": v.language, "quality": v.quality == .premium ? "premium" : v.quality == .enhanced ? "enhanced" : "default"]
  }
  let data = try! JSONSerialization.data(withJSONObject: ["default": AVSpeechSynthesisVoice(language: nil)?.name ?? "", "voices": list])
  print(String(data: data, encoding: .utf8)!)
  exit(0)
}

let probing = args.contains("--probe")
let useMic = !args.contains("--no-mic")
let wantVoiceProcessing = useMic && !args.contains("--raw")

if useMic && micStatus() != "authorized" && !(probing && micStatus() == "denied") {
  // Never trigger the prompt from here; the daemon asks with --request when the owner turns voice on.
  emit(["ev": "error", "code": "mic_permission", "msg": "microphone permission is \(micStatus())"])
  exit(2)
}

// Speech files arrive as mono float 22.05 kHz WAV (see tts.js); the mixer resamples for the device.
let playFormat = AVAudioFormat(standardFormatWithSampleRate: 22050, channels: 1)!
let outFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)!
let stdoutHandle = FileHandle.standardOutput
let stateQueue = DispatchQueue(label: "aether.ears.state")
var generation = 0
func currentGen() -> Int { stateQueue.sync { generation } }

/// Nominal sample rate of the system's default output device (0 when it cannot be read).
func defaultOutputRate() -> Double {
  var dev = AudioObjectID(0)
  var size = UInt32(MemoryLayout<AudioObjectID>.size)
  var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &dev) == noErr, dev != 0 else { return 0 }
  var rate = Float64(0)
  size = UInt32(MemoryLayout<Float64>.size)
  addr.mSelector = kAudioDevicePropertyNominalSampleRate
  return AudioObjectGetPropertyData(dev, &addr, 0, nil, &size, &rate) == noErr ? rate : 0
}

struct Rig { let engine: AVAudioEngine; let player: AVAudioPlayerNode; let echoCancel: Bool; let inRate: Double; let outRate: Double }

/// Build and start one engine. Throws with the engine fully torn down.
func buildRig(voiceProcessing: Bool, tapGen: Int) throws -> Rig {
  let e = AVAudioEngine()
  let p = AVAudioPlayerNode()
  var vpOn = false
  var inRate = 0.0
  var tapped = false
  do {
    if useMic {
      let input = e.inputNode
      if voiceProcessing {
        try input.setVoiceProcessingEnabled(true)
        vpOn = true
        if #available(macOS 14.0, *) {
          // Do not turn the owner's music down just because V is listening.
          input.voiceProcessingOtherAudioDuckingConfiguration = AVAudioVoiceProcessingOtherAudioDuckingConfiguration(enableAdvancedDucking: false, duckingLevel: .min)
        }
      }
      let inFormat = input.outputFormat(forBus: 0)
      guard inFormat.sampleRate > 0, inFormat.channelCount > 0 else { throw SetupError.noInput }
      inRate = inFormat.sampleRate
      guard let monoFormat = AVAudioFormat(standardFormatWithSampleRate: inFormat.sampleRate, channels: 1),
            let converter = AVAudioConverter(from: monoFormat, to: outFormat) else { throw SetupError.converter }
      let ratio = outFormat.sampleRate / inFormat.sampleRate
      input.installTap(onBus: 0, bufferSize: 1024, format: inFormat) { buffer, _ in
        if probing || currentTapGen() != tapGen { return }
        guard let src = buffer.floatChannelData, buffer.frameLength > 0,
              let mono = AVAudioPCMBuffer(pcmFormat: monoFormat, frameCapacity: buffer.frameLength) else { return }
        // Channel 0 is the processed voice channel; extra channels on some devices are reference signals.
        mono.frameLength = buffer.frameLength
        memcpy(mono.floatChannelData![0], src[0], Int(buffer.frameLength) * MemoryLayout<Float>.size)
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 32
        guard let out = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: capacity) else { return }
        var fed = false
        var err: NSError?
        converter.convert(to: out, error: &err) { _, status in
          if fed { status.pointee = .noDataNow; return nil }
          fed = true; status.pointee = .haveData; return mono
        }
        if err != nil || out.frameLength == 0 { return }
        let data = Data(bytes: out.int16ChannelData![0], count: Int(out.frameLength) * 2)
        do { try stdoutHandle.write(contentsOf: data) } catch { exit(0) } // the daemon went away
      }
      tapped = true
    }
    e.attach(p)
    var outRate = e.outputNode.outputFormat(forBus: 0).sampleRate
    if vpOn {
      // The voice-processing unit reports 0 Hz here until it runs; wire the mixer at the device's real rate.
      let hw = e.outputNode.outputFormat(forBus: 0)
      let dev = defaultOutputRate()
      outRate = hw.sampleRate > 0 ? hw.sampleRate : dev > 0 ? dev : inRate > 0 ? inRate : 48000
      let ch: AVAudioChannelCount = hw.channelCount > 0 ? hw.channelCount : 2
      guard let mixOut = AVAudioFormat(standardFormatWithSampleRate: outRate, channels: ch) else { throw SetupError.converter }
      e.connect(e.mainMixerNode, to: e.outputNode, format: mixOut)
    }
    e.connect(p, to: e.mainMixerNode, format: playFormat)
    e.prepare()
    try e.start()
    return Rig(engine: e, player: p, echoCancel: vpOn, inRate: inRate, outRate: outRate)
  } catch {
    if tapped { e.inputNode.removeTap(onBus: 0) }
    e.stop()
    if vpOn { try? e.inputNode.setVoiceProcessingEnabled(false) }
    throw error
  }
}

let tapLock = NSLock()
var tapGeneration = 0
func currentTapGen() -> Int { tapLock.lock(); defer { tapLock.unlock() }; return tapGeneration }
func nextTapGen() -> Int { tapLock.lock(); defer { tapLock.unlock() }; tapGeneration += 1; return tapGeneration }

/// Voice processing first (when wanted), then plain capture. → the rig, or nil after reporting why.
func startRig() -> Rig? {
  var reasons: [String] = []
  for vp in (wantVoiceProcessing ? [true, false] : [false]) {
    do {
      let rig = try buildRig(voiceProcessing: vp, tapGen: nextTapGen())
      if wantVoiceProcessing && !vp {
        emit(["ev": "warn", "code": "voice_processing", "msg": "echo cancellation is not available with this microphone and speaker, listening without it (\(reasons.joined(separator: "; ")))"])
      }
      return rig
    } catch {
      if case SetupError.noInput = error { emit(["ev": "error", "code": "no_input", "msg": "no microphone found: connect one or pick an input in System Settings → Sound"]); return nil }
      reasons.append(plain(error))
    }
  }
  emit(["ev": "error", "code": "engine", "msg": reasons.last ?? "the audio device could not be started", "detail": reasons.joined(separator: "; ")])
  return nil
}

guard var rig = startRig() else { exit(4) }

if probing {
  emit(["ev": "probe", "ok": true, "mic": useMic, "echoCancel": rig.echoCancel, "inRate": rig.inRate, "outRate": rig.outRate, "permission": micStatus()])
  rig.engine.stop()
  exit(0)
}

rig.player.play()
emit(["ev": "ready", "mic": useMic, "echoCancel": rig.echoCancel, "rate": 16000, "inRate": rig.inRate, "outRate": rig.outRate])

// Everything below runs on the main queue, so the player state needs no locks.
var paused = false
var volume: Float = 1
let synth = AVSpeechSynthesizer()
struct Job { let id: String; let text: String; let voice: String; let rate: Float; let pitch: Float; let pauseMs: Int; let gen: Int }
var jobs: [Job] = []
var synthBusy = false
var pending = Set<String>()   // ids accepted and not yet reported as ended
var scheduled: [String] = []  // ids whose audio is on the player, in playing order
var cutting = false
var cutAfter: String? = nil   // the sentence that may finish before a cut takes effect

func ended(_ id: String, error: String? = nil) {
  pending.remove(id)
  scheduled.removeAll { $0 == id }
  var ev: [String: Any] = ["ev": "play_end", "id": id]
  if let error { ev["error"] = error }
  emit(ev)
  if cutting && (id == cutAfter || scheduled.isEmpty) { finishCut() }
}

func began(_ id: String, _ extra: [String: Any] = [:]) {
  if !scheduled.contains(id) { scheduled.append(id) }
  emit(["ev": "play_start", "id": id].merging(extra) { a, _ in a })
}

func play(id: String, path: String) {
  pending.insert(id)
  guard let file = try? AVAudioFile(forReading: URL(fileURLWithPath: path)) else { ended(id, error: "unreadable"); return }
  let fmt = file.processingFormat
  guard fmt.sampleRate == playFormat.sampleRate, fmt.channelCount == playFormat.channelCount else { ended(id, error: "format"); return }
  let gen = currentGen()
  began(id, ["sec": Double(file.length) / fmt.sampleRate])
  rig.player.scheduleFile(file, at: nil, completionCallbackType: .dataPlayedBack) { _ in
    DispatchQueue.main.async { if currentGen() == gen { ended(id) } }
  }
  if !paused && !rig.player.isPlaying { rig.player.play() }
}

func pickVoice(_ name: String) -> AVSpeechSynthesisVoice? {
  if name.isEmpty { return AVSpeechSynthesisVoice(language: nil) }
  let rank: (AVSpeechSynthesisVoice) -> Int = { $0.quality == .premium ? 2 : $0.quality == .enhanced ? 1 : 0 }
  let wanted = name.lowercased()
  let hits = AVSpeechSynthesisVoice.speechVoices().filter { $0.identifier == name || $0.name.lowercased() == wanted || $0.name.lowercased().hasPrefix(wanted + " ") }
  return hits.max(by: { rank($0) < rank($1) }) ?? AVSpeechSynthesisVoice(language: nil)
}

/// Copy a synthesiser buffer into the player's format (it may be reused once the callback returns).
func toPlayFormat(_ b: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
  if b.format == playFormat || (b.format.sampleRate == playFormat.sampleRate && b.format.channelCount == 1 && b.format.commonFormat == .pcmFormatFloat32 && b.floatChannelData != nil) {
    guard let out = AVAudioPCMBuffer(pcmFormat: playFormat, frameCapacity: b.frameLength) else { return nil }
    out.frameLength = b.frameLength
    memcpy(out.floatChannelData![0], b.floatChannelData![0], Int(b.frameLength) * MemoryLayout<Float>.size)
    return out
  }
  guard b.format.sampleRate > 0, let conv = AVAudioConverter(from: b.format, to: playFormat) else { return nil }
  let cap = AVAudioFrameCount(Double(b.frameLength) * playFormat.sampleRate / b.format.sampleRate) + 64
  guard let out = AVAudioPCMBuffer(pcmFormat: playFormat, frameCapacity: cap) else { return nil }
  var fed = false
  var err: NSError?
  conv.convert(to: out, error: &err) { _, status in
    if fed { status.pointee = .endOfStream; return nil }
    fed = true; status.pointee = .haveData; return b
  }
  return err == nil && out.frameLength > 0 ? out : nil
}

func speakNext() {
  if synthBusy || jobs.isEmpty { return }
  let job = jobs.removeFirst()
  if job.gen != currentGen() { speakNext(); return }
  synthBusy = true
  let u = AVSpeechUtterance(string: job.text)
  u.voice = pickVoice(job.voice)
  u.rate = job.rate
  u.pitchMultiplier = job.pitch
  var started = false, finished = false
  let finish: (Bool) -> Void = { natural in
    if finished { return }
    finished = true
    if job.gen == currentGen() {
      if started && natural {
        // A silent tail whose completion marks the real end of this sentence on the speaker; it is
        // also the breath before the next sentence (postUtteranceDelay makes no audio with write()).
        let frames = AVAudioFrameCount(max(441, min(22050, Int(Double(job.pauseMs) * 22.05))))
        let tail = AVAudioPCMBuffer(pcmFormat: playFormat, frameCapacity: frames)!
        tail.frameLength = frames
        rig.player.scheduleBuffer(tail, completionCallbackType: .dataPlayedBack) { _ in
          DispatchQueue.main.async { if currentGen() == job.gen { ended(job.id) } }
        }
      } else { ended(job.id) }
      synthBusy = false
      speakNext()
    }
  }
  // If the synthesiser never reports the end, do not hang the queue.
  DispatchQueue.main.asyncAfter(deadline: .now() + 20) { finish(false) }
  synth.write(u) { buf in
    guard let b = buf as? AVAudioPCMBuffer else { return }
    let copy = b.frameLength > 0 ? toPlayFormat(b) : nil
    let last = b.frameLength == 0
    DispatchQueue.main.async {
      if job.gen != currentGen() || finished { return }
      if last { finish(true); return }
      guard let pcm = copy else { return }
      if !started { started = true; began(job.id) }
      rig.player.scheduleBuffer(pcm, completionHandler: nil)
      if !paused && !rig.player.isPlaying { rig.player.play() }
    }
  }
}

func stopAll() {
  stateQueue.sync { generation += 1 }
  jobs.removeAll()
  synthBusy = false
  paused = false
  pending.removeAll()
  scheduled.removeAll()
  synth.stopSpeaking(at: .immediate)
  rig.player.stop()
  emit(["ev": "play_stop"])
}

func finishCut() {
  cutting = false
  cutAfter = nil
  stopAll()
  emit(["ev": "cut_done"])
}

/// Finish the sentence on the speaker, drop the rest.
func cut() {
  if scheduled.isEmpty { finishCut(); return }
  cutting = true
  cutAfter = scheduled.first
  jobs.removeAll() // not synthesised yet: never starts
}

/// Tear the engine down and build it again for the new devices. Speech in flight is reported
/// as ended so the daemon's turn bookkeeping moves on.
var rebuilds: [Date] = []
var rebuildPending = false
func rebuild() {
  rebuildPending = false
  rebuilds = rebuilds.filter { Date().timeIntervalSince($0) < 60 }
  if rebuilds.count >= 6 { emit(["ev": "error", "code": "reconfig_loop", "msg": "the audio devices keep changing"]); exit(3) }
  rebuilds.append(Date())
  let dropped = pending
  cutting = false
  stopAll()
  for id in dropped { emit(["ev": "play_end", "id": id, "error": "reconfig"]) }
  _ = nextTapGen() // the old tap goes quiet at once
  if useMic { rig.engine.inputNode.removeTap(onBus: 0) }
  rig.engine.stop()
  guard let next = startRig() else { exit(4) }
  rig = next
  rig.player.volume = volume
  if !paused { rig.player.play() }
  emit(["ev": "reconfig", "echoCancel": rig.echoCancel, "inRate": rig.inRate, "outRate": rig.outRate])
}

NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: nil, queue: .main) { note in
  // Headphones plugged in, device switched… the engine has stopped itself. Coalesce bursts, then rebuild.
  guard (note.object as? AVAudioEngine) === rig.engine, !rebuildPending else { return }
  rebuildPending = true
  DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { rebuild() }
}

// Load the voice now so the first real sentence starts quickly.
synth.write(AVSpeechUtterance(string: "ok")) { _ in }

// Commands arrive on stdin; closing it is the off switch.
Thread.detachNewThread {
  while let line = readLine(strippingNewline: true) {
    let parts = line.components(separatedBy: "\t")
    DispatchQueue.main.async {
      switch parts[0] {
      case "say" where parts.count >= 3:
        pending.insert(parts[1])
        guard let d = Data(base64Encoded: parts[2]), let text = String(data: d, encoding: .utf8), !text.isEmpty else {
          ended(parts[1], error: "text"); return
        }
        let voice = parts.count > 3 ? parts[3] : ""
        let rate = parts.count > 4 ? (Float(parts[4]) ?? AVSpeechUtteranceDefaultSpeechRate) : AVSpeechUtteranceDefaultSpeechRate
        let pitch = parts.count > 5 ? (Float(parts[5]) ?? 1) : 1
        let pause = parts.count > 6 ? (Int(parts[6]) ?? 0) : 0
        jobs.append(Job(id: parts[1], text: text, voice: voice, rate: max(AVSpeechUtteranceMinimumSpeechRate, min(AVSpeechUtteranceMaximumSpeechRate, rate)), pitch: max(0.5, min(2, pitch)), pauseMs: max(0, min(1000, pause)), gen: currentGen()))
        speakNext()
      case "play" where parts.count >= 3: play(id: parts[1], path: parts[2])
      case "stop": cutting = false; stopAll()
      case "cut": cut()
      case "pause": paused = true; rig.player.pause()
      case "resume": paused = false; rig.player.play()
      case "volume" where parts.count >= 2: volume = max(0, min(1, Float(parts[1]) ?? 1)); rig.player.volume = volume
      case "quit": exit(0)
      default: break
      }
    }
  }
  exit(0)
}

RunLoop.main.run()
