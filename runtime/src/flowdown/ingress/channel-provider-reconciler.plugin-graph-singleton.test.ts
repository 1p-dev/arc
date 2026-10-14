/**
 * The channel-provider reconciler must be ONE timer per process.
 *
 * The plugin loader aliases `player-one/plugin-sdk/*` onto `src/**` and compiles it
 * with its own jiti instance, so outside a dist runtime this module is
 * evaluated a second time in a graph of its own. That second graph is the
 * production arrangement: `plugin/src/flowProviderRuntime.ts` calls
 * `startChannelProviderReconciler()` through the `player-one-flowdown-tools` seam
 * while the runtime's own callers reach it directly.
 *
 * As module `let`s, `_timer` and `_running` split per graph. The
 * `if (timer) return` guard that makes start idempotent -- and which the
 * function's own doc comment promises -- can only see its own graph's timer, so
 * two graphs would run TWO 60-second intervals over one 1p.json and one
 * set of flow_providers rows, with the `running` re-entrancy guard equally
 * unable to see across. Nothing throws: it just reconciles twice as often,
 * doubles the config reads, and lets two sweeps race on a real change.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../../plugins/sdk-alias.js";
import { startChannelProviderReconciler, stopChannelProviderReconciler } from "./channel-provider-reconciler.js";

type PluginSdkFlowdownTools = typeof import("../../flowdown/ingress/channel-provider-reconciler.js");

let pluginGraph: PluginSdkFlowdownTools;

beforeAll(async () => {
  const modulePath = fileURLToPath(import.meta.url);
  const aliasMap = buildPluginLoaderAliasMap(modulePath);
  // Guards the premise: outside a dist runtime the loader points the SDK at
  // source, which is what puts a second copy of this module in its graph.
  expect(aliasMap["player-one/plugin-sdk/config-runtime"]?.replace(/\\/g, "/")).toMatch(
    /\/src\/plugin-sdk\/config-runtime\.ts$/,
  );
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  pluginGraph = (await jiti.import(
    join(dirname(fileURLToPath(import.meta.url)), "..", "..", "flowdown", "ingress", "channel-provider-reconciler.ts"),
  )) as PluginSdkFlowdownTools;
});

afterEach(() => {
  // Both halves, always: a timer left running in either graph would tick into
  // the next case.
  stopChannelProviderReconciler();
  pluginGraph.stopChannelProviderReconciler();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the channel reconciler is one timer per process", () => {
  it("evaluates the module twice -- the premise, not the claim", () => {
    // If jiti resolved to the same module object every assertion below would
    // hold trivially. They must be different instances of the same source.
    expect(pluginGraph.startChannelProviderReconciler).not.toBe(startChannelProviderReconciler);
  });

  /**
   * THE PRODUCTION SEQUENCE. The plugin starts the reconciler through the seam;
   * anything in the runtime that starts it afterwards must find it already
   * running rather than add a second interval.
   */
  it("does not start a second interval when the other graph already started one", () => {
    vi.useFakeTimers();
    const setInterval = vi.spyOn(globalThis, "setInterval");
    pluginGraph.startChannelProviderReconciler();
    startChannelProviderReconciler();
    expect(setInterval).toHaveBeenCalledTimes(1);
  });

  it("holds in the other direction too", () => {
    vi.useFakeTimers();
    const setInterval = vi.spyOn(globalThis, "setInterval");
    startChannelProviderReconciler();
    pluginGraph.startChannelProviderReconciler();
    expect(setInterval).toHaveBeenCalledTimes(1);
  });

  it("lets either graph stop the timer the other started", () => {
    vi.useFakeTimers();
    const clearInterval = vi.spyOn(globalThis, "clearInterval");
    startChannelProviderReconciler();
    pluginGraph.stopChannelProviderReconciler();
    expect(clearInterval).toHaveBeenCalledTimes(1);

    // And with the slot genuinely cleared, either graph can start again.
    const setInterval = vi.spyOn(globalThis, "setInterval");
    pluginGraph.startChannelProviderReconciler();
    expect(setInterval).toHaveBeenCalledTimes(1);
  });

  /**
   * The control that the spy counts what it claims to: two starts with the
   * slot cleared in between MUST produce two intervals. Without it, a spy that
   * saw nothing would make every case above pass at zero.
   */
  it("counts two intervals when the slot really is cleared between starts", () => {
    vi.useFakeTimers();
    const setInterval = vi.spyOn(globalThis, "setInterval");
    startChannelProviderReconciler();
    stopChannelProviderReconciler();
    pluginGraph.startChannelProviderReconciler();
    expect(setInterval).toHaveBeenCalledTimes(2);
  });
});
