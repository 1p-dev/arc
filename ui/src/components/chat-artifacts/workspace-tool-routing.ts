export type WorkspaceToolPanelIntent = "open" | "notify";

const WORKSPACE_TOOL_PANEL_INTENTS = new Map<string, WorkspaceToolPanelIntent>([
  ["workspace_create", "open"],
  ["workspace_show", "open"],
  ["workspace_write_file", "notify"],
]);

export function getWorkspaceToolPanelIntent(toolName: string): WorkspaceToolPanelIntent | null {
  return WORKSPACE_TOOL_PANEL_INTENTS.get(toolName) ?? null;
}
