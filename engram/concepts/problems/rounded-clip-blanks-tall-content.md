---
created: 2026-10-19
updated: 2026-10-19
---

# A rounded `overflow-hidden` clip around very tall content paints nothing in Chrome

## Symptom

A card holding a very long body (the captured system prompt on an agent's Advanced > Prompt page, `ui/src/components/PromptTab.tsx`) expanded to a huge empty box. The text was in the DOM with normal computed styles (dark text on the light card, opacity 1, no transform, filter or mask on any ancestor) and the cursor changed over it, but neither the text nor a Ctrl+A selection highlight was drawn. It "used to work" because the content used to be shorter.

## Cause

The prompt had grown to about 100,000 characters, a block of about 27,000 px, inside a card that was `border rounded-xl overflow-hidden`. Chrome's GPU raster cannot draw a rounded clip that large in one piece (past the GPU texture limit, commonly 16,384 px), so nothing inside the clip is painted. Headless Chromium (software raster, including `--use-angle=swiftshader`) renders the same DOM and CSS correctly, so a headless screenshot does not reproduce it: only the real GPU path does.

## Rule

Never wrap content of unbounded height (captured prompts, logs, transcripts, file bodies) in a rounded `overflow-hidden` container. Round the header instead, or bound the body in its own scroll area. The expandable cards in `PromptTab.tsx` (system prompt, tool prompt, bootstrap and custom file sections) no longer clip the whole card: the header rounds its own hover fill (`rounded-t-xl` when open, `rounded-xl` when closed; the file-section header row keeps a small `overflow-hidden` of its own). Pinned by `ui/src/components/PromptTab.clip.test.tsx`, which fails on the old markup.

## Diagnosis recipe

1. Ask for Ctrl+A over the blank area: highlighted text means a colour problem, no highlight means a paint failure.
2. In the console, walk `getComputedStyle` up from the element for display, opacity, visibility, transform, filter, mask, clip-path, content-visibility and will-change.
3. Remove clip classes from ancestors one at a time in the console until the text returns (here, `isolate` on the prose div changed nothing and removing `overflow-hidden rounded-xl` from the card brought the text back).

Dated evidence: [the 2026-10-08 record](../../events/2026/10/2026-10-08-rounded-clip-blanks-tall-content.md). A candidate for `dev-skills/ui-surfaces`. Related: [[windows-cleartype-opaque-paint]] (the other paint-layer fault with a headless-does-not-reproduce caveat), an internal note.
