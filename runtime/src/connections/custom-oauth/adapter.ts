import type { LookupFn } from "../../infra/net/ssrf.js";
import { CUSTOM_OAUTH_BOUND_SOURCE_TYPE, hasUserPromptCaptureSource } from "../../vault/provenance.js";
import { getVaultService } from "../../vault/runtime.js";
import type { VaultService } from "../../vault/service.js";
import type { VaultAuthorizationContext, VaultItemMetadata, VaultRef, VaultStoredItem } from "../../vault/types.js";
import { requireVaultUse } from "../byo-oauth/start.js";
import {
  callerSession,
  callerVaultContext,
  connectionRef,
  ensureRuntimeGrant,
  itemKind,
  itemProvenance,
  revokeIntegrationGrants,
  setupConsumer,
} from "../byo-oauth/vault-items.js";
import { canonicalHttpsUrl, resolveConnectionCallbackUrl } from "../callback-url.js";
import { connectCard } from "../connect-card.js";
import { ConnectionFailure } from "../failures.js";
import {
  connectionOperatorContext,
  newOAuthState,
  normalizeConnectionOrigin,
  optionalEmail,
  optionalText,
  parseVaultRef,
  uniqueStrings,
} from "../google-workspace-config.js";
import { oauthCompletionHtml } from "../oauth-utils.js";
import { connectionVisibleToProject } from "../project-visibility.js";
import { CONNECTIONS_PAGE_PATH, CONNECTIONS_PAGE_SESSION } from "../runtime.js";
import { ConnectionOAuthIntentStore } from "../store.js";
import type {
  ConnectionAccount,
  ConnectionAdapter,
  ConnectionCallerContext,
  ConnectionDelivery,
  ConnectionItemView,
  ConnectionOAuthCallbackInput,
  ConnectionOAuthCallbackResult,
  ConnectionOAuthIntent,
  ConnectionUseSpec,
} from "../types.js";
import {
  extractOAuthClientPair,
  parseCustomOAuthBundle,
  parseCustomOAuthCapturedClient,
  serializeCustomOAuthBundle,
  serializeCustomOAuthCapturedClient,
  type CustomOAuthBundle,
} from "./bundle.js";
import {
  allowedMethodsForAccess,
  CUSTOM_OAUTH_ADAPTER_ID,
  CUSTOM_OAUTH_BROKER_CONSUMER,
  CUSTOM_OAUTH_TOKEN_ENV_ALIAS,
  expectedCustomOAuthIssuer,
  normalizeCustomOAuthConfig,
  normalizeCustomOAuthName,
  type CustomOAuthConfig,
} from "./config.js";
import { buildCustomOAuthSetupGuide, CUSTOM_OAUTH_CONNECTION_MANIFEST } from "./manifest.js";
import { CustomOAuthAccessTokenProjector, registerCustomOAuthBroker } from "./projector.js";
import { guardedCustomOAuthRequest, type CustomOAuthFetchGuardOptions } from "./ssrf-fetch.js";
import {
  CustomOAuthPkceStore,
  generatePkcePair,
  requestCustomOAuthToken,
  revokeCustomOAuthToken,
} from "./token-exchange.js";

/**
 * Built-in general custom OAuth 2.0 connection adapter.
 *
 * Trust boundaries enforced here:
 * - Endpoints, API host/prefixes, scopes, and access level come ONLY from the owner-captured
 *   Vault item (`sourceType === "user-prompt"`, never `agent-import` and never tags alone).
 * - `connections start` accepts at most an optional display `name` (never endpoints, scopes,
 *   or access) and refuses all options on reconnect. Agents cannot supply a `credentialRef`.
 * - PKCE S256 is mandatory; verifiers stay in a capped in-memory map, single-use and zeroed.
 *   After a gateway restart, the callback fails closed with `pkce_verifier_missing`.
 * - RFC 9207 `iss` callback parameter is verified when present.
 * - Single-flight token refresh writes rotated refresh tokens to Vault before releasing the
 *   new access token, shared across both `requestToken` and the Vault broker.
 * - No `accessToken` export is exposed on the adapter.
 */

const INTENT_TTL_MS = 15 * 60_000;
const PROCESSING_LEASE_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const API_MAX_REQUEST_BYTES = 256 * 1024 * 1024;
const API_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

const PRINCIPAL = { id: CUSTOM_OAUTH_ADAPTER_ID } as const;

const SAFE_ERROR_CODES = new Set([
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
  "pkce_verifier_missing",
  "issuer_mismatch",
  "token_exchange_failed",
  "token_endpoint_unreachable",
  "oauth_response_too_large",
]);

type Logger = { warn(message: string): void };

export type CustomOAuthConnectionAdapterDependencies = {
  store?: ConnectionOAuthIntentStore;
  service?: VaultService;
  deliver: ConnectionDelivery;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  lookupFn?: LookupFn;
  logger?: Logger;
  now?: () => number;
  stateToken?: () => string;
  requestTimeoutMs?: number;
  callbackUrls?: Readonly<Record<string, string>>;
  pkceStore?: CustomOAuthPkceStore;
};

type CustomOAuthClientSource = "captured-client" | "connected-bundle";

function safeErrorCode(error: unknown): string {
  const code = error instanceof Error ? error.message : "";
  return SAFE_ERROR_CODES.has(code) ? code : "connection_failed";
}

function runtimeContext(projectId?: string): VaultAuthorizationContext {
  return {
    principalType: "integration",
    principalId: CUSTOM_OAUTH_BROKER_CONSUMER,
    ...(projectId ? { projectId } : {}),
    consumer: CUSTOM_OAUTH_BROKER_CONSUMER,
    purpose: "project a short-lived custom OAuth access token",
  };
}

function customSetupContext(projectId?: string): VaultAuthorizationContext {
  const consumer = setupConsumer(PRINCIPAL);
  return {
    principalType: "integration",
    principalId: consumer,
    ...(projectId ? { projectId } : {}),
    consumer,
    purpose: "complete a custom OAuth connection",
  };
}

