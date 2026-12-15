/**
 * Flow v6 — the per-shape execution seam.
 *
 * A flow declares a SHAPE (state-machine | agent | llm-stepped). Every shape
 * shares the same platform — triggers, catalogue, runs, lifecycle, viewer —
 * and the ONLY part that differs per shape is HOW a run is actually executed.
 * That difference is captured here: a `FlowShapeExecutor` per shape, looked up
 * from a registry and dispatched on `shape`.
 *
 * The runtime needs exactly two operations per shape:
 *  - start  — begin a brand-new run (mint the run row, then run it),
 *  - resume — wake an existing suspended run with a matched event.
 *
 * In v6 Slice 1 only the state-machine executor is registered (today's
 * spawn-`artifact.mjs` path, registered behaviour-preserving by
 * `artifact-runner`). The agent + llm-stepped executors plug in later
 * (Slices 3 + 4) WITHOUT touching the shared layer. The interface is allowed
 * to evolve as those shapes land — see private-repo/1p/plans/flowdown-v6/sections/02-platform.md.
 *
 * This module holds only the interface + registry. The concrete state-machine
 * executor lives in `artifact-runner` (which type-imports the param shapes),
 * so the runtime import here is one-way and there is no cycle.
 */

import type { MessageOrigin } from "../../sessions/message-origin.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { FlowArtifactSpec } from "../builds/artifact-spec.js";
import { DEFAULT_FLOW_SHAPE, type FlowShape, type FlowRun } from "../lib/types.js";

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
  /** The starter's origin when it caps the build's maker (`CreateRunParams.starterOrigin`); runtime-written only. */
  starterOrigin?: MessageOrigin | null;
  /**
   * Sets `PLAYER_ONE_INVOCATION_REASON` on the first invocation. Default
   * "trigger" (artifact was fired by an external provider). Pass
   * "direct" when an agent or operator started the run with explicit
   * input via flow_runs_start (the flow's declared `## Entry Point`).
   */
  invocationReason?: "trigger" | "direct";
  runtimeGrant?: {
    allowedMethods?: string[];
    agents?: string[];
    enforceAskAgentGrant?: boolean;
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

export interface ResumeArtifactRunParams {
  runId: string;
  /** The matched event payload that woke this resume. */
  resumeEvent: {
    matchedAwait: { kind: string; id?: string };
    event: Record<string, unknown>;
  };
  gatewayUrl?: string;
}

export interface FlowShapeExecutor {
  /** The shape this executor handles. */
  readonly shape: FlowShape;
  /** Begin a brand-new run. The executor mints the run (via createRun, which
   *  stamps shape + run identity) and starts its work. */
  start(params: StartArtifactRunParams): Promise<FlowRun>;
  /** Wake an existing suspended run with the event that matched its wait. */
  resume(params: ResumeArtifactRunParams): Promise<FlowRun>;
}

/**
 * The registered executors, on a global slot rather than at module scope.
 *
 * This map is what turns a run's recorded shape into the code that runs it,
 * and it is populated by a side effect: the artifact runner registers the
 * state-machine executor when its module is evaluated. Through the seam this
 * module is evaluated twice, and the registrar and the reader would then be
 * looking at different maps -- so `getShapeExecutor` finds nothing, falls back
 * to nothing, and THROWS "no flow shape executor registered". Every run start
 * on that side fails, and the message points at the shape rather than at the
 * graph, which is the last place anyone would look.
 */
const EXECUTORS_KEY = Symbol.for("player-one.flowdown.runtime.shape-executors");

function executorMap(): Map<FlowShape, FlowShapeExecutor> {
  return resolveGlobalSingleton(EXECUTORS_KEY, () => new Map<FlowShape, FlowShapeExecutor>());
}

/** Register a shape's executor. Called once per shape at module load. */
export function registerShapeExecutor(executor: FlowShapeExecutor): void {
  executorMap().set(executor.shape, executor);
}

/**
 * Resolve the executor for a shape. Unknown / null shapes fall back to the
 * default (state-machine) so legacy rows and un-stamped builds keep running.
 */
export function getShapeExecutor(shape: FlowShape | null | undefined): FlowShapeExecutor {
  const resolved = shape ?? DEFAULT_FLOW_SHAPE;
  const executor = executorMap().get(resolved) ?? executorMap().get(DEFAULT_FLOW_SHAPE);
  if (!executor) {
    throw new Error(`no flow shape executor registered (shape="${resolved}")`);
  }
  return executor;
}

/** Whether an executor is registered for the given shape (no fallback). */
export function hasShapeExecutor(shape: FlowShape): boolean {
  return executorMap().has(shape);
}
