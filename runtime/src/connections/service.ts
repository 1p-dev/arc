import { isFlowRuntimePrincipalId } from "../flowdown/runtime/principal-id.js";
import type { ConnectionClientRegistration } from "../plugins/types.js";
import { getVaultService } from "../vault/runtime.js";
import { VaultAccessDeniedError, type VaultService } from "../vault/service.js";
import type { VaultAuthorizationContext, VaultPrincipalType, VaultStoredItem } from "../vault/types.js";
import { evaluateBrokeredOffer } from "./brokered/client-registry.js";
import {
  handleBrokeredOAuthCallback,
  inspectBrokeredFinish,
  submitBrokeredFinish,
  sweepExpiredPendingBrokeredConnections,
} from "./brokered/flow.js";
import type { ByoOAuthAdapterDependencies } from "./byo-oauth/types.js";
import {
  CLOUD_DRIVE_DESCRIPTORS,
  createCloudDriveConnectionAdapter,
  type CloudDriveConnectionAdapter,
} from "./cloud-drive/adapter.js";
import {
  createCustomOAuthConnectionAdapter,
  type CustomOAuthConnectionAdapterDependencies,
} from "./custom-oauth/adapter.js";
import { ConnectionFailure } from "./failures.js";
import { connectionOperatorContext } from "./google-workspace-config.js";
import { createGoogleWorkspaceConnectionAdapter } from "./google-workspace.js";
import type { GoogleWorkspaceConnectionAdapterDependencies } from "./google-workspace.js";
import { createMicrosoft365ConnectionAdapter } from "./microsoft-365.js";
import type { Microsoft365ConnectionAdapterDependencies } from "./microsoft-365.js";
import { isConnectionOwnerAgent } from "./owner-agent.js";
import { resolvePlayerOneTestServiceReceiverUrl } from "./player-one-test-service-oauth.js";
import { createPlayerOneTestServiceConnectionAdapter } from "./player-one-test-service.js";
import type { PlayerOneTestServiceConnectionAdapterDependencies } from "./player-one-test-service.js";
import { connectionVisibleToProject } from "./project-visibility.js";
import { withProviderPack } from "./provider-packs.js";
import { providerRequest } from "./provider-request.js";
import { createConnectionRequestGate } from "./request-gate.js";
import { ConnectionOAuthIntentStore } from "./store.js";
import type {
  BrokeredFinishInspectInput,
  BrokeredFinishInspectResult,
  BrokeredFinishSubmitInput,
  BrokeredFinishSubmitResult,
  BrokeredOAuthCallbackInput,
  BrokeredOAuthCallbackResult,
  ConnectionAccess,
  ConnectionAccount,
  ConnectionAdapter,
  ConnectionCallerContext,
  ConnectionItemView,
  ConnectionRef,
  ConnectionOAuthCallbackInput,
  ConnectionOAuthCallbackResult,
  ConnectionRuntime,
  ConnectionUseSpec,
} from "./types.js";

export type ConnectionService = ReturnType<typeof createConnectionService>;
export type ConnectionServiceDependencies = GoogleWorkspaceConnectionAdapterDependencies &
  PlayerOneTestServiceConnectionAdapterDependencies &
  Microsoft365ConnectionAdapterDependencies &
  ByoOAuthAdapterDependencies &
  CustomOAuthConnectionAdapterDependencies & {
    additionalAdapters?: readonly ConnectionAdapter[];
    connectionClients?: readonly ConnectionClientRegistration[];
  };

function adapterName(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(normalized)) {
    throw new Error("connection adapter is invalid");
  }
  return normalized;
}

function connectionRef(value: ConnectionRef): ConnectionRef {
  if (
    value?.source !== "connection" ||
    value.provider !== "player-one" ||
    typeof value.adapter !== "string" ||
    typeof value.id !== "string" ||
    !value.id.trim() ||
    value.id.trim().length > 200
  ) {
    throw new Error("connection reference is invalid");
  }
  return {
    source: "connection",
    provider: "player-one",
    adapter: adapterName(value.adapter),
    id: value.id.trim(),
  };
}

