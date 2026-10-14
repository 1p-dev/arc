import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { beforeAll, afterEach, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";
import { enqueueSync, syncQueueStats } from "./sync-queue.js";

/**
 * The transfer queue is ONE per process across the plugin loader's second graph.
 *
 * Every sync trigger that still lives in the plugin (the event sink, "sync now",
 * an attach-time initial pass) reaches this module through
 * `player-one/plugin-sdk/player-one-workspaces`, which the loader evaluates in its own
 * graph, while the runtime's own callers import the module directly. With the
 * state in module scope each graph would hold its own queue: the cap would
 * become one transfer PER GRAPH, and two passes over the same pair could run at
 * once and fight over bisync's lock files. Neither failure raises anything; the
 * instance would just start doing twice the work and corrupting its own
 * baselines under load.
 */

type PluginSdkWorkspaces = typeof import("../workspaces/sync-queue.js");

type Deferred = { promise: Promise<void>; resolve: () => void };

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function settle(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

let pluginGraph: PluginSdkWorkspaces;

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
    join(dirname(fileURLToPath(import.meta.url)), "..", "workspaces", "sync-queue.ts"),
  )) as PluginSdkWorkspaces;
});

afterEach(async () => {
  await settle();
  expect(syncQueueStats()).toEqual({ running: 0, queued: 0 });
});

describe("the sync queue is one across the plugin loader's second graph", () => {
  it("is a genuinely separate module evaluation", () => {
    expect(pluginGraph.enqueueSync).not.toBe(enqueueSync);
  });

  it("counts a plugin-graph transfer against the gateway's cap", async () => {
    const held = deferred();
    let started = false;

    const core = enqueueSync("graph-core", "scheduled", async () => {
      await held.promise;
      return "core";
    });
    await settle();

    const plugin = pluginGraph.enqueueSync("graph-plugin", "scheduled", async () => {
      started = true;
      return "plugin";
    });
    await settle();

    // Default concurrency is one: the plugin's pass is QUEUED, and the runtime's
    // own stats can see it. Two queues would have started it immediately.
    expect(started).toBe(false);
    expect(syncQueueStats()).toEqual({ running: 1, queued: 1 });

    held.resolve();
    await expect(core).resolves.toBe("core");
    await expect(plugin).resolves.toBe("plugin");
    expect(started).toBe(true);
  });

  it("holds the gateway back for a transfer the plugin graph started", async () => {
    const held = deferred();
    let started = false;

    const plugin = pluginGraph.enqueueSync("graph-plugin-first", "scheduled", async () => {
      await held.promise;
      return "plugin";
    });
    await settle();
    expect(syncQueueStats()).toEqual({ running: 1, queued: 0 });

    const core = enqueueSync("graph-core-second", "scheduled", async () => {
      started = true;
      return "core";
    });
    await settle();
    expect(started).toBe(false);

    held.resolve();
    await expect(plugin).resolves.toBe("plugin");
    await expect(core).resolves.toBe("core");
  });

  it("excludes the same key across the graphs, in both directions", async () => {
    const held = deferred();
    const order: string[] = [];

    const core = enqueueSync("graph-same-key", "scheduled", async () => {
      order.push("core");
      await held.promise;
      return "core";
    });
    await settle();

    // A second pass over the SAME pair from the other graph must wait, not run
    // beside it: concurrent bisyncs of one pair fight over rclone's lock files.
    const plugin = pluginGraph.enqueueSync("graph-same-key", "scheduled", async () => {
      order.push("plugin");
      return "plugin";
    });
    await settle();
    expect(order).toEqual(["core"]);
    expect(syncQueueStats()).toEqual({ running: 1, queued: 1 });

    held.resolve();
    await expect(core).resolves.toBe("core");
    await expect(plugin).resolves.toBe("plugin");
    expect(order).toEqual(["core", "plugin"]);
  });

  it("coalesces a queued pass the other graph asked for", async () => {
    const gate = deferred();
    let runs = 0;

    const blocker = enqueueSync("graph-blocker", "scheduled", async () => {
      await gate.promise;
      return "blocker";
    });
    await settle();

    const fromCore = enqueueSync("graph-coalesce", "scheduled", async () => {
      runs += 1;
      return "one pass";
    });
    const fromPlugin = pluginGraph.enqueueSync("graph-coalesce", "scheduled", async () => {
      runs += 1;
      return "a second pass that must not happen";
    });
    expect(syncQueueStats()).toEqual({ running: 1, queued: 1 });

    gate.resolve();
    await expect(blocker).resolves.toBe("blocker");
    await expect(fromCore).resolves.toBe("one pass");
    // The plugin's request joined the pass the runtime had already queued.
    await expect(fromPlugin).resolves.toBe("one pass");
    expect(runs).toBe(1);
  });
});
