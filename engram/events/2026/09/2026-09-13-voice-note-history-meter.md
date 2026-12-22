# Voice note recorder: VU waveform replaced by a scrolling history meter (2026-09-13)

Operator asked for the voice-note meter to become a "historic" meter: bars slowly moving left while speaking so the pattern is visible as you go, and it must pause and continue like the previous meter.

## What changed

- New pure module `ui/src/lib/audio-level-history.ts`: `AudioLevelHistoryState` (ref-owned ring of 240 bars, live peak, bar start clock), `pushAudioLevelSample` (80 ms bars, peak x2 gain clamped, catch-up bars for throttled frames), `restartAudioLevelBar` (resume), `snapshotAudioLevelHistory` (immutable per-frame snapshot with `progress`), `getAudioLevelHistoryLayout` (2 px bars, 3 px pitch, live bar anchored right and drifting left with progress so commits are seamless).
- `useAudioRecorder`: `state.waveform` is now `AudioLevelHistory | null` instead of a 64-sample `Uint8Array`. The analyser loop feeds `peakAmplitude` into the history; the state is created when the analyser is created, restarted on every `startVisualTracking` (covers resume), dropped on stop/cancel. The smoothed-decay sampler is gone.
- `WaveformCanvas` in `AudioRecorder.tsx` paints committed bars right-to-left plus the growing live bar, keeps the brand gradient, keeps the ghost cap on the live bar only.
- Pause semantics: the paused row still shows the checkpoint label instead of the canvas (settled design kept). The history survives in the hook ref, so on resume the meter continues from where it stopped and paused wall time adds no bars.

## Verification

- `npx vitest run` over audio-level-history, audio-recorder, audio-recorder-hook, audio-recorder-durability, audio-recorder-device-switch, audio-waveform-ghost, player-one-brand-wave: 61 passed.
- UI `typecheck` and `eslint` on the touched files: clean.
- Not verified in a browser this session.

## Gotcha

The engram concept previously said the paused waveform "stays mounted and fades"; the tree unmounts it (checkpoint label branch). Corrected in an internal note.

## Second round (same day): operator feedback on the first cut

Operator: "make the colour match the height of the bars, not sweep over it, and also make it a bit smoother, it's jittering"; "clicking the vu meter should pause it"; "dont remove the vu meter when we pause, just slide the buttons etc over it and put the announcement of pause / save over it"; "the trash button should be a close button when there's no audio"; "the options modal for voice notes is missing half the options on mobile view".

- Colour: one fixed vertical gradient (`PLAYER_ONE_BRAND_LEVEL_GRADIENT_STOPS`, amber centre, magenta quarter, purple edges). The horizontal sweep helpers and `audio-waveform-ghost.ts` plus its test were deleted; `player-one-brand-wave.ts` keeps only the colour tokens and the level stops.
- Jitter, three causes fixed together: the canvas repainted inside a React effect per hook render (now its own rAF loop reading a ref, progress derived at paint time from `barStartedAtMs`); sub-pixel bar edges shimmered while moving (edges snapped to device pixels); the live bar snapped to zero on every 80 ms commit (bounded release via `smoothLiveLevel`). The snapshot no longer carries `progress`.
- Click on the meter wrapper pauses while recording.
- Paused: meter stays mounted at 40 % opacity, the checkpoint label is a pill overlaid on it, the hidden timer slides `-ml-[92px]` so the meter keeps its width under the 124 px Resume control; left control group `relative z-10`.
- Cancel button: `X` "Close recorder" until audio is captured, red trash after.
- Voice options dialog: `max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain` so short viewports scroll.
- Verification: 59 tests across the six touched files, UI typecheck and eslint clean. Still not verified in a browser this session.

## Third round: colour direction and level curve

Operator: "reverse the colours, and change the algo so the expression is more visible.. blue stuff should be the small vu heights, and as they go higher, then change to the other colours".

- Gradient reversed: purple at the centre line (quiet), magenta at the quarter, amber at the edges (loud).
- Level curve: RMS instead of peak, gated at a 0.004 noise floor, `sqrt(aboveFloor * 4)` clamped to 1. `rmsAmplitude` is computed once per frame in the hook and shared with the VAD threshold and gap detector, replacing the inline loop that only ran when VAD was on.
- 60 tests across the six touched files, typecheck clean, eslint clean on touched files.

