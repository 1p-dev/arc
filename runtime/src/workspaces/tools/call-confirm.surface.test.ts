import { describe, expect, it } from "vitest";
import { execSchema } from "../../agents/bash-tools.exec-runtime.js";
import {
  WorkspaceDeleteFileInput,
  WorkspaceEditFileInput,
  WorkspaceListFilesInput,
  WorkspaceMoveFileInput,
  WorkspaceReadFileInput,
  WorkspaceSearchInput,
  WorkspaceWriteFileInput,
} from "../../agents/tools/registry/tool-schemas.js";
import { createWorkspaceDeleteTool, createWorkspaceGetTool } from "./workspace-crud.js";

/**
 * Nothing about the confirm step is described on the tool surface (Frank, 26 Nov 2026 20:14: "it doesnt need to be
 * described on the tool surface, the agent will find out when it's needed how to use it right?"). Each round-1 tool
 * only takes the two fields, in a few words; the confirm-required reply says the rest (A-1126-37).
 */

const SCHEMAS = {
  workspace_list_files: WorkspaceListFilesInput,
  workspace_read_file: WorkspaceReadFileInput,
  workspace_write_file: WorkspaceWriteFileInput,
  workspace_edit_file: WorkspaceEditFileInput,
  workspace_move_file: WorkspaceMoveFileInput,
  workspace_delete_file: WorkspaceDeleteFileInput,
  workspace_search: WorkspaceSearchInput,
  workspace_get: createWorkspaceGetTool().parameters,
  workspace_delete: createWorkspaceDeleteTool().parameters,
} as const;

describe("the confirm step on the tool surface", () => {
  it.each(Object.entries(SCHEMAS))("%s takes confirm and reason", (_name, schema) => {
    const properties = (schema as { properties: Record<string, { type: string }> }).properties;
    expect(properties.confirm?.type).toBe("string");
    expect(properties.reason?.type).toBe("string");
  });

  it.each(Object.entries(SCHEMAS))("%s says nothing of the step beyond a few words", (_name, schema) => {
    const properties = (schema as { properties: Record<string, { description?: string }> }).properties;
    expect(properties.reason?.description).toBe("Why, in one line.");
    if (_name !== "workspace_delete_file") {
      expect(properties.confirm?.description).toBe("Token from a confirm-required reply.");
    }
    expect(JSON.stringify(schema)).not.toMatch(/another project|confirm_required|one-time|re-send|send the same/i);
  });

  it("exec's own confirm and reason say only a few words too", () => {
    const properties = execSchema.properties as Record<string, { description?: string }>;
    expect(properties.confirm.description).toBe("Token from a confirm-required reply.");
    expect(properties.reason.description).toBe("Why, in one line.");
  });
});
