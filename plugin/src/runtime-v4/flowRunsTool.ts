// Agent tool: flow_runs_start.
//
// Operators want to fire a v4 flow from chat (e.g. "main, run my
// hello-flow"). The gateway exposes flow.runs.start as an RPC, but
// there's no plugin tool that wraps it — so an LLM that wants to
// fire a flow falls back to ad-hoc shell commands or misuses
// OpenClaw's `gateway` built-in (which is for process management,
// not RPC calls).
//
// This tool is the missing piece. It accepts the same params as
// flow.runs.start (workspaceId, flowName, input?, artifact?) and
// returns the run handle (runId + flowName + status). For
// hand-written demo flows that aren't in a build registry, the
// caller passes `artifact: {command, args, cwd}` directly. For
// compiled flows, the gateway resolves the latest accepted build
// from workspaceId+flowName.
//
// Pairs with `flow_runs_get` (status check) for observability after
// firing.

import { startArtifactRun } from "../flowArtifactRunner.js";
import { getLatestSuccessfulFlowBuild } from "../flowBuildRegistry.js";
import { getRun } from "../flowRegistry.js";

type ToolResult =
  | { status: "ok"; [k: string]: unknown }
  | { status: "error"; error: string; message: string };

function ok(data: Record<string, unknown> = {}): ToolResult {
  return { status: "ok", ...data };
}

function err(code: string, message: string): ToolResult {
  return { status: "error", error: code, message };
}

export function createFlowRunsStartTool() {
  return {
    name: "flow_runs_start",
    label: "Start Flow Run",
    description:
      "Start a v4 flow run. Pass `workspaceId` and `flowName`; for compiled flows the latest accepted build " +
      "is used automatically. For hand-written flows (e.g. demos / smoke tapes), pass `artifact` with " +
      "{command, args, cwd} so the gateway can spawn it directly. `input` (object) is forwarded to the " +
      "artifact as EASY_FLOW_INPUT_JSON. Returns {runId, flowName, status}; pair with `flow_runs_get` to " +
      "watch progress.",
    parameters: {
      type: "object",
      required: ["workspaceId", "flowName"],
      properties: {
        workspaceId: { type: "string", description: "Target workspace id (e.g. 'default')." },
        flowName: { type: "string", description: "Flow name (matches a built flow OR a hand-written artifact name)." },
        input: { type: "object", description: "Optional input object passed to the artifact via EASY_FLOW_INPUT_JSON." },
        artifact: {
          type: "object",
          description: "Required when no compiled build exists. Shape: {command: string, args?: string[], cwd?: string}.",
          properties: {
            command: { type: "string" },
            args: { type: "array", items: { type: "string" } },
            cwd: { type: "string" },
          },
        },
        agentId: { type: "string", description: "Optional agentId to attribute the run to (defaults to 'main')." },
        flowPath: { type: "string", description: "Optional FLOW.md path (informational; defaults to the artifact's cwd/command)." },
      },
    },
    async execute(_id: string, params: Record<string, unknown>): Promise<ToolResult> {
      const workspaceId = optString(params.workspaceId);
      const flowName = optString(params.flowName);
      if (!workspaceId) return err("missing_field", "workspaceId is required");
      if (!flowName) return err("missing_field", "flowName is required");

      const explicitArtifact = isPlainObject(params.artifact) ? params.artifact : null;
      const build = explicitArtifact ? null : getLatestSuccessfulFlowBuild({ workspaceId, flowName });
      if (build && !build.artifactAvailable) {
        return err("artifact_unavailable", `Build ${build.id} for ${workspaceId}/${flowName} has no artifact files`);
      }
      if (!explicitArtifact && !build) {
        return err(
          "no_artifact",
          `No accepted build for ${workspaceId}/${flowName} and no explicit artifact spec provided. Either compile the flow or pass artifact={command, args, cwd}.`,
        );
      }

      try {
        const run = await startArtifactRun({
          workspaceId,
          flowName,
          artifact: (explicitArtifact ?? build?.artifact) as any,
          input: isPlainObject(params.input) ? params.input : {},
          agentId: optString(params.agentId) || undefined,
          flowPath: optString(params.flowPath) || build?.flowPath,
          buildId: build?.id,
          sourceHash: build?.sourceHash,
          triggeredBy: { kind: "manual", ref: "agent.flow_runs_start" },
        });
        return ok({
          run: {
            id: run.id,
            flowName: run.flowName,
            status: run.status,
            agentId: run.agentId,
            workspaceId: run.workspaceId,
            startedAt: run.startedAt,
          },
          ...(build ? { buildId: build.id, sourceHash: build.sourceHash } : {}),
        });
      } catch (e) {
        return err("start_failed", (e as Error).message);
      }
    },
  };
}

export function createFlowRunsGetTool() {
  return {
    name: "flow_runs_get",
    label: "Get Flow Run",
    description:
      "Look up a flow run by id. Returns status, terminalReason, output, and pause/wait state. Use to poll " +
      "after flow_runs_start, or to inspect why a run is suspended/failed.",
    parameters: {
      type: "object",
      required: ["runId"],
      properties: {
        runId: { type: "string", description: "Run id from flow_runs_start." },
      },
    },
    async execute(_id: string, params: Record<string, unknown>): Promise<ToolResult> {
      const runId = optString(params.runId);
      if (!runId) return err("missing_field", "runId is required");
      const run = getRun(runId);
      if (!run) return err("not_found", `Run ${runId} not found`);
      return ok({
        run: {
          id: run.id,
          flowName: run.flowName,
          status: run.status,
          terminalReason: (run as { terminalReason?: string }).terminalReason ?? null,
          output: (run as { output?: unknown }).output ?? null,
          waitState: (run as { waitState?: unknown }).waitState ?? null,
          startedAt: run.startedAt,
          completedAt: (run as { completedAt?: string }).completedAt ?? null,
          agentId: run.agentId,
          workspaceId: run.workspaceId,
        },
      });
    },
  };
}

function optString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
