/**
 * The channel-provider reconciler must be ONE registration per process.
 *
 * The plugin loader aliases `player-one/plugin-sdk/*` onto `src/**` and compiles it
 * with its own jiti instance, so outside a dist runtime this module is
 * evaluated a second time in a graph of its own. That second graph is the
 * production arrangement: `plugin/src/flowProviderRuntime.ts` calls
 * `startChannelProviderReconciler()` through the `player-one-flowdown-tools` seam
 * while the runtime's own callers reach it directly.
 *
 * As module `let`s, the record and `running` split per graph. The guard that
 * makes start idempotent -- and which the function's own doc comment promises
 * -- can only see its own graph's record. When the reconciler owned a
 * 60-second interval, two graphs ran TWO intervals over one 1p.json and one
 * set of flow_providers rows. On the gateway's maintenance scheduler (#13) the
 * second graph's registration is refused as a duplicate name instead, which
 * leaves one job either way, so the cases below tell the two apart by the
 * stop: with one record, either graph's stop takes off the job the other
 * registered; with two, the stop of the graph whose registration was refused
 * does nothing and the job stays.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetMaintenanceRegistrationsForTest,
  type MaintenanceScheduler,
  startMaintenanceScheduler,
} from "../../gateway/maintenance-scheduler.js";
import { __resetPeriodicTasksForTest } from "../../infra/periodic-tasks.js";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../../plugins/sdk-alias.js";
import {
  CHANNEL_PROVIDER_RECONCILE_JOB,
  startChannelProviderReconciler,
  stopChannelProviderReconciler,
} from "./channel-provider-reconciler.js";

type PluginSdkFlowdownTools = typeof import("../../flowdown/ingress/channel-provider-reconciler.js");

let pluginGraph: PluginSdkFlowdownTools;
/** The gateway's scheduler, started from the runtime's graph as the gateway does. */
let gateway: MaintenanceScheduler;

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

beforeEach(() => {
  vi.useFakeTimers();
  __resetMaintenanceRegistrationsForTest();
  gateway = startMaintenanceScheduler({
    jobs: [],
    acceptRegistrations: true,
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });
});

afterEach(() => {
  // Both halves, always: a registration left in either graph would carry into
  // the next case.
  stopChannelProviderReconciler();
  pluginGraph.stopChannelProviderReconciler();
  void gateway.stop({ timeoutMs: 0 });
  __resetMaintenanceRegistrationsForTest();
  __resetPeriodicTasksForTest();
  vi.useRealTimers();
});

const jobNames = (): string[] => gateway.snapshot().jobs.map((job) => job.name);

describe("the channel reconciler is one registration per process", () => {
  it("evaluates the module twice -- the premise, not the claim", () => {
    // If jiti resolved to the same module object every assertion below would
    // hold trivially. They must be different instances of the same source.
    expect(pluginGraph.startChannelProviderReconciler).not.toBe(startChannelProviderReconciler);
  });

  /**
   * THE PRODUCTION SEQUENCE. The plugin starts the reconciler through the seam;
   * anything in the runtime that starts it afterwards must find it already
   * scheduled, and hold the same registration.
   */
  it("finds the other graph's job when the other graph already started one", () => {
    pluginGraph.startChannelProviderReconciler();
    startChannelProviderReconciler();
    expect(jobNames()).toEqual([CHANNEL_PROVIDER_RECONCILE_JOB]);
    stopChannelProviderReconciler();
    expect(jobNames()).toEqual([]);
  });

  it("holds in the other direction too", () => {
    startChannelProviderReconciler();
    pluginGraph.startChannelProviderReconciler();
    expect(jobNames()).toEqual([CHANNEL_PROVIDER_RECONCILE_JOB]);
    pluginGraph.stopChannelProviderReconciler();
    expect(jobNames()).toEqual([]);
  });

  it("lets either graph start again once the other stopped", () => {
    startChannelProviderReconciler();
    pluginGraph.stopChannelProviderReconciler();
    expect(jobNames()).toEqual([]);

    pluginGraph.startChannelProviderReconciler();
    expect(jobNames()).toEqual([CHANNEL_PROVIDER_RECONCILE_JOB]);
  });

  /**
   * The control that the plugin graph's registration reaches the gateway's
   * scheduler at all. Without it, a registration lost on the way would make
   * every "the job is gone" assertion above pass at zero.
   */
  it("puts the plugin graph's job on the runtime graph's scheduler", () => {
    pluginGraph.startChannelProviderReconciler();
    expect(gateway.snapshot().jobs.map((job) => [job.name, job.intervalMs])).toEqual([
      [CHANNEL_PROVIDER_RECONCILE_JOB, 60_000],
    ]);
  });
});
