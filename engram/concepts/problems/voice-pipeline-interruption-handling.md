---
created: 2026-03-20
updated: 2026-07-16
---
# Voice Pipeline Interruption Handling Lessons

## Pipecat interruption path is latency sensitive

`broadcast_interruption` runs synchronously in the aggregator's frame processing loop. Blocking it stalls the entire pipeline. Defer work with `asyncio.create_task` and return immediately.

## Protobuf WebSocket messages bypass JSON handlers

Transport-level `on_message_received` only handles JSON text frames. RTVI client messages (for example `interrupted-text`) arrive as protobuf and flow as `InputTransportMessageFrame`. Handle these in a pipeline processor, not in the transport event handler.

## STT noise handling needs token-level filtering

ElevenLabs Scribe can transcribe coughs as literal words (for example "Cough, cough, cough."). Regexes that only match parenthetical annotations miss this. Filter non-speech by tokenising and comparing words against a noise-word set.

## Interim transcription is a different frame type

`InterimTranscriptionFrame` is separate from `TranscriptionFrame`. Filters must handle both, or interim results will bypass them.

## Smart "hold and decide" interruption debouncing is fragile

Intercepting VAD and holding interruption decisions via monkey-patching can block frame processing, produce spurious `InterruptionFrame`s, and cascade LLM cancellations. A simpler approach is:

- Increase VAD `start_secs` (for example 0.2 -> 0.5) to reduce false triggers.
- Apply a non-speech token filter before tokens reach LLM context.

## ElevenLabs STT rate limiting

After sustained continuous audio (~25s), ElevenLabs can respond with "audio data is being sent too frequently". Reconnection loops that burst buffered audio can retrigger this. This appears to be a Pipecat and ElevenLabs interaction, not fixable purely in application code.

## Two-VAD conflict: 6-second turn delays (2026-03-26)

Running both Silero VAD (local, for turn start/stop) and ElevenLabs VAD (server-side, for transcription commit) caused 6+ second delays. Background noise triggered Silero repeatedly, each trigger cancelling the `SpeechTimeoutUserTurnStopStrategy` timeout.

Fix: replaced VAD-based turn management with transcription-based. `TranscriptionTimeoutTurnStopStrategy` only watches `TranscriptionFrame` timing (800ms after last word). `TranscriptionUserTurnStartStrategy` for turn start (only actual words). Silero retained solely for interruption detection (confidence=0.85, min_volume=0.8).

## ElevenLabs `finalized` flag behaviour (2026-03-26)

`TranscriptionFrame.finalized` is always `False` when ElevenLabs STT uses `CommitStrategy.VAD`. Only `CommitStrategy.MANUAL` sets `finalized=True`. Any logic gated on `finalized` (send beep, latency tracking) will never trigger with VAD commit.

## Terminal error detection (2026-03-26)

Errors matching "session terminated", "too frequently", "rate limit", or "connection closed" must be immediately fatal. The default Pipecat error handling waits for 3 errors in 60s before shutting down, leaving a lingering session that sends audio to ElevenLabs while a new session also sends, triggering more rate limits.

## STT throttle is recoverable (2026-04-01 correction)

ElevenLabs STT "audio data is being sent too frequently" should not kill the
whole pipeline. Pipecat can reconnect the STT WebSocket and self-heal. Keep this
pattern out of the global fatal matcher; reserve immediate fatal handling for
TTS context-limit/session failures and genuine connection death.

## Session overlap prevention (2026-03-26)

When a new voice session starts for the same session key, the old pipeline cancellation must be awaited (up to 3s) before returning. Without this, two pipelines can send audio to ElevenLabs simultaneously, triggering the "too frequently" rate limit.

## Single-word interruption admission gate (2026-07-15)

A weak one-word STT result such as "okay" or "yes" could start a new user turn while the assistant was still replying, so Pipecat cancelled the reply before the caller heard it. The browser also showed raw STT frames before downstream filters had decided whether to accept them.

`services/voice-bot/src/voice_bot/turn_admission.py` adds an admission gate. While an assistant response is pending or playing, it quarantines non-urgent one-word interim and final transcripts for 900 ms:

- An isolated one-word candidate is dropped; a multiword continuation is accepted immediately.
- Immediate one-word control commands ("stop", "wait", "cancel", "no") are retained and never held.
- Interim hypothesis revisions such as "ye" becoming "yes" stay a single candidate, not two distinct words.
- Scripts that commonly omit spaces use a conservative character heuristic: short acknowledgements stay guarded, longer phrases pass promptly.

Placement is load-bearing. The gate sits before the turn controller, transcript flush and LLM context, so a rejected candidate cannot cancel speech, appear in the transcript, or reach conversation history. Both interim and final frames must be gated: holding only final transcripts is insufficient because an `InterimTranscriptionFrame` on its own can start a turn.

This is distinct from the earlier rejected "hold and decide" debouncing (see above). That approach monkey-patched VAD and held `InterruptionFrame`s inside the frame loop, which blocked processing and cascaded LLM cancellations. The admission gate instead holds transcript admission at a dedicated processor seam, never intercepts VAD or interruption frames, and quarantines only weak one-word candidates. Genuine multiword barge-in and urgent control words are never delayed, so the "never suppress interruptions" rule still holds.

Assistant-activity detection distinguishes real `TTSAudioRawFrame` speech from the send beep and hold loop. Utility audio stopping must not make the gate think the response completed, and a delayed stop event from an interrupted response cannot clear a newer pending response. The universal context aggregator broadcasts accepted user start and stop frames upstream; the gate is intentionally before that aggregator and tracks those upstream frames rather than treating raw VAD as an accepted turn. The output transport broadcasts bot-speaking frames for all output audio, including beeps and hold music, so a bot-stop alone is not proof a response ended -- real TTS audio must have started first.

ElevenLabs STT VAD confidence was restored from `0.6` to `0.85`. Browser volume gating cannot identify another nearby speaker, and Pipecat's Silero analyser is downstream of STT, so neither prevents a weak transcript from being emitted at source.

Pipecat's RTVI observer now ignores frames emitted directly by STT and the non-speech filter, and reports only the accepted copy emitted by the admission gate. On the UI side, `wsClient.ts` and `Voice.tsx` preserve interim-versus-final transcript state, mark the accepted LLM turn separately, wait for the socket to open before resolving `connect()`, reject stale socket callbacks after reconnect, and suppress late assistant audio during an accepted interruption.

Verified with 14 voice-bot unittest cases, `compileall`, 6 `ws-client-transcript` vitest cases, UI typecheck and targeted ESLint. Live acoustic validation is still required after deployment: isolated false words during a long reply, urgent "stop", quiet "hang up", genuine multiword barge-in, hold-sound timing, reconnect, and a language without word spaces. Full detail in an internal note. See also [[voice-pipeline]], [[voice-orb-ui]] and [[elevenlabs-tts-context-limit]].

## History
- 2026-07-16: Added the single-word interruption admission gate (`turn_admission.py`): a 900 ms quarantine of non-urgent one-word interim and final transcripts placed before the turn controller, transcript flush and LLM context, with control-word passthrough ("stop"/"wait"/"cancel"/"no"), a space-free-script character heuristic, real-`TTSAudioRawFrame` assistant-activity detection, restored ElevenLabs STT VAD confidence `0.6` -> `0.85`, RTVI observer reporting only the accepted copy, and `wsClient.ts`/`Voice.tsx` interim/final and stale-callback handling. Reconciled it against the earlier "hold and decide" fragility lesson. Cross-linked [[voice-pipeline]], [[voice-orb-ui]] and [[elevenlabs-tts-context-limit]].
