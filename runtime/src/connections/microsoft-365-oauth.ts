import { createHash } from "node:crypto";
import { withTimeout } from "../infra/timeout.js";
import type { ConnectionClientRegistration } from "../plugins/types.js";
import { isBrokeredConnectionBundle } from "./brokered/bundle.js";
import { BrokeredAccessTokenProjector, type BrokeredBlobWriteBack } from "./brokered/projector.js";
import { accountEmailFromIdToken } from "./byo-oauth/token-request.js";
import { fetchBoundedText } from "./oauth-utils.js";

/**
 * Microsoft 365 mailbox OAuth: the durable bundle the Vault keeps, the token
 * requests against the Microsoft identity platform, and the in-memory access
 * token projector the email channel draws on for XOAUTH2.
 *
 * The shape follows the Google Workspace connection: the Vault stores one
 * opaque `oauth-bundle` (client, tenant, refresh token, scopes) and only the
 * short-lived access token ever leaves this module. One difference matters
 * and is handled here: Microsoft rotates the refresh token on every refresh,
 * and the replaced token must be written back or the connection dies when the
 * original expires (90 days by default). `Microsoft365AccessTokenProjector`
 * hands the rotated bundle to `onRefreshTokenRotated` and keys its cache on the
 * bundle's own fingerprint, so a successful write-back does not trigger a
 * second refresh and a failed one leaves the cached token usable.
 */

export const MICROSOFT_365_ADAPTER_ID = "microsoft-365";
/** Integration principal that holds the runtime `use` grant on a connected bundle. */
export const MICROSOFT_365_BROKER_CONSUMER = "microsoft-365";
export const MICROSOFT_365_SETUP_CONSUMER = "microsoft-365-setup";

/** Delegated Exchange Online permissions the mailbox connection needs. */
export const MICROSOFT_365_MAIL_SCOPES = [
  "https://outlook.office.com/IMAP.AccessAsUser.All",
  "https://outlook.office.com/SMTP.Send",
] as const;
/** Identity scopes: a refresh token, and an ID token naming the mailbox. */
export const MICROSOFT_365_IDENTITY_SCOPES = ["openid", "email", "offline_access"] as const;

const BUNDLE_VERSION = 1;
const DEFAULT_REFRESH_SKEW_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const MAX_ACCESS_TOKEN_LIFETIME_SECONDS = 24 * 60 * 60;
const MAX_SECRET_LENGTH = 32 * 1024;

export type Microsoft365OAuthBundleInput = {
  tenant: string;
  clientId: string; // secret-scan-ok
  clientSecret: string; // secret-scan-ok
  refreshToken: string; // secret-scan-ok
  scopes: string[];
  accountEmail?: string;
};

export type Microsoft365OAuthBundle = Microsoft365OAuthBundleInput & {
  version: typeof BUNDLE_VERSION;
  provider: typeof MICROSOFT_365_BROKER_CONSUMER;
};

export type Microsoft365TokenGrant =
  | { type: "authorization_code"; code: string; redirectUri: string }
  | { type: "refresh_token"; refreshToken: string };

export type Microsoft365TokenResult = {
  accessToken: string; // secret-scan-ok: short-lived
  expiresIn: number;
  refreshToken?: string; // secret-scan-ok: durable, written back to Vault
  scopes: string[];
  accountEmail?: string;
};

type TokenResponse = {
  access_token?: unknown; // secret-scan-ok
  refresh_token?: unknown; // secret-scan-ok
  id_token?: unknown;
  expires_in?: unknown;
  token_type?: unknown;
  scope?: unknown;
  error?: unknown;
};

/** Microsoft error codes that mean the operator has to reconnect, not retry. */
const RECONNECT_ERROR_CODES = new Set([
  "invalid_grant",
  "invalid_client",
  "unauthorized_client",
  "interaction_required",
  "consent_required",
  "login_required",
]);

const SAFE_EXCHANGE_ERROR_CODES = new Set([
  ...RECONNECT_ERROR_CODES,
  "invalid_request",
  "invalid_scope",
  "access_denied",
  "temporarily_unavailable",
]);

function requiredSecret(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim();
  // oxlint-disable-next-line no-control-regex -- a NUL or newline here is what this rejects.
  if (!normalized || normalized.length > MAX_SECRET_LENGTH || /[\r\n\0]/u.test(normalized)) {
    return undefined;
  }
  return normalized;
}

