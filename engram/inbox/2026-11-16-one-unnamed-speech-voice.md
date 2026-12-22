---
date: 2026-11-16
kind: decision
tags: [voice, spoken-replies, elevenlabs, house-voice, unnamed-speech-voice, release-note, voice-routing-phase-3]
topic: One rule for the voice unnamed speech speaks with, spoken replies included; the older ElevenLabs reply default is retired
---

# One voice for unnamed speech (coordinator, 2026-11-16, after phase 3 C)

Frank's rule, "obvious, centralised, no surprises", taken for the voice speech uses when nothing names one (no request, no agent's own voice): the speech settings' voice for the provider (`messages.tts.elevenlabs.voiceId`, `messages.tts.openai.voice`), else the house voice (`HOUSE_SPEECH_VOICES`: Alice on ElevenLabs, alloy on OpenAI). xAI has neither and the voice service speaks its own default.

- **One place**: `runtime/src/voice/unnamed-speech-voice.ts` (renamed from `call-speech-voice.ts`): `unnamedSpeechVoice`, and `unnamedSpeechVoiceOf` for ElevenLabs and OpenAI, which always have one. Calls (`resolver/call.ts`), `audio_say` (`resolver/audio-say.ts`) and spoken replies (`tts/tts.ts` `resolveTtsConfig`) all ask it.
- **Retired**: tts.ts's own `DEFAULT_ELEVENLABS_VOICE_ID` (`pMsXgVXv3BLzUgSXRplE`), the voice a spoken reply on ElevenLabs used when the speech settings named none. OpenAI's reply default was already alloy, the house voice, so it does not change.
- **Release note for 4.0.35**: "on an instance with no ElevenLabs voice in its speech settings, spoken replies now use the house voice Alice".
- **Folded in from dev-host roll 97.**
  - The resolver's level `fast-voice` is now `call-mode`, the agent's own call mode, in answers, explain, the `evt=voice-call-route` log and the pages.
  - The row use `fast-voice` is now `realtime-calls` ("Realtime calls").
  - The `voice` tool's `set` job `fast-voice` is now `realtime`, with the old name still taken.
  - Notes from the `models` tool for the voice lists now name `voice(action=order, list=…)` and `voice(action=explain, agent=…)`.
  - The `live-voice` legend no longer promises a "used for" part.
  - The Calls tab's agents table keeps the agent's name sticky when it scrolls sideways.
- **A realtime call in explain** (dev host roll 99): `voice(action=explain)` and the `call` summary showed a realtime call's caption listening (gpt-transcribe) and cue speaking beside its realtime model. A realtime call now shows as its one speech-to-speech model, decided by the call mode (`call-mode` or `config`), in both directions, as the Calls tab shows it. The answer's own steps are unchanged: the call still captions with Listening on calls.
