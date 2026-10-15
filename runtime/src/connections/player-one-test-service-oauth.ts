import type {
  VaultAuthorizationContext,
  VaultHttpUsePolicy,
  VaultUseBinding,
  VaultUseSession,
} from "../vault/types.js";

export const PLAYER_ONE_TEST_SERVICE_ADAPTER_ID = "player-one-test-service";
export const PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER = "player-one-test-service";
export const PLAYER_ONE_TEST_CONNECTION_RECEIVER_URL_ENV = "PLAYER_ONE_TEST_CONNECTION_RECEIVER_URL";

const PLAYER_ONE_TEST_SERVICE_BUNDLE_VERSION = 1;
const DEFAULT_REFRESH_SKEW_MS = 250;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
const MAX_ACCESS_TOKEN_LIFETIME_SECONDS = 24 * 60 * 60;
const PLAYER_ONE_TEST_SERVICE_SAFE_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);

export type PlayerOneTestServiceEnvironment = Readonly<Record<string, string | undefined>>;

export type PlayerOneTestServiceOAuthBundleInput = {
  clientId: string; // secret-scan-ok
  clientSecret: string; // secret-scan-ok
  refreshToken: string; // secret-scan-ok
  scopes: string[];
};

type PlayerOneTestServiceOAuthBundle = PlayerOneTestServiceOAuthBundleInput & {
  version: typeof PLAYER_ONE_TEST_SERVICE_BUNDLE_VERSION;
  provider: typeof PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER;
};

export type PlayerOneTestServiceMaterialProjectionInput = {
  material: Buffer; // secret-scan-ok
  binding: VaultUseBinding;
  session: VaultUseSession;
  context: VaultAuthorizationContext;
};

type PlayerOneTestServiceAccessTokenProjectorOptions = {
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  refreshSkewMs?: number;
  requestTimeoutMs?: number;
  env?: PlayerOneTestServiceEnvironment;
};

type CachedAccessToken = {
  itemId: string;
  itemVersion: number;
  receiverOrigin: string;
  token: Buffer; // secret-scan-ok
  expiresAt: number;
  cleanupTimer?: ReturnType<typeof setTimeout>;
};

type TokenResponse = {
  access_token?: unknown; // secret-scan-ok
  expires_in?: unknown;
  token_type?: unknown;
  error?: unknown;
};

function requiredSecret(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim();
  // oxlint-disable-next-line no-control-regex -- a NUL or newline in a token or scope is what this rejects.
  if (!normalized || normalized.length > 32 * 1024 || /[\r\n\0]/u.test(normalized)) {
    return undefined;
  }
  return normalized;
}

function normalizedScopes(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 128) {
    return undefined;
  }
  const scopes = value.map((scope) => (typeof scope === "string" ? scope.trim() : ""));
  // oxlint-disable-next-line no-control-regex -- a NUL or newline in a token or scope is what this rejects.
  if (scopes.some((scope) => !scope || scope.length > 2_048 || /[\s\r\n\0]/u.test(scope))) {
    return undefined;
  }
  return [...new Set(scopes)].toSorted();
}

export function resolvePlayerOneTestServiceReceiverUrl(
  env: PlayerOneTestServiceEnvironment = process.env,
): URL | undefined {
  const raw = env[PLAYER_ONE_TEST_CONNECTION_RECEIVER_URL_ENV];
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const normalized = raw.trim();
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    throw new Error("Player One test service receiver URL is invalid");
  }
  const port = Number(url.port);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    !Number.isSafeInteger(port) ||
    port < 1 ||
    port > 65_535 ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("Player One test service receiver URL is invalid");
  }
  return new URL(`http://127.0.0.1:${port}/`);
}

function requireReceiver(env: PlayerOneTestServiceEnvironment): URL {
  const receiver = resolvePlayerOneTestServiceReceiverUrl(env);
  if (!receiver) {
    throw new Error("Player One test service connection receiver is disabled");
  }
  return receiver;
}

