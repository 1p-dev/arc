import { createHash } from "node:crypto";
import { isBrokeredAdapterId, isBrokeredConnectionBundle } from "../brokered/bundle.js";
import type { BrokeredAccessTokenProjector } from "../brokered/projector.js";
import { ConnectionFailure } from "../failures.js";
import { parseByoOAuthBundle, serializeByoOAuthBundle } from "./bundle.js";
import { isReconnectError, requestOAuthToken, type OAuthTokenResult } from "./token-request.js";
import type { ByoAccessToken, ByoOAuthProviderDescriptor } from "./types.js";

/**
 * Turns a connected item's `oauth-bundle` into a short-lived access token, and
 * is the only place a refresh token is ever spent.
 *
 * Every projection for one item runs in turn: read the bundle from Vault,
 * serve the cached token while it is comfortably valid, otherwise refresh and
 * write a rotated refresh token back before the next caller reads. That order
 * is what Box needs, whose refresh tokens work once: two refreshes racing on
 * one bundle, or a read that started before a write-back finished, would spend
 * the same token twice and lose the connection. Microsoft rotates too (the old
 * token stays valid for a while); Dropbox does not rotate.
 *
 * The cache is keyed on the bundle's own fingerprint, so a reconnect, or a
 * write-back this process did not make, discards the cached token.
 *
 * A write-back that fails leaves the only refresh token the provider still
 * honours in this process (Box spent the one Vault holds). It is kept, keyed to
 * the Vault material it replaces: while Vault still returns that material, the
 * kept bundle is the refresh source and every turn retries the write first.
 * It goes once Vault holds it, or once the item changes to anything else (a
 * re-consent or a disconnect). A restart before the write lands loses it, and
 * the connection then needs reconnecting, as before.
 */

const DEFAULT_REFRESH_SKEW_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

type Cached = {
  fingerprint: string;
  token: Buffer; // secret-scan-ok: short-lived projection
  expiresAt: number;
  accountEmail?: string;
};

/** A rotated bundle Vault has not taken yet, and the fingerprint of the Vault material it replaces. */
type Unstored = {
  replaces: string;
  material: Buffer; // secret-scan-ok: in-memory rotated bundle
};

export type ByoRefreshTokenWriteBack = (input: { itemId: string; material: Buffer }) => Promise<void>;

function fingerprint(material: Uint8Array): string {
  return createHash("sha256").update(material).digest("hex");
}

export class ByoAccessTokenProjector {
  readonly #descriptor: ByoOAuthProviderDescriptor;
  readonly #fetch: typeof globalThis.fetch;
  readonly #now: () => number;
  readonly #refreshSkewMs: number;
  readonly #requestTimeoutMs: number;
  readonly #writeBack: ByoRefreshTokenWriteBack;
  readonly #brokered?: BrokeredAccessTokenProjector;
  readonly #logger?: { warn(message: string): void };
  readonly #cache = new Map<string, Cached>();
  readonly #unstored = new Map<string, Unstored>();
  readonly #turns = new Map<string, Promise<unknown>>();

  constructor(options: {
    descriptor: ByoOAuthProviderDescriptor;
    writeBack: ByoRefreshTokenWriteBack;
    brokeredProjector?: BrokeredAccessTokenProjector;
    fetch?: typeof globalThis.fetch;
    now?: () => number;
    refreshSkewMs?: number;
    requestTimeoutMs?: number;
    logger?: { warn(message: string): void };
  }) {
    this.#descriptor = options.descriptor;
    this.#writeBack = options.writeBack;
    this.#brokered = options.brokeredProjector;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? Date.now;
    this.#refreshSkewMs = options.refreshSkewMs ?? DEFAULT_REFRESH_SKEW_MS;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.#logger = options.logger;
  }

  /** `load` resolves the item's current bundle; it runs inside this item's turn and its buffer is wiped here. */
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

  clear(): void {
    for (const cached of this.#cache.values()) {
      cached.token.fill(0);
    }
    this.#cache.clear();
    for (const kept of this.#unstored.values()) {
      kept.material.fill(0);
    }
    this.#unstored.clear();
    this.#brokered?.clear();
  }

