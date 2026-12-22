> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Cards chunk under budget, idle at rest, the entrance on the compositor (lane cards-perf, 2026-10-08)

Branch `lane/cards-perf` from `sdui-stage1` at `bdd3db1a8`; the lane file an internal plan carries every number, trace path and command. DECISIONS 31 and 41; `dev-skills/ui-performance` and `ui-motion`.

## What changed

- **The cards chunk went from 78,679 to 63,349 B gzip** (270,439 to 206,372 B raw, 65,974 to 54,985 B brotli) against the 76,800 B with-views budget, by one lever: `ui/src/components/ui-cards/host/engine.ts` no longer uses `@a2ui/web_core`'s `MessageProcessor`. It applies a card's four v0.9.1 messages onto web_core's own `SurfaceModel`, `ComponentModel` and `PayloadValidator`, keeping `Engine`'s interface. The processor's default version-adapter factory is a static import of the v0.8, v0.9 and v1.0 adapters and message schemas, plus RPC and the capabilities generator: 57 KB minified a card never runs. With it gone, Rollup also dropped the v0.8 and v1.0 standard defs, whose only live path was the processor's capability calls. `host/engine.parity.test.ts` holds the applier to the real processor on every accepted template fixture and 28 update and refusal cases (outcome, error code, surfaces, wording); it is the one file besides `engine.ts` allowed to import the package, and `host/eager-graph.test.ts` names it.
- **The entrance runs on the compositor.** `chat/CardEntrance.tsx` moved the rise with Motion's `y`, which Motion steps from the main thread; it now animates one `transform` string, which Motion hands to WAAPI like `opacity`, with `transitionEnd: { transform: "none" }` so a settled card holds no transform. Measured live on dev-host while the reply streamed: before, the rise advanced on 5 main-thread frames per 260 ms move (about 19 a second); after, 15 to 16 compositor frames per move, one per vsync, also at 4x CPU throttle.
- `host/gates/chunk-breakdown.mjs` runs the build through Vite's API with a reporting plugin and attributes the chunk's gzip to web_core areas, packages and ui-cards folders from Rollup's own module list. `measure-chunk.mjs` defaults to the 75 KB budget.

## Measured at rest

The chat page with three cards in view (dev-host, live-test project, local build of the branch over dev-host's runtime, keyring-free Chrome, `--disable-gpu`): in every 10 s CDP trace, zero `requestAnimationFrame` callbacks; one window had no main-thread frame, paint or compositor frame at all; the others had one short burst each from the system-resources chip's rolling number (`RollingNumber.tsx`, outside the cards). Nothing running in `document.getAnimations()`, no `will-change`, filter, backdrop filter or animation inside a card.

## Found on the way, for others

- **The right panel's first-discovery nudge** (`panel-nudge-pulse`, `ChatArtifactWorkspace.tsx`) pulses forever until the panel is first opened: 600 compositor frames in 10 s. Compositor-only, but the GPU never rests for an operator who has not opened the panel, against ui-motion's idle rule for decorative chrome. The probe sets `aa:right-panel:opened-once` and restores the shared profile's value.
- **The thread ribbon (`FlowingRope`, WebGL) under software compositing** costs a `GLES2::ReadPixels` of 55 to 70 ms in every commit while a reply streams, saturating the main thread. Seen with `--disable-gpu`; a real WebView2 and WKWebView trace would settle whether any operator pays it.
- **A focused composer** blinks its caret every 500 ms (a main-thread and a compositor frame each); blur before an idle trace.
- **Not taken**: a second lazy chunk for `CardStack`, `SortableList`, `AudioPlayer` and Motion's `Reorder` (about 5 KB gzip; `Image` cannot move, `ChoiceCards` imports it). `zod-to-json-schema` (about 6.7 KB gzip) stays because `SurfaceComponentsModel` imports `Catalog` for an `instanceof`, which keeps the class and its static import of the schema generator; only an upstream change or a build stub would remove it. The lucide icons were already tree-shaken (11 icon modules in the chunk, all allowed names).

## Gotchas and recipes

- A CDP trace can carry events buffered seconds before `Tracing.start`. Window it from the `TracingStartedInBrowser` event, never from the earliest timestamp: doing the latter hid two bursts in this lane's first pass.
- Motion accelerates `opacity`, `clipPath`, `filter` and a whole `transform` string (`motion-dom` `acceleratedValues`); `x`, `y` and `scale` are stepped in JavaScript. `element.getAnimations()` during the move shows which ran natively.
- Frame fate per vsync is the `PipelineReporter` async event: `args.frame_reporter.state` (`STATE_PRESENTED_ALL`, `STATE_PRESENTED_PARTIAL`, `STATE_DROPPED`, `STATE_NO_UPDATE_DESIRED`) with `has_compositor_animation`, `has_main_animation` and `affects_smoothness`. A partial frame still carries compositor animations.
- `ui/` compiles without `strictNullChecks`: `result.ok === false` narrows, `result.ok ? a : result.error` does not.
- The probe and the analysis script live in `.local/cards-shots/perf/` (`perf-probe.mjs --dist <build> [--ask n] [--card <uiId>] [--windows n] [--throttle 4] [--nudge] [--keep-focus]`, `trace-stats.mjs <trace> [--marks uc-entrance: --window 260]`); run the probe under `scripts/lock.sh run --for 20 browser-dev-host-live "<who> <why>"`.

## Current retrieval

- an internal note
- [UI cards: picture viewer, deck, fan, phone strip, flashcards and motion](../../../concepts/projects/ui-cards-viewer-deck-and-motion.md)
- an internal note
