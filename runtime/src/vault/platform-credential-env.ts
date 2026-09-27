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
  // The name the platform gives Fold's Gemini embedding key, because Fold
  // detects that provider by it. It reached tenant gateways through the shared
  // tenant secret (patched in by hand, and rendered by the tenant chart until
  // 2026-07-30), and a hand-patched copy outlives the chart change, because
  // Helm never deletes a Secret key it did not render. On the gateway it is
  // never the operator's Google account: that is a connected account in the
  // store, or `GEMINI_API_KEY`.
  "GOOGLE_API_KEY",
  "GROQ_API_KEY",
  // The legacy spellings of the two listener credentials, composed from the
  // canon pairs: BOTH spellings are platform credentials for as long as the
  // compat window lives, and at boot the alias mapping means whichever one is
  // set, both are. Composed rather than written out because a literal pair of
  // spellings on one list degenerates into a duplicate under a mechanical flip
  // and stays green -- which is how this very list lost the legacy runtime
  // token on 2026-09-02.
  requireEasyEnvAlias("EASY_GATEWAY_PASSWORD").legacy,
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
  return PLATFORM_CREDENTIAL_ENV_NAMES.has(normalized) || PLATFORM_CREDENTIAL_ENV_PREFIX.test(normalized);
}
