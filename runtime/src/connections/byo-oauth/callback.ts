import type { VaultService } from "../../vault/service.js";
import type { VaultStoredItem } from "../../vault/types.js";
import { connectionOperatorContext, optionalEmail, optionalText } from "../google-workspace-config.js";
import { oauthCompletionHtml } from "../oauth-utils.js";
import type { ConnectionOAuthCallbackInput, ConnectionOAuthCallbackResult, ConnectionOAuthIntent } from "../types.js";
import { serializeByoOAuthBundle } from "./bundle.js";
import { normalizeSetupOptions, stateToken, type ByoAdapterContext } from "./context.js";
import { clientFromMaterial } from "./start.js";
import { missingRequiredScopes, requestOAuthToken } from "./token-request.js";
import type { ByoOAuthClient } from "./types.js";
import {
  assertClientSource,
  connectedMetadata,
  connectionRef,
  ensureRuntimeGrant,
  isConnectedItem,
  metadataHasIntent,
  setupContext,
} from "./vault-items.js";

const PROCESSING_LEASE_MS = 60_000;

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
  "token_exchange_failed",
  "token_endpoint_unreachable",
  "oauth_response_too_large",
]);

function safeErrorCode(error: unknown): string {
  const code = error instanceof Error ? error.message : "";
  return SAFE_ERROR_CODES.has(code) ? code : "connection_failed";
}

