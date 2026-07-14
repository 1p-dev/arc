import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import type { FlowRun, FlowRunStatus, FlowShape } from "../../flowdown/lib/types.js";
import { createFlowRuntimeGrant, revokeFlowRuntimeGrant } from "./flowRuntimeGrants.js";
import { getFlowRuntimeLocalBridgeEndpoint } from "./flowRuntimeLocalBridge.js";
import {
  appendRuntimeEvent,
  applyTransition,
  createRun,
  getActiveRuns,
  getRun,
  newId,
} from "./flowRegistry.js";
import {
  getShapeExecutor,
  registerShapeExecutor,
  type FlowShapeExecutor,
} from "./flowShapeExecutor.js";
// Static import is safe: runWaits imports only db + types (no back-edge to this
// module), so there is no cycle. (Replaces an ESM-fragile lazy `require`.)
import { listOpenWaits } from "./runtime/runWaits.js";
import { getDb } from "./db.js";
import {
  DEFAULT_PROJECT_ID,
  flowProjectEntityId,
  getProject,
  listProjectsForEntity,
} from "./projects.js";

export interface FlowArtifactSpec {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export interface StartArtifactRunParams {
  workspaceId: string;
  flowName: string;
  /** Explicit triggering project. Child runs inherit their parent when omitted. */
  projectId?: string;
  artifact: FlowArtifactSpec;
  /**
   * v6 shape (defaults to state-machine). The caller passes the build's shape
   * so the runtime dispatches to that shape's executor. Recorded on the run.
   */
  shape?: FlowShape;
  input?: Record<string, unknown>;
  agentId?: string;
  flowPath?: string;
  parentRunId?: string | null;
  callerStep?: string | null;
  gatewayUrl?: string;
  triggeredBy?: { kind: string; ref?: string };
  buildId?: string;
  sourceHash?: string | null;
  /**
   * Sets `EASY_INVOCATION_REASON` on the first invocation. Default
   * "trigger" (artifact was fired by an external provider). Pass
   * "direct" when an agent or operator started the run with explicit
   * input via flow_runs_start (the flow's declared `## Entry Point`).
   */
  invocationReason?: "trigger" | "direct";
  runtimeGrant?: {
    allowedMethods?: string[];
    agents?: string[];
    expiresInMs?: number;
    limits?: {
      maxAgentCalls?: number;
      maxRuntimeMinutes?: number;
      maxPromptChars?: number;
      maxResultBytes?: number;
    };
  };
  onRuntimeError?: (error: {
    runId: string;
    reason: string;
    error?: string;
    payload: Record<string, unknown>;
  }) => Promise<void> | void;
}

interface ActiveArtifact {
  child: ChildProcessWithoutNullStreams;
  stopping: boolean;
}

const activeArtifacts = new Map<string, ActiveArtifact>();
const TERMINAL_STATUSES = new Set<FlowRunStatus>(["completed", "failed", "stopped", "cancelled"]);
const MAX_OUTPUT_CHUNK = 16_000;
const DEFAULT_RAW_LLM_AGENT_ID = "passthrough";

// ---------------------------------------------------------------------------
// Public API — shape-dispatched.
//
// `startArtifactRun` / `resumeArtifactRun` are the runtime's entry points for
// running a flow. They dispatch on `shape` to that shape's executor. The
// state-machine executor (today's spawn-`artifact.mjs` path) is registered
// below and is the default; agent + llm-stepped executors plug into the same
// registry in later slices. See flowShapeExecutor.ts.
// ---------------------------------------------------------------------------

export async function startArtifactRun(params: StartArtifactRunParams): Promise<FlowRun> {
  return getShapeExecutor(params.shape).start(params);
}

export async function resumeArtifactRun(params: ResumeArtifactRunParams): Promise<FlowRun> {
  // The run already exists; its recorded shape decides which executor wakes it.
  const run = getRun(params.runId);
  if (!run) throw new Error(`flow run not found: ${params.runId}`);
  return getShapeExecutor(run.shape).resume(params);
}

// Both the state-machine and the agent shapes execute by spawning an
// `artifact.mjs` and driving it over the runtime bridge — for state-machine
// it is the compiled flow; for agent it is the shared concierge backbone the
// LLM drives via injected replies. They therefore share one spawn-based
// executor implementation, registered under both shapes so each dispatches
// correctly (and can diverge later without touching callers). The llm-stepped
// shape gets a genuinely different executor in its own slice.
const stateMachineExecutor: FlowShapeExecutor = {
  shape: "state-machine",
  start: startSpawnedArtifactRun,
  resume: resumeSpawnedArtifactRun,
};
registerShapeExecutor(stateMachineExecutor);

const agentExecutor: FlowShapeExecutor = {
  shape: "agent",
  start: startSpawnedArtifactRun,
  resume: resumeSpawnedArtifactRun,
};
registerShapeExecutor(agentExecutor);

// llm-stepped: when driven by the conductor backbone (Option A) it is also a
// spawned artifact, so it uses the same spawn/resume executor. The INLINE
// flow_step path doesn't create a flow_runs row and never reaches this executor;
// only a conductor run (spawned via flow_runs_start) does. Registering it
// explicitly (rather than relying on the state-machine fallback) makes the
// dispatch intent clear and keeps resume routing correct for conductor runs.
const llmSteppedExecutor: FlowShapeExecutor = {
  shape: "llm-stepped",
  start: startSpawnedArtifactRun,
  resume: resumeSpawnedArtifactRun,
};
registerShapeExecutor(llmSteppedExecutor);

async function startSpawnedArtifactRun(params: StartArtifactRunParams): Promise<FlowRun> {
  const artifact = normaliseArtifact(params.artifact);
  const agentId = params.agentId?.trim() || "main";
  const projectId = resolveRunProjectId(params);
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
    projectId,
    shape: params.shape ?? "state-machine",
    buildId: params.buildId ?? null,
    sourceHash: params.sourceHash ?? null,
    artifactSnapshot: artifact,
    parentRunId: params.parentRunId ?? null,
    callerStep: params.callerStep ?? null,
  });

  // Safety net: ensure the flow's runtime is resolvable before spawning. A
  // pinned copy is left untouched (no drift); only a MISSING runtime is
  // re-vendored so the flow can still run after a host move / image bump.
  if (ensureRuntimeVendored(artifact.cwd)) {
    appendRuntimeEvent(run.id, "runtime_log", {
      level: "warn",
      message: "re-vendored flowdown-runtime (the build's pinned copy was missing); recompile to re-pin",
    });
  }

  const runToken = `frt_${newId()}`;
  const grant = createFlowRuntimeGrant(run, {
    ...params.runtimeGrant,
    agents: params.runtimeGrant?.agents ?? Array.from(new Set([run.agentId || "main", DEFAULT_RAW_LLM_AGENT_ID])),
  });
  const runtimeEndpoint = await getFlowRuntimeLocalBridgeEndpoint();
  const flowdownCliPath = resolveFlowdownCliPath();
  const appDataDir = resolveFlowdownAppDataDir(run.workspaceId, run.flowName);
  nodeFs.mkdirSync(appDataDir, { recursive: true });
  ensureExecutableIfPossible(flowdownCliPath);
  const triggerSmoke = (artifact.env?.FLOWDOWN_ACCEPTANCE_SMOKE === "1")
    || (artifact.env?.FLOWDOWN_TEST_MODE === "1");
  const triggerConfigPath = resolveFlowConfigPath(run.workspaceId, run.flowPath, triggerSmoke);
  const inputDelivery = serialiseLargeInput(run.inputs ?? {}, appDataDir, run.id, "input");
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
      EASY_INVOCATION_REASON: params.invocationReason ?? "trigger",
      ...(params.gatewayUrl ? { EASY_GATEWAY_URL: params.gatewayUrl } : {}),
      ...inputDelivery.env,
      FLOWDOWN_RUNTIME_ENDPOINT: runtimeEndpoint,
      FLOWDOWN_CAPABILITY_GRANT: grant.id,
      FLOWDOWN_RUNTIME_TRANSPORT: "cli",
      FLOWDOWN_CLI_PATH: flowdownCliPath,
      FLOWDOWN_APP_DATA_DIR: appDataDir,
      ...(triggerConfigPath ? { FLOWDOWN_FLOW_CONFIG_PATH: triggerConfigPath } : {}),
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
    runtimeEndpoint,
    grantId: grant.id,
    flowdownCliPath,
    appDataDir,
    buildId: params.buildId ?? null,
    sourceHash: params.sourceHash ?? null,
  });

  child.stdout.on("data", (chunk) => appendOutput(run.id, "artifact_stdout", chunk));
  child.stderr.on("data", (chunk) => appendOutput(run.id, "artifact_stderr", chunk));

  child.on("error", (err) => {
    activeArtifacts.delete(run.id);
    revokeFlowRuntimeGrant(grant.id);
    const payload = {
      error: err.message,
      code: (err as NodeJS.ErrnoException).code ?? null,
    };
    void finishRun(run.id, "failed", "artifact_failed", payload, "artifact_error")
      .then(() => notifyRuntimeError(params, run.id, "artifact_error", err.message, payload))
      .catch(() => undefined);
  });

  child.on("close", (code, signal) => {
    activeArtifacts.delete(run.id);
    revokeFlowRuntimeGrant(grant.id);
    if (active.stopping) {
      return;
    }
    if (code === 0) {
      // v4 exit-and-resume: an artifact that called rt.await exits 0 to suspend;
      // one that called rt.result is already terminal. settleArtifactExit0
      // routes both (open waits → suspended, none → completed).
      void settleArtifactExit0(run.id, code, signal).catch(() => undefined);
      return;
    }
    const payload = {
      code,
      signal,
    };
    const reason = signal ? `signal_${signal}` : `exit_${code ?? "unknown"}`;
    void finishRun(run.id, "failed", "artifact_failed", payload, reason)
      .then(() => notifyRuntimeError(params, run.id, "artifact_failed", undefined, payload))
      .catch(() => undefined);
  });

  return run;
}

