---
created: 2026-04-11
updated: 2026-10-19
---

# Right-panel tool-call routing: the hijack trap

**Historical (2026-10-13):** the single-slot right pane and `workspace_show` are gone; the agent now opens, names and focuses tabs explicitly through the `panels` tool (an internal note), and an incidental file write still never opens or moves a tab. The lesson below, that a tool whose real job is not "show this" must not take over what the operator is watching, still governs how any new tool touches the tabs.

## The shape

`ChatArtifactWorkspace.tsx` translates completed tool calls into right-panel actions through `handleToolComplete`. Workspace tools are classified by `getWorkspaceToolPanelIntent` in `workspace-tool-routing.ts`: explicit display tools return `open`, while incidental background work returns `notify`.

The right panel has three modes:

- `closed`
- `launcher`
- `active` with a `tool` field of type `RightPanelTool`:
  `"artifact" | "workspace" | "search" | "preview" | "url-preview" | "flowdown"`

`preview` has a `PreviewMode` of `standard` or `wide`. `flowdown` and
`url-preview` always default to wide.

## The trap

Any tool classified as `open` will take over the panel when it completes, even if the operator is watching another display. Only tools whose purpose is to show the workspace belong in that class.

This is correct for explicit 'show me the workspace' intents from the agent (`workspace_show`, `workspace_create`). It is harmful for tools whose pane swap is incidental to their real job.

## Current routing

`workspace_show` and `workspace_create` return `open`. They set the workspace target, open the workspace tool and surface the Canvas tab on mobile.

`workspace_write_file` returns `notify`. It never opens, re-expands, moves or switches the panel. If the panel is closed, the UI remembers the containing folder so the operator's next manual open lands in a useful place. The desktop panel tab gives one short compositor-only flash, coalescing a burst of writes into one unobtrusive signal. If a matching file preview is already open, it refreshes in place instead.

The `workspace.files.updated` event remains authoritative for live content refresh in `WorkspaceExplorer`, `FilePreviewPane`, `FlowdownPane` and URL previews. The tool completion is a routing hint, not the refresh mechanism.

## When you add a new workspace-adjacent tool

Before adding a tool to `WORKSPACE_TOOL_PANEL_INTENTS`, ask:

1. **Is showing the panel the tool's actual purpose?** For `workspace_show` and `workspace_create`, classify it as `open`.
2. **Is showing the panel incidental to the tool's real job?** For a write, classify it as `notify` or ignore it. Never make an incidental side effect an open request.
3. **Does the current pane already refresh from a domain event?** If so, do not add another refresh or pane swap. Let the live content update in place.

## Related

- [Flowdown visualiser right-panel](flowdown-visualiser-right-panel.md): sibling decision, same pane contract
- [Flowdown live refresh](flowdown-live-refresh.md): how in-place refresh works
- [Workspace plugin gotchas](../problems/workspace-plugin-gotchas.md): `workspace_write_file` event-emit history

## History

- 2026-07-30: Replaced the partial active-pane guard with explicit `open` versus `notify` routing. File writes no longer open a closed panel and now give the closed desktop toggle one brief activity flash.
- 2026-04-11: Created after `workspace_write_file` hijacked Flowdown pane, commit `f13f11e`.
