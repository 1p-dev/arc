---
name: agency-voice
description: "Voice chat system: Pipecat pipeline, STT/TTS (ElevenLabs), WebSocket transport, VoiceOrb UI, session lifecycle."
metadata:
  openclaw:
    emoji: "🎙️"
disable-model-invocation: true
---

# Voice Chat

Real-time voice conversations with agents via Pipecat (Python). OpenClaw remains the LLM brain; Pipecat handles the voice pipeline (STT -> LLM -> TTS). Transport is WebSocket with protobuf wire format.

## Architecture

```
Browser (AudioWorklet)
  │
  └── WebSocket (protobuf frames) ──> Voice Bot (Pipecat)
                                        ├── STT: ElevenLabs Realtime
                                        ├── LLM: via OpenClaw session
                                        └── TTS: ElevenLabs
```

- **Voice bot**: Python process (`voice-bot/`), runs Pipecat 0.0.105
- **Transport**: `FastAPIWebsocketTransport` + `ProtobufFrameSerializer` (replaced LiveKit WebRTC in Phase 7, 2026-03-20)
- **No external services needed**: no LiveKit server, no Redis, no UDP ports

## Pipeline order

```
transport.input -> stt -> phase_processor -> user_aggregator -> message_buffer_processor -> llm -> first_token_tracker -> error_speaker -> tts -> transport.output -> assistant_aggregator -> context_reset
```

## Wire format

Protobuf `Frame` messages (oneof: `TextFrame`, `AudioRawFrame`, `TranscriptionFrame`, `MessageFrame`).
- Audio: PCM16 in `AudioRawFrame`
- Mic capture: 16kHz
- Playback: 24kHz

RTVI messages travel as JSON inside protobuf `MessageFrame` (bot-output, user-transcription, etc.).

## Session lifecycle

1. Browser calls `/start` (via `/voice-bot/start`). Server registers session, returns `wsUrl: "/voice-ws/ws/{session_id}"`
2. Browser connects WebSocket to the `wsUrl`. Server runs pipeline inline in the WS handler
3. Pipeline sends greeting on `on_client_connected`
4. On disconnect or cancel, pipeline cleans up and WS handler returns

**Stale pipeline cancellation**: `_agent_tasks` dict maps `agent_id` to `(session_id, asyncio.Task)`. New `/start` for the same agent cancels the old handler task.

## Voice session auth

Voice bot authenticates to the gateway plugin with `Authorization: Bearer {token}` using `VOICE_CHAT_API_KEY` / `OPENCLAW_GATEWAY_TOKEN`.

**Gotcha**: the UI pre-creates voice sessions via the gateway directly (`preparedSession: true`), so the voice bot never calls `start` -- only `end`. If the voice bot token does not match the gateway's, the mismatch is invisible until `end` returns 401.

## Key design decisions

### Interrupt-to-cancel model

User speech always wins. Pipecat's native `broadcast_interruption()` cancels in-flight LLM calls. **Never suppress interruptions.** If latency causes UX problems, solve with hold sounds or message buffering.

### Context management

OpenClaw owns conversation history via session key. Voice bot sends only `[system, user]` per turn. `ContextResetProcessor` at pipeline end resets to initial messages after each turn.

### Hold sound

After 5s waiting for first token, loops `hold-loop.mp3` (decoded to 24kHz PCM at startup). Stops on first token, interruption, or response end.

### Interrupted-text tracking

`_InterruptedTextTracker` accumulates LLM output during each response. On interruption, saves partial text. `MessageBufferProcessor` injects it as a system message: `[You were interrupted while saying: "..."]`. Lets the LLM continue naturally.

## Custom processors

| Processor | Position | Purpose |
|-----------|----------|---------|
| `_FirstTokenGate` | shared state | Tracks first-token latency, carries interruption flag |
| `FirstTokenTrackerProcessor` | after LLM | Opens/closes gate, hold sound, empty response detection |
| `MessageBufferProcessor` | before LLM | Enriches prompts with buffered messages from failed turns |
| `ContextResetProcessor` | end of pipeline | Resets LLM context after each turn |
| `ErrorSpeakProcessor` | after LLM | Speaks error phrases with cooldown |

## Empty response handling

1. First empty: random retry phrase + automatic retry
2. Second consecutive: "The system is no longer responding. Please try again later."
3. Third+: "Still not responding. Please try again later."

## Dynamic voice credentials

`plugin/src/voice-credentials.ts` manages speech provider credentials (ElevenLabs).
- Voice session start resolves `sttCredentialId` / `ttsCredentialId` into runtime API keys
- Browser payloads never include raw secrets
- Credentials discovered by scanning all agent auth stores

## Voice setup (first run)

Hidden LLM instruction on first voice tap triggers `voice_setup` tool (4 actions). Sets per-agent voice config and default ElevenLabs voice assignments.

## Browser client

- `ui/src/components/voice/wsClient.ts` -- `WebSocketVoiceClient` (AudioWorklet + protobuf)
- `ui/src/lib/pipecat-ws/frames.ts` -- vendored protobuf frame types
- `ui/src/components/voice/VoiceOrb.tsx` -- audio-reactive pulsing orb with word captions
- `ui/src/pages/Voice.tsx` -- standalone voice page

### VoiceOrb features

- CSS + Canvas rendering (no WebGL)
- Audio-reactive pulsing
- Word captions with 3D zoom-away animation
- Mute squircle, waiting bars
- Inline chat mode (renders inside chat thread)
- Error visibility: heartbeat + disconnect detection

## Startup warmup

`app.py` lifespan `_warmup()` runs before accepting requests:
1. Deferred bot import (avoids blocking uvicorn health checks)
2. Hold sound pre-decode (ffmpeg, cached in module globals)
3. Silero VAD pre-load (ONNX model into OS page cache)

## Deployment

- **Routing**: Traefik strips `/voice-ws` prefix, routes to voice-bot port 7860
- **Browser connects**: `wss://<host>/voice-ws/ws/{session_id}`
- **Docker**: `voice-bot` service in deployment configs
- **UI rebuild required**: after voice-bot deployment, rebuild UI to match wire format

## Key files

- `voice-bot/src/voice_bot/bot.py` -- Pipecat pipeline implementation
- `voice-bot/src/voice_bot/app.py` -- FastAPI server + warmup
- `plugin/src/voice-credentials.ts` -- credential management
- `ui/src/components/voice/wsClient.ts` -- browser WebSocket client
- `ui/src/components/voice/VoiceOrb.tsx` -- voice orb UI
- `engram/concepts/projects/voice-runtime.md` -- detailed reference
- `engram/concepts/projects/voice-pipeline.md` -- pipeline architecture
