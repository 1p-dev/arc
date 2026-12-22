> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Cards chunk room: Motion's `animate` and the gates' page out (lane cards-room, 2026-10-12)

The cards chunk (`cards-chunk-*.js`, gate 1 at 76,800 B gzip) went from 76,669 B (131 B of room) to **73,534 B gzip (3,266 B of room)** with no drawn pixel and no behaviour changed. Lane file: an internal plan. Branch `lane/cards-room`, commits `136a63b31`, `535d98cfc`, `779ebe6db`.

## What a future agent must know

- **No card may import Motion's `animate`** (nor `useAnimate`, `animateMini`). It brings Motion's subject resolver, sequence builder, `GroupAnimation` and object visual element into the cards chunk: 7.3 KB minified, about 2.5 KB gzip, that nothing else in the app loads. `components/motion.waapi.test.tsx` fails if a ui-cards source names it. Motion's core (`motion`, `AnimatePresence`, the frame loop, springs, value animations) is in the shared `proxy-*.js` chunk the chat page loads anyway, so it costs the gate nothing; only `Reorder` (SortableList) is cards-exclusive Motion code now (4.8 KB minified).
- **A number written on the main thread every frame** (a whole-pixel height or width, a roll, the viewer's pose) uses `tween(from, to, options)` from `components/motion.ts`: it is `animateSingleValue`, what `animate(number, number)` ran underneath, so the frames are Motion's. `onComplete` is called through `Promise.all(...).then`, in a microtask after the last frame, exactly as `animate` called a top-level `onComplete` (Motion's value animation itself calls the one in its options inside the frame; the viewer's handoff depends on the microtask). Tests that need to catch these moves mock `./motion`'s `tween` (see `Button.frames.test.tsx`).
- **A move the compositor can draw** uses `Element.animate`: the tab panel fade (`Tabs.tsx`) and the form step slide (`FormFlow.tsx`). To keep Motion's behaviour: a spring goes through `springTiming(spring)` (Motion's own `createGeneratorEasing` and `generateLinearEasing`: the settling time and a `linear()` curve; 300 ms ease-out without `linear()`), the element's style is set to where the move ends (what Motion left), a move stopped half way is `commitStyles()`d and cancelled (Motion's `stop()`), and the start time is set to the press with `fromNow(animation)`: Motion backdates `startTime` to when the move was asked for, while `Element.animate` starts on its first frame, which made a step's slide end a frame later and showed up as a 1 px difference in a fixed-time shot.
- **The gates' page** (`host/gates/mount.tsx`) is its own chunk: `mountGateSurface` in `host/cards-chunk.ts` imports it dynamically and hands it `UiSurface`, `CardEntrance` and the canon's version. It must never import anything of the cards chunk at run time (types only): a static import makes the cards chunk a shared chunk with minified export names and the gates' boot script can no longer call `mountGateSurface`. `host/eager-graph.test.ts` holds this.
- **Next room, if needed**: web_core's `catalog/schema_generator.js` behind a build-only stub (about 1.5 KB gzip; only `Catalog.catalogSchema` reaches it, which the cards never read), then the heavy views in a lazy chunk loaded in parallel from the mount (about 5 KB, but a behaviour change). The canon's validator is already out of the chunk; `catalog/schema_loader.js` is needed (`engine.ts` calls `Catalog.fromSchema`).

## Verification recipes that worked

- Chunk composition and the rendered code of chosen modules: `.local/cards-shots/room/chunk.sh <label>` and `dump-modules.mjs` (a Vite build plugin that writes each matching module's rendered code from the cards chunk).
- Pixel parity of galleries must be judged against run-to-run noise: pictures are drawn in one of two raster variants per run, a picture can arrive after a fixed wait, and a first run on a cold cache differs. Shoot each build at least twice and count only pixels that differ between builds and between no two runs of one build (`.local/cards-shots/room/noise-mask.mjs`). Result here: recipes 189/189, fan 20/20, viewer 22/22, flashcards 52/52; motion-on tabs and steps 17/20, the other three identical when probed directly.
- A frame-by-frame probe of a stepped form (`fields-probe.mjs`: the body's written height, each step's hidden flag and running animations, every frame from the press) found the one-frame start difference that a still shot only hinted at.

## Incident

A `vite preview` this lane started in the background inside `scripts/lock.sh run` inherited the lock's fd 9 and held `test-runner` for about ten minutes after its command returned (`status` showed the holder as `?`). Found through `/proc/<pid>/fd`, stopped, and written into `dev-skills/testing-runner`: start servers with `9>&-`, and stop the node process itself, since `$!` of `npx …` or of a backgrounded `( cd … && node … )` is only the wrapper.

## Current retrieval

- an internal note
- an internal note
- [UI cards: picture viewer, deck, fan, phone strip, flashcards and motion](../../../concepts/projects/ui-cards-viewer-deck-and-motion.md)