function stateToken(value: string): string {
  const normalized = value.trim();
  if (!/^[A-Za-z0-9_-]{32,128}$/u.test(normalized)) {
    throw new Error("Custom OAuth state is invalid");
  }
  return normalized;
}

export function isConnectedCustomOAuthItem(item: VaultStoredItem | ConnectionItemView): boolean {
  return (
    item.status === "active" &&
    itemKind(item) === "oauth-bundle" &&
    itemProvenance(item)?.provider === CUSTOM_OAUTH_ADAPTER_ID
  );
}

/**
 * Strict client provenance check:
 * - Active, permanent, never `legacy-exposed`.
 * - Explicitly refuses `agent-import` (which an agent could tag via `exec vaultImport`).
 * - Requires `provenance.sourceType === "user-prompt"` for new/retained clients (never tags alone),
 *   or `kind === "oauth-bundle"` with `provider === "custom-oauth"` for reconnect.
 */
export function assertCustomOAuthClientSource(item: VaultStoredItem): CustomOAuthClientSource {
  if (item.status !== "active") {
    throw new Error("credentialRef must reference an active Vault item.");
  }
  if (item.expiresAt !== undefined) {
    throw new Error("Save the custom OAuth client permanently before starting the connection.");
  }
  if (item.metadata.exposure === "legacy-exposed") {
    throw new Error("A model-exposed Vault item cannot be used as a custom OAuth client.");
  }
  if (item.metadata.provenance?.sourceType === "agent-import") {
    throw new Error("An agent-imported Vault item cannot be used as a custom OAuth client.");
  }
  if (item.metadata.kind === "oauth-bundle") {
    if (item.metadata.provenance?.provider !== CUSTOM_OAUTH_ADAPTER_ID) {
      throw new Error("credentialRef must reference an existing custom OAuth connection.");
    }
    return "connected-bundle";
  }
  if (item.metadata.kind !== "credential-bundle" && item.metadata.kind !== "secret-text") {
    throw new Error("credentialRef must reference an owner-captured custom OAuth client or an existing connection.");
  }
  if (
    !hasUserPromptCaptureSource(item.metadata) &&
    item.metadata.provenance?.sourceType.trim() !== CUSTOM_OAUTH_BOUND_SOURCE_TYPE
  ) {
    throw new Error(
      "credentialRef must come from owner secure capture (sourceType 'user-prompt') or custom-oauth binding.",
    );
  }
  return "captured-client";
}

function assertStartOptionsAllowed(
  options: Record<string, unknown>,
  source: CustomOAuthClientSource | "agent-handoff",
): { name?: string } {
  const keys = Object.keys(options).filter((key) => options[key] !== undefined && options[key] !== "");
  if (source === "connected-bundle") {
    if (keys.length > 0) {
      throw new Error(
        "Reconnect cannot change endpoints, scopes, access, or options. Create a new custom OAuth connection to change them.",
      );
    }
    return {};
  }
  const disallowed = keys.filter((key) => key !== "name");
  if (disallowed.length > 0) {
    throw new Error(
      `Custom OAuth endpoints, scopes, and access cannot be passed to start (${disallowed.join(", ")}). Enter them in the owner capture form on the Connections page.`,
    );
  }
  const name = options.name !== undefined && options.name !== "" ? normalizeCustomOAuthName(options.name) : undefined;
  return name ? { name } : {};
}

function customSourceId(intentId: string): string {
  return `${CUSTOM_OAUTH_ADAPTER_ID}-oauth:${intentId}`;
}

function customMetadataHasIntent(metadata: VaultItemMetadata, intentId: string): boolean {
  const expected = customSourceId(intentId);
  return (
    metadata.provenance?.sourceId === expected ||
    metadata.provenance?.sources?.some((source) => source.sourceId === expected) === true
  );
}

function connectedCustomMetadata(
  previous: VaultItemMetadata,
  intentId: string,
  config: CustomOAuthConfig,
  accountEmail?: string,
): VaultItemMetadata {
  const provenance = previous.provenance;
  const sourceId = customSourceId(intentId);
  const existingSources = provenance?.sources ?? [];
  const sources = existingSources.some((entry) => entry.sourceId === sourceId)
    ? existingSources
    : [...existingSources, { sourceType: `${CUSTOM_OAUTH_ADAPTER_ID}-oauth`, sourceId, sourceName: "Custom OAuth" }];
  return {
    ...previous,
    kind: "oauth-bundle",
    title: config.name,
    description: `Custom OAuth connection (${config.apiHost}${config.apiPathPrefixes[0] ?? "/"}, ${config.access}).`,
    tags: uniqueStrings([...previous.tags, CUSTOM_OAUTH_ADAPTER_ID, "oauth"]),
    aliases: uniqueStrings([...previous.aliases, config.name.toLowerCase(), accountEmail]),
    provenance: {
      ...provenance,
      sourceType: provenance?.sourceType ?? CUSTOM_OAUTH_BOUND_SOURCE_TYPE,
      sourceId: provenance?.sourceId ?? sourceId,
      sourceName: provenance?.sourceName ?? "Custom OAuth",
      sources,
      provider: CUSTOM_OAUTH_ADAPTER_ID,
      accountHint: accountEmail ?? provenance?.accountHint,
      consumers: uniqueStrings([...(provenance?.consumers ?? []), CUSTOM_OAUTH_BROKER_CONSUMER]),
    },
  };
}