export function optionalMicrosoft365Email(value: unknown): string | undefined {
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

/**
 * The tenant segment of the Microsoft authority URL: `common`, `organizations`,
 * `consumers`, a directory (tenant) ID, or a verified domain such as
 * `contoso.onmicrosoft.com`.
 */
export function normalizeMicrosoft365Tenant(value: unknown): string {
  const tenant = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!tenant) {
    return "common";
  }
  if (tenant.length > 255 || !/^[a-z0-9][a-z0-9.-]*$/u.test(tenant) || tenant.includes("..")) {
    throw new Error("Microsoft 365 tenant must be common, organizations, consumers, a directory ID or a domain");
  }
  return tenant;
}

function normalizedScopes(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) {
    return undefined;
  }
  const scopes = value.map((scope) => (typeof scope === "string" ? scope.trim() : ""));
  // oxlint-disable-next-line no-control-regex -- a NUL inside a scope is what this rejects.
  if (scopes.some((scope) => !scope || scope.length > 2_048 || /[\s\0]/u.test(scope))) {
    return undefined;
  }
  return [...new Set(scopes)].toSorted();
}

export function microsoft365AuthorizeEndpoint(tenant: string): string {
  return `https://login.microsoftonline.com/${normalizeMicrosoft365Tenant(tenant)}/oauth2/v2.0/authorize`;
}

export function microsoft365TokenEndpoint(tenant: string): string {
  return `https://login.microsoftonline.com/${normalizeMicrosoft365Tenant(tenant)}/oauth2/v2.0/token`;
}

function invalidBundle(): Error {
  return new Error("Microsoft 365 OAuth bundle is invalid");
}

export function parseMicrosoft365OAuthBundle(material: Uint8Array): Microsoft365OAuthBundle {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(material).toString("utf8")) as unknown;
  } catch {
    throw invalidBundle();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw invalidBundle();
  }
  const record = parsed as Record<string, unknown>;
  const allowedKeys = new Set([
    "version",
    "provider",
    "tenant",
    "clientId",
    "clientSecret",
    "refreshToken",
    "scopes",
    "accountEmail",
  ]);
  if (Object.keys(record).some((key) => !allowedKeys.has(key))) {
    throw invalidBundle();
  }
  const clientId = requiredSecret(record.clientId); // secret-scan-ok
  const clientSecret = requiredSecret(record.clientSecret); // secret-scan-ok
  const refreshToken = requiredSecret(record.refreshToken); // secret-scan-ok
  const scopes = normalizedScopes(record.scopes);
  let tenant: string;
  try {
    tenant = normalizeMicrosoft365Tenant(record.tenant);
  } catch {
    throw invalidBundle();
  }
  if (
    record.version !== BUNDLE_VERSION ||
    record.provider !== MICROSOFT_365_BROKER_CONSUMER ||
    typeof record.tenant !== "string" ||
    !clientId ||
    !clientSecret ||
    !refreshToken ||
    !scopes
  ) {
    throw invalidBundle();
  }
  const accountEmail = optionalMicrosoft365Email(record.accountEmail);
  if (record.accountEmail !== undefined && !accountEmail) {
    throw invalidBundle();
  }
  return {
    version: BUNDLE_VERSION,
    provider: MICROSOFT_365_BROKER_CONSUMER,
    tenant,
    clientId,
    clientSecret,
    refreshToken,
    scopes,
    ...(accountEmail ? { accountEmail } : {}),
  };
}

export function serializeMicrosoft365OAuthBundle(input: Microsoft365OAuthBundleInput): Buffer {
  const clientId = requiredSecret(input.clientId); // secret-scan-ok
  const clientSecret = requiredSecret(input.clientSecret); // secret-scan-ok
  const refreshToken = requiredSecret(input.refreshToken); // secret-scan-ok
  const scopes = normalizedScopes(input.scopes);
  const tenant = normalizeMicrosoft365Tenant(input.tenant);
  if (!clientId || !clientSecret || !refreshToken || !scopes) {
    throw new Error("Microsoft 365 OAuth material is incomplete");
  }
  const accountEmail = optionalMicrosoft365Email(input.accountEmail);
  if (input.accountEmail !== undefined && !accountEmail) {
    throw new Error("Microsoft 365 OAuth material is incomplete");
  }
  const bundle: Microsoft365OAuthBundle = {
    version: BUNDLE_VERSION,
    provider: MICROSOFT_365_BROKER_CONSUMER,
    tenant,
    clientId,
    clientSecret,
    refreshToken,
    scopes,
    ...(accountEmail ? { accountEmail } : {}),
  };
  return Buffer.from(JSON.stringify(bundle), "utf8");
}

