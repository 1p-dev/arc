import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import {
  countFlowProviderEventsSince,
  disableFlowProvider,
  disableFlowProviders,
  deleteFlowProviderStateValue,
  discoverFlowProviders,
  getFlowProvider,
  getFlowProviderState,
  listFlowProviderEvents,
  listFlowProviders,
  recordFlowProviderEvent,
  setFlowProviderState,
  setFlowProviderStateValue,
  updateFlowProviderEventDispatch,
  type FlowProvider,
  type FlowProviderEvent,
  type FlowProviderRun,
  type FlowProviderRunStatus,
  type FlowProviderState,
} from "./flowProviderRegistry.js";
import {
  listProviderSupervisorRuns,
  startFlowProvider,
  stopFlowProviderRun,
} from "./flowProviderSupervisor.js";
import { registerFlowRuntimeLocalBridgeHandlers } from "./flowRuntimeLocalBridge.js";
import {
  fireCompiledTrigger,
  getAllFlowTriggerSubscriptions,
} from "./flowTriggerRuntime.js";
import type { FlowTriggerSubscription } from "./flowTriggerRegistry.js";
import { listOperatorChannelAdapters } from "./operatorChannel.js";

// ---------------------------------------------------------------------------
// Synthetic providers: surface every enabled OpenClaw operator-channel
// adapter (Telegram, Slack, WhatsApp, email, etc.) as a first-class
// channel-message provider in `flow.providers.list`. The adapters live
// at the OpenClaw plugin layer and emit `channel.message` events
// straight into the dispatcher — they don't have a `flow_providers`
// row, so without this merge the UI's provider list looks empty even
// though the trigger plumbing works end-to-end.
//
// These synthetic providers are NOT writable: flow.providers.setState,
// .start, .stop, etc. do not affect them. They reflect the channel
// adapter's own enabled() state.
// ---------------------------------------------------------------------------

function synthesiseChannelMessageProviders(workspaceId: string | undefined): FlowProvider[] {
  const adapters = listOperatorChannelAdapters();
  const out: FlowProvider[] = [];
  const now = new Date().toISOString();
  for (const adapter of adapters) {
    if (adapter.id === "in-app") continue; // not a channel users would subscribe a flow to
    const enabled = (() => { try { return adapter.enabled(); } catch { return false; } })();
    out.push({
      id: `channel-message-${adapter.id}`,
      // Channel adapters are workspace-agnostic; surface them in every
      // workspace's list so flows can subscribe regardless of which
      // workspace they live in. The caller filters by workspaceId for
      // real (DB) providers; we attach the queried workspaceId to the
      // synthetic row so the response shape is consistent.
      workspaceId: workspaceId ?? "*",
      name: `${adapter.id}-channel`,
      description: `OpenClaw ${adapter.id} channel adapter — emits channel.message events for inbound messages.`,
      path: `(synthetic: channel-message ${adapter.id})`,
      kind: "channel-message",
      state: enabled ? "active" : "disabled",
      manifestHash: "synthetic",
      manifest: {
        synthetic: true,
        channel: adapter.id,
        eventTypes: ["channel.message"],
      },
      createdAt: now,
      updatedAt: now,
      approvedAt: enabled ? now : null,
      approvedBy: enabled ? "operator-channel-config" : null,
      lastError: null,
    });
  }
  return out;
}

function findSyntheticChannelProvider(providerId: string): FlowProvider | null {
  if (!providerId.startsWith("channel-message-")) return null;
  const channelId = providerId.slice("channel-message-".length);
  const adapter = listOperatorChannelAdapters().find((a) => a.id === channelId);
  if (!adapter) return null;
  const [synthetic] = synthesiseChannelMessageProviders(undefined).filter((p) => p.id === providerId);
  return synthetic ?? null;
}

type GatewayHandler = (args: {
  params?: Record<string, unknown>;
  respond: (ok: boolean, payload?: unknown) => void;
}) => Promise<void> | void;

