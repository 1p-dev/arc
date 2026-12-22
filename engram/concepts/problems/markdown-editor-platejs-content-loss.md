# Markdown Editor: Plate.js Content Loss Bug

## Status
Fixed 2026-03-12.

## Root cause
`MarkdownEditorRoot` and `MarkdownEditor` (ui/src/components/MarkdownEditor.tsx) both had a `useEffect` that synced the external `value` prop into the Plate editor via `editor.tf.setValue(nodes)`. This ran on initial mount because `lastEmittedRef` starts as `null`, so `value !== lastEmittedRef.current` was always true on mount.

Calling `setValue` triggers Plate's `onChange`, which serialises the editor content back through the limited plugin set and calls `onChange(strippedMarkdown)`, clobbering the parent's `draft` state before the user has typed anything.

**Fix**: added `hasMountedRef` in both components to skip the `useEffect` body on the initial render. The editor is already correctly initialised by `useMarkdownEditor()` via the `value` callback in `usePlateEditor` -- the `useEffect` only needs to run when `value` changes *after* mount (e.g. switching file tabs).

## Final resolution
Installed the missing Plate plugins in `ui/package.json` and registered them in `ui/src/components/MarkdownEditor.tsx`:

- `@platejs/list` via `ListPlugin`
- `@platejs/code-block` via `CodeBlockPlugin`, `CodeLinePlugin`, `CodeSyntaxPlugin`
- `@platejs/link` via `LinkPlugin`

With those plugins enabled, Plate's mount-time `onChange` still fires, but serialisation is now lossless for lists, fenced code blocks, and links, so the parent `draft`/`editContent`/`body` state no longer gets clobbered when switching to code mode.

## Tables and images (closed 2026-10-13)
The rich editor (`ui/src/components/MarkdownEditor.tsx`) now parses with remark-gfm and has table and image elements, so tables and images round-trip; `ui/src/test/markdown-editor-gfm.test.ts` pins it. Before that the gap was that it registered no plugins for tables (`@platejs/table`) or images (`@platejs/media`). Detail: an internal note (the panels session that closed it).

## Affected consumers (all fixed via MarkdownEditorRoot fix)
- `FullscreenMdEditor` -- agent detail page file editor
- `WorkspaceFileModal` -- workspace file browser editor (deleted 2026-10-13; files now open as tabs beside the page, `FileTabEditor`)
- `AgentForge` -- agent body/instructions editor

## History
- 2026-03-12: Initial mount-sync fix shipped, but unsupported Plate elements could still be stripped.
- 2026-03-12: Installed list, code-block, and link plugins; rich/code mode switching became safe for those markdown constructs.
- 2026-10-13: Tables and images round-trip through remark-gfm and new table and image elements; `WorkspaceFileModal` and `WorkspaceRichMarkdownEditor` were deleted in favour of file tabs.