export function resolveRunProjectId(params: StartArtifactRunParams): string {
  if (params.parentRunId) {
    const parent = getRun(params.parentRunId);
    if (!parent) throw new Error(`parent flow run not found: ${params.parentRunId}`);
    if (params.projectId && params.projectId !== parent.projectId) {
      throw new Error("child_flow_project_mismatch");
    }
    return parent.projectId;
  }

  if (params.projectId) {
    if (!getProject(params.projectId)) throw new Error("project_not_found");
    return params.projectId;
  }

  const memberships = listProjectsForEntity(
    "flow",
    flowProjectEntityId(params.workspaceId, params.flowName),
  );
  if (memberships.length === 1) return memberships[0]!.id;
  if (memberships.length > 1) throw new Error("flow_run_project_required");
  return DEFAULT_PROJECT_ID;
}

// Synchronous SQLite via the shared db pool; safe inside the close handler and
// the boot reconciler. We only need the count, so return the array.
function listOpenWaitsForRun(runId: string): unknown[] {
  try {
    return listOpenWaits({ runId });
  } catch {
    return [];
  }
}

/**
 * Settle a run after its artifact process exits cleanly (exit 0). Shared by the
 * start AND resume close handlers so both follow one lifecycle:
 *   - open waits remain → the artifact yielded on an ask/timer/event, so move
 *     the run to `suspended` and let the dispatcher resume it on the next match;
 *   - no open waits → it finished (rt.result already marked it completed, or it
 *     exited without yielding), so settle `completed` (idempotent if terminal).
 *
 * The resume path MUST do this too — its await handler only records the wait, it
 * never transitions the run. Without this a re-suspending resume (a chained ask:
 * the artifact resumes, does its step, then suspends again on a fresh ask) would
 * stay `running` forever and never wake again, stranding the run. Pairs with the
 * resume spawn flipping the run back to `running`, so the active window is
 * observable and a reply landing mid-resume is not dropped by the
 * already_active guard.
 */
