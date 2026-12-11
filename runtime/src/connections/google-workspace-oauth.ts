import type { ConnectionClientRegistration } from "../plugins/types.js";
import type { VaultAuthorizationContext, VaultUseBinding, VaultUseSession } from "../vault/types.js";
import { isBrokeredConnectionBundle, parseBrokeredConnectionBundle } from "./brokered/bundle.js";
import { BrokeredAccessTokenProjector, type BrokeredBlobWriteBack } from "./brokered/projector.js";
import { ConnectionFailure } from "./failures.js";

export type GoogleWorkspaceMaterialProjectionInput = {
  material: Buffer; // secret-scan-ok
  binding: VaultUseBinding;
  session: VaultUseSession;
  context: VaultAuthorizationContext;
};

export const GOOGLE_WORKSPACE_BROKER_CONSUMER = "google-workspace";
export const GOOGLE_WORKSPACE_TOKEN_ENV = "GOOGLE_WORKSPACE_CLI_TOKEN";

const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const GOOGLE_WORKSPACE_BUNDLE_VERSION = 1;
const DEFAULT_REFRESH_SKEW_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
const MAX_ACCESS_TOKEN_LIFETIME_SECONDS = 24 * 60 * 60;

export type GoogleWorkspaceOAuthBundleInput = {
  clientId: string; // secret-scan-ok
  clientSecret: string; // secret-scan-ok
  refreshToken: string; // secret-scan-ok
  scopes: string[];
  accountEmail?: string;
};

type GoogleWorkspaceOAuthBundle = GoogleWorkspaceOAuthBundleInput & {
  version: typeof GOOGLE_WORKSPACE_BUNDLE_VERSION;
  provider: typeof GOOGLE_WORKSPACE_BROKER_CONSUMER;
};

type TokenResponse = {
  access_token?: unknown; // secret-scan-ok
  expires_in?: unknown;
  token_type?: unknown;
  error?: unknown;
};

type CachedAccessToken = {
  itemId: string;
  itemVersion: number;
  token: Buffer; // secret-scan-ok
  expiresAt: number;
  cleanupTimer?: ReturnType<typeof setTimeout>;
};

type GoogleWorkspaceAccessTokenProjectorOptions = {
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  refreshSkewMs?: number;
  requestTimeoutMs?: number;
  connectionClients?: readonly ConnectionClientRegistration[];
  writeBack?: BrokeredBlobWriteBack;
  brokeredProjector?: BrokeredAccessTokenProjector;
  logger?: { warn(message: string): void };
};

type GoogleWorkspaceProjectedAccessToken = {
  token: Buffer; // secret-scan-ok: short-lived trusted runtime projection
  expiresAt: number;
};

function requiredSecret(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim();
  // oxlint-disable-next-line no-control-regex -- a NUL or newline here is what this rejects.
  if (!normalized || normalized.length > 32 * 1024 || /[\r\n\0]/u.test(normalized)) {
    return undefined;
  }
  return normalized;
}

function optionalEmail(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  if (
    !normalized ||
    normalized.length > 320 ||
    // oxlint-disable-next-line no-control-regex -- a NUL or newline here is what this rejects.
    /[\r\n\0]/u.test(normalized) ||
    !/^[^@\s]+@[^@\s]+$/u.test(normalized)
  ) {
    return undefined;
  }
  return normalized;
}

function normalizedScopes(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 128) {
    return undefined;
  }
  const scopes = value.map((scope) => (typeof scope === "string" ? scope.trim() : ""));
  const shortScopes = new Set(["openid", "email", "profile"]);
  if (
    scopes.some(
      (scope) =>
        !scope ||
        scope.length > 2_048 ||
        // oxlint-disable-next-line no-control-regex -- a NUL or newline here is what this rejects.
        /[\s\r\n\0]/u.test(scope) ||
        (!scope.startsWith("https://") && !shortScopes.has(scope)),
    )
  ) {
    return undefined;
  }
  return [...new Set(scopes)].toSorted();
}

