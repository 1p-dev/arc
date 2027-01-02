import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { __resetMaintenanceRegistrationsForTest, startMaintenanceScheduler } from "../gateway/maintenance-scheduler.js";
import { __resetPeriodicTasksForTest } from "../infra/periodic-tasks.js";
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
  foldHealthImpl: null as null | ((opts?: { signal?: AbortSignal }) => Promise<{ version?: string }>),
  searchStatusImpl: null as null | ((opts?: { signal?: AbortSignal }) => Promise<{ version?: string }>),
}));

vi.mock("../knowledge/fold-manager.js", () => ({
  foldStatus: () => ({ configured: true }),
  foldHealth: async (opts?: { signal?: AbortSignal }) =>
    sources.foldHealthImpl ? await sources.foldHealthImpl(opts) : { version: sources.foldVersion },
}));
vi.mock("../search/search-indexer.js", () => ({
  getSearchIndexerStatus: async (opts?: { signal?: AbortSignal }) =>
    sources.searchStatusImpl ? await sources.searchStatusImpl(opts) : { version: sources.searchVersion },
}));

// startComponentVersionRefresh left the seam with chunk 23's boot move; the
// proof loads the module by path in the loader's jiti.
type PluginSdkVersions = typeof import("./component-versions.js");

const SLOT = Symbol.for("player-one.platform.component-versions");
type Slot = { foldVersion: string | undefined; searchVersion: string | undefined; unregister: (() => void) | null };

function slot(): Slot {
  return resolveGlobalSingleton<Slot>(SLOT, () => ({
    foldVersion: undefined,
    searchVersion: undefined,
    unregister: null,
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
    pluginGraph = await jiti.import<PluginSdkVersions>(
      join(dirname(fileURLToPath(import.meta.url)), "component-versions.ts"),
    );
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

  // The refresh is a job on the gateway's maintenance scheduler (#13), and the
  // slot holds its registration.
  it("the refresh's job is one per process: a registration held on the slot stops a start from either graph", async () => {
    vi.useFakeTimers();
    __resetMaintenanceRegistrationsForTest();
    const gateway = startMaintenanceScheduler({
      jobs: [],
      acceptRegistrations: true,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    const s = slot();
    const previous = s.unregister;
    const intervals = vi.spyOn(globalThis, "setInterval");
    try {
      // The guard reads the slot, so a sentinel is enough to prove both
      // graphs see it; a real registration from the plugin graph would
      // refresh through its REAL sources.
      s.unregister = () => {};
      startComponentVersionRefresh();
      pluginGraph.startComponentVersionRefresh();
      expect(gateway.snapshot().jobs).toEqual([]);

      // Control: with the slot empty, the runtime graph's start (whose
      // sources are doubled here) registers exactly one job, and no interval.
      s.unregister = null;
      sources.foldVersion = "0.5.60";
      startComponentVersionRefresh();
      expect(gateway.snapshot().jobs.map((job) => [job.name, job.intervalMs])).toEqual([
        ["component-version-check", 5 * 60_000],
      ]);
      expect(gateway.tasks.listTasks().tasks[0]).toMatchObject({ label: "Component version check" });
      expect(intervals).not.toHaveBeenCalled();

      // A first refresh at the scheduler's start, then one every five minutes.
      await vi.advanceTimersByTimeAsync(10);
      expect(getComponentVersions().fold).toBe("0.5.60");
      sources.foldVersion = "0.5.61";
      await vi.advanceTimersByTimeAsync(5 * 60_000 - 1_000);
      expect(getComponentVersions().fold).toBe("0.5.60");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(getComponentVersions().fold).toBe("0.5.61");

      // The start filled the slot with the job's unregister.
      const unregister = slot().unregister;
      expect(unregister).toBeTypeOf("function");
      unregister?.();
      s.unregister = null;
      expect(gateway.snapshot().jobs).toEqual([]);
    } finally {
      intervals.mockRestore();
      s.unregister = previous;
      sources.foldVersion = "0.5.50";
      void gateway.stop({ timeoutMs: 0 });
      __resetMaintenanceRegistrationsForTest();
      __resetPeriodicTasksForTest();
      vi.useRealTimers();
    }
  });

  it("aborts in-flight Fold and search probes promptly when the maintenance scheduler stops", async () => {
    __resetMaintenanceRegistrationsForTest();
    __resetPeriodicTasksForTest();
    const s = slot();
    const previous = s.unregister;
    s.unregister = null;
    const seenSignals: { fold?: AbortSignal; search?: AbortSignal } = {};
    let entered = 0;
    let notifyEntered: (() => void) | undefined;
    const bothEntered = new Promise<void>((resolve) => {
      notifyEntered = resolve;
    });
    const waitForAbort = (signal?: AbortSignal) =>
      new Promise<{ version?: string }>((_, reject) => {
        entered += 1;
        if (entered === 2) {
          notifyEntered?.();
        }
        if (signal?.aborted) {
          reject(new Error("aborted"));
          return;
        }
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });

    sources.foldHealthImpl = (opts) => {
      seenSignals.fold = opts?.signal;
      return waitForAbort(opts?.signal);
    };
    sources.searchStatusImpl = (opts) => {
      seenSignals.search = opts?.signal;
      return waitForAbort(opts?.signal);
    };

    const gateway = startMaintenanceScheduler({
      jobs: [],
      acceptRegistrations: true,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    try {
      startComponentVersionRefresh();
      await bothEntered;
      const stopped = await gateway.stop({ timeoutMs: 500 });
      expect(stopped.timedOut).toBe(false);
      expect(stopped.running).toEqual([]);
      expect(seenSignals.fold?.aborted).toBe(true);
      expect(seenSignals.search?.aborted).toBe(true);
    } finally {
      sources.foldHealthImpl = null;
      sources.searchStatusImpl = null;
      slot().unregister?.();
      s.unregister = previous;
      __resetMaintenanceRegistrationsForTest();
      __resetPeriodicTasksForTest();
    }
  });
});
