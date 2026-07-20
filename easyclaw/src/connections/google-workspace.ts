import { getVaultService } from "../vault/runtime.js";
import {
  VaultAccessDeniedError,
  type VaultSearchResult,
  type VaultService,
} from "../vault/service.js";
import type { VaultAuthorizationContext, VaultRef, VaultStoredItem } from "../vault/types.js";
import { handleGoogleWorkspaceOAuthCallback } from "./google-workspace-callback.js";
import {
  assertGoogleOAuthClientSource,
  parseGoogleOAuthClientSourceMaterial,
} from "./google-workspace-client.js";
import {
  GOOGLE_WORKSPACE_ADAPTER_ID,
  GOOGLE_WORKSPACE_SETUP_CONSUMER,
  buildGoogleAuthorisationUrl,
  connectionOperatorContext,
  disconnectedGoogleMetadata,
  getGoogleWorkspaceConnectionRequirements,
  googleSetupContext,
  newOAuthState,
  normalizeConnectionOrigin,
  optionalText,
  parseGoogleWorkspaceIntentOptions,
  parseVaultRef,
  resolveGoogleWorkspaceCallbackUrl,
  revokeGoogleIntegrationGrants,
  validateOAuthState,
} from "./google-workspace-config.js";
import { revokeGoogleRefreshToken, serializeGoogleWebClient } from "./google-workspace-exchange.js";
import {
  GOOGLE_WORKSPACE_BROKER_CONSUMER,
  parseGoogleWorkspaceOAuthBundle,
} from "./google-workspace-oauth.js";
import { ConnectionOAuthIntentStore } from "./store.js";
import type {
  ConnectionAdapter,
  ConnectionCallerContext,
  ConnectionDelivery,
  ConnectionOAuthIntent,
} from "./types.js";

const INTENT_TTL_MS = 15 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;

type Logger = { warn(message: string): void };

export type GoogleWorkspaceConnectionAdapterDependencies = {
  store?: ConnectionOAuthIntentStore;
  service?: VaultService;
  deliver: ConnectionDelivery;
  callbackUrl?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  logger?: Logger;
  now?: () => number;
  stateToken?: () => string;
  requestTimeoutMs?: number;
};

function callerSession(caller: ConnectionCallerContext): string {
  const sessionKey = optionalText(caller.sessionKey, 2_048);
  if (!sessionKey) throw new Error("a current chat session is required to start OAuth");
  return sessionKey;
}

function callbackUrl(dependencies: GoogleWorkspaceConnectionAdapterDependencies): string {
  return dependencies.callbackUrl ?? resolveGoogleWorkspaceCallbackUrl(dependencies.env);
}

function callerVaultContext(caller: ConnectionCallerContext): VaultAuthorizationContext {
  const sessionKey = callerSession(caller);
  const agentId = optionalText(caller.agentId, 200);
  if (!agentId) throw new Error("a current agent is required to manage connections");
  return {
    principalType: "agent",
    principalId: agentId,
    agentId,
    projectId: optionalText(caller.projectId, 200),
    sessionKey,
    consumer: "connections",
    purpose: "manage a tenant-owned external connection",
    mainAgent: agentId === "main",
    sandboxed: false,
    passthrough: false,
  };
}

async function requireVaultUse(
  service: VaultService,
  caller: ConnectionCallerContext,
  itemId: string,
): Promise<VaultSearchResult> {
  const access = await service.checkItemAccess(callerVaultContext(caller), {
    itemId,
    mode: "use",
  });
  if (!access.allowed) throw new VaultAccessDeniedError();
  return access.item;
}

