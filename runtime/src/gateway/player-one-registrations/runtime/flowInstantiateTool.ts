// Agent tool: flow_instantiate.
//
// Fork a built flow to a new name with binding overrides — the variant is a
// first-class flow (its own dir, own build, own scenarios), the source is
// untouched. See `runFlowInstantiate` in flowRuntimeGateway.ts for the contract.

import { readRunTurnOrigin } from "../../../agents/turn-origin.js";
import { maskFlowBuildForResponse } from "../../../flowdown/runtime/artifact-response-mask.js";
import { isFileNotUtf8Error } from "../../../infra/utf8-text-edit.js";
import { runFlowInstantiate } from "../flowRuntimeGateway.js";

type ToolResult = { status: "ok"; [k: string]: unknown } | { status: "error"; error: string; message: string };

function ok(data: Record<string, unknown> = {}): ToolResult {
  return { status: "ok", ...data };
}
function err(code: string, message: string): ToolResult {
  return { status: "error", error: code, message };
}

/** `runId`: the run this tool set serves, whose origin the new build records as its maker's (`flowdown/builds/maker-origin.ts`). */
export function createFlowInstantiateTool(
  runId?: string,
  sessionKey?: string,
  agentId?: string,
  caller?: { sandboxed?: boolean; passthrough?: boolean },
) {
  return {
    name: "flow_instantiate",
    label: "Instantiate Flow Variant",
    description:
      "Create a VARIANT of an existing built flow with different bindings — copies the source's built " +
      "directory under a new name, applies your overrides, and re-accepts the build (seconds; no compile " +
      "LLM). The source flow is UNCHANGED — variants are immutable forks, not mutations. Each variant is " +
      "its own first-class flow with its own name, own dir, own build row, own scenarios, and its own " +
      "REVIEW.md / TESTING.md (inherited from the source with an 'Inherited from <source>, judge what " +
      "applies and prune' preamble — the LLM that next touches them triages). " +
      "Use when you want a new flow that BEHAVES like the source but with different config (e.g. a sales " +
      "calendar like the marketing one, different list + threshold). Use `flow_patch` instead when you " +
      "want to UPDATE the source's config in place. " +
      "Params: `workspaceId`, `sourceFlowName`, `newFlowName` (kebab-case slug), optional `bindings` " +
      "(map of overrides to merge into the variant's bindings.json), optional `note` (recorded in the " +
      "variant's REVIEW.md alongside the auto-generated 'instantiated from X' provenance line). " +
      "Returns `{flowName, flowPath, flowDir, build, acceptance, inheritedFiles, overridesApplied}`. " +
      "The same build gate applies — if your overrides point at a missing roster or data file the " +
      "grounded-acceptance gate will reject, like any other build. Works for all three shapes " +
      "(state-machine, agent, llm-stepped); state-machine variants run the full validator suite, " +
      "agent + llm-stepped variants ride the source's backbone and re-accept via the smoke alone.",
    parameters: {
      type: "object",
      required: ["workspaceId", "sourceFlowName", "newFlowName"],
      properties: {
        workspaceId: { type: "string", description: "Target workspace id (or slug like 'main')." },
        sourceFlowName: { type: "string", description: "Name of the existing built flow to fork from." },
        newFlowName: {
          type: "string",
          description:
            "Name for the variant (kebab-case slug — letters, digits, dot, dash, underscore). " +
            "Becomes both the directory name and the flow registry key.",
        },
        bindings: {
          type: "object",
          description:
            "Optional bindings overrides to merge into the variant's bindings.json (e.g. " +
            '{"salesListId": "list_sales", "sensitiveThreshold": 5000}). Keys not present in the ' +
            "source's bindings are added; keys present are overwritten. Pass {} or omit for an exact fork.",
        },
        note: {
          type: "string",
          description:
            "Optional plain-English note about WHY this variant was made (a sentence). Recorded in the " +
            "variant's REVIEW.md alongside the auto-generated 'instantiated from <source>' line.",
        },
        smokeTimeoutMs: { type: "number", description: "Re-accept smoke timeout in ms (clamped by the runtime)." },
      },
    },
    async execute(_id: string, params: Record<string, unknown>): Promise<ToolResult> {
      const ws = typeof params.workspaceId === "string" ? params.workspaceId : "";
      const sourceFlowName = typeof params.sourceFlowName === "string" ? params.sourceFlowName : "";
      const newFlowName = typeof params.newFlowName === "string" ? params.newFlowName : "";
      if (ws.length < 2 || sourceFlowName.length < 2 || newFlowName.length < 2) {
        return err("missing_field", "workspaceId, sourceFlowName and newFlowName are required.");
      }
      const bindings =
        params.bindings && typeof params.bindings === "object" && !Array.isArray(params.bindings)
          ? (params.bindings as Record<string, unknown>)
          : undefined;
      try {
        const result = await runFlowInstantiate({
          patchingTurn: readRunTurnOrigin(runId),
          workspaceId: ws,
          sourceFlowName,
          newFlowName,
          bindings,
          note: typeof params.note === "string" ? params.note : undefined,
          smokeTimeoutMs: typeof params.smokeTimeoutMs === "number" ? params.smokeTimeoutMs : undefined,
          requesterAgentId: agentId,
          sessionKey,
          sandboxed: caller?.sandboxed,
          passthrough: caller?.passthrough,
        });
        return ok({
          flowName: result.flowName,
          flowPath: result.flowPath,
          flowDir: result.flowDir,
          build: maskFlowBuildForResponse(result.build),
          acceptance: result.acceptance,
          inheritedFiles: result.inheritedFiles,
          overridesApplied: result.overridesApplied,
          message:
            `Instantiated variant "${result.flowName}" from "${sourceFlowName}" ` +
            `(${result.overridesApplied.length} override(s) applied; ` +
            `inherited ${result.inheritedFiles.length ? result.inheritedFiles.join(" + ") : "no review/testing files"}). ` +
            "The source flow is unchanged.",
        });
      } catch (e) {
        return err(isFileNotUtf8Error(e) ? "file_not_utf8" : "flow_instantiate_failed", (e as Error).message);
      }
    },
  };
}
