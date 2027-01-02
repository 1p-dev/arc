/**
 * Canon fact: Player One Voice, the platform's own voice-only provider.
 *
 * An installation given `GROQ_API_KEY` carries the platform's key for voice.
 * It used to sit in the operator's auth-profile store as a `groq` account
 * (`groq:easy-infrastructure`), where every chat reader had to remember to skip
 * it, and `auth-profiles/order.ts` kept it as a last-resort account for Groq
 * chat: an explicit `groq/<model>` pick, and the raw protocol proxy, ran
 * customer chat on the platform's key (#764's "mechanism still owed").
 *
 * Now the key belongs to a provider of its own, `player-one-voice`, shown as "Player One
 * Voice" with the label "Included" (renamed from "Player One Provider", 2026-11-28). It serves the
 * voice purposes below and nothing else: no chat model, no pick, no fallback,
 * no router selection, no proxy, no models-tool set. It is not `groq`, so no
 * Groq reader meets it; the chat surfaces that could still be handed its id
 * refuse it through `isVoiceOnlyProvider`:
 *   - the chat model resolver (`pi-embedded-runner/model.ts`),
 *   - a model an operator or agent picks (`resolveAllowedModelRef`: session
 *     patches, the models tool, cron),
 *   - a routing chain entry or the provider order at the zod write boundary
 *     (`zod-schema.model-routing.ts`, which also covers `modelPicks`),
 *   - the raw protocol proxy (`protocol-proxy-inference.ts`).
 * The platform key itself is never a provider API key taken from the process
 * environment either (`isPlatformCredentialEnvironmentKey`, read by both env
 * lookups), which is what closes the `groq/<model>` hole once the key has left
 * the `groq` provider.
 *
 * Its transcription model is the model catalogue's (`player-one-voice`'s
 * `transcription` default, read when a clip is transcribed); the upstream it
 * calls is Groq's OpenAI-compatible speech-to-text endpoint.
 *
 * The UI holds no copy of the name or the label: `models.purposes` sends both
 * with the provider (`gateway/server-methods/model-purposes.ts`).
 *
 * The Accounts page never offers it: `providers.available` leaves it out and
 * `providers.set` / `providers.connect` refuse it, because the platform links
 * it at boot (`vault/managed-infrastructure-credentials.ts`).
 */

import { hasVaultManagedOidcClientSecret, hasVaultManagedOidcClientSecretFor } from "./platform-oidc-custody-state.js";

/** The provider id: the auth profile's provider, the media provider's id and the vault integration's. */
export const PLAYER_ONE_VOICE_PROVIDER_ID = "player-one-voice";

/** The one auth profile the platform key is linked as. */
export const PLAYER_ONE_VOICE_PROFILE_ID = `${PLAYER_ONE_VOICE_PROVIDER_ID}:platform`;

/** What the operator sees it called. */
export const PLAYER_ONE_VOICE_DISPLAY_NAME = "Player One Voice";

/** The small label beside the name: the platform supplies it, the operator connects nothing. */
export const PLAYER_ONE_VOICE_LABEL = "Included";

/** The only purposes it serves. */
export const PLAYER_ONE_VOICE_PURPOSES = ["transcription"] as const;

/** Groq's OpenAI-compatible speech-to-text endpoint, which the platform key is for. */
export const PLAYER_ONE_VOICE_UPSTREAM_BASE_URL = "https://api.groq.com/openai/v1";

/**
 * Optional base URL of the platform's model proxy for Player One Voice (for example
 * `https://models.1p.dev/groq`). When set, Player One Voice sends transcription and
 * model-list requests there with the instance's own OIDC token for the `models` audience
 * and does not need `GROQ_API_KEY`. When unset, today's direct Groq key path stays.
 */
export const PLAYER_ONE_VOICE_BASE_URL_ENV = "PLAYER_ONE_VOICE_BASE_URL";

/** OIDC audience requested for the platform model proxy (the platform repo plan `per-tenant-secrets.md`, §6). */
export const PLAYER_ONE_VOICE_MODELS_AUDIENCE = "models";

/** Platform model proxy request body limit (matches Groq's 25 MB cap). */
export const PLAYER_ONE_VOICE_PROXY_MAX_BYTES = 25 * 1024 * 1024;

const PLAYER_ONE_VOICE_OPENAI_SUFFIX = "/openai/v1";
const PLAYER_ONE_OIDC_ISSUER_ENV_NAME = "PLAYER_ONE_OIDC_ISSUER";
const PLAYER_ONE_OIDC_CLIENT_ID_ENV_NAME = "PLAYER_ONE_OIDC_CLIENT_ID";
const PLAYER_ONE_OIDC_CLIENT_SECRET_ENV_NAME = "PLAYER_ONE_OIDC_CLIENT_SECRET"; // secret-scan-ok: env var name

