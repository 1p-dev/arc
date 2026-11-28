import { createHash } from "node:crypto";
import { isReconnectError, type OAuthTokenResult } from "../byo-oauth/token-request.js";
import type { ByoAccessToken } from "../byo-oauth/types.js";
import { ConnectionFailure } from "../failures.js";
import { parseCustomOAuthBundle, serializeCustomOAuthBundle, type CustomOAuthBundle } from "./bundle.js";
import { CUSTOM_OAUTH_ADAPTER_ID } from "./config.js";
import type { CustomOAuthFetchGuardOptions } from "./ssrf-fetch.js";
import { requestCustomOAuthToken } from "./token-exchange.js";

/**
 * Single-flight per-item access-token projector for custom OAuth connections.
 *
 * Shared across BOTH `requestToken` (`connections request`) and the Vault broker
 * projection (`projectConnectionBrokerMaterial`):
 * - Serializes refreshes per item (`#turns`), so single-use rotating refresh tokens cannot race.
 * - Writes any rotated refresh token to Vault BEFORE releasing the new access token.
 *   If the Vault write-back fails, keeps the rotated bundle in memory for retry on the next
 *   turn and throws instead of releasing an unpersisted token.
 * - Preserves every consent-pinned field (`apiHost`, `apiPathPrefixes`, `tokenHost`,
 *   `revocationHost`, `access`, `requestedScopes`, `grantedScopes`) verbatim.
 * - Zeroes all secret buffers on completion, eviction, or clear.
 */

const DEFAULT_REFRESH_SKEW_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

type Cached = {
  fingerprint: string;
  token: Buffer; // secret-scan-ok: short-lived projection
  expiresAt: number;
  accountEmail?: string;
};

type Unstored = {
  replaces: string;
  material: Buffer; // secret-scan-ok: in-memory rotated bundle
};

export type CustomOAuthRefreshWriteBack = (input: { itemId: string; material: Buffer }) => Promise<void>;

export type CustomOAuthBroker = (input: { itemId: string; material: Buffer }) => Promise<Buffer>;

let activeCustomOAuthBroker: CustomOAuthBroker | undefined;

export function registerCustomOAuthBroker(broker: CustomOAuthBroker): void {
  activeCustomOAuthBroker = broker;
}

export function customOAuthBroker(): CustomOAuthBroker | undefined {
  return activeCustomOAuthBroker;
}

function fingerprint(material: Uint8Array): string {
  return createHash("sha256").update(material).digest("hex");
}

export class CustomOAuthAccessTokenProjector {
  readonly #fetchDeps?: CustomOAuthFetchGuardOptions;
  readonly #now: () => number;
  readonly #refreshSkewMs: number;
  readonly #requestTimeoutMs: number;
  readonly #writeBack: CustomOAuthRefreshWriteBack;
  readonly #logger?: { warn(message: string): void };
  readonly #cache = new Map<string, Cached>();
  readonly #unstored = new Map<string, Unstored>();
  readonly #turns = new Map<string, Promise<unknown>>();

  constructor(options: {
    writeBack: CustomOAuthRefreshWriteBack;
    fetchDeps?: CustomOAuthFetchGuardOptions;
    now?: () => number;
    refreshSkewMs?: number;
    requestTimeoutMs?: number;
    logger?: { warn(message: string): void };
  }) {
    this.#writeBack = options.writeBack;
    this.#fetchDeps = options.fetchDeps;
    this.#now = options.now ?? Date.now;
    this.#refreshSkewMs = options.refreshSkewMs ?? DEFAULT_REFRESH_SKEW_MS;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.#logger = options.logger;
  }