export async function settleArtifactExit0(
  runId: string,
  code: number | null,
  signal: NodeJS.Signals | null,
): Promise<void> {
  const openWaits = listOpenWaitsForRun(runId);
  if (openWaits.length > 0) {
    await applyTransition(runId, (current) => {
      if (TERMINAL_STATUSES.has(current.status)) return { runAfter: current, events: [] };
      return {
        runAfter: { ...current, status: "suspended" },
        events: [{ kind: "artifact_yielded", payload: { code, signal, waits: openWaits.length }, triggeredBy: "runtime" }],
      };
    });
    return;
  }
  await finishRun(runId, "completed", "artifact_completed", { code, signal }, "completed");
}

// ---------------------------------------------------------------------------
// Resume — re-spawn the artifact for an existing run with a matched event.
// This is the v4 exit-and-resume entry point. Same lifecycle as
// startArtifactRun (separate process per invocation, same active-artifacts
// tracking, same finish-on-exit semantics), but env carries
// EASY_INVOCATION_REASON=resume and EASY_RESUME_EVENT_JSON so the artifact
// branches into its resume handler.
//
// The caller (the v4 dispatcher) is responsible for ensuring this run is in
// a re-entrable state (the flow_run_waits row that matched is now consumed;
// the run itself stays in 'running' until the artifact returns rt.result
// or terminally fails).
// ---------------------------------------------------------------------------

export interface ResumeArtifactRunParams {
  runId: string;
  /** The matched event payload that woke this resume. */
  resumeEvent: {
    matchedAwait: { kind: string; id?: string };
    event: Record<string, unknown>;
  };
  gatewayUrl?: string;
}

