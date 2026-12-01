import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __testing as runtimeTesting,
  readBrowserResourceDiagnosticsWithRuntime,
} from "./resource-diagnostics-runtime.js";
import { __testing as browserResourceTesting } from "./resource-diagnostics.js";
import { listBrowserProfileStatuses, type BrowserServerState, type ProfileStatus } from "./server-context.js";

const mocks = vi.hoisted(() => ({
  isChromeReachable: vi.fn(async () => false),
}));

vi.mock("./chrome.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chrome.js")>()),
  isChromeReachable: mocks.isChromeReachable,
}));

function makeState(profileNames: string[]): BrowserServerState {
  const profiles: BrowserServerState["resolved"]["profiles"] = {};
  profileNames.forEach((name, idx) => {
    profiles[name] = {
      cdpPort: 18800 + idx,
      color: "#ff4500",
      driver: "player-one",
    };
  });
  return {
    port: 18791,
    resolved: {
      enabled: true,
      evaluateEnabled: true,
      controlPort: 18791,
      cdpProtocol: "http",
      cdpHost: "127.0.0.1",
      cdpIsLoopback: true,
      remoteCdpTimeoutMs: 1500,
      remoteCdpHandshakeTimeoutMs: 3000,
      color: "#ff4500",
      headless: true,
      noSandbox: false,
      attachOnly: false,
      defaultProfile: profileNames[0] ?? "player-one",
      profiles,
      ssrfPolicy: { dangerouslyAllowPrivateNetwork: true },
      extraArgs: [],
    } as unknown as BrowserServerState["resolved"],
    profiles: new Map(),
  };
}

function profileStatus(overrides: Partial<ProfileStatus> = {}): ProfileStatus {
  return {
    name: "player-one",
    transport: "cdp",
    cdpPort: 18800,
    cdpUrl: "http://127.0.0.1:18800",
    color: "#ff4500",
    driver: "player-one",
    running: true,
    tabCount: 2,
    isDefault: true,
    isRemote: false,
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  mocks.isChromeReachable.mockReset().mockResolvedValue(false);
  runtimeTesting.setProfileStatusReaderForTest(null);
  runtimeTesting.setNativeRuntimeReaderForTest(null);
  browserResourceTesting.setDepsForTest(null);
});

describe("browser resource diagnostics avoids stopped-profile probes and 15 s cache misses", () => {
  it("skips probing stopped CDP profiles when probeStopped is false", async () => {
    const state = makeState(["p1", "p2", "p3", "p4", "p5"]);
    const statuses = await listBrowserProfileStatuses({ getState: () => state }, { probeStopped: false });

    expect(statuses).toHaveLength(5);
    expect(statuses.every((s) => s.running === false && s.tabCount === null)).toBe(true);
    expect(mocks.isChromeReachable).not.toHaveBeenCalled();
  });

  it("probes stopped profiles concurrently when probeStopped is true", async () => {
    const state = makeState(["p1", "p2", "p3", "p4"]);
    let active = 0;
    let maxActive = 0;
    mocks.isChromeReachable.mockImplementation(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 25));
      active -= 1;
      return false;
    });

    const statuses = await listBrowserProfileStatuses({ getState: () => state }, { probeStopped: true });
    expect(statuses.map((s) => s.name)).toEqual(["p1", "p2", "p3", "p4"]);
    expect(mocks.isChromeReachable).toHaveBeenCalledTimes(4);
    expect(maxActive).toBeGreaterThanOrEqual(4);
  });

  it("serves 15 s resource status polls from the 60 s cache instead of missing every poll", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    browserResourceTesting.setDepsForTest({
      listChromeMcpSessions: (() => []) as never,
      listRecentBrowserSessionReleases: (() => []) as never,
      loadConfig: (() => ({ browser: {} })) as never,
      readBrowserProcessTable: (() => []) as never,
    });
    const reader = vi.fn(async () => [profileStatus()]);
    runtimeTesting.setProfileStatusReaderForTest(reader);

    await readBrowserResourceDiagnosticsWithRuntime(100_000);
    vi.advanceTimersByTime(15_000);
    await readBrowserResourceDiagnosticsWithRuntime(115_000);
    vi.advanceTimersByTime(15_000);
    await readBrowserResourceDiagnosticsWithRuntime(130_000);
    vi.advanceTimersByTime(15_000);
    await readBrowserResourceDiagnosticsWithRuntime(145_000);

    // 45 s elapsed across 4 polls: under the old 5 s TTL this made 4 calls; under 60 s it makes 1.
    expect(reader).toHaveBeenCalledTimes(1);

    // Past 60 s it refreshes once.
    vi.advanceTimersByTime(20_000);
    await readBrowserResourceDiagnosticsWithRuntime(165_000);
    expect(reader).toHaveBeenCalledTimes(2);
  });
});
