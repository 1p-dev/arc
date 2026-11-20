import nodeFs from "node:fs";
import nodePath from "node:path";
import { vendorRuntimeIntoFlow } from "../../../flowdown/runtime/artifact-runner.js";
import type { WorkspaceCallerContext } from "../../../workspaces/access.js";
import { asFlowPathAccessError, resolveAgentFlowPath } from "./flowdown-lint.js";

export const FlowdownPrepareLocalTestsInput = {
  type: "object",
  required: ["flowPath"],
  properties: {
    flowPath: {
      type: "string",
      description: "Path to a flow directory or its FLOW.md.",
    },
    workspaceId: {
      type: "string",
      description: "Optional Workspace id or slug for path resolution and access enforcement.",
    },
  },
};

export function createFlowdownPrepareLocalTestsTool(workspaceDir: string, context: WorkspaceCallerContext = {}) {
  return {
    name: "flowdown_prepare_local_tests",
    label: "Flowdown Prepare Local Tests",
    description:
      "Replace a flow directory's local flowdown-runtime with the gateway's current shipped runtime before local business and scenario tests. " +
      "This prevents an older pinned test harness from making a correct artifact look broken. Run once before the first local test command.",
    parameters: FlowdownPrepareLocalTestsInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const rawPath = typeof params.flowPath === "string" ? params.flowPath.trim() : "";
      const workspaceId = typeof params.workspaceId === "string" ? params.workspaceId.trim() : undefined;
      if (!rawPath) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "missing_flowPath", prepared: false }) }],
        };
      }

      let resolved: string;
      let workspaceRoot: string;
      try {
        ({ resolved, workspaceRoot } = await resolveAgentFlowPath({
          rawPath,
          workspaceId,
          workspaceDir,
          context,
        }));
      } catch (error) {
        // `error` is the code slot here -- every other refusal in this tool puts
        // a snake_case code in it -- so the sentence gets a field of its own
        // rather than displacing the code. Before this, a workspace refusal put
        // its whole message where the codes live, and a caller branching on
        // `error` saw prose.
        const refusal = asFlowPathAccessError(error);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: refusal.code,
                message: refusal.message,
                prepared: false,
              }),
            },
          ],
        };
      }

      let flowDir = resolved;
      try {
        const stat = nodeFs.statSync(resolved);
        if (stat.isFile()) {
          if (nodePath.basename(resolved) !== "FLOW.md") {
            throw new Error("flow_path_must_reference_FLOW_md_or_its_directory");
          }
          flowDir = nodePath.dirname(resolved);
        }
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: error instanceof Error ? error.message : "flow_path_not_found",
                prepared: false,
                path: resolved,
              }),
            },
          ],
        };
      }

      if (!nodeFs.existsSync(nodePath.join(flowDir, "FLOW.md"))) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "flow_path_must_reference_FLOW_md_or_its_directory",
                prepared: false,
                path: resolved,
              }),
            },
          ],
        };
      }

      const { runtimeVersion } = await vendorRuntimeIntoFlow(flowDir, workspaceRoot);
      const prepared = runtimeVersion !== null;
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                prepared,
                flowDir,
                runtimeVersion,
                runtimePath: prepared ? nodePath.join(flowDir, "node_modules", "flowdown-runtime") : null,
                error: prepared ? null : "current_flowdown_runtime_unavailable",
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  };
}
