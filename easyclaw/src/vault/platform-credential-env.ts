import { requireEasyEnvAlias } from "../canon/env-names.js";

const PLATFORM_CREDENTIAL_ENV_NAMES = new Set([
  "CLAWDBOT_GATEWAY_PASSWORD",
  "CLAWDBOT_GATEWAY_TOKEN",
  "EASY_ADMIN_INSTANCE_TOKEN",
  "EASY_GATEWAY_PASSWORD",
  "EASY_GATEWAY_TOKEN",
  "EASY_INTERNAL_SECRET",
  "EASY_RUNTIME_GATEWAY_CAPABILITY",
  "EASY_RUNTIME_GATEWAY_TOKEN",
  "EASY_SEED_PASSWORD",
  "FLOWDOWN_AGENT_GATEWAY_TOKEN",
  "GROQ_API_KEY",
  "OPENCLAW_GATEWAY_PASSWORD",
  // The legacy spelling of the gateway token, composed from the canon pair:
  // BOTH spellings are platform credentials for as long as the compat window
  // lives, and at boot the alias mapping means whichever one is set, both are.
  requireEasyEnvAlias("EASY_GATEWAY_TOKEN").legacy,
  "SIDECAR_ADMIN_INSTANCE_TOKEN",
  "SIDECAR_INSTANCE_TOKEN",
  "SIDECAR_INTERNAL_SECRET",
  "SIDECAR_SEED_PASSWORD",
  "SIDECAR__ADMININSTANCETOKEN",
  "SIDECAR__INSTANCETOKEN",
  "SIDECAR__INTERNALSECRET",
  "SIDECAR__SEEDPASSWORD",
  "VOICE_AUTH_SECRET",
]);

const PLATFORM_CREDENTIAL_ENV_PREFIX = /^(?:EASY_VAULT_|OPENCLAW_VAULT_)/u;

/** Platform credentials must never enter generic legacy migration or agent environments. */
export function isPlatformCredentialEnvironmentKey(key: string): boolean {
  const normalized = key.trim().toUpperCase();
  return (
    PLATFORM_CREDENTIAL_ENV_NAMES.has(normalized) || PLATFORM_CREDENTIAL_ENV_PREFIX.test(normalized)
  );
}
