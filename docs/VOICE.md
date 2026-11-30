# Voice

How Aether listens and talks, which engines it can use, and how to fix the
common problems. Setup steps are in
[Getting started](GETTING-STARTED.md#7-voice-optional).

## Engines

| | Default | Options (Settings → Voice) |
| --- | --- | --- |
| Speech recognition (`voice.stt`) | Whisper on this Mac: audio never leaves it | `openrouter` (cloud models, free first) · `auto` (Whisper, then OpenRouter if Whisper is missing or fails) |
| Speaking voice (`voice.tts`) | the macOS voice: instant and offline | `openrouter` (free speech models first) · `elevenlabs` (needs its key) · `auto` (ElevenLabs, then OpenRouter, then the Mac) |

OpenRouter is used only while Settings → OpenRouter is on (it is off by
default) and its key is set in Keys. A cloud voice that fails is skipped for a
minute and the Mac voice speaks instead. A cloud recogniser that fails falls
back to Whisper when Whisper is installed. With `local`, audio is never sent
anywhere.

## The wake word

The wake word is "aether" (Settings → Voice → Wake word changes it). In
background mode Aether acts only when the name opens or closes the sentence:
"Aether, how are we doing?" or "what's the balance, Aether?". A sentence that
only mentions it is ignored.

Speech recognition often writes the name as "ether", so that spelling and a
few near ones are accepted as the name. The ordinary word is told apart by
what comes before it: "into the ether" is not a call. A wake word saved by an
earlier version of the app keeps working and now answers to "aether".

## Hearing trading talk

Whisper is a general model. Out of the box it hears "SOL" as "soul", "BONK" as
"bank" and "pump.fun" as "pump fun". Aether does five things about that:

- **A prompt of likely words.** Every clip goes to the recogniser with a short
  prompt: the app's words (BNB, SOL, Four.meme, pump.fun, PumpSwap, KOLscan,
  market cap…),
  the tickers of coins you hold, of trending coins and of the busiest coins
  on the board, plus the last sentence Aether said, because people answer what
  they were just told. OpenRouter gets the same prompt through the provider's
  options when the model takes one.
- **Corrections.** Fixed mishearings: "soul" next to an amount becomes SOL,
  "pump fun" becomes pump.fun. Tickers of live coins are
  matched by sound ("bunk position" becomes BONK, "whiff" becomes WIF), but only
  when the sentence is about coins or the coin is held. "I went to the bank" stays
  as it is. Settings → Voice → Fix misheard trading words turns this off.
- **Cleaner audio.** Rumble below about 80 Hz is removed and a quiet or distant
  voice is raised, up to 18 dB, before recognition. Every clip also gets a third
  of a second of silence in front, without which Whisper drops the first word,
  which is often the wake word.
- **The model stays loaded.** A small Whisper helper (see Security) keeps Whisper in
  memory between sentences, so each one skips the model load. It also reports how
  confident Whisper was. If it cannot be built, Aether uses `whisper-cli` as
  before.
- **Asking again.** When the recogniser is not confident and you were clearly
  talking to Aether, it says "Sorry, say that again?" instead of acting on a
  guess. It never asks twice within 15 seconds.

With OpenRouter as the recogniser, the "are you done?" checks during your pauses
run on local Whisper when it is installed: they are free and quick. The OpenRouter
call starts as soon as the sentence sounds finished, so its answer is usually back
by the end of the pause. Among OpenRouter transcription models at the same price,
the accurate ones that take a prompt go first (`whisper-large-v3-turbo` today);
free and then cheapest still decide.

Measured on this Intel Mac (i9, CPU only) with base.en:

| | Before | Now |
| --- | --- | --- |
| "how much sol" | "how much soul" | "how much SOL" |
| "the bonk position" | "the bank position" | "the BONK position" |
| "Aether, what did…" (clip starting on the word) | "What did…" (wake word lost) | "Aether, what did…" |
| One sentence, recognition only | ~0.8 s | ~0.45 s |
| End of a finished sentence → agent asked | | ~0.9 s (0.7 s of that is the pause that ends your turn) |

## Sounding like a person

- **No dead air.** When an answer needs more than about 1.3 s, for example
  because the agent is checking a wallet, Aether says a short line that fits the
  request: "Let me check.", "On it.", "Hmm, one sec." It says "Still on it." if the
  answer is still far off. The line changes each time, is never said once the
  answer has started, and is cached for cloud voices so it plays at once.
- **Pacing per sentence.** A short breath after each sentence, a longer one
  between paragraphs, a slight lift on questions. Short reactions come a little
  quicker, sentences dense with numbers a little slower.
