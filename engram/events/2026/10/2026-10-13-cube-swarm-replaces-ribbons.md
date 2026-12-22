> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The cube swarm replaces the working ribbons (2026-10-13)

The colour ribbons behind the chat while the agent works (`FlowingRope.tsx`, eight 2D shader strands) are gone. The operator chose the **cube swarm** after four rounds of demos: four schools of lit cubes migrating left to right, braided over and under each other like a rope, each school its own colour group (ember, meadow, ocean, orchid).

## Operator rulings

- Rounds 1 to 3 (prism shards, ink currents, light knots, lava glass, armillary, nebulae, murmurations, and more) were all rejected: "none of these are good". What the operator asked for instead: "4 sequences in it (we can then remove and add them step by step) ... a powerful bunch of items moving in a direction, maybe left to right ... colourful ... maybe cubes (3D) ... a sea of large pixels (as 3D cubes / voxels) flowing right, in bands or streams, each stream a different colour group".
- Earlier in the same session: the animation runs edge to edge, low at the chat input's height, passing behind the composer without reacting to it ("not really caring about the chat-input, just happening behind it").
- "cube swarm wins, but keep voxel river, voxel tide, voxel clouds, rolling blocks, led sea". Kept in an internal plan with their harness and a README.
- The swarm opens up with the run: "when it starts it starts with 1, then as new things happen, new strands appear (up to 4)". A step is anything the progress log lists (a thought, a tool call, each skill or toolset loaded, a progress note). The count only grows within a run, and the next run starts from one.
- Placement, after seeing it riding above the input on desktop: "it needs to be down under the chat-input; on mobile it just slightly peeks over the top (a little)". The desktop axis now sits 62% of the way down the composer card (the schools pass behind the input and show beside it); the phone axis runs 24 px under the card's top edge (at 40 px almost nothing peeked, so the crests now show by roughly 12 to 18 px). The phone band is placed against the composer itself (`top` above it, `bottom: 0`), so it still needs no measuring.
- The phone opens to four schools too. The ribbons' two-line phone limit (2026-09-06) was first carried over, then lifted by the operator for the swarm. The pace is accepted as it is: a run with a few tool calls reaches four schools within seconds.

## Implementation

- `ui/src/components/animations/cube-swarm/`: `cubeSwarmGL.ts` (plain WebGL2 port of the three.js demo, so three.js never entered the app bundle), `streamFades.ts` (per-stream fades: 900 ms in with a 350 ms stagger, 500 ms out highest first), `runStrands.ts` (steps to strands, latched per run), `CubeSwarm.tsx` (React host).
- `ui/src/components/assistant-ui/thread/RibbonBand.tsx` keeps its name and export so `Thread.tsx` was untouched. The band reaches from its bottom to 96 px above the composer card's top edge. The phone band hangs off the composer (32 px drop, no measuring). The desktop band hangs off the thread root, so it measures the card (the thread's last `.composer-root`) with a ResizeObserver, only while running.
- `useCurrentReplySteps.ts` counts steps with `buildProgressEntries` and `progressLogEntries` on the current reply (`CurrentReplyContext`), the same derivation as the progress line.
- The idle rules the ribbons earned still hold: the canvas is out of the render tree while idle (ClearType, 2026-09-18), and the WebGL context is lost on purpose after the last school fades and on unmount (the context limit, 2026-09-16). Guards: `ui/src/test/cube-swarm.test.tsx`, `ui/src/test/thread-ribbon-band.test.tsx`.

## Verification

- The port was screenshotted against the original three.js demo at one, two and four streams in both themes, and renders the same.
- Live on the local UI against dev-host, in a test-project chat: one prompt with tool calls. The band started at one school and was at four within 8 s. It measured the card at 134 px above the band's bottom (band 230 px). Once the run ended the canvas left the tree. No console errors.
- Not checked live: the phone layout and the dark theme in the real app (both covered by the demo harness and unit tests only).

## Stutter fixed: the swarm draws in a worker (2026-10-13, later the same day)

The operator: "it stutters, that's all, otherwise smooth; CPU doesn't show high, just interrupted". Measured live against dev-host with headless Chromium (software GL), the same one-prompt run with the swarm's WebGL switched off and on: off, main-thread long tasks totalled 1 s (longest 149 ms); on, 8 s (longest 3 s), and one run had a single 10.6 s stall. The page's WebGL calls were waiting on a busy GPU process, and every run built a new context and recompiled a large vertex shader (on Windows that is an ANGLE to HLSL compile, which is slow and blocks). The engine's own JavaScript is about 0.1 ms a frame, so it was never CPU.

Fixes, with the look unchanged:
- `cubeSwarm.worker.ts`: the page hands its canvas over (`transferControlToOffscreen`) and a worker draws on its own frame clock, so the chat's own work cannot interrupt the motion. Where a worker has no frame clock or no WebGL2 it reports `unsupported` and the page draws instead on a fresh canvas (`swarmController.ts`).
- One context and one compile per mounted chat, kept between runs (the ribbons' approach); the canvas is `display: none` between runs, so ClearType holds, and the context is lost on purpose on unmount.
- Shaders link in the background with `KHR_parallel_shader_compile`; the engine never asks for a link status until the driver says it is done, and draws nothing until then.
- Glow strips are drawn only for schools that show.
- An idle report from the worker can cross a new run's retarget, so the page only hides the canvas if nothing has been asked for since.

Live after the change: the page never opened a WebGL context (worker mode), the longest main-thread task in a minute of chat activity was 322 ms (none from the swarm), and the swarm drew correctly from the worker.

## Gotchas found on the way

- Under SwiftShader (headless Chromium), `InstancedMesh` costs about 20 microseconds per instance, so several demos draw one merged mesh whose vertex shader computes the motion. On a GPU it makes no difference, but it is why the port has no instancing.
- In headless Chrome `gl.finish()` does not block, but a one-pixel `readPixels` does, which makes it usable for timing.
- Blending into half-float render targets under SwiftShader is two to three times slower than into 8-bit ones.

## Current retrieval

- [working animation: the cube swarm](../../../concepts/projects/working-animation-cube-swarm.md)
- [FlowingRope component (superseded)](../../../concepts/projects/flowing-rope-component.md)
