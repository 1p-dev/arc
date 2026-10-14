import type { AuthProfileCredential } from "../../agents/auth-profiles/types.js";

/**
 * The cutover marker and its predicate live in a leaf module on purpose.
 *
 * `model-auth.ts` needs only this predicate, but reaching it through
 * `./auth-profiles.js` pulled `runSecretsApply` -> the secrets runtime -> the web
 * tools resolver -> every bundled web-search extension, and through firecrawl the
 * whole agent command surface and the embeddings stack. That one import cost ~5,000
 * modules on any cold provider resolution.
 */
export const VAULT_CUTOVER_MARKER = "player-one-vault-v1";

export function isVaultCutoverCredential(credential: AuthProfileCredential /* secret-scan-ok */ | undefined): boolean {
  if (!credential) {
    return false;
  }
  const ref =
    credential.type === "api_key"
      ? credential.keyRef
      : credential.type === "token"
        ? credential.tokenRef
        : credential.oauthRef;
  return (
    credential.metadata?.vaultCutover === VAULT_CUTOVER_MARKER &&
    ref?.source === "vault" &&
    ref.provider === "player-one"
  );
}
