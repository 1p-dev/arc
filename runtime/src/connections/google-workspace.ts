import { PlatformRefusalError } from "../agents/tools/tool-refusal.js";
import type { ConnectionClientCapability, ConnectionClientRegistration } from "../plugins/types.js";
import { getVaultService } from "../vault/runtime.js";
import { VaultAccessDeniedError, type VaultSearchResult, type VaultService } from "../vault/service.js";
import type { VaultAuthorizationContext, VaultRef, VaultStoredItem } from "../vault/types.js";
import {
  BROKERED_CLIENT_TAG,
  BROKERED_PENDING_TAG,
  isBrokeredConnectionBundle,
  parseBrokeredConnectionBundle,
} from "./brokered/bundle.js";
import { findConnectionClientById, findConnectionClientForAdapter } from "./brokered/client-registry.js";
import { disconnectBrokeredConnection, startBrokeredConnection } from "./brokered/flow.js";
import { BrokeredAccessTokenProjector } from "./brokered/projector.js";
import { aggregateDriveReadiness } from "./cloud-drive/readiness.js";
import { ConnectionFailure } from "./failures.js";
import { GOOGLE_WORKSPACE_API_TARGETS, GOOGLE_WORKSPACE_DISCOVERY_TARGETS } from "./google-workspace-api-targets.js";
import { handleGoogleWorkspaceOAuthCallback } from "./google-workspace-callback.js";
import { assertGoogleOAuthClientSource, parseGoogleOAuthClientSourceMaterial } from "./google-workspace-client.js";
import {
  ADMIN_EXTRAS,
  GMAIL_MAILBOX,
  GMAIL_SETTINGS,
  GOOGLE_WORKSPACE_ADAPTER_ID,
  GOOGLE_WORKSPACE_SERVICES,
  GOOGLE_WORKSPACE_SETUP_CONSUMER,
  GoogleOAuthRedirectUriError,
  buildGoogleAuthorisationUrl,
  connectionOperatorContext,
  describeGoogleWorkspaceGrant,
  disconnectedGoogleMetadata,
  getGoogleWorkspaceConnectionRequirements,
  googleSetupContext,
  googleWorkspaceIntentOptions,
  grantedGoogleWorkspaceAccess,
  hasGmailSendScope,
  isGoogleWorkspaceCapability,
  isGoogleWorkspaceService,
  isReadOnlyGoogleWorkspaceService,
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
import { googleWorkspaceSetupGuide } from "./google-workspace-guide.js";
import {
  GOOGLE_WORKSPACE_BROKER_CONSUMER,
  GOOGLE_WORKSPACE_TOKEN_ENV,
  GoogleWorkspaceAccessTokenProjector,
  parseGoogleWorkspaceOAuthBundle,
  setActiveGoogleWorkspaceBrokerProjector,
} from "./google-workspace-oauth.js";
import { isConnectionOwnerAgent } from "./owner-agent.js";
import { connectionVisibleToProject } from "./project-visibility.js";
import { reconnectAccountHint } from "./reconnect-hint.js";
import { ConnectionOAuthIntentStore } from "./store.js";
import type {
  ConnectionAccess,
  ConnectionAccount,
  ConnectionAdapter,
  ConnectionCallerContext,
  ConnectionDelivery,
  ConnectionGives,
  ConnectionItemView,
  ConnectionManifest,
  ConnectionUseSpec,
  CloudDriveAccessToken,
  ConnectionMailboxAccessToken,
  ConnectionMailboxTokenPurpose,
  CloudDriveReadiness,
} from "./types.js";

const INTENT_TTL_MS = 15 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const GOOGLE_DRIVE_SCOPE = "https://www.googleapis.com/auth/drive";
const GOOGLE_DRIVE_ABOUT_URL = "https://www.googleapis.com/drive/v3/about?fields=user%28emailAddress%29";

function brokeredGoogleGrantsCapability(
  capabilities: readonly ConnectionClientCapability[],
  capability: string,
): boolean {
  if (capability === "gmail") {
    return capabilities.includes("email.send");
  }
  if (capability === "calendar") {
    return capabilities.includes("calendar");
  }
  if (capability === "drive") {
    return capabilities.includes("drive.picked");
  }
  return false;
}

function brokeredGoogleGives(capabilities: readonly ConnectionClientCapability[]): ConnectionGives[] {
  const gives: ConnectionGives[] = [];
  if (capabilities.includes("email.send")) {
    gives.push("email");
  }
  if (capabilities.includes("calendar")) {
    gives.push("calendar");
  }
  if (capabilities.includes("drive.picked")) {
    gives.push("storage");
  }
  return gives;
}

function brokeredGoogleCallableCapabilities(
  capabilities: readonly ConnectionClientCapability[],
): Array<{ id: string; label: string }> {
  const result: Array<{ id: string; label: string }> = [];
  if (capabilities.includes("email.send")) {
    result.push({ id: "gmail", label: GOOGLE_WORKSPACE_API_TARGETS.gmail.label });
  }
  if (capabilities.includes("calendar")) {
    result.push({ id: "calendar", label: GOOGLE_WORKSPACE_API_TARGETS.calendar.label });
  }
  if (capabilities.includes("drive.picked")) {
    result.push({ id: "drive", label: GOOGLE_WORKSPACE_API_TARGETS.drive.label });
  }
  return result;
}

export const GOOGLE_WORKSPACE_CONNECTION_MANIFEST: ConnectionManifest = {
  id: GOOGLE_WORKSPACE_ADAPTER_ID,
  label: "Google Workspace",
  description: "Connect one Google account for selected Workspace APIs.",
  auth: { kind: "oauth2", bringYourOwnClient: true },
  setup: {
    steps: [
      {
        id: "options",
        stage: "options",
        form: {
          title: "Connect Google Workspace",
          description: "Sign in once, and your agents can use the Google apps you choose.",
          fields: [
            {
              type: "choice",
              id: "administrator",
              label: "Google Cloud setup",
              description: "Who can create the Google Cloud project and Web OAuth client?",
              required: true,
              chatOnly: true,
              options: [
                { value: "self", label: "I can do this" },
                { value: "another", label: "Another administrator" },
                { value: "unsure", label: "I am not sure" },
              ],
            },
            {
              type: "choice",
              id: "instanceScope",
              label: "Player One instances",
              description: "Is this Google setup for this Player One instance only or several instances?",
              required: true,
              chatOnly: true,
              default: "current",
              options: [
                { value: "current", label: "This instance only" },
                { value: "multiple", label: "Several instances" },
              ],
            },
            {
              type: "multi-choice",
              id: "services",
              label: "What should your agents use?",
              description: "Pick only what you need. You can add more later.",
              required: true,
              min: 1,
              max: GOOGLE_WORKSPACE_SERVICES.length,
              options: GOOGLE_WORKSPACE_SERVICES.map((value) => ({
                value,
                label: GOOGLE_WORKSPACE_API_TARGETS[value].label,
                ...(isReadOnlyGoogleWorkspaceService(value) ? { description: "Read-only" } : {}),
                ...(value === "admin" ? { advanced: true } : {}),
              })),
            },
            {
              type: "choice",
              id: "access",
              label: "Access level",
              description:
                "Read and write lets agents do what you ask, like send mail or add an event. Read only lets them look, never change.",
              required: true,
              default: "readwrite",
              options: [
                { value: "readwrite", label: "Read and write" },
                { value: "readonly", label: "Read only" },
              ],
            },
            {
              type: "confirm",
              id: GMAIL_SETTINGS.option,
              label: GMAIL_SETTINGS.label,
              description: GMAIL_SETTINGS.description,
              required: false,
              advanced: true,
              showWhen: { field: "services", includes: GMAIL_SETTINGS.service },
              confirmLabel: "Turn on",
              denyLabel: "Leave off",
            },
            {
              type: "confirm",
              id: GMAIL_MAILBOX.option,
              label: GMAIL_MAILBOX.label,
              description: GMAIL_MAILBOX.description,
              afterConnect: { ...GMAIL_MAILBOX.afterConnect },
              required: false,
              showWhen: { field: "services", includes: GMAIL_MAILBOX.service },
              confirmLabel: "Turn on",
              denyLabel: "Leave off",
            },
          ],
          skippable: false,
          submitLabel: "Continue",
        },
      },
      {
        id: "credentials",
        stage: "credentials",
        form: {
          title: "Make your Google key",
          description:
            "Make a key for Player One in Google Cloud with the steps below, then add the file Google gives you. It goes straight to the encrypted vault.",
          fields: [
            {
              type: "secret",
              id: "credentialRef",
              label: "Google Web OAuth client JSON",
              description:
                "Choose the downloaded Web OAuth client JSON file, or paste all of it. It goes directly to this tenant's encrypted Vault and is not shown to the agent.",
              required: true,
              // The downloaded file: the long vault field takes it with Choose file, exactly as it is.
              variant: "longText",
              disablePasswordManager: true,
              persist: {
                name: "google-workspace-client",
                label: "Save securely for this connection",
                default: true,
                title: "Google Workspace OAuth client",
                description: "Tenant-owned Google Web OAuth client used by Player One.",
                kind: "credential-bundle",
                tags: ["google-workspace", "oauth-client"],
                aliases: ["gws client", "google oauth client"],
              },
            },
          ],
          skippable: false,
          submitLabel: "Save and connect",
        },
      },
    ],
  },
  capabilities: [
    ...GOOGLE_WORKSPACE_SERVICES.map((id) => ({
      id,
      label: GOOGLE_WORKSPACE_API_TARGETS[id].label,
      description: isReadOnlyGoogleWorkspaceService(id)
        ? `Use ${GOOGLE_WORKSPACE_API_TARGETS[id].label} read-only through its Google API.`
        : `Use ${GOOGLE_WORKSPACE_API_TARGETS[id].label} through its Google API.`,
      access: isReadOnlyGoogleWorkspaceService(id) ? ["readonly"] : ["readonly", "readwrite"],
    })),
    {
      id: GMAIL_SETTINGS.capability,
      label: GMAIL_SETTINGS.label,
      description: "Create and change Gmail filters and the vacation reply. Opt-in, and needs Gmail read/write.",
      access: [GMAIL_SETTINGS.access],
    },
    ...Object.entries(ADMIN_EXTRAS).map(([id, extra]) => ({
      id,
      label: extra.label,
      description: `Use ${extra.label} through the Admin SDK. Comes with Workspace admin.`,
      access: ["readonly", "readwrite"],
    })),
  ],
  defaults: { access: "readwrite", maxConcurrentRequests: 1 },
};

function googleWorkspaceUse(input: {
  capability: string;
  access?: ConnectionAccess;
  transport?: "structured" | "proxy";
}): ConnectionUseSpec {
  const { label, target, access } = googleWorkspaceUseSelection(input);
  const transport = input.transport ?? "structured";
  return {
    consumer: GOOGLE_WORKSPACE_BROKER_CONSUMER,
    purpose: `use ${label} ${access === "readonly" ? "read-only" : "read/write"} through a connected runtime`,
    policy: {
      protocol: "http",
      transport,
      scheme: "https",
      host: target.host,
      port: 443,
      methods: access === "readonly" ? ["GET", "HEAD"] : ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
      pathPrefixes: [...target.pathPrefixes],
      // Proxy transport only: the gws CLI must fetch public discovery
      // documents before its first credentialed call, and only new brokers
      // understand the field (structured-lane callers build raw requests and
      // never need it, so they stay compatible with older brokers).
      ...(transport === "proxy" ? { publicTargets: GOOGLE_WORKSPACE_DISCOVERY_TARGETS } : {}),
      injection: { type: "bearer" },
      envAliases: transport === "proxy" ? [GOOGLE_WORKSPACE_TOKEN_ENV] : [],
      allowPrivateNetwork: false,
      allowSameOriginRedirects: false,
      // 256 MiB (#578). The broker streams the body now, so this is a policy
      // ceiling rather than a memory budget; it covers the single-request and
      // multipart uploads gws sends to Drive, and above it the documented path
      // is uploadType=resumable. A customer's 41-60 MB videos hit the old
      // 16 MiB buffer as 413 "request too large".
      maxRequestBytes: 256 * 1024 * 1024,
      maxResponseBytes: 64 * 1024 * 1024,
      responseMode: "full",
    },
    limits: {
      maxConcurrentRequests: GOOGLE_WORKSPACE_CONNECTION_MANIFEST.defaults.maxConcurrentRequests,
    },
  };
}

function googleWorkspaceUseSelection(input: { capability: string; access?: ConnectionAccess }) {
  const capability = input.capability.trim().toLowerCase();
  if (!isGoogleWorkspaceCapability(capability)) {
    throw new Error(
      `Google Workspace capability must use: ${GOOGLE_WORKSPACE_CONNECTION_MANIFEST.capabilities.map((entry) => entry.id).join(", ")}`,
    );
  }
  // Gmail settings is Gmail's own API: the same host and paths, gated by its extra scope.
  const target =
    GOOGLE_WORKSPACE_API_TARGETS[capability === GMAIL_SETTINGS.capability ? GMAIL_SETTINGS.service : capability];
  const readOnlyOnly = isGoogleWorkspaceService(capability) && isReadOnlyGoogleWorkspaceService(capability);
  const requested = input.access ?? (readOnlyOnly ? "readonly" : GOOGLE_WORKSPACE_CONNECTION_MANIFEST.defaults.access);
  if (requested !== "readonly" && requested !== "readwrite") {
    throw new Error("Google Workspace connection access must be readonly or readwrite");
  }
  if (readOnlyOnly && requested === "readwrite") {
    throw new Error(`${target.label} supports read-only access only`);
  }
  const access: "readonly" | "readwrite" = requested === "readonly" ? "readonly" : "readwrite";
  return {
    capability,
    label: capability === GMAIL_SETTINGS.capability ? GMAIL_SETTINGS.label : target.label,
    target,
    access,
  };
}

/**
 * The refusal an agent reads when the connection's scopes do not cover a
 * command. It names the remedy, so the agent asks the operator once instead of
 * retrying into Google's 403.
 */
function missingGrantRefusal(selection: {
  capability: string;
  label: string;
  access: "readonly" | "readwrite";
}): PlatformRefusalError {
  if (selection.capability === GMAIL_SETTINGS.capability) {
    return new PlatformRefusalError(
      `${GMAIL_SETTINGS.label} is not turned on for this Google Workspace connection, so Google refuses creating or changing filters and the vacation reply. Do not retry this command. Ask the operator whether to turn on the Gmail settings option, and say that filters can archive, delete or relabel incoming mail. If they agree, call connections with action "start", this same connectionRef and options {"services":["${GMAIL_SETTINGS.service}"],"access":"${GMAIL_SETTINGS.access}","${GMAIL_SETTINGS.option}":true}, then give them the Google authorisation link. Google keeps the access the connection already has.`,
    );
  }
  if (Object.hasOwn(ADMIN_EXTRAS, selection.capability)) {
    return new PlatformRefusalError(
      `${selection.label} ${selection.access === "readonly" ? "read-only" : "read/write"} access was not granted to this Google Workspace connection. It comes with Workspace admin, and a connection that added Workspace admin before it existed has to approve it once. Do not retry this command. Ask the operator whether to approve it, then call connections with action "start", this same connectionRef and options {"services":["admin"]} with "access" set to the access the connection already has, and give them the Google authorisation link. Google keeps the access the connection already has.`,
    );
  }
  return new PlatformRefusalError(
    `${selection.label} ${selection.access === "readonly" ? "read-only" : "read/write"} access was not granted to this Google Workspace connection. Do not retry this command. Ask the operator before adding access, then call connections with action "start", this same connectionRef and the services and access to add; Google keeps the access the connection already has.`,
  );
}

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
  connectionClients?: readonly ConnectionClientRegistration[];
};

