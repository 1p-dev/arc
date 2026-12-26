import {
  parseChannelAdapterProviderId,
  reconcileChannelProvidersOnce,
  setChannelAdapterEnabled,
  startChannelProviderReconciler,
} from "../../flowdown/ingress/channel-provider-reconciler.js";
import {
  maskCommandTextForResponse,
  maskFlowProviderForResponse,
  maskFlowProviderRunForResponse,
} from "../../flowdown/runtime/artifact-response-mask.js";
import { registerFlowRuntimeLocalBridgeHandlers } from "../../flowdown/runtime/local-bridge.js";
import {
  buildProviderApprovalSummary,
  rejectChannelAdapterLifecycle,
} from "../../flowdown/runtime/provider-approval.js";
import { emitProviderEvent } from "../../flowdown/runtime/provider-events.js";
import {
  listProviderSupervisorRuns,
  startFlowProvider,
  stopFlowProviderRun,
} from "../../flowdown/runtime/provider-supervisor.js";
import { getFlowProviderVaultBinding, releaseFlowProviderVaultBinding } from "../../flowdown/runtime/provider-vault.js";
import {
  deleteFlowProviderStateValue,
  disableFlowProviders,
  discoverFlowProviders,
  getFlowProvider,
  getFlowProviderRun,
  getFlowProviderState,
  listFlowProviderEvents,
  listFlowProviders,
  setFlowProviderState,
  setFlowProviderStateValue,
} from "../../flowdown/store/provider-registry.js";
import type { FlowProviderRunStatus, FlowProviderState } from "../../flowdown/store/provider-registry.js";
import type { PlayerOnePluginApi } from "../../plugins/types.js";
import { isOwnerOperatorCaller } from "../server-methods/agent-config-writer.js";
import type { GatewayClient } from "../server-methods/types.js";
import { executeInstalledFlowRuntimeCredentialRequest } from "./flowRuntimeGateway.js";

// ---------------------------------------------------------------------------
// Channel-adapter providers (Telegram, Slack, WhatsApp, email, etc.)
// are real `flow_providers` rows reconciled from `1p.json`
// by `channelProviderReconciler`. The reconciler runs at plugin startup,
// on a 60-second tick, and on demand at the top of the list/get handlers
// here so a UI refresh always sees current state. No synthesis at request
// time — the rows exist in the DB and are filtered like any other.
// ---------------------------------------------------------------------------

type GatewayHandler = (args: {
  params?: Record<string, unknown>;
  respond: (ok: boolean, payload?: unknown) => void;
  client?: GatewayClient | null;
}) => Promise<void> | void;

function requireOwnerProviderCaller(client?: GatewayClient | null): void {
  if (client && !isOwnerOperatorCaller(client)) {
    throw new Error("flow provider lifecycle actions require an owner connection");
  }
}

