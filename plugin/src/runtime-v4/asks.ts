// v4 ask verbs — rt.ask_agent and rt.ask_flow.
//
// Both follow the same pattern:
//   1. Create a pending_asks row with kind/schema/deadlines/metadata.
//   2. Return { correlationId } to the caller immediately.
//   3. Spawn the underlying work asynchronously (callAgent for
//      ask_agent, startArtifactRun for ask_flow).
//   4. When the work completes, validate the result against the schema
//      and publish ask.completed (or ask.failed) onto the bus with
//      the correlationId. The dispatcher then wakes the awaiting run.
//
// ask_human is in mediator.ts (depends on the mediator subagent
// design — Layer 6+).
//
// rt.asks.list is also here as it's the read-side for the same table.

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import type { FlowShape } from "../../../flowdown/lib/types.js";
import { randomUUID } from "node:crypto";
import { createAsk, listAsks as listPendingAsks, markCompleted, markFailed, markTimedOut } from "./pendingAsks.js";
import { publishEvent } from "./eventBus.js";
import { registerRuntimeMethod } from "./registerRuntimeMethod.js";
import type { PendingAskStatus } from "./types.js";
import { parseSkillNames } from "./skills-injection.js";

// rt.ask_agent invokes the same `callAgent` helper that backs the
// `flow.runtime.callAgent` gateway method. We import the function
// directly rather than going through gateway-internal dispatch — the
// OpenClaw plugin api does not expose a `callGatewayMethod` helper, so
// the prior bridge attempt always failed at runtime with
// "gateway internal dispatch not available". In-process import is also
// strictly faster (no JSON round-trip) and gives us the same JSON-
// schema validation + retry semantics.
//
// For ask_flow we delegate to startArtifactRun directly because the parent run
// needs to set parentRunId on the child for correlation.
import { startArtifactRun } from "../flowArtifactRunner.js";
import { getLatestSuccessfulFlowBuild } from "../flowBuildRegistry.js";
import { callAgent } from "../flowRuntimeGateway.js";

type GatewayHandler = (args: {
  params?: Record<string, unknown>;
  respond: (ok: boolean, payload?: unknown) => void;
}) => Promise<void> | void;

const DEFAULT_AGENT_HARD_MS = 5 * 60_000;
const DEFAULT_FLOW_HARD_MS = 24 * 3600_000;
const ASK_LISTING_LIMIT = 100;

export function registerAskVerbs(api: OpenClawPluginApi): void {
  registerRuntimeMethod(api, "flow.runtime.askAgent", async (params) => {
    return askAgent(api, params);
  });

  registerRuntimeMethod(api, "flow.runtime.askFlow", async (params) => {
    return askFlow(api, params);
  });

  registerRuntimeMethod(api, "flow.runtime.asks.list", async (params) => {
    const filter: { ownerRunId?: string; status?: PendingAskStatus; limit?: number } = {};
    if (typeof params.ownerRunId === "string") filter.ownerRunId = params.ownerRunId;
    if (typeof params.status === "string") filter.status = params.status as PendingAskStatus;
    filter.limit = typeof params.limit === "number" ? params.limit : ASK_LISTING_LIMIT;
    return { asks: listPendingAsks(filter) };
  });
}

// ---------------------------------------------------------------------------
// ask_agent
// ---------------------------------------------------------------------------

async function askAgent(api: OpenClawPluginApi, params: Record<string, unknown>): Promise<{ correlationId: string }> {
  const ownerRunId = requiredString(params.runId, "runId");
  const prompt = requiredString(params.prompt, "prompt");
  const schema = requireObject(params.schema, "schema");
  const agent = typeof params.agent === "string" && params.agent.trim() ? params.agent.trim() : "passthrough";
  const hardTimeoutMs = numberOrDefault(params.hardTimeoutMs, DEFAULT_AGENT_HARD_MS);
  const metadata = isPlainObject(params.metadata) ? params.metadata : null;
  const idempotencyKey = typeof params.idempotencyKey === "string" && params.idempotencyKey
    ? params.idempotencyKey
    : undefined;
  // skills: passed through to callAgent which auto-prepends bodies.
  // Same pattern as the rt.callAgentText option. Replaces the v3
  // skillPreamble shape. See engram/2026-05-18-skills-as-runtime-injection.md.
  const skills = parseSkillNames(params.skills);

  const correlationId = idempotencyKey ?? `cor_${randomUUID().replace(/-/g, "")}`;

  const ask = createAsk({
    correlationId,
    kind: "agent",
    ownerRunId,
    ownerStep: typeof params.ownerStep === "string" ? params.ownerStep : null,
    target: { agent },
    goal: prompt.slice(0, 500), // first 500 chars; full prompt isn't goal
    schema,
    idleTimeoutMs: 0, // n/a for agent
    hardTimeoutMs,
    metadata,
  });

  // Fire the agent call asynchronously. When it completes, publish the
  // event matching this correlationId. Failures bubble through as
  // ask.failed; timeouts go through ask.timeout.
  void runAgentCall(api, ask.correlationId, {
    ownerRunId,
    agent,
    prompt,
    schema,
    hardTimeoutMs,
    metadata,
    skills,
  }).catch((err) => {
    markFailed(ask.correlationId, "system_error", { error: String(err) });
    publishEvent({
      type: "ask.failed",
      source: "internal:agent-runner",
      correlationId: ask.correlationId,
      payload: { reason: "system_error", detail: { error: String(err) } },
    });
  });

  return { correlationId: ask.correlationId };
}

