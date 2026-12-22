> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The chat progress line lost ClearType at rest and ahead of its ripple

**Date:** 2026-10-08
**Area:** ui, `ui/src/components/assistant-ui/thread/ProgressLine.tsx`, `ui/src/lib/progress-line-motion.ts`, `ui/src/index.css` (`.progress-line--appear`)
**Related:** [windows-cleartype-opaque-paint](../../../concepts/problems/windows-cleartype-opaque-paint.md), the 2026-09-18 ClearType event

## Symptom

The operator saw the running reply's one-line status (the monospace "what the agent is on now" line beside the avatar) blur on Windows: sometimes sharp, often soft, especially while the ripple ran across it.

## Measured causes

A standalone copy of the line (its DOM and the app's compiled CSS from the local Vite, over the chat page tone) was screenshotted in headed Chromium under `xvfb-run` with `--enable-lcd-text`, and each 14 px slice classified with the fringe test from `.local/scripts/cleartype/fringe.py` (L = ClearType, g = greyscale):

```
baseline (words, nothing on them)      LLLLLLLLLLLLLLLLLLLLLLLLLLLLLL
as shipped at rest (will-change)       gggggggggggggggggggggggggggggg
appear fill held (both), no will-change gggggggggggggggggggggggggggggg
appear fill backwards, no will-change  LLLLLLLLLLLLLLLLLLLLLLLLLLLLLL
ripple mid-wave, queued delays         LLLLLLLLLLLLLLLggggggggggggggg
ripple mid-wave, each letter on its turn LLLLLLLLLLLLLLLLgggggLLLLLLLLL
ripple through colour, mid-wave        LLLLLLLLLLLLLLLLLLLLLLLLLLLLLL
after any wave (no will-change)        LLLLLLLLLLLLLLLLLLLLLLLLLLLLLL
```

1. `will-change-transform` on the words span pinned it to a layer with nothing opaque behind the text: greyscale for as long as the line showed.
2. `.progress-line--appear` filled `both`, holding `filter: blur(0)` and `opacity: 1` on the whole line: greyscale for as long as it showed (the same fault as `.chat-thread-reveal` on 2026-09-18).
3. The ripple queued one opacity animation per letter with a staggered `delay`. A queued animation promotes its element before it starts, so every letter ahead of the wave went greyscale until the wave passed.

## Fix

- The words span no longer carries `will-change-transform`; each rise, fade and sweep promotes it only while it runs.
- `.progress-line--appear` fills `backwards`; its end state is the line's own, so nothing changes on screen.
- `rippleOnce` starts each letter's dip on its turn with a timer, no `delay`. A round counter in `createDomStage` stops a stopped wave's waiting letters from starting, and stops a stale wave from scheduling another.

Guards: `ui/src/test/cleartype-guards.test.ts` (appear fill, no will-change on the words) and `ui/src/test/progress-line.test.tsx` ("starts each letter's dip on its turn"). All three fail on the old code.

## Operator decision: the ripple stays on opacity

With the fix, the five or so letters dipping at any moment are still greyscale, because an opacity animation cannot keep subpixel text. Running the dip through `color` (colour-mix to 35%) measured fully sharp mid-wave, but a colour animation repaints the line on the main thread every frame, which breaks the ui-performance rule that long-lived animation touches only `transform` and `opacity`. Offered both; the operator chose to keep the opacity ripple as fixed (2026-10-08).

## Gotchas

- Headless Chromium disables subpixel text; measure headed under `xvfb-run`.
- `@sinonjs/fake-timers` runs a zero-delay timer set during a tick 1 ms later, so a test that advances exactly to a timer and expects its zero-delay follow-up must advance one more millisecond.
- The probe runs here did not pass `--password-store=basic --use-mock-keychain`, which ui-performance asks for on agent-launched Chromium.

## Current retrieval

- [Windows blurry text: ClearType and opaque paint](../../../concepts/problems/windows-cleartype-opaque-paint.md)
