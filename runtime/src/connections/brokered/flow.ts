import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { withTimeout } from "../../infra/timeout.js";
import type {
  ConnectionClientAdapterId,
  ConnectionClientCapability,
  ConnectionClientRegistration,
} from "../../plugins/types.js";
import type { VaultService } from "../../vault/service.js";
import type { VaultItemMetadata, VaultRef, VaultStoredItem } from "../../vault/types.js";
import { canonicalHttpsUrl, resolveConnectionCallbackUrl } from "../callback-url.js";
import { ConnectionFailure } from "../failures.js";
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
  BrokeredFinishInspectInput,
  BrokeredFinishInspectResult,
  BrokeredFinishSubmitInput,
  BrokeredFinishSubmitResult,
  BrokeredOAuthCallbackInput,
  BrokeredOAuthCallbackResult,
  ConnectionCallerContext,
  ConnectionDelivery,
  ConnectionOAuthIntent,
} from "../types.js";
import {
  BROKERED_CLIENT_TAG,
  BROKERED_PENDING_TAG,
  isBrokeredAdapterId,
  isBrokeredCapability,
  normalizeBrokeredCapabilities,
  normalizeBrokeredScopes,
  normalizeOpaqueBlob,
  parseBrokeredConnectionBundle,
  serializeBrokeredConnectionBundle,
} from "./bundle.js";
import { BROKERED_ADAPTER_LABELS, evaluateBrokeredOffer, findConnectionClientById } from "./client-registry.js";
import { safeBrokeredErrorCode } from "./errors.js";
import { generatePkcePair, isValidBrokeredHandle, isValidBrokeredIntentId } from "./pkce.js";
import type { BrokeredAccessTokenProjector } from "./projector.js";

export const BROKERED_CALLBACK_PATH = "/oauth/brokered/callback";
export const BROKERED_FINISH_PATH = "/oauth/brokered/finish";
export const BROKERED_RESULT_PATH = "/oauth/brokered/result";
export const BROKERED_SPA_FINISH_PATH = "/connections/finish";
export const BROKERED_CONFIRM_COOKIE_NAME = "__Host-cfin";

const INTENT_TTL_MS = 15 * 60_000;
export const PENDING_CONFIRM_TTL_MS = 10 * 60_000;
const PENDING_CONFIRM_TTL_SECONDS = Math.floor(PENDING_CONFIRM_TTL_MS / 1_000);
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

