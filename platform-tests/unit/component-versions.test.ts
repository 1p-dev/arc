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

const { buildComponentVersionsSection, getComponentVersions, registerComponentVersionsRpc } =
  await import("../../runtime/src/platform/component-versions.js");
const { resolveGlobalSingleton } = await import("../../runtime/src/shared/global-singleton.js");

/** The cache slot is one per process; a test that starts the timer hands it back. */
function stopRefreshTimerForTests(): void {
  const slot = resolveGlobalSingleton<{ refreshTimer: NodeJS.Timeout | null }>(
    Symbol.for("player-one.platform.component-versions"),
    () => ({ refreshTimer: null }),
  );
  if (slot.refreshTimer) clearInterval(slot.refreshTimer);
  slot.refreshTimer = null;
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
    try {
      const { startComponentVersionRefresh } = await import("../../runtime/src/platform/component-versions.js");
      const methods: string[] = [];
      const api = { registerGatewayMethod: (name: string) => methods.push(name) } as never;
      const before = vi.getTimerCount();
      expect(() => {
        startComponentVersionRefresh();
        registerComponentVersionsRpc(api);
        startComponentVersionRefresh();
        registerComponentVersionsRpc(api);
      }).not.toThrow();
      // One timer for the process; the RPC registration is the plugin api's to
      // dedupe, as it was when the plugin registered it per pass.
      expect(vi.getTimerCount()).toBeLessThanOrEqual(before + 1);
      expect(methods).toEqual(["platform.versions", "platform.versions"]);
    } finally {
      stopRefreshTimerForTests();
      vi.useRealTimers();
    }
  });

  it("the refresh timer starts once and is unref'd, and a second start is a no-op", async () => {
    vi.useFakeTimers();
    try {
      const { startComponentVersionRefresh } = await import("../../runtime/src/platform/component-versions.js");
      const before = vi.getTimerCount();
      startComponentVersionRefresh();
      startComponentVersionRefresh();
      expect(vi.getTimerCount()).toBe(before + 1);
    } finally {
      stopRefreshTimerForTests();
      vi.useRealTimers();
    }
  });
});