export function parseGoogleWorkspaceOAuthBundle(material: Uint8Array): GoogleWorkspaceOAuthBundle {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(material).toString("utf8")) as unknown;
  } catch {
    throw new Error("Google Workspace OAuth bundle is invalid");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Google Workspace OAuth bundle is invalid");
  }
  const bundleRecord = parsed as Record<string, unknown>;
  const allowedKeys = new Set([
    "version",
    "provider",
    "clientId",
    "clientSecret",
    "refreshToken",
    "scopes",
    "accountEmail",
  ]);
  if (Object.keys(bundleRecord).some((key) => !allowedKeys.has(key))) {
    throw new Error("Google Workspace OAuth bundle is invalid");
  }
  const clientId = requiredSecret(bundleRecord.clientId); // secret-scan-ok
  const clientSecret = requiredSecret(bundleRecord.clientSecret); // secret-scan-ok
  const refreshToken = requiredSecret(bundleRecord.refreshToken); // secret-scan-ok
  const scopes = normalizedScopes(bundleRecord.scopes);
  if (
    bundleRecord.version !== GOOGLE_WORKSPACE_BUNDLE_VERSION ||
    bundleRecord.provider !== GOOGLE_WORKSPACE_BROKER_CONSUMER ||
    !clientId ||
    !clientSecret ||
    !refreshToken ||
    !scopes
  ) {
    throw new Error("Google Workspace OAuth bundle is invalid");
  }
  const accountEmail = optionalEmail(bundleRecord.accountEmail);
  if (bundleRecord.accountEmail !== undefined && !accountEmail) {
    throw new Error("Google Workspace OAuth bundle is invalid");
  }
  return {
    version: GOOGLE_WORKSPACE_BUNDLE_VERSION,
    provider: GOOGLE_WORKSPACE_BROKER_CONSUMER,
    clientId,
    clientSecret,
    refreshToken,
    scopes,
    ...(accountEmail ? { accountEmail } : {}),
  };
}

export function serializeGoogleWorkspaceOAuthBundle(input: GoogleWorkspaceOAuthBundleInput): Buffer {
  const clientId = requiredSecret(input.clientId); // secret-scan-ok
  const clientSecret = requiredSecret(input.clientSecret); // secret-scan-ok
  const refreshToken = requiredSecret(input.refreshToken); // secret-scan-ok
  const scopes = normalizedScopes(input.scopes);
  if (!clientId || !clientSecret || !refreshToken || !scopes) {
    throw new Error("Google Workspace OAuth material is incomplete");
  }
  const accountEmail = optionalEmail(input.accountEmail);
  if (input.accountEmail !== undefined && !accountEmail) {
    throw new Error("Google Workspace OAuth material is incomplete");
  }
  const bundle: GoogleWorkspaceOAuthBundle = {
    version: GOOGLE_WORKSPACE_BUNDLE_VERSION,
    provider: GOOGLE_WORKSPACE_BROKER_CONSUMER,
    clientId,
    clientSecret,
    refreshToken,
    scopes,
    ...(accountEmail ? { accountEmail } : {}),
  };
  return Buffer.from(JSON.stringify(bundle), "utf8");
}

function cacheKey(itemId: string, itemVersion: number): string {
  return `${itemId}\0${itemVersion}`;
}

function reconnectError(errorCode?: string): Error {
  if (errorCode === "invalid_grant" || errorCode === "invalid_client") {
    // Named, as the other providers' projectors name it, so an agent is told to reconnect and is
    // handed the Connect card. The wording stays: the drive and mailbox checks read it.
    return new ConnectionFailure(
      "needs_reconnect",
      "Google Workspace connection needs to be reconnected",
      GOOGLE_WORKSPACE_BROKER_CONSUMER,
    );
  }
  return new Error("Google Workspace access token refresh failed");
}

function isGoogleApiHost(host: string): boolean {
  return host.endsWith(".googleapis.com") && host.length > ".googleapis.com".length;
}

function validateProjectionBinding(input: GoogleWorkspaceMaterialProjectionInput): void {
  const policy = input.binding.policy;
  const proxyTransport = policy.protocol === "http" && policy.transport === "proxy";
  const structuredTransport = policy.protocol === "http" && policy.transport === "structured";
  if (
    input.session.consumer !== GOOGLE_WORKSPACE_BROKER_CONSUMER ||
    input.context.consumer !== GOOGLE_WORKSPACE_BROKER_CONSUMER ||
    policy.protocol !== "http" ||
    (!proxyTransport && !structuredTransport) ||
    policy.scheme !== "https" ||
    policy.port !== 443 ||
    !isGoogleApiHost(policy.host) ||
    policy.injection.type !== "bearer" ||
    (policy.injection.header !== undefined && policy.injection.header.toLowerCase() !== "authorization") ||
    (proxyTransport && !policy.envAliases.includes(GOOGLE_WORKSPACE_TOKEN_ENV)) ||
    (structuredTransport && policy.envAliases.length > 0) ||
    policy.pathPrefixes.length === 0 ||
    policy.pathPrefixes.some((prefix) => prefix === "/") ||
    policy.allowPrivateNetwork
  ) {
    throw new Error("Google Workspace vault binding is invalid");
  }
}

