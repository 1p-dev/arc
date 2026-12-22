# The compaction card is one 40 px row with its label over the bar

Operator, 2026-11-12, on the first notice-card version of the compaction bar (live on dev-host in roll 24): "make sure the boxes transition smoothly - you put the header above the box so now there's a height change - I think that was a bad idea - maybe put the compacting thing to the left (without 'please wait') or over the compactor with a blurred background to the container of the text - it should be in a squircle container which is a few px equally around the text". Then: "then you can include just 'Compacting' with the icon". He chose the overlay. He also said the pixel-block strip behind the composer is his and stays as it is, and that the CSS-only bar is what he wanted for efficiency.

This supersedes the layout in [the first note](2026-11-12-compaction-card-and-css-ribbon.md); the cause of the jerk and the CSS-only light stand.

## What it is now

`ui/src/components/chat/CompactionEpisodeCard.tsx` draws every stage before the result as one row, 40 px high, on the notice surface: 4 px of padding round a 32 px bar. There is no heading. A chip is centred over the bar with the compaction icon and a short label (Compaction requested, Compacting, Compaction stopped, Compaction failed, Compaction not needed), 8 px of padding on every side, which makes it as tall as the bar. The chip's ground is `--card` at 60% with `backdrop-filter: blur(8px)`, and `--card` at 88% where backdrop-filter is not supported. The corners are the global `corner-shape: squircle`, so the chip takes a plain `border-radius`.

A stage change moves nothing. Every stage's chip is in the DOM and only the current one is visible: the old one fades out in 90 ms and the new one in over 110 ms after a 70 ms delay, so two labels are never half there over the bar. The edge (the notice accent, an inset 3 px shadow that is always there and clear until a failure or a stop gives it danger or warning, so it follows the squircle corners and the row needs no `overflow: hidden`) fades in and out, and the bar dims for a request while the light fades out for an ending, stops and lets go of its compositor layer. All of it is opacity in CSS, keyed on `data-stage` on the row. A live region wraps the row and the pill, and carries the stage as `sr-only` text, because the chips are `aria-hidden`.

The result pill is unchanged. It shares the row's grid cell (`grid-cols-1`, so the pill's squiggles cannot widen the column) and its 40 px, and fades in 60 ms behind the row fading out, so the hand-over changes no height. The row stays mounted, faded and `aria-hidden`, under the pill of an episode that was live; an episode first seen finished (a reload) is the pill alone.

## Measured

Headless Chrome, the harness page, a requested, running, finished sequence: the episode is 56 px high (the row's or the pill's 40 px with 8 px above and below) in every frame, 313 frames, and the browser reported no layout shift (CLS 0), whether the sequence ends finished or failed. Steady running: no animation-frame callbacks, no layouts and no paints; 3 ms of main-thread task time a second.

The blur is not free. The light moving behind the chip makes the browser redraw the chip's backdrop each frame: over three runs the compositor spent between 0.8 and 2.1 ms a draw with the blur on and between 0.5 and 0.8 ms with it off, in software compositing with no GPU, at a steady 60 draws a second, so about 1 ms a frame for the blur. The main thread is unaffected (3 ms of task time a second, no layouts, no paints), and with the main thread blocked for 800 ms the browser still delivered 46 frames. That is the cost ruling 87 (the cards scrim) was about, at a small fraction of the area it measured there (35 to 60 ms a frame behind the fan). The chip is 150 by 32 px, which is what keeps it small; a wider or taller chip, or a bigger radius, makes it dearer. With the light stopped (an ending) nothing is drawn at all.

## Exceptions to know about

- The chip's text sits on a translucent, blurred ground, so it is greyscale on Windows where the rest of the chat's text is sharp ([windows-cleartype-opaque-paint](../concepts/problems/windows-cleartype-opaque-paint.md)). That was the operator's call.
- The label for a running compaction is "Compacting" (the "Please wait" is gone) and a skipped one reads "Compaction not needed"; the `player-one-ui` skill's compaction line says the same.
