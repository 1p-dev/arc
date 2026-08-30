import type { OpenClawPluginApi } from "easy/plugin-sdk";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import {
  countFlowProviderEventsSince,
  deleteFlowProviderStateValue,
  disableFlowProvider,
  disableFlowProviders,
  discoverFlowProviders,
  getAllFlowTriggerSubscriptions,
  getFlowProvider,
  getFlowProviderRun,
  getFlowProviderState,
  listFlowProviderEvents,
  listFlowProviders,
  recordFlowProviderEvent,
  setFlowProviderState,
  setFlowProviderStateValue,
  type FlowProvider,
  type FlowProviderEvent,
  type FlowProviderRun,
  type FlowProviderRunStatus,
  type FlowProviderState,
  updateFlowProviderEventDispatch,
} from "easy/plugin-sdk/easy-flowdown-tools";
import { executeInstalledFlowRuntimeCredentialRequest } from "./flowRuntimeGateway.js";
import {
  buildProviderApprovalSummary,
  getFlowProviderVaultBinding,
  listProviderSupervisorRuns,
  registerFlowRuntimeLocalBridgeHandlers,
  rejectChannelAdapterLifecycle,
  releaseFlowProviderVaultBinding,
  startFlowProvider,
  stopFlowProviderRun,
  subscriptionMatchesProviderEvent,
} from "easy/plugin-sdk/easy-flowdown";
import {
  fireCompiledTrigger,
} from "easy/plugin-sdk/easy-flowdown";
import type { FlowTriggerSubscription } from "easy/plugin-sdk/easy-flowdown-tools";
import {
  parseChannelAdapterProviderId,
  reconcileChannelProvidersOnce,
  setChannelAdapterEnabled,
  startChannelProviderReconciler,
} from "easy/plugin-sdk/easy-flowdown-tools";

// ---------------------------------------------------------------------------
// Channel-adapter providers (Telegram, Slack, WhatsApp, email, etc.)
// are real `flow_providers` rows reconciled from `openclaw.json`
// by `channelProviderReconciler`. The reconciler runs at plugin startup,
// on a 60-second tick, and on demand at the top of the list/get handlers
// here so a UI refresh always sees current state. No synthesis at request
// time — the rows exist in the DB and are filtered like any other.
// ---------------------------------------------------------------------------

type GatewayHandler = (args: {
  params?: Record<string, unknown>;
  respond: (ok: boolean, payload?: unknown) => void;
}) => Promise<void> | void;




