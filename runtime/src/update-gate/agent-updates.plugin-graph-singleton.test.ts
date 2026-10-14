import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";
import { consumeUpdatesForAgent, hasPendingUpdates, initUpdates } from "./agent-updates.js";

/**
 * The plugin loader aliases `player-one/plugin-sdk/*` onto `src/**` and compiles it
 * with its own jiti instance, so this module is evaluated a SECOND time in a
 * registry of its own. That is the production shape: the plugin's boot fills
 * the queues through the `update-gate` seam (`initUpdates`), and the runtime's
 * prompt builder drains them on an agent's first turn. Two module-scoped
 * queues would deliver nothing, with a boot log that says the notes were
 * found. The state is held on
 * `resolveGlobalSingleton(Symbol.for("player-one.update-gate.agent-updates"))` for
 * exactly that reason; this file is the evidence, in both directions.
 */

// The seam died with boot/init.ts (chunk 23); the process-global concern
// outlives the seam route, so the proof loads the module by path in the
// loader's jiti -- the shape any future seam-riding copy would take.
type PluginSdkUpdateGate = typeof import("./agent-updates.js");

const log = { info: vi.fn(), warn: vi.fn() };

describe("the silent update channel across plugin loader module graphs", () => {
  let pluginGraph: PluginSdkUpdateGate;
  let root: string;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-updates-two-graph-"));
    setOrchestrationDbPathForTests(path.join(root, "orchestration.db"));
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
      path.join(path.dirname(fileURLToPath(import.meta.url)), "agent-updates.ts"),
    )) as PluginSdkUpdateGate;
  });

  afterAll(async () => {
    const empty = path.join(root, "empty");
    fs.mkdirSync(empty, { recursive: true });
    await initUpdates([], log, empty);
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  function updatesTree(name: string, agentNote: string): string {
    const dir = path.join(root, name);
    fs.mkdirSync(path.join(dir, "agent"), { recursive: true });
    fs.writeFileSync(path.join(dir, "agent", agentNote), `${agentNote} body\n`);
    return dir;
  }

  it("loads a genuinely separate copy of the module surface", () => {
    // Without this the rest of the file would assert nothing: identical module
    // namespaces would make every convergence check trivially true.
    expect(pluginGraph.initUpdates).not.toBe(initUpdates);
  });

  it("drains in the gateway graph what the plugin graph's boot scan queued", async () => {
    await pluginGraph.initUpdates(["main", "worker-a"], log, updatesTree("plugin-first", "1.0.0-a.md"));
    expect(hasPendingUpdates()).toBe(true);
    expect(await consumeUpdatesForAgent("worker-a", false)).toContain("1.0.0-a.md body");
    expect(await consumeUpdatesForAgent("main", true)).toContain("1.0.0-a.md body");
    expect(hasPendingUpdates()).toBe(false);
  });

  it("lets the plugin graph's scan replace what the gateway graph queued (the other direction)", async () => {
    await initUpdates(["worker-b"], log, updatesTree("gateway-first", "2.0.0-b.md"));
    expect(hasPendingUpdates()).toBe(true);
    // A scan from the other graph over a tree with a note for a different agent
    // replaces the queues: worker-b's note is gone, worker-c's is there.
    await pluginGraph.initUpdates(["worker-c"], log, updatesTree("plugin-second", "3.0.0-c.md"));
    expect(await consumeUpdatesForAgent("worker-b", false)).toBeUndefined();
    expect(await consumeUpdatesForAgent("worker-c", false)).toContain("3.0.0-c.md body");
  });
});