/** The capabilities an adapter will build a use for, which leaves out what it does itself, such as folder sync. */
function callableCapabilities(adapter: ConnectionAdapter): Array<{ id: string; label: string }> {
  if (adapter.useForItem) {
    return adapter.manifest.capabilities.map((capability) => ({ id: capability.id, label: capability.label }));
  }
  return adapter.manifest.capabilities
    .filter((capability) => {
      try {
        adapter.use({ capability: capability.id });
        return true;
      } catch {
        return false;
      }
    })
    .map((capability) => ({ id: capability.id, label: capability.label }));
}

function agentContext(caller: ConnectionCallerContext, consumer: string, purpose: string): VaultAuthorizationContext {
  const agentId = caller.agentId?.trim();
  const sessionKey = caller.sessionKey?.trim();
  if (!agentId || !sessionKey) {
    throw new Error("a current agent and session are required to prepare connection use");
  }
  return {
    principalType: "agent",
    principalId: agentId,
    agentId,
    projectId: caller.projectId?.trim() || undefined,
    sessionKey,
    consumer,
    purpose,
    mainAgent: isConnectionOwnerAgent(agentId),
    sandboxed: caller.sandboxed === true,
    // The passthrough agent never gets this far: the connections tool refuses it, as oc_vault does.
    passthrough: false,
  };
}

/**
 * Who is given a connection of their own project without asking: the installation's owner agent,
 * and a flow the operator runs there. The grant is theirs alone. A grant to the project would let
 * every agent in it use the account, and any other agent asks for one through Vault, where a
 * person approves it.
 */
function unaskedGrantPrincipal(
  context: VaultAuthorizationContext,
): { principalType: VaultPrincipalType; principalId?: string } | undefined {
  if (context.mainAgent === true) {
    return { principalType: "main-agent" };
  }
  if (isFlowRuntimePrincipalId(context.agentId)) {
    return { principalType: "agent", principalId: context.agentId };
  }
  return undefined;
}

function normalizeUseError(error: unknown, adapterId: string): ConnectionFailure {
  return error instanceof ConnectionFailure
    ? error
    : new ConnectionFailure(
        "missing_capability",
        error instanceof Error ? error.message : "That is not something this connection gives.",
        adapterId,
      );
}

async function discoverConnectionItem(params: {
  vault: VaultService;
  adapter: ConnectionAdapter;
  ref: ConnectionRef;
  capability: string;
  access?: ConnectionAccess;
  transport?: "structured" | "proxy";
  caller: ConnectionCallerContext;
  context: VaultAuthorizationContext;
}) {
  let accessError: unknown;
  try {
    const access = await params.vault.checkItemAccess(params.context, {
      itemId: params.ref.id,
      mode: "use",
    });
    if (access.allowed) {
      return access;
    }
    accessError = new VaultAccessDeniedError();
  } catch (error) {
    accessError = error;
  }

  const projectId = params.caller.projectId?.trim();
  const principal = unaskedGrantPrincipal(params.context);
  if (!(accessError instanceof VaultAccessDeniedError) || !projectId || !principal) {
    throw accessError;
  }
  const management: VaultAuthorizationContext = {
    principalType: "operator",
    principalId: "connections",
    projectId,
    consumer: "connections",
    purpose: "maintain the owner's access to a connected account",
    operator: true,
  };
  let item: VaultStoredItem;
  try {
    item = await params.vault.getManagedItem(management, params.ref.id);
  } catch {
    throw accessError;
  }
  const view: ConnectionItemView = {
    id: item.id,
    projectId: item.projectId,
    status: item.status,
    kind: item.metadata.kind,
    tags: item.metadata.tags,
    currentVersion: item.currentVersion,
    provenance: item.metadata.provenance,
  };
  if (item.projectId !== projectId || !params.adapter.acceptsConnectionItem(view)) {
    throw accessError;
  }
  if (params.adapter.validateItemUse) {
    try {
      params.adapter.validateItemUse({
        item: view,
        capability: params.capability,
        access: params.access,
        transport: params.transport,
      });
    } catch (error) {
      throw normalizeUseError(error, params.ref.adapter);
    }
  }
  try {
    // Writing the same grant twice returns the first, so there is nothing to look up before it.
    await params.vault.grantItem(management, {
      itemId: item.id,
      ...principal,
      projectId,
      actions: ["discover", "use"],
    });
    const upgraded = await params.vault.checkItemAccess(params.context, {
      itemId: params.ref.id,
      mode: "use",
    });
    if (!upgraded.allowed) {
      throw accessError;
    }
    return upgraded;
  } catch {
    throw accessError;
  }
}

