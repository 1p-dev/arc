import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { computeFlowSourceHash, getLatestSuccessfulFlowBuild } from "./flowBuildRegistry.js";
import { startArtifactRun } from "./flowArtifactRunner.js";
import { listFlows } from "./flowList.js";
import {
  deleteFlowTriggerStateForFlow,
  disableFlowTriggers,
  recordFlowTriggerFire,
  setFlowTriggerState,
  type FlowTriggerRuntimeState,
  type FlowTriggerSubscription,
} from "./flowTriggerRegistry.js";
import { requestFlowRunHealing } from "./flowRuntimeHealing.js";

type GatewayHandler = (args: {
  params?: Record<string, unknown>;
  respond: (ok: boolean, payload?: unknown) => void;
}) => Promise<void> | void;

export function registerFlowTriggerGateway(api: OpenClawPluginApi): void {
  api.registerGatewayMethod("flowdown.triggers.list", withResponse(async () => ({
    subscriptions: await getAllFlowTriggerSubscriptions(),
  })));

  api.registerGatewayMethod("flowdown.triggers.setState", withResponse(async (params) => {
    const id = requiredString(params.id, "id");
    const state = parseState(params.state);
    const subscription = await requireSubscription(id);
    setFlowTriggerState({ subscription, state });
    return { subscription: { ...subscription, state } };
  }));

  api.registerGatewayMethod("flowdown.triggers.killAll", withResponse(async () => {
    const subscriptions = await getAllFlowTriggerSubscriptions();
    return { disabled: disableFlowTriggers(subscriptions) };
  }));

  api.registerGatewayMethod("flowdown.triggers.testFire", withResponse(async (params) => {
    const subscription = await requireSubscription(requiredString(params.id, "id"));
    const outcome = await fireCompiledTrigger(api, subscription, {
      reason: "test_fire",
      payload: isPlainObject(params.payload) ? params.payload : {},
      agentId: typeof params.agentId === "string" ? params.agentId : undefined,
    });
    return { outcome };
  }));

  api.registerGatewayMethod("flowdown.triggers.reregisterFlow", withResponse(async (params) => {
    const workspaceId = requiredString(params.workspaceId, "workspaceId");
    const flowName = requiredString(params.flowName, "flowName");
    const flows = await listFlows({ workspaceId });
    const flow = flows.find((entry) => entry.name === flowName);
    return {
      flowName,
      registered: flow?.triggers.length ?? 0,
      errors: flow?.parseError ? [flow.parseError] : [],
    };
  }));

  api.registerGatewayMethod("flowdown.triggers.unregisterFlow", withResponse(async (params) => {
    const flowName = requiredString(params.flowName, "flowName");
    const workspaceId = typeof params.workspaceId === "string" ? params.workspaceId : undefined;
    return {
      flowName,
      removed: deleteFlowTriggerStateForFlow({ workspaceId, flowName }),
    };
  }));

  api.registerGatewayMethod("flowdown.dispatch_channel_event", withResponse(async (params) => {
    const message = isPlainObject(params.message) ? params.message : {};
    const subscriptions = (await getAllFlowTriggerSubscriptions())
      .filter((subscription) => subscription.state === "active" && subscription.type === "event");
    const outcomes = [];
    for (const subscription of subscriptions) {
      const matched = channelEventMatches(subscription, message);
      if (!matched) {
        outcomes.push({
          subscriptionId: subscription.id,
          flowName: subscription.flowName,
          matched: false,
          fired: false,
        });
        continue;
      }
      const outcome = await fireCompiledTrigger(api, subscription, {
        reason: "channel_event",
        payload: { message },
      });
      outcomes.push({
        subscriptionId: subscription.id,
        flowName: subscription.flowName,
        matched: true,
        fired: outcome.ok,
        runId: outcome.runId,
        error: outcome.error,
      });
    }
    return {
      report: {
        total: outcomes.length,
        matched: outcomes.filter((outcome) => outcome.matched).length,
        fired: outcomes.filter((outcome) => outcome.fired).length,
        outcomes,
      },
    };
  }));
}

