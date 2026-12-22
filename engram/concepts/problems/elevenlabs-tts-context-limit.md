---
created: 2026-03-26
updated: 2026-04-08
---

# ElevenLabs TTS Context Limit (5 Simultaneous)

## Status: Resolved (twice)

## Problem

"Maximum simultaneous contexts per WebSocket connection exceeded (5)" error from ElevenLabs during rapid user interruptions. Results in 1008 policy violation and "Something went wrong" in the UI.

## Root cause (original, 2026-03-26)

Each interruption closes a TTS context and opens a new one. ElevenLabs takes 2--3 seconds to free contexts server-side, but Pipecat's `_close_context` is fire-and-forget (no acknowledgement). Rapid interruptions ("okay okay okay" every ~2s) stack 5+ unfreed contexts, hitting the limit.

## Root cause (recurrence, 2026-04-08)

Two bugs in `GuardedElevenLabsTTSService` after the flush-on-interrupt refactor (2026-04-01):

1. **Deferred close overwrite**: `_pending_close_ctx` was a single string. Multiple interruptions without `run_tts` firing between them overwrote the previous pending close. The old context was never closed and leaked an ElevenLabs slot.

2. **No ceiling on orphaned contexts**: When the LLM kept getting cancelled before producing text (rapid back-to-back interruptions where the user keeps talking), `run_tts` was never called, so deferred closes never executed. Contexts accumulated until hitting the 5-slot limit.

## Solution

`GuardedElevenLabsTTSService` in `services/voice-bot/src/voice_bot/providers.py`:
- Subclasses `ElevenLabsTTSService`
- **Flush-on-interrupt model** (2026-04-01): `on_audio_context_interrupted` sends `{"flush": true}` instead of `{"close_context": true}`; close deferred to next `run_tts`
- **Stale pending close** (2026-04-08): if there is already a `_pending_close_ctx` when a new interrupt arrives, the old one is closed immediately (not deferred)
- **Interrupt counter safety net** (2026-04-08): `_interrupts_since_tts` tracks consecutive interrupts without a `run_tts` call. After 3, forces WS reconnect (frees all ElevenLabs slots). Resets on normal `run_tts`.
- Reconnect guard retained as last-resort safety net (4+ closes in 12s sliding window)

## Key insight

The problem recurs whenever `run_tts` never fires between interruptions (LLM keeps getting cancelled before producing text). Any deferred-close mechanism must handle the case where the deferral target never executes.

## History
- 2026-03-26: Original fix -- 12s sliding window reconnect guard
- 2026-04-01: Refactored to flush-on-interrupt model with deferred close
- 2026-04-08: Fixed context leak from deferred close overwrite + added interrupt counter safety net