export function registerFlowProviderGateway(api: PlayerOnePluginApi): void {
  registerFlowRuntimeLocalBridgeHandlers(createFlowProviderBridgeHandlers(api));
  startChannelProviderReconciler();

  api.registerGatewayMethod(
    "flow.providers.list",
    withResponse(async (params) => {
      const workspaceId = typeof params.workspaceId === "string" ? params.workspaceId : undefined;
      const stateFilter = parseOptionalState(params.state);
      reconcileChannelProvidersOnce();
      await discoverFlowProviders({ workspaceId });
      return { providers: listFlowProviders({ workspaceId, state: stateFilter }).map(maskFlowProviderForResponse) };
    }),
  );

  api.registerGatewayMethod(
    "flow.providers.get",
    withResponse(async (params) => {
      const providerId = requiredString(params.providerId, "providerId");
      reconcileChannelProvidersOnce();
      await discoverFlowProviders();
      const provider = getFlowProvider(providerId);
      if (!provider) {
        throw new Error(`provider not found: ${providerId}`);
      }
      return { provider: maskFlowProviderForResponse(provider) };
    }),
  );

  api.registerGatewayMethod(
    "flow.providers.register",
    withResponse(async (params, client) => {
      requireOwnerProviderCaller(client);
      const providers = await discoverFlowProviders({
        workspaceId: typeof params.workspaceId === "string" ? params.workspaceId : undefined,
      });
      return { providers: providers.map(maskFlowProviderForResponse), registered: providers.length };
    }),
  );

  api.registerGatewayMethod(
    "flow.providers.killAll",
    withResponse(async (_params, client) => {
      requireOwnerProviderCaller(client);
      await discoverFlowProviders();
      return {
        disabled: disableFlowProviders(listFlowProviders(), "Provider dispatch disabled by operator kill switch"),
      };
    }),
  );

  api.registerGatewayMethod(
    "flow.providers.sample",
    withResponse(async (params, client) => {
      requireOwnerProviderCaller(client);
      const providerId = requiredString(params.providerId, "providerId");
      reconcileChannelProvidersOnce();
      await discoverFlowProviders();
      const provider = getFlowProvider(providerId);
      if (!provider) {
        throw new Error(`provider not found: ${providerId}`);
      }
      rejectChannelAdapterLifecycle(provider, "sample");
      const run = await startFlowProviderForResponse({
        providerId,
        dryRun: true,
        extraArgs: stringArray(params.extraArgs),
      });
      return {
        provider: maskFlowProviderForResponse(provider),
        run: maskFlowProviderRunForResponse(run),
        events: listFlowProviderEvents({ providerId, limit: 20 }),
      };
    }),
  );

  api.registerGatewayMethod(
    "flow.providers.start",
    withResponse(async (params, client) => {
      requireOwnerProviderCaller(client);
      const providerId = requiredString(params.providerId, "providerId");
      reconcileChannelProvidersOnce();
      await discoverFlowProviders();
      const provider = getFlowProvider(providerId);
      if (!provider) {
        throw new Error(`provider not found: ${providerId}`);
      }
      rejectChannelAdapterLifecycle(provider, "start");
      return {
        run: maskFlowProviderRunForResponse(
          await startFlowProviderForResponse({
            providerId,
            dryRun: params.dryRun === true,
            extraArgs: stringArray(params.extraArgs),
          }),
        ),
      };
    }),
  );

  api.registerGatewayMethod(
    "flow.providers.stop",
    withResponse(async (params, client) => {
      requireOwnerProviderCaller(client);
      const providerId = typeof params.providerId === "string" ? params.providerId : undefined;
      if (providerId) {
        reconcileChannelProvidersOnce();
        await discoverFlowProviders();
        const provider = getFlowProvider(providerId);
        if (provider) {
          rejectChannelAdapterLifecycle(provider, "stop");
        }
      }
      return {
        run: maskFlowProviderRunForResponse(
          await stopFlowProviderRun({
            runId: typeof params.runId === "string" ? params.runId : undefined,
            providerId,
            reason: typeof params.reason === "string" ? params.reason : undefined,
          }),
        ),
      };
    }),
  );

  api.registerGatewayMethod(
    "flow.providers.restart",
    withResponse(async (params, client) => {
      requireOwnerProviderCaller(client);
      const providerId = requiredString(params.providerId, "providerId");
      reconcileChannelProvidersOnce();
      await discoverFlowProviders();
      const provider = getFlowProvider(providerId);
      if (!provider) {
        throw new Error(`provider not found: ${providerId}`);
      }
      rejectChannelAdapterLifecycle(provider, "restart");
      try {
        await stopFlowProviderRun({ providerId, reason: "provider_restart" });
      } catch {
        // No running process is fine for restart.
      }
      return { run: maskFlowProviderRunForResponse(await startFlowProviderForResponse({ providerId })) };
    }),
  );

  api.registerGatewayMethod(
    "flow.providers.runs",
    withResponse(async (params) => ({
      runs: listProviderSupervisorRuns({
        providerId: typeof params.providerId === "string" ? params.providerId : undefined,
        workspaceId: typeof params.workspaceId === "string" ? params.workspaceId : undefined,
        status: parseOptionalRunStatus(params.status),
        limit: params.limit == null ? undefined : numberParam(params.limit, "limit"),
        offset: params.offset == null ? undefined : numberParam(params.offset, "offset"),
      }).map(maskFlowProviderRunForResponse),
    })),
  );

  api.registerGatewayMethod(
    "flow.providers.approval",
    withResponse(async (params) => {
      reconcileChannelProvidersOnce();
      await discoverFlowProviders();
      const summary = await buildProviderApprovalSummary(requiredString(params.providerId, "providerId"));
      return {
        ...summary,
        provider: maskFlowProviderForResponse(summary.provider),
        recentRuns: summary.recentRuns.map(maskFlowProviderRunForResponse),
      };
    }),
  );

  api.registerGatewayMethod(
    "flow.providers.setState",
    withResponse(async (params, client) => {
      requireOwnerProviderCaller(client);
      const providerId = requiredString(params.providerId, "providerId");
      const state = parseRequiredState(params.state);
      reconcileChannelProvidersOnce();
      await discoverFlowProviders();
      const existing = getFlowProvider(providerId);
      if (existing?.managedBy === "channel-adapter") {
        // Toggling a channel-adapter provider routes through 1p.json
        // — flip the channel/account `enabled` flag and re-run the
        // reconciler so the row state mirrors immediately. `draft` makes
        // no sense for adapters: collapse it to `disabled`.
        if (state === "draft") {
          throw new Error(`Channel-adapter providers only support active or disabled (got: ${state}).`);
        }
        const target = parseChannelAdapterProviderId(providerId);
        if (!target) {
          throw new Error(`unrecognised channel-adapter provider id: ${providerId}`);
        }
        await setChannelAdapterEnabled(target, state === "active");
        reconcileChannelProvidersOnce();
        const updated = getFlowProvider(providerId);
        if (!updated) {
          throw new Error(`provider not found after toggle: ${providerId}`);
        }
        return { provider: maskFlowProviderForResponse(updated) };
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
        provider: maskFlowProviderForResponse(
          setFlowProviderState({
            providerId,
            state,
            approvedBy: typeof params.approvedBy === "string" ? params.approvedBy : "operator",
          }),
        ),
      };
    }),
  );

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

  api.registerGatewayMethod(
    "flow.events.emit",
    withResponse(async (params, client) => {
      if (client && !isOwnerOperatorCaller(client) && !client.internal?.localRuntimeCapability) {
        throw new Error("flow.events.emit requires an owner connection or a flow provider capability");
      }
      return {
        event: await emitProviderEvent({
          providerId: requiredString(params.providerId, "providerId"),
          type: requiredString(params.type, "type"),
          payload: params.payload ?? {},
          dedupeKey: typeof params.dedupeKey === "string" ? params.dedupeKey : null,
          occurredAt: typeof params.occurredAt === "string" ? params.occurredAt : null,
          agentId: typeof params.agentId === "string" ? params.agentId : undefined,
          cfg: api.config,
        }),
      };
    }),
  );

  api.registerGatewayMethod(
    "flow.providerState.get",
    withResponse(async (params) => {
      const providerId = await requireProviderId(params.providerId);
      return {
        value: getFlowProviderState(providerId, requiredString(params.key, "key")),
      };
    }),
  );

  api.registerGatewayMethod(
    "flow.providerState.set",
    withResponse(async (params, client) => {
      if (client && !isOwnerOperatorCaller(client) && !client.internal?.localRuntimeCapability) {
        throw new Error("flow.providerState.set requires an owner connection or a flow provider capability");
      }
      const providerId = await requireProviderId(params.providerId);
      const key = requiredString(params.key, "key");
      setFlowProviderStateValue(providerId, key, params.value ?? null);
      return { ok: true };
    }),
  );

  api.registerGatewayMethod(
    "flow.providerState.delete",
    withResponse(async (params, client) => {
      if (client && !isOwnerOperatorCaller(client) && !client.internal?.localRuntimeCapability) {
        throw new Error("flow.providerState.delete requires an owner connection or a flow provider capability");
      }
      return {
        deleted: deleteFlowProviderStateValue(
          await requireProviderId(params.providerId),
          requiredString(params.key, "key"),
        ),
      };
    }),
  );
}

