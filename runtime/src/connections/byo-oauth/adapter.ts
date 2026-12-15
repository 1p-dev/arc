import type { VaultSearchResult } from "../../vault/service.js";
import type { VaultRef } from "../../vault/types.js";
import {
  BROKERED_CLIENT_TAG,
  isBrokeredAdapterId,
  isBrokeredConnectionBundle,
  parseBrokeredConnectionBundle,
} from "../brokered/bundle.js";
import { findConnectionClientById } from "../brokered/client-registry.js";
import { disconnectBrokeredConnection, startBrokeredConnection } from "../brokered/flow.js";
import { BrokeredAccessTokenProjector } from "../brokered/projector.js";
import { ConnectionFailure } from "../failures.js";
import { connectionOperatorContext, optionalEmail, optionalText, parseVaultRef } from "../google-workspace-config.js";
import { connectionVisibleToProject } from "../project-visibility.js";
import type {
  ConnectionAccount,
  ConnectionAdapter,
  ConnectionCallerContext,
  ConnectionItemView,
  ConnectionUseSpec,
} from "../types.js";
import { byoTokenEnvAlias, registerByoBroker } from "./broker.js";
import { parseByoOAuthBundle, serializeByoClientMaterial } from "./bundle.js";
import { handleOAuthCallback } from "./callback.js";
import { createByoAdapterContext, stateToken, type ByoAdapterContext } from "./context.js";
import { ByoAccessTokenProjector } from "./projector.js";
import { connectionRequirements, requireVaultUse, startConnection } from "./start.js";
import type { ByoAccessToken, ByoOAuthAdapterDependencies, ByoOAuthProviderDescriptor } from "./types.js";
import {
  callerVaultContext,
  connectionRef,
  disconnectedMetadata,
  isConnectedItem,
  itemProvenance,
  revokeIntegrationGrants,
  runtimeContext,
  setupConsumer,
  setupContext,
} from "./vault-items.js";

/**
 * A connection adapter for a provider the user brings their own OAuth app for.
 * The same flow as the Microsoft 365 mailbox: the app's client ID is a setup
 * option, its secret is captured through the secure form into Vault, consent
 * returns to `/oauth/<adapter>/callback`, the captured item is replaced in
 * place by an `oauth-bundle`, and only short-lived access tokens ever leave.
 */

export type ByoOAuthConnectionAdapter = ConnectionAdapter & {
  descriptor: ByoOAuthProviderDescriptor;
  /** A short-lived access token for a connected item the caller may use. Nothing durable leaves. */
  accessToken(input: {
    connectionId: string;
    caller: ConnectionCallerContext;
    forceRefresh?: boolean;
  }): Promise<ByoAccessToken>;
  /** The connected items of this adapter the caller may use, or the one named. */
  connectedItems(input: { connectionId?: string; caller: ConnectionCallerContext }): Promise<VaultSearchResult[]>;
};

/** The largest the Vault allows, as for Google: the broker streams, and drive uploads are large. */
const API_MAX_REQUEST_BYTES = 256 * 1024 * 1024;
const API_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

/**
 * How an agent reaches the provider's API. The broker adds the token, so the agent never holds it;
 * the host is the provider's own, whatever the agent asks. Methods are not narrowed for a read-only
 * ask, because Dropbox reads by POST: what the sign-in was granted is the limit.
 */
function byoUseSpec(
  descriptor: ByoOAuthProviderDescriptor,
  input: { capability: string; transport?: "structured" | "proxy" },
): ConnectionUseSpec {
  const capability = input.capability.trim().toLowerCase();
  const target = descriptor.apiTargets?.find((entry) => entry.capability === capability);
  if (!target) {
    const known = (descriptor.apiTargets ?? []).map((entry) => entry.capability).join(", ");
    throw new ConnectionFailure(
      "missing_capability",
      known
        ? `${descriptor.label} capability must use: ${known}`
        : `${descriptor.label} offers no API through a connection.`,
      descriptor.id,
    );
  }
  const transport = input.transport ?? "proxy";
  const tokenFreeLinks = target.tokenFreeLinks?.length
    ? target.tokenFreeLinks.map((rule) => ({
        keys: [...rule.keys],
        ...(rule.onPathsWith ? { onPathsWith: rule.onPathsWith } : {}),
      }))
    : undefined;
  return {
    consumer: descriptor.id,
    purpose: `use the ${target.label} through a connected account`,
    policy: {
      protocol: "http",
      transport,
      scheme: "https",
      host: target.host,
      port: 443,
      methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
      pathPrefixes: [...target.pathPrefixes],
      ...(tokenFreeLinks ? { tokenFreeLinks } : {}),
      injection: { type: "bearer" },
      envAliases: transport === "proxy" ? [byoTokenEnvAlias(descriptor.id)] : [],
      allowPrivateNetwork: false,
      allowSameOriginRedirects: false,
      maxRequestBytes: API_MAX_REQUEST_BYTES,
      maxResponseBytes: API_MAX_RESPONSE_BYTES,
      responseMode: "full",
    },
    limits: { maxConcurrentRequests: descriptor.manifest.defaults.maxConcurrentRequests },
    ...(target.tokenFreeLinks?.length ? { tokenFreeLinks: target.tokenFreeLinks } : {}),
  };
}