async function resumeSpawnedArtifactRun(params: ResumeArtifactRunParams): Promise<FlowRun> {
  const run = getRun(params.runId);
  if (!run) throw new Error(`flow run not found: ${params.runId}`);
  if (TERMINAL_STATUSES.has(run.status)) {
    throw new Error(`flow run ${params.runId} is terminal (${run.status}); cannot resume`);
  }
  if (!run.artifactSnapshot) {
    throw new Error(`flow run ${params.runId} has no artifact snapshot; cannot resume`);
  }
  // If a process for this run is already alive (rare; usually exited on
  // await), don't spawn a second one.
  if (activeArtifacts.has(params.runId)) {
    appendRuntimeEvent(params.runId, "artifact_resume_skipped", {
      reason: "already_active",
    });
    return run;
  }

  // Mark the run active again for the duration of this resume. The run was
  // "suspended" while it waited; flipping it to "running" makes the active
  // window observable so the NEXT wakeup is not delivered while THIS resume
  // process is still alive. Without this the run stays "suspended" the whole
  // time a resume runs, so a chained-ask resume (one that suspends again on a
  // fresh ask) looks idle the instant the new wait is registered — and a reply
  // that lands before this process exits is dropped by the already_active guard
  // above, consuming the wait with no resume. The close handler below
  // transitions it back to "suspended" (open waits remain) or to terminal.
  await applyTransition(params.runId, (current) => {
    if (TERMINAL_STATUSES.has(current.status) || current.status === "running") {
      return { runAfter: current, events: [] };
    }
    return { runAfter: { ...current, status: "running" }, events: [] };
  });

  const artifact = normaliseArtifact(run.artifactSnapshot as FlowArtifactSpec);
  if (ensureRuntimeVendored(artifact.cwd)) {
    appendRuntimeEvent(run.id, "runtime_log", {
      level: "warn",
      message: "re-vendored flowdown-runtime on resume (the build's pinned copy was missing); recompile to re-pin",
    });
  }
  const runToken = `frt_${newId()}`;
  const grant = createFlowRuntimeGrant(run, {
    agents: Array.from(new Set([run.agentId || "main", DEFAULT_RAW_LLM_AGENT_ID])),
  });
  const runtimeEndpoint = await getFlowRuntimeLocalBridgeEndpoint();
  const flowdownCliPath = resolveFlowdownCliPath();
  const appDataDir = resolveFlowdownAppDataDir(run.workspaceId, run.flowName);
  nodeFs.mkdirSync(appDataDir, { recursive: true });
  ensureExecutableIfPossible(flowdownCliPath);
  const resumeSmoke = (artifact.env?.FLOWDOWN_ACCEPTANCE_SMOKE === "1")
    || (artifact.env?.FLOWDOWN_TEST_MODE === "1");
  const resumeConfigPath = resolveFlowConfigPath(run.workspaceId, run.flowPath, resumeSmoke);

  const resumeInputDelivery = serialiseLargeInput(run.inputs ?? {}, appDataDir, run.id, "input-resume");
  const resumeEventDelivery = serialiseLargeInput(params.resumeEvent, appDataDir, run.id, "resume-event", {
    inlineEnv: "EASY_RESUME_EVENT_JSON",
    pathEnv: "EASY_RESUME_EVENT_PATH",
  });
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
      EASY_INVOCATION_REASON: "resume",
      ...resumeEventDelivery.env,
      ...(params.gatewayUrl ? { EASY_GATEWAY_URL: params.gatewayUrl } : {}),
      ...resumeInputDelivery.env,
      FLOWDOWN_RUNTIME_ENDPOINT: runtimeEndpoint,
      FLOWDOWN_CAPABILITY_GRANT: grant.id,
      FLOWDOWN_RUNTIME_TRANSPORT: "cli",
      FLOWDOWN_CLI_PATH: flowdownCliPath,
      FLOWDOWN_APP_DATA_DIR: appDataDir,
      ...(resumeConfigPath ? { FLOWDOWN_FLOW_CONFIG_PATH: resumeConfigPath } : {}),
    },
    windowsHide: true,
  });

  const active: ActiveArtifact = { child, stopping: false };
  activeArtifacts.set(run.id, active);

  appendRuntimeEvent(run.id, "artifact_resumed", {
    command: artifact.command,
    args: artifact.args ?? [],
    cwd: artifact.cwd ?? process.cwd(),
    pid: child.pid ?? null,
    matchedAwait: params.resumeEvent.matchedAwait,
    eventType: (params.resumeEvent.event as { type?: string }).type ?? null,
  });

  child.stdout.on("data", (chunk) => appendOutput(run.id, "artifact_stdout", chunk));
  child.stderr.on("data", (chunk) => appendOutput(run.id, "artifact_stderr", chunk));

  child.on("error", (err) => {
    activeArtifacts.delete(run.id);
    revokeFlowRuntimeGrant(grant.id);
    const payload = {
      error: err.message,
      code: (err as NodeJS.ErrnoException).code ?? null,
    };
    void finishRun(run.id, "failed", "artifact_failed", payload, "artifact_error").catch(() => undefined);
  });

  child.on("close", (code, signal) => {
    activeArtifacts.delete(run.id);
    revokeFlowRuntimeGrant(grant.id);
    if (active.stopping) return;
    if (code === 0) {
      // Exit 0 from a resume means the artifact either called rt.result
      // (saveResult already marked it completed) OR called rt.await —
      // registering a NEW wait and exiting because it suspended again (a
      // chained ask). The await handler only records the wait; it does NOT
      // transition the run, so settle it here exactly like the start path:
      // open waits → back to "suspended" (the dispatcher resumes on the next
      // match); none → completed. Before this a re-suspending resume was left
      // stuck in "running" forever and never woke again.
      void settleArtifactExit0(run.id, code, signal).catch(() => undefined);
      return;
    }
    const payload = { code, signal };
    const reason = signal ? `signal_${signal}` : `exit_${code ?? "unknown"}`;
    void finishRun(run.id, "failed", "artifact_failed", payload, reason).catch(() => undefined);
  });

  return run;
}

