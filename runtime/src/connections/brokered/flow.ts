import { withTimeout } from "../../infra/timeout.js";
import type {
  ConnectionClientAdapterId,
  ConnectionClientCapability,
  ConnectionClientRegistration,
} from "../../plugins/types.js";
import type { VaultService } from "../../vault/service.js";
import type { VaultItemMetadata, VaultRef, VaultStoredItem } from "../../vault/types.js";
import { canonicalHttpsUrl, resolveConnectionCallbackUrl } from "../callback-url.js";
import {
  connectionOperatorContext,
  newOAuthState,
  normalizeConnectionOrigin,
  optionalEmail,
  optionalText,
} from "../google-workspace-config.js";
import { oauthCompletionHtml } from "../oauth-utils.js";
import { isConnectionOwnerAgent } from "../owner-agent.js";
import type { ConnectionOAuthIntentStore } from "../store.js";
import type {
  BrokeredOAuthCallbackInput,
  BrokeredOAuthCallbackResult,
  ConnectionCallerContext,
  ConnectionDelivery,
  ConnectionOAuthIntent,
} from "../types.js";
import {
  BROKERED_CLIENT_TAG,
  isBrokeredAdapterId,
  isBrokeredCapability,
  normalizeBrokeredCapabilities,
  normalizeBrokeredScopes,
  normalizeOpaqueBlob,
  parseBrokeredConnectionBundle,
  serializeBrokeredConnectionBundle,
} from "./bundle.js";
import {
  BROKERED_ADAPTER_LABELS,
  evaluateBrokeredOffer,
  findConnectionClientById,
} from "./client-registry.js";
import { safeBrokeredErrorCode } from "./errors.js";
import { generatePkcePair, isValidBrokeredHandle, isValidBrokeredIntentId } from "./pkce.js";
import type { BrokeredAccessTokenProjector } from "./projector.js";

export const BROKERED_CALLBACK_PATH = "/oauth/brokered/callback";
export const BROKERED_RESULT_PATH = "/oauth/brokered/result";

const INTENT_TTL_MS = 15 * 60_000;
const PROCESSING_LEASE_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;

type Logger = { warn(message: string): void };

const ADAPTER_CONNECTED_TAGS: Readonly<Record<ConnectionClientAdapterId, readonly string[]>> = {
  "google-workspace": ["google-workspace", BROKERED_CLIENT_TAG],
  "microsoft-365": ["microsoft-365", BROKERED_CLIENT_TAG],
  onedrive: ["onedrive", "cloud-drive", BROKERED_CLIENT_TAG],
  dropbox: ["dropbox", "cloud-drive", BROKERED_CLIENT_TAG],
};

const ADAPTER_ACCOUNT_NOUN: Readonly<Record<ConnectionClientAdapterId, string>> = {
  "google-workspace": "Google Workspace account",
  "microsoft-365": "Microsoft 365 account",
  onedrive: "OneDrive account",
  dropbox: "Dropbox account",
};

const GOOGLE_SERVICE_TO_CAPABILITY: Readonly<Record<string, ConnectionClientCapability>> = {
  gmail: "email.send",
  calendar: "calendar",
  drive: "drive.picked",
};

const CAPABILITY_TO_GOOGLE_SERVICE: Readonly<Partial<Record<ConnectionClientCapability, string>>> = {
  "email.send": "gmail",
  calendar: "calendar",
  "drive.picked": "drive",
};

export function brokeredResultLocation(status: string, adapter?: string): string {
  const params = new URLSearchParams({ status });
  if (adapter && isBrokeredAdapterId(adapter)) {
    params.set("adapter", adapter);
  }
  return `${BROKERED_RESULT_PATH}?${params.toString()}`;
}

