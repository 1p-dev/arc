import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { beforeAll, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";
import {
  configureEngramCoordinatorClient,
  readCoordinatedMemoryStates,
} from "./coordinator-bridge.js";

/**
 * The bound coordinator client is ONE per process across the plugin loader's
 * second graph.
 *
 * The two ends have always been in different halves and the move widened the
 * gap: the plugin's boot binds the client, while the Memory Space tools and
 * RPCs that read it are the runtime's now. Hold the binding in module scope and
 * the runtime's copy is never bound at all -- every Memory Space call fails
 * with `engram_coordinator_client_unavailable`, which is a total outage of the
 * surface rather than a subtle wrong answer.
 */
type PluginSdkEngram = typeof import("../plugin-sdk/engram.js");

let pluginGraph: PluginSdkEngram;

const stubClient = {
  getMemoryStates: async () => [],
  triggerSleep: async () => ({}) as never,
  updateMemorySettings: async () => ({}) as never,
  deleteMemory: async () => ({}) as never,
};

beforeAll(async () => {
  const modulePath = fileURLToPath(import.meta.url);
  const aliasMap = buildPluginLoaderAliasMap(modulePath);
  expect(aliasMap["easy/plugin-sdk/engram"]?.replace(/\\/g, "/")).toMatch(
    /\/src\/plugin-sdk\/engram\.ts$/,
  );
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  pluginGraph = (await jiti.import("easy/plugin-sdk/engram")) as PluginSdkEngram;
}, 180_000);

async function rejectionMessage(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "<resolved>";
  } catch (error) {
    return (error as Error).message;
  }
}

describe("the coordinator client binding is one across the plugin loader's second graph", () => {
  it("is a genuinely separate module evaluation", () => {
    expect(pluginGraph.configureEngramCoordinatorClient).not.toBe(configureEngramCoordinatorClient);
  });

  it("the gateway reads the client the plugin graph bound", async () => {
    // Unbound first, so the control and the assertion are the same call.
    expect(await rejectionMessage(() => readCoordinatedMemoryStates(["zz-probe"]))).toBe(
      "engram_coordinator_client_unavailable",
    );

    const release = pluginGraph.configureEngramCoordinatorClient(stubClient);
    try {
      // Past the client check now, so it fails on the unknown slug instead.
      // Two bindings would leave the runtime's half still unbound and this
      // would report the same unavailable error as the control above.
      expect(await rejectionMessage(() => readCoordinatedMemoryStates(["zz-probe"]))).not.toBe(
        "engram_coordinator_client_unavailable",
      );
    } finally {
      release();
    }
  });

  it("the plugin graph sees the gateway unbind it", async () => {
    const release = configureEngramCoordinatorClient(stubClient);
    release();
    expect(await rejectionMessage(() => pluginGraph.readCoordinatedMemoryStates(["zz-probe"]))).toBe(
      "engram_coordinator_client_unavailable",
    );
  });

  it("a stale disposer from one graph does not unbind the other graph's client", async () => {
    const staleRelease = configureEngramCoordinatorClient(stubClient);
    const liveRelease = pluginGraph.configureEngramCoordinatorClient({ ...stubClient });
    try {
      staleRelease();
      // The identity guard has to hold ACROSS graphs too, or a plugin reload
      // racing a runtime rebind drops the live client on the floor.
      expect(await rejectionMessage(() => readCoordinatedMemoryStates(["zz-probe"]))).not.toBe(
        "engram_coordinator_client_unavailable",
      );
    } finally {
      liveRelease();
    }
  });
});
