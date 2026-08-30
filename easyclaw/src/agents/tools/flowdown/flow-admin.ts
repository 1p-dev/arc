/**
 * Flow administration tools for agents.
 *
 * Flowdown v2 keeps FLOW.md as readable source and runs compiled artifacts.
 * The old interpreter trigger runner is not registered here.
 */

import { listFlows, type FlowSummary } from "../../../flowdown/list.js";
import {
  listAccessibleWorkspaces,
  requireWorkspaceAccess,
  type WorkspaceCallerContext,
} from "../../../workspaces/access.js";

export const ListFlowsInput = {
  type: "object",
  properties: {
    workspaceId: {
      type: "string",
      description: "Optional: restrict to one workspace id. Omit to see every workspace.",
    },
  },
};

export function createListFlowsTool(context: WorkspaceCallerContext = {}) {
  return {
    name: "list_flows",
    label: "List flows",
    description:
      "Enumerate Flowdown source files across workspaces. Read-only. Flow execution uses the v2 compile/accept/run lifecycle.",
    parameters: ListFlowsInput,
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const requestedWorkspaceId =
          typeof params.workspaceId === "string"
            ? params.workspaceId.trim() || undefined
            : undefined;
        const resolvedWorkspaceId = requestedWorkspaceId
          ? (await requireWorkspaceAccess(requestedWorkspaceId, context, "use")).workspace.id
          : undefined;
        const allowedWorkspaceIds = resolvedWorkspaceId
          ? new Set([resolvedWorkspaceId])
          : new Set((await listAccessibleWorkspaces(context)).map(({ workspace }) => workspace.id));
        const flows = (
          await listFlows({
            workspaceId: resolvedWorkspaceId,
          })
        ).filter((flow) => allowedWorkspaceIds.has(flow.workspaceId));
        return ok({ count: flows.length, flows: flows.map(slim) });
      } catch (e) {
        return err("list_failed", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

function slim(f: FlowSummary) {
  return {
    name: f.name,
    description: f.description,
    path: f.path,
    workspaceId: f.workspaceId,
    workspaceName: f.workspaceName,
    stepCount: f.stepCount,
    declaredTriggerCount: f.unregisteredTriggerCount,
    ...(f.parseError ? { parseError: f.parseError } : {}),
  };
}

function ok(data: Record<string, unknown>) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function err(code: string, message: string) {
  return { content: [{ type: "text", text: JSON.stringify({ error: code, message }) }] };
}