export function renderBrokeredResultPage(input: {
  status?: string | null;
  adapter?: string | null;
}): { statusCode: number; html: string } {
  const adapter = input.adapter && isBrokeredAdapterId(input.adapter) ? input.adapter : undefined;
  const label = adapter ? BROKERED_ADAPTER_LABELS[adapter] : "Connection";
  switch (input.status) {
    case "connected":
      return {
        statusCode: 200,
        html: oauthCompletionHtml(
          `${label} connected`,
          "The connection is ready in Arc. You can close this tab and return to the chat.",
        ),
      };
    case "denied":
      return {
        statusCode: 200,
        html: oauthCompletionHtml(
          "Connection not completed",
          `${label} access was not granted. You can close this tab and return to Arc.`,
        ),
      };
    case "expired":
      return {
        statusCode: 200,
        html: oauthCompletionHtml(
          "Connection link expired",
          `Return to Arc and connect ${label} again, on the Connections page or in the chat.`,
        ),
      };
    case "in_progress":
      return {
        statusCode: 409,
        html: oauthCompletionHtml(
          "Connection is being completed",
          "Arc is already processing this response. Wait a moment, then return to the chat.",
        ),
      };
    case "not_found":
      return {
        statusCode: 404,
        html: oauthCompletionHtml(
          "Connection not found",
          "This connection has expired or does not exist. You can close this tab.",
        ),
      };
    case "invalid":
      return {
        statusCode: 400,
        html: oauthCompletionHtml(
          "Invalid connection link",
          "This connection link is invalid. You can close this tab.",
        ),
      };
    default:
      return {
        statusCode: 200,
        html: oauthCompletionHtml(
          "Connection not completed",
          `Return to Arc and connect ${label} again, on the Connections page or in the chat.`,
        ),
      };
  }
}

/** Resolves the neutral capabilities requested for a brokered start from optional form options. */
export function resolveRequestedBrokeredCapabilities(
  adapter: ConnectionClientAdapterId,
  offered: readonly ConnectionClientCapability[],
  options: Record<string, unknown>,
): ConnectionClientCapability[] {
  const offeredSet = new Set<ConnectionClientCapability>(offered);
  if (adapter === "google-workspace") {
    if (options.gmailMailbox === true) {
      throw new Error(
        "Receiving Gmail in an inbox requires connecting with your own app. One-click Google sign-in includes sending email with Gmail, Calendar, and Drive files you pick.",
      );
    }
    if (Array.isArray(options.capabilities) && options.capabilities.length > 0) {
      const requested = options.capabilities
        .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
        .filter((entry): entry is ConnectionClientCapability => isBrokeredCapability(entry) && offeredSet.has(entry));
      if (requested.length === 0) {
        throw new Error("Choose at least one option for Google Workspace.");
      }
      return [...new Set(requested)];
    }
    if (Array.isArray(options.services) && options.services.length > 0) {
      const mapped: ConnectionClientCapability[] = [];
      for (const raw of options.services) {
        if (typeof raw !== "string") {
          continue;
        }
        const cap = GOOGLE_SERVICE_TO_CAPABILITY[raw.trim().toLowerCase()];
        if (cap && offeredSet.has(cap) && !mapped.includes(cap)) {
          mapped.push(cap);
        }
      }
      if (mapped.length === 0) {
        throw new Error(
          "Selected Google Workspace services are not included in one-click sign-in. Choose Gmail, Calendar, or Drive, or connect with your own app.",
        );
      }
      return mapped;
    }
    return [...offered];
  }

  if (Array.isArray(options.capabilities) && options.capabilities.length > 0) {
    const requested = options.capabilities
      .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
      .filter((entry): entry is ConnectionClientCapability => isBrokeredCapability(entry) && offeredSet.has(entry));
    if (requested.length > 0) {
      return [...new Set(requested)];
    }
  }
  return [...offered];
}

function brokeredReturnHost(adapter: ConnectionClientAdapterId, callbackUrlOverride?: string, env?: NodeJS.ProcessEnv): {
  returnHost: string;
  brokeredCallbackUrl: string;
} {
  const raw = callbackUrlOverride ?? resolveConnectionCallbackUrl(adapter, env);
  const canonical = canonicalHttpsUrl(raw, `${BROKERED_ADAPTER_LABELS[adapter]} callback URL`);
  const parsed = new URL(canonical);
  return {
    returnHost: parsed.host,
    brokeredCallbackUrl: `https://${parsed.host}${BROKERED_CALLBACK_PATH}`,
  };
}

function validateAuthorizationUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("Could not get a valid sign-in address. Please try again.");
  }
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new Error("Could not get a valid sign-in address. Please try again.");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("The sign-in address must use https.");
  }
  return parsed.toString();
}

export type BrokeredStartDependencies = {
  store: ConnectionOAuthIntentStore;
  clients?: readonly ConnectionClientRegistration[];
  callbackUrlOverride?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  stateToken?: () => string;
  requestTimeoutMs?: number;
  logger?: Logger;
};