function createFlowProviderBridgeHandlers(
  api: PlayerOnePluginApi,
): Map<string, (params: Record<string, unknown>) => Promise<unknown>> {
  const executeCredentialRequest = async (params: Record<string, unknown>) => {
    const providerId = await requireProviderId(params.providerId);
    const runId = requiredString(params.providerRunId, "providerRunId");
    const run = getFlowProviderRun(runId);
    if (!run || run.providerId !== providerId || run.status !== "running") {
      throw new Error("provider run is unavailable");
    }
    const bindingName = requiredString(params.binding, "binding");
    const request = isPlainObject(params.request) ? params.request : null;
    if (!request) {
      throw new Error("credential request must be an object");
    }
    const binding = getFlowProviderVaultBinding(runId, bindingName);
    if (!binding) {
      throw new Error("credential binding is missing, expired, or released");
    }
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
    [
      "flow.events.emit",
      async (params) => ({
        event: await emitProviderEvent({
          providerId: requiredString(params.providerId, "providerId"),
          type: requiredString(params.type, "type"),
          payload: params.payload ?? {},
          dedupeKey: typeof params.dedupeKey === "string" ? params.dedupeKey : null,
          occurredAt: typeof params.occurredAt === "string" ? params.occurredAt : null,
          agentId: typeof params.agentId === "string" ? params.agentId : undefined,
          cfg: api.config,
        }),
      }),
    ],
    [
      "flow.providerState.get",
      async (params) => {
        const providerId = await requireProviderId(params.providerId);
        return {
          value: getFlowProviderState(providerId, requiredString(params.key, "key")),
        };
      },
    ],
    [
      "flow.providerState.set",
      async (params) => {
        const providerId = await requireProviderId(params.providerId);
        setFlowProviderStateValue(providerId, requiredString(params.key, "key"), params.value ?? null);
        return { ok: true };
      },
    ],
    [
      "flow.providerState.delete",
      async (params) => ({
        deleted: deleteFlowProviderStateValue(
          await requireProviderId(params.providerId),
          requiredString(params.key, "key"),
        ),
      }),
    ],
    ["flow.provider.credentials.request", executeCredentialRequest],
    ["flow.provider.credentials.use", executeCredentialRequest],
    [
      "flow.provider.credentials.release",
      async (params) => {
        const providerId = await requireProviderId(params.providerId);
        const runId = requiredString(params.providerRunId, "providerRunId");
        const run = getFlowProviderRun(runId);
        if (!run || run.providerId !== providerId || run.status !== "running") {
          throw new Error("provider run is unavailable");
        }
        const binding = requiredString(params.binding, "binding");
        const released = await releaseFlowProviderVaultBinding(runId, binding);
        if (!released) {
          throw new Error("credential binding is missing, expired, or released");
        }
        return { ok: true, binding, released: true };
      },
    ],
  ]);
}

