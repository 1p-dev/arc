/**
 * The four boot-migration entry points, reached by NAME through this registry
 * instead of by import.
 *
 * `oc_vault_manage` is the only production caller of the provider-environment
 * and player-one-config migrations. It used to import them, which put
 * `vault/migration/config.ts` -> `secrets/apply.ts` -> the secrets runtime ->
 * the web-search providers -> the bundled extensions inside the import graph of
 * every seam that reaches the tool: 8,731 modules and a live edge into
 * `extensions/signal`, which `add-seam` refused to write a budget for.
 *
 * Laziness could not fix that. The import-graph guard walks
 * `info.imports.map((entry) => entry.path)` with no filter on `kind`, so esbuild
 * counts a dynamic `await import()` exactly like a static one -- measured on the
 * four wrappers that already had that shape (`kind=dynamic-import`, counted).
 * Only removing the NAME removes the edge, which is what this module does: the
 * tool names this registry, and `./register.js` -- reachable from the runtime's
 * boot and from nowhere a seam can see -- names the migrations.
 *
 * The slot is a `resolveGlobalSingleton` because the plugin loader compiles
 * `player-one/plugin-sdk/*` into a module registry of its own, so this module is
 * evaluated twice; registered in one graph and read from the other, a
 * module-scoped slot would read empty and every migration action would refuse.
 */
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { ConfigMigrationRuntime } from "./config.js";
import type { MigrationRuntime } from "./import.js";
import type { VaultMigrationImportResult, VaultMigrationScanResult } from "./types.js";

export type VaultMigrationEntryPoints = {
  scanProviderEnvironment: (runtime: MigrationRuntime) => Promise<VaultMigrationScanResult>;
  importProviderEnvironment: (runtime: MigrationRuntime) => Promise<VaultMigrationImportResult>;
  scanPlayerOneConfig: (runtime: ConfigMigrationRuntime) => Promise<VaultMigrationScanResult>;
  importPlayerOneConfig: (runtime: ConfigMigrationRuntime) => Promise<VaultMigrationImportResult>;
};

const VAULT_MIGRATION_ENTRY_POINTS_KEY = Symbol.for("player-one.vault.migration.entry-points");

const slot = resolveGlobalSingleton<{ current?: VaultMigrationEntryPoints }>(
  VAULT_MIGRATION_ENTRY_POINTS_KEY,
  () => ({}),
);

/** Register the four entry points. Returns an unregister for tests. */
export function registerVaultMigrationEntryPoints(next: VaultMigrationEntryPoints): () => void {
  slot.current = next;
  return () => {
    if (slot.current === next) {
      slot.current = undefined;
    }
  };
}

export function vaultMigrationEntryPointsRegistered(): boolean {
  return Boolean(slot.current);
}

export function clearVaultMigrationEntryPointsForTests(): void {
  slot.current = undefined;
}

/**
 * A migration action that arrives before boot registered the entry points is
 * REFUSED, loudly and by name. It is never a silent no-op: the operator asked
 * to scan or import credentials, and answering "nothing to migrate" when the
 * code that finds them was never wired would read as a clean, empty result.
 */
function entryPoints(action: string): VaultMigrationEntryPoints {
  if (!slot.current) {
    throw new Error(
      `Vault migration is unavailable because the migration entry points are not registered (${action}). This is a boot wiring fault, not an empty result: no credential was inspected.`,
    );
  }
  return slot.current;
}

export async function scanProviderEnvironmentMigration(runtime: MigrationRuntime): Promise<VaultMigrationScanResult> {
  return await entryPoints("scan provider environment").scanProviderEnvironment(runtime);
}

export async function importProviderEnvironmentMigration(
  runtime: MigrationRuntime,
): Promise<VaultMigrationImportResult> {
  return await entryPoints("import provider environment").importProviderEnvironment(runtime);
}

export async function scanPlayerOneConfigMigration(runtime: ConfigMigrationRuntime): Promise<VaultMigrationScanResult> {
  return await entryPoints("scan Player One config").scanPlayerOneConfig(runtime);
}

export async function importPlayerOneConfigMigration(
  runtime: ConfigMigrationRuntime,
): Promise<VaultMigrationImportResult> {
  return await entryPoints("import Player One config").importPlayerOneConfig(runtime);
}
