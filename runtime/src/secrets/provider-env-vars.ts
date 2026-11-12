import { BUNDLED_PROVIDER_AUTH_ENV_VAR_CANDIDATES } from "../plugins/bundled-provider-auth-env-vars.js";

const CORE_PROVIDER_AUTH_ENV_VAR_CANDIDATES = {
  clawhub: ["PLAYER_ONE_CLAWHUB_TOKEN", "CLAWHUB_TOKEN", "CLAWHUB_AUTH_TOKEN"],
  chutes: ["CHUTES_OAUTH_TOKEN", "CHUTES_API_KEY"],
  voyage: ["VOYAGE_API_KEY"],
  groq: ["GROQ_API_KEY"],
  deepgram: ["DEEPGRAM_API_KEY"],
  elevenlabs: ["ELEVENLABS_API_KEY", "XI_API_KEY"],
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
 * Provider auth env candidates used by generic auth resolution.
 *
 * Order matters: the first non-empty value wins for helpers such as
 * `resolveEnvApiKey()`. Bundled providers source this from plugin manifest
 * metadata so auth probes do not need to load plugin runtime.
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
const ROTATION_ENV_SPECS = Object.keys(PROVIDER_AUTH_ENV_VAR_CANDIDATES).map(getProviderRotationEnvSpec);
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
  ...new Set([...Object.values(PROVIDER_ENV_VARS).flatMap((keys) => keys), ...SEARCH_PROVIDER_SCRUB_ENV_VARS]),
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