export type GoogleWorkspaceConnectionAdapter = ConnectionAdapter & {
  driveReadiness(input: { connectionId?: string; caller: ConnectionCallerContext }): Promise<CloudDriveReadiness>;
  driveAccessToken(input: {
    connectionId: string;
    caller: ConnectionCallerContext;
    forceRefresh?: boolean;
  }): Promise<CloudDriveAccessToken>;
};

async function authorizeGoogleWorkspaceUse(
  input: {
    item: ConnectionItemView;
    capability: string;
    access?: ConnectionAccess;
  },
  deps: GoogleWorkspaceConnectionAdapterDependencies,
): Promise<void> {
  const selection = googleWorkspaceUseSelection(input);
  const service = deps.service ?? (await getVaultService());
  let material: Buffer | undefined;
  try {
    material = await service.resolveForIntegration(googleWorkspaceRuntimeContext(input.item.projectId), input.item.id);
    if (isBrokeredConnectionBundle(material)) {
      const bundle = parseBrokeredConnectionBundle(material, GOOGLE_WORKSPACE_ADAPTER_ID);
      if (!brokeredGoogleGrantsCapability(bundle.capabilities, selection.capability)) {
        throw new PlatformRefusalError(
          `${selection.label} was not granted to this Google Workspace connection. Do not retry this command. Reconnect on the Connections page to add it, or connect with your own app if it is not offered in one-click sign-in.`,
        );
      }
      return;
    }
    const bundle = parseGoogleWorkspaceOAuthBundle(material);
    const granted = grantedGoogleWorkspaceAccess(bundle.scopes, selection.capability);
    if (granted === "none" || (granted === "readonly" && selection.access === "readwrite")) {
      throw missingGrantRefusal(selection);
    }
  } finally {
    material?.fill(0);
  }
}

