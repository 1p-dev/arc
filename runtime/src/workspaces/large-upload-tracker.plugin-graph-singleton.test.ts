import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";
import {
  clearLargeUploads,
  getPendingLargeUploadsForDir,
  hasPendingLargeUploads,
  maybeRecordUpload,
} from "./large-upload-tracker.js";

/**
 * The upload tracker is ONE store per process across the plugin loader's second
 * graph.
 *
 * Its whole job is to carry a fact between two halves of the system that never
 * share a call stack: `workspace.files.upload` / `job.workspace.upload` record
 * that a big file landed, and `before_prompt_build` reads it on the agent's
 * next turn. Both halves still live in the plugin and reach this module through
 * `easy/plugin-sdk/easy-workspaces`, which the loader evaluates in its own
 * graph, while the runtime's own callers import it directly.
 *
 * Held in module scope the map would be one PER GRAPH, and the failure is
 * total silence: the upload is recorded in one map, `hasPendingLargeUploads()`
 * answers false from the other, the `attachment` skill is never force-loaded
 * and the agent is never told the file arrived. Nothing throws, nothing logs,
 * and the only symptom is a feature that quietly stopped existing.
 */

type PluginSdkWorkspaces = typeof import("../workspaces/large-upload-tracker.js");

let pluginGraph: PluginSdkWorkspaces;

const WORKSPACE_ROOT = "/srv/workspaces/two-graph";
const USED: string[] = [];

function workspaceId(label: string): string {
  const id = `two-graph-${label}`;
  USED.push(id);
  return id;
}

beforeAll(async () => {
  const modulePath = fileURLToPath(import.meta.url);
  const aliasMap = buildPluginLoaderAliasMap(modulePath);
  expect(aliasMap["easy/plugin-sdk/config-runtime"]?.replace(/\\/g, "/")).toMatch(
    /\/src\/plugin-sdk\/config-runtime\.ts$/,
  );
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  pluginGraph = (await jiti.import(
    join(dirname(fileURLToPath(import.meta.url)), "..", "workspaces", "large-upload-tracker.ts"),
  )) as PluginSdkWorkspaces;
});

afterEach(() => {
  while (USED.length > 0) {
    clearLargeUploads(USED.pop()!);
  }
  expect(hasPendingLargeUploads()).toBe(false);
});

describe("the large-upload tracker is one store across the plugin loader's second graph", () => {
  it("is a genuinely separate module evaluation", () => {
    expect(pluginGraph.maybeRecordUpload).not.toBe(maybeRecordUpload);
  });

  it("shows the gateway an upload the plugin graph recorded", () => {
    const id = workspaceId("plugin-writes");

    expect(
      pluginGraph.maybeRecordUpload({
        workspaceId: id,
        workspaceRoot: WORKSPACE_ROOT,
        path: "inbox/tickets.zip",
        sizeBytes: 1_024,
      }),
    ).toBe(true);

    // This is the production shape: the RPC records in the loader's graph, and
    // anything reading from the runtime's own graph must see it.
    expect(hasPendingLargeUploads()).toBe(true);
    expect(getPendingLargeUploadsForDir(WORKSPACE_ROOT).map((item) => item.path)).toEqual([
      "inbox/tickets.zip",
    ]);
  });

  it("shows the plugin graph an upload the gateway recorded", () => {
    const id = workspaceId("gateway-writes");

    maybeRecordUpload({
      workspaceId: id,
      workspaceRoot: WORKSPACE_ROOT,
      path: "inbox/backup.tar.gz",
      sizeBytes: 1,
    });

    expect(pluginGraph.hasPendingLargeUploads()).toBe(true);
    expect(
      pluginGraph.getPendingLargeUploadsForDir(WORKSPACE_ROOT).map((item) => item.path),
    ).toEqual(["inbox/backup.tar.gz"]);
  });

  it("counts one workspace's cap across both graphs rather than five in each", () => {
    const id = workspaceId("shared-cap");
    for (let index = 0; index < 3; index += 1) {
      maybeRecordUpload({
        workspaceId: id,
        workspaceRoot: WORKSPACE_ROOT,
        path: `gateway-${index}.zip`,
        sizeBytes: 1,
      });
      pluginGraph.maybeRecordUpload({
        workspaceId: id,
        workspaceRoot: WORKSPACE_ROOT,
        path: `plugin-${index}.zip`,
        sizeBytes: 1,
      });
    }

    // Six recorded, five kept. Two maps would have kept three and three, and
    // each graph would have seen only its own.
    const pending = getPendingLargeUploadsForDir(WORKSPACE_ROOT);
    expect(pending).toHaveLength(5);
    expect(pending.map((item) => item.path).toSorted()).toEqual([
      "gateway-1.zip",
      "gateway-2.zip",
      "plugin-0.zip",
      "plugin-1.zip",
      "plugin-2.zip",
    ]);
    expect(pluginGraph.getPendingLargeUploadsForDir(WORKSPACE_ROOT)).toEqual(pending);
  });

  it("lets either graph clear what the other recorded", () => {
    const dropped = workspaceId("cleared");
    const kept = workspaceId("untouched");

    pluginGraph.maybeRecordUpload({
      workspaceId: dropped,
      workspaceRoot: WORKSPACE_ROOT,
      path: "gone.zip",
      sizeBytes: 1,
    });
    maybeRecordUpload({
      workspaceId: kept,
      workspaceRoot: WORKSPACE_ROOT,
      path: "stays.zip",
      sizeBytes: 1,
    });

    // `clearLargeUploads` is deliberately off the seam, so the runtime is the
    // only side that can clear; what it clears must be what the plugin wrote.
    clearLargeUploads(dropped);

    expect(
      pluginGraph.getPendingLargeUploadsForDir(WORKSPACE_ROOT).map((item) => item.path),
    ).toEqual(["stays.zip"]);
  });
});
