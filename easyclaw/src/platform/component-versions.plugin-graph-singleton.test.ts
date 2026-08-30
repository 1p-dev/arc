import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  buildComponentVersionsSection,
  getComponentVersions,
  registerComponentVersionsRpc,
  startComponentVersionRefresh,
} from "./component-versions.js";

/**
 * The component-versions cache has its WRITER and its READER on opposite
 * sides of the plugin loader's second module graph: `plugin/src/boot/init.ts`
 * starts the refresh (and registers `platform.versions`) through the
 * `easy-component-versions` seam, which the loader evaluates in its own
 * graph, while the prompt builder renders `## Component versions` from the
 * gateway's graph.
 *
 * Two caches would not fail loudly. Boot would fill one, the builder would
 * read the other -- empty for ever -- and the block would simply be absent
 * from every system prompt, with the Settings page's `platform.versions`
 * still answering correctly from the boot-side copy. No error, no log line.
 */

const sources = vi.hoisted(() => ({
  foldVersion: "0.5.50" as string | undefined,
  searchVersion: "0.3.174" as string | undefined,
}));

vi.mock("../knowledge/fold-manager.js", () => ({
  foldStatus: () => ({ configured: true }),
  foldHealth: async () => ({ version: sources.foldVersion }),
}));
vi.mock("../search/search-indexer.js", () => ({
  getSearchIndexerStatus: async () => ({ version: sources.searchVersion }),
}));

type PluginSdkVersions = typeof import("../plugin-sdk/easy-component-versions.js");

const SLOT = Symbol.for("easy.platform.component-versions");
type Slot = { foldVersion: string | undefined; searchVersion: string | undefined; refreshTimer: unknown };

function slot(): Slot {
  return resolveGlobalSingleton<Slot>(SLOT, () => ({ foldVersion: undefined, searchVersion: undefined, refreshTimer: null }));
}

/** Drive one refresh through the RPC registrar of either graph; it awaits the refresh by design. */
async function refreshThrough(register: (api: never) => void): Promise<void> {
  let handler: ((ctx: { respond: (ok: boolean, body: unknown) => void }) => Promise<void>) | undefined;
  register({
    registerGatewayMethod: (_name: string, fn: typeof handler) => {
      handler = fn;
    },
  } as never);
  await handler?.({ respond: () => {} });
}

describe("the component-versions cache across plugin loader module graphs", () => {
  let pluginGraph: PluginSdkVersions;

  beforeAll(async () => {
    const modulePath = fileURLToPath(import.meta.url);
    const aliasMap = buildPluginLoaderAliasMap(modulePath);
    // Guards the premise: outside a dist runtime the loader points the SDK at
    // source, which is what puts a second copy of this module in its graph.
    expect(aliasMap["easy/plugin-sdk/easy-component-versions"]?.replace(/\\/g, "/")).toMatch(
      /\/src\/plugin-sdk\/easy-component-versions\.ts$/,
    );
    const jiti = createJiti(import.meta.url, { ...buildPluginLoaderJitiOptions(aliasMap), tryNative: false });
    pluginGraph = (await jiti.import("easy/plugin-sdk/easy-component-versions")) as PluginSdkVersions;
  }, 120_000);

  afterEach(() => {
    const s = slot();
    s.foldVersion = undefined;
    s.searchVersion = undefined;
  });

  it("is a second evaluation, not the same module object", () => {
    expect(pluginGraph.getComponentVersions).not.toBe(getComponentVersions);
    expect(pluginGraph.buildComponentVersionsSection).not.toBe(buildComponentVersionsSection);
  });

  it("a refresh driven from the plugin graph (boot's side) is what the gateway graph renders", async () => {
    // The plugin graph's own mocks are not this file's: jiti compiles its own
    // copies of fold-manager and search-indexer, so the refresh there reaches
    // the REAL sources. Seed the slot the way that refresh would, then prove
    // the gateway's renderer reads it. The reverse direction below drives a
    // real refresh through this graph and reads through the plugin graph's.
    slot().foldVersion = "0.5.50";
    slot().searchVersion = "0.3.174";
    expect(getComponentVersions().fold).toBe("0.5.50");
    expect(buildComponentVersionsSection()).toContain("- Fold: v0.5.50\n- Search: v0.3.174");
    expect(pluginGraph.getComponentVersions().fold).toBe("0.5.50");
  });

  it("a refresh driven through the gateway graph is what the plugin graph's RPC answers", async () => {
    sources.foldVersion = "0.5.51";
    sources.searchVersion = "0.3.175";
    await refreshThrough(registerComponentVersionsRpc);
    expect(getComponentVersions().fold).toBe("0.5.51");
    // Read through the OTHER graph's function: same slot, same answer.
    expect(pluginGraph.getComponentVersions().fold).toBe("0.5.51");
    expect(pluginGraph.getComponentVersions().search).toBe("0.3.175");
    expect(pluginGraph.buildComponentVersionsSection()).toContain("- Fold: v0.5.51\n- Search: v0.3.175");
  });

  it("control: a value the slot does not hold is absent from both graphs", () => {
    slot().foldVersion = undefined;
    expect(getComponentVersions().fold).toBeUndefined();
    expect(pluginGraph.getComponentVersions().fold).toBeUndefined();
  });

  it("the refresh timer is one per process: a timer held on the slot stops a start from either graph", () => {
    vi.useFakeTimers();
    const s = slot();
    const previous = s.refreshTimer;
    try {
      // The guard reads the slot, so a sentinel is enough to prove both
      // graphs see it; a real timer would start a refresh through the plugin
      // graph's REAL sources.
      s.refreshTimer = { sentinel: true };
      const before = vi.getTimerCount();
      startComponentVersionRefresh();
      pluginGraph.startComponentVersionRefresh();
      expect(vi.getTimerCount()).toBe(before);

      // Control: with the slot empty, the gateway graph's start (whose
      // sources are doubled here) creates exactly one timer.
      s.refreshTimer = null;
      startComponentVersionRefresh();
      expect(vi.getTimerCount()).toBe(before + 1);
      clearInterval(s.refreshTimer as NodeJS.Timeout);
    } finally {
      s.refreshTimer = previous;
      vi.useRealTimers();
    }
  });
});
