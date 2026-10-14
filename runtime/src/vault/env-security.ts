const VAULT_KEY_MATERIAL_ENVIRONMENT_VARIABLES = new Set(["PLAYER_ONE_VAULT_KEY"]);

/** Raw KEKs must never be copied into durable service definitions or child environments. */
export function isVaultKeyMaterialEnvironmentVariable(name: string): boolean {
  return VAULT_KEY_MATERIAL_ENVIRONMENT_VARIABLES.has(name.trim().toUpperCase());
}