export async function startBrokeredConnection(input: {
  adapter: ConnectionClientAdapterId;
  options: Record<string, unknown>;
  caller: ConnectionCallerContext;
  existingItem?: VaultStoredItem;
  deps: BrokeredStartDependencies;
}): Promise<Record<string, unknown>> {
  const { adapter, deps } = input;
  const sessionKey = optionalText(input.caller.sessionKey, 2_048);
  if (!sessionKey) {
    throw new Error("a current chat session is required to start OAuth");
  }
  const projectId = optionalText(input.caller.projectId, 200);
  const offer = await evaluateBrokeredOffer({
    adapter,
    projectId,
    clients: deps.clients,
    logger: deps.logger,
  });
  if (!offer.available) {
    throw new Error(
      `One-click sign-in is not set up for ${BROKERED_ADAPTER_LABELS[adapter]}. Connect with your own app instead.`,
    );
  }
  if (!offer.offer) {
    throw new Error(offer.reason);
  }
  const client = findConnectionClientById(offer.clientId, deps.clients);
  if (!client) {
    throw new Error(
      `One-click sign-in for ${BROKERED_ADAPTER_LABELS[adapter]} is not available right now. Please try again, or connect with your own app.`,
    );
  }

  const capabilities = resolveRequestedBrokeredCapabilities(adapter, offer.capabilities, input.options);
  const { returnHost, brokeredCallbackUrl } = brokeredReturnHost(adapter, deps.callbackUrlOverride, deps.env);
  const intentId = (deps.stateToken ?? newOAuthState)();
  if (!isValidBrokeredIntentId(intentId)) {
    throw new Error("generated connection intent id is invalid");
  }
  const pkce = generatePkcePair();
  const now = (deps.now ?? Date.now)();
  const loginHint = optionalEmail(input.existingItem?.metadata.provenance?.accountHint);

  let started: Awaited<ReturnType<ConnectionClientRegistration["start"]>>;
  try {
    started = await withTimeout(
      async (signal) =>
        await client.start({
          adapter,
          capabilities,
          pkceChallenge: pkce.challenge,
          returnHost,
          intentId,
          ...(loginHint ? { loginHint } : {}),
          signal,
        }),
      { timeoutMs: deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS, label: `connection-client-start:${adapter}` },
    );
  } catch (error) {
    const code = safeBrokeredErrorCode(error, "start_failed");
    deps.logger?.warn(`[connections:${adapter}] brokered start failed code=${code}`);
    if (code === "host_not_verified") {
      // oxlint-disable-next-line preserve-caught-error -- omit raw client error to avoid leaking secrets or blobs.
      throw new Error("This installation's web address is not verified for one-click sign-in yet.");
    }
    if (code === "instance_disabled") {
      // oxlint-disable-next-line preserve-caught-error -- omit raw client error to avoid leaking secrets or blobs.
      throw new Error("One-click sign-in is turned off for this installation.");
    }
    if (code === "rate_limited") {
      // oxlint-disable-next-line preserve-caught-error -- omit raw client error to avoid leaking secrets or blobs.
      throw new Error("Too many sign-in attempts. Please wait a moment and try again.");
    }
    // oxlint-disable-next-line preserve-caught-error -- omit raw client error to avoid leaking secrets or blobs.
    throw new Error(`Could not start ${BROKERED_ADAPTER_LABELS[adapter]} sign-in. Please try again.`);
  }

  const authorizationUrl = validateAuthorizationUrl(started?.authorizationUrl);
  const defaultExpiry = now + INTENT_TTL_MS;
  const remoteExpiry =
    typeof started?.expiresAt === "number" && Number.isFinite(started.expiresAt) && started.expiresAt > now
      ? started.expiresAt
      : defaultExpiry;
  const expiresAt = Math.min(defaultExpiry, remoteExpiry);

  const googleServices =
    adapter === "google-workspace"
      ? capabilities
          .map((cap) => CAPABILITY_TO_GOOGLE_SERVICE[cap])
          .filter((service): service is string => Boolean(service))
      : undefined;

  deps.store.prune(now);
  deps.store.create({
    id: intentId,
    adapter,
    sessionKey,
    agentId: optionalText(input.caller.agentId, 200),
    projectId,
    origin: normalizeConnectionOrigin(input.caller.origin),
    credentialItemId: input.existingItem?.id ?? "",
    options: {
      clientKind: "brokered",
      clientId: client.id,
      pkceVerifier: pkce.verifier,
      capabilities,
      ...(googleServices ? { services: googleServices } : {}),
    },
    scopes: [],
    callbackUrl: brokeredCallbackUrl,
    status: "pending",
    expiresAt,
    createdAt: now,
    updatedAt: now,
  });

  return {
    connectionId: intentId,
    authorizationUrl,
    expiresAt,
    clientKind: "brokered",
    capabilities,
  };
}