export async function fireCompiledTrigger(
  api: OpenClawPluginApi,
  subscription: FlowTriggerSubscription,
  params: {
    reason: string;
    payload: Record<string, unknown>;
    trigger?: Record<string, unknown>;
    agentId?: string;
  },
): Promise<{ ok: boolean; runId?: string; error?: string; buildId?: string }> {
  const build = getLatestSuccessfulFlowBuild({
    workspaceId: subscription.workspaceId,
    flowName: subscription.flowName,
  });
  if (!build) {
    const error = "No accepted compiled build exists for this flow. Compile and accept the flow before enabling trigger execution.";
    recordFlowTriggerFire({ subscription, error });
    return { ok: false, error };
  }
  if (!build.artifactAvailable) {
    const error = `Accepted build ${build.id} no longer has available artifact files. Recompile the flow.`;
    recordFlowTriggerFire({ subscription, error });
    return { ok: false, error, buildId: build.id };
  }

  const currentHash = computeFlowSourceHash(subscription.flowPath);
  if (build.sourceHash && currentHash && build.sourceHash !== currentHash) {
    const error = "The flow source has changed since the accepted build. Recompile and accept the latest source before running this trigger.";
    recordFlowTriggerFire({ subscription, error });
    return { ok: false, error, buildId: build.id };
  }
  if (build.sourceHash && !currentHash) {
    const error = "The flow source file could not be read. Trigger execution was not started.";
    recordFlowTriggerFire({ subscription, error });
    return { ok: false, error, buildId: build.id };
  }

  try {
    const run = await startArtifactRun({
      workspaceId: subscription.workspaceId,
      flowName: subscription.flowName,
      flowPath: subscription.flowPath,
      artifact: build.artifact,
      input: {
        trigger: {
          id: subscription.id,
          type: subscription.type,
          reason: params.reason,
          declaration: subscription.declaration,
          ...(params.trigger ?? {}),
        },
        payload: params.payload,
      },
      agentId: params.agentId ?? "main",
      triggeredBy: { kind: "trigger", ref: subscription.id },
      buildId: build.id,
      sourceHash: build.sourceHash,
      onRuntimeError: (failure) => requestFlowRunHealing(api, failure),
    });
    recordFlowTriggerFire({ subscription, runId: run.id });
    return { ok: true, runId: run.id, buildId: build.id };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    recordFlowTriggerFire({ subscription, error });
    return { ok: false, error, buildId: build.id };
  }
}

export async function getAllFlowTriggerSubscriptions(params: { workspaceId?: string } = {}): Promise<FlowTriggerSubscription[]> {
  const flows = await listFlows({ workspaceId: params.workspaceId });
  return flows.flatMap((flow) => flow.triggers);
}

async function requireSubscription(id: string): Promise<FlowTriggerSubscription> {
  const subscription = (await getAllFlowTriggerSubscriptions()).find((entry) => entry.id === id || entry.subscriptionId === id);
  if (!subscription) throw new Error(`trigger subscription not found: ${id}`);
  return subscription;
}

function channelEventMatches(subscription: FlowTriggerSubscription, message: Record<string, unknown>): boolean {
  const filter = isPlainObject(subscription.declaration.filter)
    ? subscription.declaration.filter
    : {};
  const expectedChannel = typeof filter.channel === "string" ? filter.channel : null;
  const expectedType = typeof filter.messageType === "string" ? filter.messageType : null;
  if (expectedChannel && message.channel !== expectedChannel) return false;
  if (expectedType && message.messageType !== expectedType) return false;
  const text = typeof message.text === "string" ? message.text : "";
  const exactText = typeof filter.text === "string" ? filter.text : null;
  if (exactText && text !== exactText) return false;
  const regex = typeof filter.textRegex === "string" ? filter.textRegex : null;
  if (regex) {
    try {
      if (!new RegExp(regex, "i").test(text)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function withResponse(fn: (params: Record<string, unknown>) => Promise<unknown>): GatewayHandler {
  return async ({ params, respond }) => {
    try {
      respond(true, await fn((params ?? {}) as Record<string, unknown>));
    } catch (err) {
      respond(false, {
        error: "flow_trigger_error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

function parseState(value: unknown): FlowTriggerRuntimeState {
  if (value === "active" || value === "draft" || value === "disabled") return value;
  throw new Error("state must be active, draft, or disabled");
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
