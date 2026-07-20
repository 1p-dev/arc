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
  GoogleWorkspaceAccessTokenProjector,
  parseGoogleWorkspaceOAuthBundle,
} from "./google-workspace-oauth.js";
import { ConnectionOAuthIntentStore } from "./store.js";
import type {
  ConnectionAdapter,
  ConnectionCallerContext,
  ConnectionDelivery,
  ConnectionOAuthIntent,
  GoogleWorkspaceDriveCredentials,
  GoogleWorkspaceDriveReadiness,
} from "./types.js";

const INTENT_TTL_MS = 15 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const GOOGLE_DRIVE_SCOPE = "https://www.googleapis.com/auth/drive";
const GOOGLE_DRIVE_ABOUT_URL =
  "https://www.googleapis.com/drive/v3/about?fields=user%28emailAddress%29";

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
  accessTokenProjector?: Pick<GoogleWorkspaceAccessTokenProjector, "projectBundle">;
};

export type GoogleWorkspaceConnectionAdapter = ConnectionAdapter & {
  driveReadiness(input: {
    connectionId?: string;
    caller: ConnectionCallerContext;
  }): Promise<GoogleWorkspaceDriveReadiness>;
  driveCredentials(input: {
    connectionId: string;
    caller: ConnectionCallerContext;
  }): Promise<GoogleWorkspaceDriveCredentials>;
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

function googleWorkspaceRuntimeContext(projectId?: string): VaultAuthorizationContext {
  return {
    principalType: "integration",
    principalId: GOOGLE_WORKSPACE_BROKER_CONSUMER,
    projectId,
    consumer: GOOGLE_WORKSPACE_BROKER_CONSUMER,
    purpose: "use a tenant-owned Google Workspace connection",
  };
}

function driveAccount(item: VaultSearchResult): {
  connectionId: string;
  accountEmail?: string;
} {
  const accountEmail = googleWorkspaceItemProvenance(item)?.accountHint;
  return {
    connectionId: item.id,
    ...(accountEmail ? { accountEmail } : {}),
  };
}

async function connectedGoogleItems(
  service: VaultService,
  input: { connectionId?: string; caller: ConnectionCallerContext },
): Promise<VaultSearchResult[]> {
  if (input.connectionId) {
    const item = await requireVaultUse(service, input.caller, input.connectionId);
    return isConnectedGoogleWorkspaceItem(item) ? [item] : [];
  }
  const context = callerVaultContext(input.caller);
  const visible = await service.search(context, {
    kind: "oauth-bundle",
    tags: ["google-workspace"],
    limit: 20,
  });
  const authorised: VaultSearchResult[] = [];
  for (const item of visible) {
    if (!isConnectedGoogleWorkspaceItem(item)) continue;
    const access = await service.checkItemAccess(context, { itemId: item.id, mode: "use" });
    if (access.allowed) authorised.push(access.item);
  }
  return authorised;
}

function googleDriveFailureStatus(response: Response, body: string): GoogleWorkspaceDriveReadiness["status"] {
  const normalized = body.toLowerCase();
  if (
    normalized.includes("service_disabled") ||
    normalized.includes("accessnotconfigured") ||
    normalized.includes("has not been used") ||
    (normalized.includes("drive api") && normalized.includes("disabled"))
  ) {
    return "api_disabled";
  }
  if (response.status === 401 || response.status === 403) return "reconnect_required";
  return "temporarily_unavailable";
}

async function probeGoogleDriveAccount(
  item: VaultSearchResult,
  service: VaultService,
  deps: GoogleWorkspaceConnectionAdapterDependencies & {
    accessTokenProjector: Pick<GoogleWorkspaceAccessTokenProjector, "projectBundle">;
  },
): Promise<GoogleWorkspaceDriveReadiness> {
  const account = driveAccount(item);
  let material: Buffer | undefined;
  let accessToken: Buffer | undefined;
  try {
    material = await service.resolveForIntegration(
      googleWorkspaceRuntimeContext(item.projectId),
      item.id,
    );
    const bundle = parseGoogleWorkspaceOAuthBundle(material);
    if (!bundle.scopes.includes(GOOGLE_DRIVE_SCOPE)) {
      return { status: "missing_scope", ...account };
    }
    const projected = await deps.accessTokenProjector.projectBundle({
      material,
      itemId: item.id,
      itemVersion: item.currentVersion,
    });
    accessToken = projected.token; // secret-scan-ok -- short-lived projected token
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS,
    );
    timeout.unref?.();
    let response: Response;
    try {
      response = await (deps.fetch ?? globalThis.fetch)(GOOGLE_DRIVE_ABOUT_URL, {
        headers: { Authorization: `Bearer ${accessToken.toString("utf8")}` }, // secret-scan-ok: short-lived request header
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }
    const body = (await response.text()).slice(0, 64 * 1024);
    if (!response.ok) return { status: googleDriveFailureStatus(response, body), ...account };
    return { status: "ready", ...account };
  } catch (error) {
    const message = error instanceof Error ? error.message.toLowerCase() : "";
    return {
      status: message.includes("needs to be reconnected")
        ? "reconnect_required"
        : "temporarily_unavailable",
      ...account,
    };
  } finally {
    accessToken?.fill(0);
    material?.fill(0);
  }
}

async function driveReadiness(
  input: { connectionId?: string; caller: ConnectionCallerContext },
  deps: GoogleWorkspaceConnectionAdapterDependencies & {
    accessTokenProjector: Pick<GoogleWorkspaceAccessTokenProjector, "projectBundle">;
  },
): Promise<GoogleWorkspaceDriveReadiness> {
  const service = deps.service ?? (await getVaultService());
  const items = await connectedGoogleItems(service, input);
  if (items.length === 0) return { status: "missing_connection" };
  const results = await Promise.all(
    items.map(async (item) => await probeGoogleDriveAccount(item, service, deps)),
  );
  if (results.length > 1) {
    return {
      status: "choose_account",
      accounts: results.flatMap((result) =>
        result.connectionId
          ? [{
              connectionId: result.connectionId,
              ...(result.accountEmail ? { accountEmail: result.accountEmail } : {}),
            }]
          : [],
      ),
    };
  }
  const ready = results.filter(
    (result): result is GoogleWorkspaceDriveReadiness & { connectionId: string } =>
      result.status === "ready" && typeof result.connectionId === "string",
  );
  if (ready.length === 1) return ready[0];
  for (const status of [
    "api_disabled",
    "missing_scope",
    "reconnect_required",
    "temporarily_unavailable",
  ] as const) {
    const match = results.find((result) => result.status === status);
    if (match) return match;
  }
  return { status: "missing_connection" };
}

async function driveCredentials(
  input: { connectionId: string; caller: ConnectionCallerContext },
  deps: GoogleWorkspaceConnectionAdapterDependencies & {
    accessTokenProjector: Pick<GoogleWorkspaceAccessTokenProjector, "projectBundle">;
  },
): Promise<GoogleWorkspaceDriveCredentials> {
  const service = deps.service ?? (await getVaultService());
  const item = await requireVaultUse(service, input.caller, input.connectionId);
  if (!isConnectedGoogleWorkspaceItem(item)) throw new Error("Google Workspace is not connected");
  let material: Buffer | undefined;
  let projectedToken: Buffer | undefined;
  try {
    material = await service.resolveForIntegration(
      googleWorkspaceRuntimeContext(item.projectId),
      item.id,
    );
    const bundle = parseGoogleWorkspaceOAuthBundle(material);
    if (!bundle.scopes.includes(GOOGLE_DRIVE_SCOPE)) {
      throw new Error("Google Workspace Drive read/write access is required");
    }
    const projected = await deps.accessTokenProjector.projectBundle({
      material,
      itemId: item.id,
      itemVersion: item.currentVersion,
    });
    projectedToken = projected.token; // secret-scan-ok -- short-lived projected token
    const accountEmail = bundle.accountEmail ?? googleWorkspaceItemProvenance(item)?.accountHint;
    return {
      connectionId: item.id,
      ...(accountEmail ? { accountEmail } : {}),
      clientId: bundle.clientId, // secret-scan-ok: trusted configless-rclone projection
      clientSecret: bundle.clientSecret, // secret-scan-ok: trusted configless-rclone projection
      refreshToken: bundle.refreshToken, // secret-scan-ok: trusted configless-rclone projection
      accessToken: projectedToken.toString("utf8"), // secret-scan-ok: short-lived configless-rclone projection
      accessTokenExpiresAt: projected.expiresAt,
    };
  } finally {
    projectedToken?.fill(0);
    material?.fill(0);
  }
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
): GoogleWorkspaceConnectionAdapter {
  const deps = {
    ...dependencies,
    store: dependencies.store ?? new ConnectionOAuthIntentStore(),
    accessTokenProjector:
      dependencies.accessTokenProjector ??
      new GoogleWorkspaceAccessTokenProjector({
        fetch: dependencies.fetch,
        now: dependencies.now,
        requestTimeoutMs: dependencies.requestTimeoutMs,
      }),
  };
  return {
    id: GOOGLE_WORKSPACE_ADAPTER_ID,
    requirements: async (options) => ({
      ...getGoogleWorkspaceConnectionRequirements(options, { callbackUrl: callbackUrl(deps) }),
    }),
    start: async (input) => await startConnection(input, deps),
    status: async (input) => await status(input, deps),
    disconnect: async (input) => await disconnect(input, deps),
    driveReadiness: async (input) => await driveReadiness(input, deps),
    driveCredentials: async (input) => await driveCredentials(input, deps),
    oauthCallback: async (input) => await handleGoogleWorkspaceOAuthCallback(input, deps),
  };
}