export type BrokeredCallbackDependencies = {
  store: ConnectionOAuthIntentStore;
  vault: () => Promise<VaultService>;
  deliver: ConnectionDelivery;
  clients?: readonly ConnectionClientRegistration[];
  now?: () => number;
  requestTimeoutMs?: number;
  logger?: Logger;
};

async function deliverBrokeredStatus(
  deps: BrokeredCallbackDependencies,
  intent: ConnectionOAuthIntent,
  adapter: ConnectionClientAdapterId,
  status: "connected" | "failed",
): Promise<void> {
  const label = BROKERED_ADAPTER_LABELS[adapter];
  const connected = status === "connected";
  const services =
    adapter === "google-workspace" && Array.isArray(intent.options.services)
      ? intent.options.services.filter((entry): entry is string => typeof entry === "string")
      : undefined;
  try {
    await deps.deliver({
      sessionKey: intent.sessionKey,
      idempotencyKey: `${adapter}:${intent.id}:${status}`,
      input: {
        kind: "system",
        type: "connection-status",
        text: connected
          ? intent.accountHint
            ? `${label} connected as ${intent.accountHint}`
            : `${label} connected`
          : `${label} connection was not completed. Restart setup from this chat.`,
        severity: connected ? "info" : "error",
        rollupKey: `connection:${adapter}`,
        data: {
          adapter,
          provider: label,
          status,
          clientKind: "brokered",
          ...(connected && intent.credentialItemId
            ? {
                connectionRef: {
                  source: "connection",
                  provider: "player-one",
                  adapter,
                  id: intent.credentialItemId,
                },
              }
            : {}),
          ...(intent.accountHint ? { accountEmail: intent.accountHint } : {}),
          ...(services ? { services } : {}),
          ...(!connected && intent.errorCode ? { errorCode: intent.errorCode } : {}),
        },
      },
      ...(intent.origin ? { origin: intent.origin } : {}),
    });
  } catch (error) {
    deps.logger?.warn(
      `[connections:${adapter}] brokered status delivery failed: ${error instanceof Error ? error.name : "error"}`,
    );
  }
}

async function ensureBrokeredGrants(
  service: VaultService,
  adapter: ConnectionClientAdapterId,
  intent: ConnectionOAuthIntent,
  item: VaultStoredItem,
): Promise<void> {
  const management = connectionOperatorContext(item.projectId);
  await service.grantItem(management, {
    itemId: item.id,
    principalType: "integration",
    principalId: adapter,
    projectId: item.projectId,
    actions: ["use"],
  });
  if (intent.agentId) {
    if (isConnectionOwnerAgent(intent.agentId)) {
      await service
        .grantItem(management, {
          itemId: item.id,
          principalType: "main-agent",
          projectId: item.projectId,
          actions: ["discover", "use"],
        })
        .catch(() => undefined);
    }
    await service
      .grantItem(management, {
        itemId: item.id,
        principalType: "agent",
        principalId: intent.agentId,
        projectId: item.projectId,
        actions: ["discover", "use"],
      })
      .catch(() => undefined);
  }
}

function brokeredSourceType(adapter: ConnectionClientAdapterId): string {
  return `${adapter}-brokered-oauth`;
}

export function brokeredIntentSourceId(adapter: ConnectionClientAdapterId, intentId: string): string {
  return `${brokeredSourceType(adapter)}:${intentId}`;
}

function metadataHasBrokeredIntent(
  adapter: ConnectionClientAdapterId,
  metadata: VaultItemMetadata,
  intentId: string,
): boolean {
  const expected = brokeredIntentSourceId(adapter, intentId);
  return (
    metadata.provenance?.sourceId === expected ||
    metadata.provenance?.sources?.some((source) => source.sourceId === expected) === true
  );
}

