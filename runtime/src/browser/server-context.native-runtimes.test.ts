import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  vi.resetModules();
});

import "./server-context.chrome-test-harness.js";
import {
  __testing as agentActivityTesting,
  withAgentBrowserExecution,
  withBrowserAgentCall,
} from "./agent-activity.js";
import * as chromeModule from "./chrome.js";
import type { RunningChrome } from "./chrome.js";
import { createBrowserRouteDispatcher } from "./routes/dispatcher.js";
import type { BrowserServerState } from "./server-context.js";
import { createBrowserRouteContext } from "./server-context.js";
import { registerVisualBrowserBackend, resetVisualBrowserBackendsForTest } from "./visual-browser-registry.js";

vi.mock("./cdp.helpers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./cdp.helpers.js")>()),
  fetchJson: vi.fn(async () => []),
}));

const CDP_URL = "http://127.0.0.1:18800";

function makeBrowserState(): BrowserServerState {
  return {
    // oxlint-disable-next-line typescript/no-explicit-any
    server: null as any,
    port: 0,
    resolved: {
      enabled: true,
      idleFailsafe: { enabled: true, idleMs: 60 * 60 * 1000 },
      controlPort: 18791,
      cdpProtocol: "http",
      cdpHost: "127.0.0.1",
      cdpIsLoopback: true,
      cdpPortRangeStart: 18800,
      cdpPortRangeEnd: 18810,
      evaluateEnabled: false,
      remoteCdpTimeoutMs: 1500,
      remoteCdpHandshakeTimeoutMs: 3000,
      extraArgs: [],
      color: "#FF4500",
      headless: true,
      noSandbox: false,
      attachOnly: false,
      ssrfPolicy: { allowPrivateNetwork: true },
      defaultProfile: "player-one",
      profiles: {
        "player-one": { cdpPort: 18800, color: "#FF4500" },
      },
    },
    profiles: new Map(),
  };
}

function runningChrome(pid: number): RunningChrome {
  return {
    pid,
    exe: { kind: "chromium", path: "/usr/bin/chromium" },
    userDataDir: "/tmp/player-one-test",
    cdpPort: 18800,
    startedAt: Date.now(),
    proc: new EventEmitter() as unknown as ChildProcessWithoutNullStreams,
  };
}

async function launchedHarness(pid = 123) {
  vi.useFakeTimers();
  vi.mocked(chromeModule.isChromeReachable).mockResolvedValue(false);
  vi.mocked(chromeModule.isChromeCdpReady).mockResolvedValue(true);
  vi.mocked(chromeModule.isOwnedChromeByCdp).mockResolvedValue(true);
  const running = runningChrome(pid);
  vi.mocked(chromeModule.launchPlayerOneChrome).mockResolvedValue(running);

  const state = makeBrowserState();
  const ctx = createBrowserRouteContext({ getState: () => state });
  const profile = ctx.forProfile("player-one");
  await profile.ensureBrowserAvailable();
  // From here the launched browser answers its own status probes.
  vi.mocked(chromeModule.isChromeReachable).mockResolvedValue(true);

  const runtime = () => state.profiles.get("player-one");
  return { state, ctx, profile, running, runtime };
}

