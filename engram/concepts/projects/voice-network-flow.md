---
created: 2026-03-24
updated: 2026-09-30
---



# Voice System -- Full Network Flow

End-to-end signal path for the voice system, from browser microphone to speaker output. Covers all network hops and known sources of stuttering/latency.

## Network diagram

```
BROWSER (UI)
  VoiceOrb.tsx
    voice.session.start  (runtime RPC: prepares the call, returns VOICE_BOT_PUBLIC_URL)
    voice.bot.start      (runtime RPC: the RUNTIME posts /start to the voice-bot
                          at VOICE_BOT_URL's host, with the voice token; #903)
      response: {sessionId, wsUrl: "/ws/{id}"}

    WebSocket wss://<VOICE_BOT_PUBLIC_URL>/ws/{sessionId}   (the browser's only
      request to the voice-bot: an https fetch to its host is refused by the
      UI's connect-src wherever that host is another origin, as on Kubernetes)

  wsClient.ts (WebSocketVoiceClient)
    Mic:      getUserMedia -> AudioContext(16kHz) -> AudioWorklet
              -> PCM16 Int16Array -> protobuf Frame(AudioRawFrame)
              -> ws.send(binary)

    Playback: ws.onmessage -> deserialize protobuf
              -> Int16Array -> AudioWorklet(24kHz) -> speakers

    RTVI:     protobuf MessageFrame(JSON)
              bot-started/stopped-speaking, user-started/stopped-speaking,
              bot-output (word captions), user-transcription,
              client-ready, interrupted-text

         |                                          ^
         | reverse proxy (/voice-bot -> :7860)      |
         v                                          |

VOICE-BOT (Python, port 7860)
  app.py (FastAPI)
    POST /start -> create session -> return wsUrl
    WS /ws/{id} -> accept -> run_voice_session()

  bot.py -- Pipecat pipeline (per-session, inline in WS handler):

    transport.input (FastAPIWebsocketTransport)
      | AudioRawFrame (16kHz PCM16 from browser)
      | + Silero VAD (start_secs=0.5)
      v
    stt (ElevenLabs Scribe realtime STT)             --- hop 1
      | TranscriptionFrame
      v
    noise_filter (NonSpeechFilter)
      | drops "(coughing)", noise words
      v
    phase_processor (SessionPhaseProcessor)
      v
    user_aggregator (LLMContextAggregator)
      | builds [system, user] message array
      v
    message_buffer_processor (MessageBufferProcessor)
      | enriches with buffered/interrupted context
      | LLMMessagesFrame
      v
    llm (TunnelLLMService -> WS tunnel -> gateway -> OpenClaw /v1/chat/completions)  --- hop 2
      | LLM requests travel over persistent WS tunnel to gateway (shared voice-bot arch)
      | Voice always uses passthrough (direct model, not agent pipeline)
      | Default model: Haiku 4.5
      | Session history managed server-side via session key
      | TextFrame (streamed tokens)
      v
    speed_processor (SpeedCommandProcessor)
      | extracts [speed:X.X] tags
      v
    first_token_tracker (FirstTokenTrackerProcessor)
      | latency tracking, empty response retry, hold sound after 5s
      v
    error_speaker (ErrorSpeakProcessor)
      v
    tts (ElevenLabs TTS)                             --- hop 3
      | TTSAudioRawFrame (24kHz PCM16)
      v
    transport.output -> protobuf -> WebSocket -> browser
      v
    assistant_aggregator -> context_reset (clears LLMContext)
```

## Three external network hops

| Hop | What | Typical latency | Notes |
|-----|------|-----------------|-------|
| 1 -- STT | Browser audio -> voice-bot -> ElevenLabs Scribe (realtime WS) | 50--200ms | Rate-limits after ~25s continuous audio. Reconnection bursts retrigger it. Pipecat/ElevenLabs interaction, not fixable in app code. |
| 2 -- LLM | voice-bot -> Player One gateway -> upstream LLM provider | 500ms--13s+ | First-token latency varies by provider/model. During bootstrap (agent setup), can be 10--13s. Hold sound plays after 5s. |
| 3 -- TTS | LLM text tokens -> ElevenLabs TTS (streaming) | 100--300ms | Generally fast, but rate limits can cause gaps. Speed changes mid-stream add re-init cost. |

## Known stuttering causes

### Playback buffer underrun (most likely for audible stuttering)

The browser `PlayProcessor` AudioWorklet has no jitter buffer -- it plays chunks as they arrive. If a protobuf frame is delayed (WS congestion, GC pause), the worklet outputs silence until the next chunk, causing an audible gap. A ring buffer with ~100--200ms pre-buffering would smooth this out.

### Protobuf deserialization on main thread

`deserializeFrame()` runs in `ws.onmessage` on the main thread. If the UI is busy (React re-render, other JS), frames queue up and audio delivery stutters.

### VAD false triggers

Silero VAD with `start_secs=0.5` can still trigger on background noise, causing an `InterruptionFrame` that cancels in-flight LLM and clears the playback buffer. User hears silence, then the bot restarts its response.

### ElevenLabs STT rate limiting

After sustained continuous audio (~25s), ElevenLabs responds with "audio data is being sent too frequently". Reconnection loops that burst buffered audio retrigger this. This is a Pipecat/ElevenLabs interaction, not fixable purely in application code.

### LLM first-token latency

Long gap before the bot starts speaking. The hold sound (after 5s) mitigates but does not eliminate. Varies from 500ms (cached/fast model) to 13s+ (cold agent bootstrap).

### RTVIObserver word-drop (visual only)

Despite the no-queue monkey-patch, `BotStoppedSpeakingFrame` can race with late `TTSTextFrame` events, dropping the last few caption words. Audio plays fine; only the visual captions are truncated.

## Improvement priorities

1. **Jitter buffer in PlayProcessor** -- lowest-hanging fruit. Add ~100--200ms ring buffer to smooth WebSocket delivery jitter.
2. **Move protobuf deserialization off main thread** -- use a dedicated Worker or handle in the AudioWorklet itself.
3. **Investigate ElevenLabs STT reconnection** -- reduce burst audio on reconnect to avoid rate limiting.
4. **VAD tuning** -- increase `start_secs` or add energy-based pre-filter to reduce false triggers.
