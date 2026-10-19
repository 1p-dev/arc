import { beforeEach, describe, expect, it, vi } from "vitest";

// The component-versions block sits in the CACHEABLE shared system prefix. A
// slot that empties on a health blip and refills on the next good refresh
// rewrites that prefix twice, and Anthropic's tools -> system -> messages
// hierarchy then invalidates every message token behind it. On a long thread
// that is the difference between a cache read and a full rewrite. #631.

const sources = vi.hoisted(() => ({
  foldConfigured: true,
  foldHealth: async (): Promise<unknown> => ({ version: "0.5.50" }),
  searchStatus: async (): Promise<unknown> => ({ version: "0.3.174" }),
}));

vi.mock("../../runtime/src/knowledge/fold-manager.js", () => ({
  foldStatus: () => ({ configured: sources.foldConfigured }),
  foldHealth: () => sources.foldHealth(),
}));

vi.mock("../../runtime/src/search/search-indexer.js", () => ({
  getSearchIndexerStatus: () => sources.searchStatus(),
}));

// The runtime module the plugin-sdk seam re-exports, so the double bites on
// both sides of the module's move into the runtime (plugin-migration chunk 22).
vi.mock("../../runtime/src/platform/build-info.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/platform/build-info.js")>()),
  getPlayerOneBuildInfo: () => ({ version: "0.0.0", commit: "" }),
}));

const {
  buildComponentVersionsSection,
  getComponentVersions,
  registerComponentVersionsRpc,
  startComponentVersionRefresh,
} = await import("../../runtime/src/platform/component-versions.js");
const { resolveGlobalSingleton } = await import("../../runtime/src/shared/global-singleton.js");
const { __resetMaintenanceRegistrationsForTest, startMaintenanceScheduler } =
  await import("../../runtime/src/gateway/maintenance-scheduler.js");
const { __resetPeriodicTasksForTest } = await import("../../runtime/src/infra/periodic-tasks.js");

const SILENT_LOG = { info: () => {}, warn: () => {}, error: () => {} };

/**
 * The refresh is a job on the maintenance scheduler (#13), and its
 * registration is one per process, held on the module's slot. A test that
 * starts the refresh takes the job off again and forgets every maintenance
 * registration, so no later case finds the job, or the guard, still set.
 */
function stopRefreshForTests(): void {
  const slot = resolveGlobalSingleton<{ unregister: (() => void) | null }>(
    Symbol.for("player-one.platform.component-versions"),
    () => ({ unregister: null }),
  );
  slot.unregister?.();
  slot.unregister = null;
  __resetMaintenanceRegistrationsForTest();
  __resetPeriodicTasksForTest();
}

/** Drive one refresh through the RPC, which awaits refreshAllAsync by design. */
async function refresh(): Promise<void> {
  let handler:
    | ((ctx: { respond: (ok: boolean, body: unknown) => void }) => Promise<void>)
    | undefined;
  registerComponentVersionsRpc({
    registerGatewayMethod: (_name: string, fn: typeof handler) => {
      handler = fn;
    },
  } as never);
  await handler?.({ respond: () => {} });
}

describe("component versions cache stability", () => {
  beforeEach(() => {
    sources.foldConfigured = true;
    sources.foldHealth = async () => ({ version: "0.5.50" });
    sources.searchStatus = async () => ({ version: "0.3.174" });
  });

  it("keeps the last good Fold version when a health check throws", async () => {
    await refresh();
    expect(getComponentVersions().fold).toBe("0.5.50");

    sources.foldHealth = async () => {
      throw new Error("econnreset");
    };
    await refresh();

    expect(getComponentVersions().fold).toBe("0.5.50");
  });

  it("keeps the last good Search version when a cold indexer answers without one", async () => {
    await refresh();
    expect(getComponentVersions().search).toBe("0.3.174");

    sources.searchStatus = async () => ({});
    await refresh();

    expect(getComponentVersions().search).toBe("0.3.174");
  });

  it("still adopts a genuinely new version", async () => {
    await refresh();
    sources.foldHealth = async () => ({ version: "0.5.51" });
    await refresh();

    expect(getComponentVersions().fold).toBe("0.5.51");
  });

  it("clears Fold only on the explicit not-configured signal", async () => {
    await refresh();
    expect(getComponentVersions().fold).toBe("0.5.50");

    sources.foldConfigured = false;
    await refresh();

    expect(getComponentVersions().fold).toBeUndefined();
  });
});

