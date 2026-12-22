---
created: 2026-04-28
updated: 2026-04-28
---
# Voice Dictation Stability

Voice dictation became unstable because turn-stop thresholds were tuned for terse Q&A, not natural pauses. Premature turn ends caused LLM cancel/restart cycles, which exhausted ElevenLabs active TTS contexts.

## Fix Pattern

- Use less aggressive silence thresholds for dictation. The 2026-04-28 baseline restored transcription timeout to 0.8 seconds and ElevenLabs VAD silence to 1.2 seconds.
- Track live ElevenLabs contexts from open to `isFinal`, not just local close calls.
- Reconnect the WebSocket before opening too many simultaneous contexts. The production guard reconnects before handing ElevenLabs a fourth slot.
- Treat ElevenLabs `max_active_conversations` as recoverable when the local live-context cap is in place. A fatal error path can kill the call before the auto-reconnect lands.

## Why The Old Guards Missed It

Interrupt counters only ran when there was a live audio context. Interrupts during LLM generation had no TTS context yet, so they bypassed the counter. Recent-close tracking also underestimated server-side contexts because ElevenLabs frees slots asynchronously.

## History

- 2026-04-28: Voice bot thresholds, live context tracking, reconnect guard, and fatal-pattern handling updated and deployed to dev-host.
