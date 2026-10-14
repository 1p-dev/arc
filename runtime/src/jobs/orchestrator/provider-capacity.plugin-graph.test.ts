/**
 * The provider-capacity answer is cached ONCE per process, across the plugin
 * loader's second graph.
 *
 * The orchestrator asks this on every tick from the runtime's graph while
 * `task_spawn_worker` asks it from the plugin's, through
 * `player-one/plugin-sdk/player-one-jobs-orchestration`, which the loader evaluates a
 * second time. A module-scoped cache would give each graph its own ten-second
 * window: the instance would read the auth store from disk twice as often on a
 * thirty-second sweep, and a hold taken on one side would be invisible on the
 * other until that side's own window turned over -- the shape of the loop the
 * chain-scoped gate was added to close.
 *
 * `vi.mock` does not cross into jiti's graph, so nothing here doubles the auth
 * store. Both directions are driven through the cache itself: a hold seeded in
 * core is ANSWERED in the plugin graph, and a stale hold expired BY the plugin
 * graph is observed cleared in core. Neither case reaches the store, so
 * neither can pass for an unrelated reason.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../../plugins/sdk-alias.js";
import { _resetProviderCapacityCache, providerCapacityHold } from "./provider-capacity.js";

type PluginSdkJobsOrchestration = typeof import("../../jobs/orchestrator/provider-capacity.js");
type CapacityCache = {
  value: { at: number; retryAt: number | null; exhausted: boolean } | null;
};

const SLOT = Symbol.for("player-one.jobs.orchestrator.provider-capacity-cache");

let pluginGraph: PluginSdkJobsOrchestration;

function slot(): CapacityCache {
  return (globalThis as Record<PropertyKey, unknown>)[SLOT] as CapacityCache;
}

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
    join(dirname(fileURLToPath(import.meta.url)), "..", "..", "jobs", "orchestrator", "provider-capacity.ts"),
  )) as PluginSdkJobsOrchestration;
});

beforeEach(() => {
  _resetProviderCapacityCache();
});

describe("the provider-capacity cache across the plugin loader's second graph", () => {
  it("is a genuinely separate module evaluation", () => {
    expect(pluginGraph.providerCapacityHold).not.toBe(providerCapacityHold);
  });

  it("answers the plugin graph from a hold core is holding", async () => {
    const now = Date.now();
    const retryAt = now + 600_000;
    slot().value = { at: now, exhausted: true, retryAt };

    // With two caches the plugin graph would see no entry, read the real auth
    // store and answer whatever that says -- never this exact instant.
    await expect(pluginGraph.providerCapacityHold(now + 1)).resolves.toEqual({ retryAt });
  });

  it("answers core from a hold the plugin graph is holding", async () => {
    const now = Date.now();
    const retryAt = now + 600_000;
    slot().value = { at: now, exhausted: true, retryAt };

    await expect(providerCapacityHold(now + 1)).resolves.toEqual({ retryAt });
  });

  it("lets the plugin graph release a stale hold core can then see released", async () => {
    const now = Date.now();
    // Inside the cache window, but the cooldown itself has passed: the next
    // call -- from EITHER graph -- must drop it rather than make a job wait
    // out the remainder of the window.
    slot().value = { at: now, exhausted: true, retryAt: now + 1 };

    await expect(pluginGraph.providerCapacityHold(now + 2)).resolves.toBeNull();
    // The write landed in the object core reads: two caches would leave core's
    // own entry standing and core would still report the expired hold.
    expect(slot().value).toBeNull();
    await expect(providerCapacityHold(now + 2)).resolves.toBeNull();
  });

  it("shares the reset: core's clear empties the entry the plugin graph answers from", async () => {
    const now = Date.now();
    slot().value = { at: now, exhausted: true, retryAt: now + 600_000 };
    _resetProviderCapacityCache();
    expect(slot().value).toBeNull();
  });
});