async function deliverStatus(
  context: ByoAdapterContext,
  intent: ConnectionOAuthIntent,
  status: "connected" | "failed",
): Promise<void> {
  const { descriptor, deps } = context;
  try {
    await deps.deliver({
      sessionKey: intent.sessionKey,
      idempotencyKey: `${descriptor.id}:${intent.id}:${status}`,
      input: {
        kind: "system",
        type: "connection-status",
        text:
          status === "connected"
            ? intent.accountHint
              ? `${descriptor.label} connected as ${intent.accountHint}`
              : `${descriptor.label} connected`
            : `${descriptor.label} connection was not completed. Restart setup from this chat.`,
        severity: status === "connected" ? "info" : "error",
        rollupKey: `connection:${descriptor.id}`,
        data: {
          adapter: descriptor.id,
          provider: descriptor.label,
          status,
          ...(status === "connected" ? { connectionRef: connectionRef(descriptor, intent.credentialItemId) } : {}),
          ...(intent.accountHint ? { accountEmail: intent.accountHint } : {}),
          ...(status === "failed" && intent.errorCode ? { errorCode: intent.errorCode } : {}),
        },
      },
      ...(intent.origin ? { origin: intent.origin } : {}),
    });
  } catch (error) {
    deps.logger?.warn(
      `[connections:${descriptor.id}] status delivery failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function finishIntent(
  context: ByoAdapterContext,
  intent: ConnectionOAuthIntent,
  service: VaultService,
  status: "complete" | "failed" | "expired",
  detail: { errorCode?: string; accountHint?: string } = {},
): Promise<void> {
  const terminal = context.deps.store.finish(intent, {
    status,
    now: context.now(),
    accountHint: detail.accountHint,
    errorCode: detail.errorCode,
  });
  if (terminal.setupGrantId) {
    await service
      .revokeGrant(connectionOperatorContext(terminal.projectId), terminal.setupGrantId)
      .catch(() => undefined);
  }
  await deliverStatus(context, terminal, status === "complete" ? "connected" : "failed");
}

/** A callback that already stored its bundle before failing (or a retried callback) completes from Vault. */
async function recoverStoredConnection(
  context: ByoAdapterContext,
  service: VaultService,
  intent: ConnectionOAuthIntent,
): Promise<{ accountHint?: string } | undefined> {
  const item = await service.getManagedItem(connectionOperatorContext(intent.projectId), intent.credentialItemId);
  if (!isConnectedItem(context.descriptor, item) || !metadataHasIntent(context.descriptor, item.metadata, intent.id)) {
    return undefined;
  }
  await ensureRuntimeGrant(context.descriptor, service, connectionOperatorContext(item.projectId), item);
  return { accountHint: optionalEmail(item.metadata.provenance?.accountHint) };
}

function intentClientOptions(context: ByoAdapterContext, intent: ConnectionOAuthIntent) {
  try {
    const options = normalizeSetupOptions(context.descriptor, intent.options);
    if (!options.clientId) {
      throw new Error("missing clientId");
    }
    return options;
  } catch {
    throw new Error(`${context.descriptor.label} OAuth intent is corrupt`);
  }
}

async function completeCallback(
  context: ByoAdapterContext,
  service: VaultService,
  intent: ConnectionOAuthIntent,
  code: string,
): Promise<string | undefined> {
  const { descriptor } = context;
  const item = await service.getManagedItem(connectionOperatorContext(intent.projectId), intent.credentialItemId);
  const management = connectionOperatorContext(item.projectId);
  const source = assertClientSource(descriptor, item);
  const options = intentClientOptions(context, intent);
  let clientMaterial: Buffer | undefined;
  let client: ByoOAuthClient;
  try {
    clientMaterial = await service.resolveForIntegration(setupContext(descriptor, item.projectId), item.id);
    client = clientFromMaterial({ descriptor, source, material: clientMaterial, options });
  } finally {
    clientMaterial?.fill(0);
  }
  const token = await requestOAuthToken({
    fetch: context.fetch,
    timeoutMs: context.timeoutMs,
    tokenUrl: descriptor.tokenUrl(client.options),
    clientId: client.clientId,
    clientSecret: client.clientSecret, // secret-scan-ok: trusted OAuth exchange
    scopes: descriptor.scopeOnTokenRequest ? intent.scopes : undefined,
    grant: { type: "authorization_code", code, redirectUri: intent.callbackUrl },
  });
  if (!token.refreshToken) {
    throw new Error("missing_refresh_token");
  }
  if (missingRequiredScopes(token.scopes, descriptor.requiredScopes).length > 0) {
    throw new Error("missing_scopes");
  }
  const accountEmail =
    token.accountEmail ??
    (await descriptor
      .identify?.({ accessToken: token.accessToken, fetch: context.fetch, timeoutMs: context.timeoutMs }) // secret-scan-ok: trusted in-process projection, no literal secret
      .catch(() => undefined));
  const bundle = serializeByoOAuthBundle({
    provider: descriptor.id,
    clientId: client.clientId,
    clientSecret: client.clientSecret, // secret-scan-ok: trusted Vault material
    refreshToken: token.refreshToken, // secret-scan-ok: durable OAuth material
    scopes: token.scopes ?? intent.scopes,
    ...(accountEmail ? { accountEmail } : {}),
    options: client.options,
  });
  let connected: VaultStoredItem;
  try {
    connected = await service.replaceItem(management, item.id, {
      metadata: connectedMetadata(descriptor, item.metadata, intent.id, accountEmail),
      material: bundle,
    });
  } finally {
    bundle.fill(0);
  }
  await ensureRuntimeGrant(descriptor, service, management, connected);
  return accountEmail;
}

function page(statusCode: number, title: string, body: string): ConnectionOAuthCallbackResult {
  return { statusCode, html: oauthCompletionHtml(title, body) };
}

export async function handleOAuthCallback(
  context: ByoAdapterContext,
  callback: ConnectionOAuthCallbackInput,
): Promise<ConnectionOAuthCallbackResult> {
  const { descriptor, deps } = context;
  const label = descriptor.label;
  let state: string;
  try {
    state = stateToken(descriptor, callback.state ?? "");
  } catch {
    return page(400, "Invalid connection link", `This ${label} connection link is invalid. You can close this tab.`);
  }
  const now = context.now();
  const service = await context.vault();
  const existing = deps.store.get(descriptor.id, state);
  if (!existing) {
    return page(
      404,
      "Connection not found",
      `This ${label} connection has expired or does not exist. You can close this tab.`,
    );
  }
  const connectedPage = page(
    200,
    `${label} connected`,
    "The connection is ready in Player One. You can close this tab and return to the chat.",
  );
  const notCompletedPage = page(
    200,
    "Connection not completed",
    `Return to Player One and connect ${label} again, on the Connections page or in the chat.`,
  );
  if (existing.status === "complete") {
    await deliverStatus(context, existing, "connected");
    return connectedPage;
  }
  if (existing.status === "failed" || existing.status === "expired") {
    await deliverStatus(context, existing, "failed");
    return notCompletedPage;
  }
  if (existing.expiresAt <= now) {
    await finishIntent(context, existing, service, "expired", { errorCode: "expired" });
    return page(
      200,
      "Connection link expired",
      `Return to Player One and connect ${label} again, on the Connections page or in the chat.`,
    );
  }
  const intent = deps.store.claim(descriptor.id, state, now, PROCESSING_LEASE_MS);
  if (!intent) {
    return page(
      409,
      "Connection is being completed",
      "Player One is already processing this response. Wait a moment, then return to the chat.",
    );
  }
  if (callback.error) {
    await finishIntent(context, intent, service, "failed", {
      errorCode: callback.error === "access_denied" ? "access_denied" : "oauth_denied",
    });
    return page(
      200,
      "Connection not completed",
      `${label} access was not granted. You can close this tab and return to Player One.`,
    );
  }
  const code = optionalText(callback.code, 8 * 1_024);
  if (!code) {
    await finishIntent(context, intent, service, "failed", { errorCode: "missing_code" });
    return page(
      400,
      "Connection not completed",
      `${label} did not return an authorisation code. You can close this tab and retry from Player One.`,
    );
  }
  try {
    const recovered = await recoverStoredConnection(context, service, intent);
    const accountHint = recovered ? recovered.accountHint : await completeCallback(context, service, intent, code);
    await finishIntent(context, intent, service, "complete", { accountHint });
    return connectedPage;
  } catch (error) {
    try {
      const recovered = await recoverStoredConnection(context, service, intent);
      if (recovered) {
        await finishIntent(context, intent, service, "complete", { accountHint: recovered.accountHint });
        return connectedPage;
      }
    } catch {
      // Continue to the bounded failure path.
    }
    const errorCode = safeErrorCode(error);
    deps.logger?.warn(`[connections:${descriptor.id}] OAuth callback failed: ${errorCode}`);
    await finishIntent(context, intent, service, "failed", { errorCode });
    if (errorCode === "missing_scopes") {
      // The one failure the person fixes in the provider's console, so the page says what to do there.
      return page(
        200,
        "Permissions missing",
        `Your ${label} app did not grant every permission Player One needs: ${descriptor.requiredScopes.join(", ")}. Turn them on in the app's settings and save them, then connect ${label} again.`,
      );
    }
    return notCompletedPage;
  }
}
