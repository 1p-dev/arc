import { getVaultService } from "../vault/runtime.js";
import type { VaultService } from "../vault/service.js";
import type { VaultStoredItem } from "../vault/types.js";
import { assertGoogleOAuthClientSource, parseGoogleOAuthClientSourceMaterial } from "./google-workspace-client.js";
import {
  GMAIL_SETTINGS,
  GOOGLE_WORKSPACE_ADAPTER_ID,
  GOOGLE_WORKSPACE_SERVICE_PERMISSION_LABELS,
  connectedGoogleMetadata,
  connectionOperatorContext,
  ensureGoogleRuntimeGrant,
  googleSetupContext,
  metadataHasGoogleIntent,
  missingGoogleWorkspaceServices,
  optionalEmail,
  optionalText,
  parseGoogleWorkspaceIntentOptions,
  validateOAuthState,
  type GoogleOAuthWebClient,
  type GoogleWorkspaceService,
} from "./google-workspace-config.js";
import {
  GoogleMissingScopesError,
  exchangeGoogleAuthorisationCode,
  fetchGoogleAccountEmail,
} from "./google-workspace-exchange.js";
import { serializeGoogleWorkspaceOAuthBundle } from "./google-workspace-oauth.js";
import { oauthCompletionHtml } from "./oauth-utils.js";
import type { ConnectionOAuthIntentStore } from "./store.js";
import type {
  ConnectionDelivery,
  ConnectionOAuthCallbackInput,
  ConnectionOAuthCallbackResult,
  ConnectionOAuthIntent,
} from "./types.js";

const PROCESSING_LEASE_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;

type Logger = { warn(message: string): void };

export type GoogleWorkspaceCallbackDependencies = {
  store: ConnectionOAuthIntentStore;
  service?: VaultService;
  deliver: ConnectionDelivery;
  fetch?: typeof globalThis.fetch;
  logger?: Logger;
  now?: () => number;
  requestTimeoutMs?: number;
};

function safeErrorCode(error: unknown): string {
  const code = error instanceof Error ? error.message : "connection_failed";
  return [
    "invalid_client",
    "invalid_grant",
    "redirect_uri_mismatch",
    "missing_refresh_token",
    "missing_scopes",
    "token_exchange_failed",
    "oauth_response_too_large",
  ].includes(code)
    ? code
    : "connection_failed";
}

