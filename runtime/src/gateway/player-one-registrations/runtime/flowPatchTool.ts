// Agent tool: flow_patch.
//
// The cheap-patch path for the review loop. Most corrections a user makes while
// testing a flow are CONFIG-level (a list remap, a threshold, the reminder tone,
// a timeout, a data-source path) — values the compiled artifact already reads
// from bindings.json. Such a correction needs NO recompile: this tool edits
// bindings.json and re-accepts the existing artifact in seconds, instead of the
// ~30-minute from-scratch compile. It records the correction in the flow's
// REVIEW.md so it is durable across any later recompile.
//
// Use this for "change X to Y" corrections during the testing phase. If a key
// isn't in the flow's bindings schema (i.e. the correction needs a code change),
// the tool rejects it and you fall back to the normal recompile.
//
// See private-repo/1p/plans/flow-review/PLAN.md (cheap patch) +
// plugin/src/flowRuntimeGateway.ts (runFlowPatchConfig).

import { readRunTurnOrigin } from "../../../agents/turn-origin.js";
import { maskFlowBuildForResponse } from "../../../flowdown/runtime/artifact-response-mask.js";
import { isFileNotUtf8Error } from "../../../infra/utf8-text-edit.js";
import { runFlowPatchConfig } from "../flowRuntimeGateway.js";

type ToolResult = { status: "ok"; [k: string]: unknown } | { status: "error"; error: string; message: string };

function ok(data: Record<string, unknown> = {}): ToolResult {
  return { status: "ok", ...data };
}

function err(code: string, message: string): ToolResult {
  return { status: "error", error: code, message };
}

/** `runId`: the run this tool set serves, whose origin the new build records as its maker's (`flowdown/builds/maker-origin.ts`). */
export function createFlowPatchTool(runId?: string) {
  return {
    name: "flow_patch",
    label: "Patch Flow Config",
    description:
      "Cheap config patch for the review loop: change one or more bindings values (a list id, a threshold, " +
      "the message tone, a timeout, a data-source path) and re-accept the EXISTING artifact in seconds — no " +
      "recompile. Records the correction in the flow's REVIEW.md. Use for 'change X to Y' corrections while " +
      "testing. Pass `workspaceId`, `flowName`, `set` (the bindings keys to change), and an optional `note` " +
      "(the plain-English correction, stored in REVIEW.md). If a key is not in the flow's bindings schema the " +
      "correction needs a code change — the tool rejects it and you should recompile instead. Returns " +
      "{patched, build, acceptance}.",
    parameters: {
      type: "object",
      required: ["workspaceId", "flowName", "set"],
      properties: {
        workspaceId: { type: "string", description: "Target workspace id (or slug like 'main')." },
        flowName: { type: "string", description: "Flow name (matches the directory under flows/)." },
        set: {
          type: "object",
          description:
            'Map of bindings keys to new values, e.g. {"sensitiveThreshold": 500, "financeListId": "finance"}. ' +
            "Only keys declared in the flow's bindings schema are accepted.",
        },
        note: {
          type: "string",
          description:
            "The plain-English correction, recorded in REVIEW.md for durability (e.g. 'Lower the sensitive-account threshold to 500').",
        },
        smokeTimeoutMs: { type: "number", description: "Re-accept smoke timeout in ms (clamped by the runtime)." },
      },
    },
    async execute(_id: string, params: Record<string, unknown>): Promise<ToolResult> {
      const ws = typeof params.workspaceId === "string" ? params.workspaceId : "";
      const flowName = typeof params.flowName === "string" ? params.flowName : "";
      const set = params.set;
      if (ws.length < 2 || flowName.length < 2) {
        return err("missing_field", "workspaceId and flowName are required.");
      }
      if (!set || typeof set !== "object" || Array.isArray(set) || Object.keys(set).length === 0) {
        return err("missing_field", "`set` must be a non-empty object of bindings keys to change.");
      }
      try {
        const result = await runFlowPatchConfig({
          patchingTurn: readRunTurnOrigin(runId),
          workspaceId: ws,
          flowName,
          set: set as Record<string, unknown>,
          note: typeof params.note === "string" ? params.note : undefined,
          smokeTimeoutMs: typeof params.smokeTimeoutMs === "number" ? params.smokeTimeoutMs : undefined,
        });
        return ok({
          patched: result.patched,
          bindingsPath: result.bindingsPath,
          build: maskFlowBuildForResponse(result.build),
          acceptance: result.acceptance,
          message:
            `Patched ${result.patched.length} config key(s) and re-accepted the existing artifact (no recompile). ` +
            "The correction is recorded in REVIEW.md.",
        });
      } catch (e) {
        return err(isFileNotUtf8Error(e) ? "file_not_utf8" : "flow_patch_failed", (e as Error).message);
      }
    },
  };
}
