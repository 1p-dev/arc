---
date: 2026-11-17
kind: decision
tags: [voice, realtime, fast-voice, set_language, language, pipecat, openai, xai, voice-bot, tunnel-capability, live-check]
topic: A realtime call switches language once the agent agrees, through a set_language tool the voice-bot runs itself, with a partial session update that never names the voice
---

# A realtime call switches language once the agent agrees: set_language (2026-11-17)

On a realtime call the caller asked to have the call in French. The voice passed it to the agent with `ask_agent`, and the agent agreed ("Pip dit qu'il répondra en français…"), but the voice model went on speaking English and its transcription stayed English: nothing could change the session's language mid-call.

## What it is

- A new voice tool, `set_language` (`FAST_VOICE_SET_LANGUAGE_TOOL` in `runtime/src/voice/fast-voice-tool-specs.ts`), with one argument, `language`, a two-letter code. The voice-bot runs it itself, as it runs `end_call`, never over the tunnel.
- Capability `fast-voice-language-v1` (`VOICE_TUNNEL_CAPABILITY_FAST_VOICE_LANGUAGE`, voice-bot `CAPABILITY_FAST_VOICE_LANGUAGE`). The runtime offers the tool, and the line `FAST_VOICE_LANGUAGE_LINE` in "How you handle things", only to a voice-bot that announces it, and only with the other tools.
- The line: hand the caller's request to the agent with `ask_agent`; once its answer agrees, call `set_language`, then speak and listen in it; never switch on your own. The agent decides, the voice switches.
- `fastVoiceHandling` now takes its voice-bot abilities as an object (`{ endCall, updates, language }`) rather than positional booleans.

## What the voice-bot does

`_FastChatRealtimeMixin.set_language` in `services/voice-bot/src/voice_bot/providers.py`:

- Takes the code through `call_language` (`voice_bot/realtime_language.py`): a listed code or a regional tag of one ("fr-CA" is "fr"), else None, and nothing changes. The tool's result then says it is not a language the call can switch to.
- Builds the instructions again with `realtime_instructions(session, label)`. The service keeps the call's session for this (`call_session=` from both builders).
- Sends one raw `SessionUpdateEvent` from the provider's own events module with only the instructions and the transcription: OpenAI `{"type": "realtime", "instructions": ..., "audio": {"input": {"transcription": {"model": <the call's>, "language": "fr"}}}}`; xAI `{"instructions": ..., "audio": {"input": {"transcription": {"model": "grok-transcribe", "language_hint": "fr"}}}}`.
- Writes both into the service's own settings (`session_properties.instructions`, the transcription's language field, and `system_instruction`), so a new connection's full session update is in the new language.
- The tool's result: "The call is in French now: speak and listen in French." It asks for a reply, so the voice answers in the new language.

## Gotchas

- **Never the voice.** OpenAI refuses a voice change after the first audio, and the connection ends on any error event (2026-11-15 note). The mixin's one full update per connection stays; the switch is its own partial update.
- **Pipecat's defaults ride along.** Pipecat sends client events with `model_dump(exclude_none=True)`, so a field with a default is sent unless set to None. xAI's `SessionProperties` defaults `voice="eve"` and `turn_detection=TurnDetection(type="server_vad")`: a partial update built bare would change the voice and the pause. `FastVoiceGrokRealtimeLLMService._partial_session` sets both to None. OpenAI's `InputAudioTranscription.model` defaults to the Whisper model, so the partial copies the call's transcription object rather than building a new one.
- **Two copies of the instructions.** Once the call holds a context (after the first tool result), Pipecat's full session update takes `settings.system_instruction`, not `session_properties.instructions`. Both are written.
- **A bad code ends the call.** OpenAI refuses the whole update over a language it does not list, so only listed codes go out.
- The language table moved from `providers.py` to `voice_bot/realtime_language.py`, and every listed language now has a name. Before, only seven had one, so a call started in Japanese was told "Always respond in English". `ui/src/test/call-language.test.ts` reads the list from the new file.

## Not done

- Done the same day: the voice-bot reports the switch (`control.language`) and the runtime keeps it on the live call's record, so a reconnect of the call opens in it, for the rest of the call. See `2026-11-17-realtime-call-language-kept-on-reconnect.md`.
- Live check on dev-host still owed: a realtime call on OpenAI and one on xAI, asked for French, the agent agreeing, then the voice and the transcript in French.