async function startConnection(
  input: {
    credentialRef: VaultRef;
    options: Record<string, unknown>;
    caller: ConnectionCallerContext;
  },
  deps: Required<Pick<GoogleWorkspaceConnectionAdapterDependencies, "store" | "deliver">> &
    GoogleWorkspaceConnectionAdapterDependencies,
): Promise<Record<string, unknown>> {
  const sessionKey = callerSession(input.caller);
  const agentId = optionalText(input.caller.agentId, 200);
  const projectId = optionalText(input.caller.projectId, 200);
  const origin = normalizeConnectionOrigin(input.caller.origin);
  const ref = parseVaultRef(input.credentialRef);
  const requirements = getGoogleWorkspaceConnectionRequirements(input.options, {
    callbackUrl: callbackUrl(deps),
  });
  const now = (deps.now ?? Date.now)();
  const expiresAt = now + INTENT_TTL_MS;
  const service = deps.service ?? (await getVaultService());
  const authorisedItem = await requireVaultUse(service, input.caller, ref.id);
  const management = connectionOperatorContext(authorisedItem.projectId);
  const item = await service.getManagedItem(management, authorisedItem.id);
  const clientSource = assertGoogleOAuthClientSource(item);
  const setupGrant = await service.grantItem(management, {
    itemId: item.id,
    principalType: "integration",
    principalId: GOOGLE_WORKSPACE_SETUP_CONSUMER,
    projectId: item.projectId,
    actions: ["use"],
    expiresAt,
  });
  let material: Buffer | undefined;
  try {
    material = await service.resolveForIntegration(googleSetupContext(item.projectId), item.id);
    const client = parseGoogleOAuthClientSourceMaterial({
      source: clientSource,
      material,
      expectedCallbackUrl: requirements.callbackUrl,
    });
    const state = validateOAuthState((deps.stateToken ?? newOAuthState)());
    deps.store.prune(now);
    deps.store.create({
      id: state,
      adapter: GOOGLE_WORKSPACE_ADAPTER_ID,
      sessionKey,
      agentId,
      projectId,
      origin,
      credentialItemId: item.id,
      setupGrantId: setupGrant.id,
      options: { services: requirements.services, access: requirements.access },
      scopes: requirements.scopes,
      callbackUrl: requirements.callbackUrl,
      status: "pending",
      expiresAt,
      createdAt: now,
      updatedAt: now,
    });
    return {
      connectionId: state,
      authorizationUrl: buildGoogleAuthorisationUrl({
        clientId: client.clientId,
        callbackUrl: requirements.callbackUrl,
        scopes: requirements.scopes,
        state,
      }),
      expiresAt,
      ...requirements,
    };
  } catch (error) {
    await service.revokeGrant(management, setupGrant.id).catch(() => undefined);
    throw error;
  } finally {
    material?.fill(0);
  }
}

async function status(
  input: { connectionId?: string; credentialRef?: VaultRef; caller: ConnectionCallerContext },
  deps: Required<Pick<GoogleWorkspaceConnectionAdapterDependencies, "store">> &
    GoogleWorkspaceConnectionAdapterDependencies,
): Promise<Record<string, unknown>> {
  const projectId = optionalText(input.caller.projectId, 200);
  if (input.connectionId) {
    let id: string;
    try {
      id = validateOAuthState(input.connectionId);
    } catch {
      return { status: "not_found" };
    }
    const intent = deps.store.get(GOOGLE_WORKSPACE_ADAPTER_ID, id);
    if (!intent || (projectId && intent.projectId !== projectId)) return { status: "not_found" };
    return {
      status: intent.status,
      connectionId: intent.id,
      ...(intent.accountHint ? { accountEmail: intent.accountHint } : {}),
      ...(intent.errorCode ? { errorCode: intent.errorCode } : {}),
      services: parseGoogleWorkspaceIntentOptions(intent.options).services,
    };
  }
  if (!input.credentialRef) throw new Error("connectionId or credentialRef is required");
  const ref = parseVaultRef(input.credentialRef);
  const service = deps.service ?? (await getVaultService());
  const item = await requireVaultUse(service, input.caller, ref.id);
  const connected = isConnectedGoogleWorkspaceItem(item);
  const provenance = googleWorkspaceItemProvenance(item);
  return {
    status: connected ? "connected" : "not_connected",
    credentialRef: ref,
    ...(connected && provenance?.accountHint ? { accountEmail: provenance.accountHint } : {}),
  };
}

