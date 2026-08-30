/**
 * The workspace agent tools: the entry point.
 *
 * The module that moved out of the plugin was 1,228 lines carrying four
 * unrelated jobs, so it was split by responsibility (operator ruling
 * 2026-08-30). Bodies are verbatim; this file re-exports the pieces so that no
 * consumer, and no entry on `easy/plugin-sdk/easy-workspaces`, changed:
 *
 *   tools/shared.ts          the access resolver, the per-file lock and its key,
 *                            and the Flowdown plan-lock message
 *   tools/workspace-crud.ts  workspace_list / get / delete / update
 *   tools/files.ts           the seven file tools, which are the only consumers
 *                            of the lock
 *   tools/panes.ts           workspace_show and workspace_preview, the two that
 *                            return a UI action rather than touching a file
 *
 * `panel_command` and `preview_url` are NOT here: chunk 14 owns them now, at
 * `agents/tools/{panel-command,preview-url}.ts` behind `easy-panel-tools`.
 *
 * `withWorkspaceFileLocks` and `lockKeyFor` are re-exported for their own tests
 * and stay off the seam; the parity test asserts their absence.
 */

export {
  createWorkspaceDeleteTool,
  createWorkspaceGetTool,
  createWorkspaceListTool,
  createWorkspaceUpdateTool,
} from "./tools/workspace-crud.js";
export {
  createWorkspaceDeleteFileTool,
  createWorkspaceEditFileTool,
  createWorkspaceListFilesTool,
  createWorkspaceMoveFileTool,
  createWorkspaceReadFileTool,
  createWorkspaceSearchTool,
  createWorkspaceWriteFileTool,
} from "./tools/files.js";
export { createWorkspacePreviewTool, createWorkspaceShowTool } from "./tools/panes.js";
export { lockKeyFor, withWorkspaceFileLocks } from "./tools/shared.js";
