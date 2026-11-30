# Talking to Aether by Telegram call

Short answer: Aether cannot take a real Telegram call today. What it does
instead is a fast back-and-forth of voice notes. This page explains why, and
what a real call would take.

## What works now: voice-note conversation

Send the bot a voice note. Aether downloads it, transcribes it on the Mac and
handles it exactly like a typed message from you (the same owner username and
pairing checks). The answer comes back as text and as a voice note.

Settings → Telegram:

| Setting | Default | What it does |
| --- | --- | --- |
| Understand my voice notes | on | Voice notes and audio files from the owner are transcribed. Nothing from anyone else is downloaded. |
| Answer voice notes with a voice note | on | The text answer is always sent too. |
| Voice for those replies | empty | A macOS voice name (for example Samantha), or an OpenRouter voice id when Voice → Speaking voice is OpenRouter. |
| Voice-note conversation | **off** | Each part of the answer goes out as a voice note as soon as the agent has written it, voice first, then the full text. This is the closest thing to a call. |
| Longest spoken reply | 900 characters | Longer answers are read up to a sentence boundary, then "the rest is in the text". |

If listening fails, you get a text reply saying what went wrong ("Something is
wrong with voice right now (…)"), and the agent is not asked. If speaking fails,
the text answer still arrives with a short note.

## Why the bot cannot call

The Telegram Bot API has no calls at all. A bot cannot place, answer or join a
call or a group voice chat. Only a user account can, through Telegram's client
protocol (MTProto).

## What a real call would need

Checked in November 2026. No account was logged in to check any of this.

**Signalling** is possible from Node with a user-account library such as GramJS
(the `telegram` npm package). It can call `phone.requestCall` (1:1) or
`phone.joinGroupCall` (group voice chat).

**Audio** is the hard part.

- **Group voice chats:** `phone.joinGroupCall` must carry a join payload made by
  the local tgcalls group-call engine: audio SSRC, ICE credentials and DTLS
  fingerprints. Telegram answers with its media server's transport details.
  Underneath it is ordinary WebRTC (ICE, DTLS-SRTP, Opus), but there is no SDP.
  A WebRTC stack has to be driven by hand.
- **1:1 calls** also need Telegram's own key exchange and signalling. The call
  key comes from Diffie-Hellman in `phone.requestCall` and `phone.confirmCall`,
  and messages are relayed through `phone.sendSignalingData`. Only the tgcalls
  C++ library implements that end to end.

Libraries:

- **tgcallsjs / gram-tgcalls** (JavaScript) cover group voice chats only. They
  depend on the native `wrtc` (node-webrtc) add-on, which is unmaintained and
  has no build for Node 24.
- **NTgCalls** (C++, used by the Python `py-tgcalls`) is the maintained engine.
  There is no maintained Node binding for it.
- A pure-TypeScript WebRTC stack (werift) could, in principle, join a group
  voice chat with GramJS and hand-built transport parameters. Nobody ships
  this, it breaks whenever Telegram changes the payload, and it does not cover
  1:1 calls.

So a real call is not practical inside the Node daemon without heavy native
WebRTC. It is not built.

## The design, if you want it later

The design is a small sidecar process, default off, that joins a voice chat and
streams audio to the daemon over a pipe. That is the same way the microphone
helper works today.

```
Telegram voice chat ⇄ sidecar (py-tgcalls + NTgCalls, your session)
        ⇅ stdin/stdout: 16 kHz mono PCM in, 48 kHz PCM / Opus out, JSON events on stderr
daemon voice pipeline (the same VAD, end-of-turn and polite barge-in as the Mac microphone)
        ⇅
agent (via "telegram-call", the same owner checks as Telegram text)
```

- **Where the call happens:** a private group with only you and the agent's
  account, with a voice chat that the sidecar joins on request (`/call` from
  the paired chat). py-tgcalls documents private 1:1 calls as well; check that
  against its current release before relying on it.
- **Who may talk:** only the owner's numeric Telegram id, the same pin as
  pairing. Anyone else in the chat is muted or ignored, and the sidecar leaves
  when the owner leaves.
- **Turn-taking:** what the Mac uses today. Speech is transcribed only when the
  VAD hears a voice. End of turn waits longer after "um…" or an unfinished
  sentence. "Yeah" or "mhm" while Aether talks does not stop it; real speech
  lets it finish the sentence and then answer.
- **Failures:** three tries to join, then a text in the paired chat. A dropped
  call never redials on its own.

What you would have to provide:

1. A Telegram API id and hash from my.telegram.org (for your account, not the
   bot).
2. A separate Telegram account for the agent to use. Do not use your main one:
   a user session can do everything your account can.
3. One interactive login on the Mac (phone number, login code, 2FA password).
   The resulting session string would live only in the macOS Keychain, under a
   new key name such as `telegram_session`, never in a file or the database.
4. Python 3 with `py-tgcalls` installed (`pip install py-tgcalls`), until a
   Node engine exists.
5. Acceptance of the risk that Telegram may limit accounts that automate calls.

Until then, use the voice-note conversation mode above.
