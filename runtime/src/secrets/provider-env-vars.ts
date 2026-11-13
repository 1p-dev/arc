import { BUNDLED_PROVIDER_AUTH_ENV_VAR_CANDIDATES } from "../plugins/bundled-provider-auth-env-vars.js";

const CORE_PROVIDER_AUTH_ENV_VAR_CANDIDATES = {
  clawhub: ["PLAYER_ONE_CLAWHUB_TOKEN", "CLAWHUB_TOKEN", "CLAWHUB_AUTH_TOKEN"],
  chutes: ["CHUTES_OAUTH_TOKEN", "CHUTES_API_KEY"],
  voyage: ["VOYAGE_API_KEY"],
  cerebras: ["CEREBRAS_API_KEY"],
  litellm: ["LITELLM_API_KEY"],
} as const;

const CORE_PROVIDER_SETUP_ENV_VAR_OVERRIDES = {
  anthropic: ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"],
  chutes: ["CHUTES_API_KEY", "CHUTES_OAUTH_TOKEN"],
  "minimax-cn": ["MINIMAX_API_KEY"],
} as const;

/**
 * The search providers' old environment keys. A search runs on its provider's
 * connection and never reads one (plan one-provider-connection, phase 4), so
 * their manifests declare none and no provider lookup returns one, but a host
 * may still carry one: it stays on the secret scrub lists below, so a child
 * process never inherits it.
 */
const SEARCH_PROVIDER_SCRUB_ENV_VARS = ["BRAVE_API_KEY", "EXA_API_KEY", "TAVILY_API_KEY", "FIRECRAWL_API_KEY"] as const;

/**
 * The transcription providers' environment keys, likewise (phase 5): Deepgram
 * and Groq transcribe on their provider's connection, so no provider lookup
 * returns one, but a host may still carry one, and GROQ_API_KEY is the
 * platform's own key for Player One Provider (vault/platform-credential-env.ts).
 * Both stay on the scrub lists, so a child process never inherits them.
 */
const TRANSCRIPTION_PROVIDER_SCRUB_ENV_VARS = ["DEEPGRAM_API_KEY", "GROQ_API_KEY"] as const;

/**
 * The voice providers' environment keys, likewise (phase 6): ElevenLabs
 * speaks, listens and transcribes on its provider's connection, and the
 * speech settings, Talk and the telephony plugin read no environment key, so
 * no provider lookup returns ELEVENLABS_API_KEY or its older spelling
 * XI_API_KEY. A host may still carry one: both stay on the scrub lists, so a
 * child process never inherits them.
 */
const VOICE_PROVIDER_SCRUB_ENV_VARS = ["ELEVENLABS_API_KEY", "XI_API_KEY"] as const;

/**
 * The providers that run on their connection only and so left the candidates
 * above (phases 4, 5 and 6), whose rotation names (`GROQ_API_KEYS`,
 * `GROQ_API_KEY_1`, `PLAYER_ONE_LIVE_GROQ_KEY`, ElevenLabs' likewise) stay on
 * the scrub lists as they were while the providers were candidates: a scrub
 * list only grows.
 */
const CONNECTION_ONLY_SCRUB_PROVIDERS = [
  "brave",
  "exa",
  "tavily",
  "firecrawl",
  "deepgram",
  "groq",
  "elevenlabs",
] as const;

/**
 * The names a provider's key may sit under in the environment, from each
 * plugin manifest's `providerAuthEnvVars` and the core list above: names to
 * IMPORT (the Providers page's one-click import, onboarding, the Vault's
 * migration) and to scrub from child processes, never a source of a key to
 * call a provider with (operator, 2026-11-12; plan one-provider-connection,
 * phase 7). ClawHub's token is here only to be scrubbed and read by its own
 * client (infra/clawhub.ts): ClawHub is the skills hub, not a model provider.
 *
 * Order matters: the first non-empty value wins for `resolveEnvApiKey()`.
 */
export const PROVIDER_AUTH_ENV_VAR_CANDIDATES: Record<string, readonly string[]> = {
  ...BUNDLED_PROVIDER_AUTH_ENV_VAR_CANDIDATES,
  ...CORE_PROVIDER_AUTH_ENV_VAR_CANDIDATES,
};

/**
 * Provider env vars used for setup/default secret refs and broad secret
 * scrubbing. This can include non-model providers and may intentionally choose
 * a different preferred first env var than auth resolution.
 *
 * Bundled provider auth envs come from plugin manifests. The override map here
 * is only for true core/non-plugin providers and a few setup-specific ordering
 * overrides where generic onboarding wants a different preferred env var.
 */
export const PROVIDER_ENV_VARS: Record<string, readonly string[]> = {
  ...PROVIDER_AUTH_ENV_VAR_CANDIDATES,
  ...CORE_PROVIDER_SETUP_ENV_VAR_OVERRIDES,
};

