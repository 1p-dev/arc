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

import { randomUUID } from "node:crypto";
import {
  FLOWDOWN_ACCEPTANCE_AGENT_FIXTURES_ENV,
  FLOWDOWN_ACCEPTANCE_REQUIRE_AGENT_FIXTURES_ENV,
} from "../../../flowdown/builds/acceptance.js";
import {
  isOperatorBuildlessFlowRun,
  readFlowRunMakerOrigin,
  readFlowRunStarterOrigin,
} from "../../../flowdown/builds/maker-origin.js";
import { getLatestSuccessfulFlowBuild } from "../../../flowdown/builds/registry.js";
import type { FlowShape } from "../../../flowdown/lib/types.js";
import { startArtifactRun } from "../../../flowdown/runtime/artifact-runner.js";
import { carryOutsideTextToParent } from "../../../flowdown/runtime/email-run.js";
import { publishEvent } from "../../../flowdown/runtime/event-bus.js";
import {
  createAsk,
  getAskByCorrelationId,
  isTerminalAskStatus,
  listAsks as listPendingAsks,
  markTimedOut,
  markCompleted,
  markFailed,
} from "../../../flowdown/runtime/pending-asks.js";
import type { PendingAskStatus } from "../../../flowdown/runtime/types.js";
import { truncateForModel } from "../../../infra/truncate-for-model.js";
import type { PlayerOnePluginApi } from "../../../plugins/types.js";
import type { MessageOrigin } from "../../../sessions/message-origin.js";
// rt.ask_agent invokes the same `callAgent` helper that backs the
// `flow.runtime.callAgent` gateway method. We import the function
// directly rather than going through gateway-internal dispatch — the
// Player One plugin api does not expose a `callGatewayMethod` helper, so
// the prior bridge attempt always failed at runtime with
// "runtime internal dispatch not available". In-process import is also
// strictly faster (no JSON round-trip) and gives us the same JSON-
// schema validation + retry semantics.
//
// For ask_flow we delegate to startArtifactRun directly because the parent run
// needs to set parentRunId on the child for correlation.
import { callAgent, validateJsonSchema } from "../flowRuntimeGateway.js";
import { registerRuntimeMethod } from "./registerRuntimeMethod.js";
import { parseSkillNames } from "./skills-injection.js";

const DEFAULT_AGENT_HARD_MS = 5 * 60_000;
const DEFAULT_FLOW_HARD_MS = 24 * 3600_000;
// How often an acceptance fixture checks whether its parent has suspended on
// the ask. This is a poll cadence, not a lifetime: the ask's own hard deadline
// bounds delivery (deliverAcceptanceAskFlowFixture). It starts quick, because
// a parent usually registers its wait within a second or two, and backs off so
// that a parent that takes minutes costs a few reads a second.
const ACCEPTANCE_FIXTURE_POLL_MIN_MS = 25;
const ACCEPTANCE_FIXTURE_POLL_MAX_MS = 250;
const ASK_LISTING_LIMIT = 100;

export function registerAskVerbs(api: PlayerOnePluginApi): void {
  registerRuntimeMethod(api, "flow.runtime.askAgent", async (params) => {
    return askAgent(api, params);
  });

  registerRuntimeMethod(api, "flow.runtime.askFlow", async (params) => {
    return askFlow(api, params);
  });

  registerRuntimeMethod(api, "flow.runtime.asks.list", async (params) => {
    const filter: { ownerRunId?: string; status?: PendingAskStatus; limit?: number } = {};
    if (typeof params.ownerRunId === "string") {
      filter.ownerRunId = params.ownerRunId;
    }
    if (typeof params.status === "string") {
      filter.status = params.status as PendingAskStatus;
    }
    filter.limit = typeof params.limit === "number" ? params.limit : ASK_LISTING_LIMIT;
    return { asks: listPendingAsks(filter) };
  });
}

// ---------------------------------------------------------------------------
// ask_agent
// ---------------------------------------------------------------------------

