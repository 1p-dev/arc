---
created: 2026-10-19
updated: 2026-10-19
---

# Chat thread: prepend anchor hold, reveal and layout-phase rules

Opening a chat, loading older messages and toggling the tabs beside the chat must move nothing on screen. Commit `1fff4face` ("thread: opening a chat, loading older messages and toggling tabs move nothing on screen") built the mechanisms below. The thread is `ui/src/components/assistant-ui/thread/Thread.tsx`; the scroll owner, the reader anchor and the follow latch are in an internal note ("Scroll ownership in the chat thread"). Dated evidence: an internal note.

## Chrome paints at whole pixels

- Every write to `scrollTop` is rounded to the nearest whole pixel at any device pixel ratio, and reading it back gives the rounded value.
- Chrome lays out in 1/64 px but paints each box edge and each line of text at `round(y)`. A sub-pixel shift of every row therefore moves some painted edges by a pixel and leaves others, so a bubble reads a pixel taller or shorter. Scrolling one more pixel to put one message back fixes one edge and moves others.
- Rule: when content must stay still across a layout change of fractional size, make the change whole before scrolling. Absorb the fraction in a sub-pixel spacer, then scroll by an integer. Do not correct afterwards by nudging `scrollTop`.

## `PrependAnchorHold`

`ui/src/components/assistant-ui/thread/prepend-anchor.tsx`, a class component placed after the message list.

- `getSnapshotBeforeUpdate` captures the first rows on screen and their exact tops before React writes the older rows (`capturePrependAnchor`). `componentDidUpdate`, a layout-phase callback, restores them before paint (`restorePrependAnchor`). The old correction ran in the next frame's content `ResizeObserver` callback, left the reader up to 0.38 px off and let anything that read layout in between see every row displaced by the page height.
- The move is measured on the anchored message itself, not from the change in `scrollHeight`.
- The thread's top room (`[data-thread-top-room]`, a spacer under one pixel above the first row) takes up the fraction of the move (`wholeMoveRoom`, kept on the 1/64 px grid). Every row then moves by a whole number of pixels, a whole-pixel scroll puts each row back exactly, and the scroll range grows by the same whole number so a chat at its end stays at its end.
- A reply that takes in its own earlier entries comes back under an older row id and remounts, so the list's end is its newest transcript seq (`rowSpanOf`) and a captured row is found again by that seq (`locateRow`). A short thread has no range to scroll by, so the hold first asks for room under the last message (`makeRoom`). The second hold in the resize callback puts back only what changed shape since the commit (`holdPrependAgain`), so a scroll the reader made in between stands.
- Every `scrollTop` write that holds a place goes through one `markOwnScrollTop` helper in `Thread.tsx`, keeping the `ownScrollTopRef` rule (commit `6576fafa4`).

## Row identity: a kept element can change message

`ui/src/components/assistant-ui/thread/row-keys.ts` (`assignRowKeys`) keys each row by message id, with one exception: a row whose message vanished and was replaced in the same slot with the same role hands its key to the replacement. It exists for the running reply, whose id changes in place three times (assistant-ui's placeholder id, the streaming overlay's `msg-<index>`, then the durable `msg-seq-<n>`); pure id keys would remount the reply at each step.

Because the key carries over, React keeps the DOM element too, so an element captured before a commit can show a different message after it. Code that keeps a row's element across renders must compare `element.dataset.messageId` with the id it expects and look the row up again (`[data-message-id="<id>"]`) when it differs. `locateRow` does this. Missing it made the hold measure the 34 px row above the reply it meant and scroll 1,174 px the wrong way.

## assistant-ui's Viewport ref reads null inside layout callbacks

`ThreadPrimitive.Viewport` takes the ref it is given through a callback ref that is a new function on every render, so React detaches the old one (calling it with `null`) during the commit and attaches the new one only after the layout callbacks of components inside the viewport have run. In `componentDidUpdate` or `useLayoutEffect` of a descendant, `viewportRef.current` can therefore be `null` on a commit that re-rendered the viewport, with the element still in the document.

Read the element before the commit and keep it: `PrependAnchorHold` reads it in `getSnapshotBeforeUpdate`, stores it in its snapshot and uses `snapshot.viewport` (guarded by `isConnected`) in `componentDidUpdate`. `useEffect` runs after the ref is attached again and is not affected. Missed, the hold silently does nothing on exactly the commits that matter, because its `if (!viewport) return` guard takes the null as "no thread".

