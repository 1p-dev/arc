import { readConfiguredPublicUrl } from "../gateway/public-url.js";
import { withTimeout } from "../infra/timeout.js";
import { getVaultService } from "../vault/runtime.js";
import { VaultAccessDeniedError, type VaultSearchResult, type VaultService } from "../vault/service.js";
import type { VaultAuthorizationContext, VaultItemMetadata, VaultRef, VaultStoredItem } from "../vault/types.js";
import {
  connectionOperatorContext,
  newOAuthState,
  normalizeConnectionOrigin,
  optionalText,
  parseVaultRef,
  uniqueStrings,
} from "./google-workspace-config.js";
import { fetchBoundedText, oauthCompletionHtml } from "./oauth-utils.js";
import {
  PLAYER_ONE_TEST_SERVICE_ADAPTER_ID,
  PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER,
  parsePlayerOneTestServiceOAuthBundle,
  resolvePlayerOneTestServiceReceiverUrl,
  serializePlayerOneTestServiceOAuthBundle,
} from "./player-one-test-service-oauth.js";
import { connectionVisibleToProject } from "./project-visibility.js";
import { ConnectionOAuthIntentStore } from "./store.js";
import type {
  ConnectionAccess,
  ConnectionAdapter,
  ConnectionCallerContext,
  ConnectionDelivery,
  ConnectionItemView,
  ConnectionManifest,
  ConnectionOAuthCallbackInput,
  ConnectionOAuthCallbackResult,
  ConnectionOAuthIntent,
  ConnectionUseSpec,
} from "./types.js";

const SETUP_CONSUMER = "player-one-test-service-setup";
const CALLBACK_PATH = `/oauth/${PLAYER_ONE_TEST_SERVICE_ADAPTER_ID}/callback`;
const INTENT_TTL_MS = 15 * 60_000;
const PROCESSING_LEASE_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;

type Logger = { warn(message: string): void };

type PlayerOneTestServiceOptions = {
  access: "readonly" | "readwrite";
};

export type PlayerOneTestServiceConnectionAdapterDependencies = {
  store?: ConnectionOAuthIntentStore;
  service?: VaultService;
  deliver: ConnectionDelivery;
  testCallbackUrl?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  logger?: Logger;
  now?: () => number;
  stateToken?: () => string;
  requestTimeoutMs?: number;
};

