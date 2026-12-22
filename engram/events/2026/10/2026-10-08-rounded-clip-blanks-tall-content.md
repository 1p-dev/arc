> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A rounded overflow-hidden clip around very tall content paints nothing in Chrome

**Date:** 2026-10-08
**Area:** ui, `ui/src/components/PromptTab.tsx` (agent page, Advanced > Prompt, `/agents/<id>/advanced/prompt`)

## Symptom

The captured system prompt card expanded to a huge empty box. The text was in the DOM with normal computed styles (dark text on the light card, opacity 1, no transform, filter or mask on any ancestor), the cursor changed over it, but neither the text nor a Ctrl+A selection highlight was drawn. Seen in the operator's desktop Chrome on the local Vite UI (`<local-vite>` against dev-host).

## Cause

The prompt had grown to 103,523 characters, which renders as a 27,085 px block. Its card was `border rounded-xl overflow-hidden`. Chrome's GPU raster cannot draw a rounded clip that large in one piece (past the GPU texture limit, commonly 16,384 px), so nothing inside the clip is painted. It "used to work" because the prompt used to be shorter than the limit.

Bisected live in the operator's console: removing `isolate` from the prose div changed nothing; removing `overflow-hidden rounded-xl` from the card brought the text back.

Headless Chromium (software raster, including `--use-angle=swiftshader`) renders the same DOM and CSS correctly, so a headless screenshot does not reproduce it. Only the real GPU path does.

## Fix

The expandable cards in `PromptTab.tsx` (system prompt, tool prompt, bootstrap/custom file sections) no longer clip the whole card. The header rounds its own hover fill (`rounded-t-xl` when open, `rounded-xl` when closed; the file-section header row keeps a small `overflow-hidden` of its own). Pinned by `ui/src/components/PromptTab.clip.test.tsx`, which fails on the old markup.

## Rule worth keeping

Never wrap content of unbounded height (captured prompts, logs, transcripts, file bodies) in a rounded `overflow-hidden` container. Round the header instead, or bound the body in its own scroll area. Candidate for `dev-skills/ui-surfaces`.

## Diagnosis recipe

1. Ask for Ctrl+A over the blank area: highlighted text means a colour problem, no highlight means a paint failure.
2. Console: walk `getComputedStyle` up from the element for display, opacity, visibility, transform, filter, mask, clip-path, content-visibility and will-change.
3. Remove clip classes from ancestors one at a time in the console until the text returns.

## Current retrieval

- [a rounded overflow-hidden clip around very tall content paints nothing](../../../concepts/problems/rounded-clip-blanks-tall-content.md)
