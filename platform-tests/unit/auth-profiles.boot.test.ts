import { describe, expect, it, vi } from "vitest";

vi.mock("player-one/plugin-sdk/provider-auth", () => ({
  recheckAuthSingleStoreEnabled: vi.fn(),
  withAuthProfileStorePathLocks: vi.fn(),
}));

import { prepareAuthProfilesForBoot } from "../../runtime/src/agents/auth-profiles/boot-prepare.js";

const logger = { info: vi.fn(), warn: vi.fn() };

describe("prepareAuthProfilesForBoot", () => {
  it("runs single-store convergence inside all discovered auth locks", async () => {
    const events: string[] = [];
    const migrate = vi.fn(() => {
      events.push("migrate");
      return { status: "complete" as const };
    });
    const symlinks = vi.fn();
    const authPaths = ["/canonical/auth-profiles.json", "/state/source/auth-profiles.json"];
    const lock = vi.fn(async ({ authPaths: lockedPaths, task }) => {
      events.push(`lock:${lockedPaths.join(",")}:start`);
      await task();
      events.push(`lock:${lockedPaths.join(",")}:end`);
      return { status: "complete" };
    });

    const mode = await prepareAuthProfilesForBoot({
      logger,
      afterPreparation: () => events.push("health"),
      dependencies: {
        isAuthSingleStoreConfigured: () => true,
        recheckAuthSingleStoreEnabled: () => {
          events.push("recheck");
          return true;
        },
        discoverAuthProfileStorePaths: () => authPaths,
        withAuthProfileStorePathLocks: lock as any,
        migrateAuthProfilesToSingleStore: migrate,
        ensureAuthProfileSymlinks: symlinks,
      },
    });

    expect(mode).toBe("single-store");
    expect(events).toEqual([
      `lock:${authPaths.join(",")}:start`,
      "migrate",
      "recheck",
      `lock:${authPaths.join(",")}:end`,
      "health",
    ]);
    expect(migrate).toHaveBeenCalledWith(logger, authPaths);
    expect(symlinks).not.toHaveBeenCalled();
  });

  it("runs the legacy symlink sweep inside the same discovered lock set", async () => {
    const migrate = vi.fn();
    const symlinks = vi.fn(() => ({ status: "complete" as const }));
    const lock = vi.fn(async ({ task }) => task());
    const authPaths = ["/canonical/auth-profiles.json"];

    const mode = await prepareAuthProfilesForBoot({
      logger,
      dependencies: {
        isAuthSingleStoreConfigured: () => false,
        recheckAuthSingleStoreEnabled: vi.fn(),
        discoverAuthProfileStorePaths: () => authPaths,
        withAuthProfileStorePathLocks: lock as any,
        migrateAuthProfilesToSingleStore: migrate,
        ensureAuthProfileSymlinks: symlinks,
      },
    });

    expect(mode).toBe("symlinks");
    expect(symlinks).toHaveBeenCalledWith(logger, authPaths);
    expect(migrate).not.toHaveBeenCalled();
    expect(lock).toHaveBeenCalledWith({
      authPaths,
      task: expect.any(Function),
    });
  });

  it("restarts with a stable superset when a source appears after discovery", async () => {
    const canonical = "/canonical/auth-profiles.json";
    const source = "/state/source/auth-profiles.json";
    const discover = vi.fn().mockReturnValueOnce([canonical]).mockReturnValue([canonical, source]);
    const lockSets: string[][] = [];
    const lock = vi.fn(async ({ authPaths, task }) => {
      lockSets.push([...authPaths]);
      return await task();
    });
    const migrate = vi.fn(() => ({ status: "complete" as const }));

    await prepareAuthProfilesForBoot({
      logger,
      dependencies: {
        isAuthSingleStoreConfigured: () => true,
        recheckAuthSingleStoreEnabled: () => true,
        discoverAuthProfileStorePaths: discover,
        withAuthProfileStorePathLocks: lock as any,
        migrateAuthProfilesToSingleStore: migrate,
        ensureAuthProfileSymlinks: vi.fn(),
      },
    });

    expect(lockSets).toEqual([[canonical], [canonical, source]]);
    expect(migrate).toHaveBeenCalledOnce();
    expect(migrate).toHaveBeenCalledWith(logger, [canonical, source]);
  });

  it("restarts when a source appears during the locked migration", async () => {
    const canonical = "/canonical/auth-profiles.json";
    const source = "/home/source/auth-profiles.json";
    let migrationCount = 0;
    const discover = vi.fn(() => (migrationCount === 0 ? [canonical] : [canonical, source]));
    const lockSets: string[][] = [];
    const lock = vi.fn(async ({ authPaths, task }) => {
      lockSets.push([...authPaths]);
      return await task();
    });
    const migrate = vi.fn(() => {
      migrationCount += 1;
      return { status: "complete" as const };
    });

    await prepareAuthProfilesForBoot({
      logger,
      dependencies: {
        isAuthSingleStoreConfigured: () => true,
        recheckAuthSingleStoreEnabled: () => true,
        discoverAuthProfileStorePaths: discover,
        withAuthProfileStorePathLocks: lock as any,
        migrateAuthProfilesToSingleStore: migrate,
        ensureAuthProfileSymlinks: vi.fn(),
      },
    });

    expect(lockSets).toEqual([[canonical], [canonical, source]]);
    expect(migrate).toHaveBeenCalledTimes(2);
  });

  it("fails closed when composed config discovery is unreadable without starting health", async () => {
    const health = vi.fn();
    const migrate = vi.fn();

    await expect(
      prepareAuthProfilesForBoot({
        logger,
        afterPreparation: health,
        dependencies: {
          isAuthSingleStoreConfigured: () => true,
          recheckAuthSingleStoreEnabled: () => true,
          discoverAuthProfileStorePaths: () => {
            throw new Error("config unreadable");
          },
          withAuthProfileStorePathLocks: vi.fn() as any,
          migrateAuthProfilesToSingleStore: migrate,
          ensureAuthProfileSymlinks: vi.fn(),
        },
      }),
    ).rejects.toThrow("config unreadable");
    expect(migrate).not.toHaveBeenCalled();
    expect(health).not.toHaveBeenCalled();
  });

  it("does not start health when migration explicitly defers", async () => {
    const health = vi.fn();
    const authPaths = ["/canonical/auth-profiles.json", "/state/broken/auth-profiles.json"];
    const lock = vi.fn(async ({ task }) => await task());

    await expect(
      prepareAuthProfilesForBoot({
        logger,
        afterPreparation: health,
        dependencies: {
          isAuthSingleStoreConfigured: () => true,
          recheckAuthSingleStoreEnabled: vi.fn(),
          discoverAuthProfileStorePaths: () => authPaths,
          withAuthProfileStorePathLocks: lock as any,
          migrateAuthProfilesToSingleStore: () => ({
            status: "deferred",
            reason: "source_unavailable",
            failedStores: 1,
          }),
          ensureAuthProfileSymlinks: vi.fn(),
        },
      }),
    ).rejects.toThrow("auth profile preparation deferred: source_unavailable");

    expect(health).not.toHaveBeenCalled();
  });

  it("does not start health until the gateway accepts single-store resolution", async () => {
    const health = vi.fn();
    const authPaths = ["/canonical/auth-profiles.json"];

    await expect(
      prepareAuthProfilesForBoot({
        logger,
        afterPreparation: health,
        dependencies: {
          isAuthSingleStoreConfigured: () => true,
          recheckAuthSingleStoreEnabled: () => false,
          discoverAuthProfileStorePaths: () => authPaths,
          withAuthProfileStorePathLocks: vi.fn(async ({ task }) => await task()) as any,
          migrateAuthProfilesToSingleStore: () => ({ status: "complete" }),
          ensureAuthProfileSymlinks: vi.fn(),
        },
      }),
    ).rejects.toThrow("auth profile preparation deferred: gateway_single_store_deferred");

    expect(health).not.toHaveBeenCalled();
  });
});
