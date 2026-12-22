---
created: 2026-10-19
updated: 2026-10-19
---

# Working animation: the cube swarm, and its off switch

While an agent works, a field of lit cubes migrates behind the chat input. It replaced the WebGL colour ribbons ([[flowing-rope-component]], `FlowingRope.tsx`) on 2026-10-13, after four rounds of demos. Dated evidence: [cube swarm](../../events/2026/10/2026-10-13-cube-swarm-replaces-ribbons.md), [off switch](../../events/2026/10/2026-10-13-working-animation-off-switch.md). The candidate demos the operator kept (voxel river, voxel tide, voxel clouds, rolling blocks, LED sea) live in an internal plan with their harness.

## What it is

Four schools of cubes migrate left to right, braided over and under each other like a rope, each school its own colour group (ember, meadow, ocean, orchid).

- It opens up with the run: one school at the start, a new one as each step appears (a step is anything the progress log lists: a thought, a tool call, each skill or toolset loaded, a progress note), up to four. The count only grows within a run, and the next run starts from one. `useCurrentReplySteps.ts` counts steps with `buildProgressEntries` and `progressLogEntries` on the current reply, the same derivation as the progress line.
- It runs edge to edge and does not react to the composer. Desktop: the axis sits 62% of the way down the composer card, so the schools pass behind the input and show beside it. Phone: the axis runs 24 px under the card's top edge so the crests peek about 12 to 18 px over it (at 40 px almost nothing showed); the phone band hangs off the composer (`top` above it, `bottom: 0`), so it needs no measuring. The phone gets all four schools; the ribbons' two-line phone limit was lifted by the operator.
- Placement was ruled by the operator after seeing it ride above the input: down under the chat input, on mobile only slightly peeking over.

## Code

`ui/src/components/animations/cube-swarm/`: `cubeSwarmGL.ts` (plain WebGL2, so three.js never entered the app bundle), `streamFades.ts` (per-stream fades: 900 ms in with a 350 ms stagger, 500 ms out highest first), `runStrands.ts` (steps to strands, latched per run), `CubeSwarm.tsx` (host), `cubeSwarm.worker.ts` and `swarmController.ts` (below). `ui/src/components/assistant-ui/thread/RibbonBand.tsx` kept its name and export so `Thread.tsx` was untouched; the band reaches from its bottom to 96 px above the composer card's top edge. The desktop band hangs off the thread root and measures the card (the thread's last `.composer-root`) with a ResizeObserver, only while running. Guards: `ui/src/test/cube-swarm.test.tsx`, `thread-ribbon-band.test.tsx`.

## It draws in a worker

Symptom: the motion stuttered although CPU looked low. Measured live (headless, software GL), main-thread long tasks totalled 1 s with the swarm's WebGL off and 8 s on (longest 3 s, one 10.6 s stall). The page's WebGL calls were waiting on a busy GPU process, and every run built a new context and recompiled a large vertex shader (an ANGLE to HLSL compile on Windows, slow and blocking). The engine's own JavaScript is about 0.1 ms a frame, so it was never CPU.

- The page hands its canvas over (`transferControlToOffscreen`) and the worker draws on its own frame clock, so the chat's work cannot interrupt the motion. Where a worker has no frame clock or no WebGL2 it reports `unsupported` and the page draws instead on a fresh canvas.
- One context and one compile per mounted chat, kept between runs; the canvas is `display: none` between runs so ClearType holds ([[windows-cleartype-opaque-paint]]), and the context is lost on purpose on unmount (the browser's context limit).
- Shaders link in the background with `KHR_parallel_shader_compile`; the engine never asks for a link status until the driver says it is done and draws nothing until then. Glow strips are drawn only for schools that show.
- An idle report from the worker can cross a new run's retarget, so the page hides the canvas only if nothing has been asked for since.

Measurement gotchas: under SwiftShader `InstancedMesh` costs about 20 microseconds per instance (hence one merged mesh whose vertex shader computes the motion); `gl.finish()` does not block in headless Chrome but a one-pixel `readPixels` does, which makes it usable for timing; blending into half-float targets under SwiftShader is two to three times slower than into 8-bit ones.

## The off switch

- **Setting:** `ui/src/lib/working-animation.ts`, browser-local like the theme: `localStorage` key `aa:workingAnimation`, absent means on, `"off"` means off. `useWorkingAnimationOn()` (a `useSyncExternalStore` store) updates every component together and follows another tab's change (`storage` event). While off the swarm is not active at all: no canvas, no context.
- **Hover pop-up** (`ui/src/components/assistant-ui/thread/WorkingAnimationHover.tsx`, rendered in `RibbonBand.tsx`, desktop band only while the swarm plays): the band never takes the pointer, so hover is read from the thread's `pointermove`, inside the strip where cubes draw (`SWARM_DRAWN_HALF_PX`, 48 px either side of the axis), beside the composer card (8 px clearance), not over a control, not a touch. It opens after the pointer has rested 400 ms (`WORKING_ANIMATION_HOVER_OPEN_MS`; the operator corrected 200 to 400 so it does not pop up when moving past), over the swarm and not above it, centred where the pointer rests, kept inside the thread (`collisionBoundary`) so it never covers the sidebar (in a narrow window the collision shift puts it over the input's edge). It never takes focus from the chat input (`onOpenAutoFocus` prevented) and closes 300 ms after the pointer leaves both the animation and itself. The shared `Popover` gives the opaque surface.
- **The way back on:** Admin > User, a **Working animation** switch after Theme (`ui/src/components/settings/WorkingAnimationSection.tsx`), reachable by keyboard; it is also the only switch on a phone, which has no hover. The page's assist definition and the `ui-site` platform skill say where both are.
- Test: `ui/src/test/working-animation.test.tsx`.

## Related

- [[flowing-rope-component]] (superseded), an internal note (idle rendering rules the ribbons earned still hold), [[chat-thread-phone-layout]].
