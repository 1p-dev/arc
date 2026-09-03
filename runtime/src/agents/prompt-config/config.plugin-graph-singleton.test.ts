import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  buildPluginLoaderAliasMap,
  buildPluginLoaderJitiOptions,
} from "../../plugins/sdk-alias.js";
import {
  clearPromptConfigCache,
  getDefaultConfig,
  getPromptConfigCached,
  invalidatePromptConfigCache,
  writePromptConfig,
  type PromptConfig,
} from "./config.js";

/**
 * The prompt-config read cache is ONE per process across the plugin loader's
 * second graph.
 *
 * The easy-prompt-config seam died with `boot/init.ts` (chunk 23), but the
 * process-global concern outlives the seam route (the proof loads the module
 * by path in the loader's jiti). A module-scoped
 * `new Map()` would therefore be two maps, and the failure would not be loud:
 * a write through one leaves the other serving the previous config for up to
 * the 5s TTL, and an explicit invalidation clears only half. That is a
 * PROMPT-CONTENT bug -- the stale half decides which skills and tools a turn is
 * built from -- so the identity is asserted rather than assumed.
 *
 * Each case uses its own workspace directory. A shared one would let the
 * previous case's entry answer the next, which is how lane-10's first
 * two-graph proof passed against the module it was written to reject.
 */

// The seam died with boot/init.ts (chunk 23); the process-global concern
// outlives the seam route, so the proof loads the module by path in the
// loader's jiti -- the shape any future seam-riding copy would take.
type PluginSdkPromptConfig = typeof import("./config.js");

let pluginGraph: PluginSdkPromptConfig;
let root = "";

function makeWorkspace(name: string): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function configWith(marker: string): PromptConfig {
  return {
    ...getDefaultConfig("worker"),
    skills: { forceLoaded: [marker], hinted: [] },
  };
}

/** Writes the file directly, behind both caches' backs. */
function writeBehindTheCache(workspace: string, marker: string): void {
  fs.writeFileSync(
    path.join(workspace, "prompt-config.json"),
    `${JSON.stringify(configWith(marker), null, 2)}\n`,
    "utf-8",
  );
}

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-config-graph-"));
  const aliasMap = buildPluginLoaderAliasMap(fileURLToPath(import.meta.url));
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  pluginGraph = (await jiti.import(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "config.ts"),
  )) as PluginSdkPromptConfig;
});

afterAll(() => {
  clearPromptConfigCache();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the prompt-config read cache across the plugin loader's second graph", () => {
  it("is a genuinely separate module evaluation", () => {
    // If this ever fails the rest of the file proves nothing: the two names
    // would be the same function and identity would be free.
    expect(pluginGraph.getPromptConfigCached).not.toBe(getPromptConfigCached);
    expect(pluginGraph.writePromptConfig).not.toBe(writePromptConfig);
  });

  it("serves the plugin graph what the gateway cached, and the gateway's invalidate clears it", async () => {
    const workspace = makeWorkspace("gateway-first");
    writeBehindTheCache(workspace, "cached-by-gateway");
    expect((await getPromptConfigCached(workspace)).skills?.forceLoaded).toEqual([
      "cached-by-gateway",
    ]);

    // Same path, new content, no invalidation: a second cache of its own would
    // be empty here and would read the new marker off disk.
    writeBehindTheCache(workspace, "changed-on-disk");
    expect((await pluginGraph.getPromptConfigCached(workspace)).skills?.forceLoaded).toEqual([
      "cached-by-gateway",
    ]);

    invalidatePromptConfigCache(workspace);
    expect((await pluginGraph.getPromptConfigCached(workspace)).skills?.forceLoaded).toEqual([
      "changed-on-disk",
    ]);
  });

  it("serves the gateway what the plugin graph cached, and a plugin write clears it", async () => {
    const workspace = makeWorkspace("plugin-first");
    writeBehindTheCache(workspace, "cached-by-plugin");
    expect((await pluginGraph.getPromptConfigCached(workspace)).skills?.forceLoaded).toEqual([
      "cached-by-plugin",
    ]);

    writeBehindTheCache(workspace, "changed-again");
    expect((await getPromptConfigCached(workspace)).skills?.forceLoaded).toEqual([
      "cached-by-plugin",
    ]);

    // `writePromptConfig` deletes the entry as part of writing. Through the
    // seam, that has to reach the runtime's own reader.
    await pluginGraph.writePromptConfig(workspace, configWith("written-by-plugin"));
    expect((await getPromptConfigCached(workspace)).skills?.forceLoaded).toEqual([
      "written-by-plugin",
    ]);
  });

  it("the gateway's wholesale clear empties the plugin graph's view too", async () => {
    const workspace = makeWorkspace("wholesale");
    writeBehindTheCache(workspace, "before-clear");
    expect((await pluginGraph.getPromptConfigCached(workspace)).skills?.forceLoaded).toEqual([
      "before-clear",
    ]);
    writeBehindTheCache(workspace, "after-clear");
    clearPromptConfigCache();
    expect((await pluginGraph.getPromptConfigCached(workspace)).skills?.forceLoaded).toEqual([
      "after-clear",
    ]);
  });
});
