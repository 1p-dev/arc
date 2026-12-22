---
created: 2026-02-22
updated: 2026-10-19
---
# FlowingRope: Virtual Height + CSS Crop

Historical: the FlowingRope ribbons were replaced by the cube swarm on 2026-10-13 ([[working-animation-cube-swarm]]). The crop technique still applies to any shader strip designed for a taller canvas.

## Decision

When embedding a WebGL shader animation (FlowingRope) designed for a full-viewport canvas into a narrow UI strip, render at the shader's native height and crop with CSS rather than modifying shader coordinates.

## Context

The flowing rope shader (an internal plan) was designed for ~600px height. Strands oscillate near y=0 in normalised [-1,1] space and only occupy a narrow band. The planner page needed only a 200px decorative strip at the bottom.

## What failed

1. **Scaling y-range** ([-1,1] to [-0.15,0.15]): compressed strand thickness proportionally, making them look like thin curly hair.
2. **Boosting amplitudes** (5-6x): strands crossed over chaotically -- looked like a mess.
3. **Percentage positioning** (`top: 70%`): resolved to nothing inside containers without explicit height.
4. **CSS `marginTop: 50%`**: percentage of parent *width*, not height.

## What works

Canvas renders at 600px (native shader height). A parent div with `overflow: hidden` and 200px height crops to the centre strip where strands live. A `-200px` margin offset centres the visible band. Strand thickness, motion dynamics, and visual character remain identical to the original.

## Component

`ui/src/components/FlowingRope.tsx` -- self-contained React component with full WebGL lifecycle management (creates/destroys GL resources, handles resize). Placed in `Layout.tsx`, absolutely positioned at the bottom of the main panel. Only renders on planner page (`location.pathname === "/"`). z-index layering: rope at `z-0`, all content at `z-10`.

Transparent background via `gl.clearColor(0,0,0,0)` with blending enabled.

Resize: animation pauses during resize (ResizeObserver), resumes 250ms after settling. rAF loop keeps running but skips draw calls so animation time stays continuous.

## Future

Component designed to accept additional uniforms for controlling animation based on task/agent activity.
