---
created: 2026-09-20
updated: 2026-10-19
---

# Windows blurry text: ClearType and opaque paint

In the measured Windows Brave and headed Chromium cases, the same font rendered
sharply on some UI surfaces and greyscale on others. The useful diagnostic is
whether Chromium can establish an opaque paint behind the text. Ancestor
opacity, transparent scrollers, rounded or translucent backing and retained
compositor layers can break that proof. Font hinting and the page wash were
ruled out for this incident.

## Current implementation

The transcript and example-prompt fades fill backwards so their layers end. The idle working-animation canvas (the cube swarm, formerly the FlowingRope ribbons) leaves layout until needed ([[working-animation-cube-swarm]]). Sidebar scrollers have an opaque background, the pill composer has an inset opaque backing, and helper descriptions dim through colour instead of subtree opacity. The floating row's pills carry an inset square backing (`.shell-float`, [[ui-shell-rework-rulings]]).

## The chat progress line (2026-10-08)

The running reply's one-line status (`ui/src/components/assistant-ui/thread/ProgressLine.tsx`, `ui/src/lib/progress-line-motion.ts`, `.progress-line--appear` in `ui/src/index.css`) rendered in greyscale at rest and ahead of its ripple. A standalone copy was screenshotted in headed Chromium under `xvfb-run` with `--enable-lcd-text` and each 14 px slice classified by a fringe test (ClearType or greyscale). Three causes:

- `will-change-transform` on the words span pinned it to a layer with nothing opaque behind the text: greyscale for as long as the line showed. The span no longer carries it; each rise, fade and sweep promotes it only while it runs.
- `.progress-line--appear` filled `both`, holding `filter: blur(0)` and `opacity: 1` on the whole line (the same fault as `.chat-thread-reveal` on 2026-09-18). It fills `backwards` now; its end state is the line's own, so nothing changes on screen.
- The ripple queued one opacity animation per letter with a staggered `delay`, and a queued animation promotes its element before it starts, so every letter ahead of the wave went greyscale. `rippleOnce` now starts each letter's dip on its turn with a timer, no `delay`; a round counter in `createDomStage` stops a stopped wave's waiting letters and a stale wave from scheduling another.

The ripple stays on opacity by operator decision (2026-10-08): the five or so letters dipping at any moment are still greyscale, because an opacity animation cannot keep subpixel text. Running the dip through `color` (colour-mix to 35%) measured fully sharp, but a colour animation repaints the line on the main thread every frame, which breaks the rule that long-lived animation touches only `transform` and `opacity` (an internal note). Guards: `ui/src/test/cleartype-guards.test.ts` (appear fill, no will-change on the words) and `ui/src/test/progress-line.test.tsx` ("starts each letter's dip on its turn"). Measurement gotchas: headless Chromium disables subpixel text, so measure headed; `@sinonjs/fake-timers` runs a zero-delay timer set during a tick 1 ms later, so a test that advances exactly to a timer and expects its zero-delay follow-up must advance one more millisecond; agent-launched Chromium should pass `--password-store=basic --use-mock-keychain`. Dated evidence: [the 2026-10-08 record](../../events/2026/10/2026-10-08-progress-line-cleartype.md).

Popup backing belongs on `[data-radix-popper-content-wrapper]`. A static fill
is withheld during entrance by `popup-fill-hold`, which ends without forwards
fill, and is removed immediately on close. Content keeps its own zoom. Header
popups use `HEADER_POPOVER_MARKER` and square corners because a square backing
shows through rounded corners against the scrim and indigo header. Other
popups retain rounding; child backing selects `> div` so the arrow's wrapper
span never becomes a white box. Explicit `sideOffset` survives an arrow.

## Failed approaches and verification

A transition does not delay the initial paint of a newly inserted wrapper.
Forwards-filled animation retains the layer. Moving scale to the wrapper also
scales Radix positioning and causes lateral drift. Backing every row or menu
item did not solve the problem and could regress sharp surfaces.

Inspect entrance and exit frames, right-aligned popups, the coloured header and
the scrim as well as settled screenshots. Pixel-edge RGB coverage is the useful
measurement; crop visible text only and use headed Chromium because headless
disables subpixel rendering. Real Windows pixels validate the Linux diagnosis.

Later deployed checks supersede the source note's early broad residual list:
the transcript, composer, helper text, sidebar and model menu were sharp. The
Operator Alerts panel remained greyscale; do not mark every surface fixed.

See an internal note, [UI design guidance](../../../dev-skills/ui-design/SKILL.md)
and an internal note.