function disconnectedCustomMetadata(previous: VaultItemMetadata, config: CustomOAuthConfig): VaultItemMetadata {
  const provenance = previous.provenance;
  const preservedSourceType =
    provenance?.sourceType?.trim() === "user-prompt" ? "user-prompt" : CUSTOM_OAUTH_BOUND_SOURCE_TYPE;
  return {
    ...previous,
    kind: "credential-bundle",
    title: `${config.name} client`,
    description: `Custom OAuth client (${config.apiHost}${config.apiPathPrefixes[0] ?? "/"}), currently disconnected.`,
    tags: uniqueStrings(previous.tags.filter((tag) => tag !== "oauth")),
    aliases: uniqueStrings([...previous.aliases, config.name.toLowerCase()]),
    provenance: provenance
      ? {
          ...provenance,
          sourceType: preservedSourceType,
          provider: undefined,
          accountHint: undefined,
          consumers: provenance.consumers?.filter((consumer) => consumer !== CUSTOM_OAUTH_BROKER_CONSUMER),
        }
      : { sourceType: CUSTOM_OAUTH_BOUND_SOURCE_TYPE },
  };
}

function buildCustomAuthorisationUrl(input: {
  config: CustomOAuthConfig;
  clientId: string;
  callbackUrl: string;
  state: string;
  codeChallenge: string;
}): string {
  const url = new URL(input.config.authorizeUrl);
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.callbackUrl);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", input.config.requestedScopes.join(" "));
  url.searchParams.set("code_challenge", input.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  for (const [key, value] of Object.entries(input.config.extraAuthorizeParams ?? {})) {
    url.searchParams.set(key, value);
  }
  url.searchParams.set("state", input.state);
  return url.toString();
}

function page(statusCode: number, title: string, body: string): ConnectionOAuthCallbackResult {
  return { statusCode, html: oauthCompletionHtml(title, body) };
}

/**
 * Binds an existing owner-captured `user-prompt` Vault client item together with the
 * owner-entered endpoints, scopes, and access level into a derived `custom-oauth-bound`
 * Vault `credential-bundle` item. Callable ONLY from the authenticated operator Connections
 * page RPC (`connections.bindCustomOAuthClient`), never from any agent tool or Arc app.
 */
export async function bindExistingVaultClientForCustomOAuth(input: {
  service: VaultService;
  sourceItemId: string;
  clientId?: string;
  config: Record<string, unknown>;
  ownerAgentId: string;
  now?: number;
}): Promise<{ credentialItemId: string; name: string }> {
  const validatedConfig = normalizeCustomOAuthConfig(input.config);
  const management = connectionOperatorContext();
  const sourceItem = await input.service.getManagedItem(management, input.sourceItemId);
  const sourceKind = assertCustomOAuthClientSource(sourceItem);
  if (sourceKind !== "captured-client" || !hasUserPromptCaptureSource(sourceItem.metadata)) {
    throw new Error("Select a saved owner-captured client secret or OAuth client JSON item.");
  }

  const setupGrant = await input.service.grantItem(management, {
    itemId: sourceItem.id,
    principalType: "integration",
    principalId: setupConsumer(PRINCIPAL),
    projectId: sourceItem.projectId,
    actions: ["use"],
    expiresAt: (input.now ?? Date.now()) + 60_000,
  });

  let sourceMaterial: Buffer | undefined;
  let boundMaterial: Buffer | undefined;
  try {
    sourceMaterial = await input.service.resolveForIntegration(customSetupContext(sourceItem.projectId), sourceItem.id);
    const pair = extractOAuthClientPair(sourceMaterial, input.clientId);
    boundMaterial = serializeCustomOAuthCapturedClient({
      clientId: pair.clientId,
      clientSecret: pair.clientSecret, // secret-scan-ok: trusted operator-bound Vault material
      config: validatedConfig,
    });
    const created = await input.service.createItem(connectionOperatorContext(sourceItem.projectId), {
      creator: { principalType: "operator", principalId: "connections-page" },
      accessMode: "operator-managed",
      metadata: {
        kind: "credential-bundle",
        title: `${validatedConfig.name} client`,
        description: `Owner-bound custom OAuth client for ${validatedConfig.apiHost}${validatedConfig.apiPathPrefixes[0] ?? "/"}.`,
        tags: [CUSTOM_OAUTH_ADAPTER_ID, "oauth-client"],
        aliases: [validatedConfig.name.toLowerCase()],
        provenance: {
          sourceType: CUSTOM_OAUTH_BOUND_SOURCE_TYPE,
          sourceId: `connections-page:${CUSTOM_OAUTH_ADAPTER_ID}:${(input.now ?? Date.now()).toString(36)}`,
          sourceName: "Custom OAuth",
        },
      },
      material: boundMaterial,
    });
    await input.service.grantItem(management, {
      itemId: created.id,
      principalType: "agent",
      principalId: input.ownerAgentId,
      projectId: created.projectId,
      actions: ["discover", "use", "manage"],
    });
    return { credentialItemId: created.id, name: validatedConfig.name };
  } finally {
    sourceMaterial?.fill(0);
    boundMaterial?.fill(0);
    await input.service.revokeGrant(management, setupGrant.id).catch(() => undefined);
  }
}

