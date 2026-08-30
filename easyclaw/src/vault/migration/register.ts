/**
 * Boot wiring for the migration entry points. Imported from the gateway's boot
 * and from nowhere else -- in particular from nothing a plugin-sdk seam can
 * reach, which is the whole point: this file is allowed to name
 * `./config.js` and `./import.js`, and the tool is not.
 *
 * The handlers keep the dynamic `import()` the seam wrappers had. That is not
 * for the import graph (the guard counts a dynamic import like any other, and
 * this module is outside every seam graph anyway) but for BOOT COST: today
 * `vault/migration/config.ts` and the secrets runtime under it load only when
 * an operator actually runs a scan or an import, and registering eagerly would
 * pull the secrets, web-search and bundled-extension modules into every boot.
 */
import { registerVaultMigrationEntryPoints } from "./registry.js";

export function registerVaultMigrationEntryPointsFromBoot(): () => void {
  return registerVaultMigrationEntryPoints({
    scanProviderEnvironment: async (runtime) =>
      await (await import("./import.js")).scanProviderEnvironmentMigration(runtime),
    importProviderEnvironment: async (runtime) =>
      await (await import("./import.js")).importProviderEnvironmentMigration(runtime),
    scanOpenClawConfig: async (runtime) =>
      await (await import("./config.js")).scanOpenClawConfigMigration(runtime),
    importOpenClawConfig: async (runtime) =>
      await (await import("./config.js")).importOpenClawConfigMigration(runtime),
  });
}
