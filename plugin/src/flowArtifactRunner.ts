import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { FlowRun, FlowRunStatus } from "../../flowdown/lib/types.js";
import {
  appendRuntimeEvent,
  applyTransition,
  createRun,
  getRun,
  newId,
} from "./flowRegistry.js";

export interface FlowArtifactSpec {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export interface StartArtifactRunParams {
  workspaceId: string;
  flowName: string;
  artifact: FlowArtifactSpec;
  input?: Record<string, unknown>;
  agentId?: string;
  flowPath?: string;
  parentRunId?: string | null;
  callerStep?: string | null;
  gatewayUrl?: string;
  triggeredBy?: { kind: string; ref?: string };
}

interface ActiveArtifact {
  child: ChildProcessWithoutNullStreams;
  stopping: boolean;
}

const activeArtifacts = new Map<string, ActiveArtifact>();
const TERMINAL_STATUSES = new Set<FlowRunStatus>(["completed", "failed", "stopped", "cancelled"]);
const MAX_OUTPUT_CHUNK = 16_000;

export function startArtifactRun(params: StartArtifactRunParams): FlowRun {
  const artifact = normaliseArtifact(params.artifact);
  const agentId = params.agentId?.trim() || "main";
  const run = createRun({
    flowName: requiredString(params.flowName, "flowName"),
    flowPath: params.flowPath || artifact.cwd || artifact.command,
    inputs: params.input ?? {},
    triggeredBy: {
      kind: params.triggeredBy?.kind || "manual",
      ref: params.triggeredBy?.ref || "flow.runs.start",
    } as any,
    agentId,
    sessionId: `flow-artifact:${agentId}:${newId()}`,
    workspaceId: requiredString(params.workspaceId, "workspaceId"),
    parentRunId: params.parentRunId ?? null,
    callerStep: params.callerStep ?? null,
  });

  const runToken = `frt_${newId()}`;
  const child = spawn(artifact.command, artifact.args ?? [], {
    cwd: artifact.cwd,
    env: {
      ...process.env,
      ...artifact.env,
      EASY_RUN_ID: run.id,
      EASY_RUN_TOKEN: runToken,
      EASY_WORKSPACE_ID: run.workspaceId,
      EASY_FLOW_NAME: run.flowName,
      EASY_AGENT_ID: run.agentId,
      ...(params.gatewayUrl ? { EASY_GATEWAY_URL: params.gatewayUrl } : {}),
      EASY_FLOW_INPUT_JSON: JSON.stringify(run.inputs ?? {}),
    },
    windowsHide: true,
  });

  const active: ActiveArtifact = { child, stopping: false };
  activeArtifacts.set(run.id, active);

  appendRuntimeEvent(run.id, "artifact_started", {
    command: artifact.command,
    args: artifact.args ?? [],
    cwd: artifact.cwd ?? process.cwd(),
    pid: child.pid ?? null,
  });

  child.stdout.on("data", (chunk) => appendOutput(run.id, "artifact_stdout", chunk));
  child.stderr.on("data", (chunk) => appendOutput(run.id, "artifact_stderr", chunk));

  child.on("error", (err) => {
    activeArtifacts.delete(run.id);
    void finishRun(run.id, "failed", "artifact_failed", {
      error: err.message,
      code: (err as NodeJS.ErrnoException).code ?? null,
    }, "artifact_error");
  });

  child.on("close", (code, signal) => {
    activeArtifacts.delete(run.id);
    if (active.stopping) {
      return;
    }
    if (code === 0) {
      void finishRun(run.id, "completed", "artifact_completed", {
        code,
        signal,
      }, "completed");
      return;
    }
    void finishRun(run.id, "failed", "artifact_failed", {
      code,
      signal,
    }, signal ? `signal_${signal}` : `exit_${code ?? "unknown"}`);
  });

  return run;
}

export async function stopArtifactRun(runId: string, reason = "stopped_by_request"): Promise<FlowRun> {
  const run = getRun(runId);
  if (!run) throw new Error(`flow run not found: ${runId}`);

  const active = activeArtifacts.get(runId);
  if (active) {
    active.stopping = true;
  }

  const stopped = await finishRun(runId, "stopped", "artifact_stop_requested", {
    reason,
    hadActiveProcess: Boolean(active),
  }, reason);

  if (active && !active.child.killed) {
    active.child.kill();
  }

  return stopped;
}

export function hasActiveArtifactRun(runId: string): boolean {
  return activeArtifacts.has(runId);
}

function normaliseArtifact(value: FlowArtifactSpec | undefined): FlowArtifactSpec {
  if (!value || typeof value !== "object") throw new Error("artifact is required");
  const command = requiredString(value.command, "artifact.command");
  const args = value.args == null ? [] : value.args;
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) {
    throw new Error("artifact.args must be an array of strings");
  }
  if (value.cwd != null && typeof value.cwd !== "string") {
    throw new Error("artifact.cwd must be a string");
  }
  if (value.env != null && (!isPlainObject(value.env) || Object.values(value.env).some((v) => typeof v !== "string"))) {
    throw new Error("artifact.env must be an object of string values");
  }
  return {
    command,
    args,
    cwd: value.cwd,
    env: value.env,
  };
}

function appendOutput(runId: string, kind: "artifact_stdout" | "artifact_stderr", chunk: Buffer): void {
  const text = chunk.toString("utf8");
  for (let i = 0; i < text.length; i += MAX_OUTPUT_CHUNK) {
    appendRuntimeEvent(runId, kind, {
      text: text.slice(i, i + MAX_OUTPUT_CHUNK),
      truncated: false,
    });
  }
}

async function finishRun(
  runId: string,
  status: FlowRunStatus,
  kind: "artifact_completed" | "artifact_failed" | "artifact_stop_requested",
  payload: Record<string, unknown>,
  terminalReason: string,
): Promise<FlowRun> {
  return applyTransition(runId, (current) => {
    if (TERMINAL_STATUSES.has(current.status)) {
      return { runAfter: current, events: [] };
    }
    return {
      runAfter: {
        ...current,
        status,
        completedAt: new Date().toISOString(),
        terminalReason,
      },
      events: [{
        kind,
        payload,
        triggeredBy: "runtime",
      }],
    };
  });
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} is required`);
  }
  return value.trim();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