async function connectedItems(
  context: ByoAdapterContext,
  input: { connectionId?: string; caller: ConnectionCallerContext },
): Promise<VaultSearchResult[]> {
  const { descriptor } = context;
  const service = await context.vault();
  if (input.connectionId) {
    const item = await requireVaultUse(service, input.caller, input.connectionId);
    return isConnectedItem(descriptor, item) ? [item] : [];
  }
  const vaultContext = callerVaultContext(input.caller);
  const visible = await service.search(vaultContext, { kind: "oauth-bundle", tags: [descriptor.id], limit: 20 });
  const authorised: VaultSearchResult[] = [];
  for (const item of visible) {
    if (!isConnectedItem(descriptor, item)) {
      continue;
    }
    const access = await service.checkItemAccess(vaultContext, { itemId: item.id, mode: "use" });
    if (access.allowed) {
      authorised.push(access.item);
    }
  }
  return authorised;
}

async function accessToken(
  context: ByoAdapterContext,
  input: { connectionId: string; caller: ConnectionCallerContext; forceRefresh?: boolean },
): Promise<ByoAccessToken> {
  const { descriptor } = context;
  const service = await context.vault();
  const item = await requireVaultUse(service, input.caller, input.connectionId);
  if (!isConnectedItem(descriptor, item)) {
    throw new Error(`${descriptor.label} is not connected`);
  }
  const projected = await context.projector.project({
    itemId: item.id,
    load: async () => {
      const material = await service.resolveForIntegration(runtimeContext(descriptor, item.projectId), item.id);
      if (isBrokeredAdapterId(descriptor.id) && isBrokeredConnectionBundle(material)) {
        const bundle = parseBrokeredConnectionBundle(material, descriptor.id);
        if (!bundle.capabilities.includes("storage")) {
          material.fill(0);
          throw new ConnectionFailure(
            "missing_capability",
            `${descriptor.label} storage access was not granted to this connection.`,
            descriptor.id,
          );
        }
      }
      return material;
    },
    ...(input.forceRefresh ? { forceRefresh: true } : {}),
  });
  const accountEmail = projected.accountEmail ?? optionalEmail(itemProvenance(item)?.accountHint);
  return { ...projected, ...(accountEmail ? { accountEmail } : {}) };
}

async function status(
  context: ByoAdapterContext,
  input: { connectionId?: string; credentialRef?: VaultRef; caller: ConnectionCallerContext },
): Promise<Record<string, unknown>> {
  const { descriptor, deps } = context;
  if (input.connectionId) {
    let id: string;
    try {
      id = stateToken(descriptor, input.connectionId);
    } catch {
      return { status: "not_found" };
    }
    const intent = deps.store.get(descriptor.id, id);
    if (!intent || !connectionVisibleToProject(intent.projectId, optionalText(input.caller.projectId, 200))) {
      return { status: "not_found" };
    }
    return {
      status: intent.status,
      connectionId: intent.id,
      ...(intent.status === "complete" ? { connectionRef: connectionRef(descriptor, intent.credentialItemId) } : {}),
      ...(intent.accountHint ? { accountEmail: intent.accountHint } : {}),
      ...(intent.errorCode ? { errorCode: intent.errorCode } : {}),
    };
  }
  if (!input.credentialRef) {
    throw new Error("connectionId or credentialRef is required");
  }
  const ref = parseVaultRef(input.credentialRef);
  const item = await requireVaultUse(await context.vault(), input.caller, ref.id);
  const connected = isConnectedItem(descriptor, item);
  const accountHint = optionalEmail(itemProvenance(item)?.accountHint);
  return {
    status: connected ? "connected" : "not_connected",
    credentialRef: ref,
    ...(connected ? { connectionRef: connectionRef(descriptor, item.id) } : {}),
    ...(connected && accountHint ? { accountEmail: accountHint } : {}),
  };
}