// Plugin-migration chunk 22: the block's bytes and the Voice slot, pinned
// before the module moves into the runtime.
describe("the ## Component versions block", () => {
  it("renders one line per known source in Gateway, Fold, Search order, with the v prefix", async () => {
    sources.foldConfigured = true;
    sources.foldHealth = async () => ({ version: "0.5.50" });
    sources.searchStatus = async () => ({ version: "0.3.174" });
    await refresh();
    const versions = getComponentVersions();
    expect(versions.gateway).toBeTruthy();
    expect(buildComponentVersionsSection()).toBe(
      ["## Component versions", `- Gateway: v${versions.gateway}`, "- Fold: v0.5.50", "- Search: v0.3.174"].join("\n"),
    );
  });

  it("omits Fold once it is deconfigured and keeps the others", async () => {
    await refresh();
    sources.foldConfigured = false;
    await refresh();
    const versions = getComponentVersions();
    expect(buildComponentVersionsSection()).toBe(
      ["## Component versions", `- Gateway: v${versions.gateway}`, "- Search: v0.3.174"].join("\n"),
    );
  });

  it("reads the Voice version from the voice domain's tunnel slot, never the retired globalThis key ([BEHAVIOUR] F1)", async () => {
    // The live client has sat on the voice domain's process-wide slot since
    // chunk 12; until chunk 22 the reader still looked at the old globalThis
    // key, so a connected tunnel contributed no line. Now the slot produces
    // the line and the old key is inert (the control).
    const slot = resolveGlobalSingleton<{ client: unknown }>(
      Symbol.for("player-one.voice.tunnel-client"),
      () => ({ client: null }),
    );
    const previous = slot.client;
    slot.client = { status: () => ({ voiceBotVersion: "1.2.3" }) };
    try {
      expect(getComponentVersions().voice).toBe("1.2.3");
      expect(buildComponentVersionsSection()).toContain("\n- Voice: v1.2.3\n- Search: v");

      (globalThis as any).__voiceTunnelClient = { status: () => ({ voiceBotVersion: "9.9.9" }) };
      expect(getComponentVersions().voice).toBe("1.2.3");

      slot.client = null;
      expect(getComponentVersions().voice).toBeUndefined();
      expect(buildComponentVersionsSection()).not.toContain("- Voice:");
    } finally {
      slot.client = previous;
      delete (globalThis as any).__voiceTunnelClient;
    }
  });

  it("resolves the platform version once per process and answers later calls from the slot ([BEHAVIOUR] F4)", async () => {
    const slot = resolveGlobalSingleton<{ platformVersion: string | undefined }>(
      Symbol.for("player-one.platform.component-versions"),
      () => ({ platformVersion: undefined }),
    );
    slot.platformVersion = undefined;
    const first = getComponentVersions().gateway;
    expect(first).toBeTruthy();
    expect(slot.platformVersion).toBe(first);
    // The second call reads the slot, not the disk: a value planted there is
    // what it answers.
    slot.platformVersion = "7.7.7";
    expect(getComponentVersions().gateway).toBe("7.7.7");
    expect(buildComponentVersionsSection()).toContain("- Gateway: v7.7.7");
    slot.platformVersion = undefined;
    expect(getComponentVersions().gateway).toBe(first);
  });

  it("a second boot pass in one process (the plugin's register() runs more than once) is a no-op and never throws", async () => {
    vi.useFakeTimers();
    __resetMaintenanceRegistrationsForTest();
    try {
      const methods: string[] = [];
      const api = { registerGatewayMethod: (name: string) => methods.push(name) } as never;
      // A second registration of the refresh's job would throw here; the next
      // case pins that it is one job. The RPC registration is the plugin api's
      // to dedupe, as it was when the plugin registered it per pass.
      expect(() => {
        startComponentVersionRefresh();
        registerComponentVersionsRpc(api);
        startComponentVersionRefresh();
        registerComponentVersionsRpc(api);
      }).not.toThrow();
      expect(methods).toEqual(["platform.versions", "platform.versions"]);
    } finally {
      stopRefreshForTests();
      vi.useRealTimers();
    }
  });

  // Since b4ba5a9f58 (#13) the refresh owns no timer: the start registers a
  // maintenance job, which waits for the gateway's scheduler and runs on that
  // scheduler's timer. The unregister on the slot is the once-per-process guard.
  it("starting the refresh twice registers one maintenance job, component-version-check, and arms no timer of its own", async () => {
    vi.useFakeTimers();
    __resetMaintenanceRegistrationsForTest();
    let gateway: ReturnType<typeof startMaintenanceScheduler> | undefined;
    try {
      const before = vi.getTimerCount();
      startComponentVersionRefresh();
      startComponentVersionRefresh();
      // No scheduler takes registrations yet, so the job is held and nothing is armed.
      expect(vi.getTimerCount()).toBe(before);

      gateway = startMaintenanceScheduler({ jobs: [], acceptRegistrations: true, log: SILENT_LOG });
      expect(gateway.snapshot().jobs.map((job) => [job.name, job.intervalMs])).toEqual([
        ["component-version-check", 5 * 60_000],
      ]);
      expect(gateway.tasks.listTasks().tasks.map((task) => task.name)).toEqual(["component-version-check"]);

      // A start while the job is on the running scheduler adds nothing either.
      startComponentVersionRefresh();
      expect(gateway.snapshot().jobs.map((job) => job.name)).toEqual(["component-version-check"]);
    } finally {
      await gateway?.stop({ timeoutMs: 0 });
      stopRefreshForTests();
      vi.useRealTimers();
    }
  });
});
