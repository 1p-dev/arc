import { createHash } from "node:crypto";
import { withTimeout } from "../../infra/timeout.js";
import type { ConnectionClientAdapterId, ConnectionClientRegistration } from "../../plugins/types.js";
import {
  normalizeOpaqueBlob,
  parseBrokeredConnectionBundle,
  serializeBrokeredConnectionBundle,
} from "./bundle.js";
import { BROKERED_ADAPTER_LABELS, findConnectionClientById } from "./client-registry.js";
import { safeBrokeredErrorCode, toBrokeredRefreshError } from "./errors.js";

/**
 * Turns a brokered Vault `oauth-bundle` into a short-lived access token by calling
 * the registered connection client's `accessToken`.
 *
 * Serializes per item (matching `ByoAccessTokenProjector`), caches the short-lived
 * access token in memory keyed by bundle fingerprint, writes rotated blobs back to
 * Vault in place, and keeps an unstored rotated blob in memory to retry write-back
 * on the next turn if Vault write-back temporarily fails.
 *
 * Neither access tokens nor opaque connection blobs ever reach logs or error text.
 */

const DEFAULT_REFRESH_SKEW_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const MAX_ACCESS_TOKEN_LENGTH = 32 * 1_024;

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

export type BrokeredProjectedAccessToken = {
  accessToken: string; // secret-scan-ok: short-lived trusted projection
  expiresAt: number;
  accountEmail?: string;
};

export type BrokeredBlobWriteBack = (input: { itemId: string; material: Buffer }) => Promise<void>;

function fingerprint(material: Uint8Array): string {
  return createHash("sha256").update(material).digest("hex");
}

