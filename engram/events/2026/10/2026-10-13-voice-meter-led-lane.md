> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The voice-note meter becomes a lane of the LED sea, in bass, mid and treble (2026-10-13)

The recorder's scrolling level history (`WaveformCanvas` in `ui/src/components/chat/AudioRecorder.tsx`, settled 2026-09-13 as 3 px mirrored bars in the logo colours) is now drawn as one lane of the LED sea demo (an internal plan). This supersedes the "History meter" geometry and colour rules in an internal note; the data, scroll and pause rules there still hold.

## Operator rulings

- "In LED sea, I want to take those and replace the audio meter we have in the audio recorder with one of those lanes of the sea: the same data we have now with the passing audio, but in this style." The recorder may be a little taller ("we might need to slightly make the audio recorder area a bit taller, which is ok").
- After the first cut (cubes coloured by height in the logo colours, no motion): "it's lost some of the interestingness from the original demo: we need colour in this, and some movement as the parts settle."
- "Is it possible to get 3 sound bands out of it (bass/mid/treble)?" Yes: the analyser's spectrum is computed by the browser; reading it once a frame and averaging three ranges costs microseconds.
- Defaults taken without objection: newest bar on the right sliding left (as before), stacks rising from the lane's floor (not mirrored).

## Second round (same day)

The operator, on the band version: "it settles a bit too much, looks like it's degrading; I want multiple colours for the bands; plus it looks like only one band is showing up: they are not weighted well, more on high and mid"; and "in dark mode there's a blur above it all, like a glow, that's no good".

- **Settle:** a bar eases down to 0.82 of its height over about twelve bars (was 0.5 over eight) and barely dims, so the history no longer reads as decaying.
- **Colour:** each band travels round a colour wheel of the sixteen stream shades in hue order (amber, orange, coral, red, pink, magenta, purple, violet, indigo, blue, azure, cyan, emerald, spring, green, lime), once round every 90 bars (six seconds), the bands a third of the wheel apart. Every row shows many colours along the lane and the three rows always differ. A bar's colour is still fixed to its number.
- **Weighting:** each band is scaled against its own running range (`AudioBandGain` on the history: the floor follows the band while the voice is silent, the peak jumps to louder frames and falls about a third of the range over five seconds, with a minimum range so a whisper is not blown up), then weighted bass 0.8, mid 1, treble 1.15. Fixed thresholds had left one band doing all the work.
- **Rows:** bass at the back, mid in the middle, treble at the front, rows 5 px apart in depth (was 4). Bass is usually the tallest, so at the back it rises above the others instead of hiding them; treble comes in bursts and seldom covers the rows behind. In the first order (bass at the front) a tall front stack hid both rows behind it, which is likely why only one band seemed to show.
- **No glow:** the dark page's halo round lit stacks is gone; it hazed the text above the meter. Lit tops are still lifted towards white.

## Third round: colour (same day)

"Can we just make 3 colours, not amplitude colour changes, so each band has its own colour", then "cycle through the palette but equally for each band", then "don't cycle the whole band at once, just the cubes coming out". So now:

- Loudness never changes a colour: no brightness by level, no hot head, no floor tint, and every cube of a stack is the same colour (an earlier darkening of lower cubes varied with stack height, so it went too). Only the faces differ (front, darker side, lit top).
- Each bar takes the palette colour of the moment it comes out (keyed to its bar number) and keeps it as it travels, so the colours flow along the lane; the wheel goes round once every 180 bars (`LED_LANE_COLOUR_CYCLE_BARS`, twelve seconds of recording). The three bands sit a third of the wheel apart and move at the same pace, so at any bar they differ by the same amount.

## What it is now

- **Rows are bands.** The lane is three square pixels deep in an oblique view (front and lit top, a sliver of side): bass at the back, mid in the middle, treble at the front. Each row's stack rises to its band's level. Bands: bass 80 to 300 Hz, mid 300 to 2,000 Hz, treble 2,000 to 8,000 Hz (`AUDIO_LEVEL_BAND_EDGES_HZ`), each the mean of the analyser's byte spectrum over its range, scaled against the band's own running range and weighted as above; a frame below the RMS noise floor is silent in every band, so room noise stays flat.
- **Colour.** As in the third round: one colour per band per bar, from the wheel position when the bar came out, the bands a third apart; never changed by loudness. Silent cells show the plain unlit floor pixel.
- **Motion.** A new stack springs up (3 Hz, damping 0.45, about a fifth of overshoot) and settles; as it travels left it eases down to 0.82 of its height. Springs are keyed by bar number and row, so a commit never changes the picture. A still paint (paused or recovered) shows every stack where it belongs; reduced motion skips the springs.
- **Geometry and timing.** Cubes 6 px with a 2 px gap (8 px pitch) scrolling 2 CSS px a frame keeps the old 15 bars a second, so a bar still covers the same slice of the recording; the lane moves twice as fast across the screen and shows half the seconds it used to. The canvas is `h-11` (44 px), up from 32. Everything stays on whole device pixels.
- **One owner for the colour groups.** `ui/src/lib/stream-palettes.ts` holds the four groups (ember, meadow, ocean, orchid), light and dark; the cube swarm and the meter both import it. `ui/src/lib/player-one-brand-wave.ts` and its test were removed: nothing used them any more (the loader's colours live in `index.css`).

## Files and tests

- `ui/src/lib/led-lane-meter.ts` (geometry, stacks, settle and head curves, colours, springs, painter), `ui/src/lib/audio-level-history.ts` (bands, `bandPeak`, `bandLive`, `commits`, `audioBandLevels`, `pushAudioBandSample`, the 2 px step), `ui/src/hooks/useAudioRecorder.ts` (reads the spectrum into a reused buffer each analyser frame), `ui/src/components/chat/AudioRecorder.tsx` (builds the three rows each frame).
- Tests: `led-lane-meter.test.ts` (new), band sampling and commits in `audio-level-history.test.ts`, the paint test in `audio-recorder.test.tsx` (a row per band, colour groups, settling, whole pixels, no glow on light), and the fake analysers in `audio-recorder-hook.test.tsx` now answer `getByteFrequencyData` and `context.sampleRate`.
- Preview outside the app: `.local/anim-demos/led-meter.html` (gitignored), synthetic speech or `?mic=1`.

## Not yet checked

The band weights and the auto-gain's starting range, minimum range and peak fall were set from typical speech, not tuned against the operator's voice: try it with `?mic=1` or in the recorder and adjust `AUDIO_LEVEL_BAND_WEIGHT`, `BAND_MIN_RANGE` or `BAND_PEAK_FALL_PER_FRAME` in `audio-level-history.ts` if a band sits too high or too low.

## Current retrieval

- an internal note