export async function stopArtifactRun(runId: string, reason = "stopped_by_request"): Promise<FlowRun> {
  const run = getRun(runId);
  if (!run) throw new Error(`flow run not found: ${runId}`);

  const active = activeArtifacts.get(runId);
  if (active) {
    active.stopping = true;
    activeArtifacts.delete(runId);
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

// ---------------------------------------------------------------------------
// Boot reconciler — orphaned-run recovery (§15 lifecycle).
//
// Artifact processes do NOT survive a gateway restart. After a restart the
// activeArtifacts map is empty, so any run still in `running` was interrupted
// mid-execution (it never exited cleanly to suspended/completed/failed) — its
// process is gone and nothing will ever finish it. This reconciler, run once at
// boot, recovers each such run the same way the close-handler would have:
//   - has open waits  → mark `suspended` (the dispatcher resumes it on a match);
//   - no open waits   → mark `failed` (terminalReason `orphaned_on_boot`).
// `suspended` / `awaiting_child` runs are already correct — they resume via the
// dispatcher / sweep (both DB-derived, so they survive restarts) and are left
// untouched. Timer re-arm needs nothing here: the v4 sweep re-derives every
// deadline from pending_asks + flow_run_waits each tick.
// ---------------------------------------------------------------------------

export async function reconcileOrphanedRunsOnBoot(): Promise<{
  suspended: string[];
  failed: string[];
}> {
  const result = { suspended: [] as string[], failed: [] as string[] };
  let running: FlowRun[];
  try {
    running = getActiveRuns().filter((r) => r.status === "running");
  } catch {
    return result;
  }
  for (const run of running) {
    // A live process for this run cannot exist immediately after boot, but
    // guard anyway so a same-process re-invocation never kills a live run.
    if (activeArtifacts.has(run.id)) continue;
    const hasWaits = listOpenWaitsForRun(run.id).length > 0;
    try {
      if (hasWaits) {
        await applyTransition(run.id, (current) => {
          if (TERMINAL_STATUSES.has(current.status) || current.status !== "running") {
            return { runAfter: current, events: [] };
          }
          return {
            runAfter: { ...current, status: "suspended" },
            events: [{ kind: "artifact_yielded", payload: { reason: "orphaned_on_boot_has_waits" }, triggeredBy: "runtime" }],
          };
        });
        result.suspended.push(run.id);
      } else {
        await applyTransition(run.id, (current) => {
          if (TERMINAL_STATUSES.has(current.status) || current.status !== "running") {
            return { runAfter: current, events: [] };
          }
          return {
            runAfter: {
              ...current,
              status: "failed",
              completedAt: new Date().toISOString(),
              terminalReason: "orphaned_on_boot",
            },
            events: [{ kind: "run_interrupted", payload: { reason: "orphaned_on_boot" }, triggeredBy: "runtime" }],
          };
        });
        result.failed.push(run.id);
      }
    } catch {
      // best-effort per run — one bad row must not abort recovery of the rest
    }
  }
  return result;
}

function resolveFlowdownCliPath(): string {
  const fromEnv = process.env.FLOWDOWN_CLI_PATH;
  if (fromEnv && nodeFs.existsSync(fromEnv)) return fromEnv;

  const moduleDir = typeof __dirname === "string" ? __dirname : null;
  const candidates = [
    ...(moduleDir ? [
      nodePath.resolve(moduleDir, "flowdown", "flowdown.mjs"),
      nodePath.resolve(moduleDir, "..", "flowdown", "flowdown.mjs"),
      nodePath.resolve(moduleDir, "..", "..", "flowdown", "flowdown.mjs"),
      nodePath.resolve(moduleDir, "..", "flowdown", "runtime", "cli", "flowdown.mjs"),
    ] : []),
    nodePath.resolve("/app", "team-orchestration", "flowdown", "runtime", "cli", "flowdown.mjs"),
    nodePath.resolve(process.env.HOME ?? "", ".openclaw", "extensions", "team-orchestration", "flowdown", "runtime", "cli", "flowdown.mjs"),
    nodePath.resolve(process.env.HOME ?? "", ".openclaw", "extensions", "team-orchestration", "dist", "flowdown", "flowdown.mjs"),
    nodePath.resolve(process.cwd(), "dist", "flowdown", "flowdown.mjs"),
    nodePath.resolve(process.cwd(), "flowdown", "flowdown.mjs"),
    nodePath.resolve(process.cwd(), "flowdown", "runtime", "cli", "flowdown.mjs"),
    nodePath.resolve(process.cwd(), "..", "flowdown", "runtime", "cli", "flowdown.mjs"),
    nodePath.resolve(process.cwd(), "..", "..", "flowdown", "runtime", "cli", "flowdown.mjs"),
  ];
  const found = candidates.find((candidate) => nodeFs.existsSync(candidate));
  if (found) return found;

  return nodePath.resolve(process.cwd(), "flowdown", "runtime", "cli", "flowdown.mjs");
}

// ---------------------------------------------------------------------------
// Runtime vendoring (§ stable builds).
//
// A flow artifact imports the runtime as a bare specifier
// (`import … from "flowdown-runtime"`). Rather than symlink each flow dir at a
// single, ever-changing shared runtime — which would let an accepted build's
// behaviour drift when the shared runtime changes underneath it — we COPY the
// runtime into the flow's `node_modules/flowdown-runtime` at build time. The
// accepted build is then self-contained and stable: it runs against exactly the
// runtime it was smoke-tested with until the flow is recompiled. The copy also
// travels with the flow dir (no dangling symlink after a docker image bump) and
// sidesteps Windows symlink-privilege issues. The runtime is small (~0.5 MB, no
// third-party deps) and old builds are GC'd, so the duplication is bounded.
// ---------------------------------------------------------------------------

/** Locate the shipped runtime js package dir (the one exporting flowdown-runtime). */
function resolveRuntimeJsDir(): string | null {
  const fromEnv = process.env.FLOWDOWN_RUNTIME_JS_DIR;
  if (fromEnv && nodeFs.existsSync(nodePath.join(fromEnv, "flowdown-runtime.mjs"))) return fromEnv;
  const moduleDir = typeof __dirname === "string" ? __dirname : null;
  const candidates = [
    ...(moduleDir ? [
      nodePath.resolve(moduleDir, "flowdown", "runtime", "js"),
      nodePath.resolve(moduleDir, "..", "flowdown", "runtime", "js"),
      nodePath.resolve(moduleDir, "..", "..", "flowdown", "runtime", "js"),
    ] : []),
    nodePath.resolve("/app", "team-orchestration", "flowdown", "runtime", "js"),
    nodePath.resolve(process.env.HOME ?? "", ".openclaw", "extensions", "team-orchestration", "flowdown", "runtime", "js"),
    nodePath.resolve(process.cwd(), "flowdown", "runtime", "js"),
    nodePath.resolve(process.cwd(), "..", "flowdown", "runtime", "js"),
    nodePath.resolve(process.cwd(), "..", "..", "flowdown", "runtime", "js"),
  ];
  return candidates.find((c) => nodeFs.existsSync(nodePath.join(c, "flowdown-runtime.mjs"))) ?? null;
}

let _runtimeVersionCache: { dir: string; version: string } | null = null;
/** A stable content hash of the runtime dir — recorded on each build so we can
 *  tell which flows are pinned to an old runtime and need a recompile. */
function computeRuntimeVersion(runtimeDir: string): string {
  if (_runtimeVersionCache?.dir === runtimeDir) return _runtimeVersionCache.version;
  const hash = createHash("sha256");
  const walk = (dir: string): void => {
    const entries = nodeFs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = nodePath.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) { hash.update(nodePath.relative(runtimeDir, full)); hash.update(nodeFs.readFileSync(full)); }
    }
  };
  try { walk(runtimeDir); } catch { return "unknown"; }
  const version = hash.digest("hex").slice(0, 16);
  _runtimeVersionCache = { dir: runtimeDir, version };
  return version;
}

