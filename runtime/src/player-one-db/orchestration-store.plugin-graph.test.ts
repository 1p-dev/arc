import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";
import { closeOrchestrationDb, getOrchestrationDb, setOrchestrationDbPathForTests } from "./orchestration-store.js";

/**
 * The plugin loader aliases `player-one/plugin-sdk/*` onto `src/**` and compiles it
 * with its own jiti instance, so outside a dist runtime the store module is
 * evaluated a second time in a registry of its own. The store exists to be ONE
 * connection per process (the WAL write convoy of 2026-06-23 was several
 * connections to one file), so its slot lives on `globalThis` under a
 * `Symbol.for` key. This holds both graphs at once and asserts they meet.
 */

type PluginSdkOrchestrationDb = typeof import("../player-one-db/orchestration-store.js");

describe("orchestration store across plugin loader module graphs", () => {
  let pluginGraph: PluginSdkOrchestrationDb;
  let dir: string;

  beforeAll(async () => {
    const modulePath = fileURLToPath(import.meta.url);
    const aliasMap = buildPluginLoaderAliasMap(modulePath);
    // Guards the premise: outside a dist runtime the loader points the SDK at
    // source, which is what puts a second copy of the store in its graph.
    expect(aliasMap["player-one/plugin-sdk/config-runtime"]?.replace(/\\/g, "/")).toMatch(
      /\/src\/plugin-sdk\/config-runtime\.ts$/,
    );
    const jiti = createJiti(import.meta.url, {
      ...buildPluginLoaderJitiOptions(aliasMap),
      tryNative: false,
    });
    pluginGraph = (await jiti.import(
      join(dirname(fileURLToPath(import.meta.url)), "..", "player-one-db", "orchestration-store.ts"),
    )) as PluginSdkOrchestrationDb;
  });

  afterEach(() => {
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads a genuinely separate copy of the store module", () => {
    // Without this the rest of the file would assert nothing: identical module
    // namespaces would make every convergence check trivially true.
    expect(pluginGraph.getOrchestrationDb).not.toBe(getOrchestrationDb);
    expect(pluginGraph.getOrchestrationDb).not.toBe(getOrchestrationDb);
  });

  it("hands both graphs the same connection object, at the path either of them set", () => {
    dir = mkdtempSync(join(tmpdir(), "player-one-orchestration-plugin-graph-"));
    // The test route is set from CORE; the plugin graph must open the same file.
    setOrchestrationDbPathForTests(join(dir, "orchestration.db"));

    const fromPlugin = pluginGraph.getOrchestrationDb();
    const fromCore = getOrchestrationDb();
    expect(Object.is(fromPlugin, fromCore)).toBe(true);

    // And a write through one is a read through the other, which is only
    // trivially true because it is the same handle; a second connection to the
    // same file would also pass this, so the identity check above is the one
    // that matters.
    fromPlugin
      .prepare("INSERT INTO jobs (id, title, description, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)")
      .run("shared", "t", "d", "2026-08-29", "2026-08-29");
    expect(fromCore.prepare("SELECT id FROM jobs").all()).toEqual([{ id: "shared" }]);
  });

  it("lets a close from the plugin graph take effect in core", () => {
    dir = mkdtempSync(join(tmpdir(), "player-one-orchestration-plugin-graph-"));
    setOrchestrationDbPathForTests(join(dir, "orchestration.db"));
    const first = getOrchestrationDb();

    pluginGraph.closeOrchestrationDb();

    expect(() => first.prepare("SELECT 1")).toThrow();
    const reopened = getOrchestrationDb();
    expect(Object.is(reopened, first)).toBe(false);
    expect(Object.is(pluginGraph.getOrchestrationDb(), reopened)).toBe(true);
  });
});