function brokeredItemMetadata(input: {
  adapter: ConnectionClientAdapterId;
  intentId: string;
  accountEmail?: string;
  existing?: VaultItemMetadata;
}): VaultItemMetadata {
  const label = BROKERED_ADAPTER_LABELS[input.adapter];
  const noun = ADAPTER_ACCOUNT_NOUN[input.adapter];
  const existingTags = input.existing?.tags ?? [];
  const tags = [
    ...new Set([
      ...existingTags.filter((tag) => tag !== "oauth-client"),
      ...ADAPTER_CONNECTED_TAGS[input.adapter],
    ]),
  ];
  const provenance = input.existing?.provenance;
  const primary =
    provenance?.sourceId && provenance.sourceType
      ? [{ sourceType: provenance.sourceType, sourceId: provenance.sourceId, sourceName: provenance.sourceName }]
      : [];
  const intentSource = {
    sourceType: brokeredSourceType(input.adapter),
    sourceId: brokeredIntentSourceId(input.adapter, input.intentId),
    sourceName: `${label} OAuth`,
  };
  const sources = [...new Map([...primary, ...(provenance?.sources ?? []), intentSource].map((s) => [s.sourceId, s])).values()];
  return {
    ...input.existing,
    title: input.accountEmail ? `${noun} (${input.accountEmail})` : (input.existing?.title ?? noun),
    description: `Connected ${label} account`,
    kind: "oauth-bundle",
    exposure: "secure-only",
    tags,
    aliases: input.existing?.aliases ?? [label.toLowerCase()],
    provenance: {
      ...provenance,
      sourceType: intentSource.sourceType,
      sourceId: intentSource.sourceId,
      sourceName: intentSource.sourceName,
      sources,
      provider: input.adapter,
      accountHint: input.accountEmail ?? provenance?.accountHint,
      consumers: [...new Set([...(provenance?.consumers ?? []), input.adapter])],
    },
  };
}

async function recoverStoredBrokeredConnection(
  service: VaultService,
  store: ConnectionOAuthIntentStore,
  intent: ConnectionOAuthIntent,
  adapter: ConnectionClientAdapterId,
  now: number,
): Promise<{ intent: ConnectionOAuthIntent; accountHint?: string } | undefined> {
  const management = connectionOperatorContext(intent.projectId);
  let matched: VaultStoredItem | undefined;
  if (intent.credentialItemId) {
    try {
      const candidate = await service.getManagedItem(management, intent.credentialItemId);
      if (
        candidate.status === "active" &&
        candidate.metadata.kind === "oauth-bundle" &&
        candidate.metadata.provenance?.provider === adapter &&
        metadataHasBrokeredIntent(adapter, candidate.metadata, intent.id)
      ) {
        matched = candidate;
      }
    } catch {
      // Fall through to scan below if item id wasn't found.
    }
  }
  if (!matched) {
    const items = await service.listItems(management);
    matched = items.find(
      (item) =>
        item.status === "active" &&
        item.metadata.kind === "oauth-bundle" &&
        item.metadata.provenance?.provider === adapter &&
        metadataHasBrokeredIntent(adapter, item.metadata, intent.id),
    );
  }
  if (!matched) {
    return undefined;
  }
  const updatedIntent =
    intent.credentialItemId !== matched.id ? store.updateCredentialItemId(intent, matched.id, now) : intent;
  await ensureBrokeredGrants(service, adapter, updatedIntent, matched);
  return {
    intent: updatedIntent,
    accountHint: optionalEmail(matched.metadata.provenance?.accountHint),
  };
}

async function finishBrokeredIntent(
  deps: BrokeredCallbackDependencies,
  intent: ConnectionOAuthIntent,
  adapter: ConnectionClientAdapterId,
  status: "complete" | "failed" | "expired",
  detail: { accountHint?: string; errorCode?: string } = {},
): Promise<void> {
  const terminal = deps.store.finish(intent, {
    status,
    now: (deps.now ?? Date.now)(),
    accountHint: detail.accountHint,
    errorCode: detail.errorCode,
  });
  await deliverBrokeredStatus(deps, terminal, adapter, status === "complete" ? "connected" : "failed");
}

