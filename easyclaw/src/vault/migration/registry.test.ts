import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearVaultMigrationEntryPointsForTests,
  importOpenClawConfigMigration,
  importProviderEnvironmentMigration,
  registerVaultMigrationEntryPoints,
  scanOpenClawConfigMigration,
  scanProviderEnvironmentMigration,
  vaultMigrationEntryPointsRegistered,
  type VaultMigrationEntryPoints,
} from "./registry.js";

afterEach(() => {
  clearVaultMigrationEntryPointsForTests();
});

function handlers(): VaultMigrationEntryPoints & Record<string, ReturnType<typeof vi.fn>> {
  const scan = { candidates: [], summary: {} } as never;
  const imported = { records: [], summary: {} } as never;
  return {
    scanProviderEnvironment: vi.fn(async () => scan),
    importProviderEnvironment: vi.fn(async () => imported),
    scanOpenClawConfig: vi.fn(async () => scan),
    importOpenClawConfig: vi.fn(async () => imported),
  } as never;
}

const RUNTIME = { service: {}, context: {}, config: {}, env: {} } as never;

describe("the vault migration entry-point registry", () => {
  it("refuses every action loudly before boot registers, and never answers empty", async () => {
    expect(vaultMigrationEntryPointsRegistered()).toBe(false);

    const calls: Array<[string, Promise<unknown>]> = [
      ["scan provider environment", scanProviderEnvironmentMigration(RUNTIME)],
      ["import provider environment", importProviderEnvironmentMigration(RUNTIME)],
      ["scan openclaw config", scanOpenClawConfigMigration(RUNTIME)],
      ["import openclaw config", importOpenClawConfigMigration(RUNTIME)],
    ];
    for (const [action, call] of calls) {
      // Each names the action it refused, says it is a wiring fault, and says in
      // terms that nothing was inspected -- an empty scan result would read to an
      // operator as "you have no legacy credentials", which is the dangerous lie.
      await expect(call, action).rejects.toThrow(
        new RegExp(`entry points are not registered \\(${action}\\)`),
      );
      await expect(call, action).rejects.toThrow(/no credential was inspected/);
    }
  });

  it("delegates each reader to its own handler once registered", async () => {
    const impl = handlers();
    registerVaultMigrationEntryPoints(impl);
    expect(vaultMigrationEntryPointsRegistered()).toBe(true);

    await scanProviderEnvironmentMigration(RUNTIME);
    await importProviderEnvironmentMigration(RUNTIME);
    await scanOpenClawConfigMigration(RUNTIME);
    await importOpenClawConfigMigration(RUNTIME);

    // One call each, and never crossed: a scan must not run an import.
    for (const key of [
      "scanProviderEnvironment",
      "importProviderEnvironment",
      "scanOpenClawConfig",
      "importOpenClawConfig",
    ] as const) {
      expect(impl[key], key).toHaveBeenCalledTimes(1);
      expect(impl[key], key).toHaveBeenCalledWith(RUNTIME);
    }
  });

  it("unregisters only its own registration", () => {
    const first = handlers();
    const second = handlers();
    const undoFirst = registerVaultMigrationEntryPoints(first);
    registerVaultMigrationEntryPoints(second);

    // The first registration is stale; its undo must not clear the second.
    undoFirst();
    expect(vaultMigrationEntryPointsRegistered()).toBe(true);
  });
});