export function createConnectionService(dependencies: ConnectionServiceDependencies) {
  const store = dependencies.store ?? new ConnectionOAuthIntentStore();
  const sharedDependencies: ConnectionServiceDependencies = { ...dependencies, store };
  const adapters = new Map<string, ConnectionAdapter>();
  const register = (adapter: ConnectionAdapter): void => {
    const id = adapterName(adapter.id);
    if (adapters.has(id)) {
      throw new Error(`connection adapter already registered: ${id}`);
    }
    adapters.set(id, adapter);
  };
  const googleWorkspace = createGoogleWorkspaceConnectionAdapter(sharedDependencies);
  register(googleWorkspace);
  register(createMicrosoft365ConnectionAdapter(sharedDependencies));
  register(createCustomOAuthConnectionAdapter(sharedDependencies));
  const cloudDrives = new Map<string, CloudDriveConnectionAdapter>();
  for (const descriptor of CLOUD_DRIVE_DESCRIPTORS) {
    const adapter = createCloudDriveConnectionAdapter(descriptor, sharedDependencies);
    register(adapter);
    cloudDrives.set(adapter.provider, adapter);
  }
  const cloudDrive = (provider: string): CloudDriveConnectionAdapter => {
    const adapter = cloudDrives.get(provider);
    if (!adapter) {
      throw new Error(`unsupported cloud drive: ${provider}`);
    }
    return adapter;
  };
  if (resolvePlayerOneTestServiceReceiverUrl(sharedDependencies.env ?? process.env)) {
    register(createPlayerOneTestServiceConnectionAdapter(sharedDependencies));
  }
  for (const adapter of sharedDependencies.additionalAdapters ?? []) {
    register(adapter);
  }

  const requestGate = createConnectionRequestGate();

  const get = (id: string): ConnectionAdapter => {
    const normalized = adapterName(id);
    const adapter = adapters.get(normalized);
    if (!adapter) {
      throw new Error(`unsupported connection adapter: ${normalized}`);
    }
    return adapter;
  };

  /**
   * Everything a use of a connection checks before Vault is asked: the capability exists, the item
   * is this adapter's live connection the caller may find, its sign-in still works, and the adapter
   * agrees to the access asked.
   */
  const authorizeUse = async (params: {
    connectionRef: ConnectionRef;
    capability: string;
    access?: string;
    transport?: "structured" | "proxy";
    caller: ConnectionCallerContext;
  }) => {
    const ref = connectionRef(params.connectionRef);
    const adapter = get(ref.adapter);
    let spec: ConnectionUseSpec | undefined;
    if (!adapter.useForItem) {
      try {
        spec = adapter.use({
          capability: params.capability,
          access: params.access,
          transport: params.transport,
        });
      } catch (error) {
        throw normalizeUseError(error, ref.adapter);
      }
    }
    const discovery = agentContext(params.caller, "connections", "resolve a connected account for approved use");
    const vault = dependencies.service ?? (await getVaultService());
    const access = await discoverConnectionItem({
      vault,
      adapter,
      ref,
      capability: params.capability,
      access: params.access,
      transport: params.transport,
      caller: params.caller,
      context: discovery,
    });
    if (!adapter.acceptsConnectionItem(access.item)) {
      throw new ConnectionFailure(
        "not_connected",
        `connection '${ref.id}' is not an active ${adapter.manifest.label} account`,
        ref.adapter,
      );
    }
    if (adapter.validateItemUse) {
      try {
        adapter.validateItemUse({
          item: access.item,
          capability: params.capability,
          access: params.access,
          transport: params.transport,
        });
      } catch (error) {
        throw normalizeUseError(error, ref.adapter);
      }
    }
    if (adapter.useForItem) {
      try {
        spec = await adapter.useForItem({
          item: access.item,
          capability: params.capability,
          access: params.access,
          transport: params.transport,
        });
      } catch (error) {
        throw normalizeUseError(error, ref.adapter);
      }
    }
    if (!spec) {
      throw new ConnectionFailure("missing_capability", "That is not something this connection gives.", ref.adapter);
    }
    await adapter.checkUsable?.({ item: access.item });
    await adapter.authorizeUse?.({
      item: access.item,
      capability: params.capability,
      access: params.access,
      caller: params.caller,
    });
    return { adapter, spec, item: access.item, vault, ref };
  };

  const runtime: ConnectionRuntime = {
    catalogue: async (params = {}) => {
      const selected = params.adapter ? [get(params.adapter)] : [...adapters.values()];
      const sorted = selected.toSorted((left, right) => left.id.localeCompare(right.id));
      return await Promise.all(
        sorted.map(async (adapter) => {
          const manifest = withProviderPack(structuredClone(adapter.manifest));
          const offer = await evaluateBrokeredOffer({
            adapter: adapter.id,
            projectId: params.projectId,
            clients: sharedDependencies.connectionClients,
            logger: sharedDependencies.logger,
          });
          if (offer.available) {
            manifest.brokered = offer.offer
              ? {
                  offered: true,
                  clientId: offer.clientId,
                  capabilities: [...offer.capabilities],
                }
              : {
                  offered: false,
                  reason: offer.reason,
                };
          }
          return manifest;
        }),
      );
    },
    list: async (params = {}) => {
      await sweepExpiredPendingBrokeredConnections(brokeredCallbackDeps()).catch(() => undefined);
      const vault = dependencies.service ?? (await getVaultService());
      const items = await vault.listItems(connectionOperatorContext());
      const accounts: ConnectionAccount[] = [];
      for (const item of items) {
        if (!connectionVisibleToProject(item.projectId, params.projectId)) {
          continue;
        }
        const view = {
          id: item.id,
          projectId: item.projectId,
          status: item.status,
          kind: item.metadata.kind,
          tags: item.metadata.tags,
          currentVersion: item.currentVersion,
          provenance: item.metadata.provenance,
        };
        const adapter = [...adapters.values()].find((candidate) => candidate.acceptsConnectionItem(view));
        if (!adapter) {
          continue;
        }
        const manifest = withProviderPack(adapter.manifest);
        const accountEmail = item.metadata.provenance?.accountHint;
        const described = (await adapter.describeAccount?.({ item: view })) ?? {};
        accounts.push({
          adapter: adapter.id,
          label: manifest.label,
          ...described,
          connectionRef: { source: "connection", provider: "player-one", adapter: adapter.id, id: item.id },
          ...(accountEmail ? { accountEmail } : {}),
          ...(item.projectId ? { projectId: item.projectId } : {}),
          enabled: item.status === "active",
          gives: described.gives ?? [...(manifest.presentation?.gives ?? [])],
          capabilities: described.capabilities ?? callableCapabilities(adapter),
          ...(item.updatedAt ? { connectedAt: item.updatedAt } : {}),
        });
      }
      return accounts.toSorted(
        (left, right) =>
          left.label.localeCompare(right.label) ||
          (left.displayName ?? left.accountEmail ?? "").localeCompare(right.displayName ?? right.accountEmail ?? ""),
      );
    },
    requirements: async (params) => {
      const adapter = get(params.adapter);
      return {
        manifest: structuredClone(adapter.manifest),
        ...(await adapter.requirements(params.options)),
      };
    },
    start: async (params) => {
      const adapter = get(params.adapter);
      if (!params.credentialRef) {
        if (adapter.startWithoutCredential) {
          return await adapter.startWithoutCredential({ options: params.options, caller: params.caller });
        }
        throw new Error("A native Vault reference is required to start this connection.");
      }
      return await adapter.start({
        credentialRef: params.credentialRef,
        options: params.options,
        caller: params.caller,
      });
    },
    status: async (params) =>
      await get(params.adapter).status({
        connectionId: params.connectionId,
        credentialRef: params.credentialRef,
        caller: params.caller,
      }),
    disconnect: async (params) =>
      await get(params.adapter).disconnect({
        credentialRef: params.credentialRef,
        caller: params.caller,
        ...(params.localOnly ? { localOnly: true } : {}),
      }),
    request: async (params) => {
      const { adapter, spec, item, vault } = await authorizeUse(params);
      const policy = spec.policy;
      if (policy.protocol !== "http") {
        throw new ConnectionFailure("missing_capability", "That capability is not an HTTP API.", adapter.id);
      }
      const access = await vault.checkItemAccess(agentContext(params.caller, spec.consumer, spec.purpose), {
        itemId: item.id,
        mode: "use",
      });
      if (!access.allowed) {
        throw new VaultAccessDeniedError();
      }
      if (!adapter.requestToken) {
        throw new ConnectionFailure(
          "missing_capability",
          `${adapter.manifest.label} takes no direct request; use exec with connections use instead.`,
          adapter.id,
        );
      }
      return await requestGate(
        { connectionId: item.id, adapter: adapter.id, maxConcurrent: spec.limits?.maxConcurrentRequests ?? 1 },
        async () =>
          await providerRequest({
            policy,
            input: params,
            token: async () => await adapter.requestToken!({ item }),
            fetch: dependencies.fetch ?? globalThis.fetch,
            ...(adapter.requestFetch ? { requestFetch: adapter.requestFetch } : {}),
            ...(adapter.strictRequestPath ? { strictPath: true } : {}),
            tokenFreeLinks: spec.tokenFreeLinks,
          }),
      );
    },
    prepareUse: async (params) => {
      const { spec, item, vault, ref } = await authorizeUse(params);
      const authorization = agentContext(params.caller, spec.consumer, spec.purpose);
      const requested = await vault.requestUse(authorization, {
        itemId: item.id,
        policy: spec.policy,
        limits: spec.limits,
      });
      return {
        status: "ready",
        connectionRef: ref,
        bindingId: requested.binding.id,
        consumer: spec.consumer,
        purpose: spec.purpose,
      };
    },
    cloudDriveReadiness: async ({ provider, ...params }) =>
      provider === "gdrive"
        ? await googleWorkspace.driveReadiness(params)
        : await cloudDrive(provider).driveReadiness(params),
    cloudDriveAccessToken: async ({ provider, ...params }) =>
      provider === "gdrive"
        ? await googleWorkspace.driveAccessToken(params)
        : await cloudDrive(provider).accessToken(params),
    mailboxAccessToken: async (params) => {
      const ref = connectionRef(params.connectionRef);
      if (params.purpose !== undefined && params.purpose !== "mailbox" && params.purpose !== "send") {
        throw new Error("mailbox access token purpose must be mailbox or send");
      }
      const adapter = get(ref.adapter);
      if (!adapter.mailboxAccessToken) {
        throw new Error(`${adapter.manifest.label} connections do not provide mailbox access tokens`);
      }
      return await adapter.mailboxAccessToken({
        connectionId: ref.id,
        ...(params.forceRefresh ? { forceRefresh: true } : {}),
        ...(params.purpose ? { purpose: params.purpose } : {}),
      });
    },
  };

  const brokeredCallbackDeps = () => ({
    store,
    vault: async () => sharedDependencies.service ?? (await getVaultService()),
    deliver: sharedDependencies.deliver,
    clients: sharedDependencies.connectionClients,
    now: sharedDependencies.now,
    requestTimeoutMs: sharedDependencies.requestTimeoutMs,
    logger: sharedDependencies.logger,
  });

  return {
    runtime,
    hasAdapter(id: string): boolean {
      try {
        return adapters.has(adapterName(id));
      } catch {
        return false;
      }
    },
    async oauthCallback(adapter: string, input: ConnectionOAuthCallbackInput): Promise<ConnectionOAuthCallbackResult> {
      return await get(adapter).oauthCallback(input);
    },
    async brokeredCallback(input: BrokeredOAuthCallbackInput): Promise<BrokeredOAuthCallbackResult> {
      return await handleBrokeredOAuthCallback(input, brokeredCallbackDeps());
    },
    async brokeredFinishInspect(input: BrokeredFinishInspectInput): Promise<BrokeredFinishInspectResult> {
      return await inspectBrokeredFinish(input, brokeredCallbackDeps());
    },
    async brokeredFinishSubmit(input: BrokeredFinishSubmitInput): Promise<BrokeredFinishSubmitResult> {
      return await submitBrokeredFinish(input, brokeredCallbackDeps());
    },
    async sweepExpiredPendingBrokered(): Promise<number> {
      return await sweepExpiredPendingBrokeredConnections(brokeredCallbackDeps());
    },
  };
}