async function runAgentCall(
  api: OpenClawPluginApi,
  correlationId: string,
  call: {
    ownerRunId: string;
    agent: string;
    prompt: string;
    schema: Record<string, unknown>;
    hardTimeoutMs: number;
    metadata: Record<string, unknown> | null;
    skills: string[];
  },
): Promise<void> {
  // callAgent runs the prompt against the requested agent via the
  // shared subagent backend. (Earlier this comment referenced
  // spawnFreshMediator — that scaffolding is now deleted; ask_human
  // goes via channel-send + dispatcher inbound match, see
  // planning/flowdown-v5/SKELETON.md § 3c. ask_agent / call_agent
  // are unaffected — they were always a separate primitive for
  // flows that genuinely want LLM judgement.)
  // Signature: { runId, agentId, prompt, responseFormat,
  // maxValidationAttempts, timeoutMs, skills? }. Returns { status, text,
  // data, timedOut, validation? }. When `skills` is non-empty the
  // gateway resolves bodies and auto-prepends them to the prompt.
  const result = await invokeCallAgent(api, {
    runId: call.ownerRunId,
    agentId: call.agent,
    prompt: call.prompt,
    timeoutMs: call.hardTimeoutMs,
    responseFormat: { type: "json_schema", name: "askAgentSchema", schema: call.schema },
    maxValidationAttempts: 2,
    metadata: call.metadata,
    ...(call.skills.length > 0 ? { skills: call.skills } : {}),
  });

  // Map v3 result → ask outcome.
  if (result.status === "completed" && result.data != null) {
    markCompleted(correlationId, result.data as Record<string, unknown>);
    publishEvent({
      type: "ask.completed",
      source: "internal:agent-runner",
      correlationId,
      payload: { ...(result.data as Record<string, unknown>), metadata: call.metadata },
    });
    return;
  }
  if (result.status === "timed_out") {
    markTimedOut(correlationId, "hard_deadline");
    publishEvent({
      type: "ask.timeout",
      source: "internal:agent-runner",
      correlationId,
      payload: { reason: "hard_deadline" },
    });
    return;
  }
  if (result.status === "invalid_response") {
    markFailed(correlationId, "validation_exhausted", { validation: result.validation });
    publishEvent({
      type: "ask.failed",
      source: "internal:agent-runner",
      correlationId,
      payload: { reason: "validation_exhausted", detail: { validation: result.validation } },
    });
    return;
  }
  // Anything else is a generic failure.
  markFailed(correlationId, "agent_failed", { detail: result });
  publishEvent({
    type: "ask.failed",
    source: "internal:agent-runner",
    correlationId,
    payload: { reason: "agent_failed", detail: result as Record<string, unknown> },
  });
}

/**
 * In-process invocation of `callAgent` (the same function the
 * `flow.runtime.callAgent` gateway method registers). Same JSON-schema
 * validation + retry semantics; no gateway round-trip.
 */
async function invokeCallAgent(
  api: OpenClawPluginApi,
  args: Record<string, unknown>,
): Promise<{
  status: string;
  text?: string | null;
  data?: unknown;
  timedOut?: boolean;
  validation?: unknown;
}> {
  // Direct in-process call. callAgent is exported from flowRuntimeGateway
  // and runs the prompt against the requested agent via the existing
  // subagent backend (plugin-runtime or loopback-gateway), with JSON-
  // schema validation + retry for structured responses.
  return (await callAgent(api, args)) as {
    status: string;
    text?: string | null;
    data?: unknown;
    timedOut?: boolean;
    validation?: unknown;
  };
}

// ---------------------------------------------------------------------------
// ask_flow
// ---------------------------------------------------------------------------

