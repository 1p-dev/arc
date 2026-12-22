---
created: 2026-04-13
updated: 2026-04-13
---

# Flowdown visualiser UX

Reusable implementation notes from making the Flowdown graph readable on real
flows.

## Layout

- Use barycentric crossing reduction after layer assignment. Six alternating
  Sugiyama-style sweeps are enough for practical Flowdown graphs.
- Simplify in the graph-building pass, not in the renderer. Single-branch IFs
  with a tiny body collapse into one card. ON ERROR and ON TIMEOUT handlers can
  inline into their step entry card.
- Hub reduction hides incoming GOTO lines when a card has four or more incoming
  GOTOs. The hub card shows an incoming-count pill and source GOTO chips use the
  hub colour. Clicking the hub toggles line reveal.
- Exit cards for RETURN and STOP need distinct styling so terminal branches are
  visible at a glance.

## Focusing and panning

`panToCard` should centre the user's context, not just the selected card.
Connected cards are the strongest context, then row siblings as fallback. Always
clamp the final pan so the focused card remains fully visible.

The background dot field uses CSS variables written from the same RAF path as
the canvas transform. `--fd-bg-x/y = pan * 0.2` gives cheap parallax without
React re-renders.

## Rough pencil style

- Use stable per-element seeds so rough.js does not shimmer.
- Keep arrowheads crisp SVG polygons. Rough arrowheads are fuzzy and miss the
  mathematical endpoint.
- Trim the rough bezier before the arrowhead so the wobbly line ends inside the
  triangle.
- Fix arrow cleanliness in layout control points, not by stitching a second
  smoothing curve onto the renderer. Secondary curves loop when tangents diverge.
- Rough card borders must replace CSS borders and selection shadows. Otherwise
  a second rounded rectangle shows behind the rough border.

## Overlay panels

The flow-info panel is a small top-left toggle aligned with the toolbar. Closed
state is a circular info/warning button; expanded state shows name, description,
trigger, ready badge, requirements, and assumptions. Body copy should not drop
below 11-13px.

The markdown editor in the detail drawer uses a full-bleed textarea when editing.
The drawer itself provides the boundary; inner borders and resize handles waste
space.

## FLOW.md routing

Current flow files are `flows/<name>/FLOW.md`. Legacy `.flow.md` is still
supported for old flows, but any UI or tool that asks "is this a flow?" should
match `FLOW.md` at the end of a path segment as well as `.flow.md`.

## CSS gotcha

Tinted card variants must layer a transparent gradient over `hsl(var(--card))`.
Setting `background: rgba(...)` alone replaces the opaque base and lets lines
show through the card.

## History

- 2026-04-13: Crossing reduction, simple IF collapse, hub reduction, handler
  inlining, pencil rendering, overlay panel, and viewport polish recorded.
