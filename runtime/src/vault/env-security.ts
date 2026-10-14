import { requirePlayerOneEnvAlias } from "../canon/env-names.js";

/**
 * Both spellings, from the canon pair. The boot-time alias mapping copies a
 * pair's value into whichever spelling is unset, so a KEK supplied under one
 * name is present under the other by the time any of this runs: a set that
 * named only one of them would let the raw key through under the other.
 */
const VAULT_KEY_ENV = requirePlayerOneEnvAlias("PLAYER_ONE_VAULT_KEY");
const VAULT_KEY_MATERIAL_ENVIRONMENT_VARIABLES = new Set([VAULT_KEY_ENV.easy, VAULT_KEY_ENV.legacy]);

/** Raw KEKs must never be copied into durable service definitions or child environments. */
export function isVaultKeyMaterialEnvironmentVariable(name: string): boolean {
  return VAULT_KEY_MATERIAL_ENVIRONMENT_VARIABLES.has(name.trim().toUpperCase());
}
