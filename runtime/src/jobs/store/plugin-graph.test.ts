import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../easy-db/orchestration-store.js";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../../plugins/sdk-alias.js";
import { getJob, saveJob } from "./jobs.js";
import { insertTask, listTasks } from "./tasks.js";

/**
 * The plugin loader aliases `easy/plugin-sdk/*` onto `src/**` and compiles it
 * with its own jiti instance, so outside a dist runtime every module the SDK
 * re-exports is evaluated a second time in a registry of its own. The store is
 * the writer of record for six tables, and the plugin writes through the seam
 * while the runtime reads through the module: if the two copies did not land on
 * one connection, a job created by a tool would be invisible to the RPC that
 * lists it, with no error anywhere.
 *
 * The store itself holds no module state -- every function calls
 * `getOrchestrationDb()` per call -- so what has to be proved is not that the
 * two copies ARE one object (they are not) but that they meet at the one
 * connection chunk 02 put on `globalThis`. This holds both graphs at once and
 * writes through each, reading back through the other.
 */

type PluginSdkJobs = typeof import("../../jobs/store/jobs.js") & typeof import("../../jobs/store/tasks.js");

const T = "2026-08-29T00:00:00.000Z";

describe("the jobs store across plugin loader module graphs", () => {
  let pluginGraph: PluginSdkJobs;
  let dir: string;

  beforeAll(async () => {
    const modulePath = fileURLToPath(import.meta.url);
    const aliasMap = buildPluginLoaderAliasMap(modulePath);
    // Guards the premise: outside a dist runtime the loader points the SDK at
    // source, which is what puts a second copy of the store in its graph.
    expect(aliasMap["easy/plugin-sdk/config-runtime"]?.replace(/\\/g, "/")).toMatch(
      /\/src\/plugin-sdk\/config-runtime\.ts$/,
    );
    const jiti = createJiti(import.meta.url, {
      ...buildPluginLoaderJitiOptions(aliasMap),
      tryNative: false,
    });
    pluginGraph = Object.assign(
      {},
      (await jiti.import(
        join(dirname(fileURLToPath(import.meta.url)), "..", "..", "jobs", "store", "jobs.ts"),
      )) as object,
      (await jiti.import(
        join(dirname(fileURLToPath(import.meta.url)), "..", "..", "jobs", "store", "tasks.ts"),
      )) as object,
    ) as PluginSdkJobs;
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "easy-jobs-plugin-graph-"));
    setOrchestrationDbPathForTests(join(dir, "orchestration.db"));
  });

  afterEach(() => {
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads a genuinely separate copy of the store", () => {
    // Without this the rest of the file would assert nothing: identical module
    // namespaces would make every convergence check trivially true.
    expect(pluginGraph.getJob).not.toBe(getJob);
    expect(pluginGraph.saveJob).not.toBe(saveJob);
  });

  it("reads a job through core that the plugin graph wrote", async () => {
    await pluginGraph.saveJob({
      id: "from-plugin",
      title: "written through the seam",
      description: "d",
      status: "active",
      createdAt: T,
      updatedAt: T,
      workspaces: [],
      team: {
        coordinator: { agentId: "c", role: "coordinator", mode: "normal" },
        members: [],
        config: { planApproval: false },
      },
      runs: [],
    });

    const job = await getJob("from-plugin");
    expect(job?.title).toBe("written through the seam");
  });

  it("reads a job through the plugin graph that core wrote", async () => {
    await saveJob({
      id: "from-core",
      title: "written through the module",
      description: "d",
      status: "active",
      createdAt: T,
      updatedAt: T,
      workspaces: [],
      team: {
        coordinator: { agentId: "c", role: "coordinator", mode: "normal" },
        members: [],
        config: { planApproval: false },
      },
      runs: [],
    });

    const job = await pluginGraph.getJob("from-core");
    expect(job?.title).toBe("written through the module");
  });

  it("lets a claim taken in one graph be seen as taken in the other", async () => {
    await insertTask("j1", {
      id: "t1",
      jobId: "j1",
      runId: "r1",
      title: "T",
      description: "d",
      status: "pending",
      dependsOn: [],
      createdBy: "c",
      createdAt: T,
    });

    const won = await pluginGraph.claimTaskConditional("j1", "t1", {
      assignedTo: "worker",
      claimedAt: T,
    });
    expect(won).toBe(true);

    // The same conditional UPDATE from the other graph must now find nothing to
    // claim -- the row it reads is the row the plugin graph wrote.
    const [task] = await listTasks("j1");
    expect(task.status).toBe("claimed");
    expect(await pluginGraph.claimTaskConditional("j1", "t1", { assignedTo: "other", claimedAt: T })).toBe(false);
  });
});
