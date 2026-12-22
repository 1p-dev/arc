> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The thread reveal's card hold depends on ui-cards' remembered heights, and needs an exact one (2026-10-13)

## The seam

Opening a chat, the thread holds its reveal while a UI card in view is still drawing, because a card this browser has not drawn holds a 96 px place and then grows to its height, and the follow-to-bottom then moves every row above the card's foot (552 px on chat <chat-id> at 1440, 653 px at 390, 91 ms to 1.0 s after the reveal, on every cold load). The hold lasts at most `CARD_HOLD_CAP_MS` (1.5 s) past the moment the thread would have shown, checked every frame; a card slower than that still moves the rows, as the operator ruled. Code: `ui/src/components/assistant-ui/thread/useThreadReveal.ts` (`cardDrawingInView`, `placeWillChange`), landed in 1fff4face.

A card this browser has already drawn at this width holds its place at the height it drew at, so drawing moves nothing, and holding for it only delayed the reveal (333 ms to 1.5 s on a warm reload of <chat-id> for no move at all). `placeWillChange` skips the hold when the mount's height equals `rememberedHeight(uiId, width)` from `ui/src/components/ui-cards/chat/heights.ts`.

That call is the seam between the shell session (owner of `Thread` and the reveal) and the ui-cards session (owner of `heights.ts` and `UiCardEntry`). It is recorded in an internal plan under "Read by the shell" (eb1edf2f9): a lane that changes how card heights are remembered or read, or the placeholder's selector `[data-ui-cards="skeleton"]`, keeps that call working and says so in its report.

## The gap

`rememberedHeight` falls back to the nearest width it has an entry for (then to a legacy width-less entry). At a width the card was never drawn at, the mount reserves the nearest width's height, the reveal takes that as exact and does not hold, and the card then draws at its own height: on <chat-id>, remembered at a mount width of 720 and shown at 485, every row on screen moved 21 px when the card drew 2.4 s after the reveal (the 2026-10-13 review). The comment above `placeWillChange` records it.

The shell session asked the ui-cards session for an exactness signal. It landed the same afternoon in 626fa0007: `rememberedHeightExact(uiId, width)` returns the height drawn at exactly this width, or `null` when the card has only been seen at other widths, and an internal plan names both calls. As of this note `useThreadReveal.ts` still calls `rememberedHeight` only, so the shell's half (hold when the exact read is null, keep skipping when it matches) is open. Later note (2026-10-19): it landed in commit `0cad05430` on 2026-10-13 and `placeWillChange` now calls `rememberedHeightExact`; see the concept below.

## Current retrieval

- [chat thread prepend anchor hold, reveal and layout-phase rules](../../../concepts/projects/chat-thread-prepend-anchor-and-reveal.md)
