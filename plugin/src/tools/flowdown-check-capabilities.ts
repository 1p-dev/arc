import nodePath from "node:path";
import nodeFs from "node:fs";
import { parseFlow } from "../../../flowdown/lib/parser.js";
import { checkCapabilities } from "../../../flowdown/lib/capabilities.js";
import { resolveAgentFlowPath, resolveFlowPath } from "./flowdown-lint.js";
import type { WorkspaceCallerContext } from "../workspace-access.js";

export const FlowdownCheckCapabilitiesInput = {
  type: "object",
  required: ["path"],
  properties: {
    path: {
      type: "string",
      description:
        "Path to a FLOW.md file (V2 layout: `flows/<name>/FLOW.md`). Relative to the workspace root unless absolute.",
    },
    workspaceId: {
      type: "string",
      description: "Optional Workspace id or slug. Relative paths resolve inside it and its project access is enforced.",
    },
    available: {
      type: "array",
      items: { type: "string" },
      description:
        "List of capability identifiers available in this environment, e.g. " +
        '["skill:send-email","tool:crm","channel:operator"]. ' +
        "Bare names (without kind prefix) also match.",
    },
  },
};

/**
 * Tool factory for flowdown_check_capabilities.
 *
 * Takes a flow file and a list of available capability IDs, returns a JSON
 * report showing which declared and implicit requirements are available.
 */
export function createFlowdownCheckCapabilitiesTool(
  workspaceDir: string,
  callerContext: WorkspaceCallerContext = {},
) {
  return {
    name: "flowdown_check_capabilities",
    label: "Flowdown Check Capabilities",
    description:
      "Verify a Flowdown flow's required tools and skills are " +
      "available. Reads the ## Requires section and also derives implicit " +
      "needs from RUN SKILL, ASK OPERATOR, and RUN JOB keywords. Returns a " +
      "JSON report indicating which capabilities are missing.",
    parameters: FlowdownCheckCapabilitiesInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const rawPath = params.path as string;
      if (!rawPath) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "missing_path" }) }] };
      }

      let resolved: string;
      try {
        resolved = (await resolveAgentFlowPath({
          rawPath,
          workspaceId: typeof params.workspaceId === "string" ? params.workspaceId : undefined,
          workspaceDir,
          context: callerContext,
        })).resolved;
      } catch (error) {
        return { content: [{ type: "text", text: JSON.stringify({
          error: "workspace_access_failed",
          message: (error as Error).message,
        }) }] };
      }
      if (!nodeFs.existsSync(resolved)) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `No flow file at "${rawPath}"` }) }] };
      }

      const available = Array.isArray(params.available) ? (params.available as string[]) : [];

      const content = nodeFs.readFileSync(resolved, "utf-8");
      const flow = parseFlow(content, nodePath.basename(resolved));
      const report = checkCapabilities(flow, available);

      return { content: [{ type: "text", text: JSON.stringify(report, null, 2) }] };
    },
  };
}

/**
 * Gateway method handler for flowdown.checkCapabilities -- called by the UI.
 * Accepts either an absolute path or a workspace-relative path plus
 * workspaceId. Tolerant of accidentally double-joined paths via the
 * shared resolveFlowPath helper.
 */
export async function handleFlowdownCheckCapabilities({ params, respond }: any) {
  const rawPath = params?.path as string | undefined;
  const workspaceId = params?.workspaceId as string | undefined;
  if (!rawPath) return respond(false, { error: "missing_path" });

  const resolved = await resolveFlowPath(rawPath, workspaceId);
  if (!nodeFs.existsSync(resolved)) {
    return respond(false, { error: "not_found", message: `No flow file at "${resolved}"` });
  }

  const available = Array.isArray(params.available) ? (params.available as string[]) : [];

  const content = nodeFs.readFileSync(resolved, "utf-8");
  const flow = parseFlow(content, nodePath.basename(resolved));
  const report = checkCapabilities(flow, available);

  respond(true, report);
}
