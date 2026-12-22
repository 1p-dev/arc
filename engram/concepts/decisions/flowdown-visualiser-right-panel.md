---
created: 2026-04-10
updated: 2026-04-10
---

# Flowdown visualiser: right-panel tool, not artifact

## Decision

The Flowdown graph visualiser is a right-panel tool widget cloned from the `url-preview` shape. It is not an artifact and does not render inline in chat bubbles.

## Rationale

`ChatArtifactWorkspace` already hosts a two-column resizable layout with a `RightPanel` that mounts tools (`artifact`, `workspace`, `preview`, `url-preview`). Wide mode, sidebar collapse, and the `transformUserMessage` side-channel are all wired. Cloning `url-preview` (which defaults to wide) was effectively a one-liner compared to building a parallel layout for an artifact bubble.

This is the single biggest architectural lever in the whole visualiser build -- every downstream simplification flows from it:

- Live refresh reuses `useOrchestrationEvents` plumbing already in the right panel.
- Silent LLM context reuses the existing `extraSystemPrompt` rider in `transformUserMessage`.
- Wide-mode / sidebar-collapse are free.
- The `panel_command` LLM tool can dispatch via `handleToolComplete` without a new plugin channel.

## Implementation

Key integration points in [ChatArtifactWorkspace.tsx](../../../ui/src/components/chat-artifacts/ChatArtifactWorkspace.tsx):

- `isPreviewActive` widened to include `"flowdown"` tool.
- `transformUserMessage` extended to append flow viewer state when `state.mode === "active" && state.tool === "flowdown"`.
- `handleToolComplete` handles both `panel_command` (LLM UI dispatch) and `workspace_preview` auto-routing for `.flow.md` paths.

[RightPanelContext.tsx](../../../ui/src/components/right-panel/RightPanelContext.tsx) adds:

- `"flowdown"` tool
- `FlowdownTarget { stack }` shape for sub-flow stacking
- `openFlowdown / pushFlowdownSubflow / popFlowdownSubflow / setFlowdownSelectedStep / setFlowdownFlowName`
- Popping past root closes the pane.

[RightPanel.tsx](../../../ui/src/components/right-panel/RightPanel.tsx) mounts the new `FlowdownPane` alongside `url-preview`.

## Auto-routing

When the LLM calls the existing `workspace_preview` tool with a `.flow.md` path, `handleToolComplete` sniffs the extension and calls `openFlowdown()` instead of `openPreview()`. Zero plugin changes needed -- the LLM uses one tool, the UI picks the renderer.

## Rejected alternatives

- **Artifact bubble:** would need a parallel layout host, own resize, own wide-mode support. Too much plumbing for a feature that already fits the existing pane contract.
- **New panel type from scratch:** `url-preview` was already wide-default, already supported `TransformUserMessage` integration. Cloning was cheaper than inventing.

## Related

- [Live refresh via orchestration events](flowdown-live-refresh.md)
- [Silent LLM context channel](flowdown-silent-llm-context.md)
- [panel_command tool and bus](../tools/panel-command.md)
- [Flowdown project](../projects/flowdown.md)
