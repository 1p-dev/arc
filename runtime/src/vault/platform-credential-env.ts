import { requirePlayerOneEnvAlias } from "../canon/env-names.js";

const PLATFORM_CREDENTIAL_ENV_NAMES = new Set([
  "CLAWDBOT_GATEWAY_PASSWORD",
  "CLAWDBOT_GATEWAY_TOKEN",
  "PLAYER_ONE_ADMIN_INSTANCE_TOKEN",
  "PLAYER_ONE_GATEWAY_PASSWORD",
  "PLAYER_ONE_GATEWAY_TOKEN",
  "PLAYER_ONE_INTERNAL_SECRET",
  "PLAYER_ONE_RUNTIME_GATEWAY_CAPABILITY",
  "PLAYER_ONE_RUNTIME_GATEWAY_TOKEN",
  "PLAYER_ONE_SEED_PASSWORD",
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
  requirePlayerOneEnvAlias("PLAYER_ONE_GATEWAY_PASSWORD").legacy,
  requirePlayerOneEnvAlias("PLAYER_ONE_GATEWAY_TOKEN").legacy,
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

// `LLM_PROVIDER_<ID>_API_KEY` is how the platform hands a tenant the key for
// a model provider it runs itself. One of them was printed into a transcript
// by an environment listing whose name-based filter knew only TOKEN, PASSWORD
// and SECRET (local-ai #7).
const PLATFORM_CREDENTIAL_ENV_PREFIX = /^(?:PLAYER_ONE_VAULT_|PLAYER_ONE_VAULT_|LLM_PROVIDER_)/u;

/**
 * A variable whose NAME says it holds a credential: `*_API_KEY`, `*_SECRET`,
 * `*_TOKEN`, `*_PASSWORD`, `*_PRIVATE_KEY`, `*_ACCESS_KEY`, `*_CREDENTIALS`
 * and their close spellings. The platform list above names what the platform
 * sets; this is for everything else in a gateway's environment, which an agent
 * child must not inherit (agent-runtime-env.ts) and whose value must not reach
 * a transcript through a tool's output (infra/exec-output-redaction.ts).
 */
const CREDENTIAL_SHAPED_ENV_KEY =
  /(?:^|_)(?:API_?KEY|APIKEY|SECRET|SECRET_KEY|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY|CREDENTIALS?|AUTH_KEY|CLIENT_SECRET)$/u;

export function isCredentialShapedEnvironmentKey(key: string): boolean {
  return CREDENTIAL_SHAPED_ENV_KEY.test(key.trim().toUpperCase());
}

/** A platform credential, or a variable whose name says it holds one. */
export function isCredentialEnvironmentKey(key: string): boolean {
  return isPlatformCredentialEnvironmentKey(key) || isCredentialShapedEnvironmentKey(key);
}

/** Platform credentials must never enter generic legacy migration or agent environments. */
export function isPlatformCredentialEnvironmentKey(key: string): boolean {
  const normalized = key.trim().toUpperCase();
  return PLATFORM_CREDENTIAL_ENV_NAMES.has(normalized) || PLATFORM_CREDENTIAL_ENV_PREFIX.test(normalized);
}