async function disconnect(
  context: ByoAdapterContext,
  input: { credentialRef: VaultRef; caller: ConnectionCallerContext; localOnly?: boolean },
  brokeredProjector?: BrokeredAccessTokenProjector,
): Promise<Record<string, unknown>> {
  const { descriptor } = context;
  const ref = parseVaultRef(input.credentialRef);
  const service = await context.vault();
  const item = await service.getManagedItem(callerVaultContext(input.caller), ref.id);
  const management = connectionOperatorContext(item.projectId);
  if (!isConnectedItem(descriptor, item)) {
    return { status: "not_connected", credentialRef: ref };
  }
  const setupGrant = await service.grantItem(management, {
    itemId: item.id,
    principalType: "integration",
    principalId: setupConsumer(descriptor),
    projectId: item.projectId,
    actions: ["use"],
    expiresAt: context.now() + 60_000,
  });
  let material: Buffer | undefined;
  let clientMaterial: Buffer | undefined;
  try {
    material = await service.resolveForIntegration(setupContext(descriptor, item.projectId), item.id);
    if (isBrokeredAdapterId(descriptor.id) && isBrokeredConnectionBundle(material)) {
      return await disconnectBrokeredConnection({
        adapter: descriptor.id,
        service,
        item,
        material,
        ref,
        localOnly: input.localOnly,
        clients: context.deps.connectionClients,
        projector: brokeredProjector,
        revokeIntegrationGrants: async () => await revokeIntegrationGrants(descriptor, service, management, item.id),
        requestTimeoutMs: context.timeoutMs,
        logger: context.deps.logger,
      });
    }
    const bundle = parseByoOAuthBundle(material, descriptor.id);
    let remoteRevocation: "revoked" | "failed" | "unsupported" = "unsupported";
    if (descriptor.revoke) {
      try {
        await descriptor.revoke({
          accessToken: async () =>
            (await accessToken(context, { connectionId: item.id, caller: input.caller })).accessToken,
          bundle,
          fetch: context.fetch,
          timeoutMs: context.timeoutMs,
        });
        remoteRevocation = "revoked";
      } catch {
        // The local disconnect still stands; the user can revoke the app's access in the provider's settings.
        remoteRevocation = "failed";
      }
    }
    clientMaterial = serializeByoClientMaterial({
      clientId: bundle.clientId,
      clientSecret: bundle.clientSecret, // secret-scan-ok: retained tenant client
      options: bundle.options,
    });
    await service.replaceItem(management, item.id, {
      metadata: disconnectedMetadata(descriptor, item.metadata),
      material: clientMaterial,
    });
    await revokeIntegrationGrants(descriptor, service, management, item.id);
    return { status: "disconnected", credentialRef: ref, remoteRevocation };
  } finally {
    material?.fill(0);
    clientMaterial?.fill(0);
    await service.revokeGrant(management, setupGrant.id).catch(() => undefined);
  }
}

async function describeByoAccount(
  context: ByoAdapterContext,
  item: ConnectionItemView,
): Promise<
  Partial<Pick<ConnectionAccount, "clientKind" | "clientAvailable" | "grantedCapabilities" | "gives" | "capabilities">>
> {
  const { descriptor } = context;
  if (!isBrokeredAdapterId(descriptor.id) || !item.tags.includes(BROKERED_CLIENT_TAG)) {
    return {};
  }
  const service = await context.vault();
  let material: Buffer | undefined;
  try {
    material = await service.resolveForIntegration(runtimeContext(descriptor, item.projectId), item.id);
    if (!isBrokeredConnectionBundle(material)) {
      return {};
    }
    const bundle = parseBrokeredConnectionBundle(material, descriptor.id);
    const hasStorage = bundle.capabilities.includes("storage");
    const clientPresent = Boolean(findConnectionClientById(bundle.clientId, context.deps.connectionClients));
    return {
      clientKind: "brokered",
      ...(clientPresent ? {} : { clientAvailable: false }),
      grantedCapabilities: bundle.capabilities,
      gives: hasStorage ? ["storage"] : [],
      capabilities: hasStorage
        ? (descriptor.apiTargets ?? []).map((target) => ({ id: target.capability, label: target.label }))
        : [],
    };
  } catch {
    return { clientKind: "brokered" };
  } finally {
    material?.fill(0);
  }
}