export function isMicrosoft365OAuthBundle(material: Uint8Array): boolean {
  try {
    parseMicrosoft365OAuthBundle(material);
    return true;
  } catch {
    return false;
  }
}

/**
 * The mailbox named by the ID token, for the connection's account hint. The
 * token arrived over TLS from the token endpoint in the same response as the
 * access token, so the claim is read without signature verification: it is a
 * label, never an authorisation.
 */
export function microsoft365AccountEmailFromIdToken(idToken: unknown): string | undefined {
  return accountEmailFromIdToken(idToken);
}

function parseTokenResponse(text: string): TokenResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error("token_exchange_failed");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("token_exchange_failed");
  }
  return parsed as TokenResponse;
}

/**
 * One request to the Microsoft identity platform token endpoint, for the
 * authorisation-code exchange and for refresh alike. Errors are reduced to the
 * platform's own error codes (or `token_exchange_failed`), so no description
 * text from the provider travels into logs or intents.
 */
export async function requestMicrosoft365Token(input: {
  fetch: typeof globalThis.fetch;
  timeoutMs: number;
  tenant: string;
  clientId: string;
  clientSecret: string; // secret-scan-ok: trusted token request
  scopes: readonly string[];
  grant: Microsoft365TokenGrant;
}): Promise<Microsoft365TokenResult> {
  const body = new URLSearchParams({
    client_id: input.clientId,
    client_secret: input.clientSecret, // secret-scan-ok: trusted token request
    scope: input.scopes.join(" "),
    ...(input.grant.type === "authorization_code"
      ? { grant_type: "authorization_code", code: input.grant.code, redirect_uri: input.grant.redirectUri }
      : { grant_type: "refresh_token", refresh_token: input.grant.refreshToken }), // secret-scan-ok: trusted refresh request
  });
  let response: Response;
  let text: string;
  try {
    ({ response, text } = await withTimeout(
      (signal) =>
        fetchBoundedText(
          input.fetch,
          microsoft365TokenEndpoint(input.tenant),
          {
            method: "POST",
            headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
            body: body.toString(),
            redirect: "error",
          },
          signal,
        ),
      {
        timeoutMs: input.timeoutMs,
        label: "Microsoft 365 token request",
      },
    ));
  } catch (error) {
    throw new Error(
      error instanceof Error && error.message === "oauth_response_too_large"
        ? error.message
        : "token_endpoint_unreachable",
      { cause: error },
    );
  }
  const payload = parseTokenResponse(text);
  if (!response.ok) {
    const code = typeof payload.error === "string" ? payload.error : "";
    throw new Error(SAFE_EXCHANGE_ERROR_CODES.has(code) ? code : "token_exchange_failed");
  }
  const accessToken = requiredSecret(payload.access_token); // secret-scan-ok: short-lived token response
  const refreshToken = requiredSecret(payload.refresh_token); // secret-scan-ok: durable token response
  const expiresIn = payload.expires_in;
  if (
    !accessToken ||
    typeof expiresIn !== "number" ||
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0 ||
    expiresIn > MAX_ACCESS_TOKEN_LIFETIME_SECONDS ||
    (payload.token_type !== undefined &&
      (typeof payload.token_type !== "string" || payload.token_type.toLowerCase() !== "bearer"))
  ) {
    throw new Error("token_exchange_failed");
  }
  const scopes =
    typeof payload.scope === "string"
      ? (normalizedScopes(payload.scope.split(/\s+/u).filter(Boolean)) ?? [])
      : [...input.scopes].toSorted();
  const accountEmail = microsoft365AccountEmailFromIdToken(payload.id_token);
  return {
    accessToken,
    expiresIn,
    ...(refreshToken ? { refreshToken } : {}),
    scopes,
    ...(accountEmail ? { accountEmail } : {}),
  };
}

/** True when the granted scopes cover the mailbox: IMAP and SMTP both. */
export function microsoft365MailScopesGranted(scopes: readonly string[]): boolean {
  const granted = new Set(scopes.map((scope) => scope.toLowerCase()));
  return MICROSOFT_365_MAIL_SCOPES.every((scope) => granted.has(scope.toLowerCase()));
}

