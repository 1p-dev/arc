> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Panels: tabs beside pages, the workspace pop-up retired, the rich editor's tables

2026-10-13, the panels session.

- A page with no chat can have tabs: wrap it in `PageWithTabs` (`ui/src/components/panels/PageWithTabs.tsx`) with a `scope`. Anything inside that opens a file through `usePageTabs()` (the workspace explorer does by default) gets a tab on the right with the chat's host, band and file tab. Page tabs live in this browser only (`easy:page-tabs:<scope>`, `local-panels.ts`); no agent is told. Used by the Workspaces page, an agent's Workspace tab, a Memory Space's Files tab and a job's Files tab. an internal plan
- `WorkspaceFileModal` and `WorkspaceRichMarkdownEditor` are deleted. An explorer outside a `PageWithTabs` sends the file to `/workspaces/<id>?file=` instead.
- Opening the side chat no longer writes a session row: `session_index.assignInitial` now runs at the first message (SiteAssistPanel `assignToDefault`). "Chat about this file" starts a conversation keyed but unstored until then, and the site-context marker carries `file` and `savedSinceLastMessage`.
- The rich Markdown editor (`components/MarkdownEditor.tsx`) parses with remark-gfm and has table and image elements, which closes the "remaining unsupported markdown" gap in `concepts/problems/markdown-editor-platejs-content-loss.md`: tables and images now round-trip (`src/test/markdown-editor-gfm.test.ts`).
- Lesson: `git rm` stages a deletion in the shared index, and another session's plain `git commit` swept it into main before the code that stopped importing the files landed, which broke the build (restored in 52ce7502e). In this shared tree delete with plain `rm` and commit by explicit pathspec.

## Current retrieval

- an internal note
- [markdown editor content loss](../../../concepts/problems/markdown-editor-platejs-content-loss.md)
- [file viewers and editors](../../../concepts/projects/file-viewers.md)
