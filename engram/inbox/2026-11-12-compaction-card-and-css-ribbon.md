# The compaction card is the common notice card, and its ribbon runs on the compositor

Operator, 2026-11-12, looking at the in-chat compaction bar ("Compacting. Please wait."): "can we remove the ugly gray-ish background, and now use the common shadowed box style we always use - for all the animation parts of compaction". Then, of the finished stage: "keep this last stage, that's decent". And: "when it's running the animation my ribbon animation jerks".

## What changed

`ui/src/components/chat/CompactionEpisodeCard.tsx` draws one episode in two ways. Every stage before the result (requested, running, stopped, failed, not needed) is the shared `Notice` card (`components/ui/notice.tsx`): the surface tier's shadow on the page tone, no grey fill, a danger bar on a failed one and a warning bar on a stopped one. The finished "Context compacted" pill between its two squiggly lines is as it was, on the grey `bg-muted` pill the operator kept. The expanded result and history panel (`CompactionReportPanel.tsx`) is one `notice-surface` card with two headed sections set apart by spacing and one hairline, a ghost Copy button and the scroll area, with no box inside it. One `role="status"` live region wraps whichever of the card and the pill is showing, so the completion is announced as a change inside it.

## Why it jerked

The old ribbon was a canvas painted from `requestAnimationFrame`: a shadow blur per bar, a fill style string per bar, a resize that reallocated the backing store, and a range control (`Play with the light`) whose `value` was written every frame. Measured in headless Chrome on the harness page, 5 seconds of steady running: 60 animation-frame callbacks, 59 layouts and 118 paints a second, about 92 ms of main-thread task time a second, and 613 ms a second under 6x CPU throttle (six tenths of the thread, from one ribbon). Its clock added the wall-clock gap between frames, so when the page was busy the light stopped and then jumped to catch up. With the main thread blocked for 800 ms the browser delivered no new frames at all.

The ribbon is now CSS alone (`.compaction-ribbon` and `.compaction-ribbon-glow` in `ui/src/index.css`): one masked track of 6 px bars and one glow element that moves by `translateX(-41%)` to `41%` of its own width, `alternate` with a sine ease, 1.6 s a leg. It stops at each end and turns back on the same curve, so the loop has no seam (the per-frame step is 0.14 px either side of a turn and 9 px mid-sweep). The same measurements: no animation-frame callbacks, no layouts, no paints, 2 ms of task time a second (11 ms under 6x throttle), and 45 distinct frames delivered while the main thread was blocked for 800 ms. Reduced motion pulses the pattern in place; forced colours drop the ribbon and keep an edge on the card and the panel.

The canvas engine, the sweep maths, the 'Play with the light' scrubber and the test doubles that stood in for canvas, Web Animations and `requestAnimationFrame` are deleted. A test pins that the card and `lib/compaction-bar.ts` carry no timer, canvas or range control, that the keyframes are transform-only and mirror-symmetric, that the ease is point-symmetric and starts and ends at rest, and that the reduced-motion and forced-colours rules sit outside every `@layer`.

## For next time

- A looping indicator is a CSS animation on `transform` or `opacity`, never a frame loop in script. The check is a trace: no `FireAnimationFrame`, `Layout` or `Paint` in the steady state, and frames still arriving while the main thread is blocked.
- The result pill clips its label on a phone: "Context compacted · ~403.3k tokens saved · Turns 2-41" is wider than 358 px, and the pill hides its overflow. It was left as it was on the operator's word; a wrapping pill is the fix if he asks.
