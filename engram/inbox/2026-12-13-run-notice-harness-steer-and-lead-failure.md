---
date: 2026-12-13
kind: note
tags: [run-notice, acp, harness, steer, session-input, antigravity, idle-reaper]
topic: Run notices interrupt-steer into running harness turns and report undelivered failures to the session lead
---

# Run notices into running harness turns and failure reporting (T-1201)

When an ACP coding harness session has a turn still open in `AcpSessionManager.activeTurnBySession` (for example, Antigravity CLI holding an open turn while an internal background command runs), a `run-result` system notice used to stall silently behind it: `runResultDelivery` (`runtime/src/run-notice/notice.ts`) omitted `steerMode: "interrupt"`, `steerQueuedSessionInputIntoHarnessTurn` (`runtime/src/agents/session-input/gateway.ts`) rejected every `input.kind !== "user"` item, and the FIFO fallback dispatched a second turn with `mode: "steer"` (`runtime/src/commands/agent.ts`), which `AcpSessionManager` (`runtime/src/acp/control-plane/manager.core.ts`) queued behind the open turn in `withSessionActor` without cancelling it.

`runResultDelivery` and `runNoticeExpiredDelivery` now set `steerMode: "interrupt"`. `steerQueuedSessionInputIntoHarnessTurn` admits `run-result` system entries (while leaving passive system entries such as `api-error` unsteered and without lifting session halts) and passes them into `steerIntoHarnessTurn` (`runtime/src/acp/harness-steer.ts`), which runs the same origin, outside-turn, scheduled-turn, and agent-use gates as `commands/agent.ts`, passes `doNotCutToolCalls: true` so harnesses whose steer cuts running tool calls (`acp.steerCutsToolCalls`, such as Claude Code) return `unsupported` while any tool call is in flight and let the notice wait for the turn to end, formats the steered prompt with `buildHarnessSystemNoticeText`, and writes a typed `buildSystemEntryMessage` transcript row carrying the notice's idempotency key. When the harness has no running turn (including after the own-process idle reaper ends its adapter), `steerIntoHarnessTurn` returns `"no-turn"` and the queue falls back cleanly to starting and resuming a fresh turn.

If a `run-result` cannot be delivered and dead-letters, `notifySender` (`runtime/src/agents/session-input/gateway.ts`) logs `evt=run-notice-delivery-failed` at warn and enqueues a `team-chat-undelivered` interrupt notice (`runNoticeFailureLeadNotice` in `runtime/src/agents/session-input/sender-notice.ts`) to the target session's canonical lead (`leadKeyOf`). When a `session_notice` webhook POST fails with HTTP 4xx or 5xx, `createHooksRequestHandler` (`runtime/src/gateway/server-http.ts`) logs `evt=run-notice-post-failed` at warn.