async function startFlowProviderForResponse(params: Parameters<typeof startFlowProvider>[0]) {
  try {
    return await startFlowProvider(params);
  } catch (err) {
    throw new Error(maskCommandTextForResponse(err instanceof Error ? err.message : String(err)), { cause: err });
  }
}

function withResponse(
  fn: (params: Record<string, unknown>, client?: GatewayClient | null) => Promise<unknown>,
): GatewayHandler {
  return async ({ params, respond, client }) => {
    try {
      respond(true, await fn(params ?? {}, client));
    } catch (err) {
      respond(false, {
        error: "flow_provider_error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

function parseOptionalState(value: unknown): FlowProviderState | undefined {
  if (value == null) {
    return undefined;
  }
  return parseRequiredState(value);
}

function parseRequiredState(value: unknown): FlowProviderState {
  if (value === "draft" || value === "active" || value === "disabled") {
    return value;
  }
  throw new Error("state must be draft, active, or disabled");
}

function parseOptionalRunStatus(value: unknown): FlowProviderRunStatus | undefined {
  if (value == null) {
    return undefined;
  }
  if (value === "running" || value === "completed" || value === "failed" || value === "stopped") {
    return value;
  }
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
  if (!getFlowProvider(providerId)) {
    throw new Error(`provider not found: ${providerId}`);
  }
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
