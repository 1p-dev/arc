import type { AnyAgentTool } from "../agents/tools/common.js";
import { createEngramContextSearchTool } from "./context-search-tool.js";
import {
  createEngramSleepCheckpointTool,
  createEngramSleepCompleteTool,
  type NativeEngramToolContext,
} from "./control-tools.js";
import {
  createEngramWorkspaceCreateDirectoryTool,
  createEngramWorkspaceDeleteDirectoryTool,
  createEngramWorkspaceDeleteFileTool,
  createEngramWorkspaceEditFileTool,
  createEngramWorkspaceListFilesTool,
  createEngramWorkspaceMoveFileTool,
  createEngramWorkspaceReadFileTool,
  createEngramWorkspaceSearchTool,
  createEngramWorkspaceWriteFileTool,
} from "./workspace-tools.js";

/** The reserved Engram agent receives this native, closed tool surface. No
 * plugin, dynamically loaded, MCP, LSP or client tool participates. */
export function createNativeEngramTools(context: NativeEngramToolContext): AnyAgentTool[] {
  return [
    createEngramContextSearchTool(context),
    createEngramWorkspaceListFilesTool(context),
    createEngramWorkspaceSearchTool(context),
    createEngramWorkspaceReadFileTool(context),
    createEngramWorkspaceWriteFileTool(context),
    createEngramWorkspaceEditFileTool(context),
    createEngramWorkspaceMoveFileTool(context),
    createEngramWorkspaceDeleteFileTool(context),
    createEngramWorkspaceCreateDirectoryTool(context),
    createEngramWorkspaceDeleteDirectoryTool(context),
    createEngramSleepCheckpointTool(context),
    createEngramSleepCompleteTool(context),
  ];
}
