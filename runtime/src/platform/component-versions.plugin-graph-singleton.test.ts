import { dirname, join } from "node:path";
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
  type ComponentVersions,
} from "./component-versions.js";

/**
 * The component-versions cache has its WRITER and its READER on opposite
 * sides of the plugin loader's second module graph: `plugin/src/boot/init.ts`
 * starts the refresh (and registers `platform.versions`) through the
 * `player-one-component-versions` seam, which the loader evaluates in its own
 * graph, while the prompt builder renders `## Component versions` from the
 * runtime's graph.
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

// startComponentVersionRefresh left the seam with chunk 23's boot move; the
// proof loads the module by path in the loader's jiti.
type PluginSdkVersions = typeof import("./component-versions.js");

const SLOT = Symbol.for("player-one.platform.component-versions");
type Slot = { foldVersion: string | undefined; searchVersion: string | undefined; refreshTimer: unknown };

function slot(): Slot {
  return resolveGlobalSingleton<Slot>(SLOT, () => ({
    foldVersion: undefined,
    searchVersion: undefined,
    refreshTimer: null,
  }));
}

/**
 * Drive one refresh through the RPC registrar of either graph and return what
 * it responded; it awaits the refresh by design. Since chunk 22 trimmed the
 * seam to what boot calls, this RPC is the plugin graph's ONLY read path, and
 * its payload is that graph's `getComponentVersions()` verbatim.
 */
async function refreshThrough(register: (api: never) => void): Promise<ComponentVersions | undefined> {
  let handler: ((ctx: { respond: (ok: boolean, body: unknown) => void }) => Promise<void>) | undefined;
  let payload: unknown;
  register({
    registerGatewayMethod: (_name: string, fn: typeof handler) => {
      handler = fn;
    },
  } as never);
  await handler?.({
    respond: (_ok: boolean, body: unknown) => {
      payload = body;
    },
  });
  return payload as ComponentVersions | undefined;
}

describe("the component-versions cache across plugin loader module graphs", () => {
  let pluginGraph: PluginSdkVersions;

  beforeAll(async () => {
    const modulePath = fileURLToPath(import.meta.url);
    const aliasMap = buildPluginLoaderAliasMap(modulePath);
    // Guards the premise: outside a dist runtime the loader points the SDK at
    // source, which is what puts a second copy of this module in its graph.
    expect(aliasMap["player-one/plugin-sdk/config-runtime"]?.replace(/\\/g, "/")).toMatch(
      /\/src\/plugin-sdk\/config-runtime\.ts$/,
    );
    const jiti = createJiti(import.meta.url, { ...buildPluginLoaderJitiOptions(aliasMap), tryNative: false });
    pluginGraph = (await jiti.import(
      join(dirname(fileURLToPath(import.meta.url)), "component-versions.ts"),
    )) as PluginSdkVersions;
  }, 120_000);

  afterEach(() => {
    const s = slot();
    s.foldVersion = undefined;
    s.searchVersion = undefined;
  });

  it("is a second evaluation, not the same module object", () => {
    expect(pluginGraph.registerComponentVersionsRpc).not.toBe(registerComponentVersionsRpc);
    expect(pluginGraph.startComponentVersionRefresh).not.toBe(startComponentVersionRefresh);
  });

  it("a seed on the slot is what the gateway renders, and the plugin graph's RPC answers the same view", async () => {
    // Seed the slot the way a boot-side refresh would, and prove the
    // runtime's renderer reads it.
    slot().foldVersion = "0.5.50";
    slot().searchVersion = "0.3.174";
    expect(getComponentVersions().fold).toBe("0.5.50");
    expect(buildComponentVersionsSection()).toContain("- Fold: v0.5.50\n- Search: v0.3.174");
    // The plugin graph's own mocks are not this file's: jiti compiles its own
    // copies of fold-manager and search-indexer, so the RPC's refresh there
    // reaches the REAL sources and may keep or clear the seeded values. The
    // identity proof is EQUALITY OF VIEWS, robust to either: with one slot
    // the payload and a fresh runtime read are the same object's fields,
    // whatever the refresh did; with two slots the runtime would keep this
    // seed while the plugin answered from its own never-seeded copy.
    const payload = await refreshThrough(pluginGraph.registerComponentVersionsRpc);
    expect(payload).toEqual(getComponentVersions());
    expect(payload?.gateway).toBeTruthy();
  });

  it("a refresh driven through the gateway graph is one view with the plugin graph's RPC answer", async () => {
    sources.foldVersion = "0.5.51";
    sources.searchVersion = "0.3.175";
    await refreshThrough(registerComponentVersionsRpc);
    expect(getComponentVersions().fold).toBe("0.5.51");
    expect(getComponentVersions().search).toBe("0.3.175");
    const payload = await refreshThrough(pluginGraph.registerComponentVersionsRpc);
    expect(payload).toEqual(getComponentVersions());
  });

  it("control: a value the slot does not hold is absent from both graphs", async () => {
    slot().foldVersion = undefined;
    expect(getComponentVersions().fold).toBeUndefined();
    expect((await refreshThrough(pluginGraph.registerComponentVersionsRpc))?.fold).toBeUndefined();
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

      // Control: with the slot empty, the runtime graph's start (whose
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