export async function handleBrokeredOAuthCallback(
  callback: BrokeredOAuthCallbackInput,
  deps: BrokeredCallbackDependencies,
): Promise<BrokeredOAuthCallbackResult> {
  const intentId = typeof callback.intent === "string" ? callback.intent.trim() : "";
  if (!isValidBrokeredIntentId(intentId)) {
    return { location: brokeredResultLocation("invalid") };
  }
  const existing = deps.store.getById(intentId);
  if (!existing || existing.options.clientKind !== "brokered" || !isBrokeredAdapterId(existing.adapter)) {
    return { location: brokeredResultLocation("not_found") };
  }
  const adapter = existing.adapter;
  const now = (deps.now ?? Date.now)();

  if (existing.status === "complete") {
    await deliverBrokeredStatus(deps, existing, adapter, "connected");
    return { location: brokeredResultLocation("connected", adapter) };
  }
  if (existing.status === "failed" || existing.status === "expired") {
    await deliverBrokeredStatus(deps, existing, adapter, "failed");
    return { location: brokeredResultLocation(existing.status === "expired" ? "expired" : "failed", adapter) };
  }
  if (existing.expiresAt <= now) {
    await finishBrokeredIntent(deps, existing, adapter, "expired", { errorCode: "expired" });
    return { location: brokeredResultLocation("expired", adapter) };
  }

  const claimed = deps.store.claim(adapter, existing.id, now, PROCESSING_LEASE_MS);
  if (!claimed) {
    return { location: brokeredResultLocation("in_progress", adapter) };
  }

  if (callback.error) {
    const normalizedError = callback.error.trim().toLowerCase();
    const errorCode =
      normalizedError === "access_denied"
        ? "access_denied"
        : normalizedError === "provider_error"
          ? "provider_error"
          : "oauth_denied";
    await finishBrokeredIntent(deps, claimed, adapter, "failed", { errorCode });
    return { location: brokeredResultLocation(errorCode === "access_denied" ? "denied" : "failed", adapter) };
  }

  const handle = typeof callback.handle === "string" ? callback.handle.trim() : "";
  if (!isValidBrokeredHandle(handle)) {
    await finishBrokeredIntent(deps, claimed, adapter, "failed", { errorCode: "missing_handle" });
    return { location: brokeredResultLocation("failed", adapter) };
  }

  const service = await deps.vault();
  try {
    const recovered = await recoverStoredBrokeredConnection(service, deps.store, claimed, adapter, now);
    if (recovered) {
      await finishBrokeredIntent(deps, recovered.intent, adapter, "complete", { accountHint: recovered.accountHint });
      return { location: brokeredResultLocation("connected", adapter) };
    }

    const clientId = typeof claimed.options.clientId === "string" ? claimed.options.clientId.trim().toLowerCase() : "";
    const pkceVerifier = typeof claimed.options.pkceVerifier === "string" ? claimed.options.pkceVerifier.trim() : "";
    if (!clientId || !pkceVerifier) {
      throw new Error("corrupt_intent");
    }
    const client = findConnectionClientById(clientId, deps.clients);
    if (!client) {
      throw Object.assign(new Error("client unavailable"), { code: "unavailable" });
    }

    const collected = await withTimeout(
      async (signal) =>
        await client.collect({
          adapter,
          handle,
          pkceVerifier,
          signal,
        }),
      { timeoutMs: deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS, label: `connection-client-collect:${adapter}` },
    );

    const blob = normalizeOpaqueBlob(collected?.connection); // secret-scan-ok
    const scopes = normalizeBrokeredScopes(collected?.scopes);
    const capabilities = normalizeBrokeredCapabilities(collected?.capabilities);
    const accountEmail = optionalEmail(collected?.account?.email);
    const accountId = optionalText(collected?.account?.id, 256);
    if (!blob || !scopes || !capabilities) {
      throw Object.assign(new Error("invalid collect payload"), { code: "invalid_connection" });
    }

    const bundle = serializeBrokeredConnectionBundle({
      provider: adapter,
      clientId: client.id,
      connection: blob,
      scopes,
      capabilities,
      ...(accountEmail ? { accountEmail } : {}),
      ...(accountId ? { accountId } : {}),
    });

    const management = connectionOperatorContext(claimed.projectId);
    let stored: VaultStoredItem;
    try {
      if (claimed.credentialItemId) {
        const current = await service.getManagedItem(management, claimed.credentialItemId);
        stored = await service.replaceItem(management, current.id, {
          metadata: brokeredItemMetadata({
            adapter,
            intentId: claimed.id,
            accountEmail,
            existing: current.metadata,
          }),
          material: bundle,
        });
      } else {
        stored = await service.createItem(management, {
          metadata: brokeredItemMetadata({ adapter, intentId: claimed.id, accountEmail }),
          material: bundle,
          ...(claimed.agentId
            ? {
                creator: {
                  principalType: "agent",
                  principalId: claimed.agentId,
                  projectId: claimed.projectId,
                },
                initialAccess: "creator",
              }
            : {}),
        });
      }
    } finally {
      bundle.fill(0);
    }

    const withItem =
      claimed.credentialItemId !== stored.id
        ? deps.store.updateCredentialItemId(claimed, stored.id, (deps.now ?? Date.now)())
        : claimed;
    await ensureBrokeredGrants(service, adapter, withItem, stored);
    await finishBrokeredIntent(deps, withItem, adapter, "complete", { accountHint: accountEmail });
    return { location: brokeredResultLocation("connected", adapter) };
  } catch (error) {
    try {
      const recovered = await recoverStoredBrokeredConnection(
        service,
        deps.store,
        claimed,
        adapter,
        (deps.now ?? Date.now)(),
      );
      if (recovered) {
        await finishBrokeredIntent(deps, recovered.intent, adapter, "complete", { accountHint: recovered.accountHint });
        return { location: brokeredResultLocation("connected", adapter) };
      }
    } catch {
      // Continue to bounded failure path.
    }
    const errorCode = safeBrokeredErrorCode(error, "connection_failed");
    deps.logger?.warn(`[connections:${adapter}] brokered OAuth callback failed: ${errorCode}`);
    await finishBrokeredIntent(deps, claimed, adapter, "failed", { errorCode });
    return { location: brokeredResultLocation("failed", adapter) };
  }
}