  async #projectInTurn(input: {
    itemId: string;
    load: () => Promise<Buffer>;
    forceRefresh?: boolean;
  }): Promise<ByoAccessToken> {
    const loaded = await input.load();
    let source: Buffer | undefined;
    try {
      if (isBrokeredConnectionBundle(loaded) && this.#brokered && isBrokeredAdapterId(this.#descriptor.id)) {
        return await this.#brokered.project({
          itemId: input.itemId,
          expectedProvider: this.#descriptor.id,
          load: async () => Buffer.from(loaded),
          ...(input.forceRefresh ? { forceRefresh: true } : {}),
        });
      }
      const settled = await this.#settleUnstored(input.itemId, loaded);
      source = settled.source;
      const current = settled.stored;
      const cached = this.#cache.get(input.itemId);
      if (cached && cached.fingerprint !== current) {
        cached.token.fill(0);
        this.#cache.delete(input.itemId);
      } else if (cached && !input.forceRefresh && cached.expiresAt > this.#now() + this.#refreshSkewMs) {
        return this.#copy(cached);
      }
      return this.#copy(await this.#refresh(input.itemId, source ?? loaded, current));
    } finally {
      loaded.fill(0);
      source?.fill(0);
    }
  }

  /**
   * The bundle to refresh from and the fingerprint of what Vault now holds.
   * Retries a failed write-back first; `source` is a copy of the kept bundle
   * while Vault still lacks it.
   */
  async #settleUnstored(itemId: string, loaded: Buffer): Promise<{ stored: string; source?: Buffer }> {
    const stored = fingerprint(loaded);
    const kept = this.#unstored.get(itemId);
    if (!kept) {
      return { stored };
    }
    const keptPrint = fingerprint(kept.material);
    if (kept.replaces === stored) {
      try {
        await this.#store(itemId, kept.material);
      } catch {
        return { stored, source: Buffer.from(kept.material) };
      }
      this.#forgetUnstored(itemId);
      this.#rekeyCache(itemId, stored, keptPrint);
      return { stored: keptPrint, source: Buffer.from(kept.material) };
    }
    // Vault holds the kept bundle after all (a write that failed late), or the item moved on.
    this.#forgetUnstored(itemId);
    if (keptPrint === stored) {
      this.#rekeyCache(itemId, kept.replaces, stored);
    }
    return { stored };
  }

  /** Writes a copy, so the writer may wipe what it was given while this keeps the original. */
  async #store(itemId: string, material: Buffer): Promise<void> {
    const copy = Buffer.from(material);
    try {
      await this.#writeBack({ itemId, material: copy });
    } finally {
      copy.fill(0);
    }
  }

  #forgetUnstored(itemId: string): void {
    this.#unstored.get(itemId)?.material.fill(0);
    this.#unstored.delete(itemId);
  }

  /** The cached token came from the kept bundle's lineage, so it stays valid for the material Vault now holds. */
  #rekeyCache(itemId: string, from: string, to: string): void {
    const cached = this.#cache.get(itemId);
    if (cached?.fingerprint === from) {
      cached.fingerprint = to;
    }
  }

  #copy(cached: Cached): ByoAccessToken {
    return {
      accessToken: cached.token.toString("utf8"), // secret-scan-ok: short-lived trusted projection
      expiresAt: cached.expiresAt,
      ...(cached.accountEmail ? { accountEmail: cached.accountEmail } : {}),
    };
  }

  async #refresh(itemId: string, material: Buffer, current: string): Promise<Cached> {
    const label = this.#descriptor.label;
    const bundle = parseByoOAuthBundle(material, this.#descriptor.id);
    let result: OAuthTokenResult;
    try {
      result = await requestOAuthToken({
        fetch: this.#fetch,
        timeoutMs: this.#requestTimeoutMs,
        tokenUrl: this.#descriptor.tokenUrl(bundle.options),
        clientId: bundle.clientId,
        clientSecret: bundle.clientSecret, // secret-scan-ok: trusted OAuth refresh request
        scopes: this.#descriptor.scopeOnTokenRequest ? bundle.scopes : undefined,
        grant: { type: "refresh_token", refreshToken: bundle.refreshToken }, // secret-scan-ok: trusted OAuth refresh request
      });
    } catch (error) {
      if (isReconnectError(error)) {
        throw new ConnectionFailure(
          "needs_reconnect",
          `${label} connection needs to be reconnected`,
          this.#descriptor.id,
        );
      }
      throw new Error(`${label} access token refresh failed`, { cause: error });
    }

    let stored = current;
    if (result.refreshToken && result.refreshToken !== bundle.refreshToken) {
      const rotated = serializeByoOAuthBundle({
        provider: bundle.provider,
        clientId: bundle.clientId,
        clientSecret: bundle.clientSecret, // secret-scan-ok: trusted Vault material
        refreshToken: result.refreshToken, // secret-scan-ok: rotated durable token
        scopes: bundle.scopes,
        ...(bundle.accountEmail ? { accountEmail: bundle.accountEmail } : {}),
        options: bundle.options,
      });
      try {
        await this.#store(itemId, rotated);
        stored = fingerprint(rotated);
        this.#forgetUnstored(itemId);
      } catch (error) {
        this.#logger?.warn(
          `[connections:${this.#descriptor.id}] rotated refresh token was not stored, kept in memory and retried: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        this.#forgetUnstored(itemId);
        this.#unstored.set(itemId, { replaces: current, material: Buffer.from(rotated) });
      } finally {
        rotated.fill(0);
      }
    }

    const previous = this.#cache.get(itemId);
    previous?.token.fill(0);
    const cached: Cached = {
      fingerprint: stored,
      token: Buffer.from(result.accessToken, "utf8"), // secret-scan-ok: short-lived projection
      expiresAt: this.#now() + Math.floor(result.expiresIn * 1_000),
      ...((result.accountEmail ?? bundle.accountEmail)
        ? { accountEmail: result.accountEmail ?? bundle.accountEmail }
        : {}),
    };
    this.#cache.set(itemId, cached);
    return cached;
  }
}