## A ResizeObserver that drives layout state needs `flushSync`

The thread decides whether the avatars fit outside the reading column from the viewport's measured width (`outboardAvatarRoom`, `hasOutboardAvatarRoom(el.clientWidth)`), because the sidebar and the tabs decide the thread's width, not the window. A plain `setState` in the observer callback is scheduled like any other update, so on a long thread the render landed a frame or more later (about 120 ms beside tabs): one frame painted the new width with the old rows, then every operator row gained or lost its avatar row. The fix is `flushSync(() => setOutboardAvatarRoom(room))` inside the callback, so the frame that shows the new width already has the new layout.

Rule: when a `ResizeObserver` (or any observer that runs before paint) sets React state that changes layout, wrap the set in `flushSync`. Do not do it for state that does not change layout, where batching is the better default.

## The reveal's hold for UI cards

Opening a chat, the thread holds its reveal while a UI card in view is still drawing, because a card this browser has not drawn holds a 96 px place and then grows, and follow-to-bottom then moves every row above the card (hundreds of pixels, 91 ms to 1.0 s after the reveal on every cold load). Code: `ui/src/components/assistant-ui/thread/useThreadReveal.ts` (`cardDrawingInView`, `placeWillChange`). The hold lasts at most `CARD_HOLD_CAP_MS` (1.5 s) past the moment the thread would have shown; a slower card still moves the rows, as the operator ruled.

A card this browser has already drawn at this width holds its place at the height it drew at, so drawing moves nothing and holding for it only delayed the reveal; `placeWillChange` skips the hold when the mount's height equals the remembered one (`ui/src/components/ui-cards/chat/heights.ts`).

- That call is the seam between the shell (owner of `Thread` and the reveal) and the cards (owner of `heights.ts` and `UiCardEntry`), recorded in an internal plan under "Read by the shell". A change to how card heights are remembered or read, or to the placeholder selector `[data-ui-cards="skeleton"]`, keeps that call working.
- `rememberedHeight` falls back to the nearest width it has an entry for, so at a never-drawn width the mount reserves another width's height, and a reveal that took that as exact would not hold, and the card would then draw at its own height and move every row (21 px in the measured case, 2.4 s after the reveal). `rememberedHeightExact(uiId, width)` (commit `626fa0007`) returns the height drawn at exactly this width, or `null` when the card has only been seen at other widths. The shell's half has landed (commit `0cad05430`, the same day as the 2026-10-13 record that called it open): `placeWillChange` in `useThreadReveal.ts` reads `rememberedHeightExact` only, holds when it is `null` or differs from the mount's height by `SAME_HEIGHT_PX` (0.5 px) or more, and keeps skipping the hold when the mount sits at the exact height. `use-thread-reveal.test.tsx` pins both cases (a card seen only at another width holds; one drawn at this width too does not). `rememberedHeight` itself is now read only by the mount, for its reserve.

## Testing a Thread-level vitest

With the real `Thread` over assistant-ui's `useExternalStoreRuntime`, `view.rerender(tree(newMessages))` does not get the new rows in that render: the runtime hands the thread the new list a microtask later, so an assertion straight after `rerender` reads the old rows and a test of something that runs in that commit (layout effect, `getSnapshotBeforeUpdate`, `componentDidUpdate`) measures nothing or the wrong commit. Flush the microtask after each rerender with `await act(async () => {})`; no animation frame passes, so a test that drives the frame by hand (commit, then the frame's resize callbacks) stays in control of the order. The pattern is `land` inside `openChat` in `prepend-anchor.thread.test.tsx`, and the gotcha is a bullet in `dev-skills/testing-runner/SKILL.md`. Unit tests of the hold use a stub that clamps `scrollTop` to whole pixels as Chrome does (`prepend-anchor.test.tsx`).

## Related

- an internal note: scroll ownership, the follow latch, the new-message counter.
- [[chat-thread-phone-layout]]: the phone's bands and footers around the same viewport.
- an internal note: toggling the tabs changes the thread's width, which is why the observer rule matters.
- [[session-index]]