/**
 * Disconnects a brokered Vault item fail-safely:
 * 1. Calls `client.revoke({ adapter, connection })` first.
 * 2. If `revoke` throws for any reason (including `rate_limited` or missing client),
 *    keeps the Vault item and its grants untouched and throws so the caller knows
 *    disconnect did not finish and can retry.
 * 3. Only after `revoke` succeeds, evicts cache, revokes grants, and deletes the Vault item.
 */
export async function disconnectBrokeredConnection(input: {
  adapter: ConnectionClientAdapterId;
  service: VaultService;
  item: VaultStoredItem;
  material: Buffer;
  ref: VaultRef;
  clients?: readonly ConnectionClientRegistration[];
  projector?: BrokeredAccessTokenProjector;
  revokeIntegrationGrants: () => Promise<void>;
  requestTimeoutMs?: number;
  logger?: Logger;
}): Promise<Record<string, unknown>> {
  const { adapter, service, item, ref } = input;
  const label = BROKERED_ADAPTER_LABELS[adapter];
  const bundle = parseBrokeredConnectionBundle(input.material, adapter);
  const client = findConnectionClientById(bundle.clientId, input.clients);
  if (!client) {
    input.logger?.warn(`[connections:${adapter}] brokered revoke blocked: client unavailable`);
    throw new Error(`Could not finish disconnecting ${label} right now. Please try again.`);
  }
  try {
    await withTimeout(
      async (signal) =>
        await client.revoke({
          adapter,
          connection: bundle.connection,
          signal,
        }),
      { timeoutMs: input.requestTimeoutMs ?? REQUEST_TIMEOUT_MS, label: `connection-client-revoke:${adapter}` },
    );
  } catch (error) {
    const code = safeBrokeredErrorCode(error, "revoke_failed");
    input.logger?.warn(`[connections:${adapter}] brokered revoke failed code=${code}; Vault item kept`);
    // oxlint-disable-next-line preserve-caught-error -- omit raw client error to avoid leaking blobs or tokens.
    throw new Error(`Could not finish disconnecting ${label}. Please try again.`);
  }

  input.projector?.evict(item.id);
  await input.revokeIntegrationGrants();
  const management = connectionOperatorContext(item.projectId);
  await service.deleteItem(management, item.id, { force: true });
  return { status: "disconnected", credentialRef: ref, remoteRevocation: "revoked" };
}