/**
 * Copy the shipped runtime into `<flowDir>/node_modules/flowdown-runtime`,
 * replacing any prior symlink or stale copy. Pins the build. Returns the
 * runtime version copied, or null if the runtime source could not be found.
 */
export function vendorRuntimeIntoFlow(flowDir: string): { runtimeVersion: string | null } {
  const src = resolveRuntimeJsDir();
  if (!src) return { runtimeVersion: null };
  const dest = nodePath.join(flowDir, "node_modules", "flowdown-runtime");
  try {
    nodeFs.rmSync(dest, { recursive: true, force: true });
    nodeFs.mkdirSync(nodePath.dirname(dest), { recursive: true });
    nodeFs.cpSync(src, dest, { recursive: true, dereference: true });
    return { runtimeVersion: computeRuntimeVersion(src) };
  } catch {
    return { runtimeVersion: null };
  }
}

// ---------------------------------------------------------------------------
// Agent-shape instantiation (no codegen).
//
// An agent flow does not compile its own artifact — it INSTANTIATES the shared
// concierge backbone. Given the flow's source path, we copy the committed
// backbone `artifact.mjs` into the flow dir and read its manifest's entry-point
// schema. The caller (runFlowBuild) then vendors the runtime + registers the
// build exactly like a state-machine build, so the rest of the pipeline is
// uniform across shapes. The charter's goal/skills are runtime concerns the
// driving agent loads (see the concierge / agent-flow skills); they are not
// baked into the artifact.
// ---------------------------------------------------------------------------

