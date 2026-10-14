import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { beforeAll, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/**
 * The per-file write/edit lock is ONE per process across the plugin loader's
 * second graph.
 *
 * `register-agent-tools.ts` builds these fifteen tools from
 * `player-one/plugin-sdk/player-one-workspaces`, which the loader evaluates in its own
 * module graph, while the runtime imports the module directly. A module-scoped
 * lock would therefore be two locks: a write and an edit arriving on one file
 * from the two sides would each take "the" lock, both read the same bytes, and
 * the second to finish would write over the first. Nothing throws -- the file
 * is simply missing an edit -- so the split is pinned here rather than trusted.
 *
 * The lock itself is deliberately NOT on the seam (the parity test asserts its
 * absence), so this reaches it the only way a second graph can: through the
 * singleton slot both evaluations resolve.
 */
type PluginSdkWorkspaces = typeof import("../workspaces/tools.js");
type CoreTools = typeof import("./tools.js");
type KeyedQueue = import("../plugin-sdk/keyed-async-queue.js").KeyedAsyncQueue;

const LOCK_SLOT = Symbol.for("player-one.workspaces.file-lock");
let pluginGraph: PluginSdkWorkspaces;
let core: CoreTools;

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
  // The plugin graph evaluates first, so the slot below is populated by the
  // loader's copy rather than by this file's own import.
  pluginGraph = (await jiti.import(
    join(dirname(fileURLToPath(import.meta.url)), "..", "workspaces", "tools.ts"),
  )) as PluginSdkWorkspaces;
  core = await import("./tools.js");
}, 180_000);

describe("the workspace file lock is one across the plugin loader's second graph", () => {
  it("is a genuinely separate module evaluation", () => {
    expect(pluginGraph.createWorkspaceWriteFileTool).not.toBe(core.createWorkspaceWriteFileTool);
    expect(pluginGraph.createWorkspaceEditFileTool).not.toBe(core.createWorkspaceEditFileTool);
  });

  it("both evaluations resolve the same lock, not one each", () => {
    // If the lock were module-scoped, NEITHER graph would have populated the
    // slot and this factory would run. Reaching for it is the assertion.
    const queue = resolveGlobalSingleton<KeyedQueue>(LOCK_SLOT, () => {
      throw new Error("the file lock is not on the shared singleton: each graph has its own");
    });
    expect(typeof queue.enqueue).toBe("function");
  });

  it("a key held through the gateway's own wrapper blocks the shared lock", async () => {
    const queue = resolveGlobalSingleton<KeyedQueue>(LOCK_SLOT, () => {
      throw new Error("slot empty");
    });
    const key = "/srv/ws/two-graph-probe.md";
    const order: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });

    const first = core.withWorkspaceFileLocks([key], async () => {
      order.push("gateway-in");
      await held;
    });
    const second = queue.enqueue(key, async () => {
      order.push("shared-lock-in");
    });

    // A macrotask turn, not a counted number of microtask hops: everything
    // that COULD run has run by the time this resolves, so the second body
    // staying quiet is the queue holding it rather than the scheduler not
    // having got there yet.
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    // The slot's lock is the same object the runtime's wrapper uses -- so the
    // second body waits. Two locks would let it run immediately, which is
    // exactly the lost update this guards.
    expect(order).toEqual(["gateway-in"]);

    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["gateway-in", "shared-lock-in"]);
  });
});