  async project(input: {
    itemId: string;
    load: () => Promise<Buffer>;
    forceRefresh?: boolean;
  }): Promise<ByoAccessToken> {
    const previous = this.#turns.get(input.itemId) ?? Promise.resolve();
    const turn = previous.catch(() => undefined).then(async () => await this.#projectInTurn(input));
    this.#turns.set(input.itemId, turn);
    try {
      return await turn;
    } finally {
      if (this.#turns.get(input.itemId) === turn) {
        this.#turns.delete(input.itemId);
      }
    }
  }

  evict(itemId: string): void {
    const cached = this.#cache.get(itemId);
    if (cached) {
      cached.token.fill(0);
      this.#cache.delete(itemId);
    }
    this.#forgetUnstored(itemId);
  }

  clear(): void {
    for (const cached of this.#cache.values()) {
      cached.token.fill(0);
    }
    this.#cache.clear();
    for (const kept of this.#unstored.values()) {
      kept.material.fill(0);
    }
    this.#unstored.clear();
  }

  async #projectInTurn(input: {
    itemId: string;
    load: () => Promise<Buffer>;
    forceRefresh?: boolean;
  }): Promise<ByoAccessToken> {
    const loaded = await input.load();
    let source: Buffer | undefined;
    try {
      const settled = await this.#settleUnstored(input.itemId, loaded);
      source = settled.source;
      const current = settled.fingerprint;
      if (!input.forceRefresh) {
        const cached = this.#cache.get(input.itemId);
        if (cached && cached.fingerprint === current && cached.expiresAt - this.#refreshSkewMs > this.#now()) {
          return {
            accessToken: cached.token.toString("utf8"), // secret-scan-ok: short-lived projection
            expiresAt: cached.expiresAt,
            ...(cached.accountEmail ? { accountEmail: cached.accountEmail } : {}),
          };
        }
      }
      const bundle = parseCustomOAuthBundle(source);
      const refreshed = await this.#refresh(input.itemId, current, bundle);
      return {
        accessToken: refreshed.token.toString("utf8"), // secret-scan-ok: short-lived projection
        expiresAt: refreshed.expiresAt,
        ...(refreshed.accountEmail ? { accountEmail: refreshed.accountEmail } : {}),
      };
    } finally {
      if (source && source !== loaded) {
        source.fill(0);
      }
      loaded.fill(0);
    }
  }

  async #settleUnstored(itemId: string, loaded: Buffer): Promise<{ source: Buffer; fingerprint: string }> {
    const loadedFingerprint = fingerprint(loaded);
    const kept = this.#unstored.get(itemId);
    if (!kept) {
      return { source: loaded, fingerprint: loadedFingerprint };
    }
    if (kept.replaces !== loadedFingerprint) {
      this.#forgetUnstored(itemId);
      return { source: loaded, fingerprint: loadedFingerprint };
    }
    const keptFingerprint = fingerprint(kept.material);
    await this.#store(itemId, kept.material);
    const copy = Buffer.from(kept.material);
    this.#forgetUnstored(itemId);
    return { source: copy, fingerprint: keptFingerprint };
  }

  async #store(itemId: string, material: Buffer): Promise<void> {
    const copy = Buffer.from(material);
    try {
      await this.#writeBack({ itemId, material: copy });
    } finally {
      copy.fill(0);
    }
  }

  #forgetUnstored(itemId: string): void {
    const kept = this.#unstored.get(itemId);
    if (kept) {
      kept.material.fill(0);
      this.#unstored.delete(itemId);
    }
  }

  async #refresh(itemId: string, current: string, bundle: CustomOAuthBundle): Promise<Cached> {
    let result: OAuthTokenResult;
    try {
      result = await requestCustomOAuthToken({
        deps: this.#fetchDeps,
        timeoutMs: this.#requestTimeoutMs,
        tokenUrl: bundle.tokenUrl,
        tokenHost: bundle.tokenHost,
        clientId: bundle.clientId,
        clientSecret: bundle.clientSecret, // secret-scan-ok: trusted Vault material
        clientAuthMethod: bundle.clientAuthMethod,
        grant: { type: "refresh_token", refreshToken: bundle.refreshToken }, // secret-scan-ok: trusted refresh request
      });
    } catch (error) {
      if (isReconnectError(error)) {
        throw new ConnectionFailure(
          "needs_reconnect",
          `${bundle.name} connection needs to be reconnected`,
          CUSTOM_OAUTH_ADAPTER_ID,
        );
      }
      throw new Error(`${bundle.name} access token refresh failed`, { cause: error });
    }

    let stored = current;
    if (result.refreshToken && result.refreshToken !== bundle.refreshToken) {
      // Preserve every consent-pinned field verbatim; only refreshToken rotates.
      const rotated = serializeCustomOAuthBundle({
        name: bundle.name,
        clientId: bundle.clientId,
        clientSecret: bundle.clientSecret, // secret-scan-ok: trusted Vault material
        refreshToken: result.refreshToken, // secret-scan-ok: rotated durable token
        authorizeUrl: bundle.authorizeUrl,
        tokenUrl: bundle.tokenUrl,
        tokenHost: bundle.tokenHost,
        ...(bundle.revocationUrl && bundle.revocationHost
          ? { revocationUrl: bundle.revocationUrl, revocationHost: bundle.revocationHost }
          : {}),
        ...(bundle.issuer ? { issuer: bundle.issuer } : {}),
        clientAuthMethod: bundle.clientAuthMethod,
        ...(bundle.extraAuthorizeParams ? { extraAuthorizeParams: bundle.extraAuthorizeParams } : {}),
        requestedScopes: bundle.requestedScopes,
        ...(bundle.grantedScopes ? { grantedScopes: bundle.grantedScopes } : {}),
        apiHost: bundle.apiHost,
        apiPathPrefixes: bundle.apiPathPrefixes,
        access: bundle.access,
        ...(bundle.accountEmail ? { accountEmail: bundle.accountEmail } : {}),
      });
      try {
        // Persist rotated refresh token to Vault BEFORE caching or releasing the new access token.
        await this.#store(itemId, rotated);
        stored = fingerprint(rotated);
        this.#forgetUnstored(itemId);
      } catch (error) {
        this.#logger?.warn(
          `[connections:${CUSTOM_OAUTH_ADAPTER_ID}] rotated refresh token failed to persist; holding in memory for retry without releasing token`,
        );
        this.#forgetUnstored(itemId);
        this.#unstored.set(itemId, { replaces: current, material: Buffer.from(rotated) });
        throw new Error(`${bundle.name} rotated refresh token could not be stored in Vault`, { cause: error });
      } finally {
        rotated.fill(0);
      }
    }

    const previous = this.#cache.get(itemId);
    previous?.token.fill(0);
    const accountEmail = result.accountEmail ?? bundle.accountEmail;
    const cached: Cached = {
      fingerprint: stored,
      token: Buffer.from(result.accessToken, "utf8"), // secret-scan-ok: short-lived projection
      expiresAt: this.#now() + Math.floor(result.expiresIn * 1_000),
      ...(accountEmail ? { accountEmail } : {}),
    };
    this.#cache.set(itemId, cached);
    return cached;
  }
}