function parseBundle(material: Uint8Array): PlayerOneTestServiceOAuthBundle {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(material).toString("utf8")) as unknown;
  } catch {
    throw new Error("Player One test service OAuth bundle is invalid");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Player One test service OAuth bundle is invalid");
  }
  const record = parsed as Record<string, unknown>;
  const allowedKeys = new Set(["version", "provider", "clientId", "clientSecret", "refreshToken", "scopes"]);
  if (Object.keys(record).some((key) => !allowedKeys.has(key))) {
    throw new Error("Player One test service OAuth bundle is invalid");
  }
  const clientId = requiredSecret(record.clientId); // secret-scan-ok
  const clientSecret = requiredSecret(record.clientSecret); // secret-scan-ok
  const refreshToken = requiredSecret(record.refreshToken); // secret-scan-ok
  const scopes = normalizedScopes(record.scopes);
  if (
    record.version !== PLAYER_ONE_TEST_SERVICE_BUNDLE_VERSION ||
    record.provider !== PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER ||
    !clientId ||
    !clientSecret ||
    !refreshToken ||
    !scopes
  ) {
    throw new Error("Player One test service OAuth bundle is invalid");
  }
  return {
    version: PLAYER_ONE_TEST_SERVICE_BUNDLE_VERSION,
    provider: PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER,
    clientId,
    clientSecret,
    refreshToken,
    scopes,
  };
}

function hasPlayerOneTestServiceProviderMarker(material: Uint8Array): boolean {
  try {
    const parsed = JSON.parse(Buffer.from(material).toString("utf8")) as unknown;
    return (
      !!parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).provider === PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER
    );
  } catch {
    return false;
  }
}

export function isPlayerOneTestServiceOAuthBundle(material: Uint8Array): boolean {
  try {
    parseBundle(material);
    return true;
  } catch {
    return false;
  }
}

export function parsePlayerOneTestServiceOAuthBundle(
  material: Uint8Array,
  env: PlayerOneTestServiceEnvironment = process.env,
): PlayerOneTestServiceOAuthBundle {
  requireReceiver(env);
  return parseBundle(material);
}

export function serializePlayerOneTestServiceOAuthBundle(
  input: PlayerOneTestServiceOAuthBundleInput,
  env: PlayerOneTestServiceEnvironment = process.env,
): Buffer {
  requireReceiver(env);
  const clientId = requiredSecret(input.clientId); // secret-scan-ok
  const clientSecret = requiredSecret(input.clientSecret); // secret-scan-ok
  const refreshToken = requiredSecret(input.refreshToken); // secret-scan-ok
  const scopes = normalizedScopes(input.scopes);
  if (!clientId || !clientSecret || !refreshToken || !scopes) {
    throw new Error("Player One test service OAuth material is incomplete");
  }
  const bundle: PlayerOneTestServiceOAuthBundle = {
    version: PLAYER_ONE_TEST_SERVICE_BUNDLE_VERSION,
    provider: PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER,
    clientId,
    clientSecret,
    refreshToken,
    scopes,
  };
  return Buffer.from(JSON.stringify(bundle), "utf8");
}

function isExpectedPolicy(policy: VaultHttpUsePolicy, receiver: URL): boolean {
  const header = policy.injection.type === "bearer" ? policy.injection.header?.toLowerCase() : undefined;
  return (
    policy.transport === "structured" &&
    policy.scheme === "http" &&
    policy.host === receiver.hostname &&
    policy.port === Number(receiver.port) &&
    policy.methods.length > 0 &&
    policy.methods.every((method) => PLAYER_ONE_TEST_SERVICE_SAFE_METHODS.has(method)) &&
    policy.pathPrefixes.length === 1 &&
    policy.pathPrefixes[0] === "/api/v1/" &&
    policy.injection.type === "bearer" &&
    (header === undefined || header === "authorization") &&
    policy.envAliases.length === 0 &&
    policy.allowPrivateNetwork === true &&
    policy.allowSameOriginRedirects === false
  );
}

function validateProjectionBinding(input: PlayerOneTestServiceMaterialProjectionInput, receiver: URL): void {
  const policy = input.binding.policy;
  if (
    input.binding.consumer !== PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER ||
    input.session.consumer !== PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER ||
    input.context.consumer !== PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER ||
    policy.protocol !== "http" ||
    !isExpectedPolicy(policy, receiver)
  ) {
    throw new Error("Player One test service vault binding is invalid");
  }
}

function cacheKey(receiverOrigin: string, itemId: string, itemVersion: number): string {
  return `${receiverOrigin}\0${itemId}\0${itemVersion}`;
}

