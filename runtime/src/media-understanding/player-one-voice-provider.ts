import { createHash } from "node:crypto";
import { FailoverError } from "../agents/failover-error.js";
import type { ProviderAccountTest } from "../agents/providers/account-test/contract.js";
import { countWords, listLength, readAccountTestResponse } from "../agents/providers/account-test/http.js";
import type { ProviderAccess } from "../agents/providers/provider-access.js";
import { getVaultManagedOidcClientSecretRevision } from "../canon/platform-oidc-custody-state.js";
import {
  PLAYER_ONE_VOICE_MODELS_AUDIENCE,
  PLAYER_ONE_VOICE_PROFILE_ID,
  PLAYER_ONE_VOICE_PROVIDER_ID,
  PLAYER_ONE_VOICE_PROXY_MAX_BYTES,
  PLAYER_ONE_VOICE_UPSTREAM_BASE_URL,
  resolvePlayerOneVoiceProxyConfig,
} from "../canon/player-one-voice.js";
import { curatedDefaultFor } from "../catalog/curated-models.js";
import {
  PLAYER_ONE_OIDC_CLIENT_ID_ENV,
  PLAYER_ONE_OIDC_CLIENT_SECRET_ENV,
  PLAYER_ONE_OIDC_ISSUER_ENV,
} from "../gateway/player-one-auth-service.js";
import {
  createInstanceTokenSource,
  createOidcInstanceTokenFetcher,
  resolvePlayerOneInstanceOidcClientWithVault,
  type PlayerOneInstanceTokenSource,
} from "../gateway/player-one-instance-token.js";
import { formatErrorMessage } from "../infra/errors.js";
import { safeFailureMessage } from "../logging/safe-failure-message.js";
import { transcribeOpenAiCompatibleAudio } from "./openai-compatible-audio.js";
import { readErrorResponse } from "./shared.js";
import type { MediaUnderstandingProvider } from "./types.js";

export const PLAYER_ONE_VOICE_ACCOUNT_TEST_METHOD =
  "Checked the platform's transcription key with Groq's model list (no audio sent, nothing billed)";

export const PLAYER_ONE_VOICE_PROXY_ACCOUNT_TEST_METHOD =
  "Checked Player One Voice with the platform model proxy's model list (no audio sent, nothing billed)";

const MODELS_PROXY_TOKEN_LABEL = "model proxy";
const DEFAULT_PROXY_RATE_LIMIT_COOLDOWN_MS = 60_000;
const MIN_PROXY_RATE_LIMIT_COOLDOWN_MS = 1_000;
const MAX_PROXY_RATE_LIMIT_COOLDOWN_MS = 24 * 60 * 60_000;
const MISSING_OIDC_CREDENTIALS_ERROR =
  "Player One Voice proxy requires instance OIDC credentials (PLAYER_ONE_OIDC_ISSUER, PLAYER_ONE_OIDC_CLIENT_ID, PLAYER_ONE_OIDC_CLIENT_SECRET).";

