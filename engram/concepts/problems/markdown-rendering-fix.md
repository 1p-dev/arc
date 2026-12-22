---
created: 2026-02-22
updated: 2026-02-22
---
# Markdown Rendering Fix -- Agent Detail Page

## Problem

Markdown rendering on the agent detail page was broken. The `@tailwindcss/typography` package was installed as a dependency but not added to the `plugins` array in `ui/tailwind.config.ts`. The `PlateContent` component had the correct prose classes (`prose prose-sm dark:prose-invert max-w-none`) but they were no-ops without the plugin being registered.

## Root cause

Missing plugin registration. The package was in `package.json` but Tailwind was never told to use it.

## Fix

Added `require("@tailwindcss/typography")` to the `plugins` array in `ui/tailwind.config.ts`.

## Affected files

- `ui/tailwind.config.ts` -- the fix (added typography plugin)
- `ui/src/pages/AgentDetail.tsx` -- agent detail page that displays markdown
- `ui/src/components/MarkdownEditor.tsx` -- the markdown editor component

## Technical context

The MarkdownEditor component uses **Plate.js (v52)** with plugins for:
- H1, H2, H3
- Blockquote
- Bold, italic, underline, strikethrough
- Code
- Horizontal rules

Plate.js renders these as semantic HTML elements (`h1`, `h2`, `h3`, `blockquote`, `strong`, `em`, etc.). The `@platejs/markdown` package handles serialisation/deserialisation.

## Known gap

`@platejs/list` is **NOT installed**. Markdown lists (ordered and unordered) may not render properly. This is a known limitation to address in future.
