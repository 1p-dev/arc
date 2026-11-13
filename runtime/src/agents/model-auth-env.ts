import { getShellEnvAppliedKeys } from "../infra/shell-env.js";
import { normalizeOptionalSecretInput } from "../utils/normalize-secret-input.js";
import { isPlatformCredentialEnvironmentKey } from "../vault/platform-credential-env.js";
import { listKnownProviderEnvApiKeyNames, PROVIDER_ENV_API_KEY_CANDIDATES } from "./model-auth-env-vars.js";
import { normalizeProviderIdForAuth } from "./provider-id.js";

/**
 * A provider's key as the environment holds it, found by the names its
 * manifest declares (`providerAuthEnvVars`): what the Providers page offers to
 * import with one click, and what onboarding and the Vault's migration import.
 * It is NEVER a key to call a provider with (operator, 2026-11-12: a provider
 * key in the environment is never used to call a provider, and stays
 * importable with one click; plan one-provider-connection, phase 7): chat's
 * dispatch (model-auth.ts) and the provider access seam read connections only.
 * The tree-wide guard (`src/agents/providers/provider-keys.guard.test.ts`)
 * names the readers allowed to call this.
 */
export type EnvApiKeyResult = {
  apiKey: string;
  source: string;
};

export function resolveEnvApiKey(provider: string, env: NodeJS.ProcessEnv = process.env): EnvApiKeyResult | null {
  const normalized = normalizeProviderIdForAuth(provider);
  const applied = new Set(getShellEnvAppliedKeys());
  const pick = (envVar: string): EnvApiKeyResult | null => {
    // A platform credential is never a provider API key: GROQ_API_KEY is the
    // platform's key for Player One Provider's voice, and taking it here is what let
    // an explicit `groq/<model>` chat pick run on it (canon/player-one-voice.ts).
    if (isPlatformCredentialEnvironmentKey(envVar)) {
      return null;
    }
    const value = normalizeOptionalSecretInput(env[envVar]);
    if (!value) {
      return null;
    }
    const source = applied.has(envVar) ? `shell env: ${envVar}` : `env: ${envVar}`;
    return { apiKey: value, source };
  };

  // Own-property guard: a crafted provider id like "__proto__" must not resolve
  // to Object.prototype (which would then throw on the for..of below).
  const candidates = Object.hasOwn(PROVIDER_ENV_API_KEY_CANDIDATES, normalized)
    ? PROVIDER_ENV_API_KEY_CANDIDATES[normalized]
    : undefined;
  if (candidates) {
    for (const envVar of candidates) {
      const resolved = pick(envVar);
      if (resolved) {
        return resolved;
      }
    }
  }

  return null;
}

/**
 * True when `value` is a provider key the environment holds, under any of the
 * names a provider's key may sit under: a key a lower layer (pi's model
 * registry) found there itself, which never calls a provider (plan
 * one-provider-connection, phase 7). Compares values; returns only a yes or no.
 */
export function isProviderKeyFromEnvironment(value: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const key = value.trim();
  if (!key) {
    return false;
  }
  return listKnownProviderEnvApiKeyNames().some((name) => normalizeOptionalSecretInput(env[name]) === key);
}