export type PlayerOneVoiceProxyOptions = {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  tokenSource?: PlayerOneInstanceTokenSource;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

let cachedModelsToken: {
  key: string;
  issuer: string;
  clientId: string;
  envSecret: string | null;
  revision: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  source: PlayerOneInstanceTokenSource;
} | null = null;
const proxyCooldownUntilMs = new Map<string, number>();

/** Reset process-local model proxy token cache and Retry-After cooldowns (for tests). */
export function resetPlayerOneVoiceProxyStateForTests(): void {
  cachedModelsToken = null;
  proxyCooldownUntilMs.clear();
}

/**
 * Parse an HTTP `Retry-After` header (integer/decimal delta-seconds or HTTP-date)
 * into milliseconds, clamped to `[1s, 24h]`, or undefined when absent or invalid.
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
): number | undefined {
  const trimmed = headerValue?.trim();
  if (!trimmed) {
    return undefined;
  }
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) {
      return undefined;
    }
    return clampRetryAfterMs(Math.ceil(seconds * 1000));
  }
  const parsedDateMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedDateMs)) {
    return undefined;
  }
  return clampRetryAfterMs(Math.max(0, parsedDateMs - nowMs));
}

function clampRetryAfterMs(ms: number): number {
  return Math.min(MAX_PROXY_RATE_LIMIT_COOLDOWN_MS, Math.max(MIN_PROXY_RATE_LIMIT_COOLDOWN_MS, ms));
}

function formatRetryAfterSeconds(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1000));
}

/**
 * Throw a plain `FailoverError` (`rate_limit`, HTTP 429) without touching the
 * network if the proxy previously answered 429 and its `Retry-After` window
 * has not elapsed yet.
 */
export function checkPlayerOneVoiceProxyCooldown(baseUrl: string, now: () => number = Date.now): void {
  const until = proxyCooldownUntilMs.get(baseUrl);
  if (until === undefined) {
    return;
  }
  const remainingMs = until - now();
  if (remainingMs <= 0) {
    proxyCooldownUntilMs.delete(baseUrl);
    return;
  }
  const seconds = formatRetryAfterSeconds(remainingMs);
  throw new FailoverError(`Player One Voice transcription rate-limited (HTTP 429); try again in ${seconds}s.`, {
    reason: "rate_limit",
    provider: PLAYER_ONE_VOICE_PROVIDER_ID,
    status: 429,
    retryAfterMs: remainingMs,
  });
}

/** Record a 429 cooldown window for `baseUrl` from its `Retry-After` header (or a safe default). */
export function recordPlayerOneVoiceProxyRateLimit(
  baseUrl: string,
  retryAfterHeader: string | null | undefined,
  now: () => number = Date.now,
): number {
  const nowMs = now();
  const retryAfterMs = parseRetryAfterMs(retryAfterHeader, nowMs) ?? DEFAULT_PROXY_RATE_LIMIT_COOLDOWN_MS;
  const until = nowMs + retryAfterMs;
  const existing = proxyCooldownUntilMs.get(baseUrl) ?? 0;
  proxyCooldownUntilMs.set(baseUrl, Math.max(existing, until));
  return retryAfterMs;
}

async function resolveModelsTokenSource(
  options: PlayerOneVoiceProxyOptions = {},
): Promise<PlayerOneInstanceTokenSource | null> {
  if (options.tokenSource) {
    return options.tokenSource;
  }
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const envIssuer = env[PLAYER_ONE_OIDC_ISSUER_ENV]?.trim() || "";
  const envClientId = env[PLAYER_ONE_OIDC_CLIENT_ID_ENV]?.trim() || "";
  const envSecret = env[PLAYER_ONE_OIDC_CLIENT_SECRET_ENV]?.trim() || null; // secret-scan-ok: env lookup
  const revision = getVaultManagedOidcClientSecretRevision();
  if (
    cachedModelsToken &&
    cachedModelsToken.issuer === envIssuer &&
    cachedModelsToken.clientId === envClientId &&
    cachedModelsToken.envSecret === envSecret &&
    cachedModelsToken.revision === revision &&
    cachedModelsToken.fetchImpl === options.fetchImpl &&
    cachedModelsToken.now === now
  ) {
    return cachedModelsToken.source;
  }
  const client = await resolvePlayerOneInstanceOidcClientWithVault(env);
  if (!client) {
    return null;
  }
  const secretDigest = createHash("sha256").update(client.clientSecret, "utf8").digest("hex");
  const key = `${client.issuer}\0${client.clientId}\0${secretDigest}`;
  if (
    cachedModelsToken &&
    cachedModelsToken.key === key &&
    cachedModelsToken.fetchImpl === options.fetchImpl &&
    cachedModelsToken.now === now
  ) {
    cachedModelsToken.envSecret = envSecret;
    cachedModelsToken.revision = revision;
    return cachedModelsToken.source;
  }
  const source = createInstanceTokenSource({
    requestGrant: createOidcInstanceTokenFetcher(client, {
      audience: PLAYER_ONE_VOICE_MODELS_AUDIENCE,
      label: MODELS_PROXY_TOKEN_LABEL,
      fetchImpl: options.fetchImpl,
    }),
    now,
  });
  cachedModelsToken = {
    key,
    issuer: client.issuer,
    clientId: client.clientId,
    envSecret,
    revision,
    fetchImpl: options.fetchImpl,
    now,
    source,
  };
  return source;
}

/**
 * Resolve the normalized proxy base URL and a short-lived `models`-audience
 * instance bearer token. Fails closed when `PLAYER_ONE_VOICE_BASE_URL` is
 * invalid or instance OIDC credentials are absent.
 */
export async function resolvePlayerOneVoiceProxyBearer(
  options: PlayerOneVoiceProxyOptions = {},
): Promise<{ baseUrl: string; bearer: string }> {
  const proxy = resolvePlayerOneVoiceProxyConfig(options.env);
  if (!proxy.configured) {
    throw new Error("Player One Voice proxy is not configured.");
  }
  if (!proxy.ok) {
    throw new Error(proxy.error);
  }
  const source = await resolveModelsTokenSource(options);
  if (!source) {
    throw new Error(MISSING_OIDC_CREDENTIALS_ERROR);
  }
  const bearer = await source();
  if (!bearer?.trim()) {
    throw new Error("Player One Voice proxy token was not issued.");
  }
  return { baseUrl: proxy.baseUrl, bearer };
}

/**
 * Resolve Player One Voice's proxy connection for `providers.testAccount`
 * (`account-test.ts`), returning the `models`-audience token so `runAccountTest`
 * redacts it from all outputs.
 */
export async function resolvePlayerOneVoiceProxyConnection(
  options: PlayerOneVoiceProxyOptions = {},
): Promise<ProviderAccess> {
  try {
    const { baseUrl, bearer } = await resolvePlayerOneVoiceProxyBearer(options);
    return {
      ok: true,
      provider: PLAYER_ONE_VOICE_PROVIDER_ID,
      apiKey: bearer, // secret-scan-ok: short-lived instance token passed to account test
      baseUrl,
      profileId: PLAYER_ONE_VOICE_PROFILE_ID,
    };
  } catch (err) {
    return {
      ok: false,
      provider: PLAYER_ONE_VOICE_PROVIDER_ID,
      reason: "unavailable",
      message: formatErrorMessage(err),
    };
  }
}

/**
 * Test on the Player One Voice row (T-1207 / T-1211): reads the model list on
 * the platform's endpoint (`PLAYER_ONE_VOICE_BASE_URL` with an instance
 * `models`-audience token when set, else Groq's endpoint with the platform key),
 * which proves auth and spends nothing: a refused credential fails as `auth`, a
 * throttled one as `rate_limit` (including `Retry-After` when present). The
 * credential goes only to the platform's endpoint, never to a connection's
 * address, and a redirect is never followed.
 */
export function playerOneVoiceAccountTest(
  fetchFn: typeof fetch = fetch,
  options: PlayerOneVoiceProxyOptions = {},
): ProviderAccountTest {
  return async (ctx) => {
    const proxy = resolvePlayerOneVoiceProxyConfig(options.env);
    if (!proxy.configured) {
      const authorization = `Bearer ${ctx.connection.apiKey}`; // secret-scan-ok: the seam's key passed on, no literal
      const response = await fetchFn(`${PLAYER_ONE_VOICE_UPSTREAM_BASE_URL}/models`, {
        headers: { Accept: "application/json", Authorization: authorization },
        redirect: "manual",
        signal: ctx.signal,
      });
      return readAccountTestResponse(response, {
        method: PLAYER_ONE_VOICE_ACCOUNT_TEST_METHOD,
        detail: (body) => {
          const count = listLength(body, "data");
          return count === undefined ? undefined : `The key works (${countWords(count, "model", "models")} listed)`;
        },
      });
    }
    if (!proxy.ok) {
      return {
        ok: false,
        method: PLAYER_ONE_VOICE_PROXY_ACCOUNT_TEST_METHOD,
        reason: "unavailable",
        message: proxy.error,
      };
    }
    const bearer = options.tokenSource ? await options.tokenSource() : ctx.connection.apiKey?.trim();
    if (!bearer?.trim()) {
      return {
        ok: false,
        method: PLAYER_ONE_VOICE_PROXY_ACCOUNT_TEST_METHOD,
        reason: "auth",
        message: "Player One Voice proxy token is missing.",
      };
    }
    const response = await fetchFn(`${proxy.baseUrl}/models`, {
      headers: { Accept: "application/json", Authorization: `Bearer ${bearer}` },
      redirect: "manual",
      signal: ctx.signal,
    });
    const outcome = await readAccountTestResponse(response, {
      method: PLAYER_ONE_VOICE_PROXY_ACCOUNT_TEST_METHOD,
      detail: (body) => {
        const count = listLength(body, "data");
        return count === undefined ? undefined : `The proxy works (${countWords(count, "model", "models")} listed)`;
      },
    });
    if (!outcome.ok && response.status === 429) {
      const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"), (options.now ?? Date.now)());
      const retryHint = retryAfterMs !== undefined ? ` (retry after ${formatRetryAfterSeconds(retryAfterMs)}s)` : "";
      const redacted = safeFailureMessage(outcome.message, { keys: [bearer] });
      return {
        ...outcome,
        message: retryHint ? redacted.replace(/^HTTP 429\b/, `HTTP 429${retryHint}`) : redacted,
      };
    }
    return outcome.ok ? outcome : { ...outcome, message: safeFailureMessage(outcome.message, { keys: [bearer] }) };
  };
}

/**
 * Build Player One Voice's media-understanding provider. When
 * `PLAYER_ONE_VOICE_BASE_URL` is set, transcribes through the platform model
 * proxy with the instance's `models`-audience OIDC token (no `GROQ_API_KEY`,
 * 25 MB cap, no redirects, `Retry-After` honoured on 429 without tight retries).
 * When unset, uses the platform's synced Groq key against Groq directly.
 */
export function createPlayerOneVoiceMediaUnderstandingProvider(
  options: PlayerOneVoiceProxyOptions = {},
): MediaUnderstandingProvider {
  const now = options.now ?? Date.now;
  return {
    id: PLAYER_ONE_VOICE_PROVIDER_ID,
    capabilities: ["audio"],
    testAccount: playerOneVoiceAccountTest(options.fetchImpl ?? fetch, options),
    transcribeAudio: async (req) => {
      const proxy = resolvePlayerOneVoiceProxyConfig(options.env);
      if (!proxy.configured) {
        return await transcribeOpenAiCompatibleAudio({
          ...req,
          // The platform's endpoint, whatever a config row says: the key is for it alone.
          baseUrl: PLAYER_ONE_VOICE_UPSTREAM_BASE_URL,
          defaultBaseUrl: PLAYER_ONE_VOICE_UPSTREAM_BASE_URL,
          defaultModel: curatedDefaultFor(PLAYER_ONE_VOICE_PROVIDER_ID, "transcription"),
          verboseJson: true,
        });
      }
      if (!proxy.ok) {
        throw new Error(proxy.error);
      }
      if (req.buffer.byteLength > PLAYER_ONE_VOICE_PROXY_MAX_BYTES) {
        throw new Error("Audio file exceeds the Player One Voice proxy limit of 25 MB.");
      }
      checkPlayerOneVoiceProxyCooldown(proxy.baseUrl, now);
      const { baseUrl, bearer } = await resolvePlayerOneVoiceProxyBearer({
        env: options.env,
        tokenSource: options.tokenSource,
        fetchImpl: options.fetchImpl,
        now,
      });
      const headers = req.headers
        ? Object.fromEntries(Object.entries(req.headers).filter(([key]) => key.toLowerCase() !== "authorization"))
        : undefined;
      return await transcribeOpenAiCompatibleAudio({
        ...req,
        ...(headers ? { headers } : { headers: undefined }),
        apiKey: bearer, // secret-scan-ok: short-lived instance token for audience models
        // Always the configured platform proxy endpoint, ignoring any config row baseUrl.
        baseUrl,
        defaultBaseUrl: PLAYER_ONE_VOICE_UPSTREAM_BASE_URL,
        defaultModel: curatedDefaultFor(PLAYER_ONE_VOICE_PROVIDER_ID, "transcription"),
        verboseJson: true,
        maxRedirects: 0,
        onErrorResponse: async (res) => {
          const rawDetail = await readErrorResponse(res);
          const detail = rawDetail ? safeFailureMessage(rawDetail, { keys: [bearer] }) : undefined;
          const suffix = detail ? `: ${detail}` : "";
          if (res.status === 429) {
            const retryAfterMs = recordPlayerOneVoiceProxyRateLimit(baseUrl, res.headers.get("retry-after"), now);
            const seconds = formatRetryAfterSeconds(retryAfterMs);
            throw new FailoverError(
              `Player One Voice transcription rate-limited (HTTP 429, retry after ${seconds}s)${suffix}`,
              {
                reason: "rate_limit",
                provider: PLAYER_ONE_VOICE_PROVIDER_ID,
                status: 429,
                retryAfterMs,
              },
            );
          }
          throw new Error(`Audio transcription failed (HTTP ${res.status})${suffix}`);
        },
      });
    },
  };
}

/**
 * Player One Voice's transcriber (canon/player-one-voice.ts): either the
 * platform's model proxy on the instance's `models`-audience token (when
 * `PLAYER_ONE_VOICE_BASE_URL` is set) or the platform's Groq key sent to Groq's
 * speech-to-text endpoint. Audio only: it describes nothing and runs no chat.
 */
export const playerOneVoiceMediaUnderstandingProvider: MediaUnderstandingProvider =
  createPlayerOneVoiceMediaUnderstandingProvider();
