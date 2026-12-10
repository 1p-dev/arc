import type { ConnectionClientRegistration } from "../plugins/types.js";
import { hasUserPromptCaptureSource } from "../vault/provenance.js";
import { getVaultService } from "../vault/runtime.js";
import type { VaultSearchResult, VaultService } from "../vault/service.js";
import type { VaultAuthorizationContext, VaultItemMetadata, VaultRef, VaultStoredItem } from "../vault/types.js";
import {
  BROKERED_CLIENT_TAG,
  BROKERED_PENDING_TAG,
  isBrokeredConnectionBundle,
  parseBrokeredConnectionBundle,
} from "./brokered/bundle.js";
import { findConnectionClientById, findConnectionClientForAdapter } from "./brokered/client-registry.js";
import { disconnectBrokeredConnection, startBrokeredConnection } from "./brokered/flow.js";
import { BrokeredAccessTokenProjector } from "./brokered/projector.js";
import { byoTokenEnvAlias, registerByoBroker } from "./byo-oauth/broker.js";
import { requireVaultUse } from "./byo-oauth/start.js";
import {
  callerSession,
  callerVaultContext,
  connectionRef,
  ensureRuntimeGrant,
  itemKind,
  itemProvenance,
  revokeIntegrationGrants,
} from "./byo-oauth/vault-items.js";
import { canonicalHttpsUrl, connectionCallbackPath, resolveConnectionCallbackUrl } from "./callback-url.js";
import { ConnectionFailure } from "./failures.js";
import {
  connectionOperatorContext,
  newOAuthState,
  normalizeConnectionOrigin,
  optionalText,
  parseVaultRef,
  uniqueStrings,
} from "./google-workspace-config.js";
import {
  MICROSOFT_365_ADAPTER_ID,
  MICROSOFT_365_BROKER_CONSUMER,
  MICROSOFT_365_IDENTITY_SCOPES,
  MICROSOFT_365_MAIL_SCOPES,
  MICROSOFT_365_SETUP_CONSUMER,
  Microsoft365AccessTokenProjector,
  microsoft365AuthorizeEndpoint,
  microsoft365MailScopesGranted,
  normalizeMicrosoft365Tenant,
  optionalMicrosoft365Email,
  parseMicrosoft365OAuthBundle,
  requestMicrosoft365Token,
  serializeMicrosoft365OAuthBundle,
} from "./microsoft-365-oauth.js";
import { oauthCompletionHtml } from "./oauth-utils.js";
import { connectionVisibleToProject } from "./project-visibility.js";
import { reconnectAccountHint } from "./reconnect-hint.js";
import { ConnectionOAuthIntentStore } from "./store.js";
import type {
  ConnectionAccount,
  ConnectionAdapter,
  ConnectionCallerContext,
  ConnectionDelivery,
  ConnectionItemView,
  ConnectionMailboxAccessToken,
  ConnectionMailboxTokenPurpose,
  ConnectionManifest,
  ConnectionOAuthCallbackInput,
  ConnectionOAuthCallbackResult,
  ConnectionOAuthIntent,
  ConnectionUseSpec,
} from "./types.js";

/**
 * Microsoft 365 mailbox connection: the Microsoft identity platform
 * authorisation-code flow with a refresh token, stored as an `oauth-bundle` in
 * the tenant's Vault the way the Google Workspace connection is. The email
 * channel draws XOAUTH2 access tokens through `mailboxAccessToken`; nothing
 * about this adapter goes through the Vault broker.
 *
 * The operator brings their own Entra app registration (client ID, tenant,
 * client secret). The secret is captured through a secure form into the Vault;
 * the client ID and tenant are ordinary setup options and end up in the bundle
 * once connected.
 */

export const MICROSOFT_365_CALLBACK_PATH = connectionCallbackPath(MICROSOFT_365_ADAPTER_ID);
const INTENT_TTL_MS = 15 * 60_000;
const PROCESSING_LEASE_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const PROVIDER_LABEL = "Microsoft 365";
/**
 * The adapter as the shared bring-your-own-client Vault helpers name it: its id
 * is the integration principal holding the runtime grant
 * (MICROSOFT_365_BROKER_CONSUMER), and `<id>-setup` the exchange's
 * (MICROSOFT_365_SETUP_CONSUMER).
 */
const MICROSOFT_365_PRINCIPAL = { id: MICROSOFT_365_ADAPTER_ID } as const;

/** The delegated permissions the app registration needs, as the Entra portal names them. */
export const MICROSOFT_365_REQUIRED_PERMISSIONS = [
  "Office 365 Exchange Online: IMAP.AccessAsUser.All",
  "Office 365 Exchange Online: SMTP.Send",
  "Microsoft Graph: email",
  "Microsoft Graph: offline_access",
  "Microsoft Graph: openid",
] as const;

type Logger = { warn(message: string): void };

export type Microsoft365ConnectionAdapterDependencies = {
  store?: ConnectionOAuthIntentStore;
  service?: VaultService;
  deliver: ConnectionDelivery;
  /** Test override for the public callback URL. */
  microsoft365CallbackUrl?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  logger?: Logger;
  now?: () => number;
  stateToken?: () => string;
  requestTimeoutMs?: number;
  accessTokenProjector?: Pick<Microsoft365AccessTokenProjector, "projectBundle">;
  connectionClients?: readonly ConnectionClientRegistration[];
};

export type Microsoft365ConnectionAdapter = ConnectionAdapter & {
  mailboxAccessToken(input: {
    connectionId: string;
    forceRefresh?: boolean;
    purpose?: ConnectionMailboxTokenPurpose;
  }): Promise<ConnectionMailboxAccessToken>;
};

function hasMicrosoftMailSendScope(scopes: readonly string[]): boolean {
  return scopes.some((scope) => {
    const normalized = scope.trim().toLowerCase();
    return normalized === "mail.send" || normalized === "https://graph.microsoft.com/mail.send";
  });
}

const MICROSOFT_365_SEND_API_TARGET = {
  capability: "mail",
  label: "Microsoft Graph Mail Send API",
  host: "graph.microsoft.com",
  pathPrefixes: ["/v1.0/me/sendMail"],
} as const;

