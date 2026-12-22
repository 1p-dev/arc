---
date: 2026-11-14
kind: problem
tags: [chat_read, mcp, inbox, system-entry, rate-limit, refusal, run-refused, limit-card, no-model-selected, chat-request-failure]
topic: A run refused at once left its entry in the transcript, but chat_read and the harness inbox hid it
---

# Refused runs: the entry was written, the harness could not read it (2026-11-14)

## What was seen

On dev-host, runs in two chats (`agent:main:aa:b9cc4966…`, `agent:main:aa:e7391bea…`) were refused at once: the ChatGPT sign-in was at its limit and nothing else in main's chain was routable. The log showed `model fallback decision: decision=skip_candidate … reason=rate_limit next=none`, then `[chat-lifecycle] run error … seq=1`. Over the Player One MCP, `chat_read` returned only the harness's own message, so a caller could not tell "refused" from "still thinking".

## What was wrong

Not the writer. Each refused run had already written ONE typed `rate-limit` entry (`<runId>:system-error`, from `server-chat.ts` `emitChatFinal`, carrying `data.modelFailure` with phase 1's limit card text and the key that could serve). The web chat draws it as `ErrorBubbleCard`. The reader was the gap: `chat_read` and the inbox filter with `isChatHistoryMessage(..., { includeSystem: false })`, which drops every typed entry, the run's refusal included.

## The fix

- `RUN_REFUSAL_SYSTEM_ENTRY_TYPES` (`sessions/system-entry.ts`) names the entries that say a run was refused or failed: the ten provider and run errors, `model-refused` and `inline-user-turn-rejected`. `isRunRefusalEntry` (`sessions/system-entry-reader.ts`) asks by type. `isChatHistoryMessage` takes `includeRunRefusals`, set by `chat_read` and the harness inbox, so the entry shows as a `System:<type>` row. Every other typed entry (mode change, compaction, fallback, context) stays out. The UI's own `SYSTEM_ERROR_TYPES` in `cards.tsx` is the same set; it cannot import the runtime's.
- A refusal thrown before any lifecycle event (the no-model check in `commands/agent.ts`) was recorded from its message alone, as a bare `api-error`. `persistChatRequestFailureToTranscript` now takes the card from the thrown `ModelFallbackFailureError` (`failure`), and `chat.ts` `persistServerOwnedFailure` passes it, so the chat reads "No model is selected" under the same `<runId>:system-error` key. The lifecycle writer and this one dedupe on that key in either order, so a retry adds nothing.
- The limit card's sentence says when the limit lifts, as a clock ("to reset at 10:00 UTC", dated when not today, "the first at" when several providers are named). A span would be false when the stored entry is read hours later.

## Gotchas

- Passing `failure` from `chat.ts` also feeds `isDrainRefusalHeldByQueue` (`agents/session-input/drain-hold.ts`): a `chat.send` turn refused by a draining gateway whose client id is a pending session-input row is no longer written as a user row. That is the drain-hold rule the `agent` path already follows.
- `gateway-restart` is not in the refusal set, so a harness still sees nothing for a drain refusal.
- A refusal row's text carries the stored `[system] ` prefix, so `chat_read` shows the `System:<type>` header and then `[system] ⚠️ …`.
- `vi.resetModules()` in `chat-request-failure.test.ts` breaks `instanceof ModelFallbackFailureError` for a class imported at the top of the file; import it dynamically after the reset.
