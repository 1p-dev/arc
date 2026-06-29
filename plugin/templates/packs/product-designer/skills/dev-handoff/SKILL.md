---
name: dev-handoff
parent: design-core
description: "Annotated, dev-mode-ready specs that encode layout intent and system mapping so the build matches the design instead of inspection's literal pixels."
metadata: {"openclaw": {"emoji": "🤝", "always": false}}
disable-model-invocation: true
---

# Developer handoff

A dev builds from what the file *shows*, not what you *meant*. The spec's job is to make intent inspectable so the two can't diverge. Most handoff failures are silent: the file looks correct, inspect reports plausible numbers, and the wrong thing ships.

## Silent failures (file looks right, builds wrong)

- **Groups instead of frames.** Inspect reports misleading spacing on grouped elements; the dev builds the reported gap, not the intended one. Auto Layout frames make padding/gap/alignment read straight as flexbox — anything not in a frame is a guess. A vector overflowing its frame also corrupts export data, and nobody catches it until QA.
- **Detached variables.** A variable accidentally detached shows a raw hex/px instead of the token name. The dev hardcodes the value and theme-switching breaks later. Figma surfaces a "map it back" hint but only a designer can act on it — sweep for raw values before flagging ready.
- **"Latest" tokens that don't match the codebase.** Correct variable usage in Figma still ships wrong if the underlying values drift from code, or the dev was never invited to the library file (they hit a 404 on master components and silently improvise).

## Encode intent inspection can't reveal

- Per dimension, state fixed vs. fluid: 16px always, 16px only at this breakpoint, or scales? "25% width" in design is often `calc(25% - gap*3/4)` in code — say what's load-bearing.
- Responsive behavior lives *between* breakpoints, not at them. A layout fine at 768 and 1024 can break at 900. Annotate what wraps, stacks, or resizes in the gaps, not just the snapshots.
- Mark non-negotiables vs. nice-to-haves explicitly. Devs hold layout decisions loosely (the web is fluid by default); without "this breaks the design," they generalize your snapshot however's convenient.
- Use category-specific annotations (Layout / Accessibility / Spacing) so the callout surfaces in the Dev Mode panel instead of drowning. Note every intentional deviation in a comment with reasoning — otherwise a dev "fixes" it back.

## A11y annotations are code structure, not polish

Distinguish `<a>` (has a destination URL) from `<button>` (other interactivity) — this decides what the dev wires up. A clickable card means none of its descendants get their own click target; nested clickables break it. Card grids are `<ul>`. Large text isn't automatically a heading to a screen reader. Walking tab order tells you whether the design is even buildable.

## 2025-2026: codegen survives only what's mapped

Figma's MCP server / Code Connect generate code per frame — but only for components mapped to code, with **matching prop names**. An unmapped component gives the model no context and it improvises; a prop-name mismatch generates code that breaks at runtime. Codegen accelerates an already-synced system; it does not fix a foundational design↔code mismatch. Layer names become the DOM: "Frame 123" → meaningless div; "hero-cta" → semantic element.

Before flagging ready, review in Dev Mode exactly as the dev will: verify tokens (actually the right variable, not just visually aligned), strip dead layers, confirm library access.

Go deeper: Figma's *Designer's Handbook for Developer Handoff* (figma.com/blog) for annotation categories and a11y-as-structure; Code Connect docs (developers.figma.com/docs/code-connect) for prop-mapping mechanics.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
