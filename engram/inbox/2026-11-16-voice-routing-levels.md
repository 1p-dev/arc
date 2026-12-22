# Voice routing: which level decides an agent's voice, and Follow the voice lists (4.0.34)

Frank put Microsoft (free) first in Admin › Voice Models › Speech on 2026-11-16, and calls with `main` still spoke with ElevenLabs. The audit (`.local/arc-build/investigate-voice-routing.md`, dev-host build 4.0.31-dev) found three causes: live calls never read the Speech list (they read Live calls, `live-voice`, which holds only ElevenLabs and OpenAI); `main` had a voice of its own (`voice-config.json`: ElevenLabs Isla, `eleven_v4`), which outranks every list for calls and spoken replies alike; and nothing in the UI or the gateway log said so.

## The levels, highest first

- **Calls** (`voice.session.start`): Fast voice (the agent's `realtimeMode`, while OpenAI is connected and a realtime model exists), the request's provider (only the Voice Harness sends one; a call from a chat blanks it in `VoiceOrb`), the agent's own voice, the started call (a reconnect), then the Live calls list. Listening takes the same steps with its own fields, then follows the speaking provider.
- **Spoken replies and `audio_say`** (tts.ts `planSpeech`): a provider the request names, the agent's own `ttsProvider`, then the Speech list (`spoken-replies`).
- **Voice notes, recordings, attachments**: command-line transcribers in `tools.media.audio`, then the Transcription list. The agent's voice plays no part.

"Own voice" is any of `ttsProvider`, `ttsVoiceId`, `ttsModel`, `sttProvider`, `sttModel` for calls, and `ttsProvider` alone for spoken replies.

## Where it lives now

- `runtime/src/voice/own-voice.ts`: `AGENT_OWN_VOICE_FIELDS`, `hasOwnVoice`, `followVoiceLists` (removes the own-voice fields plus `ttsVoiceName` and `narrationModel`; keeps speed, language, instructions, narration stability and Fast voice).
- `runtime/src/voice/call-voice-route.ts`: `inferVoiceProvider` (moved out of `gateway/server-methods/voice.ts`, now with `decidedBy`), `chooseCallProviders` (the call's two providers with the level that chose each: `fast-voice`, `request`, `agent`, `call`, `list`), `liveTranscriptionModel`.
- `runtime/src/voice/agent-voice-route.ts`: `readAgentVoiceRoute`, what a new call from a chat and a spoken reply would use and why. `voice.config.get` returns it with `route: true`, and always says `ownVoice`; `voice.config.set` takes `followLists: true`.
- The gateway log: `voice.session.start <key> agent=<id> stt=<p>/<model> stt_by=<level> tts=<p>/<model> voice=<id> tts_by=<level>`, with `evt: "voice-call-route"` in its fields, once per start.
- `models` tool: `list kind=live-voice`, `reorder` (Speech or Live calls, main agent only, rows above the line only, writes `routing.kind.order.set` with the upper order), `voice agent=<id>` (`runtime/src/agents/tools/models-voice.ts`). `voice_setup`: `follow_lists`, and `get_config` says `ownVoice`.
- UI: `VoiceListScope` on Speech and Live calls (Speech says it is not for calls; both name the agents that bypass the list, linking to their voice settings); `VoiceSourceChoice` in the agent's voice panel (Use this agent's own voice / Follow the voice lists).

## Not done (waiting for Frank)

Microsoft or xAI as call providers (the voice-bot builds only ElevenLabs and OpenAI, `services/voice-bot/src/voice_bot/providers.py`), and local Whisper through a custom OpenAI-compatible endpoint (no transcriber adapter for a custom provider id). The route read does not yet say when a provider it names is turned off for that use (the call or reply would then be refused).