async function readResponseText(response: Response): Promise<string> {
  if (!response.body) {
    return "";
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) {
        break;
      }
      total += result.value.byteLength;
      if (total > MAX_TOKEN_RESPONSE_BYTES) {
        throw new Error("Google Workspace access token refresh failed");
      }
      chunks.push(result.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  const body = Buffer.allocUnsafe(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return body.toString("utf8");
  } finally {
    body.fill(0);
    for (const chunk of chunks) {
      chunk.fill(0);
    }
  }
}

export class GoogleWorkspaceAccessTokenProjector {
  readonly #fetch: typeof globalThis.fetch;
  readonly #now: () => number;
  readonly #refreshSkewMs: number;
  readonly #requestTimeoutMs: number;
  readonly #brokered: BrokeredAccessTokenProjector;
  readonly #cache = new Map<string, CachedAccessToken>();
  readonly #pending = new Map<string, Promise<CachedAccessToken>>();

  constructor(options: GoogleWorkspaceAccessTokenProjectorOptions = {}) {
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? Date.now;
    this.#refreshSkewMs = options.refreshSkewMs ?? DEFAULT_REFRESH_SKEW_MS;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.#brokered =
      options.brokeredProjector ??
      new BrokeredAccessTokenProjector({
        clients: options.connectionClients,
        now: this.#now,
        refreshSkewMs: this.#refreshSkewMs,
        requestTimeoutMs: this.#requestTimeoutMs,
        logger: options.logger,
        writeBack: options.writeBack ?? (async () => {}),
      });
  }

  get brokeredProjector(): BrokeredAccessTokenProjector {
    return this.#brokered;
  }

  async project(input: GoogleWorkspaceMaterialProjectionInput): Promise<Buffer> {
    if (input.binding.consumer !== GOOGLE_WORKSPACE_BROKER_CONSUMER) {
      // An OAuth bundle must never fall through as ordinary broker material.
      // Agents retain a `use` grant so they can request tightly-bound Google
      // proxy sessions, but a mismatched consumer must not be able to project
      // the durable client secret and refresh token into a process.
      if (isBrokeredConnectionBundle(input.material)) {
        try {
          parseBrokeredConnectionBundle(input.material, GOOGLE_WORKSPACE_BROKER_CONSUMER);
        } catch {
          return input.material;
        }
        throw new Error("Google Workspace OAuth material requires the Google Workspace consumer");
      }
      try {
        parseGoogleWorkspaceOAuthBundle(input.material);
      } catch {
        return input.material;
      }
      throw new Error("Google Workspace OAuth material requires the Google Workspace consumer");
    }
    validateProjectionBinding(input);
    return (
      await this.projectBundle({
        material: input.material,
        itemId: input.session.itemId,
        itemVersion: input.session.itemVersion,
      })
    ).token;
  }

  /** Trusted connection-service path. Callers must already have resolved Vault integration access. */
  async projectBundle(input: {
    material: Uint8Array; // secret-scan-ok: encrypted Vault material resolved in-process
    itemId: string;
    itemVersion: number;
    forceRefresh?: boolean;
  }): Promise<GoogleWorkspaceProjectedAccessToken> {
    if (isBrokeredConnectionBundle(input.material)) {
      const projected = await this.#brokered.project({
        itemId: input.itemId,
        expectedProvider: GOOGLE_WORKSPACE_BROKER_CONSUMER,
        load: async () => Buffer.from(input.material),
        ...(input.forceRefresh ? { forceRefresh: true } : {}),
      });
      return {
        token: Buffer.from(projected.accessToken, "utf8"), // secret-scan-ok -- short-lived projected token
        expiresAt: projected.expiresAt,
      };
    }
    this.#prune(input.itemId, input.itemVersion);
    const key = cacheKey(input.itemId, input.itemVersion);
    const cached = this.#cache.get(key);
    if (!input.forceRefresh && cached && cached.expiresAt > this.#now() + this.#refreshSkewMs) {
      return { token: Buffer.from(cached.token), expiresAt: cached.expiresAt }; // secret-scan-ok -- copies a projected token
    }

    let refresh = this.#pending.get(key);
    if (!refresh) {
      refresh = this.#refresh(input.material, input.itemId, input.itemVersion);
      this.#pending.set(key, refresh);
      void refresh.then(
        () => {
          if (this.#pending.get(key) === refresh) {
            this.#pending.delete(key);
          }
        },
        () => {
          if (this.#pending.get(key) === refresh) {
            this.#pending.delete(key);
          }
        },
      );
    }
    const next = await refresh;
    return { token: Buffer.from(next.token), expiresAt: next.expiresAt }; // secret-scan-ok -- copies a projected token
  }

  clear(): void {
    for (const cached of this.#cache.values()) {
      this.#discard(cached);
    }
    this.#cache.clear();
    this.#brokered.clear();
  }

  #discard(cached: CachedAccessToken): void {
    if (cached.cleanupTimer) {
      clearTimeout(cached.cleanupTimer);
    }
    cached.token.fill(0);
  }

  #prune(itemId: string, itemVersion: number): void {
    const now = this.#now();
    for (const [key, cached] of this.#cache) {
      if (cached.expiresAt > now && (cached.itemId !== itemId || cached.itemVersion === itemVersion)) {
        continue;
      }
      this.#discard(cached);
      this.#cache.delete(key);
    }
  }

  async #refresh(material: Uint8Array, itemId: string, itemVersion: number): Promise<CachedAccessToken> {
    const bundle = parseGoogleWorkspaceOAuthBundle(material);
    const body = new URLSearchParams({
      client_id: bundle.clientId,
      client_secret: bundle.clientSecret, // secret-scan-ok: trusted OAuth refresh request
      refresh_token: bundle.refreshToken, // secret-scan-ok: trusted OAuth refresh request
      grant_type: "refresh_token",
    });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.#requestTimeoutMs);
    timeout.unref?.();
    let response: Response;
    let responseText: string;
    try {
      response = await this.#fetch(GOOGLE_TOKEN_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
        signal: controller.signal,
      });
      responseText = await readResponseText(response);
    } catch {
      throw new Error("Google Workspace access token refresh failed");
    } finally {
      clearTimeout(timeout);
    }
    let parsedPayload: unknown;
    try {
      parsedPayload = JSON.parse(responseText) as unknown;
    } catch {
      throw new Error("Google Workspace access token refresh failed");
    }
    if (!parsedPayload || typeof parsedPayload !== "object" || Array.isArray(parsedPayload)) {
      throw new Error("Google Workspace access token refresh failed");
    }
    const payload = parsedPayload as TokenResponse;
    if (!response.ok) {
      throw reconnectError(typeof payload.error === "string" ? payload.error : undefined);
    }
    const accessToken = requiredSecret(payload.access_token); // secret-scan-ok
    const expiresIn = payload.expires_in;
    if (
      !accessToken ||
      typeof expiresIn !== "number" ||
      !Number.isFinite(expiresIn) ||
      expiresIn <= 0 ||
      expiresIn > MAX_ACCESS_TOKEN_LIFETIME_SECONDS ||
      (payload.token_type !== undefined && payload.token_type !== "Bearer")
    ) {
      throw new Error("Google Workspace access token refresh failed");
    }
    const token = Buffer.from(accessToken, "utf8"); // secret-scan-ok
    const cached: CachedAccessToken = {
      itemId,
      itemVersion,
      token,
      expiresAt: this.#now() + Math.floor(expiresIn * 1_000),
    };
    const key = cacheKey(itemId, itemVersion);
    const previous = this.#cache.get(key);
    if (previous) {
      this.#discard(previous);
    }
    this.#cache.set(key, cached);
    cached.cleanupTimer = setTimeout(
      () => {
        if (this.#cache.get(key) !== cached) {
          return;
        }
        cached.token.fill(0);
        this.#cache.delete(key);
      },
      Math.floor(expiresIn * 1_000),
    );
    cached.cleanupTimer.unref?.();
    return cached;
  }
}

const defaultGoogleWorkspaceAccessTokenProjector = new GoogleWorkspaceAccessTokenProjector();
let activeGoogleWorkspaceAccessTokenProjector: GoogleWorkspaceAccessTokenProjector =
  defaultGoogleWorkspaceAccessTokenProjector;

export function setActiveGoogleWorkspaceBrokerProjector(projector?: GoogleWorkspaceAccessTokenProjector): void {
  activeGoogleWorkspaceAccessTokenProjector = projector ?? defaultGoogleWorkspaceAccessTokenProjector;
}

export async function projectGoogleWorkspaceBrokerMaterial(
  input: GoogleWorkspaceMaterialProjectionInput,
): Promise<Buffer> {
  return await activeGoogleWorkspaceAccessTokenProjector.project(input);
}