/** Locate the shipped agent backbone source dir (containing artifact.mjs + manifest.json). */
function resolveBackboneDir(name: string): string | null {
  const fromEnv = process.env.FLOWDOWN_BACKBONES_DIR;
  const moduleDir = typeof __dirname === "string" ? __dirname : null;
  const roots = [
    ...(fromEnv ? [fromEnv] : []),
    ...(moduleDir ? [
      nodePath.resolve(moduleDir, "flow-backbones"),
      nodePath.resolve(moduleDir, "..", "flow-backbones"),
      nodePath.resolve(moduleDir, "..", "..", "flow-backbones"),
    ] : []),
    nodePath.resolve("/app", "team-orchestration", "flow-backbones"),
    nodePath.resolve(process.env.HOME ?? "", ".openclaw", "extensions", "team-orchestration", "flow-backbones"),
    nodePath.resolve(process.cwd(), "plugin", "flow-backbones"),
    nodePath.resolve(process.cwd(), "flow-backbones"),
  ];
  for (const root of roots) {
    const dir = nodePath.join(root, name);
    if (nodeFs.existsSync(nodePath.join(dir, "artifact.mjs"))) return dir;
  }
  return null;
}

function workspaceLocalPath(workspaceId: string): string | null {
  try {
    const row = getDb().prepare("SELECT localPath FROM workspaces WHERE id = ?").get(workspaceId) as { localPath?: string } | undefined;
    return row?.localPath?.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Instantiate an agent flow's artifact from the shared backbone. Copies the
 * backbone `artifact.mjs` into the flow's source dir and returns the artifact
 * spec + the entry-point schema (the action enum) + the smoke input, ready for
 * runFlowBuild to vendor + smoke + register. Throws if the backbone source or
 * the flow dir can't be resolved.
 */
export function instantiateAgentFlowArtifact(params: {
  workspaceId: string;
  flowName: string;
  flowPath: string;
  backbone?: string;
}): {
  artifact: FlowArtifactSpec;
  entryPointInputSchema: Record<string, unknown> | null;
  smokeInput: Record<string, unknown>;
} {
  const backboneName = params.backbone || "concierge";
  const backboneDir = resolveBackboneDir(backboneName);
  if (!backboneDir) throw new Error(`agent backbone '${backboneName}' source not found (looked for flow-backbones/${backboneName}/artifact.mjs)`);

  // Resolve the absolute flow dir. flowPath is either absolute or
  // workspace-relative (e.g. "flows/<name>/FLOW.md").
  const normalised = params.flowPath.replace(/\\/g, "/");
  const flowDirRel = normalised.includes("/") ? normalised.slice(0, normalised.lastIndexOf("/")) : "";
  let flowDir: string;
  if (nodePath.isAbsolute(normalised)) {
    flowDir = nodePath.dirname(normalised);
  } else {
    const wsLocal = workspaceLocalPath(params.workspaceId);
    if (!wsLocal) throw new Error(`cannot resolve workspace '${params.workspaceId}' local path to instantiate agent flow`);
    flowDir = nodePath.resolve(wsLocal, flowDirRel);
  }

  nodeFs.mkdirSync(flowDir, { recursive: true });
  nodeFs.copyFileSync(nodePath.join(backboneDir, "artifact.mjs"), nodePath.join(flowDir, "artifact.mjs"));

  let entryPointInputSchema: Record<string, unknown> | null = null;
  let smokeInput: Record<string, unknown> = { action: "status", campaignRef: "agent-smoke" };
  try {
    const manifest = JSON.parse(nodeFs.readFileSync(nodePath.join(backboneDir, "manifest.json"), "utf8")) as {
      entryPoint?: { inputSchema?: Record<string, unknown> };
      smokeRuns?: Array<{ input?: Record<string, unknown> }>;
    };
    entryPointInputSchema = manifest.entryPoint?.inputSchema ?? null;
    if (manifest.smokeRuns?.[0]?.input) smokeInput = manifest.smokeRuns[0].input as Record<string, unknown>;
  } catch {
    // manifest optional — fall back to the defaults above
  }

  return {
    artifact: { command: "node", args: ["artifact.mjs"], cwd: flowDir },
    entryPointInputSchema,
    smokeInput,
  };
}

/**
 * Safety net at spawn: ensure the flow's runtime is resolvable. If the vendored
 * copy (or a still-valid legacy symlink) is present, leave it untouched so a
 * pinned build never drifts. Only when it is MISSING — e.g. stripped on a host
 * move — do we re-vendor the current runtime so the flow can still run.
 * Returns true if it had to re-vendor.
 */
function ensureRuntimeVendored(flowDir: string | undefined): boolean {
  if (!flowDir) return false;
  const entry = nodePath.join(flowDir, "node_modules", "flowdown-runtime", "flowdown-runtime.mjs");
  try {
    if (nodeFs.existsSync(entry)) return false;
  } catch {
    // fall through to re-vendor
  }
  vendorRuntimeIntoFlow(flowDir);
  return true;
}

// Resolve the per-flow config file path the artifact's loadConfig() will
// read. The runtime owns this resolution (single source of truth) so
// templates don't have to figure out the workspace layout.
//
// Convention:
//   <workspace.localPath>/<flow-source-dir>/bindings.json        (production)
//   <workspace.localPath>/<flow-source-dir>/bindings.smoke.json  (smoke / test)
//
// The smoke variant is preferred when FLOWDOWN_ACCEPTANCE_SMOKE=1 or
// FLOWDOWN_TEST_MODE=1 (the same flags that gate side-effect dry-runs).
// Returns null if neither file exists OR the workspace can't be located —
// the artifact's defaultConfig is then the only source.
function resolveFlowConfigPath(
  workspaceId: string,
  flowPath: string,
  smokeMode: boolean,
): string | null {
  let workspaceLocalPath: string | null;
  try {
    const row = getDb()
      .prepare("SELECT localPath FROM workspaces WHERE id = ?")
      .get(workspaceId) as { localPath?: string } | undefined;
    workspaceLocalPath = row?.localPath?.trim() || null;
  } catch {
    return null;
  }
  if (!workspaceLocalPath) return null;

  // flowPath in v4 runs is workspace-relative ("flows/<name>/FLOW.md");
  // tolerate both "/" and "\" separators on Windows hosts.
  const normalisedFlowPath = flowPath.replace(/\\/g, "/");
  const flowDir = normalisedFlowPath.includes("/")
    ? normalisedFlowPath.slice(0, normalisedFlowPath.lastIndexOf("/"))
    : "";

  const candidates = smokeMode
    ? ["bindings.smoke.json", "bindings.json"]
    : ["bindings.json"];
  for (const filename of candidates) {
    const absolute = nodePath.resolve(workspaceLocalPath, flowDir, filename);
    try {
      if (nodeFs.existsSync(absolute)) return absolute;
    } catch {
      // fall through to next candidate
    }
  }
  return null;
}

function resolveFlowdownAppDataDir(workspaceId: string, flowName: string): string {
  const root = process.env.FLOWDOWN_APP_DATA_ROOT
    || (process.env.OPENCLAW_STATE_DIR
      ? nodePath.join(process.env.OPENCLAW_STATE_DIR, "flowdown-app-data")
      : nodePath.join(homedir(), ".openclaw", "flowdown-app-data"));
  return nodePath.join(root, safePathPart(workspaceId), safePathPart(flowName));
}

function safePathPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "unknown";
}

// Spawning an artifact passes the input as an env var. Linux's argv/env
// limit (~128KB total) means large payloads like GitHub push events or
// Stripe Connect bodies hit `spawn E2BIG`. When the serialised payload
// would push us close to that, write it to a file under appDataDir and
// pass the path instead. The SDK reads either form (path takes
// precedence). Threshold is deliberately conservative — env-var
// overhead and other allocations eat into the limit.
const INPUT_INLINE_THRESHOLD_BYTES = 32 * 1024;

function serialiseLargeInput(
  value: unknown,
  appDataDir: string,
  runId: string,
  filenameLabel: string,
  opts: { inlineEnv?: string; pathEnv?: string } = {},
): { env: Record<string, string> } {
  const inlineEnv = opts.inlineEnv ?? "EASY_FLOW_INPUT_JSON";
  const pathEnv = opts.pathEnv ?? "EASY_FLOW_INPUT_PATH";
  const json = JSON.stringify(value ?? {});
  if (Buffer.byteLength(json, "utf8") < INPUT_INLINE_THRESHOLD_BYTES) {
    return { env: { [inlineEnv]: json } };
  }
  const inputsDir = nodePath.join(appDataDir, "spawn-inputs");
  try {
    nodeFs.mkdirSync(inputsDir, { recursive: true });
  } catch {
    // fall through; writeFileSync will surface a clearer error
  }
  const filename = `${safePathPart(runId)}.${filenameLabel}.${Date.now()}.json`;
  const path = nodePath.join(inputsDir, filename);
  nodeFs.writeFileSync(path, json, { encoding: "utf8", mode: 0o600 });
  return { env: { [pathEnv]: path } };
}

function ensureExecutableIfPossible(filePath: string): void {
  if (process.platform === "win32") return;
  try {
    const current = nodeFs.statSync(filePath).mode;
    const executableBits = 0o111;
    if ((current & executableBits) === executableBits) return;
    nodeFs.chmodSync(filePath, current | executableBits);
  } catch {
    // Artifacts should prefer `node $FLOWDOWN_CLI_PATH`, but if chmod is not
    // possible the child process will surface the real failure in its events.
  }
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
  // Note: we deliberately do NOT release conversation locks on run end.
  // Each flow run is short-lived (send the prompt, return) but the
  // "conversation is owned by the flow" state persists across runs
  // until the operator replies. Locks expire on their TTL (default 4h)
  // and get refreshed every time the flow sends or processes an
  // inbound on the chat. An artifact that wants to end its ownership
  // earlier should call the (future) flowdown release-conversation
  // command — for now the TTL is the only release path.
}

async function notifyRuntimeError(
  params: StartArtifactRunParams,
  runId: string,
  reason: string,
  error: string | undefined,
  payload: Record<string, unknown>,
): Promise<void> {
  if (!params.onRuntimeError) return;
  await params.onRuntimeError({ runId, reason, error, payload });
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