afterEach(() => {
  resetVisualBrowserBackendsForTest();
  agentActivityTesting.reset();
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("managed browser runtime inventory (#621)", () => {
  it("inventories the running managed browser with its idle reading and activity", async () => {
    const { ctx, running, runtime } = await launchedHarness(123);
    const launchedAtMs = runtime()?.lastUsedAtMs;
    expect(launchedAtMs).toBeTypeOf("number");

    await vi.advanceTimersByTimeAsync(90_000);
    const [entry, ...rest] = ctx.listNativeRuntimes(Date.now());

    expect(rest).toEqual([]);
    expect(entry).toEqual({
      profile: "player-one",
      userDataDir: running.userDataDir,
      pid: 123,
      startedAtMs: running.startedAt,
      lastUsedAtMs: launchedAtMs,
      ageMs: expect.any(Number),
      idleMs: 90_000,
      activeCalls: 0,
      connectionCount: 0,
      visualBackend: false,
    });
  });

  it("lists nothing while no managed browser is running", () => {
    const state = makeBrowserState();
    const ctx = createBrowserRouteContext({ getState: () => state });

    expect(ctx.listNativeRuntimes()).toEqual([]);
  });

  it("refreshes the idle stamp on an operation and never on a status read", async () => {
    const { ctx, profile, runtime } = await launchedHarness(123);
    const stampAfterLaunch = runtime()?.lastUsedAtMs;
    await vi.advanceTimersByTimeAsync(5_000);

    // Status reads: the profile list, the status route and the inventory itself.
    await ctx.listProfiles();
    const dispatcher = createBrowserRouteDispatcher(ctx);
    const status = await dispatcher.dispatch({ method: "GET", path: "/" });
    expect(status.status).toBe(200);
    const profiles = await dispatcher.dispatch({ method: "GET", path: "/profiles" });
    expect(profiles.status).toBe(200);
    ctx.listNativeRuntimes();
    expect(runtime()?.lastUsedAtMs).toBe(stampAfterLaunch);
    expect(ctx.listNativeRuntimes(Date.now())[0]?.idleMs).toBe(5_000);

    // An operation that needs the browser moves the clock.
    await profile.ensureBrowserAvailable();
    expect(runtime()?.lastUsedAtMs).toBeGreaterThan(stampAfterLaunch ?? Number.POSITIVE_INFINITY);
    expect(ctx.listNativeRuntimes(Date.now())[0]?.idleMs).toBe(0);
  });

  it("gives every use a distinct, increasing stamp even within one millisecond", async () => {
    const { profile, runtime } = await launchedHarness(123);
    const first = runtime()?.lastUsedAtMs ?? 0;

    await profile.ensureBrowserAvailable();
    const second = runtime()?.lastUsedAtMs ?? 0;
    await profile.ensureBrowserAvailable();
    const third = runtime()?.lastUsedAtMs ?? 0;

    expect(second).toBeGreaterThan(first);
    expect(third).toBeGreaterThan(second);
  });
});

describe("managed browser idle stop guards (#621)", () => {
  it("stops the inventoried browser when every guard holds and forgets the handle", async () => {
    const { ctx, profile, running, runtime } = await launchedHarness(123);
    const [entry] = ctx.listNativeRuntimes(Date.now());

    await expect(
      profile.stopRunningBrowserIfIdle({
        expectedPid: entry?.pid,
        expectedLastUsedAtMs: entry?.lastUsedAtMs,
        requireInactive: true,
        reason: "idle-failsafe",
      }),
    ).resolves.toEqual({ stopped: true });

    expect(chromeModule.stopPlayerOneChrome).toHaveBeenCalledWith(running);
    expect(runtime()?.running).toBeNull();
    expect(ctx.listNativeRuntimes()).toEqual([]);
  });

  it("declines when no managed browser is running", async () => {
    const state = makeBrowserState();
    const ctx = createBrowserRouteContext({ getState: () => state });

    await expect(ctx.forProfile("player-one").stopRunningBrowserIfIdle()).resolves.toEqual({
      stopped: false,
      skippedReason: "not-running",
    });
    expect(chromeModule.stopPlayerOneChrome).not.toHaveBeenCalled();
  });

  it("declines when the browser was used after it was inventoried", async () => {
    const { ctx, profile } = await launchedHarness(123);
    const [entry] = ctx.listNativeRuntimes(Date.now());
    await profile.ensureBrowserAvailable();

    await expect(
      profile.stopRunningBrowserIfIdle({
        expectedPid: entry?.pid,
        expectedLastUsedAtMs: entry?.lastUsedAtMs,
      }),
    ).resolves.toEqual({ stopped: false, skippedReason: "activity-changed" });
    expect(chromeModule.stopPlayerOneChrome).not.toHaveBeenCalled();
  });

  it("declines when the running browser is not the one inventoried", async () => {
    const { profile } = await launchedHarness(123);

    await expect(profile.stopRunningBrowserIfIdle({ expectedPid: 999 })).resolves.toEqual({
      stopped: false,
      skippedReason: "activity-changed",
    });
    expect(chromeModule.stopPlayerOneChrome).not.toHaveBeenCalled();
  });

  it("declines while a visible browser is attached to the profile", async () => {
    const { profile } = await launchedHarness(123);
    registerVisualBrowserBackend("player-one", {
      mode: "local",
      noVncPort: 6080,
      cdpUrl: CDP_URL,
      downloadDir: "/tmp/player-one-visual-downloads",
      onAutomationAttached: async () => {},
      stop: async () => {},
    });

    await expect(profile.stopRunningBrowserIfIdle()).resolves.toEqual({
      stopped: false,
      skippedReason: "visual-browser",
    });
    expect(chromeModule.stopPlayerOneChrome).not.toHaveBeenCalled();
  });

  it("declines while an agent call is in flight, unless told not to require inactivity", async () => {
    const { profile } = await launchedHarness(123);

    await withAgentBrowserExecution("agent:main:session", async () => {
      await withBrowserAgentCall("player-one", CDP_URL, async () => {
        await expect(profile.stopRunningBrowserIfIdle()).resolves.toEqual({
          stopped: false,
          skippedReason: "active",
        });
        expect(chromeModule.stopPlayerOneChrome).not.toHaveBeenCalled();
        await expect(profile.stopRunningBrowserIfIdle({ requireInactive: false })).resolves.toEqual({ stopped: true });
      });
    });
  });

  it("never stops a chrome-mcp profile through the idle path", async () => {
    const state = makeBrowserState();
    state.resolved.profiles.external = { driver: "existing-session", color: "#123456" };
    const ctx = createBrowserRouteContext({ getState: () => state });

    await expect(ctx.forProfile("external").stopRunningBrowserIfIdle()).resolves.toEqual({
      stopped: false,
      skippedReason: "not-running",
    });
  });
});
