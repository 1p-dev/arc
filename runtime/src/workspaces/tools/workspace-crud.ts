/**
 * `workspaces/tools.ts`, split by responsibility (chunk 08). Bodies are
 * verbatim from the module that moved; `tools.ts` re-exports these so no
 * consumer and no seam entry changed.
 */

import {
  jsonToolResult as ok,
  toolErrorResult as err,
  toolRefusalResult as refuse,
} from "../../agents/tools/registry/tool-result.js";
import { CALL_CONFIRM_PROPERTIES } from "../../agents/tools/registry/tool-schemas.js";
import { listProjectsForEntity } from "../../projects/store.js";
import {
  listAccessibleWorkspaces,
  requireWorkspaceAccess,
  resolveWorkspaceCallerProjectId,
  workspaceAccessRefusal,
  type WorkspaceCallerContext,
} from "../access.js";
import { confirmWorkspaceFoldIndexDeletion, WorkspaceDeleteConfirmError } from "../fold-project-removal.js";
import { workspaceDelete, workspaceUpdate } from "../manager.js";
import { isWorkspaceRootMissing } from "../root-folder.js";
import { confirmAnswerOf, withCallConfirm } from "./call-confirm.js";

// ---------------------------------------------------------------------------
// workspace_list — list all workspaces
// ---------------------------------------------------------------------------

function workspaceProjects(workspaceId: string, kind: string | undefined, context: WorkspaceCallerContext) {
  if (kind === "agent") {
    return [];
  }
  const currentProjectId = resolveWorkspaceCallerProjectId(context);
  return listProjectsForEntity("workspace", workspaceId).map((project) => ({
    id: project.id,
    name: project.name,
    isCurrent: project.id === currentProjectId,
    isDefaultWorkspace: project.defaultWorkspaceId === workspaceId,
  }));
}

/** Present only when the root folder is gone, so an agent does not pick a workspace whose files are not there. */
async function missingFolderField(localPath: string): Promise<{ folderMissing?: true }> {
  return (await isWorkspaceRootMissing(localPath)) ? { folderMissing: true } : {};
}

export function createWorkspaceListTool(context: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_list",
    label: "List Workspaces",
    description:
      "List accessible Workspaces, including agent ownership and Project membership. Project-owned files such as flows belong in the current Project's default Workspace, identified by projects[].isCurrent and projects[].isDefaultWorkspace. Agent Workspaces (kind: agent) are private owner work areas, not Project file destinations. folderMissing: true marks a Workspace whose folder is gone from disk: do not write to it, tell the operator.",
    parameters: {},
    async execute() {
      try {
        const all = await listAccessibleWorkspaces(context);
        const summary = await Promise.all(
          all.map(async ({ workspace: ws, access }) => ({
            id: ws.id,
            name: ws.name,
            slug: ws.slug,
            localPath: ws.localPath,
            ...(await missingFolderField(ws.localPath)),
            isDefault: ws.isDefault,
            agentId: ws.agentId || undefined,
            kind: ws.kind || "workspace",
            description: ws.description || undefined,
            access: access.manage ? "manage" : "use",
            projects: workspaceProjects(ws.id, ws.kind, context),
          })),
        );
        return ok(summary);
      } catch (error) {
        return err("workspace_list_failed", (error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// workspace_get — get a single workspace by ID
// ---------------------------------------------------------------------------

export function createWorkspaceGetTool(baseContext: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_get",
    label: "Get Workspace",
    description:
      "Get details of one Workspace by ID, including agent ownership and Project membership. folderMissing: true means its folder is gone from disk.",
    parameters: {
      type: "object",
      required: ["workspaceId"],
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
        ...CALL_CONFIRM_PROPERTIES,
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const context = withCallConfirm(baseContext, "workspace_get", params);
      const { workspaceId } = params as { workspaceId: string };
      try {
        const { workspace: ws, access } = await requireWorkspaceAccess(workspaceId, context, "use");
        return ok({
          id: ws.id,
          name: ws.name,
          slug: ws.slug,
          localPath: ws.localPath,
          ...(await missingFolderField(ws.localPath)),
          isDefault: ws.isDefault,
          agentId: ws.agentId || undefined,
          kind: ws.kind || "workspace",
          description: ws.description || undefined,
          access: access.manage ? "manage" : "use",
          projects: workspaceProjects(ws.id, ws.kind, context),
        });
      } catch (error) {
        const confirmAnswer = confirmAnswerOf(error);
        if (confirmAnswer) {
          return confirmAnswer;
        }
        const accessRefusal = workspaceAccessRefusal(error);
        if (accessRefusal) {
          return refuse(accessRefusal.code, accessRefusal.message);
        }
        return err("workspace_get_failed", (error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// workspace_delete — delete a workspace
// ---------------------------------------------------------------------------

export function createWorkspaceDeleteTool(context: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_delete",
    label: "Delete Workspace",
    description:
      "Delete a workspace by ID. Does not remove files from disk. Its Fold index, when it has one, is deleted too; the answer says so when it was not.",
    parameters: {
      type: "object",
      required: ["workspaceId"],
      properties: {
        workspaceId: { type: "string", description: "Workspace ID to delete" },
        ...CALL_CONFIRM_PROPERTIES,
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const { workspaceId } = params as { workspaceId: string };
      try {
        const { workspace } = await requireWorkspaceAccess(workspaceId, context, "manage");
        const confirmed: { record?: () => void } = {};
        const result = await workspaceDelete(workspace.id, {
          beforeDeleteFoldIndex: (target) => {
            confirmed.record =
              confirmWorkspaceFoldIndexDeletion({
                workspaceId: target.id,
                workspaceName: target.name,
                foldProjectId: target.foldProjectId,
                params,
                sessionKey: context.sessionKey,
                runId: context.runId,
              }) ?? undefined;
          },
        });
        confirmed.record?.();
        const { foldProject } = result;
        return ok({
          deleted: true,
          id: result.id,
          ...(foldProject ? { foldProject } : {}),
          message:
            foldProject?.outcome === "failed"
              ? "Workspace deleted, but its Fold index was not confirmed removed, so what was indexed may still be stored there. Tell the operator."
              : "Workspace deleted.",
        });
      } catch (error) {
        if (error instanceof WorkspaceDeleteConfirmError) {
          return refuse(error.code, error.message);
        }
        const accessRefusal = workspaceAccessRefusal(error);
        if (accessRefusal) {
          return refuse(accessRefusal.code, accessRefusal.message);
        }
        return err("workspace_delete_failed", (error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// workspace_update — update workspace name/description
// ---------------------------------------------------------------------------

export function createWorkspaceUpdateTool(context: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_update",
    label: "Update Workspace",
    description: "Update a workspace's name or description by ID.",
    parameters: {
      type: "object",
      required: ["workspaceId"],
      properties: {
        workspaceId: { type: "string", description: "Workspace ID to update" },
        name: { type: "string", description: "New workspace name" },
        description: { type: "string", description: "New workspace description" },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const { workspaceId, name, description } = params as { workspaceId: string; name?: string; description?: string };
      try {
        const { workspace } = await requireWorkspaceAccess(workspaceId, context, "manage");
        const ws = await workspaceUpdate(workspace.id, { name, description });
        return ok({ id: ws.id, name: ws.name, description: ws.description, message: "Workspace updated." });
      } catch (error) {
        const accessRefusal = workspaceAccessRefusal(error);
        if (accessRefusal) {
          return refuse(accessRefusal.code, accessRefusal.message);
        }
        return err("workspace_update_failed", (error as Error).message);
      }
    },
  };
}