const PROVIDER_ACCOUNT_NAMES: Readonly<Record<ConnectionClientAdapterId, string>> = {
  "google-workspace": "Google",
  "microsoft-365": "Microsoft",
  onedrive: "Microsoft",
  dropbox: "Dropbox",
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

export function brokeredCapabilityLabel(
  adapter: ConnectionClientAdapterId,
  capability: ConnectionClientCapability,
): string {
  if (capability === "email.send") {
    if (adapter === "google-workspace") {
      return "Send Gmail";
    }
    if (adapter === "microsoft-365") {
      return "Send Outlook mail";
    }
    return "Send email";
  }
  if (capability === "calendar") {
    return "Calendar";
  }
  if (capability === "drive.picked") {
    return "Drive files you pick";
  }
  if (capability === "storage") {
    if (adapter === "onedrive") {
      return "OneDrive files";
    }
    if (adapter === "dropbox") {
      return "Dropbox files";
    }
    return "File storage";
  }
  return capability;
}

export function brokeredLocalRemovalNotice(adapter: ConnectionClientAdapterId): string {
  const providerName = PROVIDER_ACCOUNT_NAMES[adapter];
  return `Remove from this install. Player One's connect service couldn't be reached, so also remove Player One from your ${providerName} account's permissions page.`;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function safeEqualText(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export function computeBrokeredFinishCsrf(cfin: string, intentId: string): string {
  return createHmac("sha256", cfin).update(`brokered-finish:${intentId}`).digest("base64url");
}

export function formatBrokeredConfirmCookie(cfin: string, maxAgeSeconds = PENDING_CONFIRM_TTL_SECONDS): string {
  return `${BROKERED_CONFIRM_COOKIE_NAME}=${cfin}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`;
}

export function clearBrokeredConfirmCookie(): string {
  return `${BROKERED_CONFIRM_COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}

export function readBrokeredConfirmCookie(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) {
    return undefined;
  }
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (!trimmed.startsWith(`${BROKERED_CONFIRM_COOKIE_NAME}=`)) {
      continue;
    }
    const value = trimmed.slice(BROKERED_CONFIRM_COOKIE_NAME.length + 1).trim();
    if (value && /^[A-Za-z0-9_-]{16,128}$/u.test(value)) {
      return value;
    }
  }
  return undefined;
}

export function brokeredFinishLocation(intentId: string): string {
  const params = new URLSearchParams({ intent: intentId });
  return `${BROKERED_FINISH_PATH}?${params.toString()}`;
}

export function brokeredSpaFinishLocation(intentId: string): string {
  const params = new URLSearchParams({ intent: intentId });
  return `${BROKERED_SPA_FINISH_PATH}?${params.toString()}`;
}

export function brokeredResultLocation(status: string, adapter?: string): string {
  const params = new URLSearchParams({ status });
  if (adapter && isBrokeredAdapterId(adapter)) {
    params.set("adapter", adapter);
  }
  return `${BROKERED_RESULT_PATH}?${params.toString()}`;
}

export function renderBrokeredResultPage(input: { status?: string | null; adapter?: string | null }): {
  statusCode: number;
  html: string;
} {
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
    case "cancelled":
      return {
        statusCode: 200,
        html: oauthCompletionHtml(
          "Connection cancelled",
          `${label} was not connected to this install. You can close this tab.`,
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

/**
 * Resolves the neutral capabilities requested for a brokered start from explicit options.
 * Never defaults to taking every offered capability when the caller omits its choice.
 */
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
    throw new Error(
      "Choose what to connect for Google Workspace before starting sign-in (for example: Gmail, Calendar, or Drive).",
    );
  }

  if (Array.isArray(options.capabilities) && options.capabilities.length > 0) {
    const requested = options.capabilities
      .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
      .filter((entry): entry is ConnectionClientCapability => isBrokeredCapability(entry) && offeredSet.has(entry));
    if (requested.length > 0) {
      return [...new Set(requested)];
    }
  }
  throw new Error(`Choose what to connect for ${BROKERED_ADAPTER_LABELS[adapter]} before starting sign-in.`);
}

function brokeredReturnHost(
  adapter: ConnectionClientAdapterId,
  callbackUrlOverride?: string,
  env?: NodeJS.ProcessEnv,
): {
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
        actions: ["discover", "use", "manage"],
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

function brokeredItemMetadata(input: {
  adapter: ConnectionClientAdapterId;
  intentId: string;
  accountEmail?: string;
  pending?: boolean;
  existing?: VaultItemMetadata;
}): VaultItemMetadata {
  const label = BROKERED_ADAPTER_LABELS[input.adapter];
  const noun = ADAPTER_ACCOUNT_NOUN[input.adapter];
  const existingTags = input.existing?.tags ?? [];
  const baseTags = existingTags.filter((tag) => tag !== "oauth-client" && tag !== BROKERED_PENDING_TAG);
  const tags = [
    ...new Set([
      ...baseTags,
      ...ADAPTER_CONNECTED_TAGS[input.adapter],
      ...(input.pending ? [BROKERED_PENDING_TAG] : []),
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
  const sources = [
    ...new Map([...primary, ...(provenance?.sources ?? []), intentSource].map((s) => [s.sourceId, s])).values(),
  ];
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

async function finishBrokeredIntent(
  deps: BrokeredCallbackDependencies,
  intent: ConnectionOAuthIntent,
  adapter: ConnectionClientAdapterId,
  status: "complete" | "failed" | "expired",
  detail: { accountHint?: string; errorCode?: string; options?: Record<string, unknown> } = {},
): Promise<void> {
  const terminal = deps.store.finish(intent, {
    status,
    now: (deps.now ?? Date.now)(),
    accountHint: detail.accountHint,
    errorCode: detail.errorCode,
    options: detail.options,
  });
  await deliverBrokeredStatus(deps, terminal, adapter, status === "complete" ? "connected" : "failed");
}

function readPendingConfirmFields(intent: ConnectionOAuthIntent): {
  pendingVaultItemId: string;
  pendingTargetItemId?: string;
  cfinHash: string;
  clientId: string;
  capabilities: ConnectionClientCapability[];
  accountEmail?: string;
} | null {
  if (intent.options.clientKind !== "brokered" || intent.options.pendingConfirm !== true) {
    return null;
  }
  const pendingVaultItemId =
    typeof intent.options.pendingVaultItemId === "string" ? intent.options.pendingVaultItemId.trim() : "";
  const cfinHash = typeof intent.options.cfinHash === "string" ? intent.options.cfinHash.trim() : "";
  const clientId = typeof intent.options.clientId === "string" ? intent.options.clientId.trim().toLowerCase() : "";
  const capabilities = normalizeBrokeredCapabilities(intent.options.capabilities) ?? [];
  if (!pendingVaultItemId || !cfinHash || !clientId) {
    return null;
  }
  const pendingTargetItemId =
    typeof intent.options.pendingTargetItemId === "string" && intent.options.pendingTargetItemId.trim()
      ? intent.options.pendingTargetItemId.trim()
      : undefined;
  const accountEmail = optionalEmail(intent.options.accountEmail);
  return {
    pendingVaultItemId,
    pendingTargetItemId,
    cfinHash,
    clientId,
    capabilities,
    accountEmail,
  };
}

async function revokeAndDeletePendingItem(
  deps: BrokeredCallbackDependencies,
  intent: ConnectionOAuthIntent,
  adapter: ConnectionClientAdapterId,
  pendingVaultItemId: string,
): Promise<void> {
  const service = await deps.vault();
  const management = connectionOperatorContext(intent.projectId);
  let material: Buffer | undefined;
  try {
    material = await service.readManagedMaterialForValidation(management, pendingVaultItemId);
    const bundle = parseBrokeredConnectionBundle(material, adapter);
    const client = findConnectionClientById(bundle.clientId, deps.clients);
    if (client) {
      try {
        await withTimeout(
          async (signal) =>
            await client.revoke({
              adapter,
              connection: bundle.connection,
              signal,
            }),
          { timeoutMs: deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS, label: `connection-client-revoke:${adapter}` },
        );
      } catch (error) {
        const code = safeBrokeredErrorCode(error, "revoke_failed");
        deps.logger?.warn(`[connections:${adapter}] pending brokered revoke failed code=${code}`);
      }
    }
  } catch {
    // Pending Vault item may already be gone.
  } finally {
    material?.fill(0);
  }
  await service.deleteItem(management, pendingVaultItemId, { force: true }).catch(() => undefined);
}

/** Deletes and revokes any pending brokered connections whose 10-minute confirmation window has elapsed. */
export async function sweepExpiredPendingBrokeredConnections(deps: BrokeredCallbackDependencies): Promise<number> {
  const now = (deps.now ?? Date.now)();
  const expired = deps.store.listExpiredPendingBrokered(now);
  let cleaned = 0;
  for (const intent of expired) {
    if (!isBrokeredAdapterId(intent.adapter)) {
      continue;
    }
    const adapter = intent.adapter;
    const claimed = deps.store.claim(adapter, intent.id, now, PROCESSING_LEASE_MS);
    if (!claimed) {
      continue;
    }
    const pending = readPendingConfirmFields(claimed);
    if (pending) {
      await revokeAndDeletePendingItem(deps, claimed, adapter, pending.pendingVaultItemId);
    }
    await finishBrokeredIntent(deps, claimed, adapter, "expired", {
      errorCode: "expired",
      options: { clientKind: "brokered", clientId: claimed.options.clientId },
    });
    cleaned += 1;
  }
  return cleaned;
}

export async function handleBrokeredOAuthCallback(
  callback: BrokeredOAuthCallbackInput,
  deps: BrokeredCallbackDependencies,
): Promise<BrokeredOAuthCallbackResult> {
  await sweepExpiredPendingBrokeredConnections(deps).catch(() => undefined);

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
  // Already collected and waiting for browser confirmation.
  if (existing.options.pendingConfirm === true) {
    if (existing.expiresAt <= now) {
      await sweepExpiredPendingBrokeredConnections(deps);
      return { location: brokeredResultLocation("expired", adapter) };
    }
    return { location: brokeredSpaFinishLocation(existing.id) };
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
    const clientId = typeof claimed.options.clientId === "string" ? claimed.options.clientId.trim().toLowerCase() : "";
    const pkceVerifier = typeof claimed.options.pkceVerifier === "string" ? claimed.options.pkceVerifier.trim() : "";
    if (!clientId || !pkceVerifier) {
      throw new Error("corrupt_intent");
    }
    const client = findConnectionClientById(clientId, deps.clients);
    if (!client) {
      throw Object.assign(new Error("client unavailable"), { code: "unavailable" });
    }

    // Collect immediately server-to-server within the broker's 60-second handle lifetime,
    // regardless of whether the browser currently has an Arc operator session.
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

    // Store encrypted in Vault as a PENDING item with zero grants and no announcement.
    // Nothing becomes live until the owner's signed-in browser confirms it with __Host-cfin.
    const management = connectionOperatorContext(claimed.projectId);
    let pendingItem: VaultStoredItem;
    try {
      pendingItem = await service.createItem(management, {
        metadata: brokeredItemMetadata({ adapter, intentId: claimed.id, accountEmail, pending: true }),
        material: bundle,
        initialAccess: "none",
      });
    } finally {
      bundle.fill(0);
    }

    const cfin = randomBytes(32).toString("base64url");
    const cfinHash = sha256Hex(cfin);
    const finishNow = (deps.now ?? Date.now)();
    const pendingExpiresAt = finishNow + PENDING_CONFIRM_TTL_MS;
    const googleServices =
      adapter === "google-workspace"
        ? capabilities
            .map((cap) => CAPABILITY_TO_GOOGLE_SERVICE[cap])
            .filter((entry): entry is string => Boolean(entry))
        : undefined;

    deps.store.markPendingConfirm(claimed, {
      options: {
        clientKind: "brokered",
        clientId: client.id,
        pendingConfirm: true,
        pendingVaultItemId: pendingItem.id,
        ...(claimed.credentialItemId ? { pendingTargetItemId: claimed.credentialItemId } : {}),
        cfinHash,
        capabilities,
        ...(accountEmail ? { accountEmail } : {}),
        ...(googleServices ? { services: googleServices } : {}),
      },
      expiresAt: pendingExpiresAt,
      now: finishNow,
    });

    return {
      location: brokeredSpaFinishLocation(claimed.id),
      setCookie: formatBrokeredConfirmCookie(cfin, PENDING_CONFIRM_TTL_SECONDS),
    };
  } catch (error) {
    const errorCode = safeBrokeredErrorCode(error, "connection_failed");
    deps.logger?.warn(`[connections:${adapter}] brokered OAuth callback failed: ${errorCode}`);
    await finishBrokeredIntent(deps, claimed, adapter, "failed", { errorCode });
    return { location: brokeredResultLocation("failed", adapter) };
  }
}

/**
 * Inspects a pending brokered connection for the confirm page (GET /oauth/brokered/finish).
 * Never binds the connection. If the browser-binding cookie (`__Host-cfin`) is missing or
 * wrong, burns the pending Vault item and revokes it at the client immediately.
 */
export async function inspectBrokeredFinish(
  input: BrokeredFinishInspectInput,
  deps: BrokeredCallbackDependencies,
): Promise<BrokeredFinishInspectResult> {
  await sweepExpiredPendingBrokeredConnections(deps).catch(() => undefined);

  const intentId = typeof input.intent === "string" ? input.intent.trim() : "";
  if (!isValidBrokeredIntentId(intentId)) {
    return { kind: "not_found" };
  }
  const existing = deps.store.getById(intentId);
  if (!existing || existing.options.clientKind !== "brokered" || !isBrokeredAdapterId(existing.adapter)) {
    return { kind: "not_found" };
  }
  const adapter = existing.adapter;
  const label = BROKERED_ADAPTER_LABELS[adapter];
  if (existing.status === "complete") {
    return { kind: "already_complete", adapter, label, clearCookie: true };
  }
  if (existing.status === "expired") {
    return { kind: "expired", adapter, label, clearCookie: true };
  }
  if (existing.status === "failed") {
    return { kind: "not_found", clearCookie: true };
  }
  const pending = readPendingConfirmFields(existing);
  if (!pending) {
    return { kind: "not_found" };
  }

  const now = (deps.now ?? Date.now)();
  if (existing.expiresAt <= now) {
    const claimed = deps.store.claim(adapter, existing.id, now, PROCESSING_LEASE_MS);
    if (claimed) {
      await revokeAndDeletePendingItem(deps, claimed, adapter, pending.pendingVaultItemId);
      await finishBrokeredIntent(deps, claimed, adapter, "expired", {
        errorCode: "expired",
        options: { clientKind: "brokered", clientId: pending.clientId },
      });
    }
    return { kind: "expired", adapter, label, clearCookie: true };
  }

  // Browser binding check: a finish URL opened in another browser (missing or wrong __Host-cfin)
  // fails immediately, burns the pending result, and revokes it at the client.
  const cfin = typeof input.cfinCookie === "string" ? input.cfinCookie.trim() : "";
  if (!cfin || !safeEqualText(sha256Hex(cfin), pending.cfinHash)) {
    const claimed = deps.store.claim(adapter, existing.id, now, PROCESSING_LEASE_MS);
    if (claimed) {
      await revokeAndDeletePendingItem(deps, claimed, adapter, pending.pendingVaultItemId);
      await finishBrokeredIntent(deps, claimed, adapter, "failed", {
        errorCode: "browser_mismatch",
        options: { clientKind: "brokered", clientId: pending.clientId },
      });
    }
    return { kind: "browser_mismatch", adapter, label, clearCookie: true };
  }

  if (!input.isOperatorSession) {
    return { kind: "sign_in_required", intentId: existing.id, adapter, label };
  }

  return {
    kind: "confirm",
    intentId: existing.id,
    adapter,
    label,
    ...(pending.accountEmail ? { accountEmail: pending.accountEmail } : {}),
    capabilities: pending.capabilities,
    csrfToken: computeBrokeredFinishCsrf(cfin, existing.id),
  };
}

/**
 * Confirms or cancels a pending brokered connection (POST /oauth/brokered/finish).
 * Requires a valid operator session for this install, a matching `__Host-cfin` cookie,
 * and a valid CSRF token bound to `__Host-cfin` + `intentId`.
 */
export async function submitBrokeredFinish(
  input: BrokeredFinishSubmitInput,
  deps: BrokeredCallbackDependencies,
): Promise<BrokeredFinishSubmitResult> {
  await sweepExpiredPendingBrokeredConnections(deps).catch(() => undefined);

  if (!input.isOperatorSession) {
    return { kind: "unauthorized" };
  }
  const intentId = typeof input.intent === "string" ? input.intent.trim() : "";
  if (!isValidBrokeredIntentId(intentId)) {
    return { kind: "not_found" };
  }
  const existing = deps.store.getById(intentId);
  if (!existing || existing.options.clientKind !== "brokered" || !isBrokeredAdapterId(existing.adapter)) {
    return { kind: "not_found" };
  }
  const adapter = existing.adapter;
  const label = BROKERED_ADAPTER_LABELS[adapter];
  if (existing.status === "expired") {
    return { kind: "expired", adapter, label, clearCookie: true };
  }
  if (existing.status !== "pending") {
    return { kind: "not_found" };
  }
  const pending = readPendingConfirmFields(existing);
  if (!pending) {
    return { kind: "not_found" };
  }

  const now = (deps.now ?? Date.now)();
  if (existing.expiresAt <= now) {
    const claimed = deps.store.claim(adapter, existing.id, now, PROCESSING_LEASE_MS);
    if (claimed) {
      await revokeAndDeletePendingItem(deps, claimed, adapter, pending.pendingVaultItemId);
      await finishBrokeredIntent(deps, claimed, adapter, "expired", {
        errorCode: "expired",
        options: { clientKind: "brokered", clientId: pending.clientId },
      });
    }
    return { kind: "expired", adapter, label, clearCookie: true };
  }

  const cfin = typeof input.cfinCookie === "string" ? input.cfinCookie.trim() : "";
  if (!cfin || !safeEqualText(sha256Hex(cfin), pending.cfinHash)) {
    const claimed = deps.store.claim(adapter, existing.id, now, PROCESSING_LEASE_MS);
    if (claimed) {
      await revokeAndDeletePendingItem(deps, claimed, adapter, pending.pendingVaultItemId);
      await finishBrokeredIntent(deps, claimed, adapter, "failed", {
        errorCode: "browser_mismatch",
        options: { clientKind: "brokered", clientId: pending.clientId },
      });
    }
    return { kind: "browser_mismatch", adapter, label, clearCookie: true };
  }

  const csrfToken = typeof input.csrfToken === "string" ? input.csrfToken.trim() : "";
  const expectedCsrf = computeBrokeredFinishCsrf(cfin, existing.id);
  if (!csrfToken || !safeEqualText(csrfToken, expectedCsrf)) {
    return { kind: "invalid_csrf" };
  }

  const action = input.action === "cancel" ? "cancel" : input.action === "confirm" ? "confirm" : "";
  if (!action) {
    return { kind: "invalid_csrf" };
  }

  const claimed = deps.store.claim(adapter, existing.id, now, PROCESSING_LEASE_MS);
  if (!claimed) {
    return { kind: "not_found" };
  }

  if (action === "cancel") {
    await revokeAndDeletePendingItem(deps, claimed, adapter, pending.pendingVaultItemId);
    await finishBrokeredIntent(deps, claimed, adapter, "failed", {
      errorCode: "cancelled",
      options: { clientKind: "brokered", clientId: pending.clientId },
    });
    return { kind: "cancelled", adapter, label, clearCookie: true };
  }

  // Confirm: bind the pending Vault item, grant integration + agent access, and announce.
  const service = await deps.vault();
  const management = connectionOperatorContext(claimed.projectId);
  let material: Buffer | undefined;
  try {
    material = await service.readManagedMaterialForValidation(management, pending.pendingVaultItemId);
    let stored: VaultStoredItem;
    if (pending.pendingTargetItemId) {
      const target = await service.getManagedItem(management, pending.pendingTargetItemId);
      stored = await service.replaceItem(management, target.id, {
        metadata: brokeredItemMetadata({
          adapter,
          intentId: claimed.id,
          accountEmail: pending.accountEmail,
          pending: false,
          existing: target.metadata,
        }),
        material,
      });
      await service.deleteItem(management, pending.pendingVaultItemId, { force: true }).catch(() => undefined);
    } else {
      const pendingItem = await service.getManagedItem(management, pending.pendingVaultItemId);
      stored = await service.replaceItem(management, pendingItem.id, {
        metadata: brokeredItemMetadata({
          adapter,
          intentId: claimed.id,
          accountEmail: pending.accountEmail,
          pending: false,
          existing: pendingItem.metadata,
        }),
        material,
      });
    }

    const withItem =
      claimed.credentialItemId !== stored.id
        ? deps.store.updateCredentialItemId(claimed, stored.id, (deps.now ?? Date.now)())
        : claimed;
    await ensureBrokeredGrants(service, adapter, withItem, stored);
    const googleServices =
      adapter === "google-workspace"
        ? pending.capabilities
            .map((cap) => CAPABILITY_TO_GOOGLE_SERVICE[cap])
            .filter((entry): entry is string => Boolean(entry))
        : undefined;
    await finishBrokeredIntent(deps, withItem, adapter, "complete", {
      accountHint: pending.accountEmail,
      options: {
        clientKind: "brokered",
        clientId: pending.clientId,
        capabilities: pending.capabilities,
        ...(googleServices ? { services: googleServices } : {}),
      },
    });
    return {
      kind: "connected",
      adapter,
      label,
      ...(pending.accountEmail ? { accountEmail: pending.accountEmail } : {}),
      clearCookie: true,
    };
  } catch (error) {
    const errorCode = safeBrokeredErrorCode(error, "connection_failed");
    deps.logger?.warn(`[connections:${adapter}] brokered finish bind failed: ${errorCode}`);
    await finishBrokeredIntent(deps, claimed, adapter, "failed", {
      errorCode,
      options: { clientKind: "brokered", clientId: pending.clientId },
    });
    return { kind: "not_found" };
  } finally {
    material?.fill(0);
  }
}

/**
 * Disconnects a brokered Vault item fail-safely:
 * 1. If the registered client is present, calls `client.revoke({ adapter, connection })` first.
 *    If `revoke` throws for any reason (including `rate_limited`), keeps the Vault item and its
 *    grants untouched and throws so the caller knows disconnect did not finish and can retry.
 *    `localOnly` is ignored while the client is registered.
 * 2. If no client is registered for the item's `clientId`:
 *    - Without `localOnly: true`, refuses with `ConnectionFailure("client_unavailable", ...)` and
 *      keeps the Vault item untouched until the person explicitly confirms local removal.
 *    - With `localOnly: true`, removes the Vault item and its grants locally.
 * 3. Only after `revoke` succeeds (or explicit local removal when no client is registered),
 *    evicts cache, revokes grants, and deletes the Vault item.
 */
export async function disconnectBrokeredConnection(input: {
  adapter: ConnectionClientAdapterId;
  service: VaultService;
  item: VaultStoredItem;
  material: Buffer;
  ref: VaultRef;
  localOnly?: boolean;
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
    if (input.localOnly !== true) {
      input.logger?.warn(`[connections:${adapter}] brokered revoke blocked: client unavailable`);
      throw new ConnectionFailure("client_unavailable", brokeredLocalRemovalNotice(adapter), adapter);
    }
    input.projector?.evict(item.id);
    await input.revokeIntegrationGrants();
    const management = connectionOperatorContext(item.projectId);
    await service.deleteItem(management, item.id, { force: true });
    return { status: "disconnected", credentialRef: ref, remoteRevocation: "skipped_client_unavailable" };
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
