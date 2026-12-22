---
created: 2026-02-22
updated: 2026-10-19
---
# FlowingRope WebGL Component

**Superseded on 2026-10-13.** The colour ribbons behind the chat while an agent works are gone; the working animation is now the cube swarm ([[working-animation-cube-swarm]]), kept in `ui/src/components/animations/cube-swarm/` and hosted by `RibbonBand.tsx`. The rest of this node describes the retired ribbon component, including its old placement in `Layout.tsx` and the "Reverted" status below, which predate its later move into the thread.

Self-contained React component (`ui/src/components/FlowingRope.tsx`) wrapping a WebGL shader that renders animated flowing rope/strand visuals.

## Source

Ported from standalone an internal plan. The shader is embedded directly in the component.

## Placement

Lives in `Layout.tsx`, absolutely positioned at the bottom of the main panel column. Only renders on the planner page (`location.pathname === "/"`). Sits at `z-0` behind all page content (`z-10`).

## Virtual height trick

The shader was designed for a full-viewport (~600px) canvas. Strands oscillate near y=0 in [-1,1] clip space and occupy a narrow band. Rather than distorting the shader maths (which produced unacceptable visuals -- squashed "hair" effect or chaotic crossover), the canvas renders at a virtual 600px height and CSS crops to the visible 200px strip:

```
<div style="height: 200px; overflow: hidden;">
  <canvas height="600" style="marginTop: -200px" />
</div>
```

This preserves strand thickness, motion dynamics, and visual character identically to the original.

## Transparency

Shader outputs `gl_FragColor` with alpha=0 for empty pixels. Canvas uses `gl.clearColor(0,0,0,0)` with blending enabled so it composites cleanly over the page background.

## Resize behaviour

Animation pauses during window resize (ResizeObserver) and resumes 250ms after settling. The rAF loop keeps running but skips draw calls while paused, so animation time stays continuous and resumes seamlessly.

## Problems solved (for reference)

- Percentage-based positioning fails inside containers with no explicit height
- Opaque `bg-card` background covers the animation (solution: place in Layout, not Index)
- Shader distortion when rescaling y-range or boosting amplitudes
- CSS `marginTop: 50%` resolves against parent width, not height -- use explicit pixels

## Status

**Reverted** (commit 69fb6b8) because it was applied to the wrong file during initial implementation. The component code is ready to be reapplied correctly.

## Future

Designed to accept props/uniforms for controlling animation parameters based on task/agent activity. Shader uniforms (`u_time`, `u_res`) can be extended.