export const PLAYER_ONE_TEST_SERVICE_CONNECTION_MANIFEST: ConnectionManifest = {
  id: PLAYER_ONE_TEST_SERVICE_ADAPTER_ID,
  label: "Player One OAuth test service",
  description: "A deterministic private service used only by Player One's live connection and Flowdown tests.",
  auth: { kind: "oauth2", bringYourOwnClient: true },
  setup: {
    steps: [
      {
        id: "options",
        stage: "options",
        form: {
          title: "Connect the Player One OAuth test service",
          description: "Choose the least access the disposable test app needs.",
          fields: [
            {
              type: "choice",
              id: "access",
              label: "Access level",
              required: true,
              default: "readonly",
              options: [
                { value: "readonly", label: "Read only" },
                { value: "readwrite", label: "Read and write" },
              ],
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
          title: "Add the disposable OAuth client",
          description: "The client JSON goes directly to this tenant's encrypted Vault and is not shown to the agent.",
          fields: [
            {
              type: "secret",
              id: "credentialRef",
              label: "Test OAuth client JSON",
              required: true,
              disablePasswordManager: true,
              persist: {
                name: "player-one-test-service-client",
                label: "Save securely for this test",
                default: true,
                title: "Player One OAuth test client",
                description: "Disposable client for the isolated live connection test.",
                kind: "credential-bundle",
                tags: ["player-one-test-service", "oauth-client", "test-only"],
                aliases: ["player one oauth test client"],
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
      id: "scheduler",
      label: "Test scheduler",
      description: "Read or write disposable scheduling data through the protected test API.",
      access: ["readonly", "readwrite"],
    },
  ],
  defaults: { access: "readonly", maxConcurrentRequests: 1 },
};

function receiverUrl(env: NodeJS.ProcessEnv): URL {
  const receiver = resolvePlayerOneTestServiceReceiverUrl(env);
  if (!receiver) {
    throw new Error("the isolated OAuth test service is disabled");
  }
  return receiver;
}

function callbackUrl(deps: PlayerOneTestServiceConnectionAdapterDependencies): string {
  if (deps.testCallbackUrl) {
    return validateCallbackUrl(deps.testCallbackUrl);
  }
  const env = deps.env ?? process.env;
  const raw =
    env.PLAYER_ONE_GATEWAY_PUBLIC_URL?.trim() ||
    env.PLAYER_ONE_PUBLIC_URL?.trim() ||
    readConfiguredPublicUrl() ||
    env.PLAYER_ONE_GATEWAY_LISTEN_URL?.trim();
  if (!raw) {
    throw new Error("This Player One instance has no public gateway URL for OAuth callbacks");
  }
  return validateCallbackUrl(new URL(CALLBACK_PATH, `${raw.replace(/\/+$/u, "")}/`).toString());
}

function validateCallbackUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("test service callback URL is invalid");
  }
  if (
    parsed.protocol !== "https:" ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== CALLBACK_PATH
  ) {
    throw new Error("test service callback URL is invalid");
  }
  return parsed.toString();
}

function normalizeOptions(input: Record<string, unknown>): PlayerOneTestServiceOptions {
  const access = input.access ?? "readonly";
  if (access !== "readonly" && access !== "readwrite") {
    throw new Error("test service access must be readonly or readwrite");
  }
  return { access };
}

function scopesFor(options: PlayerOneTestServiceOptions): string[] {
  return [options.access === "readonly" ? "scheduler.read" : "scheduler.write"];
}

function stateToken(value: string): string {
  const normalized = value.trim();
  if (!/^[A-Za-z0-9_-]{32,128}$/u.test(normalized)) {
    throw new Error("test service OAuth state is invalid");
  }
  return normalized;
}

function secretText(value: unknown, label: string): string {
  // oxlint-disable-next-line no-control-regex -- a NUL or newline in a credential is what this rejects.
  if (typeof value !== "string" || !value.trim() || value.length > 32 * 1_024 || /[\0\r\n]/u.test(value)) {
    throw new Error(`test service ${label} is invalid`);
  }
  return value.trim();
}

function parseClientMaterial(material: Uint8Array): {
  clientId: string;
  clientSecret: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(material).toString("utf8")) as unknown;
  } catch {
    throw new Error("test service OAuth client JSON is invalid");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("test service OAuth client JSON is invalid");
  }
  const record = parsed as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== "clientId" && key !== "clientSecret")) {
    throw new Error("test service OAuth client JSON is invalid");
  }
  return {
    clientId: secretText(record.clientId, "client ID"),
    clientSecret: secretText(record.clientSecret, "client secret"), // secret-scan-ok: runtime Vault value
  };
}

function serializeClientMaterial(input: { clientId: string; clientSecret: string }): Buffer {
  return Buffer.from(
    JSON.stringify({
      clientId: secretText(input.clientId, "client ID"),
      clientSecret: secretText(input.clientSecret, "client secret"), // secret-scan-ok: runtime form value
    }),
    "utf8",
  );
}

function callerSession(caller: ConnectionCallerContext): string {
  const sessionKey = optionalText(caller.sessionKey, 2_048);
  if (!sessionKey) {
    throw new Error("a current chat session is required to start OAuth");
  }
  return sessionKey;
}

function callerVaultContext(caller: ConnectionCallerContext): VaultAuthorizationContext {
  const agentId = optionalText(caller.agentId, 200);
  if (!agentId) {
    throw new Error("a current agent is required to manage connections");
  }
  return {
    principalType: "agent",
    principalId: agentId,
    agentId,
    projectId: optionalText(caller.projectId, 200),
    sessionKey: callerSession(caller),
    consumer: "connections",
    purpose: "manage a tenant-owned external connection",
    mainAgent: agentId === "main",
    sandboxed: false,
    passthrough: false,
  };
}

function setupContext(projectId?: string): VaultAuthorizationContext {
  return {
    principalType: "integration",
    principalId: SETUP_CONSUMER,
    projectId,
    consumer: SETUP_CONSUMER,
    purpose: "complete the isolated OAuth connection test",
  };
}

function runtimeContext(projectId?: string): VaultAuthorizationContext {
  return {
    principalType: "integration",
    principalId: PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER,
    projectId,
    consumer: PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER,
    purpose: "use the isolated OAuth connection test service",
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

function connectionRef(id: string) {
  return {
    source: "connection" as const,
    provider: "player-one" as const,
    adapter: PLAYER_ONE_TEST_SERVICE_ADAPTER_ID,
    id,
  };
}

function sourceId(intentId: string): string {
  return `${PLAYER_ONE_TEST_SERVICE_ADAPTER_ID}-oauth:${intentId}`;
}

function connectedMetadata(previous: VaultItemMetadata, intentId: string): VaultItemMetadata {
  const provenance = previous.provenance;
  const sources = [
    ...new Map(
      [
        ...(provenance?.sources ?? []),
        {
          sourceType: `${PLAYER_ONE_TEST_SERVICE_ADAPTER_ID}-oauth`,
          sourceId: sourceId(intentId),
          sourceName: "Player One OAuth test service",
        },
      ].map((source) => [source.sourceId, source]),
    ).values(),
  ];
  return {
    kind: "oauth-bundle",
    exposure: "secure-only",
    title: "Player One OAuth test service",
    description: "Disposable OAuth connection used by Player One's isolated live tests.",
    tags: uniqueStrings([...previous.tags, PLAYER_ONE_TEST_SERVICE_ADAPTER_ID, "oauth", "test-only"]),
    aliases: uniqueStrings([...previous.aliases, "player one oauth test service"]),
    provenance: {
      ...provenance,
      sourceType: provenance?.sourceType ?? `${PLAYER_ONE_TEST_SERVICE_ADAPTER_ID}-oauth`,
      sourceId: provenance?.sourceId ?? sourceId(intentId),
      sourceName: provenance?.sourceName ?? "Player One OAuth test service",
      sources,
      provider: PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER,
      accountHint: "isolated-test-account",
      consumers: uniqueStrings([...(provenance?.consumers ?? []), PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER]),
    },
  };
}

function metadataHasIntent(metadata: VaultItemMetadata, intentId: string): boolean {
  const expected = sourceId(intentId);
  return (
    metadata.provenance?.sourceId === expected ||
    metadata.provenance?.sources?.some((source) => source.sourceId === expected) === true
  );
}

function disconnectedMetadata(previous: VaultItemMetadata): VaultItemMetadata {
  const provenance = previous.provenance;
  return {
    ...previous,
    kind: "credential-bundle",
    title: "Player One OAuth test client",
    description: "Disposable OAuth client, currently disconnected.",
    tags: uniqueStrings(previous.tags.filter((tag) => tag !== "oauth")),
    provenance: provenance
      ? {
          ...provenance,
          provider: undefined,
          accountHint: undefined,
          consumers: provenance.consumers?.filter((consumer) => consumer !== PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER),
        }
      : undefined,
  };
}

function isConnectedItem(item: VaultStoredItem | VaultSearchResult | ConnectionItemView): boolean {
  const metadata = "metadata" in item ? item.metadata : item;
  return (
    item.status === "active" &&
    ("metadata" in item ? metadata.kind : item.kind) === "oauth-bundle" &&
    metadata.provenance?.provider === PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER
  );
}

async function ensureRuntimeGrant(
  service: VaultService,
  management: VaultAuthorizationContext,
  item: VaultStoredItem,
): Promise<void> {
  const grants = await service.listItemGrants(management, item.id);
  if (
    grants.some(
      (grant) =>
        grant.effect === "allow" &&
        grant.principalType === "integration" &&
        grant.principalId === PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER &&
        grant.expiresAt === undefined &&
        grant.actions.includes("use"),
    )
  ) {
    return;
  }
  await service.grantItem(management, {
    itemId: item.id,
    principalType: "integration",
    principalId: PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER,
    projectId: item.projectId,
    actions: ["use"],
  });
}

async function recoverStoredConnection(
  service: VaultService,
  intent: ConnectionOAuthIntent,
): Promise<VaultStoredItem | undefined> {
  const item = await service.getManagedItem(connectionOperatorContext(intent.projectId), intent.credentialItemId);
  if (!isConnectedItem(item) || item.metadata.kind !== "oauth-bundle" || !metadataHasIntent(item.metadata, intent.id)) {
    return undefined;
  }
  await ensureRuntimeGrant(service, connectionOperatorContext(item.projectId), item);
  return item;
}

async function revokeIntegrationGrants(
  service: VaultService,
  management: VaultAuthorizationContext,
  itemId: string,
): Promise<void> {
  const grants = await service.listItemGrants(management, itemId);
  await Promise.all(
    grants
      .filter(
        (grant) =>
          grant.principalType === "integration" &&
          (grant.principalId === PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER || grant.principalId === SETUP_CONSUMER),
      )
      .map((grant) => service.revokeGrant(management, grant.id).catch(() => undefined)),
  );
}

async function startConnection(
  input: {
    credentialRef: VaultRef;
    options: Record<string, unknown>;
    caller: ConnectionCallerContext;
  },
  deps: Required<Pick<PlayerOneTestServiceConnectionAdapterDependencies, "store" | "deliver">> &
    PlayerOneTestServiceConnectionAdapterDependencies,
): Promise<Record<string, unknown>> {
  const options = normalizeOptions(input.options);
  const scopes = scopesFor(options);
  const receiver = receiverUrl(deps.env ?? process.env);
  const redirectUri = callbackUrl(deps);
  const now = (deps.now ?? Date.now)();
  const expiresAt = now + INTENT_TTL_MS;
  const ref = parseVaultRef(input.credentialRef);
  const service = deps.service ?? (await getVaultService());
  const authorised = await requireVaultUse(service, input.caller, ref.id);
  const management = connectionOperatorContext(authorised.projectId);
  const item = await service.getManagedItem(management, authorised.id);
  if (item.metadata.kind !== "credential-bundle") {
    throw new Error("test service OAuth client must be a credential bundle");
  }
  const setupGrant = await service.grantItem(management, {
    itemId: item.id,
    principalType: "integration",
    principalId: SETUP_CONSUMER,
    projectId: item.projectId,
    actions: ["use"],
    expiresAt,
  });
  let material: Buffer | undefined;
  try {
    material = await service.resolveForIntegration(setupContext(item.projectId), item.id);
    const client = parseClientMaterial(material);
    const state = stateToken((deps.stateToken ?? newOAuthState)());
    deps.store.prune(now);
    deps.store.create({
      id: state,
      adapter: PLAYER_ONE_TEST_SERVICE_ADAPTER_ID,
      sessionKey: callerSession(input.caller),
      agentId: optionalText(input.caller.agentId, 200),
      projectId: optionalText(input.caller.projectId, 200),
      origin: normalizeConnectionOrigin(input.caller.origin),
      credentialItemId: item.id,
      setupGrantId: setupGrant.id,
      options,
      scopes,
      callbackUrl: redirectUri,
      status: "pending",
      expiresAt,
      createdAt: now,
      updatedAt: now,
    });
    const authorizationUrl = new URL("/oauth/authorize", receiver);
    authorizationUrl.searchParams.set("client_id", client.clientId);
    authorizationUrl.searchParams.set("redirect_uri", redirectUri);
    authorizationUrl.searchParams.set("response_type", "code");
    authorizationUrl.searchParams.set("scope", scopes.join(" "));
    authorizationUrl.searchParams.set("state", state);
    return {
      connectionId: state,
      authorizationUrl: authorizationUrl.toString(),
      expiresAt,
      callbackUrl: redirectUri,
      scopes,
      access: options.access,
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
  deps: PlayerOneTestServiceConnectionAdapterDependencies,
  status: "connected" | "failed",
): Promise<void> {
  try {
    await deps.deliver({
      sessionKey: intent.sessionKey,
      idempotencyKey: `${PLAYER_ONE_TEST_SERVICE_ADAPTER_ID}:${intent.id}:${status}`,
      input: {
        kind: "system",
        type: "connection-status",
        text:
          status === "connected"
            ? "Player One OAuth test service connected"
            : "Player One OAuth test service connection was not completed.",
        severity: status === "connected" ? "info" : "error",
        rollupKey: `connection:${PLAYER_ONE_TEST_SERVICE_ADAPTER_ID}`,
        data: {
          adapter: PLAYER_ONE_TEST_SERVICE_ADAPTER_ID,
          provider: "Player One OAuth test service",
          status,
          ...(status === "connected" ? { connectionRef: connectionRef(intent.credentialItemId) } : {}),
          ...(intent.errorCode ? { errorCode: intent.errorCode } : {}),
        },
      },
      ...(intent.origin ? { origin: intent.origin } : {}),
    });
  } catch (error) {
    deps.logger?.warn(
      `[connections:${PLAYER_ONE_TEST_SERVICE_ADAPTER_ID}] status delivery failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

async function finishIntent(
  intent: ConnectionOAuthIntent,
  deps: Required<Pick<PlayerOneTestServiceConnectionAdapterDependencies, "store" | "deliver">> &
    PlayerOneTestServiceConnectionAdapterDependencies,
  service: VaultService,
  status: "complete" | "failed" | "expired",
  errorCode?: string,
): Promise<ConnectionOAuthIntent> {
  const terminal = deps.store.finish(intent, {
    status,
    now: (deps.now ?? Date.now)(),
    accountHint: status === "complete" ? "isolated-test-account" : undefined,
    errorCode,
  });
  if (terminal.setupGrantId) {
    await service
      .revokeGrant(connectionOperatorContext(terminal.projectId), terminal.setupGrantId)
      .catch(() => undefined);
  }
  await deliverStatus(terminal, deps, status === "complete" ? "connected" : "failed");
  return terminal;
}

async function exchangeCode(input: {
  receiver: URL;
  clientId: string;
  clientSecret: string;
  code: string;
  callbackUrl: string;
  fetch: typeof globalThis.fetch;
  timeoutMs: number;
}): Promise<{ refreshToken: string; scopes: string[] }> {
  const tokenUrl = new URL("/oauth/token", input.receiver);
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: input.clientId,
    client_secret: input.clientSecret, // secret-scan-ok: runtime OAuth exchange
    code: input.code,
    redirect_uri: input.callbackUrl,
  });
  const { response, text } = await withTimeout(
    (signal) =>
      fetchBoundedText(
        input.fetch,
        tokenUrl.toString(),
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: body.toString(),
        },
        signal,
      ),
    {
      timeoutMs: input.timeoutMs,
      label: "test service token exchange",
    },
  );
  let payload: Record<string, unknown>;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error();
    }
    payload = parsed as Record<string, unknown>;
  } catch {
    throw new Error("test service token exchange failed");
  }
  if (!response.ok) {
    const code =
      payload.error === "invalid_client" || payload.error === "invalid_grant" ? payload.error : "token_exchange_failed";
    throw new Error(code);
  }
  secretText(payload.access_token, "access token");
  const refreshToken = secretText(payload.refresh_token, "refresh token"); // secret-scan-ok: runtime OAuth response
  const scopes =
    typeof payload.scope === "string"
      ? payload.scope
          .split(/\s+/u)
          .map((scope) => scope.trim())
          .filter(Boolean)
      : [];
  if (scopes.length === 0) {
    throw new Error("missing_scopes");
  }
  return { refreshToken, scopes };
}

async function oauthCallback(
  callback: ConnectionOAuthCallbackInput,
  deps: Required<Pick<PlayerOneTestServiceConnectionAdapterDependencies, "store" | "deliver">> &
    PlayerOneTestServiceConnectionAdapterDependencies,
): Promise<ConnectionOAuthCallbackResult> {
  let state: string;
  try {
    state = stateToken(callback.state ?? "");
  } catch {
    return {
      statusCode: 400,
      html: oauthCompletionHtml("Invalid connection link", "This isolated test connection link is invalid."),
    };
  }
  const service = deps.service ?? (await getVaultService());
  const existing = deps.store.get(PLAYER_ONE_TEST_SERVICE_ADAPTER_ID, state);
  if (!existing) {
    return {
      statusCode: 404,
      html: oauthCompletionHtml("Connection not found", "This test connection has expired."),
    };
  }
  if (existing.status === "complete") {
    await deliverStatus(existing, deps, "connected");
    return {
      statusCode: 200,
      html: oauthCompletionHtml("Test service connected", "The connection is ready in Player One."),
    };
  }
  if (existing.status === "failed" || existing.status === "expired") {
    await deliverStatus(existing, deps, "failed");
    return {
      statusCode: 200,
      html: oauthCompletionHtml("Connection not completed", "Restart the isolated test."),
    };
  }
  const now = (deps.now ?? Date.now)();
  if (existing.expiresAt <= now) {
    await finishIntent(existing, deps, service, "expired", "expired");
    return {
      statusCode: 200,
      html: oauthCompletionHtml("Connection link expired", "Restart the isolated test."),
    };
  }
  const intent = deps.store.claim(PLAYER_ONE_TEST_SERVICE_ADAPTER_ID, state, now, PROCESSING_LEASE_MS);
  if (!intent) {
    return {
      statusCode: 409,
      html: oauthCompletionHtml("Connection is being completed", "Player One is already processing this response."),
    };
  }
  if (callback.error || !optionalText(callback.code, 8 * 1_024)) {
    await finishIntent(
      intent,
      deps,
      service,
      "failed",
      callback.error === "access_denied" ? "access_denied" : "missing_code",
    );
    return {
      statusCode: callback.error ? 200 : 400,
      html: oauthCompletionHtml("Connection not completed", "Restart the isolated test."),
    };
  }
  try {
    const recovered = await recoverStoredConnection(service, intent);
    if (recovered) {
      await finishIntent(intent, deps, service, "complete");
      return {
        statusCode: 200,
        html: oauthCompletionHtml("Test service connected", "The connection is ready in Player One."),
      };
    }
    const item = await service.getManagedItem(connectionOperatorContext(intent.projectId), intent.credentialItemId);
    const management = connectionOperatorContext(item.projectId);
    let material: Buffer | undefined;
    let bundle: Buffer | undefined;
    try {
      material = await service.resolveForIntegration(setupContext(item.projectId), item.id);
      const client = parseClientMaterial(material);
      const token = await exchangeCode({
        receiver: receiverUrl(deps.env ?? process.env),
        clientId: client.clientId,
        clientSecret: client.clientSecret, // secret-scan-ok: runtime Vault value
        code: callback.code!,
        callbackUrl: intent.callbackUrl,
        fetch: deps.fetch ?? globalThis.fetch,
        timeoutMs: deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS,
      });
      bundle = serializePlayerOneTestServiceOAuthBundle(
        {
          clientId: client.clientId,
          clientSecret: client.clientSecret, // secret-scan-ok: runtime Vault value
          refreshToken: token.refreshToken, // secret-scan-ok: runtime OAuth response
          scopes: token.scopes,
        },
        deps.env ?? process.env,
      );
      const connected = await service.replaceItem(management, item.id, {
        metadata: connectedMetadata(item.metadata, intent.id),
        material: bundle,
      });
      await ensureRuntimeGrant(service, management, connected);
    } finally {
      material?.fill(0);
      bundle?.fill(0);
    }
    await finishIntent(intent, deps, service, "complete");
    return {
      statusCode: 200,
      html: oauthCompletionHtml("Test service connected", "The connection is ready in Player One."),
    };
  } catch (error) {
    try {
      const recovered = await recoverStoredConnection(service, intent);
      if (recovered) {
        await finishIntent(intent, deps, service, "complete");
        return {
          statusCode: 200,
          html: oauthCompletionHtml("Test service connected", "The connection is ready in Player One."),
        };
      }
    } catch {
      // Continue to the bounded failure path.
    }
    const code = error instanceof Error ? error.message : "connection_failed";
    const safeCode = [
      "invalid_client",
      "invalid_grant",
      "missing_scopes",
      "token_exchange_failed",
      "oauth_response_too_large",
    ].includes(code)
      ? code
      : "connection_failed";
    deps.logger?.warn(`[connections:${PLAYER_ONE_TEST_SERVICE_ADAPTER_ID}] OAuth callback failed: ${safeCode}`);
    await finishIntent(intent, deps, service, "failed", safeCode);
    return {
      statusCode: 200,
      html: oauthCompletionHtml("Connection not completed", "Restart the isolated test."),
    };
  }
}

async function connectionStatus(
  input: {
    connectionId?: string;
    credentialRef?: VaultRef;
    caller: ConnectionCallerContext;
  },
  deps: Required<Pick<PlayerOneTestServiceConnectionAdapterDependencies, "store">> &
    PlayerOneTestServiceConnectionAdapterDependencies,
): Promise<Record<string, unknown>> {
  const projectId = optionalText(input.caller.projectId, 200);
  if (input.connectionId) {
    let id: string;
    try {
      id = stateToken(input.connectionId);
    } catch {
      return { status: "not_found" };
    }
    const intent = deps.store.get(PLAYER_ONE_TEST_SERVICE_ADAPTER_ID, id);
    if (!intent || !connectionVisibleToProject(intent.projectId, projectId)) {
      return { status: "not_found" };
    }
    return {
      status: intent.status,
      connectionId: intent.id,
      ...(intent.status === "complete" ? { connectionRef: connectionRef(intent.credentialItemId) } : {}),
      ...(intent.errorCode ? { errorCode: intent.errorCode } : {}),
    };
  }
  if (!input.credentialRef) {
    throw new Error("connectionId or credentialRef is required");
  }
  const ref = parseVaultRef(input.credentialRef);
  const service = deps.service ?? (await getVaultService());
  const item = await requireVaultUse(service, input.caller, ref.id);
  return {
    status: isConnectedItem(item) ? "connected" : "not_connected",
    credentialRef: ref,
    ...(isConnectedItem(item) ? { connectionRef: connectionRef(item.id) } : {}),
  };
}

async function disconnect(
  input: { credentialRef: VaultRef; caller: ConnectionCallerContext },
  deps: PlayerOneTestServiceConnectionAdapterDependencies,
): Promise<Record<string, unknown>> {
  const ref = parseVaultRef(input.credentialRef);
  const service = deps.service ?? (await getVaultService());
  const item = await service.getManagedItem(callerVaultContext(input.caller), ref.id);
  if (!isConnectedItem(item)) {
    return { status: "not_connected", credentialRef: ref };
  }
  const management = connectionOperatorContext(item.projectId);
  let material: Buffer | undefined;
  let clientMaterial: Buffer | undefined;
  let remoteRevocation = "not_attempted";
  try {
    material = await service.resolveForIntegration(runtimeContext(item.projectId), item.id);
    const bundle = parsePlayerOneTestServiceOAuthBundle(material, deps.env ?? process.env);
    const receiver = receiverUrl(deps.env ?? process.env);
    const body = new URLSearchParams({ token: bundle.refreshToken }); // secret-scan-ok: runtime revocation
    try {
      const result = await withTimeout(
        (signal) =>
          fetchBoundedText(
            deps.fetch ?? globalThis.fetch,
            new URL("/oauth/revoke", receiver).toString(),
            {
              method: "POST",
              headers: { "Content-Type": "application/x-www-form-urlencoded" },
              body: body.toString(),
            },
            signal,
          ),
        {
          timeoutMs: deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS,
          label: "test service token revocation",
        },
      );
      remoteRevocation = result.response.ok ? "revoked" : "failed";
    } catch {
      remoteRevocation = "failed";
    }
    clientMaterial = serializeClientMaterial(bundle);
    await service.replaceItem(management, item.id, {
      metadata: disconnectedMetadata(item.metadata),
      material: clientMaterial,
    });
    await revokeIntegrationGrants(service, management, item.id);
    return { status: "disconnected", credentialRef: ref, remoteRevocation };
  } finally {
    material?.fill(0);
    clientMaterial?.fill(0);
  }
}

function use(input: { capability: string; access?: ConnectionAccess }, env: NodeJS.ProcessEnv) {
  if (input.capability.trim().toLowerCase() !== "scheduler") {
    throw new Error("test service capability must be scheduler");
  }
  const options = normalizeOptions({ access: input.access });
  const receiver = receiverUrl(env);
  const policy: ConnectionUseSpec = {
    consumer: PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER,
    purpose: `use the isolated scheduler ${options.access === "readonly" ? "read-only" : "read/write"} from Flowdown`,
    policy: {
      protocol: "http",
      transport: "structured",
      scheme: "http",
      host: receiver.hostname,
      port: Number(receiver.port),
      methods: options.access === "readonly" ? ["GET", "HEAD"] : ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
      pathPrefixes: ["/api/v1/"],
      injection: { type: "bearer" },
      envAliases: [],
      allowPrivateNetwork: true,
      allowSameOriginRedirects: false,
      maxRequestBytes: 1024 * 1024,
      maxResponseBytes: 1024 * 1024,
      responseMode: "full",
    },
    limits: {
      maxConcurrentRequests: PLAYER_ONE_TEST_SERVICE_CONNECTION_MANIFEST.defaults.maxConcurrentRequests,
    },
  };
  return policy;
}

async function authorizeUse(
  input: {
    item: ConnectionItemView;
    capability: string;
    access?: ConnectionAccess;
  },
  deps: PlayerOneTestServiceConnectionAdapterDependencies,
): Promise<void> {
  if (input.capability.trim().toLowerCase() !== "scheduler") {
    throw new Error("test service capability must be scheduler");
  }
  const options = normalizeOptions({ access: input.access });
  const service = deps.service ?? (await getVaultService());
  let material: Buffer | undefined;
  try {
    material = await service.resolveForIntegration(runtimeContext(input.item.projectId), input.item.id);
    const bundle = parsePlayerOneTestServiceOAuthBundle(material, deps.env ?? process.env);
    const permitted =
      options.access === "readwrite"
        ? bundle.scopes.includes("scheduler.write")
        : bundle.scopes.includes("scheduler.read") || bundle.scopes.includes("scheduler.write");
    if (!permitted) {
      throw new Error(
        `Test scheduler ${options.access === "readonly" ? "read-only" : "read/write"} access was not granted to this connection`,
      );
    }
  } finally {
    material?.fill(0);
  }
}

export function createPlayerOneTestServiceConnectionAdapter(
  dependencies: PlayerOneTestServiceConnectionAdapterDependencies,
): ConnectionAdapter {
  const deps = {
    ...dependencies,
    store: dependencies.store ?? new ConnectionOAuthIntentStore(),
  };
  return {
    id: PLAYER_ONE_TEST_SERVICE_ADAPTER_ID,
    manifest: PLAYER_ONE_TEST_SERVICE_CONNECTION_MANIFEST,
    requirements: async (options) => ({
      callbackUrl: callbackUrl(deps),
      authorizationEndpoint: new URL("/oauth/authorize", receiverUrl(deps.env ?? process.env)).toString(),
      tokenEndpoint: new URL("/oauth/token", receiverUrl(deps.env ?? process.env)).toString(),
      scopes: scopesFor(normalizeOptions(options)),
      ...normalizeOptions(options),
    }),
    start: async (input) => await startConnection(input, deps),
    status: async (input) => await connectionStatus(input, deps),
    disconnect: async (input) => await disconnect(input, deps),
    acceptsConnectionItem: isConnectedItem,
    use: (input) => use(input, deps.env ?? process.env),
    authorizeUse: async (input) => await authorizeUse(input, deps),
    oauthCallback: async (input) => await oauthCallback(input, deps),
  };
}