function reconnectError(errorCode?: string): Error {
  if (errorCode === "invalid_grant" || errorCode === "invalid_client") {
    return new Error("Player One test service connection needs to be reconnected");
  }
  return new Error("Player One test service access token refresh failed");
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
        throw new Error("Player One test service access token refresh failed");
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

export class PlayerOneTestServiceAccessTokenProjector {
  readonly #fetch?: typeof globalThis.fetch;
  readonly #now: () => number;
  readonly #refreshSkewMs: number;
  readonly #requestTimeoutMs: number;
  readonly #env: PlayerOneTestServiceEnvironment;
  readonly #cache = new Map<string, CachedAccessToken>();
  readonly #pending = new Map<string, Promise<CachedAccessToken>>();

  constructor(options: PlayerOneTestServiceAccessTokenProjectorOptions = {}) {
    this.#fetch = options.fetch;
    this.#now = options.now ?? Date.now;
    this.#refreshSkewMs = options.refreshSkewMs ?? DEFAULT_REFRESH_SKEW_MS;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.#env = options.env ?? process.env;
  }

  async project(input: PlayerOneTestServiceMaterialProjectionInput): Promise<Buffer> {
    if (input.binding.consumer !== PLAYER_ONE_TEST_SERVICE_BROKER_CONSUMER) {
      if (hasPlayerOneTestServiceProviderMarker(input.material)) {
        throw new Error("Player One test service OAuth material requires the Player One test service consumer");
      }
      return input.material;
    }
    const receiver = requireReceiver(this.#env);
    validateProjectionBinding(input, receiver);
    this.#prune(receiver.origin, input.session.itemId, input.session.itemVersion);
    const key = cacheKey(receiver.origin, input.session.itemId, input.session.itemVersion);
    const cached = this.#cache.get(key);
    if (cached && cached.expiresAt > this.#now() + this.#refreshSkewMs) {
      return Buffer.from(cached.token); // secret-scan-ok: copies a projected token
    }

    let refresh = this.#pending.get(key);
    if (!refresh) {
      refresh = this.#refresh(input.material, receiver, input.session.itemId, input.session.itemVersion);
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
    return Buffer.from(next.token); // secret-scan-ok: copies a projected token
  }

  clear(): void {
    for (const cached of this.#cache.values()) {
      this.#discard(cached);
    }
    this.#cache.clear();
  }

  #discard(cached: CachedAccessToken): void {
    if (cached.cleanupTimer) {
      clearTimeout(cached.cleanupTimer);
    }
    cached.token.fill(0);
  }

  #prune(receiverOrigin: string, itemId: string, itemVersion: number): void {
    const now = this.#now();
    for (const [key, cached] of this.#cache) {
      if (
        cached.expiresAt > now &&
        cached.receiverOrigin === receiverOrigin &&
        (cached.itemId !== itemId || cached.itemVersion === itemVersion)
      ) {
        continue;
      }
      this.#discard(cached);
      this.#cache.delete(key);
    }
  }

  async #refresh(material: Uint8Array, receiver: URL, itemId: string, itemVersion: number): Promise<CachedAccessToken> {
    const bundle = parseBundle(material);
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
      const fetcher = this.#fetch ?? globalThis.fetch;
      response = await fetcher(new URL("/oauth/token", receiver), {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: body.toString(),
        redirect: "error",
        signal: controller.signal,
      });
      responseText = await readResponseText(response);
    } catch {
      throw new Error("Player One test service access token refresh failed");
    } finally {
      clearTimeout(timeout);
    }
    let parsedPayload: unknown;
    try {
      parsedPayload = JSON.parse(responseText) as unknown;
    } catch {
      throw new Error("Player One test service access token refresh failed");
    }
    if (!parsedPayload || typeof parsedPayload !== "object" || Array.isArray(parsedPayload)) {
      throw new Error("Player One test service access token refresh failed");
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
      throw new Error("Player One test service access token refresh failed");
    }

    const token = Buffer.from(accessToken, "utf8"); // secret-scan-ok
    const cached: CachedAccessToken = {
      itemId,
      itemVersion,
      receiverOrigin: receiver.origin,
      token,
      expiresAt: this.#now() + Math.floor(expiresIn * 1_000),
    };
    const key = cacheKey(receiver.origin, itemId, itemVersion);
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

let playerOneTestServiceAccessTokenProjector: PlayerOneTestServiceAccessTokenProjector | undefined;

export async function projectPlayerOneTestServiceBrokerMaterial(
  input: PlayerOneTestServiceMaterialProjectionInput,
): Promise<Buffer> {
  playerOneTestServiceAccessTokenProjector ??= new PlayerOneTestServiceAccessTokenProjector();
  return await playerOneTestServiceAccessTokenProjector.project(input);
}