export function isMicrosoft365ReconnectError(error: unknown): boolean {
  return error instanceof Error && RECONNECT_ERROR_CODES.has(error.message);
}

export const MICROSOFT_365_RECONNECT_MESSAGE = "Microsoft 365 connection needs to be reconnected";
export const MICROSOFT_365_REFRESH_FAILED_MESSAGE = "Microsoft 365 access token refresh failed";

type CachedAccessToken = {
  itemId: string;
  /** Fingerprint of the bundle bytes the cached token was refreshed from, or written back as. */
  materialFingerprint: string;
  token: Buffer; // secret-scan-ok
  expiresAt: number;
  accountEmail?: string;
  cleanupTimer?: ReturnType<typeof setTimeout>;
};

export type Microsoft365ProjectedAccessToken = {
  token: Buffer; // secret-scan-ok: short-lived trusted runtime projection
  expiresAt: number;
  accountEmail?: string;
};

/**
 * Write-back hook for a rotated refresh token. `material` is the serialised
 * replacement bundle; the receiver stores it under the same Vault item. A
 * failure here is logged by the caller and the old bundle stays in force.
 */
export type Microsoft365RefreshTokenRotation = (input: { itemId: string; material: Buffer }) => Promise<void>;

export type Microsoft365AccessTokenProjectorOptions = {
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  refreshSkewMs?: number;
  requestTimeoutMs?: number;
  onRefreshTokenRotated?: Microsoft365RefreshTokenRotation;
  connectionClients?: readonly ConnectionClientRegistration[];
  brokeredWriteBack?: BrokeredBlobWriteBack;
  brokeredProjector?: BrokeredAccessTokenProjector;
  logger?: { warn(message: string): void };
};

export function fingerprintMaterial(material: Uint8Array): string {
  return createHash("sha256").update(material).digest("hex");
}

export class Microsoft365AccessTokenProjector {
  readonly #fetch: typeof globalThis.fetch;
  readonly #now: () => number;
  readonly #refreshSkewMs: number;
  readonly #requestTimeoutMs: number;
  readonly #onRefreshTokenRotated?: Microsoft365RefreshTokenRotation;
  readonly #brokered: BrokeredAccessTokenProjector;
  readonly #logger?: { warn(message: string): void };
  readonly #cache = new Map<string, CachedAccessToken>();
  readonly #pending = new Map<string, Promise<CachedAccessToken>>();

  constructor(options: Microsoft365AccessTokenProjectorOptions = {}) {
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? Date.now;
    this.#refreshSkewMs = options.refreshSkewMs ?? DEFAULT_REFRESH_SKEW_MS;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.#onRefreshTokenRotated = options.onRefreshTokenRotated;
    this.#logger = options.logger;
    this.#brokered =
      options.brokeredProjector ??
      new BrokeredAccessTokenProjector({
        clients: options.connectionClients,
        now: this.#now,
        refreshSkewMs: this.#refreshSkewMs,
        requestTimeoutMs: this.#requestTimeoutMs,
        logger: options.logger,
        writeBack: options.brokeredWriteBack ?? options.onRefreshTokenRotated ?? (async () => {}),
      });
  }

  get brokeredProjector(): BrokeredAccessTokenProjector {
    return this.#brokered;
  }