export function registerFlowProviderGateway(api: OpenClawPluginApi): void {
  registerFlowRuntimeLocalBridgeHandlers(createFlowProviderBridgeHandlers(api));
  startChannelProviderReconciler();

  api.registerGatewayMethod("flow.providers.list", withResponse(async (params) => {
    const workspaceId = typeof params.workspaceId === "string" ? params.workspaceId : undefined;
    const stateFilter = parseOptionalState(params.state);
    reconcileChannelProvidersOnce();
    await discoverFlowProviders({ workspaceId });
    return { providers: listFlowProviders({ workspaceId, state: stateFilter }) };
  }));

  api.registerGatewayMethod("flow.providers.get", withResponse(async (params) => {
    const providerId = requiredString(params.providerId, "providerId");
    reconcileChannelProvidersOnce();
    await discoverFlowProviders();
    const provider = getFlowProvider(providerId);
    if (!provider) throw new Error(`provider not found: ${providerId}`);
    return { provider };
  }));

  api.registerGatewayMethod("flow.providers.register", withResponse(async (params) => {
    const providers = await discoverFlowProviders({
      workspaceId: typeof params.workspaceId === "string" ? params.workspaceId : undefined,
    });
    return { providers, registered: providers.length };
  }));

  api.registerGatewayMethod("flow.providers.killAll", withResponse(async () => {
    await discoverFlowProviders();
    return {
      disabled: disableFlowProviders(
        listFlowProviders(),
        "Provider dispatch disabled by operator kill switch",
      ),
    };
  }));

  api.registerGatewayMethod("flow.providers.sample", withResponse(async (params) => {
    const providerId = requiredString(params.providerId, "providerId");
    reconcileChannelProvidersOnce();
    await discoverFlowProviders();
    const provider = getFlowProvider(providerId);
    if (!provider) throw new Error(`provider not found: ${providerId}`);
    rejectChannelAdapterLifecycle(provider, "sample");
    const run = await startFlowProvider({
      providerId,
      dryRun: true,
      extraArgs: stringArray(params.extraArgs),
    });
    return {
      provider,
      run,
      events: listFlowProviderEvents({ providerId, limit: 20 }),
    };
  }));

  api.registerGatewayMethod("flow.providers.start", withResponse(async (params) => {
    const providerId = requiredString(params.providerId, "providerId");
    reconcileChannelProvidersOnce();
    await discoverFlowProviders();
    const provider = getFlowProvider(providerId);
    if (!provider) throw new Error(`provider not found: ${providerId}`);
    rejectChannelAdapterLifecycle(provider, "start");
    return {
      run: await startFlowProvider({
        providerId,
        dryRun: params.dryRun === true,
        extraArgs: stringArray(params.extraArgs),
      }),
    };
  }));

  api.registerGatewayMethod("flow.providers.stop", withResponse(async (params) => {
    const providerId = typeof params.providerId === "string" ? params.providerId : undefined;
    if (providerId) {
      reconcileChannelProvidersOnce();
      await discoverFlowProviders();
      const provider = getFlowProvider(providerId);
      if (provider) rejectChannelAdapterLifecycle(provider, "stop");
    }
    return {
      run: await stopFlowProviderRun({
        runId: typeof params.runId === "string" ? params.runId : undefined,
        providerId,
        reason: typeof params.reason === "string" ? params.reason : undefined,
      }),
    };
  }));

  api.registerGatewayMethod("flow.providers.restart", withResponse(async (params) => {
    const providerId = requiredString(params.providerId, "providerId");
    reconcileChannelProvidersOnce();
    await discoverFlowProviders();
    const provider = getFlowProvider(providerId);
    if (!provider) throw new Error(`provider not found: ${providerId}`);
    rejectChannelAdapterLifecycle(provider, "restart");
    try {
      await stopFlowProviderRun({ providerId, reason: "provider_restart" });
    } catch {
      // No running process is fine for restart.
    }
    return { run: await startFlowProvider({ providerId }) };
  }));

  api.registerGatewayMethod("flow.providers.runs", withResponse(async (params) => ({
    runs: listProviderSupervisorRuns({
      providerId: typeof params.providerId === "string" ? params.providerId : undefined,
      workspaceId: typeof params.workspaceId === "string" ? params.workspaceId : undefined,
      status: parseOptionalRunStatus(params.status),
      limit: params.limit == null ? undefined : numberParam(params.limit, "limit"),
      offset: params.offset == null ? undefined : numberParam(params.offset, "offset"),
    }),
  })));

  api.registerGatewayMethod("flow.providers.approval", withResponse(async (params) => {
    reconcileChannelProvidersOnce();
    await discoverFlowProviders();
    return await buildProviderApprovalSummary(requiredString(params.providerId, "providerId"));
  }));

  api.registerGatewayMethod("flow.providers.setState", withResponse(async (params) => {
    const providerId = requiredString(params.providerId, "providerId");
    const state = parseRequiredState(params.state);
    reconcileChannelProvidersOnce();
    await discoverFlowProviders();
    const existing = getFlowProvider(providerId);
    if (existing?.managedBy === "channel-adapter") {
      // Toggling a channel-adapter provider routes through openclaw.json
      // — flip the channel/account `enabled` flag and re-run the
      // reconciler so the row state mirrors immediately. `draft` makes
      // no sense for adapters: collapse it to `disabled`.
      if (state === "draft") {
        throw new Error(`Channel-adapter providers only support active or disabled (got: ${state}).`);
      }
      const target = parseChannelAdapterProviderId(providerId);
      if (!target) throw new Error(`unrecognised channel-adapter provider id: ${providerId}`);
      await setChannelAdapterEnabled(target, state === "active");
      reconcileChannelProvidersOnce();
      const updated = getFlowProvider(providerId);
      if (!updated) throw new Error(`provider not found after toggle: ${providerId}`);
      return { provider: updated };
    }
    if (state === "active" && params.overrideApproval !== true) {
      const approval = await buildProviderApprovalSummary(providerId);
      if (!approval.ready) {
        const blockers = approval.checks
          .filter((check) => check.severity === "block")
          .map((check) => check.message)
          .join("; ");
        throw new Error(`Provider is not ready to activate: ${blockers || "approval checks failed"}`);
      }
    }
    return {
      provider: setFlowProviderState({
        providerId,
        state,
        approvedBy: typeof params.approvedBy === "string" ? params.approvedBy : "operator",
      }),
    };
  }));

  const listEvents = withResponse(async (params) => ({
    events: listFlowProviderEvents({
      providerId: typeof params.providerId === "string" ? params.providerId : undefined,
      workspaceId: typeof params.workspaceId === "string" ? params.workspaceId : undefined,
      limit: params.limit == null ? undefined : numberParam(params.limit, "limit"),
      offset: params.offset == null ? undefined : numberParam(params.offset, "offset"),
    }),
  }));

  api.registerGatewayMethod("flow.providers.events", listEvents);
  api.registerGatewayMethod("flow.events.list", listEvents);

  api.registerGatewayMethod("flow.events.emit", withResponse(async (params) => ({
    event: await emitProviderEvent({
      providerId: requiredString(params.providerId, "providerId"),
      type: requiredString(params.type, "type"),
      payload: params.payload ?? {},
      dedupeKey: typeof params.dedupeKey === "string" ? params.dedupeKey : null,
      occurredAt: typeof params.occurredAt === "string" ? params.occurredAt : null,
      agentId: typeof params.agentId === "string" ? params.agentId : undefined,
    }),
  })));

  api.registerGatewayMethod("flow.providerState.get", withResponse(async (params) => {
    const providerId = await requireProviderId(params.providerId);
    return {
      value: getFlowProviderState(providerId, requiredString(params.key, "key")),
    };
  }));

  api.registerGatewayMethod("flow.providerState.set", withResponse(async (params) => {
    const providerId = await requireProviderId(params.providerId);
    const key = requiredString(params.key, "key");
    setFlowProviderStateValue(providerId, key, params.value ?? null);
    return { ok: true };
  }));

  api.registerGatewayMethod("flow.providerState.delete", withResponse(async (params) => ({
    deleted: deleteFlowProviderStateValue(
      await requireProviderId(params.providerId),
      requiredString(params.key, "key"),
    ),
  })));
}





