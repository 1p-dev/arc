/**
 * The shipped vault seam's four boot-migration entry points ARE the chunk-18
 * registry's refuse-by-name wrappers (plugin-migration chunk 23, ruling R10).
 * The lazy `await import()` wrappers they replace carried the migration
 * modules' names -- and with them `secrets/apply.ts` and the model-selection
 * cone -- into every graph that reaches this seam, acpx included. Identity,
 * not behaviour, is the pin: the registry's own suite covers the refusal and
 * the registered path.
 */
import { describe, expect, it } from "vitest";
import * as registry from "../vault/migration/registry.js";
import * as seam from "./vault.js";

describe("the vault seam's migration route", () => {
  it("re-exports the registry's four entry points, not private wrappers", () => {
    expect(seam.scanProviderEnvironmentMigration).toBe(registry.scanProviderEnvironmentMigration);
    expect(seam.importProviderEnvironmentMigration).toBe(
      registry.importProviderEnvironmentMigration,
    );
    expect(seam.scanOpenClawConfigMigration).toBe(registry.scanOpenClawConfigMigration);
    expect(seam.importOpenClawConfigMigration).toBe(registry.importOpenClawConfigMigration);
  });
});
