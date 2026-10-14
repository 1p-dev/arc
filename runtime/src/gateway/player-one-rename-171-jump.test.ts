import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The boot's config repairs run in a fixed order inside the shipped
 * `startGatewayServer`. The test runtime is not the shipped runtime, so the
 * order is pinned at the source level (registry.boot.test.ts precedent).
 */

describe("the shipped boot order (source pin)", () => {
  it("server.impl.ts sequences the boot config steps in this order", () => {
    const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "server.impl.ts"), "utf-8");
    const anchors = [
      "await readGatewayBootConfigSnapshot()",
      "await migrateAgentsListToFiles({",
      "await readConfigFileSnapshotForWrite()",
      "await reconcileContainerConfigBeforePluginDiscovery({",
      "assertValidGatewayStartupConfigSnapshot(configSnapshot, { includeDoctorHint: true })",
      "applyPluginAutoEnable({",
      // F2's fix, held by position: the startup-auth persist derives its CAS
      // baseline from a for-write read taken AFTER every boot config writer
      // above (legacy migration, container reconcile, plugin auto-enable) --
      // never from the initial read those writers invalidated (#664).
      "const startupAuthConfigRead = await readConfigFileSnapshotForWrite({",
      "const authBootstrap = await prepareGatewayStartupConfig({",
      "configWriteOptions: startupAuthConfigRead.writeOptions,",
      "migrateProvidersStore(",
      "runPlayerOneMigrations({ prepared: await preparePlayerOneMigrations() })",
      'coreBootMark("before-plugins")',
    ];
    let cursor = -1;
    for (const anchor of anchors) {
      const index = source.indexOf(anchor);
      expect(index, `boot anchor missing or out of order: ${anchor}`).toBeGreaterThan(cursor);
      cursor = index;
    }
    // The 0.3.178 guarantee, held by position: the on-disk repair runs before
    // the fail-closed startup validation, and the migration runner runs after
    // both and before plugins.
    expect(source.indexOf("await reconcileContainerConfigBeforePluginDiscovery({")).toBeLessThan(
      source.indexOf("assertValidGatewayStartupConfigSnapshot(configSnapshot, { includeDoctorHint: true })"),
    );
  });
});