async function askAgent(api: PlayerOnePluginApi, params: Record<string, unknown>): Promise<{ correlationId: string }> {
  const ownerRunId = requiredString(params.runId, "runId");
  const prompt = requiredString(params.prompt, "prompt");
  const schema = requireObject(params.schema, "schema");
  const agent = typeof params.agent === "string" && params.agent.trim() ? params.agent.trim() : "passthrough";
  const hardTimeoutMs = numberOrDefault(params.hardTimeoutMs, DEFAULT_AGENT_HARD_MS);
  const metadata = isPlainObject(params.metadata) ? params.metadata : null;
  const idempotencyKey =
    typeof params.idempotencyKey === "string" && params.idempotencyKey ? params.idempotencyKey : undefined;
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
    // The goal is an excerpt of the prompt, not the prompt. Say so, or a
    // reader treats a cut goal as the whole ask.
    goal: truncateForModel(prompt, 500, { what: "goal" }),
    schema,
    // No idle timer: only the hard timeout ends an agent ask.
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
    // The local bridge proved the call came from the run it names (`registerRuntimeMethod`); only then may the run's
    // question count as the owner's for a model that runs as a program here (`flow-cli-door.ts`).
    provedRun: params.__grantValidated === true,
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
  api: PlayerOnePluginApi,
  correlationId: string,
  call: {
    ownerRunId: string;
    agent: string;
    prompt: string;
    schema: Record<string, unknown>;
    hardTimeoutMs: number;
    metadata: Record<string, unknown> | null;
    skills: string[];
    provedRun: boolean;
  },
): Promise<void> {
  // callAgent runs the prompt against the requested agent via the
  // shared subagent backend. (Earlier this comment referenced
  // spawnFreshMediator — that scaffolding is now deleted; ask_human
  // goes via channel-send + dispatcher inbound match, see
  // private-repo/1p/plans/flowdown-v5/ § 3c. ask_agent / call_agent
  // are unaffected — they were always a separate primitive for
  // flows that genuinely want LLM judgement.)
  // Signature: { runId, agentId, prompt, responseFormat,
  // maxValidationAttempts, timeoutMs, skills? }. Returns { status, text,
  // data, timedOut, validation? }. When `skills` is non-empty the
  // runtime resolves bodies and auto-prepends them to the prompt.
  const result = await invokeCallAgent(
    api,
    {
      runId: call.ownerRunId,
      agentId: call.agent,
      prompt: call.prompt,
      timeoutMs: call.hardTimeoutMs,
      responseFormat: { type: "json_schema", name: "askAgentSchema", schema: call.schema },
      maxValidationAttempts: 2,
      metadata: call.metadata,
      ...(call.skills.length > 0 ? { skills: call.skills } : {}),
    },
    call.provedRun,
  );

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
 * validation + retry semantics; no runtime round-trip.
 */
async function invokeCallAgent(
  api: PlayerOnePluginApi,
  args: Record<string, unknown>,
  provedRun: boolean,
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
  return (await callAgent(api, args, { ownerFlowAsk: provedRun })) as {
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

export async function askFlow(
  api: PlayerOnePluginApi,
  params: Record<string, unknown>,
): Promise<{ correlationId: string }> {
  const parentRunId = requiredString(params.runId, "runId");
  const flowName = requiredString(params.flowName, "flowName");
  const input = isPlainObject(params.input) ? params.input : {};
  const schema = requireObject(params.schema, "schema");
  const hardTimeoutMs = numberOrDefault(params.hardTimeoutMs, DEFAULT_FLOW_HARD_MS);
  const metadata = isPlainObject(params.metadata) ? params.metadata : null;
  const callerStep = typeof params.callerStep === "string" ? params.callerStep : null;
  const idempotencyKey =
    typeof params.idempotencyKey === "string" && params.idempotencyKey ? params.idempotencyKey : undefined;

  const parentRun = await getRunBrief(api, parentRunId);
  const workspaceId = parentRun?.workspaceId;
  if (!workspaceId) {
    throw new Error(`could not resolve workspace for parent run ${parentRunId}`);
  }

  const acceptanceFixture = resolveAcceptanceAskFlowFixture({
    parentRun,
    flowName,
    callerStep,
  });
  if (acceptanceFixture.error) {
    throw new Error(acceptanceFixture.error);
  }
  let acceptancePayload: Record<string, unknown> | null = null;
  if (acceptanceFixture.enabled) {
    if (!isPlainObject(acceptanceFixture.payload)) {
      throw new Error(
        `Flowdown acceptance sub-flow fixture "${acceptanceFixture.marker}" must contain an object payload.`,
      );
    }
    const fixtureValidation = validateJsonSchema(acceptanceFixture.payload, schema);
    if (!fixtureValidation.valid) {
      throw new Error(
        `Flowdown acceptance sub-flow fixture "${acceptanceFixture.marker}" does not match the ask_flow result schema: ${fixtureValidation.errors.join("; ")}`,
      );
    }
    acceptancePayload = acceptanceFixture.payload;
  }

  // Modern acceptance resolves the sub-flow call entirely from its exact
  // case-local fixture. It must not depend on a live child build or provider.
  // Only the legacy/live path looks up and validates the executable child.
  const build = acceptancePayload ? null : getLatestSuccessfulFlowBuild({ workspaceId, flowName });
  if (!acceptancePayload) {
    if (!build) {
      throw new Error(`no accepted build for flow "${flowName}" in workspace ${workspaceId}`);
    }
    if (!build.artifactAvailable) {
      throw new Error(`accepted build ${build.id} has no artifact files`);
    }
    if (!build.entryPointInputSchema) {
      throw new Error(
        `flow "${flowName}" is not direct-callable — its source has no '## Entry Point' section. ` +
          `ask_flow requires the child flow to declare an entry point. Add one to the FLOW.md and recompile.`,
      );
    }
    const inputValidation = validateInputAgainstEpSchema(input, build.entryPointInputSchema);
    if (!inputValidation.ok) {
      throw new Error(
        `ask_flow input does not match the entryPointInputSchema for "${flowName}": ${inputValidation.errors.join("; ")}`,
      );
    }
  }

  const correlationId = idempotencyKey ?? `cor_${randomUUID().replace(/-/g, "")}`;

  const ask = createAsk({
    correlationId,
    kind: "flow",
    ownerRunId: parentRunId,
    ownerStep: callerStep,
    target: {
      flowName,
      buildId: build?.id ?? null,
      workspaceId,
      ...(acceptancePayload ? { acceptanceFixture: acceptanceFixture.marker } : {}),
    },
    goal: `Run flow ${flowName}`,
    schema,
    // No idle timer: only the hard timeout ends a flow ask.
    hardTimeoutMs,
    metadata,
  });

  if (acceptancePayload) {
    const payload = acceptancePayload;
    void deliverAcceptanceAskFlowFixture({
      ownerRunId: parentRunId,
      correlationId: ask.correlationId,
      payload,
      metadata,
    }).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      markFailed(ask.correlationId, "acceptance_fixture_delivery_failed", { error: message });
      publishEvent({
        type: "ask.failed",
        source: "internal:acceptance-fixture",
        correlationId: ask.correlationId,
        payload: { reason: "acceptance_fixture_delivery_failed", detail: { error: message } },
      });
    });
    return { correlationId: ask.correlationId };
  }

  void startSubFlow({
    correlationId: ask.correlationId,
    parentRunId,
    workspaceId,
    flowName,
    flowPath: build!.flowPath,
    artifact: build!.artifact as unknown as Record<string, unknown>,
    shape: build!.shape,
    buildId: build!.id,
    sourceHash: build!.sourceHash,
    input,
    callerStep,
    schema,
    metadata,
    acceptanceEnvironment: acceptanceEnvironmentFromRun(parentRun),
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
  acceptanceEnvironment: Record<string, string> | null;
}): Promise<void> {
  const artifactEnv = isPlainObject(params.artifact.env)
    ? Object.fromEntries(
        Object.entries(params.artifact.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
      )
    : {};
  // Carry any non-owner restriction from the parent run onto the child run so an
  // outside-made, unknown-maker, or non-owner-started parent cannot reach agents
  // or earn the operator maker stamp through an owner-made child flow. A buildless run the runtime stamped the
  // operator's (an owner's explicit-artifact `flow.runs.start`, a legacy smoke run) has no build maker to read, and is
  // the operator's as a run grants read it (`flowdown/runtime/grants.ts`).
  const parentEffectiveOrigin = readFlowRunMakerOrigin(params.parentRunId);
  const parentStarterOrigin = readFlowRunStarterOrigin(params.parentRunId);
  const inheritedStarterOrigin: MessageOrigin | null =
    parentEffectiveOrigin === "operator" || isOperatorBuildlessFlowRun(params.parentRunId)
      ? null
      : (parentEffectiveOrigin ??
        (parentStarterOrigin && parentStarterOrigin !== "operator" ? parentStarterOrigin : "api"));

  const childRun = await startArtifactRun({
    workspaceId: params.workspaceId,
    flowName: params.flowName,
    flowPath: params.flowPath,
    artifact: {
      ...params.artifact,
      ...(params.acceptanceEnvironment ? { env: { ...artifactEnv, ...params.acceptanceEnvironment } } : {}),
    } as unknown as Parameters<typeof startArtifactRun>[0]["artifact"],
    shape: params.shape,
    input: params.input,
    parentRunId: params.parentRunId,
    starterOrigin: inheritedStarterOrigin,
    callerStep: params.callerStep,
    triggeredBy: params.acceptanceEnvironment
      ? { kind: "validation", ref: "flow.build.acceptance_smoke" }
      : { kind: "ask_flow", ref: params.correlationId },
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
  pollChildToCompletion(params.correlationId, childRun.id, params.parentRunId, params.metadata).catch((err) => {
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
  parentRunId: string,
  metadata: Record<string, unknown> | null,
): Promise<void> {
  const { getRun } = await import("../../../flowdown/store/runs.js");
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
      carryOutsideTextToParent(child, parentRunId);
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
      // The reason can quote what the child read, as an answer can.
      carryOutsideTextToParent(child, parentRunId);
      markFailed(correlationId, `child_${status}`, { childRunId, reason: child.terminalReason });
      publishEvent({
        type: "ask.failed",
        source: "internal:sub-flow-runner",
        correlationId,
        payload: {
          reason: `child_${status}`,
          detail: { childRunId, terminalReason: child.terminalReason },
        },
      });
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

export const __asksTesting = { pollChildToCompletion };

interface RunBrief {
  workspaceId: string;
  triggeredBy?: unknown;
  artifactSnapshot?: unknown;
}

async function getRunBrief(_api: PlayerOnePluginApi, runId: string): Promise<RunBrief | null> {
  const { getRun } = await import("../../../flowdown/store/runs.js");
  const run = getRun(runId);
  if (!run) {
    return null;
  }
  return {
    workspaceId: run.workspaceId,
    triggeredBy: run.triggeredBy,
    artifactSnapshot: run.artifactSnapshot,
  };
}

// ---------------------------------------------------------------------------
// helpers (kept independent from verbs.ts to avoid cross-imports)
// ---------------------------------------------------------------------------

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} is required (string)`);
  }
  return value.trim();
}

function requireObject(value: unknown, name: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new Error(`${name} is required (object)`);
  }
  return value;
}

function numberOrDefault(value: unknown, fallback: number): number {
  if (value == null) {
    return fallback;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error("timeoutMs must be a finite number");
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

type AcceptanceAskFlowFixture = {
  enabled: boolean;
  marker: string;
  payload?: unknown;
  error?: string;
};

function resolveAcceptanceAskFlowFixture(params: {
  parentRun: RunBrief;
  flowName: string;
  callerStep: string | null;
}): AcceptanceAskFlowFixture {
  const triggeredBy = isPlainObject(params.parentRun.triggeredBy) ? params.parentRun.triggeredBy : null;
  if (triggeredBy?.kind !== "validation" || triggeredBy.ref !== "flow.build.acceptance_smoke") {
    return { enabled: false, marker: `ask_flow:flowName=${params.flowName}` };
  }

  const artifact = isPlainObject(params.parentRun.artifactSnapshot) ? params.parentRun.artifactSnapshot : null;
  const env = artifact && isPlainObject(artifact.env) ? artifact.env : null;
  const required = env?.[FLOWDOWN_ACCEPTANCE_REQUIRE_AGENT_FIXTURES_ENV] === "1";
  const raw = env?.[FLOWDOWN_ACCEPTANCE_AGENT_FIXTURES_ENV];
  let fixtures: Array<{ marker: string; payload: unknown }> = [];
  if (typeof raw === "string" && raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) {
        throw new Error("expected an array");
      }
      fixtures = parsed.map((value, index) => {
        if (!isPlainObject(value) || typeof value.marker !== "string" || !Object.hasOwn(value, "payload")) {
          throw new Error(`fixture ${index + 1} is invalid`);
        }
        return { marker: value.marker, payload: value.payload };
      });
    } catch (error) {
      return {
        enabled: true,
        marker: `ask_flow:flowName=${params.flowName}`,
        error: `Flowdown acceptance fixtures are invalid: ${(error as Error).message}.`,
      };
    }
  }

  const baseMarker = `ask_flow:flowName=${params.flowName}`;
  const stepMarker = params.callerStep ? `${baseMarker}:step=${params.callerStep}` : null;
  const fixture =
    fixtures.find((candidate) => candidate.marker === stepMarker) ??
    fixtures.find((candidate) => candidate.marker === baseMarker);
  if (fixture) {
    return { enabled: true, marker: fixture.marker, payload: fixture.payload };
  }
  if (!required) {
    return { enabled: false, marker: stepMarker ?? baseMarker };
  }
  const marker = stepMarker ?? baseMarker;
  return {
    enabled: true,
    marker,
    error: `Flowdown acceptance reached sub-flow call "${marker}" with no exact case-local fixture. Add { "for": "${marker}", "payload": <schema-valid result> } to this smokeRuns case's tape.`,
  };
}

function acceptanceEnvironmentFromRun(run: RunBrief): Record<string, string> | null {
  const triggeredBy = isPlainObject(run.triggeredBy) ? run.triggeredBy : null;
  if (triggeredBy?.kind !== "validation" || triggeredBy.ref !== "flow.build.acceptance_smoke") {
    return null;
  }
  const artifact = isPlainObject(run.artifactSnapshot) ? run.artifactSnapshot : null;
  const env = artifact && isPlainObject(artifact.env) ? artifact.env : null;
  if (!env) {
    return null;
  }
  const inherited: Record<string, string> = {};
  for (const key of [
    "FLOWDOWN_TEST_MODE",
    "FLOWDOWN_ACCEPTANCE_SMOKE",
    "FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS",
    FLOWDOWN_ACCEPTANCE_AGENT_FIXTURES_ENV,
    FLOWDOWN_ACCEPTANCE_REQUIRE_AGENT_FIXTURES_ENV,
  ]) {
    if (typeof env[key] === "string") {
      inherited[key] = env[key];
    }
  }
  return Object.keys(inherited).length > 0 ? inherited : null;
}

/**
 * Settle an acceptance ask_flow from its fixture once the parent is suspended
 * on the ask's correlation. Publishing earlier would reach no wait, because the
 * dispatcher only matches waits that exist, and the completion would be lost.
 *
 * The ask's own lifetime bounds the wait for that suspension. The parent has
 * to receive the askFlow reply and then register its wait, and that round trip
 * has no fixed length, so a fixed allowance can be spent before it ends
 * (#891). So delivery gives up only
 * when the ask is settled some other way (its hard deadline swept, cancelled,
 * or delivered by a duplicate call on the same correlation), when its hard
 * deadline has passed (the sweep times it out as `hard_deadline`, the one
 * owner of ask timeouts), or when the parent run ends first, which fails the
 * ask.
 */
async function deliverAcceptanceAskFlowFixture(params: {
  ownerRunId: string;
  correlationId: string;
  payload: Record<string, unknown>;
  metadata: Record<string, unknown> | null;
}): Promise<void> {
  // Both names now come from one module: the run store and the run-wait store
  // are both behind the seam, so the Promise.all that fetched two is one await.
  const [{ getRun }, { listOpenWaits }] = await Promise.all([
    import("../../../flowdown/store/runs.js"),
    import("../../../flowdown/runtime/run-waits.js"),
  ]);
  let pollMs = ACCEPTANCE_FIXTURE_POLL_MIN_MS;
  while (true) {
    const ask = getAskByCorrelationId(params.correlationId);
    if (!ask || isTerminalAskStatus(ask.status) || Date.now() >= Date.parse(ask.hardDeadline)) {
      return;
    }
    const run = getRun(params.ownerRunId);
    if (!run) {
      throw new Error(`acceptance owner run not found: ${params.ownerRunId}`);
    }
    if (["completed", "failed", "stopped", "cancelled"].includes(run.status)) {
      throw new Error(`acceptance owner run ended before awaiting sub-flow fixture ${params.correlationId}`);
    }
    const waitReady =
      run.status === "suspended" &&
      listOpenWaits({ runId: params.ownerRunId }).some((wait) =>
        matcherContainsCorrelation(wait.matcher, params.correlationId),
      );
    if (waitReady) {
      markCompleted(params.correlationId, params.payload);
      publishEvent({
        type: "ask.completed",
        source: "internal:acceptance-fixture",
        correlationId: params.correlationId,
        payload: { ...params.payload, metadata: params.metadata },
      });
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    pollMs = Math.min(pollMs * 2, ACCEPTANCE_FIXTURE_POLL_MAX_MS);
  }
}

function matcherContainsCorrelation(matcher: unknown, correlationId: string): boolean {
  if (!isPlainObject(matcher)) {
    return false;
  }
  if (matcher.kind === "correlation") {
    return matcher.id === correlationId;
  }
  if (matcher.kind !== "any_of" || !Array.isArray(matcher.matchers)) {
    return false;
  }
  return matcher.matchers.some((child) => matcherContainsCorrelation(child, correlationId));
}

// Minimal JSON-Schema-ish gate for ask_flow input. Mirrors the helper
// in runtime/flowRunsTool.ts (kept local rather than imported to
// avoid a cross-module dep). Catches the obvious shape errors before
// the child run spawns; the child re-validates via
// validateEntryPointInput from flowdown-runtime/helpers.
function validateInputAgainstEpSchema(
  input: Record<string, unknown>,
  schema: Record<string, unknown>,
): { ok: true } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const properties = isPlainObject(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required)
    ? (schema.required as unknown[]).filter((r) => typeof r === "string")
    : [];
  const additionalProps = schema.additionalProperties !== false;

  for (const name of required) {
    if (!(name in input)) {
      errors.push(`missing required field "${name}"`);
    }
  }
  for (const [name, value] of Object.entries(input)) {
    const propSchema = properties[name];
    if (!propSchema) {
      if (!additionalProps) {
        errors.push(`unknown field "${name}" (additionalProperties: false)`);
      }
      continue;
    }
    if (!isPlainObject(propSchema)) {
      continue;
    }
    const expectedType = typeof propSchema.type === "string" ? propSchema.type : null;
    if (expectedType && !_matchesType(value, expectedType)) {
      errors.push(`field "${name}" expected type ${expectedType}, got ${_actualType(value)}`);
    }
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

function _matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && !Number.isNaN(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
    case "null":
      return value === null;
    default:
      return true;
  }
}

function _actualType(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  return typeof value;
}
