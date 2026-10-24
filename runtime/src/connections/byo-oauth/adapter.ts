import type { VaultSearchResult } from "../../vault/service.js";
import type { VaultRef } from "../../vault/types.js";
import { connectionOperatorContext, optionalEmail, optionalText, parseVaultRef } from "../google-workspace-config.js";
import { connectionVisibleToProject } from "../project-visibility.js";
import type { ConnectionAdapter, ConnectionCallerContext } from "../types.js";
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
    load: async () => await service.resolveForIntegration(runtimeContext(descriptor, item.projectId), item.id),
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
  input: { credentialRef: VaultRef; caller: ConnectionCallerContext },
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

export function createByoOAuthConnectionAdapter(
  descriptor: ByoOAuthProviderDescriptor,
  dependencies: ByoOAuthAdapterDependencies,
): ByoOAuthConnectionAdapter {
  const context = createByoAdapterContext({
    descriptor,
    deps: dependencies,
    projector: (base) =>
      new ByoAccessTokenProjector({
        descriptor,
        fetch: base.fetch,
        now: base.now,
        requestTimeoutMs: base.timeoutMs,
        logger: dependencies.logger,
        writeBack: async ({ itemId, material }) => {
          const service = await base.vault();
          const item = await service.getManagedItem(connectionOperatorContext(), itemId);
          if (!isConnectedItem(descriptor, item)) {
            throw new Error("connection is no longer active");
          }
          await service.replaceItem(connectionOperatorContext(item.projectId), item.id, {
            metadata: item.metadata,
            material,
          });
        },
      }),
  });
  return {
    id: descriptor.id,
    descriptor,
    manifest: descriptor.manifest,
    requirements: async (options) => connectionRequirements(context, options),
    start: async (input) => await startConnection(context, input),
    status: async (input) => await status(context, input),
    disconnect: async (input) => await disconnect(context, input),
    acceptsConnectionItem: (item) => isConnectedItem(descriptor, item),
    use: () => {
      throw new Error(
        `${descriptor.label} connections are used by workspace folder sync and are not projected through the Vault broker`,
      );
    },
    oauthCallback: async (input) => await handleOAuthCallback(context, input),
    accessToken: async (input) => await accessToken(context, input),
    connectedItems: async (input) => await connectedItems(context, input),
  };
}