function validAccessToken(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  // oxlint-disable-next-line no-control-regex -- reject NUL/newlines in access tokens.
  if (!trimmed || trimmed.length > MAX_ACCESS_TOKEN_LENGTH || /[\r\n\0]/u.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

export class BrokeredAccessTokenProjector {
  readonly #writeBack: BrokeredBlobWriteBack;
  readonly #resolveClients: () => readonly ConnectionClientRegistration[] | undefined;
  readonly #now: () => number;
  readonly #refreshSkewMs: number;
  readonly #requestTimeoutMs: number;
  readonly #logger?: { warn(message: string): void };
  readonly #cache = new Map<string, Cached>();
  readonly #unstored = new Map<string, Unstored>();
  readonly #turns = new Map<string, Promise<unknown>>();

  constructor(options: {
    writeBack: BrokeredBlobWriteBack;
    clients?: readonly ConnectionClientRegistration[];
    now?: () => number;
    refreshSkewMs?: number;
    requestTimeoutMs?: number;
    logger?: { warn(message: string): void };
  }) {
    this.#writeBack = options.writeBack;
    this.#resolveClients = () => options.clients;
    this.#now = options.now ?? Date.now;
    this.#refreshSkewMs = options.refreshSkewMs ?? DEFAULT_REFRESH_SKEW_MS;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.#logger = options.logger;
  }

  /** Serializes projection per itemId; wipes the loaded material buffer before returning. */
  async project(input: {
    itemId: string;
    expectedProvider?: ConnectionClientAdapterId;
    load: () => Promise<Buffer>;
    forceRefresh?: boolean;
  }): Promise<BrokeredProjectedAccessToken> {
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
  }

  evict(itemId: string): void {
    const cached = this.#cache.get(itemId);
    if (cached) {
      cached.token.fill(0);
      this.#cache.delete(itemId);
    }
    this.#forgetUnstored(itemId);
  }

  async #projectInTurn(input: {
    itemId: string;
    expectedProvider?: ConnectionClientAdapterId;
    load: () => Promise<Buffer>;
    forceRefresh?: boolean;
  }): Promise<BrokeredProjectedAccessToken> {
    const loaded = await input.load();
    let source: Buffer | undefined;
    try {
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
      return this.#copy(
        await this.#refresh(input.itemId, source ?? loaded, current, input.expectedProvider, input.forceRefresh),
      );
    } finally {
      loaded.fill(0);
      source?.fill(0);
    }
  }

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
    this.#forgetUnstored(itemId);
    if (keptPrint === stored) {
      this.#rekeyCache(itemId, kept.replaces, stored);
    }
    return { stored };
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
    this.#unstored.get(itemId)?.material.fill(0);
    this.#unstored.delete(itemId);
  }

  #rekeyCache(itemId: string, from: string, to: string): void {
    const cached = this.#cache.get(itemId);
    if (cached?.fingerprint === from) {
      cached.fingerprint = to;
    }
  }

  #copy(cached: Cached): BrokeredProjectedAccessToken {
    return {
      accessToken: cached.token.toString("utf8"), // secret-scan-ok: short-lived trusted projection
      expiresAt: cached.expiresAt,
      ...(cached.accountEmail ? { accountEmail: cached.accountEmail } : {}),
    };
  }

  async #refresh(
    itemId: string,
    material: Buffer,
    current: string,
    expectedProvider?: ConnectionClientAdapterId,
    forceRefresh?: boolean,
  ): Promise<Cached> {
    const bundle = parseBrokeredConnectionBundle(material, expectedProvider);
    const label = BROKERED_ADAPTER_LABELS[bundle.provider];
    const client = findConnectionClientById(bundle.clientId, this.#resolveClients());
    if (!client) {
      throw new Error(`${label} managed sign-in client "${bundle.clientId}" is not available`);
    }

    const controller = new AbortController();
    let result: Awaited<ReturnType<ConnectionClientRegistration["accessToken"]>>;
    try {
      result = await withTimeout(
        client.accessToken({
          adapter: bundle.provider,
          connection: bundle.connection,
          ...(forceRefresh ? { forceRefresh: true } : {}),
          signal: controller.signal,
        }),
        this.#requestTimeoutMs,
        () => {
          controller.abort();
          return Object.assign(new Error("timeout"), { code: "unavailable" });
        },
      );
    } catch (error) {
      const code = safeBrokeredErrorCode(error, "refresh_failed");
      this.#logger?.warn(`[connections:${bundle.provider}] brokered token refresh failed code=${code}`);
      throw toBrokeredRefreshError(error, bundle.provider, label);
    }

    const accessToken = validAccessToken(result?.accessToken); // secret-scan-ok
    const expiresAt = typeof result?.expiresAt === "number" && Number.isFinite(result.expiresAt) ? result.expiresAt : 0;
    if (!accessToken || expiresAt <= 0) {
      this.#logger?.warn(`[connections:${bundle.provider}] brokered token refresh returned invalid payload`);
      throw new Error(`${label} access token refresh failed`);
    }

    let stored = current;
    if (result.connection !== undefined) {
      const rotatedBlob = normalizeOpaqueBlob(result.connection); // secret-scan-ok
      if (!rotatedBlob) {
        this.#logger?.warn(`[connections:${bundle.provider}] brokered token refresh returned invalid rotated blob`);
        throw new Error(`${label} access token refresh failed`);
      }
      if (rotatedBlob !== bundle.connection) {
        const rotated = serializeBrokeredConnectionBundle({
          provider: bundle.provider,
          clientId: bundle.clientId,
          connection: rotatedBlob,
          scopes: bundle.scopes,
          capabilities: bundle.capabilities,
          ...(bundle.accountEmail ? { accountEmail: bundle.accountEmail } : {}),
          ...(bundle.accountId ? { accountId: bundle.accountId } : {}),
        });
        try {
          await this.#store(itemId, rotated);
          stored = fingerprint(rotated);
          this.#forgetUnstored(itemId);
        } catch {
          this.#logger?.warn(
            `[connections:${bundle.provider}] rotated brokered credential was not stored, kept in memory and retried`,
          );
          this.#forgetUnstored(itemId);
          this.#unstored.set(itemId, { replaces: current, material: Buffer.from(rotated) });
        } finally {
          rotated.fill(0);
        }
      }
    }

    const previous = this.#cache.get(itemId);
    previous?.token.fill(0);
    const cached: Cached = {
      fingerprint: stored,
      token: Buffer.from(accessToken, "utf8"), // secret-scan-ok: short-lived projection
      expiresAt,
      ...(bundle.accountEmail ? { accountEmail: bundle.accountEmail } : {}),
    };
    this.#cache.set(itemId, cached);
    return cached;
  }
}