async function askFlow(api: OpenClawPluginApi, params: Record<string, unknown>): Promise<{ correlationId: string }> {
  const parentRunId = requiredString(params.runId, "runId");
  const flowName = requiredString(params.flowName, "flowName");
  const input = isPlainObject(params.input) ? params.input : {};
  const schema = requireObject(params.schema, "schema");
  const hardTimeoutMs = numberOrDefault(params.hardTimeoutMs, DEFAULT_FLOW_HARD_MS);
  const metadata = isPlainObject(params.metadata) ? params.metadata : null;
  const callerStep = typeof params.callerStep === "string" ? params.callerStep : null;
  const idempotencyKey = typeof params.idempotencyKey === "string" && params.idempotencyKey
    ? params.idempotencyKey
    : undefined;

  // The child needs to be the latest accepted build for flowName in the
  // parent's workspace. Look it up.
  const parentRun = await getRunBrief(api, parentRunId);
  const workspaceId = parentRun?.workspaceId;
  if (!workspaceId) throw new Error(`could not resolve workspace for parent run ${parentRunId}`);
  const build = getLatestSuccessfulFlowBuild({ workspaceId, flowName });
  if (!build) throw new Error(`no accepted build for flow "${flowName}" in workspace ${workspaceId}`);
  if (!build.artifactAvailable) throw new Error(`accepted build ${build.id} has no artifact files`);

  // Same gate as flow_runs_start: child must have opted into direct
  // invocation via `## Entry Point`. ask_flow IS a direct call from
  // the parent's perspective — the child receives EASY_INVOCATION_REASON
  // ="direct" and rt.input via the entry-point contract. A trigger-only
  // child has no "direct" branch and would silently no-op.
  if (!build.entryPointInputSchema) {
    throw new Error(
      `flow "${flowName}" is not direct-callable — its source has no '## Entry Point' section. ` +
        `ask_flow requires the child flow to declare an entry point. Add one to the FLOW.md and recompile.`,
    );
  }

  // Validate input against the child's schema BEFORE creating the ask
  // so the parent surfaces shape errors synchronously, not as an async
  // ask.failed event after the child run starts.
  const inputValidation = validateInputAgainstEpSchema(input, build.entryPointInputSchema);
  if (!inputValidation.ok) {
    throw new Error(
      `ask_flow input does not match the entryPointInputSchema for "${flowName}": ${inputValidation.errors.join("; ")}`,
    );
  }

  const correlationId = idempotencyKey ?? `cor_${randomUUID().replace(/-/g, "")}`;

  const ask = createAsk({
    correlationId,
    kind: "flow",
    ownerRunId: parentRunId,
    ownerStep: callerStep,
    target: { flowName, buildId: build.id, workspaceId },
    goal: `Run flow ${flowName}`,
    schema,
    idleTimeoutMs: 0,
    hardTimeoutMs,
    metadata,
  });

  void startSubFlow({
    correlationId: ask.correlationId,
    parentRunId,
    workspaceId,
    flowName,
    flowPath: build.flowPath,
    artifact: build.artifact as unknown as Record<string, unknown>,
    shape: build.shape,
    buildId: build.id,
    sourceHash: build.sourceHash,
    input,
    callerStep,
    schema,
    metadata,
  }).catch((err) => {
    markFailed(ask.correlationId, "system_error", { error: String(err) });
    publishEvent({
      type: "ask.failed",
      source: "internal:sub-flow-runner",
      correlationId: ask.correlationId,
      payload: { reason: "system_error", detail: { error: String(err) } },
    });
  });

  return { correlationId: ask.correlationId };
}

async function startSubFlow(params: {
  correlationId: string;
  parentRunId: string;
  workspaceId: string;
  flowName: string;
  flowPath: string;
  artifact: Record<string, unknown>;
  shape: FlowShape;
  buildId: string;
  sourceHash: string | null;
  input: Record<string, unknown>;
  callerStep: string | null;
  schema: Record<string, unknown>;
  metadata: Record<string, unknown> | null;
}): Promise<void> {
  const childRun = await startArtifactRun({
    workspaceId: params.workspaceId,
    flowName: params.flowName,
    flowPath: params.flowPath,
    artifact: params.artifact as unknown as Parameters<typeof startArtifactRun>[0]["artifact"],
    shape: params.shape,
    input: params.input,
    parentRunId: params.parentRunId,
    callerStep: params.callerStep,
    triggeredBy: { kind: "ask_flow", ref: params.correlationId },
    invocationReason: "direct",
    buildId: params.buildId,
    sourceHash: params.sourceHash,
  });

  // The child runs independently. Hook into its result publication by
  // watching for its terminal status. The simplest implementation is a
  // poll: every 500ms check getRun(childRun.id) until terminal, then
  // map the result to ask.completed / ask.failed.
  //
  // A future refinement subscribes to the child run's transition events
  // for instant resume. For now polling is fine — child runs end with
  // a clean rt.result call which writes the run record quickly.
  pollChildToCompletion(params.correlationId, childRun.id, params.metadata).catch((err) => {
    markFailed(params.correlationId, "system_error", { error: String(err) });
    publishEvent({
      type: "ask.failed",
      source: "internal:sub-flow-runner",
      correlationId: params.correlationId,
      payload: { reason: "system_error", detail: { error: String(err) } },
    });
  });
}