export function createByoOAuthConnectionAdapter(
  descriptor: ByoOAuthProviderDescriptor,
  dependencies: ByoOAuthAdapterDependencies,
): ByoOAuthConnectionAdapter {
  let brokeredProjector: BrokeredAccessTokenProjector | undefined;
  const context = createByoAdapterContext({
    descriptor,
    deps: dependencies,
    projector: (base) => {
      const writeBack = async ({ itemId, material }: { itemId: string; material: Buffer }) => {
        const service = await base.vault();
        const item = await service.getManagedItem(connectionOperatorContext(), itemId);
        if (!isConnectedItem(descriptor, item)) {
          throw new Error("connection is no longer active");
        }
        await service.replaceItem(connectionOperatorContext(item.projectId), item.id, {
          metadata: item.metadata,
          material,
        });
      };
      if (isBrokeredAdapterId(descriptor.id)) {
        brokeredProjector = new BrokeredAccessTokenProjector({
          clients: dependencies.connectionClients,
          now: base.now,
          requestTimeoutMs: base.timeoutMs,
          logger: dependencies.logger,
          writeBack,
        });
      }
      return new ByoAccessTokenProjector({
        descriptor,
        fetch: base.fetch,
        now: base.now,
        requestTimeoutMs: base.timeoutMs,
        logger: dependencies.logger,
        writeBack,
        brokeredProjector,
      });
    },
  });
  registerByoBroker(descriptor.id, {
    apiTargets: descriptor.apiTargets ?? [],
    project: async ({ itemId, material }) => {
      const projected = await context.projector.project({ itemId, load: async () => Buffer.from(material) });
      return Buffer.from(projected.accessToken, "utf8");
    },
  });
  const brokeredAdapterId = isBrokeredAdapterId(descriptor.id) ? descriptor.id : undefined;
  return {
    id: descriptor.id,
    descriptor,
    manifest: descriptor.manifest,
    requirements: async (options) => connectionRequirements(context, options),
    start: async (input) => await startConnection(context, input),
    ...(brokeredAdapterId
      ? {
          startWithoutCredential: async (input: {
            options: Record<string, unknown>;
            caller: ConnectionCallerContext;
          }) =>
            await startBrokeredConnection({
              adapter: brokeredAdapterId,
              options: input.options,
              caller: input.caller,
              deps: {
                store: context.deps.store,
                clients: context.deps.connectionClients,
                callbackUrlOverride: context.deps.callbackUrls?.[descriptor.id],
                env: context.deps.env,
                now: context.deps.now,
                stateToken: context.deps.stateToken,
                requestTimeoutMs: context.deps.requestTimeoutMs,
                logger: context.deps.logger,
              },
            }),
        }
      : {}),
    status: async (input) => await status(context, input),
    disconnect: async (input) => await disconnect(context, input, brokeredProjector),
    acceptsConnectionItem: (item) => isConnectedItem(descriptor, item),
    describeAccount: async ({ item }) => await describeByoAccount(context, item),
    use: (input) => byoUseSpec(descriptor, input),
    authorizeUse: async ({ item }) => {
      if (!brokeredAdapterId || !item.tags.includes(BROKERED_CLIENT_TAG)) {
        return;
      }
      const service = await context.vault();
      let material: Buffer | undefined;
      try {
        material = await service.resolveForIntegration(runtimeContext(descriptor, item.projectId), item.id);
        if (!isBrokeredConnectionBundle(material)) {
          return;
        }
        const bundle = parseBrokeredConnectionBundle(material, brokeredAdapterId);
        if (!bundle.capabilities.includes("storage")) {
          throw new ConnectionFailure(
            "missing_capability",
            `${descriptor.label} storage access was not granted to this connection.`,
            descriptor.id,
          );
        }
      } finally {
        material?.fill(0);
      }
    },
    requestToken: async ({ item }) => {
      const service = await context.vault();
      const projected = await context.projector.project({
        itemId: item.id,
        load: async () => await service.resolveForIntegration(runtimeContext(descriptor, item.projectId), item.id),
      });
      return projected.accessToken;
    },
    checkUsable: async ({ item }) => {
      try {
        const service = await context.vault();
        await context.projector.project({
          itemId: item.id,
          load: async () => await service.resolveForIntegration(runtimeContext(descriptor, item.projectId), item.id),
        });
      } catch (error) {
        if (error instanceof ConnectionFailure) {
          throw error;
        }
        // Anything else, such as the provider being unreachable, is for the call itself to report.
      }
    },
    oauthCallback: async (input) => await handleOAuthCallback(context, input),
    accessToken: async (input) => await accessToken(context, input),
    connectedItems: async (input) => await connectedItems(context, input),
  };
}