- **Your pace.** The speaking speed leans up to 8% towards how fast you talk.
- **Numbers as people say them.** "+35.27%" becomes "up 35 percent", "$25.4k" is
  "25.4 thousand dollars", "0.0673412 SOL" is "about 0.067 sol", "16W/45L" is
  "16 wins, 45 losses", and "5m", "TP", "SL", "ATH" and "mcap" are said in full.
- **Talking, not reading.** In voice the agent is told to answer first, keep it
  short, use contractions and round numbers, vary how it starts, and ask when
  unsure. It also gets a note on how you said it, which the chat does not show:
  you spoke quickly, sounded unsure, cut it off mid-sentence (and what it was
  saying), or the transcript may hold a misheard word.
- **Cloud voices.** OpenRouter voices that take style instructions (OpenAI,
  Gemini, Fish Audio) are asked to sound relaxed and conversational. Change it in
  Settings → Voice → How cloud voices speak, or set it to `off`. Among voices at
  the same price, natural-sounding ones go first, for example Fish Audio's free
  voice. ElevenLabs gets the sentence before each clip, so the intonation flows
  across clips.

Each of these has a switch in Settings → Voice.

## OpenRouter models

When OpenRouter is on, Aether reads OpenRouter's public model list (refreshed
every 6 hours) and, for each capability (text, speech, transcription, image),
tries:

1. the model you pinned in Settings → OpenRouter, if any
2. free models (all prices zero)
3. paid models, cheapest first, unless "Free models only" is on

Each request tries at most three models, then gives up with one clear error.
A model that just failed moves to the back of the list for ten minutes. Other
parts of Aether reach it as `ctx.services.openrouter`.

## Better macOS voices

The voice list in Settings shows the voices installed on this Mac, with
Premium and Enhanced voices marked. They sound far better than the compact
default voices. To get them:

1. System Settings → Accessibility → Spoken Content.
2. System voice → Manage Voices…
3. Pick a language and download a voice marked Premium or Enhanced (for
   example Zoe, Ava or Evan for English).

Siri voices cannot be used. macOS does not give them to apps: they are not in
the voice list apps can read (`AVSpeechSynthesisVoice`), nor in `say -v '?'`.
For a more natural or changing voice, pick OpenRouter or ElevenLabs as the
speaking voice.

## Talking like on a phone call

- **Only speech is transcribed.** A voice-activity detector watches the
  microphone. Silence, hum, clicks and hiss never reach the recogniser.
- **Not done yet?** A pause ends your turn after a time that depends on what
  you said so far:
  - a finished question: about 0.7 s
  - a sentence trailing off on "and", "the" or a comma: up to 2.2 s
  - "um", "uh", "let me think", "you know": up to 3.5 s
  - "Learn how long I pause": if you usually pause 900 ms between phrases,
    Aether waits longer before deciding you are done. Pauses that keep
    getting longer also stretch the wait.
- **Talking over it** (`bargeInMode: polite`, the default):
  - When you start talking, Aether turns itself down and keeps going.
  - "Yeah", "mhm" or "right" change nothing.
  - "Stop", "wait" or "be quiet" stop it at once.
  - Anything else: it finishes the sentence it is on, drops the rest, and
    answers what you said. The agent is told what it had said when you cut in.
  - `instant` is the old behaviour: pause the moment it hears you.

## When something goes wrong

**"The microphone or speaker could not be started (macOS audio error -10875)"**
is `kAudioUnitErr_FailedInitialization`.

- **Cause (fixed):** with echo cancellation (voice processing) on, macOS
  reports the speaker side as 0 Hz until the audio engine runs. The helper used
  to let the engine wire the speaker by itself, which failed on some devices.
  It was reproduced on a Mac with a wired headset ("External Microphone" +
  "External Headphones", 48 kHz).
- **What the helper does now:**
  - wires the speaker at the output device's real sample rate
  - if echo cancellation still cannot start, listens without it and says so
  - when headphones are plugged in or the device changes, rebuilds the audio in
    place
- **Getting the fix:** a changed helper is rebuilt automatically the next time
  Aether starts. `voice.probe` checks the audio set-up without recording
  anything.

**Other things to try:**

- Check System Settings → Sound for the right input and output.
- Unplug and replug the headset.
- Turn Echo cancellation off in Voice settings.
- Bluetooth headsets switch to a low-quality mode when their microphone is in
  use. Use the Mac's microphone with Bluetooth headphones instead.

**"Something is wrong with voice right now (…)":** after the retries, the
reason is shown in the app. On Telegram it arrives as a text reply. Aether
says it out loud at most once a minute, never in a loop.

## Telegram voice notes

See [Telegram calls](VOICE-CALLS.md). Voice notes are decoded with ffmpeg when
it is installed (`brew install ffmpeg`), otherwise with macOS `afconvert`.
afconvert reads Telegram's OGG/Opus on macOS 26 but cannot write it, so
without ffmpeg replies go out as M4A, which Telegram also plays as a voice note.
