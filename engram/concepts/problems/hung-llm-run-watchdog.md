---
created: 2026-04-02
updated: 2026-09-30
---

# Hung LLM Run Watchdog

## Problem

LLM HTTP requests to Anthropic can hang indefinitely -- no response, no stream events, no error. The gateway's default agent timeout is 48 hours (`DEFAULT_AGENT_TIMEOUT_SECONDS = 48 * 60 * 60` in `runtime/src/agents/timeout.ts`), so the abort controller stays alive and `chat.history` legitimately reports `status: "running"`. The UI thinking indicator animates forever.

Existing UI guards (poll reconciliation on `chat.history`, visibility change fetch, reconnect fetch) all work correctly but cannot help because the server itself says the run is active.

## Key code paths

- `chat.history` handler (`runtime/src/gateway/server-methods/chat.ts:1175-1187`): checks in-memory `chatAbortControllers` (source of truth), nullifies stale persisted "running" status
- `useChatSync.ts:858-881`: clears `isRunning` when server says idle but UI thinks running (only works if server agrees the run is dead)
- `chat-abort.ts`: abort controller type has `startedAtMs` and `expiresAtMs` but no `lastActivityAtMs`

## Current UI recovery

The quiet-run watchdog in `useChatSync.ts` reconciles server state but is non-destructive; only the operator's Stop aborts a run. The April force-abort-on-two-minutes behaviour is historical, not the current contract. A durable stuck notice points at Stop without killing a legitimately quiet tool.

## Related variant: provider first-content stall after tool continuation (2026-07-14)

A distinct but adjacent stall. A fallback model completed a tool call, persisted its tool result, then appeared stuck on that tool for several minutes while later messages queued behind the still-held session and main execution lanes. The Pi continuation loop was healthy: it emitted the tool result and began the next provider subcall, but that subcall received only the provider's bare `start` event. No text, thinking, tool-call delta, terminal event or transport error followed.

Two separate gaps made it look like a continuation deadlock:

- the stream boundary had no deadline for meaningful first content;
- the UI treated the last activity group as active whenever the whole assistant
  message was active, even when every tool in the group already had a result.

The existing fallback-candidate timeout was unsuitable because it bounds the whole agent turn, including legitimate long tool execution and continued reasoning. See the event log an internal note for the verbatim account.

## Server-side fix: provider first-content deadline

The embedded runner now wraps every provider `StreamFn` call with a configurable first-content deadline. Default is `180` seconds; `PLAYER_ONE_PROVIDER_FIRST_CONTENT_TIMEOUT_MS=0` disables it. The deadline:

- ignores bare and structural start events, empty deltas and empty block ends;
- clears after non-empty provider output, a completed tool call, or a terminal
  provider event;
- aborts only the stalled transport through a private signal;
- emits an ordinary provider error while leaving Pi's run signal active, so
  Player One's outer model fallback can select the next candidate;
- does not bound tool execution; after stream events begin, the separate five-minute mid-stream deadline below owns continued silence.

The error text **deliberately avoids the word `timeout`**. Pi's broad retry matcher would otherwise retry the same silent model before Player One could fall back. Player One's own classifier recognises the dedicated stall phrase as a timeout reason. This rides the same typed model-fallback continuation machinery documented in an internal note.

### UI: activity group settles when its own parts finish

The chat UI now marks an activity group active only while one of its own parts is running. When a completed tool is followed by a pending model response, the tool card settles and the small thinking icon appears in the permanently reserved 30px footer. No extra label or message row is added, so the bottom-pinned thread does not resize. This complements the live tool-result reconciliation that stops a completed tool from re-rendering as running.

## Server-side: mid-stream stall timeout and the stuck-turn notice (#778, 2026-09-24)

The first-content deadline clears on the first chunk, so a stream that started and then went silent, or a tool that never returned, was previously bounded only by the 48-hour run timeout (#778: a webchat hung for ten hours until a restart). The implemented correction has two pieces:

- **Stall timeout.** `PROVIDER_STREAM_STALL_TIMEOUT_MS` (5 minutes, a named constant, not configurable) in `provider-first-content-timeout.ts`, inside the same wrapper as the first-content deadline, so every provider has it. Armed on the first upstream event and re-armed on every event of any kind, so a slow stream whose events keep arriving is never cut. On expiry it ends the attempt with `Provider response stalled mid-stream (no events for 300s).`: no "timeout" word, so Pi does not retry the silent model; `failover-matches.ts` classifies it as `timeout`, so model fallback continues. Provider keep-alive pings are not surfaced by pi-ai as stream events and do not re-arm it.
- **Stuck-turn notice, on by default.** The diagnostic heartbeat (`logging/diagnostic.ts`) now always runs. `lastActivity` moves on every agent event and every provider stream event, so the threshold measures silence, not turn length; the default is 5 minutes (`diagnostics.stuckSessionWarnMs`). Once per stall it logs `stuck session:` and emits `session.stuck`, which `gateway/stuck-reply-events.ts` records as the domain event `chat.reply.stuck` (durable in `orchestration.db`); progress or the run ending clears it (`chat.reply.stuck.cleared`). `chat.activity` carries `sessionActivity.stuck`, and the web chat shows "This reply looks stuck. Press Stop..." until the turn moves again. It never stops the turn.

The controller reaper (abort a silent run from the maintenance sweep) is still not built, deliberately: a legitimately quiet tool would be killed. The notice plus Stop is the recovery for a hung tool.

Disabling the first-content timer with `PLAYER_ONE_PROVIDER_FIRST_CONTENT_TIMEOUT_MS=0` does not disable the wrapper, the mid-stream deadline or empty-stream error conversion. The gateway bridge owns publication of stuck/cleared events so importing diagnostic helpers does not pull the event bus into SDK graphs. Session transcript locks are process-reentrant by default; a dead-pid lock at boot is evidence of an interrupted process, not proof that a same-process turn was blocked by that lock. Ownerless-lock recovery is a separate failure class in an internal note. A synchronous pre-call compaction block can also defeat model-facing recovery instructions; see an internal note and an internal note.

## History

- 2026-04-02: Discovered and fixed (UI-side watchdog); gateway-side fix documented as future work
- 2026-07-16: Folded in the 2026-07-14 provider first-content stall after tool continuation. Added the embedded-runner first-content deadline (`OPENCLAW_PROVIDER_FIRST_CONTENT_TIMEOUT_MS`, default 180s), the deliberately `timeout`-free error phrasing that lets Player One fall back before Pi retries the silent model, and the UI activity-group settling fix. Reframed the open server-side item as a mid-stream silent-controller reaper (the first-content case is now covered at source). Cross-linked an internal note, an internal note and [[agent-rpc-abort-broken]].
- 2026-09-24: #778. Mid-stream stall timeout (5 minutes, every provider, falls back) and the stuck-turn notice on by default (5 minutes of no progress, durable `chat.reply.stuck` event, chat line pointing at Stop, never kills). Replaced the "still open" reaper section.