  /**
   * Trusted connection-service path: the caller has already resolved Vault
   * integration access to `material`. Returns a copy of the cached token when
   * it is still comfortably valid, otherwise refreshes (once, however many
   * callers arrive together).
   */
  async projectBundle(input: {
    material: Uint8Array; // secret-scan-ok: encrypted Vault material resolved in-process
    itemId: string;
    forceRefresh?: boolean;
  }): Promise<Microsoft365ProjectedAccessToken> {
    if (isBrokeredConnectionBundle(input.material)) {
      const projected = await this.#brokered.project({
        itemId: input.itemId,
        expectedProvider: MICROSOFT_365_ADAPTER_ID,
        load: async () => Buffer.from(input.material),
        ...(input.forceRefresh ? { forceRefresh: true } : {}),
      });
      return {
        token: Buffer.from(projected.accessToken, "utf8"), // secret-scan-ok: short-lived projected token
        expiresAt: projected.expiresAt,
        ...(projected.accountEmail ? { accountEmail: projected.accountEmail } : {}),
      };
    }
    const fingerprint = fingerprintMaterial(input.material);
    const cached = this.#cache.get(input.itemId);
    if (cached && cached.materialFingerprint !== fingerprint) {
      // A different bundle under the same item: a reconnect, or a write-back
      // this process did not see. Its token is not ours to keep.
      this.#discard(cached);
      this.#cache.delete(input.itemId);
    } else if (cached && !input.forceRefresh && cached.expiresAt > this.#now() + this.#refreshSkewMs) {
      return this.#copy(cached);
    }

    let refresh = this.#pending.get(input.itemId);
    if (!refresh) {
      refresh = this.#refresh(input.material, fingerprint, input.itemId);
      this.#pending.set(input.itemId, refresh);
      const settle = () => {
        if (this.#pending.get(input.itemId) === refresh) {
          this.#pending.delete(input.itemId);
        }
      };
      void refresh.then(settle, settle);
    }
    return this.#copy(await refresh);
  }

  clear(): void {
    for (const cached of this.#cache.values()) {
      this.#discard(cached);
    }
    this.#cache.clear();
    this.#brokered.clear();
  }

  #copy(cached: CachedAccessToken): Microsoft365ProjectedAccessToken {
    return {
      token: Buffer.from(cached.token), // secret-scan-ok: copies a projected token
      expiresAt: cached.expiresAt,
      ...(cached.accountEmail ? { accountEmail: cached.accountEmail } : {}),
    };
  }

  #discard(cached: CachedAccessToken): void {
    if (cached.cleanupTimer) {
      clearTimeout(cached.cleanupTimer);
    }
    cached.token.fill(0);
  }

  async #refresh(material: Uint8Array, fingerprint: string, itemId: string): Promise<CachedAccessToken> {
    const bundle = parseMicrosoft365OAuthBundle(material);
    let result: Microsoft365TokenResult;
    try {
      result = await requestMicrosoft365Token({
        fetch: this.#fetch,
        timeoutMs: this.#requestTimeoutMs,
        tenant: bundle.tenant,
        clientId: bundle.clientId,
        clientSecret: bundle.clientSecret, // secret-scan-ok: trusted OAuth refresh request
        scopes: bundle.scopes,
        grant: { type: "refresh_token", refreshToken: bundle.refreshToken }, // secret-scan-ok: trusted OAuth refresh request
      });
    } catch (error) {
      throw new Error(
        isMicrosoft365ReconnectError(error) ? MICROSOFT_365_RECONNECT_MESSAGE : MICROSOFT_365_REFRESH_FAILED_MESSAGE,
        { cause: error },
      );
    }

    let storedFingerprint = fingerprint;
    if (result.refreshToken && result.refreshToken !== bundle.refreshToken && this.#onRefreshTokenRotated) {
      const rotated = serializeMicrosoft365OAuthBundle({
        tenant: bundle.tenant,
        clientId: bundle.clientId,
        clientSecret: bundle.clientSecret, // secret-scan-ok: trusted Vault material
        refreshToken: result.refreshToken, // secret-scan-ok: rotated durable token
        scopes: bundle.scopes,
        accountEmail: result.accountEmail ?? bundle.accountEmail,
      });
      try {
        await this.#onRefreshTokenRotated({ itemId, material: rotated });
        storedFingerprint = fingerprintMaterial(rotated);
      } catch (error) {
        this.#logger?.warn(
          `[connections:${MICROSOFT_365_ADAPTER_ID}] rotated refresh token was not stored: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      } finally {
        rotated.fill(0);
      }
    }

    const cached: CachedAccessToken = {
      itemId,
      materialFingerprint: storedFingerprint,
      token: Buffer.from(result.accessToken, "utf8"), // secret-scan-ok
      expiresAt: this.#now() + Math.floor(result.expiresIn * 1_000),
      accountEmail: result.accountEmail ?? bundle.accountEmail,
    };
    const previous = this.#cache.get(itemId);
    if (previous) {
      this.#discard(previous);
    }
    this.#cache.set(itemId, cached);
    cached.cleanupTimer = setTimeout(
      () => {
        if (this.#cache.get(itemId) !== cached) {
          return;
        }
        cached.token.fill(0);
        this.#cache.delete(itemId);
      },
      Math.floor(result.expiresIn * 1_000),
    );
    cached.cleanupTimer.unref?.();
    return cached;
  }
}
