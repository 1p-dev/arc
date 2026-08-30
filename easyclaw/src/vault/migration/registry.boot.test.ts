import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  getFreePort,
  installGatewayTestHooks,
  startGatewayServer,
} from "../../gateway/test-helpers.js";
import {
  clearVaultMigrationEntryPointsForTests,
  vaultMigrationEntryPointsRegistered,
} from "./registry.js";

installGatewayTestHooks();

describe("the gateway registers the migration entry points before anything can use them", () => {
  it("has them registered once the server is up, and not before", async () => {
    clearVaultMigrationEntryPointsForTests();
    // The control: without this the assertion below could pass on a slot some
    // earlier suite in the same worker had already filled.
    expect(vaultMigrationEntryPointsRegistered()).toBe(false);

    const server = await startGatewayServer(await getFreePort());
    try {
      expect(vaultMigrationEntryPointsRegistered()).toBe(true);
    } finally {
      await server.close({ reason: "vault migration registry boot test complete" });
    }
  });

  it("wires them ABOVE the plugin anchor, so no plugin tool can act first", () => {
    // Ordering is the whole point and it is not observable from a booted
    // server: by the time a test can look, both have happened. `oc_vault_manage`
    // is registered by the plugin bundle, so if the wiring sat below
    // `before-plugins` a migration action could arrive at an empty registry and
    // be refused for a fault that was really a race.
    const source = readFileSync(new URL("../../gateway/server.impl.ts", import.meta.url), "utf-8");
    const wiring = source.indexOf("registerVaultMigrationEntryPointsFromBoot()");
    const anchor = source.indexOf('coreBootMark("before-plugins")');
    expect(wiring, "the boot wiring call is missing").toBeGreaterThan(-1);
    expect(anchor, "the before-plugins anchor is missing").toBeGreaterThan(-1);
    expect(wiring).toBeLessThan(anchor);
  });
});