## Fourth round: "it's still jerking as it scrolls, can you link to framerate?"

Two remaining causes, both in code rather than timing:

1. The hook published a fresh snapshot object through React state every analyser frame, so the whole composer re-rendered at 60 fps and dropped frames. Now one `AudioLevelHistory` object per recording is published once and mutated in place; the painter reads it on its own rAF loop. React never renders per frame.
2. Bar x-positions were moved in the bitmap and snapped to whole pixels. At 37.5 px/s that is 0.6 px per frame, which rounds to 1, 0, 1, 1 px steps: a visible stutter. Now bars are drawn at fixed whole-pixel positions and the canvas is translated with a per-frame CSS `translateX` (compositor, sub-pixel, at the display refresh rate) inside an `overflow-hidden` wrapper. At a commit the bitmap is redrawn one pitch on and the offset wraps to zero, which is seamless by construction (`getAudioLevelHistoryScrollOffset` test pins it).

Also: pause now freezes the bar where it is (`pauseAudioLevelBar` stores `pausedElapsedMs`) and resume carries that, so there is no snap on resume either.

60 tests pass, UI typecheck and eslint clean. Not verified in a browser this session; the operator's eye is the test for this one.

## Fifth round: still jittering and blinking; then the settled design

Operator: "now it's jittering and blinking too". Then, after the frame-driven rewrite: "the vu is now smooth and not jerking or blinking". Further requests in the same round: click the meter to unpause; the timer flew in from behind the Resume button; thicker bars; three colour blocks in the logo colours; no gaps between blocks; the pause must not shift the meter; the first bar on the right blinked as it came in; balance the mirrored blocks (centre looked twice the size); no gaps between bars; make the meter as tall as the Send button.

What finally fixed the motion: the meter is frame-driven. The painter advances the scroll by a whole device pixel per frame (refresh-rate normalised via the median frame period), commits a bar per full pitch, and draws everything on integer pixels. No wall clock, no sub-pixel motion, no CSS transform, no per-frame React state. See the concept for the full rule set and the reasons; the short version is that 0.6 px per frame cannot be smooth on a pixel grid whichever way it is moved.

The blinking had two sources: the live bar attacked instantly on noisy per-frame RMS (fixed with a 45 ms attack alongside the 180 ms release), and the earlier CSS-translated layer resampled 2 px bars as they crossed pixel boundaries (gone with the frame-driven bitmap).

Pause shift: the timer jumped instantly while the Resume control animated, so the meter briefly changed width and the frozen bitmap was stretched by CSS. Now the timer's slide has exactly the control's duration and curve in both directions (opacity separate), and a ResizeObserver repaints on size changes.

Final numbers: 3 px bars with a 1 px gap (removed then restored the same day), one CSS px per frame at 60 Hz (a bar every 67 ms), five equal colour pieces per full bar (purple centre, magenta, amber), canvas the height of the action buttons with full-scale peaks spanning it. 70 tests, typecheck and eslint clean.

## Sixth round: bar gap back, pill bounce, emerging bar

- Operator wanted the 1 px gap between bars back (kept blocks within a bar butted).
- "the paused/save thing bounces backwards/leftwards after it appears": the centred pill grows from "Saving recording..." to "Paused · Saved on this device" and re-centres. Fixed by reserving the final label's width with an invisible grid-stacked copy inside the pill.
- "hide the first bar, because it is appearing when there's a space for it, so it looks like it's blinking": the bar being built now starts entirely beyond the right edge (`liveX = width - scrollPx`) and slides in pixel by pixel; a commit lands it exactly where the newest committed bar is drawn.
- 52 tests in the four touched files, typecheck and eslint clean.

## Seventh round: the pill still bounced

Reserving the label width was not enough. Two more things: the timer's inline `ease-out` was CSS's curve while the Resume control animates with Tailwind's `ease-out` (`cubic-bezier(0, 0, 0.2, 1)`), so the two 200 ms slides were out of step and the meter's width wobbled, moving the centred pill; and, at the operator's request, the pill now sits on its own absolutely positioned layer on the row with insets from the controls' settled widths, so the flex reflow cannot touch it at all. Type-check, 52 tests, eslint clean.
