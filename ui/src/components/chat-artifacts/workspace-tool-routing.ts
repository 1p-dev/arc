/**
 * What a workspace tool's live event does to the chat's right side. Only a
 * write is left: it refreshes nothing by itself (a file tab live-reloads from
 * the workspace's own events) and, with nothing open, remembers the folder and
 * nudges the panel toggle. Showing a workspace is the `panels` tool now
 * (private-repo/1p/plans/panels/), which reaches the page as runtime state, not an event.
 */
export type WorkspaceToolPanelIntent = "notify";

const WORKSPACE_TOOL_PANEL_INTENTS = new Map<string, WorkspaceToolPanelIntent>([["workspace_write_file", "notify"]]);

export function getWorkspaceToolPanelIntent(toolName: string): WorkspaceToolPanelIntent | null {
  return WORKSPACE_TOOL_PANEL_INTENTS.get(toolName) ?? null;
}