export type PlayerOneVoiceProxyConfig =
  | { configured: false }
  | { configured: true; ok: true; baseUrl: string }
  | { configured: true; ok: false; error: string };

function isLoopbackVoiceProxyHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(normalized)
  );
}

/**
 * Resolve `PLAYER_ONE_VOICE_BASE_URL` into the OpenAI-compatible base URL whose
 * `/audio/transcriptions` and `/models` paths the gateway calls. Accepts either
 * the proxy root (`https://models.1p.dev/groq`) or a value that already ends
 * with `/openai/v1`, strips trailing slashes, requires `https:` (allowing `http:`
 * only for loopback hosts), and rejects embedded credentials, query strings, and
 * fragments.
 */
export function resolvePlayerOneVoiceProxyConfig(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): PlayerOneVoiceProxyConfig {
  const raw = env[PLAYER_ONE_VOICE_BASE_URL_ENV]?.trim();
  if (!raw) {
    return { configured: false };
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return {
      configured: true,
      ok: false,
      error: `${PLAYER_ONE_VOICE_BASE_URL_ENV} must be a valid https URL.`,
    };
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackVoiceProxyHostname(parsed.hostname))) {
    return {
      configured: true,
      ok: false,
      error: `${PLAYER_ONE_VOICE_BASE_URL_ENV} must use https (http is allowed only for loopback hosts).`,
    };
  }
  if (parsed.username || parsed.password) {
    return {
      configured: true,
      ok: false,
      error: `${PLAYER_ONE_VOICE_BASE_URL_ENV} must not include credentials.`,
    };
  }
  if (parsed.search || parsed.hash) {
    return {
      configured: true,
      ok: false,
      error: `${PLAYER_ONE_VOICE_BASE_URL_ENV} must not include a query string or fragment.`,
    };
  }
  const stripped = raw.replace(/\/+$/, "");
  const baseUrl = stripped.endsWith(PLAYER_ONE_VOICE_OPENAI_SUFFIX)
    ? stripped
    : `${stripped}${PLAYER_ONE_VOICE_OPENAI_SUFFIX}`;
  return { configured: true, ok: true, baseUrl };
}

/** The normalized OpenAI-compatible proxy base URL, or undefined when unset or invalid. */
export function resolvePlayerOneVoiceProxyBaseUrl(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): string | undefined {
  const config = resolvePlayerOneVoiceProxyConfig(env);
  return config.configured && config.ok ? config.baseUrl : undefined;
}

/** Whether the instance has the OIDC client credentials needed to mint a platform token. */
export function hasPlayerOneVoiceInstanceOidcEnv(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): boolean {
  const issuer = env[PLAYER_ONE_OIDC_ISSUER_ENV_NAME]?.trim();
  const clientId = env[PLAYER_ONE_OIDC_CLIENT_ID_ENV_NAME]?.trim();
  const rawSecret = env[PLAYER_ONE_OIDC_CLIENT_SECRET_ENV_NAME]; // secret-scan-ok: env lookup
  const secretExplicitlyUnset = rawSecret !== undefined && rawSecret.trim().length === 0;
  const hasSecret = Boolean(
    rawSecret?.trim() ||
    (env === process.env && hasVaultManagedOidcClientSecret()) ||
    (!secretExplicitlyUnset && hasVaultManagedOidcClientSecretFor(issuer, clientId)),
  );
  if (!issuer || !clientId || !hasSecret) {
    return false;
  }
  try {
    const url = new URL(issuer);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

/** True when Player One Voice is configured to use the platform proxy and has instance OIDC credentials to call it. */
export function isPlayerOneVoiceProxyReady(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): boolean {
  const config = resolvePlayerOneVoiceProxyConfig(env);
  return config.configured && config.ok && hasPlayerOneVoiceInstanceOidcEnv(env);
}

/** Is this provider id a voice-only provider, which no chat surface may use? */
export function isVoiceOnlyProvider(provider: string | undefined | null): boolean {
  return (
    typeof provider === "string" &&
    provider
      .trim()
      .toLowerCase()
      .replace(/[\s_]+/g, "-") === PLAYER_ONE_VOICE_PROVIDER_ID
  );
}

/** The provider of a `provider/model` ref or chain entry, or undefined for a bare id. */
export function providerOfModelRef(ref: string): string | undefined {
  const slash = ref.indexOf("/");
  return slash > 0 ? ref.slice(0, slash).trim() : undefined;
}

/** The refusal a chat surface gives for a voice-only provider. */
export function voiceOnlyProviderRefusal(provider: string): string {
  return `${provider} is ${PLAYER_ONE_VOICE_DISPLAY_NAME}, which only transcribes voice; it cannot serve chat, a pick, a fallback or the proxy.`;
}
