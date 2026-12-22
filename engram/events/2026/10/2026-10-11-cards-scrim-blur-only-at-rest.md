> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Cards scrim: the backdrop blur only while nothing moves over it

Lane cards-scrim (an internal plan (an internal plan, no longer in the tree)), branch `lane/cards-scrim`, an internal plan. Commits after the rebase onto `main` at `cc385f9f9`: `43cb6c1b6` (the change and its tests), `efaaf7689` (the measuring tools), `6779949f8` (the 80 ms exit), `af718af70` (MOTION-AND-SURFACES and `ui-motion` carry the rule).

## The rule and where it lives

- A `backdrop-filter` is drawn again on every frame anything moves above it. Behind the fan (`CardStack.tsx`) and the full-screen viewer (`Lightbox.tsx`) it cost 35 to 60 ms a frame in a software compositor (Chrome `--disable-gpu`, 1280 by 800), about 20 dropped frames per fan open at any count. Lane cards-fan-motion found it; ruling 87 settled it.
- Now: the scrim's tint fades in with the move (Motion opacity, as before); the blur (`blur(14px) saturate(1.1)`, unchanged) is on only on the scrim's `[data-blur]` state (`ui/src/components/ui-cards/styles/components.css`), set once the move has landed, and dropped first on the close; the cards or the picture move back once the blur's transition has finished. The transition (200 ms in on `--uc-ease`, 80 ms out ease-in, none under reduced motion; the exit was 120 ms until the coordinator shortened it) is in `styles/motion.css`, because `styles/cards.test.ts` holds every card transition there.
- `afterAnimations(el, then, { subtree, transitions })` in `ui/src/components/ui-cards/components/motion.ts`: waits for what animates on an element (or inside it) to finish. The fan sets the blur after every move under its stage has finished; the closes wait for the scrim's CSS transition. `getAnimations()` flushes style, so it returns the transition the last change started; `"transitionProperty" in animation` tells a CSS transition from a WAAPI move.
- Reduced motion: the blur follows the tint at once (`data-blur` follows the fan's centring), nothing is waited on.
- Leafing (a face opened and put back) still moves over a blur that stays on; the ruling covers the open and the close only.
- Ruling 87's second half (no deck kept built after its first open) was already the behaviour: the close unmounts the overlay. `CardStack.motion.test.tsx` now pins it.

## Things that bit

- Choose sat inside the opened card, and the press bubbled to the card's own toggle, which put the card back. Harmless while the close followed a frame later; with the close waiting for the blur it moved the card under a leaving blur. Choose now closes in its own press, and card presses, Esc and blank space do nothing while the fan closes.
- Choose reorders the cards (the chosen one on top of the deck), which moved the covered cards to new fan places during the blur's leaving. The fan now keeps the order it was laid out in until the cards go back (`laidOut` in `CardStack.tsx`).
- A close pressed while a face is still opening: the close waits for that move to land before dropping the blur.

## Numbers (this box, software compositor)

- Fan open, dropped frames, before to after: desktop 20, 21, 21 to 0, 0, 0 at 8, 12, 20 cards; phone (390 by 844, 3x, CPU slowed 4 times) 5, 9, 9 to 0, 0, 1. Close: desktop 7, 7, 15 to 0; phone 4, 5, 6 to 0. No frame of either move over a blur.
- The cost: the close's cards start after the blur has gone. At a 120 ms exit that was 180 to 231 ms after the press instead of 23 to 77 ms (the transition ending at the next slow blur frame, then a commit); at 80 ms, 136 to 157 ms, still 0 dropped frames and none over a blur. The blur's own arrival draws 7 or 8 frames in 233 to 283 ms on the desktop profile (blur frames are slow here), full rate on the phone profile.
- Resting look: the open fan, a face, the return and the closed deck pixel-identical to `main` at 8 cards, 1280 and 390, light and dark, in a clean run; an A/B in one page load (the base's rule laid over the lane's page) 0 px at all four.
- Viewer: the viewer-fit recorder lands every case exactly as before (0 px; no frame with two pictures); 72 moving frames per case, 72 over a blur before, 0 after.
- Cards chunk +453 B gzip (71,255 to 71,708 B; 5,092 B under the 76,800 B gate).

## Measuring recipes and gotchas

- `ui/dev-cards/gallery-fan-motion.measure.mjs` now records the blur per frame (computed backdrop filter, whether its transition runs) and does not count the blur's transition as the fan moving: columns `blur in move`, `blur ms`, `blur frames`, `blur dropped`. Run it on production gallery builds (`dev-cards/vite.gallery.config.ts`), before and after back to back per count under the test-runner lock. Helper scripts: `.local/cards-shots/scrim/scripts/` (`gallery-build.sh`, `serve.sh` with a self-ending `timeout`, `measure-pair.sh`, `shots.sh`, `rest-ab.mjs`, `variants.mjs`, `chunk.sh`, `bite.sh`).
- Playwright's `page.clock` (paused and stepped, as the viewer-fit recorder and the viewer-min shooter use it) holds rAF, timers and Motion, not CSS transitions, which run on the browser's own clock. A harness that steps frames must wait for a CSS transition in real time (`getAnimations()` polled with `page.waitForTimeout`), or a fast loop runs out of steps before the move it waits on has even started: the viewer-min shooter's 40-step close read as a 0.43 px miss until it waited and had 60 steps.
- The fan gallery's page under the scrim is not byte-identical from load to load in either build (the base's three runs drew the deck before any open three ways; its 1280 fans differ from each other by a channel step of 1 or 2 over 50,000 px). For a resting-look parity, A/B in one page load first, then compare builds; `variants.mjs` lists each shot's renderings per build.
- On the emulated phone the blur does not reach the bottom ten CSS px of the screen (sharp text under the tint), in both builds; not investigated.

## Decided

- The close's start: the exit shortened to 80 ms (coordinator), pinned by the stylesheet test.
- Leafing over the blur stays as it is: about 20 dropped frames per leaf on the desktop software profile, accepted.
- MOTION-AND-SURFACES (Stacks and the fullscreen fan) and dev-skill `ui-motion` (Card to fullscreen) carry the rule.

## Current retrieval

- an internal note
- [UI cards: picture viewer, deck, fan, phone strip, flashcards and motion](../../../concepts/projects/ui-cards-viewer-deck-and-motion.md)