function createFlowProviderBridgeHandlers(api: OpenClawPluginApi): Map<string, (params: Record<string, unknown>) => Promise<unknown>> {
  const executeCredentialRequest = async (params: Record<string, unknown>) => {
    const providerId = await requireProviderId(params.providerId);
    const runId = requiredString(params.providerRunId, "providerRunId");
    const run = getFlowProviderRun(runId);
    if (!run || run.providerId !== providerId || run.status !== "running") {
      throw new Error("provider run is unavailable");
    }
    const bindingName = requiredString(params.binding, "binding");
    const request = isPlainObject(params.request) ? params.request : null;
    if (!request) throw new Error("credential request must be an object");
    const binding = getFlowProviderVaultBinding(runId, bindingName);
    if (!binding) throw new Error("credential binding is missing, expired, or released");
    return executeInstalledFlowRuntimeCredentialRequest({
      bindingName,
      runtimeIdentity: binding.runtimeIdentity,
      capability: binding.capability,
      sessionId: binding.session.id,
      maxConcurrentRequests: binding.maxConcurrentRequests,
      request,
    });
  };

  return new Map<string, (params: Record<string, unknown>) => Promise<unknown>>([
    ["flow.events.emit", async (params) => ({
      event: await emitProviderEvent({
        providerId: requiredString(params.providerId, "providerId"),
        type: requiredString(params.type, "type"),
        payload: params.payload ?? {},
        dedupeKey: typeof params.dedupeKey === "string" ? params.dedupeKey : null,
        occurredAt: typeof params.occurredAt === "string" ? params.occurredAt : null,
        agentId: typeof params.agentId === "string" ? params.agentId : undefined,
      }),
    })],
    ["flow.providerState.get", async (params) => {
      const providerId = await requireProviderId(params.providerId);
      return {
        value: getFlowProviderState(providerId, requiredString(params.key, "key")),
      };
    }],
    ["flow.providerState.set", async (params) => {
      const providerId = await requireProviderId(params.providerId);
      setFlowProviderStateValue(providerId, requiredString(params.key, "key"), params.value ?? null);
      return { ok: true };
    }],
    ["flow.providerState.delete", async (params) => ({
      deleted: deleteFlowProviderStateValue(
        await requireProviderId(params.providerId),
        requiredString(params.key, "key"),
      ),
    })],
    ["flow.provider.credentials.request", executeCredentialRequest],
    ["flow.provider.credentials.use", executeCredentialRequest],
    ["flow.provider.credentials.release", async (params) => {
      const providerId = await requireProviderId(params.providerId);
      const runId = requiredString(params.providerRunId, "providerRunId");
      const run = getFlowProviderRun(runId);
      if (!run || run.providerId !== providerId || run.status !== "running") {
        throw new Error("provider run is unavailable");
      }
      const binding = requiredString(params.binding, "binding");
      const released = await releaseFlowProviderVaultBinding(runId, binding);
      if (!released) throw new Error("credential binding is missing, expired, or released");
      return { ok: true, binding, released: true };
    }],
  ]);
}

