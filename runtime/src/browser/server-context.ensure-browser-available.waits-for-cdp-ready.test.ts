import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  vi.resetModules();
});

import "./server-context.chrome-test-harness.js";
import { PROFILE_ATTACH_RETRY_TIMEOUT_MS, PROFILE_HTTP_REACHABILITY_TIMEOUT_MS } from "./cdp-timeouts.js";
import * as chromeModule from "./chrome.js";
import type { RunningChrome } from "./chrome.js";
import type { BrowserServerState } from "./server-context.js";
import { createBrowserRouteContext } from "./server-context.js";
import { registerVisualBrowserBackend, resetVisualBrowserBackendsForTest } from "./visual-browser-registry.js";

const visualBackend = {
  mode: "local" as const,
  noVncPort: 6080,
  cdpUrl: "http://127.0.0.1:18800",
  downloadDir: "/tmp/player-one-visual-downloads",
  onAutomationAttached: async () => {},
  stop: async () => {},
};

function makeBrowserState(): BrowserServerState {
  return {
    // oxlint-disable-next-line typescript/no-explicit-any
    server: null as any,
    port: 0,
    resolved: {
      enabled: true,
      idleFailsafe: { enabled: true, idleMs: 6 * 60 * 60 * 1000 },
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

function mockLaunchedChrome(
  launchPlayerOneChrome: { mockResolvedValue: (value: RunningChrome) => unknown },
  pid: number,
) {
  const proc = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
  launchPlayerOneChrome.mockResolvedValue({
    pid,
    exe: { kind: "chromium", path: "/usr/bin/chromium" },
    userDataDir: "/tmp/player-one-test",
    cdpPort: 18800,
    startedAt: Date.now(),
    proc,
  });
}

function setupEnsureBrowserAvailableHarness() {
  vi.useFakeTimers();

  const launchPlayerOneChrome = vi.mocked(chromeModule.launchPlayerOneChrome);
  const stopPlayerOneChrome = vi.mocked(chromeModule.stopPlayerOneChrome);
  const stopUntrackedPlayerOneChrome = vi.mocked(chromeModule.stopUntrackedPlayerOneChrome);
  const isChromeReachable = vi.mocked(chromeModule.isChromeReachable);
  const isChromeCdpReady = vi.mocked(chromeModule.isChromeCdpReady);
  const isOwnedChromeByCdp = vi.mocked(chromeModule.isOwnedChromeByCdp);
  isChromeReachable.mockResolvedValue(false);
  isOwnedChromeByCdp.mockResolvedValue(true);

  const state = makeBrowserState();
  const ctx = createBrowserRouteContext({ getState: () => state });
  const profile = ctx.forProfile("player-one");

  return {
    launchPlayerOneChrome,
    stopPlayerOneChrome,
    stopUntrackedPlayerOneChrome,
    isChromeCdpReady,
    isOwnedChromeByCdp,
    profile,
    state,
  };
}

afterEach(() => {
  resetVisualBrowserBackendsForTest();
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("browser server-context ensureBrowserAvailable", () => {
  it("waits for CDP readiness after launching to avoid follow-up PortInUseError races (#21149)", async () => {
    const { launchPlayerOneChrome, stopPlayerOneChrome, isChromeCdpReady, profile } =
      setupEnsureBrowserAvailableHarness();
    isChromeCdpReady.mockResolvedValueOnce(false).mockResolvedValue(true);
    mockLaunchedChrome(launchPlayerOneChrome, 123);

    const promise = profile.ensureBrowserAvailable();
    await vi.advanceTimersByTimeAsync(100);
    await expect(promise).resolves.toBeUndefined();

    expect(launchPlayerOneChrome).toHaveBeenCalledTimes(1);
    expect(isChromeCdpReady).toHaveBeenCalled();
    expect(stopPlayerOneChrome).not.toHaveBeenCalled();
  });

  it("waits for a stop under way, though the browser still answers, and then launches", async () => {
    const { launchPlayerOneChrome, stopPlayerOneChrome, isChromeCdpReady, profile, state } =
      setupEnsureBrowserAvailableHarness();
    isChromeCdpReady.mockResolvedValue(true);
    mockLaunchedChrome(launchPlayerOneChrome, 123);
    await profile.ensureBrowserAvailable();

    vi.mocked(chromeModule.isChromeReachable).mockResolvedValue(true);
    let finishStop!: () => void;
    stopPlayerOneChrome.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishStop = resolve;
        }),
    );
    // Two requests build two profile contexts, exactly as two tool calls do.
    const ctx = createBrowserRouteContext({ getState: () => state });
    const stopping = ctx.forProfile("player-one").stopRunningBrowser();
    let ensured = false;
    const ensuring = ctx
      .forProfile("player-one")
      .ensureBrowserAvailable()
      .then(() => {
        ensured = true;
      });
    await vi.advanceTimersByTimeAsync(10);
    expect(stopPlayerOneChrome).toHaveBeenCalledTimes(1);
    expect(ensured).toBe(false);

    vi.mocked(chromeModule.isChromeReachable).mockResolvedValue(false);
    mockLaunchedChrome(launchPlayerOneChrome, 456);
    finishStop();
    await expect(stopping).resolves.toEqual({ stopped: true });
    await ensuring;
    expect(launchPlayerOneChrome).toHaveBeenCalledTimes(2);
    expect(state.profiles.get("player-one")?.running?.pid).toBe(456);
  });

  it("launches one browser when two callers ensure the same profile at once (#847)", async () => {
    const { launchPlayerOneChrome, isChromeCdpReady, state } = setupEnsureBrowserAvailableHarness();
    let browserUp = false;
    vi.mocked(chromeModule.isChromeReachable).mockImplementation(async () => browserUp);
    isChromeCdpReady.mockImplementation(async () => browserUp);
    const pendingLaunches: Array<(running: RunningChrome) => void> = [];
    launchPlayerOneChrome.mockImplementation(
      () =>
        new Promise<RunningChrome>((resolve) => {
          pendingLaunches.push(resolve);
        }),
    );
    // Two requests build two profile contexts, exactly as two tool calls do.
    const ctx = createBrowserRouteContext({ getState: () => state });
    const first = ctx.forProfile("player-one").ensureBrowserAvailable();
    const second = ctx.forProfile("player-one").ensureBrowserAvailable();
    for (let i = 0; i < 50; i += 1) {
      await Promise.resolve();
    }

    browserUp = true;
    for (const [index, finish] of pendingLaunches.entries()) {
      finish({
        pid: 700 + index,
        exe: { kind: "chromium", path: "/usr/bin/chromium" },
        userDataDir: "/tmp/player-one-test",
        cdpPort: 18800,
        startedAt: Date.now(),
        proc: new EventEmitter() as unknown as ChildProcessWithoutNullStreams,
      });
    }
    await Promise.all([first, second]);

    expect(launchPlayerOneChrome).toHaveBeenCalledTimes(1);
    expect(state.profiles.get("player-one")?.running?.pid).toBe(700);
  });

  it("stops launched chrome when CDP readiness never arrives", async () => {
    const { launchPlayerOneChrome, stopPlayerOneChrome, isChromeCdpReady, profile } =
      setupEnsureBrowserAvailableHarness();
    isChromeCdpReady.mockResolvedValue(false);
    mockLaunchedChrome(launchPlayerOneChrome, 321);

    const promise = profile.ensureBrowserAvailable();
    const rejected = expect(promise).rejects.toThrow("not reachable after start");
    await vi.advanceTimersByTimeAsync(8100);
    await rejected;

    expect(launchPlayerOneChrome).toHaveBeenCalledTimes(1);
    expect(stopPlayerOneChrome).toHaveBeenCalledTimes(1);
  });

  it("reaps a retained Chromium process group before relaunching after its root exits", async () => {
    const { launchPlayerOneChrome, stopPlayerOneChrome, isChromeCdpReady, profile } =
      setupEnsureBrowserAvailableHarness();
    isChromeCdpReady.mockResolvedValue(true);
    const firstProc = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
    const first: RunningChrome = {
      pid: 123,
      exe: { kind: "chromium", path: "/usr/bin/chromium" },
      userDataDir: "/tmp/player-one-test",
      cdpPort: 18800,
      startedAt: Date.now(),
      proc: firstProc,
    };
    const replacement: RunningChrome = {
      ...first,
      pid: 456,
      proc: new EventEmitter() as unknown as ChildProcessWithoutNullStreams,
    };
    launchPlayerOneChrome.mockResolvedValueOnce(first).mockResolvedValueOnce(replacement);

    await profile.ensureBrowserAvailable();
    firstProc.emit("exit");
    await profile.ensureBrowserAvailable();

    expect(stopPlayerOneChrome).toHaveBeenCalledWith(first);
    expect(launchPlayerOneChrome).toHaveBeenCalledTimes(2);
  });

  it("never replaces an unreachable visible browser with the configured headless browser", async () => {
    const { launchPlayerOneChrome, profile } = setupEnsureBrowserAvailableHarness();
    registerVisualBrowserBackend("player-one", visualBackend);

    const rejected = expect(profile.ensureBrowserAvailable()).rejects.toThrow(
      'Visible browser for profile "player-one" is not reachable',
    );
    await vi.advanceTimersByTimeAsync(PROFILE_ATTACH_RETRY_TIMEOUT_MS);

    await rejected;
    expect(launchPlayerOneChrome).not.toHaveBeenCalled();
  });

  it("reaps a retained automation browser before refusing a headless visual fallback", async () => {
    const { launchPlayerOneChrome, stopPlayerOneChrome, isChromeCdpReady, profile } =
      setupEnsureBrowserAvailableHarness();
    isChromeCdpReady.mockResolvedValue(true);
    mockLaunchedChrome(launchPlayerOneChrome, 123);
    await profile.ensureBrowserAvailable();
    registerVisualBrowserBackend("player-one", visualBackend);
    vi.mocked(chromeModule.isChromeReachable).mockResolvedValue(true);
    isChromeCdpReady.mockResolvedValue(false);

    const rejected = expect(profile.ensureBrowserAvailable()).rejects.toThrow(
      'Visible browser for profile "player-one" is not reachable',
    );
    await vi.advanceTimersByTimeAsync(PROFILE_ATTACH_RETRY_TIMEOUT_MS);

    await rejected;
    expect(stopPlayerOneChrome).toHaveBeenCalledWith(expect.objectContaining({ pid: 123 }));
    expect(launchPlayerOneChrome).toHaveBeenCalledOnce();
  });

  it("stops a coexisting automation browser when the visual backend is stopped", async () => {
    const { launchPlayerOneChrome, stopPlayerOneChrome, isChromeCdpReady, profile } =
      setupEnsureBrowserAvailableHarness();
    isChromeCdpReady.mockResolvedValue(true);
    mockLaunchedChrome(launchPlayerOneChrome, 123);
    await profile.ensureBrowserAvailable();
    registerVisualBrowserBackend("player-one", visualBackend);

    await expect(profile.stopRunningBrowser()).resolves.toEqual({ stopped: true });

    expect(stopPlayerOneChrome).toHaveBeenCalledWith(expect.objectContaining({ pid: 123 }));
  });

  it("relaunches a browser whose settings changed and records why (#853)", async () => {
    const { launchPlayerOneChrome, stopPlayerOneChrome, isChromeCdpReady, profile, state } =
      setupEnsureBrowserAvailableHarness();
    isChromeCdpReady.mockResolvedValue(true);
    mockLaunchedChrome(launchPlayerOneChrome, 123);
    await profile.ensureBrowserAvailable();
    const runtime = state.profiles.get("player-one");
    runtime!.reconcile = {
      previousProfile: runtime!.profile,
      reason: "profile invariants changed: headless",
    };
    mockLaunchedChrome(launchPlayerOneChrome, 456);

    await profile.ensureBrowserAvailable();

    expect(stopPlayerOneChrome).toHaveBeenCalledWith(expect.objectContaining({ pid: 123 }));
    expect(launchPlayerOneChrome).toHaveBeenCalledTimes(2);
    expect(runtime?.running?.pid).toBe(456);
    expect(runtime?.lastReplacedRunning).toEqual({
      atMs: expect.any(Number),
      pid: 123,
      reason: "profile invariants changed: headless",
      cause: "settings-changed",
    });
  });

  it("retains browser ownership and reconciliation state when cleanup fails", async () => {
    const { launchPlayerOneChrome, stopPlayerOneChrome, isChromeCdpReady, profile, state } =
      setupEnsureBrowserAvailableHarness();
    isChromeCdpReady.mockResolvedValue(true);
    mockLaunchedChrome(launchPlayerOneChrome, 123);
    await profile.ensureBrowserAvailable();

    const runtime = state.profiles.get("player-one");
    expect(runtime?.running?.pid).toBe(123);
    runtime!.reconcile = {
      previousProfile: runtime!.profile,
      reason: "test profile change",
    };
    stopPlayerOneChrome.mockRejectedValueOnce(new Error("browser tree is still alive"));

    await expect(profile.ensureBrowserAvailable()).rejects.toThrow("browser tree is still alive");
    expect(runtime?.running?.pid).toBe(123);
    expect(runtime?.reconcile?.reason).toBe("test profile change");
  });

  it("retains browser ownership when root-exit cleanup fails", async () => {
    const { launchPlayerOneChrome, stopPlayerOneChrome, isChromeCdpReady, profile, state } =
      setupEnsureBrowserAvailableHarness();
    isChromeCdpReady.mockResolvedValue(true);
    const proc = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
    const running: RunningChrome = {
      pid: 123,
      exe: { kind: "chromium", path: "/usr/bin/chromium" },
      userDataDir: "/tmp/player-one-test",
      cdpPort: 18800,
      startedAt: Date.now(),
      proc,
    };
    launchPlayerOneChrome.mockResolvedValue(running);
    await profile.ensureBrowserAvailable();
    stopPlayerOneChrome.mockRejectedValueOnce(new Error("browser tree is still alive"));

    proc.emit("exit");
    await Promise.resolve();
    await Promise.resolve();

    expect(stopPlayerOneChrome).toHaveBeenCalledWith(running);
    expect(state.profiles.get("player-one")?.running).toBe(running);
  });

  it("reuses a pre-existing loopback browser after an initial short probe miss", async () => {
    const { launchPlayerOneChrome, stopPlayerOneChrome, isChromeCdpReady, profile } =
      setupEnsureBrowserAvailableHarness();
    const isChromeReachable = vi.mocked(chromeModule.isChromeReachable);

    isChromeReachable.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    isChromeCdpReady.mockResolvedValueOnce(true);

    await expect(profile.ensureBrowserAvailable()).resolves.toBeUndefined();

    expect(isChromeReachable).toHaveBeenNthCalledWith(
      1,
      "http://127.0.0.1:18800",
      PROFILE_HTTP_REACHABILITY_TIMEOUT_MS,
      {
        allowPrivateNetwork: true,
      },
    );
    expect(isChromeReachable).toHaveBeenNthCalledWith(2, "http://127.0.0.1:18800", PROFILE_ATTACH_RETRY_TIMEOUT_MS, {
      allowPrivateNetwork: true,
    });
    expect(launchPlayerOneChrome).not.toHaveBeenCalled();
    expect(stopPlayerOneChrome).not.toHaveBeenCalled();
  });

  it("refuses a reachable loopback browser that uses another profile directory", async () => {
    const { launchPlayerOneChrome, isChromeCdpReady, isOwnedChromeByCdp, profile } =
      setupEnsureBrowserAvailableHarness();
    const isChromeReachable = vi.mocked(chromeModule.isChromeReachable);

    isChromeReachable.mockResolvedValue(true);
    isChromeCdpReady.mockResolvedValue(true);
    isOwnedChromeByCdp.mockResolvedValue(false);

    await expect(profile.ensureBrowserAvailable()).rejects.toThrow("not using Arc's managed profile directory");

    expect(launchPlayerOneChrome).not.toHaveBeenCalled();
  });

  it("stops a reachable local managed browser after its child handle was lost", async () => {
    const { profile, stopUntrackedPlayerOneChrome } = setupEnsureBrowserAvailableHarness();
    stopUntrackedPlayerOneChrome.mockResolvedValue(true);

    await expect(profile.stopRunningBrowser()).resolves.toEqual({ stopped: true });

    expect(stopUntrackedPlayerOneChrome).toHaveBeenCalledWith(
      expect.objectContaining({ ssrfPolicy: { allowPrivateNetwork: true } }),
      expect.objectContaining({
        name: "player-one",
        driver: "player-one",
        attachOnly: false,
        cdpIsLoopback: true,
      }),
    );
  });
});
