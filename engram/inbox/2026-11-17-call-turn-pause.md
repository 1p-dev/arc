---
date: 2026-11-17
kind: decision
tags: [voice, calls, turn-end, end-of-turn, turn-detection, vad, server-vad, semantic-vad, eagerness, silence-duration, endpointing, xai, grok, openai, elevenlabs, realtime, chained, call-turn-pause, chat-settings, all-agents, voice-bot]
topic: One pause before a caller's turn ends, for every call mode and provider, chosen per installation on Chat settings › Voice › All agents (Short, Normal, Long)
---

# The pause before a caller's turn ends (2026-11-17)

Frank, after a realtime call on xAI (`grok-voice-think-fast-2.0`): "it works really well but the cut off to post is a bit short". The call's transcript showed his words saved as separate fragments, each its own conversation item ("Okay so" at 23:35:19.9, then "Okay so, um, I'm just checking how this works." 4 s later), so xAI's server VAD at its default committed turns at short pauses mid-sentence. `build_grok_realtime_service` had sent `TurnDetection(type="server_vad")` with no values, and xAI documents no default for `silence_duration_ms`, `threshold` or `prefix_padding_ms` (only `idle_timeout_ms`, default null; docs.x.ai/docs/guides/voice/agent, 2026-11-17).

## What changed

- **One value, one owner.** `runtime/src/voice/turn-end.ts`: `CALL_TURN_PAUSES` (short 500, normal 1000, long 2000 ms), `DEFAULT_CALL_TURN_PAUSE` (normal), `DEFAULT_TURN_END_SILENCE_MS` (1000) and `callTurnEndSilenceMs(cfg)`. The installation's choice is `agents.defaults.callTurnPause` (`short`, `normal`, `long`; unset is normal).
- **Carried with the call.** `voice.session.start` puts it on the voice session as `turnEndSilenceMs`; `buildRecord` in `sessions.ts` keeps the call's own across the voice-bot's control.start and defaults it when nothing names one; `tunnel.ts` drops a tunnel peer's value (the gateway's to give, like the Fast voice tools). The voice-bot reads `turn_end_silence_ms` / `turnEndSilenceMs` in `SessionDescriptor.from_payload`, clamps to 300..3000 ms (ElevenLabs' range), and takes the default when a runtime sends none (`voice_bot/turn_end.py`, pinned by `turn-end.test.ts`).
- **Where it lands** (old value first):
  - realtime xAI: `TurnDetection.silence_duration_ms`, unset to 1000 ms;
  - realtime OpenAI: `SemanticTurnDetection.eagerness`, `auto` to `low` (low from 800 ms, auto below; semantic VAD takes no silence, so Normal and Long are both `low`; OpenAI documents max waits of 8 s low, 4 s medium/auto, 2 s high);
  - chained ElevenLabs STT: `vad_silence_threshold_secs`, 1.02 s to 1.0 s (already about a second);
  - chained OpenAI STT: `turn_detection` was `None` (field omitted, session default 500 ms), now `{"type": "server_vad", "silence_duration_ms": <pause>}`;
  - chained xAI STT: `endpointing`, unset (xAI's 400 ms) to 1000 ms.
  The chained turn-stop wait after the last final transcript stays 0.68 s (`TranscriptionTimeoutTurnStopStrategy` in `bot.py`), so every chained call now waits about 1.7 s at Normal, as ElevenLabs calls already did.
- **The row.** Chat settings › Voice › All agents › **Pause before your turn ends** (`VoiceAllAgentsPage.tsx`, `useCallTurnPause.ts`, `ui/src/lib/call-turn-pause.ts`), beside Call language, deliberately not on Admin › Voice Models › Calls (another change was editing that tab). It reads `config.get` and writes `config.patch` through `patchConfig`; Normal writes null. The `agents` prefix is kind `none` in `config-reload-plan.ts`, so the write restarts nothing.

## Compatibility

- An older voice-bot ignores `turnEndSilenceMs` (from_payload reads only the names it knows), so no tunnel capability gates it; its calls keep the old values until the voice-bot is deployed.
- A new voice-bot with an older runtime takes the default, 1000 ms.
- A direct, unprepared `/start` (not from this runtime's UI) goes through control.start with no existing record and gets the default rather than the installation's choice; every runtime-started call is prepared (`bot-http.ts` sends `preparedSession: true`) and keeps the value voice.session.start gave it.

## Gotchas found on the way

- **The chained turn ends on finals only.** `TranscriptionTimeoutTurnStopStrategy` resets on `TranscriptionFrame` alone. ElevenLabs and xAI STT emit no speaking frames, so once a mid-sentence pause commits a final, the turn ends 0.68 s later even if the caller is speaking again; only OpenAI STT's proposed speaking frames hold the turn open (Pipecat 1.16 `UserTurnController._trigger_user_turn_stop` returns while `_user_speaking`). That is why the pause goes on each STT's end of speech, not on the 0.68 s wait. Letting interim transcripts hold the chained turn would be a separate change; it was left alone here.
- Pipecat 1.16's `pipecat.services.grok.realtime.events` re-exports `pipecat.services.xai.realtime.events` (deprecated since 0.0.108); `TurnDetection` there has `threshold`, `silence_duration_ms`, `prefix_padding_ms` and `idle_timeout_ms`, all default None, and the session update is sent with `exclude_none=True`.
- Telephony is not covered: its provider hears the caller.

## Checks

On the light runners (runner-3, runner-4), at 96efac5a54: the whole voice-bot suite (256 passed, `tests/test_turn_end.py` 10 of them); runtime `turn-end.test.ts`, `sessions.test.ts`, `tunnel.test.ts` and `voice.rpc.test.ts` (102 passed), `config:schema:check`, `config:docs:check`, the plugin graph budget and type-aware oxlint (no errors); UI `vitest related` on the changed files (19 files, 239 passed), eslint and `npm run typecheck`. `scripts/check-landing.sh` passed lint, boundaries and the platform whole-tree tests; its runtime whole-tree step failed only in `bash-tools.exec.permission-modes.test.ts`, every case refused by the exec memory admission limit on the 5 GB runner ("0 MiB remains in Player One's protected exec budget"), and that file alone passes (120 tests). Nothing was checked on a live call.
