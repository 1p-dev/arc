/**
 * The workspace agent tools: the entry point.
 *
 * The module that moved out of the plugin was 1,228 lines carrying four
 * unrelated jobs, so it was split by responsibility (operator ruling
 * 2026-08-30). Bodies are verbatim; this file re-exports the pieces so that no
 * consumer, and no entry on `player-one/plugin-sdk/player-one-workspaces`, changed:
 *
 *   tools/shared.ts          the access resolver, the per-file lock and its key,
 *                            and the Flowdown plan-lock message
 *   tools/workspace-crud.ts  workspace_list / get / delete / update
 *   tools/files.ts           the seven file tools, which are the only consumers
 *                            of the lock
 *
 * Showing a file or folder to the person is the `panels` tool
 * (`agents/tools/panels.ts`, private-repo/1p/plans/panels/), which replaced workspace_show,
 * workspace_preview and preview_url; `panel_command` lives beside it.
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
export { lockKeyFor, withWorkspaceFileLocks } from "./tools/shared.js";
