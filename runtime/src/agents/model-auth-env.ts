import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getShellEnvAppliedKeys } from "../infra/shell-env.js";
import { normalizeOptionalSecretInput } from "../utils/normalize-secret-input.js";
import { isPlatformCredentialEnvironmentKey } from "../vault/platform-credential-env.js";
import { hasAnthropicVertexAvailableAuth } from "./anthropic-vertex-provider.js";
import { PROVIDER_ENV_API_KEY_CANDIDATES } from "./model-auth-env-vars.js";
import { GCP_VERTEX_CREDENTIALS_MARKER } from "./model-auth-markers.js";
import { normalizeProviderIdForAuth } from "./provider-id.js";

export type EnvApiKeyResult = {
  apiKey: string;
  source: string;
};

function hasGoogleVertexAdc(env: NodeJS.ProcessEnv): boolean {
  const explicitCredentialsPath = normalizeOptionalSecretInput(env.GOOGLE_APPLICATION_CREDENTIALS);
  return explicitCredentialsPath
    ? existsSync(explicitCredentialsPath)
    : existsSync(join(homedir(), ".config", "gcloud", "application_default_credentials.json"));
}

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

  if (normalized === "google-vertex") {
    const explicitApiKey = pick("GOOGLE_CLOUD_API_KEY");
    if (explicitApiKey) {
      return explicitApiKey;
    }
    const hasProject = Boolean(
      normalizeOptionalSecretInput(env.GOOGLE_CLOUD_PROJECT) || normalizeOptionalSecretInput(env.GCLOUD_PROJECT),
    );
    const hasLocation = Boolean(normalizeOptionalSecretInput(env.GOOGLE_CLOUD_LOCATION));
    if (hasGoogleVertexAdc(env) && hasProject && hasLocation) {
      return { apiKey: GCP_VERTEX_CREDENTIALS_MARKER, source: "gcloud adc" }; // secret-scan-ok: marker, not credential material
    }
    return null;
  }

  if (normalized === "anthropic-vertex") {
    // Vertex AI uses GCP credentials (SA JSON or ADC), not API keys.
    // Return a sentinel so the model resolver still treats this provider as available.
    if (hasAnthropicVertexAvailableAuth(env)) {
      return { apiKey: GCP_VERTEX_CREDENTIALS_MARKER, source: "gcloud adc" };
    }
    return null;
  }

  return null;
}