function callerSession(caller: ConnectionCallerContext): string {
  const sessionKey = optionalText(caller.sessionKey, 2_048);
  if (!sessionKey) {
    throw new Error("a current chat session is required to start OAuth");
  }
  return sessionKey;
}

function callbackUrl(dependencies: GoogleWorkspaceConnectionAdapterDependencies): string {
  return dependencies.callbackUrl ?? resolveGoogleWorkspaceCallbackUrl(dependencies.env);
}

function callerVaultContext(caller: ConnectionCallerContext): VaultAuthorizationContext {
  const sessionKey = callerSession(caller);
  const agentId = optionalText(caller.agentId, 200);
  if (!agentId) {
    throw new Error("a current agent is required to manage connections");
  }
  return {
    principalType: "agent",
    principalId: agentId,
    agentId,
    projectId: optionalText(caller.projectId, 200),
    sessionKey,
    consumer: "connections",
    purpose: "manage a tenant-owned external connection",
    mainAgent: isConnectionOwnerAgent(agentId),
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
  if (!access.allowed) {
    throw new VaultAccessDeniedError();
  }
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

function googleWorkspaceConnectionRef(id: string) {
  return {
    source: "connection" as const,
    provider: "player-one" as const,
    adapter: GOOGLE_WORKSPACE_ADAPTER_ID,
    id,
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
    if (!isConnectedGoogleWorkspaceItem(item)) {
      continue;
    }
    const access = await service.checkItemAccess(context, { itemId: item.id, mode: "use" });
    if (access.allowed) {
      authorised.push(access.item);
    }
  }
  return authorised;
}

function googleDriveFailureStatus(response: Response, body: string): CloudDriveReadiness["status"] {
  const normalized = body.toLowerCase();
  if (
    normalized.includes("service_disabled") ||
    normalized.includes("accessnotconfigured") ||
    normalized.includes("has not been used") ||
    (normalized.includes("drive api") && normalized.includes("disabled"))
  ) {
    return "api_disabled";
  }
  if (response.status === 401 || response.status === 403) {
    return "reconnect_required";
  }
  return "temporarily_unavailable";
}

async function probeGoogleDriveAccount(
  item: VaultSearchResult,
  service: VaultService,
  deps: GoogleWorkspaceConnectionAdapterDependencies & {
    accessTokenProjector: Pick<GoogleWorkspaceAccessTokenProjector, "projectBundle">;
  },
): Promise<CloudDriveReadiness> {
  const account = driveAccount(item);
  let material: Buffer | undefined;
  let accessToken: Buffer | undefined;
  try {
    material = await service.resolveForIntegration(googleWorkspaceRuntimeContext(item.projectId), item.id);
    if (isBrokeredConnectionBundle(material)) {
      const bundle = parseBrokeredConnectionBundle(material, GOOGLE_WORKSPACE_ADAPTER_ID);
      if (!bundle.capabilities.includes("drive.picked")) {
        return { status: "missing_scope", ...account };
      }
    } else {
      const bundle = parseGoogleWorkspaceOAuthBundle(material);
      if (!bundle.scopes.includes(GOOGLE_DRIVE_SCOPE)) {
        return { status: "missing_scope", ...account };
      }
    }
    const projected = await deps.accessTokenProjector.projectBundle({
      material,
      itemId: item.id,
      itemVersion: item.currentVersion,
    });
    accessToken = projected.token; // secret-scan-ok -- short-lived projected token
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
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
    if (!response.ok) {
      return { status: googleDriveFailureStatus(response, body), ...account };
    }
    return { status: "ready", ...account };
  } catch (error) {
    const message = error instanceof Error ? error.message.toLowerCase() : "";
    return {
      status: message.includes("needs to be reconnected") ? "reconnect_required" : "temporarily_unavailable",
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
): Promise<CloudDriveReadiness> {
  const service = deps.service ?? (await getVaultService());
  const items = await connectedGoogleItems(service, input);
  return aggregateDriveReadiness(
    await Promise.all(items.map(async (item) => await probeGoogleDriveAccount(item, service, deps))),
  );
}

/**
 * A short-lived token for a Drive remote. Refreshing stays here: the child syncing the folder holds
 * this token and a broker lease, and never the client secret or the refresh token.
 */
async function driveAccessToken(
  input: { connectionId: string; caller: ConnectionCallerContext; forceRefresh?: boolean },
  deps: GoogleWorkspaceConnectionAdapterDependencies & {
    accessTokenProjector: Pick<GoogleWorkspaceAccessTokenProjector, "projectBundle">;
  },
): Promise<CloudDriveAccessToken> {
  const service = deps.service ?? (await getVaultService());
  const item = await requireVaultUse(service, input.caller, input.connectionId);
  if (!isConnectedGoogleWorkspaceItem(item)) {
    throw new Error("Google Workspace is not connected");
  }
  let material: Buffer | undefined;
  let projectedToken: Buffer | undefined;
  try {
    material = await service.resolveForIntegration(googleWorkspaceRuntimeContext(item.projectId), item.id);
    let bundleAccountEmail: string | undefined;
    if (isBrokeredConnectionBundle(material)) {
      const bundle = parseBrokeredConnectionBundle(material, GOOGLE_WORKSPACE_ADAPTER_ID);
      if (!bundle.capabilities.includes("drive.picked")) {
        throw new Error("Google Workspace Drive access is required");
      }
      bundleAccountEmail = bundle.accountEmail;
    } else {
      const bundle = parseGoogleWorkspaceOAuthBundle(material);
      if (!bundle.scopes.includes(GOOGLE_DRIVE_SCOPE)) {
        throw new Error("Google Workspace Drive read/write access is required");
      }
      bundleAccountEmail = bundle.accountEmail;
    }
    const projected = await deps.accessTokenProjector.projectBundle({
      material,
      itemId: item.id,
      itemVersion: item.currentVersion,
      ...(input.forceRefresh ? { forceRefresh: true } : {}),
    });
    projectedToken = projected.token; // secret-scan-ok -- short-lived projected token
    const accountEmail = bundleAccountEmail ?? googleWorkspaceItemProvenance(item)?.accountHint;
    return {
      accessToken: projectedToken.toString("utf8"), // secret-scan-ok: short-lived rclone projection
      expiresAt: projected.expiresAt,
      ...(accountEmail ? { accountEmail } : {}),
    };
  } finally {
    projectedToken?.fill(0);
    material?.fill(0);
  }
}

/**
 * A token for the email channel to sign in to Gmail's IMAP (`purpose: "mailbox"`, default) or send
 * through the Gmail API (`purpose: "send"`). It reads as the gateway, not as an agent, as a mailbox
 * runs with no chat behind it; the account's config names the connection.
 */
async function mailboxAccessToken(
  input: { connectionId: string; forceRefresh?: boolean; purpose?: ConnectionMailboxTokenPurpose },
  deps: GoogleWorkspaceConnectionAdapterDependencies & {
    accessTokenProjector: Pick<GoogleWorkspaceAccessTokenProjector, "projectBundle">;
  },
): Promise<ConnectionMailboxAccessToken> {
  const id = optionalText(input.connectionId, 200);
  if (!id) {
    throw new Error("Google Workspace connection reference is invalid");
  }
  const purpose: ConnectionMailboxTokenPurpose = input.purpose ?? "mailbox";
  const service = deps.service ?? (await getVaultService());
  const item = await service.getManagedItem(connectionOperatorContext(), id);
  if (!isConnectedGoogleWorkspaceItem(item)) {
    throw new ConnectionFailure(
      "needs_reconnect",
      "Google Workspace connection needs to be reconnected",
      GOOGLE_WORKSPACE_ADAPTER_ID,
    );
  }
  let material: Buffer | undefined;
  let projected: Awaited<ReturnType<GoogleWorkspaceAccessTokenProjector["projectBundle"]>> | undefined;
  try {
    material = await service.resolveForIntegration(googleWorkspaceRuntimeContext(item.projectId), item.id);
    let bundleAccountEmail: string | undefined;
    let bundleScopes: string[];
    if (isBrokeredConnectionBundle(material)) {
      const bundle = parseBrokeredConnectionBundle(material, GOOGLE_WORKSPACE_ADAPTER_ID);
      if (purpose !== "send") {
        throw new ConnectionFailure(
          "needs_reconnect",
          "Google Workspace connection needs to be reconnected with the inbox option on",
          GOOGLE_WORKSPACE_ADAPTER_ID,
        );
      }
      if (!bundle.capabilities.includes("email.send") || !hasGmailSendScope(bundle.scopes)) {
        throw new ConnectionFailure(
          "missing_capability",
          "Google Workspace connection lacks permission to send; needs to be reconnected with sending allowed",
          GOOGLE_WORKSPACE_ADAPTER_ID,
        );
      }
      bundleAccountEmail = bundle.accountEmail;
      bundleScopes = [...bundle.scopes];
    } else {
      const bundle = parseGoogleWorkspaceOAuthBundle(material);
      if (purpose === "send") {
        if (!hasGmailSendScope(bundle.scopes)) {
          throw new ConnectionFailure(
            "missing_capability",
            "Google Workspace connection lacks permission to send; needs to be reconnected with sending allowed",
            GOOGLE_WORKSPACE_ADAPTER_ID,
          );
        }
      } else if (!bundle.scopes.includes(GMAIL_MAILBOX.scope)) {
        // Google would refuse the IMAP sign-in; reconnecting with the inbox option on is what fixes it.
        throw new ConnectionFailure(
          "needs_reconnect",
          "Google Workspace connection needs to be reconnected with the inbox option on",
          GOOGLE_WORKSPACE_ADAPTER_ID,
        );
      }
      bundleAccountEmail = bundle.accountEmail;
      bundleScopes = [...bundle.scopes];
    }
    projected = await deps.accessTokenProjector.projectBundle({
      material,
      itemId: item.id,
      itemVersion: item.currentVersion,
      ...(input.forceRefresh ? { forceRefresh: true } : {}),
    });
    const accountEmail = bundleAccountEmail ?? googleWorkspaceItemProvenance(item)?.accountHint;
    return {
      accessToken: projected.token.toString("utf8"), // secret-scan-ok: short-lived token for the email channel
      expiresAt: projected.expiresAt,
      scopes: bundleScopes,
      ...(accountEmail ? { accountEmail } : {}),
    };
  } finally {
    projected?.token.fill(0);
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
  const brokeredClientRegistered = Boolean(
    findConnectionClientForAdapter(GOOGLE_WORKSPACE_ADAPTER_ID, deps.connectionClients),
  );
  // Keep main's own-app error order (requirements and callbackUrl before Vault) when no brokered
  // Google client is registered. When one is registered, defer until we know the item is not a
  // brokered reconnect (which passes `capabilities` rather than `services`).
  let requirements = brokeredClientRegistered
    ? undefined
    : getGoogleWorkspaceConnectionRequirements(input.options, {
        callbackUrl: callbackUrl(deps),
      });
  const now = (deps.now ?? Date.now)();
  const expiresAt = now + INTENT_TTL_MS;
  const service = deps.service ?? (await getVaultService());
  const authorisedItem = await requireVaultUse(service, input.caller, ref.id);
  const management = connectionOperatorContext(authorisedItem.projectId);
  const item = await service.getManagedItem(management, authorisedItem.id);
  if (item.metadata.tags.includes(BROKERED_CLIENT_TAG) && isConnectedGoogleWorkspaceItem(item)) {
    return await startBrokeredConnection({
      adapter: GOOGLE_WORKSPACE_ADAPTER_ID,
      options: input.options,
      caller: input.caller,
      existingItem: item,
      deps: {
        store: deps.store,
        clients: deps.connectionClients,
        callbackUrlOverride: deps.callbackUrl,
        env: deps.env,
        now: deps.now,
        stateToken: deps.stateToken,
        requestTimeoutMs: deps.requestTimeoutMs,
        logger: deps.logger,
      },
    });
  }
  requirements ??= getGoogleWorkspaceConnectionRequirements(input.options, {
    callbackUrl: callbackUrl(deps),
  });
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
      options: googleWorkspaceIntentOptions(requirements),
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
        accountHint: reconnectAccountHint(item, clientSource),
      }),
      expiresAt,
      ...requirements,
    };
  } catch (error) {
    await service.revokeGrant(management, setupGrant.id).catch(() => undefined);
    // A client missing the callback may be a capture older than the operator's
    // fix, so the refusal names the item it read and when that was saved (#65).
    throw error instanceof GoogleOAuthRedirectUriError ? error.withVaultItem(item) : error;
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
    if (!intent || !connectionVisibleToProject(intent.projectId, projectId)) {
      return { status: "not_found" };
    }
    if (intent.options.clientKind === "brokered") {
      const capabilities = Array.isArray(intent.options.capabilities)
        ? intent.options.capabilities.filter((entry): entry is string => typeof entry === "string")
        : [];
      const services = Array.isArray(intent.options.services)
        ? intent.options.services.filter((entry): entry is string => typeof entry === "string")
        : [];
      return {
        status: intent.status,
        connectionId: intent.id,
        clientKind: "brokered",
        ...(intent.status === "complete" && intent.credentialItemId
          ? { connectionRef: googleWorkspaceConnectionRef(intent.credentialItemId) }
          : {}),
        ...(intent.accountHint ? { accountEmail: intent.accountHint } : {}),
        ...(intent.errorCode ? { errorCode: intent.errorCode } : {}),
        ...(services.length > 0 ? { services } : {}),
        ...(capabilities.length > 0 ? { capabilities } : {}),
      };
    }
    const options = parseGoogleWorkspaceIntentOptions(intent.options);
    return {
      status: intent.status,
      connectionId: intent.id,
      ...(intent.status === "complete" ? { connectionRef: googleWorkspaceConnectionRef(intent.credentialItemId) } : {}),
      ...(intent.accountHint ? { accountEmail: intent.accountHint } : {}),
      ...(intent.errorCode ? { errorCode: intent.errorCode } : {}),
      services: options.services,
      ...(options.gmailSettings ? { [GMAIL_SETTINGS.option]: true } : {}),
    };
  }
  if (!input.credentialRef) {
    throw new Error("connectionId or credentialRef is required");
  }
  const ref = parseVaultRef(input.credentialRef);
  const service = deps.service ?? (await getVaultService());
  const item = await requireVaultUse(service, input.caller, ref.id);
  const connected = isConnectedGoogleWorkspaceItem(item);
  const provenance = googleWorkspaceItemProvenance(item);
  return {
    status: connected ? "connected" : "not_connected",
    credentialRef: ref,
    ...(connected ? { connectionRef: googleWorkspaceConnectionRef(item.id) } : {}),
    ...(connected && provenance?.accountHint ? { accountEmail: provenance.accountHint } : {}),
    ...(connected ? await grantedCapabilities(service, item) : {}),
  };
}

/**
 * What the stored grant covers, read from the bundle's granted scopes: one row
 * per capability with `readwrite`, `readonly` or `none`. Status is diagnostic,
 * so an unreadable bundle leaves the rows out rather than failing the call.
 */
async function grantedCapabilities(
  service: VaultService,
  item: VaultSearchResult,
): Promise<{
  clientKind?: "own-app" | "brokered";
  grantedCapabilities?: ConnectionClientCapability[];
  capabilities?: ReturnType<typeof describeGoogleWorkspaceGrant>;
}> {
  let material: Buffer | undefined;
  try {
    material = await service.resolveForIntegration(googleWorkspaceRuntimeContext(item.projectId), item.id);
    if (isBrokeredConnectionBundle(material)) {
      const bundle = parseBrokeredConnectionBundle(material, GOOGLE_WORKSPACE_ADAPTER_ID);
      const capabilities = GOOGLE_WORKSPACE_CONNECTION_MANIFEST.capabilities.flatMap((entry) =>
        isGoogleWorkspaceCapability(entry.id)
          ? [
              {
                capability: entry.id,
                access: brokeredGoogleGrantsCapability(bundle.capabilities, entry.id)
                  ? ("readwrite" as const)
                  : ("none" as const),
              },
            ]
          : [],
      );
      return {
        clientKind: "brokered",
        grantedCapabilities: bundle.capabilities,
        capabilities,
      };
    }
    return {
      clientKind: "own-app",
      capabilities: describeGoogleWorkspaceGrant(parseGoogleWorkspaceOAuthBundle(material).scopes),
    };
  } catch {
    return {};
  } finally {
    material?.fill(0);
  }
}

async function describeGoogleAccount(
  item: ConnectionItemView,
  deps: GoogleWorkspaceConnectionAdapterDependencies,
): Promise<
  Partial<
    Pick<ConnectionAccount, "clientKind" | "clientAvailable" | "grantedCapabilities" | "gives" | "capabilities">
  >
> {
  if (!item.tags.includes(BROKERED_CLIENT_TAG)) {
    return {};
  }
  const service = deps.service ?? (await getVaultService());
  let material: Buffer | undefined;
  try {
    material = await service.resolveForIntegration(googleWorkspaceRuntimeContext(item.projectId), item.id);
    if (!isBrokeredConnectionBundle(material)) {
      return {};
    }
    const bundle = parseBrokeredConnectionBundle(material, GOOGLE_WORKSPACE_ADAPTER_ID);
    const clientPresent = Boolean(findConnectionClientById(bundle.clientId, deps.connectionClients));
    return {
      clientKind: "brokered",
      ...(clientPresent ? {} : { clientAvailable: false }),
      grantedCapabilities: bundle.capabilities,
      gives: brokeredGoogleGives(bundle.capabilities),
      capabilities: brokeredGoogleCallableCapabilities(bundle.capabilities),
    };
  } catch {
    return { clientKind: "brokered" };
  } finally {
    material?.fill(0);
  }
}

async function disconnect(
  input: { credentialRef: VaultRef; caller: ConnectionCallerContext; localOnly?: boolean },
  deps: GoogleWorkspaceConnectionAdapterDependencies & { brokeredProjector?: BrokeredAccessTokenProjector },
): Promise<Record<string, unknown>> {
  const ref = parseVaultRef(input.credentialRef);
  const service = deps.service ?? (await getVaultService());
  const item = await service.getManagedItem(callerVaultContext(input.caller), ref.id);
  const management = connectionOperatorContext(item.projectId);
  if (!isConnectedGoogleWorkspaceItem(item)) {
    return { status: "not_connected", credentialRef: ref };
  }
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
    if (isBrokeredConnectionBundle(material)) {
      return await disconnectBrokeredConnection({
        adapter: GOOGLE_WORKSPACE_ADAPTER_ID,
        service,
        item,
        material,
        ref,
        localOnly: input.localOnly,
        clients: deps.connectionClients,
        projector: deps.brokeredProjector,
        revokeIntegrationGrants: async () => await revokeGoogleIntegrationGrants(service, management, item.id),
        requestTimeoutMs: deps.requestTimeoutMs,
        logger: deps.logger,
      });
    }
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

type GoogleWorkspaceItemView = VaultStoredItem | VaultSearchResult | ConnectionItemView;

function googleWorkspaceItemKind(item: GoogleWorkspaceItemView) {
  return "metadata" in item ? item.metadata.kind : item.kind;
}

function googleWorkspaceItemProvenance(item: GoogleWorkspaceItemView) {
  return "metadata" in item ? item.metadata.provenance : item.provenance;
}

function googleWorkspaceItemTags(item: GoogleWorkspaceItemView): readonly string[] {
  return "metadata" in item ? (item.metadata.tags ?? []) : (item.tags ?? []);
}

export function isConnectedGoogleWorkspaceItem(item: GoogleWorkspaceItemView): boolean {
  return (
    item.status === "active" &&
    googleWorkspaceItemKind(item) === "oauth-bundle" &&
    googleWorkspaceItemProvenance(item)?.provider === GOOGLE_WORKSPACE_BROKER_CONSUMER &&
    !googleWorkspaceItemTags(item).includes(BROKERED_PENDING_TAG)
  );
}

/**
 * A short-lived token for the connection, refreshed when it has run out. A sign-in Google has
 * revoked fails here as `needs_reconnect`, before a use is prepared and before the gateway's own call.
 */
async function connectionAccessToken(
  item: { id: string; projectId?: string },
  deps: GoogleWorkspaceConnectionAdapterDependencies & {
    accessTokenProjector: Pick<GoogleWorkspaceAccessTokenProjector, "projectBundle">;
  },
): Promise<string> {
  const service = deps.service ?? (await getVaultService());
  const stored = await service.getManagedItem(connectionOperatorContext(item.projectId), item.id);
  let material: Buffer | undefined;
  let projected: Awaited<ReturnType<GoogleWorkspaceAccessTokenProjector["projectBundle"]>> | undefined;
  try {
    material = await service.resolveForIntegration(googleWorkspaceRuntimeContext(item.projectId), item.id);
    projected = await deps.accessTokenProjector.projectBundle({
      material,
      itemId: item.id,
      itemVersion: stored.currentVersion,
    });
    return projected.token.toString("utf8"); // secret-scan-ok: short-lived token for the gateway's own call
  } finally {
    projected?.token.fill(0);
    material?.fill(0);
  }
}

export function createGoogleWorkspaceConnectionAdapter(
  dependencies: GoogleWorkspaceConnectionAdapterDependencies,
): GoogleWorkspaceConnectionAdapter {
  const brokeredProjector = new BrokeredAccessTokenProjector({
    clients: dependencies.connectionClients,
    now: dependencies.now,
    requestTimeoutMs: dependencies.requestTimeoutMs,
    logger: dependencies.logger,
    writeBack: async ({ itemId, material }) => {
      const service = dependencies.service ?? (await getVaultService());
      const item = await service.getManagedItem(connectionOperatorContext(), itemId);
      if (!isConnectedGoogleWorkspaceItem(item)) {
        throw new Error("connection is no longer active");
      }
      await service.replaceItem(connectionOperatorContext(item.projectId), item.id, {
        metadata: item.metadata,
        material,
      });
    },
  });
  const ownProjector =
    dependencies.accessTokenProjector ??
    new GoogleWorkspaceAccessTokenProjector({
      fetch: dependencies.fetch,
      now: dependencies.now,
      requestTimeoutMs: dependencies.requestTimeoutMs,
      brokeredProjector,
      logger: dependencies.logger,
    });
  if (ownProjector instanceof GoogleWorkspaceAccessTokenProjector) {
    setActiveGoogleWorkspaceBrokerProjector(ownProjector);
  }
  const deps = {
    ...dependencies,
    store: dependencies.store ?? new ConnectionOAuthIntentStore(),
    accessTokenProjector: ownProjector,
    brokeredProjector,
  };
  return {
    id: GOOGLE_WORKSPACE_ADAPTER_ID,
    manifest: GOOGLE_WORKSPACE_CONNECTION_MANIFEST,
    requirements: async (options) => {
      const requirements = getGoogleWorkspaceConnectionRequirements(options, { callbackUrl: callbackUrl(deps) });
      return { ...requirements, guide: googleWorkspaceSetupGuide(requirements) };
    },
    start: async (input) => await startConnection(input, deps),
    startWithoutCredential: async (input) =>
      await startBrokeredConnection({
        adapter: GOOGLE_WORKSPACE_ADAPTER_ID,
        options: input.options,
        caller: input.caller,
        deps: {
          store: deps.store,
          clients: deps.connectionClients,
          callbackUrlOverride: deps.callbackUrl,
          env: deps.env,
          now: deps.now,
          stateToken: deps.stateToken,
          requestTimeoutMs: deps.requestTimeoutMs,
          logger: deps.logger,
        },
      }),
    status: async (input) => await status(input, deps),
    disconnect: async (input) => await disconnect(input, deps),
    acceptsConnectionItem: (item: ConnectionItemView) => isConnectedGoogleWorkspaceItem(item),
    describeAccount: async ({ item }) => await describeGoogleAccount(item, deps),
    use: googleWorkspaceUse,
    requestToken: async ({ item }) => await connectionAccessToken(item, deps),
    checkUsable: async ({ item }) => {
      try {
        await connectionAccessToken(item, deps);
      } catch (error) {
        if (error instanceof ConnectionFailure) {
          throw error;
        }
        // Anything else, such as Google being unreachable, is for the call itself to report.
      }
    },
    authorizeUse: async (input) => await authorizeGoogleWorkspaceUse(input, deps),
    driveReadiness: async (input) => await driveReadiness(input, deps),
    driveAccessToken: async (input) => await driveAccessToken(input, deps),
    mailboxAccessToken: async (input) => await mailboxAccessToken(input, deps),
    oauthCallback: async (input) => await handleGoogleWorkspaceOAuthCallback(input, deps),
  };
}