function formatServiceList(names: readonly string[]): string {
  if (names.length <= 1) {
    return names[0] ?? "";
  }
  if (names.length === 2) {
    return `${names[0]} and ${names[1]}`;
  }
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function statusMessage(
  intent: ConnectionOAuthIntent,
  status: "connected" | "failed",
  missingServices?: readonly GoogleWorkspaceService[],
): string {
  if (status === "connected") {
    return intent.accountHint ? `Google connected as ${intent.accountHint}` : "Google connected";
  }
  if (intent.errorCode === "missing_scopes") {
    const names = (missingServices ?? []).map((service) => GOOGLE_WORKSPACE_SERVICE_PERMISSION_LABELS[service]);
    const subject = names.length > 0 ? `the ${formatServiceList(names)} permission` : "a permission";
    return `Google sign-in was not completed: ${subject} was left unticked on Google's screen. Ask here for a new link, and tick it this time.`;
  }
  if (intent.errorCode === "access_denied") {
    return "Google sign-in was cancelled. Ask here for a new link when you're ready.";
  }
  return "Google sign-in was not completed. Ask here to try again.";
}

async function deliverStatus(
  intent: ConnectionOAuthIntent,
  deliver: ConnectionDelivery,
  status: "connected" | "failed",
  logger?: Logger,
  missingServices?: readonly GoogleWorkspaceService[],
): Promise<void> {
  const connected = status === "connected";
  const options = parseGoogleWorkspaceIntentOptions(intent.options);
  const text = statusMessage(intent, status, missingServices);
  try {
    await deliver({
      sessionKey: intent.sessionKey,
      idempotencyKey: `google-workspace:${intent.id}:${status}`,
      input: {
        kind: "system",
        type: "connection-status",
        text,
        severity: connected ? "info" : "error",
        rollupKey: "connection:google-workspace",
        data: {
          adapter: GOOGLE_WORKSPACE_ADAPTER_ID,
          provider: "Google Workspace",
          status,
          ...(connected
            ? {
                connectionRef: {
                  source: "connection",
                  provider: "player-one",
                  adapter: GOOGLE_WORKSPACE_ADAPTER_ID,
                  id: intent.credentialItemId,
                },
              }
            : {}),
          ...(intent.accountHint ? { accountEmail: intent.accountHint } : {}),
          services: options.services,
          ...(options.gmailSettings ? { [GMAIL_SETTINGS.option]: true } : {}),
          ...(!connected && intent.errorCode ? { errorCode: intent.errorCode } : {}),
        },
      },
      ...(intent.origin ? { origin: intent.origin } : {}),
    });
  } catch (error) {
    logger?.warn(
      `[connections:google-workspace] status delivery failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

async function revokeSetupGrant(service: VaultService, intent: ConnectionOAuthIntent): Promise<void> {
  if (!intent.setupGrantId) {
    return;
  }
  await service.revokeGrant(connectionOperatorContext(intent.projectId), intent.setupGrantId).catch(() => undefined);
}

async function finishIntent(input: {
  store: ConnectionOAuthIntentStore;
  service: VaultService;
  intent: ConnectionOAuthIntent;
  deliver: ConnectionDelivery;
  now: number;
  logger?: Logger;
  status: "complete" | "failed" | "expired";
  accountHint?: string;
  errorCode?: string;
  missingServices?: readonly GoogleWorkspaceService[];
}): Promise<ConnectionOAuthIntent> {
  const terminal = input.store.finish(input.intent, {
    status: input.status,
    now: input.now,
    accountHint: input.accountHint,
    errorCode: input.errorCode,
  });
  await revokeSetupGrant(input.service, terminal);
  await deliverStatus(
    terminal,
    input.deliver,
    input.status === "complete" ? "connected" : "failed",
    input.logger,
    input.missingServices,
  );
  return terminal;
}

async function recoverStoredConnection(
  service: VaultService,
  intent: ConnectionOAuthIntent,
): Promise<{ item: VaultStoredItem; accountHint?: string } | undefined> {
  const item = await service.getManagedItem(connectionOperatorContext(intent.projectId), intent.credentialItemId);
  if (item.metadata.kind !== "oauth-bundle" || !metadataHasGoogleIntent(item.metadata, intent.id)) {
    return undefined;
  }
  const management = connectionOperatorContext(item.projectId);
  await ensureGoogleRuntimeGrant(service, management, item);
  return { item, accountHint: optionalEmail(item.metadata.provenance?.accountHint) };
}

async function completeCallback(input: {
  intent: ConnectionOAuthIntent;
  code: string;
  service: VaultService;
  store: ConnectionOAuthIntentStore;
  deliver: ConnectionDelivery;
  fetch: typeof globalThis.fetch;
  timeoutMs: number;
  now: number;
  logger?: Logger;
}): Promise<void> {
  const item = await input.service.getManagedItem(
    connectionOperatorContext(input.intent.projectId),
    input.intent.credentialItemId,
  );
  const management = connectionOperatorContext(item.projectId);
  const clientSource = assertGoogleOAuthClientSource(item);
  let capturedMaterial: Buffer | undefined;
  let client: GoogleOAuthWebClient;
  try {
    capturedMaterial = await input.service.resolveForIntegration(googleSetupContext(item.projectId), item.id);
    client = parseGoogleOAuthClientSourceMaterial({
      source: clientSource,
      material: capturedMaterial,
      expectedCallbackUrl: input.intent.callbackUrl,
    });
  } finally {
    capturedMaterial?.fill(0);
  }
  const token = await exchangeGoogleAuthorisationCode({
    fetch: input.fetch,
    timeoutMs: input.timeoutMs,
    client,
    code: input.code,
    callbackUrl: input.intent.callbackUrl,
    requestedScopes: input.intent.scopes,
  });
  let bundle = serializeGoogleWorkspaceOAuthBundle({
    clientId: client.clientId,
    clientSecret: client.clientSecret, // secret-scan-ok: trusted Vault material
    refreshToken: token.refreshToken, // secret-scan-ok: durable OAuth material
    scopes: token.scopes,
  });
  let connectedItem: VaultStoredItem;
  try {
    connectedItem = await input.service.replaceItem(management, item.id, {
      metadata: connectedGoogleMetadata(item.metadata, input.intent.id),
      material: bundle,
    });
  } finally {
    bundle.fill(0);
  }
  await ensureGoogleRuntimeGrant(input.service, management, connectedItem);
  const accountHint = await fetchGoogleAccountEmail({
    fetch: input.fetch,
    timeoutMs: input.timeoutMs,
    accessToken: token.accessToken, // secret-scan-ok: short-lived in-memory token
  });
  if (accountHint) {
    bundle = serializeGoogleWorkspaceOAuthBundle({
      clientId: client.clientId,
      clientSecret: client.clientSecret, // secret-scan-ok: trusted Vault material
      refreshToken: token.refreshToken, // secret-scan-ok: durable OAuth material
      scopes: token.scopes,
      accountEmail: accountHint,
    });
    try {
      connectedItem = await input.service.replaceItem(management, connectedItem.id, {
        metadata: connectedGoogleMetadata(connectedItem.metadata, input.intent.id, accountHint),
        material: bundle,
      });
    } finally {
      bundle.fill(0);
    }
  }
  await ensureGoogleRuntimeGrant(input.service, management, connectedItem);
  await finishIntent({ ...input, status: "complete", accountHint });
}

export async function handleGoogleWorkspaceOAuthCallback(
  callback: ConnectionOAuthCallbackInput,
  deps: GoogleWorkspaceCallbackDependencies,
): Promise<ConnectionOAuthCallbackResult> {
  let state: string;
  try {
    state = validateOAuthState(callback.state ?? "");
  } catch {
    return {
      statusCode: 400,
      html: oauthCompletionHtml(
        "Invalid connection link",
        "This Google Workspace connection link is invalid. You can close this tab.",
      ),
    };
  }
  const now = (deps.now ?? Date.now)();
  const service = deps.service ?? (await getVaultService());
  const existing = deps.store.get(GOOGLE_WORKSPACE_ADAPTER_ID, state);
  if (!existing) {
    return {
      statusCode: 404,
      html: oauthCompletionHtml(
        "Connection not found",
        "This Google Workspace connection has expired or does not exist. You can close this tab.",
      ),
    };
  }
  if (existing.status === "complete") {
    await deliverStatus(existing, deps.deliver, "connected", deps.logger);
    return {
      statusCode: 200,
      html: oauthCompletionHtml(
        "Google Workspace connected",
        "The connection is ready in Arc. You can close this tab and return to the chat.",
      ),
    };
  }
  if (existing.status === "failed" || existing.status === "expired") {
    await deliverStatus(existing, deps.deliver, "failed", deps.logger);
    return {
      statusCode: 200,
      html: oauthCompletionHtml(
        "Connection not completed",
        "Return to Arc and connect Google Workspace again, on the Connections page or in the chat.",
      ),
    };
  }
  if (existing.expiresAt <= now) {
    await finishIntent({
      store: deps.store,
      service,
      intent: existing,
      deliver: deps.deliver,
      now,
      logger: deps.logger,
      status: "expired",
      errorCode: "expired",
    });
    return {
      statusCode: 200,
      html: oauthCompletionHtml(
        "Connection link expired",
        "Return to Arc and connect Google Workspace again, on the Connections page or in the chat.",
      ),
    };
  }
  const intent = deps.store.claim(GOOGLE_WORKSPACE_ADAPTER_ID, state, now, PROCESSING_LEASE_MS);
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
    await finishIntent({
      store: deps.store,
      service,
      intent,
      deliver: deps.deliver,
      now,
      logger: deps.logger,
      status: "failed",
      errorCode: callback.error === "access_denied" ? "access_denied" : "oauth_denied",
    });
    return {
      statusCode: 200,
      html: oauthCompletionHtml(
        "Connection not completed",
        "Google Workspace access was not granted. You can close this tab and return to Arc.",
      ),
    };
  }
  const code = optionalText(callback.code, 8 * 1_024);
  if (!code) {
    await finishIntent({
      store: deps.store,
      service,
      intent,
      deliver: deps.deliver,
      now,
      logger: deps.logger,
      status: "failed",
      errorCode: "missing_code",
    });
    return {
      statusCode: 400,
      html: oauthCompletionHtml(
        "Connection not completed",
        "Google did not return an authorisation code. You can close this tab and retry from Arc.",
      ),
    };
  }
  try {
    const recovered = await recoverStoredConnection(service, intent);
    if (recovered) {
      await finishIntent({
        store: deps.store,
        service,
        intent,
        deliver: deps.deliver,
        now,
        logger: deps.logger,
        status: "complete",
        accountHint: recovered.accountHint,
      });
    } else {
      await completeCallback({
        intent,
        code,
        service,
        store: deps.store,
        deliver: deps.deliver,
        fetch: deps.fetch ?? globalThis.fetch,
        timeoutMs: deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS,
        now,
        logger: deps.logger,
      });
    }
    return {
      statusCode: 200,
      html: oauthCompletionHtml(
        "Google Workspace connected",
        "The connection is ready in Arc. You can close this tab and return to the chat.",
      ),
    };
  } catch (error) {
    try {
      const recovered = await recoverStoredConnection(service, intent);
      if (recovered) {
        await finishIntent({
          store: deps.store,
          service,
          intent,
          deliver: deps.deliver,
          now,
          logger: deps.logger,
          status: "complete",
          accountHint: recovered.accountHint,
        });
        return {
          statusCode: 200,
          html: oauthCompletionHtml(
            "Google Workspace connected",
            "The connection is ready in Arc. You can close this tab and return to the chat.",
          ),
        };
      }
    } catch {
      // Continue to the bounded failure path.
    }
    const errorCode = safeErrorCode(error);
    const missingServices =
      error instanceof GoogleMissingScopesError
        ? missingGoogleWorkspaceServices(parseGoogleWorkspaceIntentOptions(intent.options), error.missingScopes)
        : undefined;
    deps.logger?.warn(`[connections:google-workspace] OAuth callback failed: ${errorCode}`);
    await finishIntent({
      store: deps.store,
      service,
      intent,
      deliver: deps.deliver,
      now,
      logger: deps.logger,
      status: "failed",
      errorCode,
      missingServices,
    });
    return {
      statusCode: 200,
      html: oauthCompletionHtml(
        "Connection not completed",
        "Return to Arc and connect Google Workspace again, on the Connections page or in the chat.",
      ),
    };
  }
}
