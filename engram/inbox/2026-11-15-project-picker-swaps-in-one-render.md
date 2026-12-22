# The sidebar's project picker and the rows it hides change in one render

Frank (2026-11-15): "when i click new project, hide the sidebar contents before you start the animation of new project, because for a second i see the 'new chat' half way down the sidebar". His screenshot showed the inline picker open at the top of the desktop column, squeezed to about a third of it, with New chat, the nav, the chat list and his card still drawn below.

## The cause

`ProjectSelector` kept its open state and told `Sidebar` (which hides `data-sidebar-below-project` while the inline picker is open, 53434f4843) from an effect: `useEffect(() => onInlineOpenChange(inlineOpen), [inlineOpen])`. React 18 flushes a click's effects at once, but a setState inside them gets default priority, a separate task after the click's synchronous render, and the browser paints in between. So every open drew one frame of the picker beside the rows (both `flex-1`, so the picker took about 325 of 800 px and New chat stood at y 381), and New project drew one frame of an empty column (the picker gone, the rows still hidden) as its dialog began to enter. On a slow main thread that frame stays on screen for hundreds of milliseconds, because the compositor keeps producing frames (the chevron's turn, the scrim's fade) while the late render runs: at a 4x CPU throttle the squeezed picker was filmed for over 300 ms.

## The fix

`setInlineOpen(next)` in `ProjectSelector.tsx` sets the local state and calls `onInlineOpenChange(inline && next)` in the same event; `close()` and the row's press go through it, and the mirroring effect is gone. React batches both components' updates into one commit, so no frame has the two out of step. The callback is read through a ref so `close` stays stable for the route-change effect. No timer, no fade: the dialog's entrance and the picker's look are unchanged.

## Evidence and checks

- `ui/dev-cards/gallery-shell-project-picker-frames.shoot.mjs` films the open and the New project press on gallery-shell.html under `Emulation.setCPUThrottlingRate` 4, records the picker and the rows at every task end (a MutationObserver's microtask) and every animation frame, and saves every screencast frame. Before (058d3f0db5): 3 squeezed states on opening (one of them a painted frame) and 2 empty-column states on New project. Frames and contact sheets: `.local/arc-build/shots/new-project-frames/before/` and `after/`.
- `ui/src/test/shell-sidebar.test.tsx`, "opens and closes in the same render as the rows it hides": a `Profiler` around the harness reads the DOM at every commit, and no commit may have the picker with the rows or neither.
- The rule is in `dev-skills/ui-motion` ("A view that takes another's place swaps in one render"). No platform ui skill claim changed: what the picker shows and does is the same.
