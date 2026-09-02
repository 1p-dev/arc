import { beforeEach, describe, expect, it, vi } from "vitest";

const lifecycleMocks = vi.hoisted(() => ({
  ensureExtensionRelayForProfiles: vi.fn(async () => {}),
  reapUntrackedBrowserProfiles: vi.fn(async () => {}),
  stopKnownBrowserProfiles: vi.fn(async () => {}),
}));
const sweeperMocks = vi.hoisted(() => ({
  startChromeMcpSweeper: vi.fn(),
  stop: vi.fn(async () => {}),
}));
const chromeMcpMocks = vi.hoisted(() => ({
  resumeChromeMcpSessions: vi.fn(),
  stopAllChromeMcpSessions: vi.fn(async () => {}),
}));
const configRefreshMocks = vi.hoisted(() => ({
  refreshResolvedBrowserConfigFromDisk: vi.fn(),
  resolveBrowserProfileWithHotReload: vi.fn(() => null),
}));

vi.mock("./server-lifecycle.js", () => lifecycleMocks);
vi.mock("./chrome-mcp-sweeper.js", () => ({
  startChromeMcpSweeper: sweeperMocks.startChromeMcpSweeper,
}));
vi.mock("./chrome-mcp.js", () => chromeMcpMocks);
vi.mock("./pw-ai-state.js", () => ({ isPwAiLoaded: vi.fn(() => false) }));
vi.mock("./resolved-config-refresh.js", () => configRefreshMocks);

let createBrowserRuntimeState: typeof import("./runtime-lifecycle.js").createBrowserRuntimeState;
let stopBrowserRuntime: typeof import("./runtime-lifecycle.js").stopBrowserRuntime;

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  sweeperMocks.startChromeMcpSweeper.mockReturnValue({
    stop: sweeperMocks.stop,
    sweepNow: vi.fn(async () => ({ reapedPids: [], releases: [] })),
  });
  ({ createBrowserRuntimeState, stopBrowserRuntime } = await import("./runtime-lifecycle.js"));
});

describe("createBrowserRuntimeState", () => {
  it("reaps proved orphaned managed browsers before accepting requests", async () => {
    const resolved = { profiles: {} } as never;
    const onWarn = vi.fn();

    const state = await createBrowserRuntimeState({ resolved, port: 18791, onWarn });

    expect(lifecycleMocks.reapUntrackedBrowserProfiles).toHaveBeenCalledWith({
      resolved,
      onWarn,
    });
    expect(state.resolved).toBe(resolved);
    expect(chromeMcpMocks.resumeChromeMcpSessions).toHaveBeenCalledOnce();
    expect(sweeperMocks.startChromeMcpSweeper).toHaveBeenCalledWith(
      expect.objectContaining({ resolved, onWarn }),
    );
    expect(lifecycleMocks.reapUntrackedBrowserProfiles.mock.invocationCallOrder[0]).toBeLessThan(
      chromeMcpMocks.resumeChromeMcpSessions.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER,
    );
    expect(chromeMcpMocks.resumeChromeMcpSessions.mock.invocationCallOrder[0]).toBeLessThan(
      sweeperMocks.startChromeMcpSweeper.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER,
    );
  });

  it("hands the sweeper the managed browsers and the live config (#621)", async () => {
    const resolved = { profiles: {} } as never;
    const onWarn = vi.fn();

    const state = await createBrowserRuntimeState({ resolved, port: 18791, onWarn });

    const params = sweeperMocks.startChromeMcpSweeper.mock.calls[0]?.[0] as {
      getResolved: () => unknown;
      nativeRuntimes: {
        listRuntimes: (nowMs: number) => unknown[];
        stopRuntime: (profile: string, options: object) => Promise<unknown>;
      };
    };
    // The live config: the same refresh the routes use, then the state's copy.
    const swapped = { profiles: {} } as never;
    configRefreshMocks.refreshResolvedBrowserConfigFromDisk.mockImplementation(() => {
      state.resolved = swapped;
    });
    expect(params.getResolved()).toBe(swapped);
    expect(configRefreshMocks.refreshResolvedBrowserConfigFromDisk).toHaveBeenCalledWith({
      current: state,
      refreshConfigFromDisk: true,
      mode: "cached",
    });
    // The managed browsers come from this state, and a stop resolves its profile
    // through the route context so it gets the same guards as an explicit stop.
    expect(params.nativeRuntimes.listRuntimes(Date.now())).toEqual([]);
    await expect(params.nativeRuntimes.stopRuntime("missing", {})).rejects.toThrow(
      'Profile "missing" not found',
    );
  });

  it("keeps exactly one sweeper when runtime state is rebuilt", async () => {
    const resolved = { profiles: {} } as never;
    const onWarn = vi.fn();

    await createBrowserRuntimeState({ resolved, port: 18791, onWarn });
    await createBrowserRuntimeState({ resolved, port: 18791, onWarn });

    expect(sweeperMocks.startChromeMcpSweeper).toHaveBeenCalledTimes(2);
    expect(sweeperMocks.stop).toHaveBeenCalledTimes(1);
    expect(sweeperMocks.stop.mock.invocationCallOrder[0]).toBeLessThan(
      lifecycleMocks.ensureExtensionRelayForProfiles.mock.invocationCallOrder[1] ??
        Number.MAX_SAFE_INTEGER,
    );
  });

  it("continues rebuilding when the previous sweeper stop fails", async () => {
    const resolved = { profiles: {} } as never;
    const onWarn = vi.fn();

    await createBrowserRuntimeState({ resolved, port: 18791, onWarn });
    sweeperMocks.stop.mockRejectedValueOnce(new Error("timer stop failed"));
    await createBrowserRuntimeState({ resolved, port: 18791, onWarn });

    expect(sweeperMocks.startChromeMcpSweeper).toHaveBeenCalledTimes(2);
    expect(onWarn).toHaveBeenCalledWith(
      expect.stringContaining("process lifecycle sweep could not stop"),
    );
  });
});

