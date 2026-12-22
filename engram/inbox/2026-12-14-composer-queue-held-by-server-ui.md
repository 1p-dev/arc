---
title: Web chat composer queue moved to server-held view (UI side)
date: 2026-12-14
tags: [ui, chat, composer-queue, delivery, idempotency]
task: T-1214
---

# Web chat composer queue moved to server-held view (UI side)

The web chat composer queue no longer lives in browser `localStorage` (`player-one:chat-queue:*`). `useChatSync.ts` now mirrors the server's authoritative `QueueSnapshot` (`{ sessionKey, paused, pauseReason, revision, items }`) hydrated from `sessions.messages.open.composerQueue`, refreshed via `chat.queue.list` on fallback open, reconnect, or tab visibility return, and updated live through `"chat.queue"` push events guarded by a monotonic `revision`.

## What changed and what was removed

Deleted `ui/src/lib/chat-queue-storage.ts`, `ui/src/hooks/useChatQueuePause.ts`, and `ui/src/hooks/useChatQueueReconcile.ts`, together with client-side outbox persistence, `bootedAtMs` restart parking, `agent.wait` 8 s reconciliation, `chat.deliveryStatus` polling, `sendNowFromQueue`, and client-side `pumpSendQueue` / `steerSendMidRun` draining.

Added `ui/src/lib/server-composer-queue.ts` for snapshot normalisation, revision monotonicity, structured `duplicate_message_id` detection, `SendPreAcceptError` composer-draft restoration, `session-settings` `patch`/`unsetFields` splitting, reorder ID computation, one-shot cleanup of legacy `player-one:chat-queue:*` storage keys, and in-memory voice upload claim tracking (`useAudioRecorder.ts`).

## Key UI invariants to preserve

Idle sends still call `agent` (or `chat.send` for idle `/commands` and `remoteAgent`) with an in-memory optimistic timeline preview so there is no round-trip delay before the user bubble appears; if `agent` races another device or turn and returns `{ status: "queued" }`, the hook drops the optimistic preview and hands display to `"chat.queue"`.

Any send refused with `details.reason === "duplicate_message_id"` is treated as already delivered: the optimistic preview is dropped silently with no error toast and no composer draft restore, followed by a bounded transcript delta sync.

A pre-accept failure before the server holds the message throws `SendPreAcceptError` after showing one error toast; `AgentRuntimeProvider` restores both text and `File` attachments back into the composer without emitting a second upload-error toast.

Mid-turn live overlay splitting (`stream-split-at-delivered-interruption`) checks server queue items in `state === "steered" | "read"` whose `idempotencyKey !== activeRunId` (relying on the contract that sequenced `session.message` emits before `"chat.queue"` retires the item), while `findForeignInterruption` still covers hosted chats, teammates, and other devices.

`chat.queue.edit` preserves any existing `<chat-attachments>` manifest block when editing text so queued messages with attachments never lose their file manifest, and `useQueueComposerDraft` awaits `updateQueuedMessage` so a `started`/`read` race keeps the user's edited draft in the composer instead of silently discarding it.
