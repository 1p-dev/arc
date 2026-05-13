import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import type { FlowEvent, FlowRun } from "../../flowdown/lib/types.js";
import {
  appendRuntimeEvent,
  getRun,
  listEvents,
  newId,
} from "./flowRegistry.js";
import { getFlowBuild, type FlowBuild } from "./flowBuildRegistry.js";
import {
  createLoopbackGatewaySubagentBackend,
  createPluginSubagentBackend,
  shouldFallbackToLoopbackSubagent,
} from "./subagentRuntimeFallback.js";

export interface RequestFlowRunHealingParams {
  runId: string;
  reason: string;
  error?: string;
  payload?: Record<string, unknown>;
}

const healingRequests = new Set<string>();

export async function requestFlowRunHealing(
  api: OpenClawPluginApi,
  params: RequestFlowRunHealingParams,
): Promise<void> {
  const run = getRun(params.runId);
  if (!run) return;

  if (healingRequests.has(run.id)) return;
  healingRequests.add(run.id);

  try {
    const events = listEvents({ runId: run.id, limit: 300 });
    const artifactStarted = [...events].reverse().find((event) => event.kind === "artifact_started");
    const artifactPayload = isPlainObject(artifactStarted?.payload) ? artifactStarted.payload : {};
    const buildId = typeof artifactPayload.buildId === "string" ? artifactPayload.buildId : null;
    const build = buildId ? getFlowBuild(buildId) : null;

    const event = appendRuntimeEvent(run.id, "healing_requested", {
      reason: params.reason,
      error: params.error ?? null,
      payload: params.payload ?? null,
      buildId,
      sourceHash: typeof artifactPayload.sourceHash === "string" ? artifactPayload.sourceHash : null,
    }, "healing");

    const message = buildHealingPrompt({
      reason: params.reason,
      error: params.error,
      payload: params.payload,
      run,
      build,
      events: events.slice(-80),
    });

    const request = {
      sessionKey: `flow-healing:${run.id}`,
      message,
      // `deliver: false` because the healing subagent's result is consumed
      // internally by the flow runtime -- there is no user-facing destination
      // to route to. The sessionKey here is a synthetic `flow-healing:<run>`
      // (not the `agent:<id>:<channel>:<rest>` shape), so the channel-from-
      // sessionKey extraction used by tools_load / handoff doesn't apply.
      // With deliver:true, OpenClaw's outbound resolver throws "Channel is
      // required when multiple channels are configured" on installs with >1
      // channel plugin (e.g. mai with telegram + email).
      deliver: false,
      idempotencyKey: `flow-healing:${run.id}:${event.id}:${newId()}`,
    };
    let backend = createPluginSubagentBackend(api);
    try {
      await backend.run(request);
    } catch (err) {
      if (!shouldFallbackToLoopbackSubagent(err)) throw err;
      backend = await createLoopbackGatewaySubagentBackend();
      await backend.run(request);
    } finally {
      await backend.close().catch(() => undefined);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    try {
      appendRuntimeEvent(params.runId, "healing_request_failed", {
        reason: params.reason,
        error: message,
      }, "healing");
    } catch {
      api.logger?.warn?.(`[flow-runtime] failed to record healing request failure: ${message}`);
    }
  }
}

function buildHealingPrompt(params: {
  reason: string;
  error?: string;
  payload?: Record<string, unknown>;
  run: FlowRun;
  build: FlowBuild | null;
  events: FlowEvent[];
}): string {
  const compileReport = params.build?.compileReport ?? null;
  return `Flowdown runtime healing analysis requested.

You are analysing a failed compiled Flowdown run. Decide whether a code/build fix is needed, whether the source FLOW.md needs clarification, whether the operator must be notified, or whether no change is required.

Do not make unsafe changes. Use the source flow's ## Healing policy, compile report, run events, and failure details to decide what is safe to repair automatically and what requires operator attention.

Return a concise recommendation with:
- decision: one of no_change, fix_artifact, fix_flow_source, notify_operator, unsafe_to_fix
- reason
- evidence from events
- proposed next action
- operator message if the operator should be warned

Failure:
${JSON.stringify({
  reason: params.reason,
  error: params.error ?? null,
  payload: params.payload ?? null,
}, null, 2)}

Run:
${JSON.stringify({
  id: params.run.id,
  flowName: params.run.flowName,
  flowPath: params.run.flowPath,
  status: params.run.status,
  terminalReason: params.run.terminalReason ?? null,
  workspaceId: params.run.workspaceId,
  agentId: params.run.agentId,
  startedAt: params.run.startedAt,
  completedAt: params.run.completedAt,
  inputs: params.run.inputs,
  output: params.run.output ?? null,
}, null, 2)}

Build:
${JSON.stringify(params.build ? {
  id: params.build.id,
  flowPath: params.build.flowPath,
  sourceHash: params.build.sourceHash,
  artifact: params.build.artifact,
  compileReport,
  specHashes: params.build.specHashes,
  createdAt: params.build.createdAt,
} : null, null, 2)}

Recent events:
${JSON.stringify(params.events.map((event) => ({
  ts: event.ts,
  kind: event.kind,
  payload: event.payload,
  triggeredBy: event.triggeredBy,
})), null, 2)}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