export function getProviderRotationEnvSpec(providerId: string): {
  liveSingle: string;
  /** The legacy Player One spelling; recognised for the compat window (1.2 flip). */
  liveSingleLegacy: string;
  listVar: string;
  prefix: string;
} {
  const provider = providerId.trim().toLowerCase();
  const base = provider === "google" ? "GEMINI" : provider.toUpperCase().replace(/-/gu, "_");
  // Dual-spelling (1.2 flip): the Player One name is canonical; existing hosts and
  // daemon .env files still carry the composed PLAYER_ONE_LIVE_* spelling, and a
  // recogniser that forgets it mis-classifies every legacy-named key.
  const liveSingleLegacy = `PLAYER_ONE_LIVE_${base}_KEY`;
  if (provider === "anthropic") {
    return {
      liveSingle: "PLAYER_ONE_LIVE_ANTHROPIC_KEY",
      liveSingleLegacy,
      listVar: "PLAYER_ONE_LIVE_ANTHROPIC_KEYS",
      prefix: "ANTHROPIC_API_KEY_",
    };
  }
  return {
    liveSingle: `PLAYER_ONE_LIVE_${base}_KEY`,
    liveSingleLegacy,
    listVar: `${base}_API_KEYS`,
    prefix: `${base}_API_KEY_`,
  };
}

export function getProviderEnvVars(providerId: string): string[] {
  const envVars = Object.hasOwn(PROVIDER_ENV_VARS, providerId) ? PROVIDER_ENV_VARS[providerId] : undefined;
  return Array.isArray(envVars) ? [...envVars] : [];
}

const EXTRA_PROVIDER_AUTH_ENV_VARS = ["MINIMAX_CODE_PLAN_KEY"] as const;
const ROTATION_ENV_SPECS = [
  ...new Set([...Object.keys(PROVIDER_AUTH_ENV_VAR_CANDIDATES), ...CONNECTION_ONLY_SCRUB_PROVIDERS]),
].map(getProviderRotationEnvSpec);
const KNOWN_ROTATION_ENV_VARS = [
  ...new Set(ROTATION_ENV_SPECS.flatMap((spec) => [spec.liveSingle, spec.liveSingleLegacy, spec.listVar])),
];

export function isKnownProviderAuthEnvVarName(name: string): boolean {
  const normalized = name.trim().toUpperCase();
  return (
    KNOWN_PROVIDER_AUTH_ENV_VARS.includes(normalized) ||
    ROTATION_ENV_SPECS.some((spec) => normalized.startsWith(spec.prefix))
  );
}

const KNOWN_SECRET_ENV_VARS = [
  ...new Set([
    ...Object.values(PROVIDER_ENV_VARS).flatMap((keys) => keys),
    ...SEARCH_PROVIDER_SCRUB_ENV_VARS,
    ...TRANSCRIPTION_PROVIDER_SCRUB_ENV_VARS,
    ...VOICE_PROVIDER_SCRUB_ENV_VARS,
  ]),
];

// PLAYER_ONE_API_KEY authenticates the local Player One bridge itself and must
// remain available to child bridge/runtime processes.
const KNOWN_PROVIDER_AUTH_ENV_VARS = [
  ...new Set([
    ...Object.values(PROVIDER_AUTH_ENV_VAR_CANDIDATES).flatMap((keys) => keys),
    ...KNOWN_SECRET_ENV_VARS,
    ...EXTRA_PROVIDER_AUTH_ENV_VARS,
    ...KNOWN_ROTATION_ENV_VARS,
  ]),
];

export function listKnownProviderAuthEnvVarNames(env: NodeJS.ProcessEnv = process.env): string[] {
  return [...new Set([...KNOWN_PROVIDER_AUTH_ENV_VARS, ...Object.keys(env).filter(isKnownProviderAuthEnvVarName)])];
}

export function listKnownSecretEnvVarNames(env: NodeJS.ProcessEnv = process.env): string[] {
  return [
    ...new Set([
      ...KNOWN_SECRET_ENV_VARS,
      ...KNOWN_ROTATION_ENV_VARS,
      ...Object.keys(env).filter(isKnownProviderAuthEnvVarName),
    ]),
  ];
}

export function omitEnvKeysCaseInsensitive(baseEnv: NodeJS.ProcessEnv, keys: Iterable<string>): NodeJS.ProcessEnv {
  const env = { ...baseEnv };
  const denied = new Set<string>();
  for (const key of keys) {
    const normalizedKey = key.trim();
    if (normalizedKey) {
      denied.add(normalizedKey.toUpperCase());
    }
  }
  if (denied.size === 0) {
    return env;
  }
  for (const actualKey of Object.keys(env)) {
    if (denied.has(actualKey.toUpperCase())) {
      delete env[actualKey];
    }
  }
  return env;
}