async function disconnect(
  input: { credentialRef: VaultRef; caller: ConnectionCallerContext },
  deps: GoogleWorkspaceConnectionAdapterDependencies,
): Promise<Record<string, unknown>> {
  const ref = parseVaultRef(input.credentialRef);
  const service = deps.service ?? (await getVaultService());
  const item = await service.getManagedItem(callerVaultContext(input.caller), ref.id);
  const management = connectionOperatorContext(item.projectId);
  if (!isConnectedGoogleWorkspaceItem(item)) return { status: "not_connected", credentialRef: ref };
  const expiresAt = (deps.now ?? Date.now)() + 60_000;
  const setupGrant = await service.grantItem(management, {
    itemId: item.id,
    principalType: "integration",
    principalId: GOOGLE_WORKSPACE_SETUP_CONSUMER,
    projectId: item.projectId,
    actions: ["use"],
    expiresAt,
  });
  let material: Buffer | undefined;
  let clientMaterial: Buffer | undefined;
  try {
    material = await service.resolveForIntegration(googleSetupContext(item.projectId), item.id);
    const bundle = parseGoogleWorkspaceOAuthBundle(material);
    const remoteRevocation = await revokeGoogleRefreshToken({
      fetch: deps.fetch ?? globalThis.fetch,
      timeoutMs: deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS,
      refreshToken: bundle.refreshToken, // secret-scan-ok: trusted revocation request
    });
    let currentCallback: string | undefined;
    try {
      currentCallback = callbackUrl(deps);
    } catch {
      // A disconnected client can remain stored until a public URL is configured.
    }
    clientMaterial = serializeGoogleWebClient(
      { clientId: bundle.clientId, clientSecret: bundle.clientSecret }, // secret-scan-ok: retained tenant Web client
      currentCallback,
    );
    await service.replaceItem(management, item.id, {
      metadata: disconnectedGoogleMetadata(item.metadata),
      material: clientMaterial,
    });
    await revokeGoogleIntegrationGrants(service, management, item.id);
    return { status: "disconnected", credentialRef: ref, remoteRevocation };
  } finally {
    material?.fill(0);
    clientMaterial?.fill(0);
    await service.revokeGrant(management, setupGrant.id).catch(() => undefined);
  }
}

type GoogleWorkspaceItemView = VaultStoredItem | VaultSearchResult;

function googleWorkspaceItemKind(item: GoogleWorkspaceItemView) {
  return "metadata" in item ? item.metadata.kind : item.kind;
}

function googleWorkspaceItemProvenance(item: GoogleWorkspaceItemView) {
  return "metadata" in item ? item.metadata.provenance : item.provenance;
}

export function isConnectedGoogleWorkspaceItem(item: GoogleWorkspaceItemView): boolean {
  return (
    item.status === "active" &&
    googleWorkspaceItemKind(item) === "oauth-bundle" &&
    googleWorkspaceItemProvenance(item)?.provider === GOOGLE_WORKSPACE_BROKER_CONSUMER
  );
}

export function createGoogleWorkspaceConnectionAdapter(
  dependencies: GoogleWorkspaceConnectionAdapterDependencies,
): ConnectionAdapter {
  const deps = {
    ...dependencies,
    store: dependencies.store ?? new ConnectionOAuthIntentStore(),
  };
  return {
    id: GOOGLE_WORKSPACE_ADAPTER_ID,
    requirements: async (options) => ({
      ...getGoogleWorkspaceConnectionRequirements(options, { callbackUrl: callbackUrl(deps) }),
    }),
    start: async (input) => await startConnection(input, deps),
    status: async (input) => await status(input, deps),
    disconnect: async (input) => await disconnect(input, deps),
    oauthCallback: async (input) => await handleGoogleWorkspaceOAuthCallback(input, deps),
  };
}
