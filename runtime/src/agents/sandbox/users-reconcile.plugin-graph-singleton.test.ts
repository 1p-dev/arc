import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../../plugins/sdk-alias.js";
import { reconcileSandboxUsersOnStartup, resetSandboxUsersGateForTests } from "./users-reconcile.js";

/**
 * The boot sweep must run AT MOST ONCE per process.
 *
 * Two things push against that. The plugin has roughly six `register()`
 * contexts that all reach boot wiring, and the loader evaluates this module a
 * second time in its own graph once the plugin imports it through the seam. A
 * per-graph flag satisfies the first and loses to the second: the sweep would
 * run once per graph, shelling out to `sudo` once per sandboxed agent for
 * nothing.
 *
 * It is idempotent, so a second pass costs boot latency rather than damage --
 * which is precisely why nobody would ever notice it. Hence a test.
 */

type PluginSdkSandboxBoot = typeof import("../../agents/sandbox/users-reconcile.js");

describe("the sandbox-user boot gate across plugin loader module graphs", () => {
  let pluginGraph: PluginSdkSandboxBoot;

  beforeAll(async () => {
    const modulePath = fileURLToPath(import.meta.url);
    const aliasMap = buildPluginLoaderAliasMap(modulePath);
    expect(aliasMap["player-one/plugin-sdk/config-runtime"]?.replace(/\\/g, "/")).toMatch(
      /\/src\/plugin-sdk\/config-runtime\.ts$/,
    );
    const jiti = createJiti(import.meta.url, {
      ...buildPluginLoaderJitiOptions(aliasMap),
      tryNative: false,
    });
    pluginGraph = (await jiti.import(
      join(dirname(fileURLToPath(import.meta.url)), "..", "..", "agents", "sandbox", "users-reconcile.ts"),
    )) as PluginSdkSandboxBoot;
  }, 120_000);

  it("is a second evaluation, not the same module object", () => {
    expect(pluginGraph.reconcileSandboxUsersOnStartup).not.toBe(reconcileSandboxUsersOnStartup);
  });

  it("a sweep on one graph closes the gate on the other", async () => {
    // The gate lives on globalThis, so a sibling suite in the same worker can
    // have closed it already. Open it explicitly: without this the case can
    // pass on the second half while the first half never ran.
    resetSandboxUsersGateForTests();
    const first = { info: vi.fn(), warn: vi.fn() };
    const second = { info: vi.fn(), warn: vi.fn() };

    // The first call does whatever this host allows -- with no config to read
    // it warns and returns, which is fine: the gate closes either way, and the
    // gate is what is under test.
    await reconcileSandboxUsersOnStartup(first);
    const firstDidWork = first.info.mock.calls.length + first.warn.mock.calls.length > 0;
    expect(firstDidWork, "the first sweep must actually reach the gated body").toBe(true);

    // The second call, on the OTHER graph, must return before doing anything.
    await pluginGraph.reconcileSandboxUsersOnStartup(second);
    expect(second.info).not.toHaveBeenCalled();
    expect(second.warn).not.toHaveBeenCalled();
  });
});