describe("stopBrowserRuntime", () => {
  it("stops the sweeper before Chrome MCP and configured profile shutdown", async () => {
    const resolved = { profiles: {} } as never;
    const onWarn = vi.fn();
    const state = await createBrowserRuntimeState({ resolved, port: 18791, onWarn });

    await stopBrowserRuntime({
      current: state,
      getState: () => state,
      clearState: vi.fn(),
      onWarn,
    });

    expect(sweeperMocks.stop).toHaveBeenCalledOnce();
    expect(chromeMcpMocks.stopAllChromeMcpSessions).toHaveBeenCalledWith({ preventNew: true });
    expect(lifecycleMocks.stopKnownBrowserProfiles).toHaveBeenCalledOnce();
    expect(sweeperMocks.stop.mock.invocationCallOrder[0]).toBeLessThan(
      chromeMcpMocks.stopAllChromeMcpSessions.mock.invocationCallOrder[0] ??
        Number.MAX_SAFE_INTEGER,
    );
    expect(chromeMcpMocks.stopAllChromeMcpSessions.mock.invocationCallOrder[0]).toBeLessThan(
      lifecycleMocks.stopKnownBrowserProfiles.mock.invocationCallOrder[0] ??
        Number.MAX_SAFE_INTEGER,
    );
  });

  it("stops Chrome MCP sessions even when runtime state is absent", async () => {
    const onWarn = vi.fn();

    await stopBrowserRuntime({
      current: null,
      getState: () => null,
      clearState: vi.fn(),
      onWarn,
    });

    expect(chromeMcpMocks.stopAllChromeMcpSessions).toHaveBeenCalledOnce();
    expect(lifecycleMocks.stopKnownBrowserProfiles).not.toHaveBeenCalled();
  });

  it("continues Chrome MCP shutdown when the sweeper stop fails", async () => {
    const resolved = { profiles: {} } as never;
    const onWarn = vi.fn();
    const state = await createBrowserRuntimeState({ resolved, port: 18791, onWarn });
    sweeperMocks.stop.mockRejectedValueOnce(new Error("timer stop failed"));

    await stopBrowserRuntime({
      current: state,
      getState: () => state,
      clearState: vi.fn(),
      onWarn,
    });

    expect(chromeMcpMocks.stopAllChromeMcpSessions).toHaveBeenCalledOnce();
    expect(lifecycleMocks.stopKnownBrowserProfiles).toHaveBeenCalledOnce();
    expect(onWarn).toHaveBeenCalledWith(
      expect.stringContaining("process lifecycle sweep could not stop"),
    );
  });
});
