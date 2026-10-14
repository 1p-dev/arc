/**
 * The per-job lock table is ONE per process, across the plugin loader's second
 * graph.
 *
 * Chunk 19 moves the orchestrator into the runtime while the job, task and run
 * tools are still plugin code reaching `withJobLock` through
 * `player-one/plugin-sdk/player-one-jobs-orchestration`. The loader evaluates that seam a
 * second time, so a module-scoped Map would give the orchestrator one table
 * and the tools another: two callers on the same job would each acquire "the"
 * lock, neither would wait, and the interleaved read-modify-write over
 * `listRuns` -> mutate -> `saveRuns` would drop one side's write. That failure
 * is silent, needs concurrency to show, and is the reason the module exists --
 * so the sharing is pinned rather than assumed.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../../plugins/sdk-alias.js";
import { clearJobLocksForTests, withJobLock } from "./job-mutex.js";

type PluginSdkJobsOrchestration = typeof import("../../jobs/orchestrator/job-mutex.js");

let pluginGraph: PluginSdkJobsOrchestration;

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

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
    join(dirname(fileURLToPath(import.meta.url)), "..", "..", "jobs", "orchestrator", "job-mutex.ts"),
  )) as PluginSdkJobsOrchestration;
});

beforeEach(() => {
  clearJobLocksForTests();
});

describe("withJobLock across the plugin loader's second graph", () => {
  it("is a genuinely separate module evaluation", () => {
    expect(pluginGraph.withJobLock).not.toBe(withJobLock);
  });

  it("makes the plugin graph wait behind a lock core is holding", async () => {
    const trail: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });

    const core = withJobLock("job-two-graph-a", async () => {
      trail.push("core:enter");
      await held;
      trail.push("core:exit");
    });
    await tick();

    const plugin = pluginGraph.withJobLock("job-two-graph-a", async () => {
      trail.push("plugin:enter");
    });
    await tick();
    // The proof: with two tables the plugin body would already have run.
    expect(trail).toEqual(["core:enter"]);

    release();
    await Promise.all([core, plugin]);
    expect(trail).toEqual(["core:enter", "core:exit", "plugin:enter"]);
  });

  it("makes core wait behind a lock the plugin graph is holding", async () => {
    const trail: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });

    const plugin = pluginGraph.withJobLock("job-two-graph-b", async () => {
      trail.push("plugin:enter");
      await held;
      trail.push("plugin:exit");
    });
    await tick();

    const core = withJobLock("job-two-graph-b", async () => {
      trail.push("core:enter");
    });
    await tick();
    expect(trail).toEqual(["plugin:enter"]);

    release();
    await Promise.all([plugin, core]);
    expect(trail).toEqual(["plugin:enter", "plugin:exit", "core:enter"]);
  });

  it("still does not serialise DIFFERENT jobs across the two graphs", async () => {
    // The control for both cases above: the sharing is per job id, not a
    // single global lock that would make every job queue behind every other.
    const trail: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });

    const core = withJobLock("job-two-graph-c", async () => {
      trail.push("core:enter");
      await held;
    });
    await tick();
    const plugin = pluginGraph.withJobLock("job-two-graph-d", async () => {
      trail.push("plugin:enter");
    });
    await plugin;
    expect(trail).toEqual(["core:enter", "plugin:enter"]);

    release();
    await core;
  });

  it("serialises the lost update itself across the two graphs", async () => {
    // The bug in one assertion: one shared counter, one job, one caller in
    // each graph, each doing read -> await -> write.
    let shared = 0;
    const cycle = (lock: typeof withJobLock) => async () =>
      lock("job-two-graph-rmw", async () => {
        const read = shared;
        await tick();
        shared = read + 1;
      });

    await Promise.all([cycle(withJobLock)(), cycle(pluginGraph.withJobLock)()]);
    expect(shared).toBe(2);
  });
});