export async function emitProviderEvent(
  params: {
    providerId: string;
    type: string;
    payload: unknown;
    dedupeKey?: string | null;
    occurredAt?: string | null;
    agentId?: string;
  },
) {
  await discoverFlowProviders();
  const provider = getFlowProvider(params.providerId);
  if (!provider) throw new Error(`provider not found: ${params.providerId}`);
  validateEventType(provider, params.type);

  const payload = sanitisePayload(params.payload ?? {});
  if (provider.state === "disabled") {
    return recordFlowProviderEvent({
      providerId: provider.id,
      type: params.type,
      payload,
      dedupeKey: params.dedupeKey,
      occurredAt: params.occurredAt,
      state: provider.state,
      droppedReason: "provider_disabled",
    });
  }

  const event = recordFlowProviderEvent({
    providerId: provider.id,
    type: params.type,
    payload,
    dedupeKey: params.dedupeKey,
    occurredAt: params.occurredAt,
    state: provider.state,
    droppedReason: provider.state === "draft" ? "provider_draft" : null,
  });

  if (provider.state !== "active") return event;

  const rateBlock = enforceRateLimits(provider);
  if (rateBlock) {
    return updateFlowProviderEventDispatch({
      eventId: event.id,
      matchedFlowNames: [],
      startedRunIds: [],
      droppedReason: rateBlock,
    });
  }

  const subscriptions = (await getAllFlowTriggerSubscriptions({ workspaceId: provider.workspaceId }))
    .filter((subscription) => subscription.state === "active")
    .filter((subscription) => subscriptionMatchesProviderEvent(subscription, provider, params.type, payload));

  const matchedFlowNames: string[] = [];
  const startedRunIds: string[] = [];
  let lastDropReason: string | null = subscriptions.length === 0 ? "no_matching_flow_trigger" : null;

  for (const subscription of subscriptions) {
    matchedFlowNames.push(subscription.flowName);
    const flowPayload = providerPayloadForFlowInput(payload);
    const outcome = await fireCompiledTrigger(subscription, {
      reason: "provider_event",
      trigger: {
        providerId: provider.id,
        providerName: provider.name,
        eventId: event.id,
        eventType: params.type,
        dedupeKey: params.dedupeKey ?? null,
        occurredAt: params.occurredAt ?? null,
      },
      payload: flowPayload,
      agentId: params.agentId,
    });
    if (outcome.ok && outcome.runId) {
      startedRunIds.push(outcome.runId);
    } else {
      lastDropReason = outcome.error ?? "flow_dispatch_failed";
    }
  }

  return updateFlowProviderEventDispatch({
    eventId: event.id,
    matchedFlowNames: [...new Set(matchedFlowNames)],
    startedRunIds,
    droppedReason: startedRunIds.length > 0 ? null : lastDropReason,
  });
}