export function createCustomOAuthConnectionAdapter(
  dependencies: CustomOAuthConnectionAdapterDependencies,
): ConnectionAdapter {
  const store = dependencies.store ?? new ConnectionOAuthIntentStore();
  const timeoutMs = dependencies.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const now = () => (dependencies.now ?? Date.now)();
  const vault = async () => dependencies.service ?? (await getVaultService());
  const fetchDeps: CustomOAuthFetchGuardOptions = {
    ...(dependencies.fetch ? { fetch: dependencies.fetch } : {}),
    ...(dependencies.lookupFn ? { lookupFn: dependencies.lookupFn } : {}),
  };
  const pkceStore = dependencies.pkceStore ?? new CustomOAuthPkceStore();

  const callbackUrl = () =>
    canonicalHttpsUrl(
      dependencies.callbackUrls?.[CUSTOM_OAUTH_ADAPTER_ID] ??
        resolveConnectionCallbackUrl(CUSTOM_OAUTH_ADAPTER_ID, dependencies.env),
      "Custom OAuth callback URL",
    );

  const projector = new CustomOAuthAccessTokenProjector({
    fetchDeps,
    now,
    requestTimeoutMs: timeoutMs,
    logger: dependencies.logger,
    writeBack: async ({ itemId, material }) => {
      const service = await vault();
      const item = await service.getManagedItem(connectionOperatorContext(), itemId);
      if (!isConnectedCustomOAuthItem(item)) {
        throw new Error("Custom OAuth connection is no longer active.");
      }
      await service.replaceItem(connectionOperatorContext(item.projectId), item.id, {
        metadata: item.metadata,
        material,
      });
    },
  });

  // Single-flight broker registration shared with `requestToken`.
  registerCustomOAuthBroker(async ({ itemId, material }) => {
    const projected = await projector.project({
      itemId,
      load: async () => Buffer.from(material),
    });
    return Buffer.from(projected.accessToken, "utf8");
  });

  async function loadConnectedBundle(item: ConnectionItemView): Promise<CustomOAuthBundle> {
    const service = await vault();
    const material = await service.resolveForIntegration(runtimeContext(item.projectId), item.id);
    try {
      return parseCustomOAuthBundle(material);
    } finally {
      material.fill(0);
    }
  }

  async function deliverStatus(intent: ConnectionOAuthIntent, status: "connected" | "failed"): Promise<void> {
    const label = typeof intent.options.name === "string" && intent.options.name ? intent.options.name : "Custom OAuth";
    try {
      await dependencies.deliver({
        sessionKey: intent.sessionKey,
        idempotencyKey: `${CUSTOM_OAUTH_ADAPTER_ID}:${intent.id}:${status}`,
        input: {
          kind: "system",
          type: "connection-status",
          text:
            status === "connected"
              ? intent.accountHint
                ? `${label} connected as ${intent.accountHint}`
                : `${label} connected`
              : `${label} connection was not completed. Start again from the Connections page.`,
          severity: status === "connected" ? "info" : "error",
          rollupKey: `connection:${CUSTOM_OAUTH_ADAPTER_ID}`,
          data: {
            adapter: CUSTOM_OAUTH_ADAPTER_ID,
            provider: label,
            status,
            ...(status === "connected" ? { connectionRef: connectionRef(PRINCIPAL, intent.credentialItemId) } : {}),
            ...(intent.accountHint ? { accountEmail: intent.accountHint } : {}),
            ...(status === "failed" && intent.errorCode ? { errorCode: intent.errorCode } : {}),
          },
        },
        ...(intent.origin ? { origin: intent.origin } : {}),
      });
    } catch (error) {
      dependencies.logger?.warn(
        `[connections:${CUSTOM_OAUTH_ADAPTER_ID}] status delivery failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async function finishIntent(
    intent: ConnectionOAuthIntent,
    service: VaultService,
    status: "complete" | "failed" | "expired",
    detail: { errorCode?: string; accountHint?: string } = {},
  ): Promise<void> {
    pkceStore.delete(intent.id);
    const terminal = store.finish(intent, {
      status,
      now: now(),
      accountHint: detail.accountHint,
      errorCode: detail.errorCode,
    });
    if (terminal.setupGrantId) {
      await service
        .revokeGrant(connectionOperatorContext(terminal.projectId), terminal.setupGrantId)
        .catch(() => undefined);
    }
    await deliverStatus(terminal, status === "complete" ? "connected" : "failed");
  }

  async function recoverStoredConnection(
    service: VaultService,
    intent: ConnectionOAuthIntent,
  ): Promise<{ accountHint?: string } | undefined> {
    const item = await service.getManagedItem(connectionOperatorContext(intent.projectId), intent.credentialItemId);
    if (!isConnectedCustomOAuthItem(item) || !customMetadataHasIntent(item.metadata, intent.id)) {
      return undefined;
    }
    await ensureRuntimeGrant(PRINCIPAL, service, connectionOperatorContext(item.projectId), item);
    return { accountHint: optionalEmail(item.metadata.provenance?.accountHint) };
  }

  async function startWithoutCredential(input: {
    options: Record<string, unknown>;
    caller: ConnectionCallerContext;
  }): Promise<Record<string, unknown>> {
    if (input.caller.sessionKey === CONNECTIONS_PAGE_SESSION) {
      throw new Error("A Vault client reference captured on the Connections page is required.");
    }
    assertStartOptionsAllowed(input.options, "agent-handoff");
    return {
      status: "owner_confirmation_required",
      connectPage: `${CONNECTIONS_PAGE_PATH}?connect=${CUSTOM_OAUTH_ADAPTER_ID}`,
      connectCard: connectCard(CUSTOM_OAUTH_CONNECTION_MANIFEST),
      message:
        "Custom OAuth endpoints, scopes, access level, and client credentials must be entered and confirmed by the owner on the Connections page.",
    };
  }

  async function start(input: {
    credentialRef: VaultRef;
    options: Record<string, unknown>;
    caller: ConnectionCallerContext;
  }): Promise<Record<string, unknown>> {
    const isPageCaller = input.caller.sessionKey === CONNECTIONS_PAGE_SESSION;
    if (!isPageCaller) {
      // Agents can never choose a Vault client ID or supply endpoints/scopes/access.
      assertStartOptionsAllowed(input.options, "agent-handoff");
      throw new Error(
        "An agent cannot select a Vault client for custom OAuth. Send the owner to the Connections page to enter the endpoints and choose or capture the client.",
      );
    }

    const sessionKey = callerSession(input.caller);
    const redirectUri = callbackUrl();
    const currentNow = now();
    const expiresAt = currentNow + INTENT_TTL_MS;
    const ref = parseVaultRef(input.credentialRef);
    const service = await vault();
    const authorised = await requireVaultUse(service, input.caller, ref.id);
    const management = connectionOperatorContext(authorised.projectId);
    const item = await service.getManagedItem(management, authorised.id);
    const source = assertCustomOAuthClientSource(item);
    const allowedOptions = assertStartOptionsAllowed(input.options, source);

    const setupGrant = await service.grantItem(management, {
      itemId: item.id,
      principalType: "integration",
      principalId: setupConsumer(PRINCIPAL),
      projectId: item.projectId,
      actions: ["use"],
      expiresAt,
    });

    let material: Buffer | undefined;
    let state: string | undefined;
    try {
      material = await service.resolveForIntegration(customSetupContext(item.projectId), item.id);
      let clientId: string;
      let config: CustomOAuthConfig;
      if (source === "connected-bundle") {
        const bundle = parseCustomOAuthBundle(material);
        clientId = bundle.clientId;
        config = {
          name: bundle.name,
          authorizeUrl: bundle.authorizeUrl,
          tokenUrl: bundle.tokenUrl,
          tokenHost: bundle.tokenHost,
          ...(bundle.revocationUrl && bundle.revocationHost
            ? { revocationUrl: bundle.revocationUrl, revocationHost: bundle.revocationHost }
            : {}),
          ...(bundle.issuer ? { issuer: bundle.issuer } : {}),
          requestedScopes: bundle.requestedScopes,
          apiHost: bundle.apiHost,
          apiPathPrefixes: bundle.apiPathPrefixes,
          access: bundle.access,
          clientAuthMethod: bundle.clientAuthMethod,
          ...(bundle.extraAuthorizeParams ? { extraAuthorizeParams: bundle.extraAuthorizeParams } : {}),
        };
      } else {
        const captured = parseCustomOAuthCapturedClient(material);
        clientId = captured.clientId;
        config = allowedOptions.name ? { ...captured.config, name: allowedOptions.name } : captured.config;
      }

      const pkce = generatePkcePair();
      state = stateToken((dependencies.stateToken ?? newOAuthState)());
      pkceStore.set(state, pkce.codeVerifier, expiresAt, currentNow);
      store.prune(currentNow);
      store.create({
        id: state,
        adapter: CUSTOM_OAUTH_ADAPTER_ID,
        sessionKey,
        agentId: optionalText(input.caller.agentId, 200),
        projectId: optionalText(input.caller.projectId, 200),
        origin: normalizeConnectionOrigin(input.caller.origin),
        credentialItemId: item.id,
        setupGrantId: setupGrant.id,
        // Non-secret display/routing metadata only; endpoints and secrets remain authoritative in Vault.
        options: {
          name: config.name,
          apiHost: config.apiHost,
          apiPathPrefix: config.apiPathPrefixes[0] ?? "/",
          access: config.access,
          tokenHost: config.tokenHost,
          ...(config.revocationHost ? { revocationHost: config.revocationHost } : {}),
        },
        scopes: [...config.requestedScopes],
        callbackUrl: redirectUri,
        status: "pending",
        expiresAt,
        createdAt: currentNow,
        updatedAt: currentNow,
      });

      return {
        connectionId: state,
        authorizationUrl: buildCustomAuthorisationUrl({
          config,
          clientId,
          callbackUrl: redirectUri,
          state,
          codeChallenge: pkce.codeChallenge,
        }),
        expiresAt,
        callbackUrl: redirectUri,
        scopes: [...config.requestedScopes],
        summary: {
          name: config.name,
          authorizeUrl: config.authorizeUrl,
          tokenUrl: config.tokenUrl,
          tokenHost: config.tokenHost,
          ...(config.revocationUrl ? { revocationUrl: config.revocationUrl } : {}),
          ...(config.revocationHost ? { revocationHost: config.revocationHost } : {}),
          apiHost: config.apiHost,
          apiPathPrefixes: [...config.apiPathPrefixes],
          access: config.access,
          requestedScopes: [...config.requestedScopes],
          clientAuthMethod: config.clientAuthMethod,
        },
      };
    } catch (error) {
      if (state) {
        pkceStore.delete(state);
      }
      await service.revokeGrant(management, setupGrant.id).catch(() => undefined);
      throw error;
    } finally {
      material?.fill(0);
    }
  }

  async function completeCallback(
    service: VaultService,
    intent: ConnectionOAuthIntent,
    code: string,
    codeVerifier: string,
    callbackIss?: string,
  ): Promise<string | undefined> {
    const item = await service.getManagedItem(connectionOperatorContext(intent.projectId), intent.credentialItemId);
    const management = connectionOperatorContext(item.projectId);
    const source = assertCustomOAuthClientSource(item);

    let material: Buffer | undefined;
    let clientId: string;
    let clientSecret: string; // secret-scan-ok: trusted in-memory Vault material
    let config: CustomOAuthConfig;
    try {
      material = await service.resolveForIntegration(customSetupContext(item.projectId), item.id);
      if (source === "connected-bundle") {
        const existingBundle = parseCustomOAuthBundle(material);
        clientId = existingBundle.clientId;
        clientSecret = existingBundle.clientSecret; // secret-scan-ok: trusted Vault material
        config = {
          name: existingBundle.name,
          authorizeUrl: existingBundle.authorizeUrl,
          tokenUrl: existingBundle.tokenUrl,
          tokenHost: existingBundle.tokenHost,
          ...(existingBundle.revocationUrl && existingBundle.revocationHost
            ? { revocationUrl: existingBundle.revocationUrl, revocationHost: existingBundle.revocationHost }
            : {}),
          ...(existingBundle.issuer ? { issuer: existingBundle.issuer } : {}),
          requestedScopes: existingBundle.requestedScopes,
          apiHost: existingBundle.apiHost,
          apiPathPrefixes: existingBundle.apiPathPrefixes,
          access: existingBundle.access,
          clientAuthMethod: existingBundle.clientAuthMethod,
          ...(existingBundle.extraAuthorizeParams ? { extraAuthorizeParams: existingBundle.extraAuthorizeParams } : {}),
        };
      } else {
        const captured = parseCustomOAuthCapturedClient(material);
        clientId = captured.clientId;
        clientSecret = captured.clientSecret; // secret-scan-ok: trusted Vault material
        const intentName =
          typeof intent.options.name === "string" && intent.options.name.trim()
            ? normalizeCustomOAuthName(intent.options.name)
            : captured.config.name;
        config = { ...captured.config, name: intentName };
      }
    } finally {
      material?.fill(0);
    }

    // RFC 9207: when the authorization server returns `iss`, verify it literally before exchanging the code.
    if (callbackIss !== undefined) {
      const expectedIssuer = expectedCustomOAuthIssuer(config);
      if (callbackIss !== expectedIssuer) {
        throw new Error("issuer_mismatch");
      }
    }

    const token = await requestCustomOAuthToken({
      deps: fetchDeps,
      timeoutMs,
      tokenUrl: config.tokenUrl,
      tokenHost: config.tokenHost,
      clientId,
      clientSecret,
      clientAuthMethod: config.clientAuthMethod,
      grant: {
        type: "authorization_code",
        code,
        redirectUri: intent.callbackUrl,
        codeVerifier,
      },
    });

    if (!token.refreshToken) {
      throw new Error("missing_refresh_token");
    }
    // RFC 6749 §3.3: compare scopes literally when the provider reports them, preserving URL scopes such as Google's.
    if (token.scopes) {
      const heldScopes = new Set(token.scopes);
      if (config.requestedScopes.some((scope) => !heldScopes.has(scope))) {
        throw new Error("missing_scopes");
      }
    }

    const accountEmail = token.accountEmail;
    const bundle = serializeCustomOAuthBundle({
      ...config,
      clientId,
      clientSecret, // secret-scan-ok: trusted Vault material
      refreshToken: token.refreshToken, // secret-scan-ok: durable OAuth material
      ...(token.scopes ? { grantedScopes: token.scopes } : {}),
      ...(accountEmail ? { accountEmail } : {}),
    });

    let connected: VaultStoredItem;
    try {
      connected = await service.replaceItem(management, item.id, {
        metadata: connectedCustomMetadata(item.metadata, intent.id, config, accountEmail),
        material: bundle,
      });
    } finally {
      bundle.fill(0);
    }
    await ensureRuntimeGrant(PRINCIPAL, service, management, connected);
    return accountEmail;
  }

  async function oauthCallback(callback: ConnectionOAuthCallbackInput): Promise<ConnectionOAuthCallbackResult> {
    let state: string;
    try {
      state = stateToken(callback.state ?? "");
    } catch {
      return page(
        400,
        "Invalid connection link",
        "This Custom OAuth connection link is invalid. You can close this tab.",
      );
    }
    const currentNow = now();
    const service = await vault();
    const existing = store.get(CUSTOM_OAUTH_ADAPTER_ID, state);
    if (!existing) {
      return page(
        404,
        "Connection not found",
        "This Custom OAuth connection has expired or does not exist. You can close this tab.",
      );
    }
    const label =
      typeof existing.options.name === "string" && existing.options.name ? existing.options.name : "Custom OAuth";
    const connectedPage = page(
      200,
      `${label} connected`,
      "The connection is ready in Arc. You can close this tab and return to Arc.",
    );
    const notCompletedPage = page(
      200,
      "Connection not completed",
      `Return to Arc and start ${label} again on the Connections page.`,
    );

    if (existing.status === "complete") {
      await deliverStatus(existing, "connected");
      return connectedPage;
    }
    if (existing.status === "failed" || existing.status === "expired") {
      await deliverStatus(existing, "failed");
      return notCompletedPage;
    }
    if (existing.expiresAt <= currentNow) {
      await finishIntent(existing, service, "expired", { errorCode: "expired" });
      return page(200, "Connection link expired", `Return to Arc and start ${label} again on the Connections page.`);
    }

    const intent = store.claim(CUSTOM_OAUTH_ADAPTER_ID, state, currentNow, PROCESSING_LEASE_MS);
    if (!intent) {
      return page(
        409,
        "Connection is being completed",
        "Arc is already processing this response. Wait a moment, then return to Arc.",
      );
    }

    if (callback.error) {
      // Never read or forward callback error_description.
      await finishIntent(intent, service, "failed", {
        errorCode: callback.error === "access_denied" ? "access_denied" : "oauth_denied",
      });
      return page(
        200,
        "Connection not completed",
        `${label} access was not granted. You can close this tab and return to Arc.`,
      );
    }

    const code = optionalText(callback.code, 8 * 1_024);
    if (!code) {
      await finishIntent(intent, service, "failed", { errorCode: "missing_code" });
      return page(
        400,
        "Connection not completed",
        `${label} did not return an authorization code. Close this tab and start again from Arc.`,
      );
    }

    const codeVerifier = pkceStore.take(intent.id, currentNow);
    if (!codeVerifier) {
      // Gateway restarted mid-flow or PKCE verifier already consumed/expired: fail closed, never exchange without verifier.
      await finishIntent(intent, service, "failed", { errorCode: "pkce_verifier_missing" });
      return page(
        200,
        "Start again from Arc",
        "Arc restarted or this sign-in session expired before completion. Close this tab and start again on the Connections page.",
      );
    }

    try {
      const recovered = await recoverStoredConnection(service, intent);
      const accountHint = recovered
        ? recovered.accountHint
        : await completeCallback(service, intent, code, codeVerifier, callback.iss);
      await finishIntent(intent, service, "complete", { accountHint });
      return connectedPage;
    } catch (error) {
      try {
        const recovered = await recoverStoredConnection(service, intent);
        if (recovered) {
          await finishIntent(intent, service, "complete", { accountHint: recovered.accountHint });
          return connectedPage;
        }
      } catch {
        // Continue to bounded failure response.
      }
      const errorCode = safeErrorCode(error);
      dependencies.logger?.warn(`[connections:${CUSTOM_OAUTH_ADAPTER_ID}] OAuth callback failed: ${errorCode}`);
      await finishIntent(intent, service, "failed", { errorCode });
      if (errorCode === "missing_scopes") {
        return page(
          200,
          "Permissions missing",
          `${label} did not grant every requested scope: ${intent.scopes.join(", ")}. Check your app settings and start again from Arc.`,
        );
      }
      if (errorCode === "missing_refresh_token") {
        return page(
          200,
          "Offline refresh not granted",
          `${label} did not return a refresh token. Ensure offline access is requested (for Google, add access_type=offline&prompt=consent) and start again from Arc.`,
        );
      }
      if (errorCode === "issuer_mismatch") {
        return page(
          400,
          "Issuer mismatch",
          `The provider's issuer did not match ${label}'s configured authorization server. Close this tab and check your settings.`,
        );
      }
      return notCompletedPage;
    }
  }

  async function status(input: {
    connectionId?: string;
    credentialRef?: VaultRef;
    caller: ConnectionCallerContext;
  }): Promise<Record<string, unknown>> {
    if (input.connectionId) {
      let id: string;
      try {
        id = stateToken(input.connectionId);
      } catch {
        return { status: "not_found" };
      }
      const intent = store.get(CUSTOM_OAUTH_ADAPTER_ID, id);
      if (!intent || !connectionVisibleToProject(intent.projectId, optionalText(input.caller.projectId, 200))) {
        return { status: "not_found" };
      }
      return {
        status: intent.status,
        connectionId: intent.id,
        ...(intent.status === "complete" ? { connectionRef: connectionRef(PRINCIPAL, intent.credentialItemId) } : {}),
        ...(intent.accountHint ? { accountEmail: intent.accountHint } : {}),
        ...(intent.errorCode ? { errorCode: intent.errorCode } : {}),
      };
    }
    if (!input.credentialRef) {
      throw new Error("connectionId or credentialRef is required");
    }
    const ref = parseVaultRef(input.credentialRef);
    const service = await vault();
    const item = await requireVaultUse(service, input.caller, ref.id);
    const connected = isConnectedCustomOAuthItem(item);
    if (!connected) {
      return { status: "not_connected", credentialRef: ref };
    }
    let summary: Record<string, unknown> = {};
    try {
      const bundle = await loadConnectedBundle(item);
      summary = {
        displayName: bundle.name,
        apiTarget: `${bundle.apiHost}${bundle.apiPathPrefixes[0] ?? "/"}`,
        access: bundle.access,
        scopes: bundle.grantedScopes ?? bundle.requestedScopes,
        revocationConfigured: Boolean(bundle.revocationUrl),
      };
    } catch {
      // Diagnostic status remains available even if bundle summary cannot be read.
    }
    const accountHint = optionalEmail(itemProvenance(item)?.accountHint);
    return {
      status: "connected",
      credentialRef: ref,
      connectionRef: connectionRef(PRINCIPAL, item.id),
      ...(accountHint ? { accountEmail: accountHint } : {}),
      ...summary,
    };
  }

  async function disconnect(input: {
    credentialRef: VaultRef;
    caller: ConnectionCallerContext;
  }): Promise<Record<string, unknown>> {
    const ref = parseVaultRef(input.credentialRef);
    const service = await vault();
    const item = await service.getManagedItem(callerVaultContext(input.caller), ref.id);
    const management = connectionOperatorContext(item.projectId);
    if (!isConnectedCustomOAuthItem(item)) {
      return { status: "not_connected", credentialRef: ref };
    }
    projector.evict(item.id);
    const setupGrant = await service.grantItem(management, {
      itemId: item.id,
      principalType: "integration",
      principalId: setupConsumer(PRINCIPAL),
      projectId: item.projectId,
      actions: ["use"],
      expiresAt: now() + 60_000,
    });
    let material: Buffer | undefined;
    let clientMaterial: Buffer | undefined;
    try {
      material = await service.resolveForIntegration(customSetupContext(item.projectId), item.id);
      const bundle = parseCustomOAuthBundle(material);
      let remoteRevocation: "revoked" | "failed" | "unsupported" = "unsupported";
      if (bundle.revocationUrl && bundle.revocationHost) {
        remoteRevocation = await revokeCustomOAuthToken({
          deps: fetchDeps,
          timeoutMs,
          revocationUrl: bundle.revocationUrl,
          revocationHost: bundle.revocationHost,
          clientId: bundle.clientId,
          clientSecret: bundle.clientSecret, // secret-scan-ok: trusted revocation request
          clientAuthMethod: bundle.clientAuthMethod,
          refreshToken: bundle.refreshToken, // secret-scan-ok: trusted revocation request
        });
      }
      const retainedConfig: CustomOAuthConfig = {
        name: bundle.name,
        authorizeUrl: bundle.authorizeUrl,
        tokenUrl: bundle.tokenUrl,
        tokenHost: bundle.tokenHost,
        ...(bundle.revocationUrl && bundle.revocationHost
          ? { revocationUrl: bundle.revocationUrl, revocationHost: bundle.revocationHost }
          : {}),
        ...(bundle.issuer ? { issuer: bundle.issuer } : {}),
        requestedScopes: bundle.requestedScopes,
        apiHost: bundle.apiHost,
        apiPathPrefixes: bundle.apiPathPrefixes,
        access: bundle.access,
        clientAuthMethod: bundle.clientAuthMethod,
        ...(bundle.extraAuthorizeParams ? { extraAuthorizeParams: bundle.extraAuthorizeParams } : {}),
      };
      clientMaterial = serializeCustomOAuthCapturedClient({
        clientId: bundle.clientId,
        clientSecret: bundle.clientSecret, // secret-scan-ok: retained tenant client
        config: retainedConfig,
      });
      await service.replaceItem(management, item.id, {
        metadata: disconnectedCustomMetadata(item.metadata, retainedConfig),
        material: clientMaterial,
      });
      await revokeIntegrationGrants(PRINCIPAL, service, management, item.id);
      projector.evict(item.id);
      return { status: "disconnected", credentialRef: ref, remoteRevocation };
    } finally {
      material?.fill(0);
      clientMaterial?.fill(0);
      await service.revokeGrant(management, setupGrant.id).catch(() => undefined);
    }
  }

  function validateCustomOAuthItemUse(input: {
    capability: string;
    access?: string;
  }): "readonly" | "readwrite" | undefined {
    const capability = input.capability.trim().toLowerCase();
    if (capability !== "api") {
      throw new ConnectionFailure(
        "missing_capability",
        "Custom OAuth connections expose only the 'api' capability.",
        CUSTOM_OAUTH_ADAPTER_ID,
      );
    }
    const requestedAccess = input.access?.trim().toLowerCase();
    if (requestedAccess && requestedAccess !== "readonly" && requestedAccess !== "readwrite") {
      throw new ConnectionFailure(
        "invalid_request",
        "access must be 'readonly' or 'readwrite'.",
        CUSTOM_OAUTH_ADAPTER_ID,
      );
    }
    return requestedAccess === "readonly" || requestedAccess === "readwrite" ? requestedAccess : undefined;
  }

  async function useForItem(input: {
    item: ConnectionItemView;
    capability: string;
    access?: string;
    transport?: "structured" | "proxy";
  }): Promise<ConnectionUseSpec> {
    const requestedAccess = validateCustomOAuthItemUse(input);
    const bundle = await loadConnectedBundle(input.item);
    if (requestedAccess === "readwrite" && bundle.access === "readonly") {
      throw new ConnectionFailure(
        "missing_capability",
        `${bundle.name} is read-only (GET/HEAD). A request cannot raise its access level.`,
        CUSTOM_OAUTH_ADAPTER_ID,
      );
    }
    const effectiveAccess = requestedAccess === "readonly" ? "readonly" : bundle.access;
    const transport = input.transport ?? "proxy";
    return {
      consumer: CUSTOM_OAUTH_BROKER_CONSUMER,
      purpose: `use the ${bundle.name} API through a connected custom OAuth account`,
      policy: {
        protocol: "http",
        transport,
        scheme: "https",
        host: bundle.apiHost,
        port: 443,
        methods: [...allowedMethodsForAccess(effectiveAccess)],
        pathPrefixes: [...bundle.apiPathPrefixes],
        injection: { type: "bearer" },
        envAliases: transport === "proxy" ? [CUSTOM_OAUTH_TOKEN_ENV_ALIAS] : [],
        allowPrivateNetwork: false,
        allowSameOriginRedirects: false,
        maxRequestBytes: API_MAX_REQUEST_BYTES,
        maxResponseBytes: API_MAX_RESPONSE_BYTES,
        responseMode: "full",
      },
      limits: { maxConcurrentRequests: CUSTOM_OAUTH_CONNECTION_MANIFEST.defaults.maxConcurrentRequests },
    };
  }

  async function describeAccount(input: {
    item: ConnectionItemView;
  }): Promise<
    Partial<Pick<ConnectionAccount, "displayName" | "apiTarget" | "access" | "scopes" | "revocationConfigured">>
  > {
    try {
      const bundle = await loadConnectedBundle(input.item);
      return {
        displayName: bundle.name,
        apiTarget: `${bundle.apiHost}${bundle.apiPathPrefixes[0] ?? "/"}`,
        access: bundle.access,
        scopes: [...(bundle.grantedScopes ?? bundle.requestedScopes)],
        revocationConfigured: Boolean(bundle.revocationUrl),
      };
    } catch {
      return {};
    }
  }

  // Note: intentionally returns plain ConnectionAdapter with NO raw `accessToken` export.
  return {
    id: CUSTOM_OAUTH_ADAPTER_ID,
    manifest: CUSTOM_OAUTH_CONNECTION_MANIFEST,
    requirements: async (options) => {
      const cb = callbackUrl();
      const hasAnyOption = Object.values(options).some(
        (value) => value !== undefined && value !== null && value !== "",
      );
      const normalized = hasAnyOption ? normalizeCustomOAuthConfig(options) : undefined;
      return {
        callbackUrl: cb,
        guide: buildCustomOAuthSetupGuide(cb),
        ...(normalized ? { normalized } : {}),
        notes: [
          "PKCE (S256) is always enabled.",
          "Register the exact callback URL above in your provider's OAuth client settings.",
          "Endpoints, scopes, and read-only vs read-write access are locked into the Vault item when you save.",
        ],
      };
    },
    start,
    startWithoutCredential,
    status,
    disconnect,
    acceptsConnectionItem: (item) => isConnectedCustomOAuthItem(item),
    use: ({ capability }) => {
      if (capability.trim().toLowerCase() !== "api") {
        throw new ConnectionFailure(
          "missing_capability",
          "Custom OAuth connections expose only the 'api' capability.",
          CUSTOM_OAUTH_ADAPTER_ID,
        );
      }
      // Static fallback only used by capability enumeration; real uses always resolve via `useForItem`.
      throw new ConnectionFailure(
        "invalid_request",
        "Custom OAuth use requires a specific connected item.",
        CUSTOM_OAUTH_ADAPTER_ID,
      );
    },
    validateItemUse: (input) => {
      validateCustomOAuthItemUse(input);
    },
    useForItem,
    describeAccount,
    requestToken: async ({ item }) => {
      const service = await vault();
      const projected = await projector.project({
        itemId: item.id,
        load: async () => await service.resolveForIntegration(runtimeContext(item.projectId), item.id),
      });
      return projected.accessToken;
    },
    requestFetch: async (url, init, timeout) =>
      await guardedCustomOAuthRequest({
        url,
        init,
        timeoutMs: timeout,
        deps: fetchDeps,
      }),
    strictRequestPath: true,
    checkUsable: async ({ item }) => {
      try {
        const service = await vault();
        await projector.project({
          itemId: item.id,
          load: async () => await service.resolveForIntegration(runtimeContext(item.projectId), item.id),
        });
      } catch (error) {
        if (error instanceof ConnectionFailure) {
          throw error;
        }
      }
    },
    oauthCallback,
  };
}
