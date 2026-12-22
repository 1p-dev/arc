> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# An answered card dropped the thread by 99 px: the press's preview row drew a different thing from the runtime's row (lane cards-answer-jump, 2026-10-09)

Noticed by lane cards-settle-69 (open item 2): when a card is answered (a pick, a form's Send, a confirm, a reopen), the user-side row that carries the answer shrank from 136 px to 36 px about half a second after the press, and a thread at its bottom dropped by the difference. Lane file: an internal plan (frames, chats, shots, tests). Branch `lane/cards-answer-jump`, fix commit `9461769d1`.

## What it was

- A press is drawn twice under one stable id (`msg-client-<press key>`): first as `useChatSync`'s optimistic row (`buildOptimisticUserMessage`, the browser's preview), then as the runtime's durable row (`runtime/src/ui-cards/compose.ts`) once it lands.
- The preview carried only the readable lines (`chat/preview.ts`, "Pick a hosting plan: choose" and "selection: business"), with no marker and no metadata, so `UserMessage` drew it as the operator's text bubble (name, text, time: 135.75 px at 1280, 156.75 px at 390). The durable row has the marker, so the same row then drew as the answer chip (`UiResponseCard`, 36.3 px).
- The thread had followed the send to its bottom; the shrink made the browser clamp `scrollTop`, so every row above dropped 99 px (1280) or 120 px (390) in one frame. Measured on dev-host with a local build: answer row 135.75 px at 89 ms after the press, 36.3 px from 568 ms.

## The fix

- `buildOptimisticUserMessage(pendingId, text, attachments, uiResponse?)` keeps the press's `uiId`, `action`, `round`, `revision` and `values` (not its idempotency key) as `RawChatMessage.uiResponse`; `ui/src/lib/message-converter.ts` carries it to `metadata.custom.uiResponse`; `parseUiResponseEntry` already reads metadata before the marker. The preview row draws the same chip from its first frame. All three builders pass the press: `sendMessage`, the restored queue (`deserializePendingQueueItem`) and an edited queued message (`updateQueuedMessage`). **A new place that builds a preview of a press must pass the envelope too, or the jump comes back.**
- `describeUiResponse` reads a vault field (`__vault/<name>`) as "secret" by its key: the preview's values hold the field's ticket id there, the durable row the vault reference.
- After: the answer row is 36.3 px from its first frame at 1280 and 390, and nothing above it moves after the thread's one follow to show the new rows (100 px, as on any send at the bottom). Pinned by `ui/src/components/ui-cards/chat/answer-row.test.tsx` (the preview row and the durable row, through the real converter and `UserMessage`, draw the same `outerHTML`).

## The rule underneath

Any optimistic row must draw what its durable row will draw, at the same size. The swap re-renders in place, and under a thread at its bottom a size difference is not a local change: the clamp on `scrollTop` moves the whole thread.

## Recipe for the frames

`.local/cards-shots/answer-jump/answer-live.mjs` (`--phase send` makes a fresh chat in the live-test project and asks Dev-host for `ui_show { recipe: "question", … }` verbatim; `--phase press --chat <url> --width <w> --dist <build>` scrolls the thread to its bottom, records every top-level row's rect every frame and presses the last option in view, or `--button <label>`). Local builds with dev-host's `VITE_*` values, served by Playwright routes over dev-host's runtime, on a lane-own copy of the paired profile. A headless screenshot at 1280 takes about half a second on this box, longer than the before bubble lived: the frames are the evidence there.

## Current retrieval

- an internal note
- [UI cards: thread and mount stability](../../../concepts/projects/ui-cards-thread-and-mount-stability.md)
