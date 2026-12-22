# A live call speaks Flash v2.5 when the voice model is Eleven v4 (2026-11-14)

Frank set the ElevenLabs voice model to Eleven v4 on Admin > Voice Models and started a call on dev-host (roll 47a, `e33c1e2719`). The agent said it spoke with v2, and it did.

## Evidence (dev-host, CET)

- 14:09:41 `config.patch write actor=player-one-control-ui ... changedPaths=agents.defaults.voiceModels.speech.elevenlabs`: the page saved `eleven_v4` as ElevenLabs' one voice model. Both the Speech tab's "Voice model" and the Live calls tab's "Speaks with" write this key, so the log cannot tell which tab, and it does not matter.
- 14:09:46 `[voice] voice.session.start: elevenlabs model eleven_v4 is not served on the live-call socket; speaking with eleven_flash_v2_5`.
- voice-bot (`docker logs voice-bot`, UTC) 13:09:48 `starting voice session agent=main ... stt=elevenlabs/scribe_v2_realtime tts=elevenlabs/eleven_flash_v2_5`: the model sent to ElevenLabs.
- dev-host's main agent also has its own voice pin `ttsModel: eleven_v4` in `~/.1p/workspaces/main/voice-config.json` (since 2026-10-02), which a call reads first; it falls back the same way. Read with `jq` on named fields only.

## Cause

Not a wrong read. The voice-bot streams ElevenLabs replies over the Text to Speech socket (`multi-stream-input`, pipecat's ElevenLabsTTSService), and ElevenLabs serves Eleven v3, v4 and v4 Turbo only on the Text to Dialogue socket (catalogue `sockets`, `LIVE_CALL_SPEECH_SOCKET`). `liveCallSpeechModel` (runtime/src/voice/voice-models.ts) replaces such a row with the installation's pick, then the catalogue's speech default, at `voice.session.start`, and has done so since 2026-09-28 (`4d5a0d19f0`). The runtime marks those rows `liveCalls: false` in `models.purposes`; the old Voice page showed "Not on live calls, which speak with the default", and routing experience lane 7's rebuild (`5cc18517b5`, 2026-11-14) dropped that mark, while Live calls' Speaks with showed the saved pick (Eleven v4) rather than what a call speaks.

## Fix (UI and words; runtime unchanged)

One voice model per provider still feeds spoken replies and live calls (`agents.defaults.voiceModels.speech`); a separate live-call key was weighed and rejected: no call can speak v4 whatever the setting, and the key would cross config, canon, the `models` tool and the purposes answer for a choice between two Flash-class rows. Instead: Live calls' Speaks with shows the model a call really speaks with and offers only rows a call can stream, saying the choice is the Speech voice model too; the Speech menu marks such rows "Replies only"; both tabs and the agents' voices table say which model calls speak with instead (`ui/src/components/settings/model-lists/voice-model-rows.ts`, `liveCallSpeech`). A runtime test pins the page's pick reaching the voice-bot's start body (`voice.voice-models.test.ts`).

## Open

Calls that speak Eleven v4 or v4 Turbo need a voice-bot TTS service on ElevenLabs' Text to Dialogue websocket (v4 Turbo is the realtime variant, about 150 ms to first speech, one voice per connection), a tunnel capability so the runtime sends a dialogue-only model only to a voice-bot that has it, and `LIVE_CALL_SPEECH_SOCKET` then naming both sockets. That is a feature for Frank to decide on, not a fix.
