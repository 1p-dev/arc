// The boot mirror that claimed this id was deleted on 2026-08-29, but the id
// outlives its runner: `oc_vault_manage` reports migration status by asking
// `isVaultMigrationComplete` for it, through the plugin-sdk vault subpath.
export const AUTOMATIC_VAULT_BOOT_MIGRATION_ID = "legacy-credentials-bridge-v2";
