> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# 2026-09-24: #778 stall timeout and stuck-turn notice, #748 Speak Back per-run flag

Lane {b778}, round coordinated by {a80}. Branch `lane/b778-748`, not merged or deployed. The #778 half is folded into `engram/concepts/problems/hung-llm-run-watchdog.md`; this note carries the detail and the gotchas.

## #778

- Stall timeout: `PROVIDER_STREAM_STALL_TIMEOUT_MS` (5 min) in `runtime/src/agents/pi-embedded-runner/provider-first-content-timeout.ts`, same wrapper as the first-content deadline. Armed on the first upstream event, re-armed on every event. Message `Provider response stalled mid-stream (no events for 300s).`; `failover-matches.ts` regex widened to `provider response stalled (?:before first content|mid-stream)`. Pi's `isRetryableAssistantError` does not match it (checked in the unit test), so the silent model is not retried before fallback. The failed assistant message keeps the partial content, like a mid-stream disconnect.
- The wrapper previously returned the bare stream function when `PLAYER_ONE_PROVIDER_FIRST_CONTENT_TIMEOUT_MS=0`; it now always wraps (the stall deadline applies regardless), which also means the empty-stream-to-error conversion now applies with first-content disabled.
- Stuck notice: `logging/diagnostic.ts` `DEFAULT_STUCK_SESSION_WARN_MS` 120 s -> 5 min. Before this, `lastActivity` only moved on session state changes, so "stuck" meant "processing for two minutes", i.e. every long turn, and the warning repeated every 30 s tick. Now progress comes from an `onAgentEvent` listener (sessionKey from the event, else the run context, because hidden runs strip it) and from the stream wrapper's `onEvent` (thinking deltas emit no agent event unless reasoning is streamed). `SessionState.stuckNoticeAt` makes it once per stall.
- Heartbeat started unconditionally in `gateway/server.impl.ts`; config is now read only when a turn is running.
- Durable record: the rolling log is in `/tmp/player-one` (`resolvePreferredPlayerOneTmpDir`), which a k8s pod replacement loses and which prunes at 24 h, so the durable record is the domain event outbox. Publishing from `logging/diagnostic.ts` added three modules (publishers, bus, system-agents) to `plugin-sdk/vault.ts`'s graph and broke `plugin-graph-budget.test.ts` (3530 > 3527); the bridge lives in `gateway/stuck-reply-events.ts` instead, fed by a new diagnostic event `session.stuck.cleared`.
- Latent oddity seen, not changed: `pi-tools.before-tool-call.ts` calls `getDiagnosticSessionState({ sessionKey, sessionId: agentId })`, which overwrites the state's `sessionId` with the agent id and, for a session with no state yet, can match another session's state by that id.

## #748

- The standing "call audio_say first" block rides the per-call trailing context; after `audio_say` returned, the model read it again and called again. Fix: `runtime/src/agents/pi-embedded-runner/run/attach-trailing-model-context.ts` (replaces the inline wrap in attempt.ts) drops `SPEAK_BACK_STANDING_CONTEXT` once `isAudioSaySpokenResult` sees a success. The flag is `AgentRunContext.speakBackSpoken` so a fallback attempt of the same run also goes without; attempt-local floor when a run registered no context. The 236668fd6 guard (`claimed` set, `already_spoken`) is removed; `AUDIO_SAY_TOOL_NAME` stays (now exported).

## Gotchas for the next lane

- `heavy.sh` refuses `pnpm tsgo` (whole-tree typecheck is CI's); use `oxlint --type-aware` on the touched files.
- `runtime/.generated/config-baseline.json(l)` is stale on main (a full `pnpm config:docs:gen` rewrote ~1,300 lines of unrelated drift); edit only the lines you changed.

## Current retrieval

- [hung llm run watchdog](../../../concepts/problems/hung-llm-run-watchdog.md)
- an internal note