async function pollChildToCompletion(
  correlationId: string,
  childRunId: string,
  metadata: Record<string, unknown> | null,
): Promise<void> {
  const { getRun } = await import("../flowRegistry.js");
  while (true) {
    const child = getRun(childRunId);
    if (!child) {
      markFailed(correlationId, "child_run_lost", { childRunId });
      publishEvent({
        type: "ask.failed",
        source: "internal:sub-flow-runner",
        correlationId,
        payload: { reason: "child_run_lost", detail: { childRunId } },
      });
      return;
    }
    const status = child.status;
    if (status === "completed") {
      const data = (child as any).result ?? null;
      const payload: Record<string, unknown> = isPlainObject(data) ? { ...data, metadata } : { result: data, metadata };
      markCompleted(correlationId, payload);
      publishEvent({
        type: "ask.completed",
        source: "internal:sub-flow-runner",
        correlationId,
        payload,
      });
      return;
    }
    if (status === "failed" || status === "stopped" || status === "cancelled") {
      markFailed(correlationId, `child_${status}`, { childRunId, reason: child.terminalReason });
      publishEvent({
        type: "ask.failed",
        source: "internal:sub-flow-runner",
        correlationId,
        payload: { reason: `child_${status}`, detail: { childRunId, terminalReason: child.terminalReason } },
      });
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

async function getRunBrief(_api: OpenClawPluginApi, runId: string): Promise<{ workspaceId: string } | null> {
  const { getRun } = await import("../flowRegistry.js");
  const run = getRun(runId);
  if (!run) return null;
  return { workspaceId: run.workspaceId };
}

// ---------------------------------------------------------------------------
// helpers (kept independent from verbs.ts to avoid cross-imports)
// ---------------------------------------------------------------------------

function wrap(handler: (params: Record<string, unknown>) => Promise<unknown>): GatewayHandler {
  return async ({ params, respond }) => {
    try {
      const payload = await handler((params ?? {}) as Record<string, unknown>);
      respond(true, payload);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      respond(false, { error: "flow_runtime_error", message });
    }
  };
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} is required (string)`);
  }
  return value.trim();
}

function requireObject(value: unknown, name: string): Record<string, unknown> {
  if (!isPlainObject(value)) throw new Error(`${name} is required (object)`);
  return value;
}

function numberOrDefault(value: unknown, fallback: number): number {
  if (value == null) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error("timeoutMs must be a finite number");
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Minimal JSON-Schema-ish gate for ask_flow input. Mirrors the helper
// in runtime-v4/flowRunsTool.ts (kept local rather than imported to
// avoid a cross-module dep). Catches the obvious shape errors before
// the child run spawns; the child re-validates via
// validateEntryPointInput from flowdown-runtime/helpers.
function validateInputAgainstEpSchema(
  input: Record<string, unknown>,
  schema: Record<string, unknown>,
): { ok: true } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const properties = isPlainObject(schema.properties) ? (schema.properties as Record<string, unknown>) : {};
  const required = Array.isArray(schema.required) ? (schema.required as unknown[]).filter((r) => typeof r === "string") as string[] : [];
  const additionalProps = schema.additionalProperties !== false;

  for (const name of required) {
    if (!(name in input)) errors.push(`missing required field "${name}"`);
  }
  for (const [name, value] of Object.entries(input)) {
    const propSchema = properties[name];
    if (!propSchema) {
      if (!additionalProps) errors.push(`unknown field "${name}" (additionalProperties: false)`);
      continue;
    }
    if (!isPlainObject(propSchema)) continue;
    const expectedType = typeof propSchema.type === "string" ? propSchema.type : null;
    if (expectedType && !_matchesType(value, expectedType)) {
      errors.push(`field "${name}" expected type ${expectedType}, got ${_actualType(value)}`);
    }
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

function _matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case "string":  return typeof value === "string";
    case "number":  return typeof value === "number" && !Number.isNaN(value);
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "boolean": return typeof value === "boolean";
    case "array":   return Array.isArray(value);
    case "object":  return isPlainObject(value);
    case "null":    return value === null;
    default:        return true;
  }
}

function _actualType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}