type ProviderApprovalSeverity = "pass" | "warn" | "block";

interface ProviderApprovalCheck {
  id: string;
  label: string;
  severity: ProviderApprovalSeverity;
  message: string;
}

interface ProviderApprovalMatchingFlow {
  id: string;
  flowName: string;
  flowPath: string;
  state: string;
  type: string;
  matchedEventTypes: string[];
}

interface ProviderApprovalSummary {
  provider: FlowProvider;
  ready: boolean;
  checks: ProviderApprovalCheck[];
  matchingFlows: ProviderApprovalMatchingFlow[];
  recentRuns: FlowProviderRun[];
  recentEvents: FlowProviderEvent[];
  eventTypes: string[];
  requiredCredentials: string[];
  allowedHosts: string[];
  hasProviderScript: boolean;
  hasBuildReport: boolean;
  hasSuccessfulSample: boolean;
}

export function registerFlowProviderGateway(api: OpenClawPluginApi): void {
  registerFlowRuntimeLocalBridgeHandlers(createFlowProviderBridgeHandlers(api));

  api.registerGatewayMethod("flow.providers.list", withResponse(async (params) => {
    const workspaceId = typeof params.workspaceId === "string" ? params.workspaceId : undefined;
    const stateFilter = parseOptionalState(params.state);
    await discoverFlowProviders({ workspaceId });
    const fromDb = listFlowProviders({ workspaceId, state: stateFilter });
    const synthetic = synthesiseChannelMessageProviders(workspaceId)
      .filter((p) => stateFilter === undefined || p.state === stateFilter);
    return { providers: [...synthetic, ...fromDb] };
  }));

  api.registerGatewayMethod("flow.providers.get", withResponse(async (params) => {
    const providerId = requiredString(params.providerId, "providerId");
    // Synthetic channel-message providers (Telegram, Slack, etc.) are
    // resolved without a DB lookup -- they reflect the live adapter
    // registry rather than a flow_providers row.
    const synthetic = findSyntheticChannelProvider(providerId);
    if (synthetic) return { provider: synthetic };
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
    await discoverFlowProviders();
    const provider = getFlowProvider(providerId);
    if (!provider) throw new Error(`provider not found: ${providerId}`);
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

  api.registerGatewayMethod("flow.providers.start", withResponse(async (params) => ({
    run: await startFlowProvider({
      providerId: requiredString(params.providerId, "providerId"),
      dryRun: params.dryRun === true,
      extraArgs: stringArray(params.extraArgs),
    }),
  })));

  api.registerGatewayMethod("flow.providers.stop", withResponse(async (params) => ({
    run: await stopFlowProviderRun({
      runId: typeof params.runId === "string" ? params.runId : undefined,
      providerId: typeof params.providerId === "string" ? params.providerId : undefined,
      reason: typeof params.reason === "string" ? params.reason : undefined,
    }),
  })));

  api.registerGatewayMethod("flow.providers.restart", withResponse(async (params) => {
    const providerId = requiredString(params.providerId, "providerId");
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
    await discoverFlowProviders();
    return await buildProviderApprovalSummary(requiredString(params.providerId, "providerId"));
  }));

  api.registerGatewayMethod("flow.providers.setState", withResponse(async (params) => {
    const providerId = requiredString(params.providerId, "providerId");
    const state = parseRequiredState(params.state);
    await discoverFlowProviders();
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
    event: await emitProviderEvent(api, {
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

async function buildProviderApprovalSummary(providerId: string): Promise<ProviderApprovalSummary> {
  const provider = getFlowProvider(providerId);
  if (!provider) throw new Error(`provider not found: ${providerId}`);

  const eventTypes = stringList(provider.manifest.eventTypes);
  const requiredCredentials = credentialNames(provider);
  const allowedHosts = stringList(provider.manifest.allowedHosts);
  const providerDir = nodePath.dirname(provider.path);
  const hasProviderScript = nodeFs.existsSync(nodePath.join(providerDir, "provider.mjs"));
  const hasBuildReport = nodeFs.existsSync(nodePath.join(providerDir, "build-report.md"));
  const recentRuns = listProviderSupervisorRuns({ providerId, limit: 10 });
  const recentEvents = listFlowProviderEvents({ providerId, limit: 10 });
  const hasSuccessfulSample = recentRuns.some((run) =>
    run.status === "completed" &&
    isPlainObject(run.command) &&
    run.command.dryRun === true
  );
  const matchingFlows = await providerMatchingFlows(provider, eventTypes);
  const hasExecutable = hasProviderScript || hasRunnableArtifact(provider);
  const checks: ProviderApprovalCheck[] = [];

  const description = (provider.description ?? "").trim();
  checks.push({
    id: "description",
    label: "Description",
    severity: description.length >= 40 ? "pass" : "block",
    message: description.length >= 40
      ? "The provider has a useful operator-facing description."
      : "Add a plain-English provider description before approval.",
  });

  checks.push({
    id: "event-types",
    label: "Events",
    severity: eventTypes.length > 0 ? "pass" : "block",
    message: eventTypes.length > 0
      ? `Declares ${eventTypes.length} event type${eventTypes.length === 1 ? "" : "s"}.`
      : "Declare the event types this provider can emit.",
  });

  if (provider.kind === "webhook") {
    checks.push({
      id: "artifact",
      label: "Runtime entry point",
      severity: hasExecutable ? "pass" : "warn",
      message: hasExecutable
        ? "A runnable provider artifact exists."
        : "No provider program was found. That is acceptable only when an external webhook endpoint emits events.",
    });
  } else {
    checks.push({
      id: "artifact",
      label: "Runtime entry point",
      severity: hasExecutable ? "pass" : "block",
      message: hasExecutable
        ? "A runnable provider artifact exists."
        : "Add provider.mjs or an artifact command before approval.",
    });
  }

  if (hasExecutable) {
    checks.push({
      id: "build-report",
      label: "Build report",
      severity: hasBuildReport ? "pass" : "warn",
      message: hasBuildReport
        ? "A provider build report is present."
        : "Add build-report.md so reviewers can see what was built and checked.",
    });
    checks.push({
      id: "sample",
      label: "Dry-run sample",
      severity: hasSuccessfulSample ? "pass" : "block",
      message: hasSuccessfulSample
        ? "A dry-run sample completed successfully."
        : "Run a dry-run sample successfully before activating the provider.",
    });
  }

  checks.push({
    id: "credentials",
    label: "Credentials",
    severity: requiredCredentials.length > 0 ? "pass" : "warn",
    message: requiredCredentials.length > 0
      ? `Declares ${requiredCredentials.length} credential requirement${requiredCredentials.length === 1 ? "" : "s"}.`
      : "No credential requirements are declared. Confirm this provider does not need secrets.",
  });

  checks.push({
    id: "allowed-hosts",
    label: "Network access",
    severity: allowedHosts.length > 0 || !hasExecutable ? "pass" : "warn",
    message: allowedHosts.length > 0
      ? `Limits network access to ${allowedHosts.length} host${allowedHosts.length === 1 ? "" : "s"}.`
      : hasExecutable
        ? "No allowed hosts are declared. Confirm network access is intentionally unrestricted or local-only."
        : "No local provider program needs network host declarations.",
  });

  checks.push({
    id: "matching-flow",
    label: "Flow binding",
    severity: matchingFlows.length > 0 ? "pass" : "warn",
    message: matchingFlows.length > 0
      ? `Matches ${matchingFlows.length} active flow trigger${matchingFlows.length === 1 ? "" : "s"}.`
      : "No active flow trigger currently matches this provider.",
  });

  return {
    provider,
    ready: checks.every((check) => check.severity !== "block"),
    checks,
    matchingFlows,
    recentRuns,
    recentEvents,
    eventTypes,
    requiredCredentials,
    allowedHosts,
    hasProviderScript,
    hasBuildReport,
    hasSuccessfulSample,
  };
}

async function providerMatchingFlows(
  provider: FlowProvider,
  eventTypes: string[],
): Promise<ProviderApprovalMatchingFlow[]> {
  const subscriptions = await getAllFlowTriggerSubscriptions({ workspaceId: provider.workspaceId });
  const out: ProviderApprovalMatchingFlow[] = [];
  for (const subscription of subscriptions) {
    if (subscription.state !== "active") continue;
    const matchedEventTypes = eventTypes.filter((eventType) =>
      subscriptionMatchesProviderEvent(subscription, provider, eventType, {}),
    );
    if (matchedEventTypes.length === 0) continue;
    out.push({
      id: subscription.id,
      flowName: subscription.flowName,
      flowPath: subscription.flowPath,
      state: subscription.state,
      type: subscription.type,
      matchedEventTypes,
    });
  }
  return out;
}

function hasRunnableArtifact(provider: FlowProvider): boolean {
  const artifact = isPlainObject(provider.artifact) ? provider.artifact : {};
  const command = typeof artifact.command === "string" && artifact.command.trim();
  const args = Array.isArray(artifact.args) && artifact.args.some((item) => typeof item === "string" && item.trim());
  return Boolean(command || args);
}

function credentialNames(provider: FlowProvider): string[] {
  const value = provider.manifest.requiredCredentials;
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => {
      if (typeof item === "string") return item.trim();
      if (isPlainObject(item) && typeof item.name === "string") return item.name.trim();
      return "";
    })
    .filter(Boolean);
}

function createFlowProviderBridgeHandlers(api: OpenClawPluginApi): Map<string, (params: Record<string, unknown>) => Promise<unknown>> {
  return new Map([
    ["flow.events.emit", async (params) => ({
      event: await emitProviderEvent(api, {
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
  ]);
}

export async function emitProviderEvent(
  api: OpenClawPluginApi,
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
    const outcome = await fireCompiledTrigger(api, subscription, {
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

function subscriptionMatchesProviderEvent(
  subscription: FlowTriggerSubscription,
  provider: FlowProvider,
  eventType: string,
  payload: unknown,
): boolean {
  if (subscription.type !== "event" && subscription.type !== "webhook" && subscription.type !== "poller") return false;
  const declaration = subscription.declaration;
  if (typeof declaration.providerId === "string" && declaration.providerId !== provider.id) return false;
  if (typeof declaration.provider === "string" && declaration.provider !== provider.name) return false;
  if (typeof declaration.eventType === "string") {
    return declaration.eventType === eventType || declaration.eventType === "*";
  }
  if (Array.isArray(declaration.eventTypes) && declaration.eventTypes.every((item) => typeof item === "string")) {
    return declaration.eventTypes.includes(eventType) || declaration.eventTypes.includes("*");
  }

  if (declaration.source === "compiled-build") return false;

  const description = typeof declaration.description === "string"
    ? declaration.description.toLowerCase()
    : JSON.stringify(declaration).toLowerCase();
  const typeTokens = eventType.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (typeTokens.some((token) => token.length > 2 && description.includes(token))) return true;

  if (eventType.startsWith("email.") && /\b(email|mail|inbox|message)\b/.test(description)) return true;
  if (eventType.startsWith("file.") && /\b(file|folder|document|upload)\b/.test(description)) return true;
  if (eventType.startsWith("calendar.") && /\b(calendar|meeting|event)\b/.test(description)) return true;
  if (eventType.startsWith("webhook.") && /\b(webhook|callback|notification)\b/.test(description)) return true;

  const payloadRecord = isPlainObject(payload) ? payload : {};
  const mailbox = typeof payloadRecord.mailbox === "string" ? payloadRecord.mailbox.toLowerCase() : "";
  if (mailbox && description.includes(mailbox)) return true;

  return false;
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

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
}

function positiveInteger(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) return null;
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
