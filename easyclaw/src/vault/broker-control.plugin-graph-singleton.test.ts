/**
 * The vault broker control client must be ONE client per process.
 *
 * The plugin loader aliases `easy/plugin-sdk/*` onto `src/**` and compiles it
 * with its own jiti instance, so outside a dist runtime `broker-control.ts` is
 * evaluated a second time in a graph of its own. That second graph is the
 * production arrangement: boot (`plugin/src/boot/init.ts`) calls
 * `startVaultBrokerControl` through the `easy-flowdown-tools` seam, and so do
 * the artifact runner, the provider vault runtime, `vault-exec-use` and the two
 * vault tools when they call `getVaultBrokerControl()`.
 *
 * Two clients would not fail loudly. Boot would start one; every tool would get
 * a second that nothing ever started -- no socket, no handshake -- and each
 * vault use would fail closed while the boot log said the broker came up fine.
 * So the slot is asserted, not
 * assumed.
 *
 * Every case runs `platform: "darwin"`, which makes `start()` a no-op, and
 * injects a service, so nothing here touches a socket or a keyring.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";
import {
  getVaultBrokerControl,
  resetVaultBrokerControlForTests,
  startVaultBrokerControl,
} from "./broker-control.js";

// startVaultBrokerControl left the easy-flowdown-tools seam with chunk 23's
// boot move (gateway boot calls vault/broker-control.ts directly); the proof
// loads the module by path in the loader's jiti.
type PluginSdkFlowdownTools = typeof import("./broker-control.js");

let pluginGraph: PluginSdkFlowdownTools;

const service = {} as never;
const darwin = { platform: "darwin" as NodeJS.Platform, service };

beforeAll(async () => {
  const modulePath = fileURLToPath(import.meta.url);
  const aliasMap = buildPluginLoaderAliasMap(modulePath);
  // Guards the premise: outside a dist runtime the loader points the SDK at
  // source, which is what puts a second copy of the module in its graph.
  expect(aliasMap["easy/plugin-sdk/easy-flowdown-tools"]?.replace(/\\/g, "/")).toMatch(
    /\/src\/plugin-sdk\/easy-flowdown-tools\.ts$/,
  );
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  pluginGraph = (await jiti.import(
    join(dirname(fileURLToPath(import.meta.url)), "broker-control.ts"),
  )) as PluginSdkFlowdownTools;
});

afterEach(() => {
  // Both halves, always: clearing only one would let the next case pass on the
  // other's client, which is the confusion this file exists to rule out.
  resetVaultBrokerControlForTests();
});

describe("the vault broker control client is one client per process", () => {
  it("evaluates the module twice -- the premise, not the claim", () => {
    // If jiti resolved to the same module object every assertion below would
    // hold trivially. They must be different instances of the same source.
    expect(pluginGraph.getVaultBrokerControl).not.toBe(getVaultBrokerControl);
  });

  it("hands the plugin graph the client the gateway graph constructed", () => {
    const gateway = getVaultBrokerControl(darwin);
    expect(pluginGraph.getVaultBrokerControl()).toBe(gateway);
  });

  it("hands the gateway graph the client the plugin graph constructed", () => {
    const plugin = pluginGraph.getVaultBrokerControl(darwin);
    expect(getVaultBrokerControl()).toBe(plugin);
  });

  /**
   * The production sequence in one case: boot starts through the seam, a tool
   * asks for the client afterwards. It must be the one that was started.
   */
  it("gives a tool the client boot started, not an unstarted second one", () => {
    pluginGraph.startVaultBrokerControl(darwin);
    const fromBoot = pluginGraph.getVaultBrokerControl();
    expect(getVaultBrokerControl()).toBe(fromBoot);
  });

  it("clears both graphs at once, so neither keeps a stopped client", () => {
    const first = getVaultBrokerControl(darwin);
    resetVaultBrokerControlForTests();
    const afterGateway = getVaultBrokerControl(darwin);
    expect(afterGateway).not.toBe(first);
    expect(pluginGraph.getVaultBrokerControl()).toBe(afterGateway);
  });

  /**
   * The control. `startVaultBrokerControl` is on the seam and
   * `resetVaultBrokerControlForTests` is deliberately not: a test lever has no
   * business in the plugin's reach, and the colocated boot suite travelled with
   * the module to call it directly.
   */
  it("keeps the test lever (and the boot starter) off the flowdown-tools seam", async () => {
    // The module itself carries both -- the starter for gateway boot and the
    // lever for its colocated suite.
    expect(Object.keys(pluginGraph)).toContain("startVaultBrokerControl");
    expect(Object.keys(pluginGraph)).toContain("resetVaultBrokerControlForTests");
    // The seam carries neither: the lever never had business in the plugin's
    // reach, and the starter left with the boot move (chunk 23).
    const seam = await import("../plugin-sdk/easy-flowdown-tools.js");
    expect(Object.keys(seam)).not.toContain("resetVaultBrokerControlForTests");
    expect(Object.keys(seam)).not.toContain("startVaultBrokerControl");
  });
});