function enforceRateLimits(provider: FlowProvider): string | null {
  const rateLimit = isPlainObject(provider.manifest.rateLimit) ? provider.manifest.rateLimit : {};
  const maxEventsPerMinute = positiveInteger(rateLimit.maxEventsPerMinute);
  const maxRunsPerMinute = positiveInteger(rateLimit.maxRunsPerMinute);
  if (!maxEventsPerMinute && !maxRunsPerMinute) return null;

  const sinceIso = new Date(Date.now() - 60_000).toISOString();
  if (maxEventsPerMinute) {
    const recentEvents = countFlowProviderEventsSince({
      providerId: provider.id,
      sinceIso,
    });
    if (recentEvents > maxEventsPerMinute) {
      disableFlowProvider({
        providerId: provider.id,
        reason: `Provider exceeded maxEventsPerMinute (${maxEventsPerMinute})`,
      });
      return "provider_rate_limited";
    }
  }
  if (maxRunsPerMinute) {
    const recentRuns = countFlowProviderEventsSince({
      providerId: provider.id,
      sinceIso,
      startedOnly: true,
    });
    if (recentRuns >= maxRunsPerMinute) {
      disableFlowProvider({
        providerId: provider.id,
        reason: `Provider exceeded maxRunsPerMinute (${maxRunsPerMinute})`,
      });
      return "provider_run_rate_limited";
    }
  }
  return null;
}

function providerPayloadForFlowInput(payload: unknown): Record<string, unknown> {
  return isPlainObject(payload) ? payload : { value: payload };
}

function validateEventType(provider: FlowProvider, type: string): void {
  const eventTypes = Array.isArray(provider.manifest.eventTypes)
    ? provider.manifest.eventTypes.filter((value): value is string => typeof value === "string")
    : [];
  if (eventTypes.length > 0 && !eventTypes.includes(type)) {
    throw new Error(`provider ${provider.name} cannot emit event type ${type}`);
  }
}

function sanitisePayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitisePayload);
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (/(secret|password|token|api[_-]?key|authorization)/i.test(key)) {
      out[key] = "[redacted]";
    } else {
      out[key] = sanitisePayload(child);
    }
  }
  return out;
}

function withResponse(fn: (params: Record<string, unknown>) => Promise<unknown>): GatewayHandler {
  return async ({ params, respond }) => {
    try {
      respond(true, await fn((params ?? {}) as Record<string, unknown>));
    } catch (err) {
      respond(false, {
        error: "flow_provider_error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

function parseOptionalState(value: unknown): FlowProviderState | undefined {
  if (value == null) return undefined;
  return parseRequiredState(value);
}

function parseRequiredState(value: unknown): FlowProviderState {
  if (value === "draft" || value === "active" || value === "disabled") return value;
  throw new Error("state must be draft, active, or disabled");
}

function parseOptionalRunStatus(value: unknown): FlowProviderRunStatus | undefined {
  if (value == null) return undefined;
  if (value === "running" || value === "completed" || value === "failed" || value === "stopped") return value;
  throw new Error("status must be running, completed, failed, or stopped");
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} is required`);
  }
  return value.trim();
}

async function requireProviderId(value: unknown): Promise<string> {
  const providerId = requiredString(value, "providerId");
  await discoverFlowProviders();
  if (!getFlowProvider(providerId)) throw new Error(`provider not found: ${providerId}`);
  return providerId;
}

function numberParam(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${name} must be a finite number`);
  }
  return value;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : [];
}

function positiveInteger(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) return null;
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