type Microsoft365Options = {
  tenant: string;
  clientId?: string;
};

type Microsoft365Client = {
  tenant: string;
  clientId: string;
  clientSecret: string; // secret-scan-ok: parsed Vault material
};

export const MICROSOFT_365_CONNECTION_MANIFEST: ConnectionManifest = {
  id: MICROSOFT_365_ADAPTER_ID,
  label: PROVIDER_LABEL,
  description: "Connect one Microsoft 365 or Outlook mailbox for email (IMAP and SMTP) with modern authentication.",
  auth: { kind: "oauth2", bringYourOwnClient: true },
  setup: {
    steps: [
      {
        id: "options",
        stage: "options",
        form: {
          title: "Connect Microsoft 365",
          description:
            "Player One signs in to the mailbox through an app registration in your Microsoft Entra tenant. Enter the registration's details.",
          fields: [
            {
              type: "text",
              id: "clientId",
              label: "Application (client) ID",
              description: "From the app registration's Overview page.",
              required: true,
              placeholder: "00000000-0000-0000-0000-000000000000",
            },
            {
              type: "text",
              id: "tenant",
              label: "Directory (tenant) ID",
              description:
                "From the same Overview page. Leave as 'common' only if the registration accepts accounts from any organisation.",
              required: true,
              default: "common",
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
          title: "Add the client secret",
          description:
            "Create a client secret under the app registration's Certificates & secrets and paste its value. It goes straight to this tenant's encrypted Vault and is not shown to the agent.",
          fields: [
            {
              type: "secret",
              id: "credentialRef",
              label: "Client secret value",
              required: true,
              disablePasswordManager: true,
              persist: {
                name: "microsoft-365-client",
                label: "Save securely for this connection",
                default: true,
                title: "Microsoft 365 app registration secret",
                description: "Tenant-owned Microsoft Entra app registration used by Player One for email.",
                kind: "credential-bundle",
                tags: [MICROSOFT_365_ADAPTER_ID, "oauth-client"],
                aliases: ["microsoft 365 client", "outlook oauth client"],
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
    {
      id: "mail",
      label: "Mailbox",
      description: "Receive through IMAP and send through SMTP as the signed-in mailbox.",
      access: ["readwrite"],
    },
  ],
  defaults: { access: "readwrite", maxConcurrentRequests: 1 },
};

export function resolveMicrosoft365CallbackUrl(env: NodeJS.ProcessEnv = process.env): string {
  return resolveConnectionCallbackUrl(MICROSOFT_365_ADAPTER_ID, env);
}

function callbackUrl(deps: Microsoft365ConnectionAdapterDependencies): string {
  return canonicalHttpsUrl(
    deps.microsoft365CallbackUrl ?? resolveMicrosoft365CallbackUrl(deps.env),
    "Microsoft 365 callback URL",
  );
}

function normalizeOptions(input: Record<string, unknown>): Microsoft365Options {
  const tenant = normalizeMicrosoft365Tenant(input.tenant);
  const clientId = optionalText(input.clientId, 256);
  if (input.clientId !== undefined && !clientId) {
    throw new Error("clientId must be the app registration's Application (client) ID");
  }
  return { tenant, ...(clientId ? { clientId } : {}) };
}

export function getMicrosoft365ConnectionRequirements(
  input: Record<string, unknown>,
  deps: Microsoft365ConnectionAdapterDependencies,
): Record<string, unknown> {
  const options = normalizeOptions(input);
  return {
    ...options,
    callbackUrl: callbackUrl(deps),
    scopes: microsoft365Scopes(),
    permissions: [...MICROSOFT_365_REQUIRED_PERMISSIONS],
    platform: "Web",
    notes: [
      "Register the callback URL as a Web redirect URI on the app registration.",
      "Grant the listed delegated permissions; an administrator may have to consent for the organisation.",
      "The mailbox must have IMAP enabled and Authenticated SMTP enabled in Exchange Online.",
    ],
  };
}

function microsoft365Scopes(): string[] {
  return [...MICROSOFT_365_IDENTITY_SCOPES, ...MICROSOFT_365_MAIL_SCOPES];
}

function stateToken(value: string): string {
  const normalized = value.trim();
  if (!/^[A-Za-z0-9_-]{32,128}$/u.test(normalized)) {
    throw new Error("Microsoft 365 OAuth state is invalid");
  }
  return normalized;
}

function setupContext(projectId?: string): VaultAuthorizationContext {
  return {
    principalType: "integration",
    principalId: MICROSOFT_365_SETUP_CONSUMER,
    projectId,
    consumer: MICROSOFT_365_SETUP_CONSUMER,
    purpose: "complete a tenant-owned Microsoft 365 OAuth exchange",
  };
}

function runtimeContext(projectId?: string): VaultAuthorizationContext {
  return {
    principalType: "integration",
    principalId: MICROSOFT_365_BROKER_CONSUMER,
    projectId,
    consumer: MICROSOFT_365_BROKER_CONSUMER,
    purpose: "sign in to a connected Microsoft 365 mailbox for the email channel",
  };
}

function sourceId(intentId: string): string {
  return `${MICROSOFT_365_ADAPTER_ID}-oauth:${intentId}`;
}

function metadataHasIntent(metadata: VaultItemMetadata, intentId: string): boolean {
  const expected = sourceId(intentId);
  return (
    metadata.provenance?.sourceId === expected ||
    metadata.provenance?.sources?.some((source) => source.sourceId === expected) === true
  );
}

export function connectedMicrosoft365Metadata(
  previous: VaultItemMetadata,
  intentId: string,
  accountEmail?: string,
): VaultItemMetadata {
  const provenance = previous.provenance;
  const primarySource =
    provenance?.sourceId && provenance.sourceType
      ? [{ sourceType: provenance.sourceType, sourceId: provenance.sourceId, sourceName: provenance.sourceName }]
      : [];
  const sources = [
    ...new Map(
      [
        ...primarySource,
        ...(provenance?.sources ?? []),
        {
          sourceType: `${MICROSOFT_365_ADAPTER_ID}-oauth`,
          sourceId: sourceId(intentId),
          sourceName: `${PROVIDER_LABEL} OAuth`,
        },
      ].map((source) => [source.sourceId, source]),
    ).values(),
  ];
  return {
    kind: "oauth-bundle",
    exposure: "secure-only",
    title: accountEmail ? `${PROVIDER_LABEL} mailbox (${accountEmail})` : `${PROVIDER_LABEL} mailbox`,
    description: "Tenant-owned Microsoft 365 mailbox connection used by Player One's email channel.",
    tags: uniqueStrings([...previous.tags, MICROSOFT_365_ADAPTER_ID, "oauth", "email"]),
    aliases: uniqueStrings([...previous.aliases, "microsoft 365", "outlook", accountEmail]),
    provenance: {
      ...provenance,
      sourceType: provenance?.sourceType ?? `${MICROSOFT_365_ADAPTER_ID}-oauth`,
      sourceId: provenance?.sourceId ?? sourceId(intentId),
      sourceName: provenance?.sourceName ?? `${PROVIDER_LABEL} OAuth`,
      sources,
      provider: MICROSOFT_365_BROKER_CONSUMER,
      accountHint: accountEmail ?? provenance?.accountHint,
      consumers: uniqueStrings([...(provenance?.consumers ?? []), MICROSOFT_365_BROKER_CONSUMER]),
    },
  };
}

export function disconnectedMicrosoft365Metadata(previous: VaultItemMetadata): VaultItemMetadata {
  const provenance = previous.provenance;
  return {
    ...previous,
    kind: "credential-bundle",
    title: `${PROVIDER_LABEL} app registration secret`,
    description: "Tenant-owned Microsoft Entra app registration, currently disconnected.",
    tags: uniqueStrings(previous.tags.filter((tag) => tag !== "oauth" && tag !== "email")),
    aliases: uniqueStrings([...previous.aliases, "microsoft 365", "outlook"]),
    provenance: provenance
      ? {
          ...provenance,
          provider: undefined,
          accountHint: undefined,
          consumers: provenance.consumers?.filter((consumer) => consumer !== MICROSOFT_365_BROKER_CONSUMER),
        }
      : undefined,
  };
}

type ItemView = VaultStoredItem | VaultSearchResult | ConnectionItemView;

export function isConnectedMicrosoft365Item(item: ItemView): boolean {
  const tags = "metadata" in item ? (item.metadata.tags ?? []) : (item.tags ?? []);
  return (
    item.status === "active" &&
    itemKind(item) === "oauth-bundle" &&
    itemProvenance(item)?.provider === MICROSOFT_365_BROKER_CONSUMER &&
    !tags.includes(BROKERED_PENDING_TAG)
  );
}

type ClientSource = "captured-secret" | "connected-bundle";

/** What `credentialRef` may point at: a captured client secret, or an existing connection for re-consent. */
function assertClientSource(item: VaultStoredItem): ClientSource {
  if (item.status !== "active") {
    throw new Error("credentialRef must reference an active Vault item");
  }
  if (item.expiresAt !== undefined) {
    throw new Error("save the Microsoft 365 client secret permanently before starting the connection");
  }
  if (item.metadata.kind === "oauth-bundle") {
    if (item.metadata.provenance?.provider !== MICROSOFT_365_BROKER_CONSUMER) {
      throw new Error("credentialRef must reference an existing Microsoft 365 connection");
    }
    return "connected-bundle";
  }
  if (item.metadata.kind !== "credential-bundle" && item.metadata.kind !== "secret-text") {
    throw new Error(
      "credentialRef must reference a captured Microsoft 365 client secret or an existing Microsoft 365 connection",
    );
  }
  // The capture's own provenance is the proof; tags are an agent's to choose (exec vaultImport once could set them).
  if (!hasUserPromptCaptureSource(item.metadata)) {
    throw new Error("credentialRef must come from Player One secure browser capture");
  }
  return "captured-secret";
}

function secretText(value: unknown, label: string): string {
  // A pasted value keeps its surrounding whitespace; a NUL or newline inside it is what this rejects.
  const normalized = typeof value === "string" ? value.trim() : "";
  // oxlint-disable-next-line no-control-regex -- see above.
  if (!normalized || normalized.length > 32 * 1_024 || /[\0\r\n]/u.test(normalized)) {
    throw new Error(`Microsoft 365 ${label} is invalid`);
  }
  return normalized;
}

/**
 * The client a connection starts from. A captured item holds the client
 * secret alone (the raw value the operator pasted) or, after a disconnect, the
 * JSON this adapter wrote back; the connected bundle carries everything. The
 * setup options supply what the material lacks and win where both name it.
 */
export function parseMicrosoft365ClientMaterial(input: {
  source: ClientSource;
  material: Uint8Array;
  options: Microsoft365Options;
}): Microsoft365Client {
  const text = Buffer.from(input.material).toString("utf8");
  let stored: { tenant?: string; clientId?: string; clientSecret: string };
  if (input.source === "connected-bundle") {
    const bundle = parseMicrosoft365OAuthBundle(input.material);
    stored = { tenant: bundle.tenant, clientId: bundle.clientId, clientSecret: bundle.clientSecret }; // secret-scan-ok: parsed Vault material
  } else if (text.trimStart().startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw new Error("Microsoft 365 client material is invalid");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Microsoft 365 client material is invalid");
    }
    const record = parsed as Record<string, unknown>;
    if (Object.keys(record).some((key) => !["tenant", "clientId", "clientSecret"].includes(key))) {
      throw new Error("Microsoft 365 client material is invalid");
    }
    stored = {
      tenant: optionalText(record.tenant, 255),
      clientId: optionalText(record.clientId, 256),
      clientSecret: secretText(record.clientSecret, "client secret"), // secret-scan-ok: parsed Vault material
    };
  } else {
    stored = { clientSecret: secretText(text, "client secret") }; // secret-scan-ok: captured secure-form value
  }
  const clientId = input.options.clientId ?? stored.clientId;
  if (!clientId) {
    throw new Error("clientId is required: the app registration's Application (client) ID");
  }
  const tenant =
    input.options.tenant !== "common" || !stored.tenant
      ? input.options.tenant
      : normalizeMicrosoft365Tenant(stored.tenant);
  return { tenant, clientId, clientSecret: stored.clientSecret }; // secret-scan-ok: in-memory client
}

export function serializeMicrosoft365ClientMaterial(client: Microsoft365Client): Buffer {
  return Buffer.from(
    JSON.stringify({
      tenant: client.tenant,
      clientId: client.clientId,
      clientSecret: client.clientSecret, // secret-scan-ok: retained tenant client
    }),
    "utf8",
  );
}

export function buildMicrosoft365AuthorisationUrl(input: {
  tenant: string;
  clientId: string;
  callbackUrl: string;
  scopes: readonly string[];
  state: string;
  /** The mailbox a reconnect signs in again, so Microsoft opens on it instead of asking. */
  accountHint?: string;
}): string {
  const url = new URL(microsoft365AuthorizeEndpoint(input.tenant));
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.callbackUrl);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("response_mode", "query");
  url.searchParams.set("scope", input.scopes.join(" "));
  // A first connect lets the person pick the account; a reconnect opens on the one already connected.
  if (input.accountHint) {
    url.searchParams.set("login_hint", input.accountHint);
  } else {
    url.searchParams.set("prompt", "select_account");
  }
  url.searchParams.set("state", input.state);
  return url.toString();
}

function parseIntentOptions(input: Record<string, unknown>): Microsoft365Options & { clientId: string } {
  try {
    const options = normalizeOptions(input);
    if (!options.clientId) {
      throw new Error("missing clientId");
    }
    return { tenant: options.tenant, clientId: options.clientId };
  } catch {
    throw new Error("Microsoft 365 OAuth intent is corrupt");
  }
}

type AdapterDeps = Required<Pick<Microsoft365ConnectionAdapterDependencies, "store" | "deliver">> &
  Microsoft365ConnectionAdapterDependencies & {
    accessTokenProjector: Pick<Microsoft365AccessTokenProjector, "projectBundle">;
    brokeredProjector: BrokeredAccessTokenProjector;
  };

async function startConnection(
  input: { credentialRef: VaultRef; options: Record<string, unknown>; caller: ConnectionCallerContext },
  deps: AdapterDeps,
): Promise<Record<string, unknown>> {
  const sessionKey = callerSession(input.caller);
  const options = normalizeOptions(input.options);
  const redirectUri = callbackUrl(deps);
  const scopes = microsoft365Scopes();
  const now = (deps.now ?? Date.now)();
  const expiresAt = now + INTENT_TTL_MS;
  const ref = parseVaultRef(input.credentialRef);
  const service = deps.service ?? (await getVaultService());
  const authorised = await requireVaultUse(service, input.caller, ref.id);
  const management = connectionOperatorContext(authorised.projectId);
  const item = await service.getManagedItem(management, authorised.id);
  if (item.metadata.tags.includes(BROKERED_CLIENT_TAG) && isConnectedMicrosoft365Item(item)) {
    return await startBrokeredConnection({
      adapter: MICROSOFT_365_ADAPTER_ID,
      options: input.options,
      caller: input.caller,
      existingItem: item,
      deps: {
        store: deps.store,
        clients: deps.connectionClients,
        callbackUrlOverride: deps.microsoft365CallbackUrl,
        env: deps.env,
        now: deps.now,
        stateToken: deps.stateToken,
        requestTimeoutMs: deps.requestTimeoutMs,
        logger: deps.logger,
      },
    });
  }
  const source = assertClientSource(item);
  const setupGrant = await service.grantItem(management, {
    itemId: item.id,
    principalType: "integration",
    principalId: MICROSOFT_365_SETUP_CONSUMER,
    projectId: item.projectId,
    actions: ["use"],
    expiresAt,
  });
  let material: Buffer | undefined;
  try {
    material = await service.resolveForIntegration(setupContext(item.projectId), item.id);
    const client = parseMicrosoft365ClientMaterial({ source, material, options });
    const state = stateToken((deps.stateToken ?? newOAuthState)());
    deps.store.prune(now);
    deps.store.create({
      id: state,
      adapter: MICROSOFT_365_ADAPTER_ID,
      sessionKey,
      agentId: optionalText(input.caller.agentId, 200),
      projectId: optionalText(input.caller.projectId, 200),
      origin: normalizeConnectionOrigin(input.caller.origin),
      credentialItemId: item.id,
      setupGrantId: setupGrant.id,
      // Non-secret routing metadata only: the secret stays in the Vault item.
      options: { tenant: client.tenant, clientId: client.clientId },
      scopes,
      callbackUrl: redirectUri,
      status: "pending",
      expiresAt,
      createdAt: now,
      updatedAt: now,
    });
    return {
      connectionId: state,
      authorizationUrl: buildMicrosoft365AuthorisationUrl({
        tenant: client.tenant,
        clientId: client.clientId,
        callbackUrl: redirectUri,
        scopes,
        state,
        accountHint: reconnectAccountHint(item, source),
      }),
      expiresAt,
      callbackUrl: redirectUri,
      scopes,
      tenant: client.tenant,
      clientId: client.clientId,
    };
  } catch (error) {
    await service.revokeGrant(management, setupGrant.id).catch(() => undefined);
    throw error;
  } finally {
    material?.fill(0);
  }
}

async function deliverStatus(
  intent: ConnectionOAuthIntent,
  deps: AdapterDeps,
  status: "connected" | "failed",
): Promise<void> {
  try {
    await deps.deliver({
      sessionKey: intent.sessionKey,
      idempotencyKey: `${MICROSOFT_365_ADAPTER_ID}:${intent.id}:${status}`,
      input: {
        kind: "system",
        type: "connection-status",
        text:
          status === "connected"
            ? intent.accountHint
              ? `${PROVIDER_LABEL} mailbox connected as ${intent.accountHint}`
              : `${PROVIDER_LABEL} mailbox connected`
            : `${PROVIDER_LABEL} connection was not completed. Restart setup from this chat.`,
        severity: status === "connected" ? "info" : "error",
        rollupKey: `connection:${MICROSOFT_365_ADAPTER_ID}`,
        data: {
          adapter: MICROSOFT_365_ADAPTER_ID,
          provider: PROVIDER_LABEL,
          status,
          ...(status === "connected"
            ? { connectionRef: connectionRef(MICROSOFT_365_PRINCIPAL, intent.credentialItemId) }
            : {}),
          ...(intent.accountHint ? { accountEmail: intent.accountHint } : {}),
          ...(status === "failed" && intent.errorCode ? { errorCode: intent.errorCode } : {}),
        },
      },
      ...(intent.origin ? { origin: intent.origin } : {}),
    });
  } catch (error) {
    deps.logger?.warn(
      `[connections:${MICROSOFT_365_ADAPTER_ID}] status delivery failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

async function finishIntent(
  intent: ConnectionOAuthIntent,
  deps: AdapterDeps,
  service: VaultService,
  status: "complete" | "failed" | "expired",
  detail: { errorCode?: string; accountHint?: string } = {},
): Promise<ConnectionOAuthIntent> {
  const terminal = deps.store.finish(intent, {
    status,
    now: (deps.now ?? Date.now)(),
    accountHint: detail.accountHint,
    errorCode: detail.errorCode,
  });
  if (terminal.setupGrantId) {
    await service
      .revokeGrant(connectionOperatorContext(terminal.projectId), terminal.setupGrantId)
      .catch(() => undefined);
  }
  await deliverStatus(terminal, deps, status === "complete" ? "connected" : "failed");
  return terminal;
}

async function recoverStoredConnection(
  service: VaultService,
  intent: ConnectionOAuthIntent,
): Promise<{ item: VaultStoredItem; accountHint?: string } | undefined> {
  const item = await service.getManagedItem(connectionOperatorContext(intent.projectId), intent.credentialItemId);
  if (!isConnectedMicrosoft365Item(item) || !metadataHasIntent(item.metadata, intent.id)) {
    return undefined;
  }
  await ensureRuntimeGrant(MICROSOFT_365_PRINCIPAL, service, connectionOperatorContext(item.projectId), item);
  return { item, accountHint: optionalMicrosoft365Email(item.metadata.provenance?.accountHint) };
}

function safeErrorCode(error: unknown): string {
  const code = error instanceof Error ? error.message : "connection_failed";
  return [
    "invalid_client",
    "invalid_grant",
    "unauthorized_client",
    "invalid_request",
    "invalid_scope",
    "access_denied",
    "interaction_required",
    "consent_required",
    "temporarily_unavailable",
    "missing_refresh_token",
    "missing_scopes",
    "token_exchange_failed",
    "token_endpoint_unreachable",
    "oauth_response_too_large",
  ].includes(code)
    ? code
    : "connection_failed";
}

async function completeCallback(input: {
  intent: ConnectionOAuthIntent;
  code: string;
  service: VaultService;
  deps: AdapterDeps;
}): Promise<string | undefined> {
  const { intent, service, deps } = input;
  const item = await service.getManagedItem(connectionOperatorContext(intent.projectId), intent.credentialItemId);
  const management = connectionOperatorContext(item.projectId);
  const source = assertClientSource(item);
  const options = parseIntentOptions(intent.options);
  let clientMaterial: Buffer | undefined;
  let client: Microsoft365Client;
  try {
    clientMaterial = await service.resolveForIntegration(setupContext(item.projectId), item.id);
    client = parseMicrosoft365ClientMaterial({ source, material: clientMaterial, options });
  } finally {
    clientMaterial?.fill(0);
  }
  const token = await requestMicrosoft365Token({
    fetch: deps.fetch ?? globalThis.fetch,
    timeoutMs: deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS,
    tenant: client.tenant,
    clientId: client.clientId,
    clientSecret: client.clientSecret, // secret-scan-ok: trusted OAuth exchange
    scopes: intent.scopes,
    grant: { type: "authorization_code", code: input.code, redirectUri: intent.callbackUrl },
  });
  if (!token.refreshToken) {
    throw new Error("missing_refresh_token");
  }
  if (!microsoft365MailScopesGranted(token.scopes)) {
    throw new Error("missing_scopes");
  }
  const bundle = serializeMicrosoft365OAuthBundle({
    tenant: client.tenant,
    clientId: client.clientId,
    clientSecret: client.clientSecret, // secret-scan-ok: trusted Vault material
    refreshToken: token.refreshToken, // secret-scan-ok: durable OAuth material
    scopes: token.scopes,
    accountEmail: token.accountEmail,
  });
  let connected: VaultStoredItem;
  try {
    connected = await service.replaceItem(management, item.id, {
      metadata: connectedMicrosoft365Metadata(item.metadata, intent.id, token.accountEmail),
      material: bundle,
    });
  } finally {
    bundle.fill(0);
  }
  await ensureRuntimeGrant(MICROSOFT_365_PRINCIPAL, service, management, connected);
  return token.accountEmail;
}

async function handleOAuthCallback(
  callback: ConnectionOAuthCallbackInput,
  deps: AdapterDeps,
): Promise<ConnectionOAuthCallbackResult> {
  let state: string;
  try {
    state = stateToken(callback.state ?? "");
  } catch {
    return {
      statusCode: 400,
      html: oauthCompletionHtml(
        "Invalid connection link",
        "This Microsoft 365 connection link is invalid. You can close this tab.",
      ),
    };
  }
  const now = (deps.now ?? Date.now)();
  const service = deps.service ?? (await getVaultService());
  const existing = deps.store.get(MICROSOFT_365_ADAPTER_ID, state);
  if (!existing) {
    return {
      statusCode: 404,
      html: oauthCompletionHtml(
        "Connection not found",
        "This Microsoft 365 connection has expired or does not exist. You can close this tab.",
      ),
    };
  }
  const connectedPage = {
    statusCode: 200,
    html: oauthCompletionHtml(
      "Microsoft 365 mailbox connected",
      "The connection is ready in Arc. You can close this tab and return to the chat.",
    ),
  };
  const notCompletedPage = {
    statusCode: 200,
    html: oauthCompletionHtml(
      "Connection not completed",
      "Return to Arc and connect Microsoft 365 again, on the Connections page or in the chat.",
    ),
  };
  if (existing.status === "complete") {
    await deliverStatus(existing, deps, "connected");
    return connectedPage;
  }
  if (existing.status === "failed" || existing.status === "expired") {
    await deliverStatus(existing, deps, "failed");
    return notCompletedPage;
  }
  if (existing.expiresAt <= now) {
    await finishIntent(existing, deps, service, "expired", { errorCode: "expired" });
    return {
      statusCode: 200,
      html: oauthCompletionHtml(
        "Connection link expired",
        "Return to Arc and connect Microsoft 365 again, on the Connections page or in the chat.",
      ),
    };
  }
  const intent = deps.store.claim(MICROSOFT_365_ADAPTER_ID, state, now, PROCESSING_LEASE_MS);
  if (!intent) {
    return {
      statusCode: 409,
      html: oauthCompletionHtml(
        "Connection is being completed",
        "Arc is already processing this response. Wait a moment, then return to the chat.",
      ),
    };
  }
  if (callback.error) {
    await finishIntent(intent, deps, service, "failed", {
      errorCode: callback.error === "access_denied" ? "access_denied" : "oauth_denied",
    });
    return {
      statusCode: 200,
      html: oauthCompletionHtml(
        "Connection not completed",
        "Microsoft 365 access was not granted. You can close this tab and return to Arc.",
      ),
    };
  }
  const code = optionalText(callback.code, 8 * 1_024);
  if (!code) {
    await finishIntent(intent, deps, service, "failed", { errorCode: "missing_code" });
    return {
      statusCode: 400,
      html: oauthCompletionHtml(
        "Connection not completed",
        "Microsoft did not return an authorisation code. You can close this tab and retry from Arc.",
      ),
    };
  }
  try {
    const recovered = await recoverStoredConnection(service, intent);
    const accountHint = recovered ? recovered.accountHint : await completeCallback({ intent, code, service, deps });
    await finishIntent(intent, deps, service, "complete", { accountHint });
    return connectedPage;
  } catch (error) {
    try {
      const recovered = await recoverStoredConnection(service, intent);
      if (recovered) {
        await finishIntent(intent, deps, service, "complete", { accountHint: recovered.accountHint });
        return connectedPage;
      }
    } catch {
      // Continue to the bounded failure path.
    }
    const errorCode = safeErrorCode(error);
    deps.logger?.warn(`[connections:${MICROSOFT_365_ADAPTER_ID}] OAuth callback failed: ${errorCode}`);
    await finishIntent(intent, deps, service, "failed", { errorCode });
    return notCompletedPage;
  }
}

async function status(
  input: { connectionId?: string; credentialRef?: VaultRef; caller: ConnectionCallerContext },
  deps: AdapterDeps,
): Promise<Record<string, unknown>> {
  const projectId = optionalText(input.caller.projectId, 200);
  if (input.connectionId) {
    let id: string;
    try {
      id = stateToken(input.connectionId);
    } catch {
      return { status: "not_found" };
    }
    const intent = deps.store.get(MICROSOFT_365_ADAPTER_ID, id);
    if (!intent || !connectionVisibleToProject(intent.projectId, projectId)) {
      return { status: "not_found" };
    }
    return {
      status: intent.status,
      connectionId: intent.id,
      ...(intent.status === "complete"
        ? { connectionRef: connectionRef(MICROSOFT_365_PRINCIPAL, intent.credentialItemId) }
        : {}),
      ...(intent.accountHint ? { accountEmail: intent.accountHint } : {}),
      ...(intent.errorCode ? { errorCode: intent.errorCode } : {}),
    };
  }
  if (!input.credentialRef) {
    throw new Error("connectionId or credentialRef is required");
  }
  const ref = parseVaultRef(input.credentialRef);
  const service = deps.service ?? (await getVaultService());
  const item = await requireVaultUse(service, input.caller, ref.id);
  const connected = isConnectedMicrosoft365Item(item);
  const accountHint = optionalMicrosoft365Email(itemProvenance(item)?.accountHint);
  return {
    status: connected ? "connected" : "not_connected",
    credentialRef: ref,
    ...(connected ? { connectionRef: connectionRef(MICROSOFT_365_PRINCIPAL, item.id) } : {}),
    ...(connected && accountHint ? { accountEmail: accountHint } : {}),
  };
}

async function disconnect(
  input: { credentialRef: VaultRef; caller: ConnectionCallerContext; localOnly?: boolean },
  deps: AdapterDeps,
): Promise<Record<string, unknown>> {
  const ref = parseVaultRef(input.credentialRef);
  const service = deps.service ?? (await getVaultService());
  const item = await service.getManagedItem(callerVaultContext(input.caller), ref.id);
  const management = connectionOperatorContext(item.projectId);
  if (!isConnectedMicrosoft365Item(item)) {
    return { status: "not_connected", credentialRef: ref };
  }
  const expiresAt = (deps.now ?? Date.now)() + 60_000;
  const setupGrant = await service.grantItem(management, {
    itemId: item.id,
    principalType: "integration",
    principalId: MICROSOFT_365_SETUP_CONSUMER,
    projectId: item.projectId,
    actions: ["use"],
    expiresAt,
  });
  let material: Buffer | undefined;
  let clientMaterial: Buffer | undefined;
  try {
    material = await service.resolveForIntegration(setupContext(item.projectId), item.id);
    if (isBrokeredConnectionBundle(material)) {
      return await disconnectBrokeredConnection({
        adapter: MICROSOFT_365_ADAPTER_ID,
        service,
        item,
        material,
        ref,
        localOnly: input.localOnly,
        clients: deps.connectionClients,
        projector: deps.brokeredProjector,
        revokeIntegrationGrants: async () =>
          await revokeIntegrationGrants(MICROSOFT_365_PRINCIPAL, service, management, item.id),
        requestTimeoutMs: deps.requestTimeoutMs,
        logger: deps.logger,
      });
    }
    const bundle = parseMicrosoft365OAuthBundle(material);
    clientMaterial = serializeMicrosoft365ClientMaterial({
      tenant: bundle.tenant,
      clientId: bundle.clientId,
      clientSecret: bundle.clientSecret, // secret-scan-ok: retained tenant client
    });
    await service.replaceItem(management, item.id, {
      metadata: disconnectedMicrosoft365Metadata(item.metadata),
      material: clientMaterial,
    });
    await revokeIntegrationGrants(MICROSOFT_365_PRINCIPAL, service, management, item.id);
    // The Microsoft identity platform has no token revocation endpoint for a
    // refresh token; the grant is removed here and expires on Microsoft's side
    // when the token does. An administrator can revoke it at once in Entra.
    return { status: "disconnected", credentialRef: ref, remoteRevocation: "unsupported" };
  } finally {
    material?.fill(0);
    clientMaterial?.fill(0);
    await service.revokeGrant(management, setupGrant.id).catch(() => undefined);
  }
}

/**
 * The trusted path the email channel takes: no chat caller, because a mailbox
 * monitor runs in the background. Authority is the account configuration the
 * operator wrote (it names the connection) plus the runtime grant this adapter
 * put on the item when the mailbox was connected.
 */
async function mailboxAccessToken(
  input: { connectionId: string; forceRefresh?: boolean; purpose?: ConnectionMailboxTokenPurpose },
  deps: AdapterDeps,
): Promise<ConnectionMailboxAccessToken> {
  const purpose: ConnectionMailboxTokenPurpose = input.purpose ?? "mailbox";
  // When no brokered Microsoft 365 client is registered, no connection on this install can serve
  // HTTPS API mail sending, so refuse before any Vault call (matching main).
  if (purpose === "send" && !findConnectionClientForAdapter(MICROSOFT_365_ADAPTER_ID, deps.connectionClients)) {
    throw new ConnectionFailure(
      "missing_capability",
      "Microsoft 365 connections do not support HTTPS API mail sending yet",
      MICROSOFT_365_ADAPTER_ID,
    );
  }
  const id = optionalText(input.connectionId, 200);
  if (!id) {
    throw new Error("Microsoft 365 connection reference is invalid");
  }
  const service = deps.service ?? (await getVaultService());
  const item = await service.getManagedItem(connectionOperatorContext(), id);
  if (!isConnectedMicrosoft365Item(item)) {
    throw new ConnectionFailure(
      "needs_reconnect",
      "Microsoft 365 connection needs to be reconnected",
      MICROSOFT_365_ADAPTER_ID,
    );
  }
  // Even when a brokered client is registered on this install, refuse own-app items from their
  // metadata tags before resolving any secret material.
  if (purpose === "send" && !item.metadata.tags.includes(BROKERED_CLIENT_TAG)) {
    throw new ConnectionFailure(
      "missing_capability",
      "Microsoft 365 connections do not support HTTPS API mail sending yet",
      MICROSOFT_365_ADAPTER_ID,
    );
  }
  let material: Buffer | undefined;
  let projected: Awaited<ReturnType<Microsoft365AccessTokenProjector["projectBundle"]>> | undefined;
  try {
    material = await service.resolveForIntegration(runtimeContext(item.projectId), item.id);
    let bundleScopes: string[] | undefined;
    if (isBrokeredConnectionBundle(material)) {
      const bundle = parseBrokeredConnectionBundle(material, MICROSOFT_365_ADAPTER_ID);
      if (purpose !== "send") {
        throw new ConnectionFailure(
          "needs_reconnect",
          "Microsoft 365 connection needs to be reconnected",
          MICROSOFT_365_ADAPTER_ID,
        );
      }
      if (!bundle.capabilities.includes("email.send") || !hasMicrosoftMailSendScope(bundle.scopes)) {
        throw new ConnectionFailure(
          "missing_capability",
          "Microsoft 365 connection lacks permission to send; needs to be reconnected with sending allowed",
          MICROSOFT_365_ADAPTER_ID,
        );
      }
      bundleScopes = [...bundle.scopes];
    } else if (purpose === "send") {
      throw new ConnectionFailure(
        "missing_capability",
        "Microsoft 365 connections do not support HTTPS API mail sending yet",
        MICROSOFT_365_ADAPTER_ID,
      );
    }
    projected = await deps.accessTokenProjector.projectBundle({
      material,
      itemId: item.id,
      ...(input.forceRefresh ? { forceRefresh: true } : {}),
    });
    const accountEmail = projected.accountEmail ?? optionalMicrosoft365Email(item.metadata.provenance?.accountHint);
    return {
      accessToken: projected.token.toString("utf8"), // secret-scan-ok: short-lived token for the email channel
      expiresAt: projected.expiresAt,
      ...(bundleScopes ? { scopes: bundleScopes } : {}),
      ...(accountEmail ? { accountEmail } : {}),
    };
  } finally {
    projected?.token.fill(0);
    material?.fill(0);
  }
}

function validateMicrosoft365ItemUse(input: { item: ConnectionItemView; capability: string }): void {
  if (!input.item.tags.includes(BROKERED_CLIENT_TAG)) {
    throw new Error(
      "Microsoft 365 mailbox connections are used by the email channel and are not projected through the Vault broker",
    );
  }
  const capability = input.capability.trim().toLowerCase();
  if (capability !== "mail") {
    throw new ConnectionFailure(
      "missing_capability",
      "Microsoft 365 capability must use: mail",
      MICROSOFT_365_ADAPTER_ID,
    );
  }
}

async function microsoft365UseForItem(
  input: { item: ConnectionItemView; capability: string; transport?: "structured" | "proxy" },
  deps: AdapterDeps,
): Promise<ConnectionUseSpec> {
  validateMicrosoft365ItemUse(input);
  const service = deps.service ?? (await getVaultService());
  let material: Buffer | undefined;
  try {
    material = await service.resolveForIntegration(runtimeContext(input.item.projectId), input.item.id);
    const bundle = parseBrokeredConnectionBundle(material, MICROSOFT_365_ADAPTER_ID);
    if (!bundle.capabilities.includes("email.send")) {
      throw new ConnectionFailure(
        "missing_capability",
        "Outlook mail send was not granted to this Microsoft 365 connection.",
        MICROSOFT_365_ADAPTER_ID,
      );
    }
  } finally {
    material?.fill(0);
  }
  const transport = input.transport ?? "proxy";
  return {
    consumer: MICROSOFT_365_BROKER_CONSUMER,
    purpose: "send mail through Microsoft Graph using a connected Microsoft 365 account",
    policy: {
      protocol: "http",
      transport,
      scheme: "https",
      host: MICROSOFT_365_SEND_API_TARGET.host,
      port: 443,
      methods: ["POST"],
      pathPrefixes: [...MICROSOFT_365_SEND_API_TARGET.pathPrefixes],
      injection: { type: "bearer" },
      envAliases: transport === "proxy" ? [byoTokenEnvAlias(MICROSOFT_365_ADAPTER_ID)] : [],
      allowPrivateNetwork: false,
      allowSameOriginRedirects: false,
      maxRequestBytes: 32 * 1024 * 1024,
      maxResponseBytes: 4 * 1024 * 1024,
      responseMode: "full",
    },
    limits: { maxConcurrentRequests: MICROSOFT_365_CONNECTION_MANIFEST.defaults.maxConcurrentRequests },
  };
}

async function describeMicrosoft365Account(
  item: ConnectionItemView,
  deps: AdapterDeps,
): Promise<
  Partial<Pick<ConnectionAccount, "clientKind" | "clientAvailable" | "grantedCapabilities" | "gives" | "capabilities">>
> {
  if (!item.tags.includes(BROKERED_CLIENT_TAG)) {
    return { capabilities: [] };
  }
  const service = deps.service ?? (await getVaultService());
  let material: Buffer | undefined;
  try {
    material = await service.resolveForIntegration(runtimeContext(item.projectId), item.id);
    if (!isBrokeredConnectionBundle(material)) {
      return { capabilities: [] };
    }
    const bundle = parseBrokeredConnectionBundle(material, MICROSOFT_365_ADAPTER_ID);
    const hasSend = bundle.capabilities.includes("email.send");
    const clientPresent = Boolean(findConnectionClientById(bundle.clientId, deps.connectionClients));
    return {
      clientKind: "brokered",
      ...(clientPresent ? {} : { clientAvailable: false }),
      grantedCapabilities: bundle.capabilities,
      gives: hasSend ? ["email"] : [],
      capabilities: hasSend ? [{ id: "mail", label: "Outlook mail send" }] : [],
    };
  } catch {
    return { clientKind: "brokered", capabilities: [] };
  } finally {
    material?.fill(0);
  }
}

export function createMicrosoft365ConnectionAdapter(
  dependencies: Microsoft365ConnectionAdapterDependencies,
): Microsoft365ConnectionAdapter {
  const writeBack = async ({ itemId, material }: { itemId: string; material: Buffer }) => {
    const service = dependencies.service ?? (await getVaultService());
    const item = await service.getManagedItem(connectionOperatorContext(), itemId);
    if (!isConnectedMicrosoft365Item(item)) {
      throw new Error("connection is no longer active");
    }
    await service.replaceItem(connectionOperatorContext(item.projectId), item.id, {
      metadata: item.metadata,
      material,
    });
  };
  const brokeredProjector = new BrokeredAccessTokenProjector({
    clients: dependencies.connectionClients,
    now: dependencies.now,
    requestTimeoutMs: dependencies.requestTimeoutMs,
    logger: dependencies.logger,
    writeBack,
  });
  const deps: AdapterDeps = {
    ...dependencies,
    store: dependencies.store ?? new ConnectionOAuthIntentStore(),
    brokeredProjector,
    accessTokenProjector:
      dependencies.accessTokenProjector ??
      new Microsoft365AccessTokenProjector({
        fetch: dependencies.fetch,
        now: dependencies.now,
        requestTimeoutMs: dependencies.requestTimeoutMs,
        logger: dependencies.logger,
        onRefreshTokenRotated: writeBack,
        brokeredProjector,
      }),
  };
  registerByoBroker(MICROSOFT_365_ADAPTER_ID, {
    apiTargets: [MICROSOFT_365_SEND_API_TARGET],
    project: async ({ itemId, material }) => {
      const projected = await brokeredProjector.project({
        itemId,
        expectedProvider: MICROSOFT_365_ADAPTER_ID,
        load: async () => Buffer.from(material),
      });
      return Buffer.from(projected.accessToken, "utf8");
    },
  });
  return {
    id: MICROSOFT_365_ADAPTER_ID,
    manifest: MICROSOFT_365_CONNECTION_MANIFEST,
    requirements: async (options) => getMicrosoft365ConnectionRequirements(options, deps),
    start: async (input) => await startConnection(input, deps),
    startWithoutCredential: async (input) =>
      await startBrokeredConnection({
        adapter: MICROSOFT_365_ADAPTER_ID,
        options: input.options,
        caller: input.caller,
        deps: {
          store: deps.store,
          clients: deps.connectionClients,
          callbackUrlOverride: deps.microsoft365CallbackUrl,
          env: deps.env,
          now: deps.now,
          stateToken: deps.stateToken,
          requestTimeoutMs: deps.requestTimeoutMs,
          logger: deps.logger,
        },
      }),
    status: async (input) => await status(input, deps),
    disconnect: async (input) => await disconnect(input, deps),
    acceptsConnectionItem: (item) => isConnectedMicrosoft365Item(item),
    describeAccount: async ({ item }) => await describeMicrosoft365Account(item, deps),
    use: () => {
      throw new Error(
        "Microsoft 365 mailbox connections are used by the email channel and are not projected through the Vault broker",
      );
    },
    validateItemUse: (input) => validateMicrosoft365ItemUse(input),
    useForItem: async (input) => await microsoft365UseForItem(input, deps),
    requestToken: async ({ item }) => {
      const token = await mailboxAccessToken({ connectionId: item.id, purpose: "send" }, deps);
      return token.accessToken;
    },
    mailboxAccessToken: async (input) => await mailboxAccessToken(input, deps),
    oauthCallback: async (input) => await handleOAuthCallback(input, deps),
  };
}
