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
  downloadDir: "/tmp/easy-visual-downloads",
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
      defaultProfile: "openclaw",
      profiles: {
        openclaw: { cdpPort: 18800, color: "#FF4500" },
      },
    },
    profiles: new Map(),
  };
}

function mockLaunchedChrome(launchEasyChrome: { mockResolvedValue: (value: RunningChrome) => unknown }, pid: number) {
  const proc = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
  launchEasyChrome.mockResolvedValue({
    pid,
    exe: { kind: "chromium", path: "/usr/bin/chromium" },
    userDataDir: "/tmp/openclaw-test",
    cdpPort: 18800,
    startedAt: Date.now(),
    proc,
  });
}

function setupEnsureBrowserAvailableHarness() {
  vi.useFakeTimers();

  const launchEasyChrome = vi.mocked(chromeModule.launchEasyChrome);
  const stopEasyChrome = vi.mocked(chromeModule.stopEasyChrome);
  const stopUntrackedEasyChrome = vi.mocked(chromeModule.stopUntrackedEasyChrome);
  const isChromeReachable = vi.mocked(chromeModule.isChromeReachable);
  const isChromeCdpReady = vi.mocked(chromeModule.isChromeCdpReady);
  const isOwnedChromeByCdp = vi.mocked(chromeModule.isOwnedChromeByCdp);
  isChromeReachable.mockResolvedValue(false);
  isOwnedChromeByCdp.mockResolvedValue(true);

  const state = makeBrowserState();
  const ctx = createBrowserRouteContext({ getState: () => state });
  const profile = ctx.forProfile("openclaw");

  return {
    launchEasyChrome,
    stopEasyChrome,
    stopUntrackedEasyChrome,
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
    const { launchEasyChrome, stopEasyChrome, isChromeCdpReady, profile } = setupEnsureBrowserAvailableHarness();
    isChromeCdpReady.mockResolvedValueOnce(false).mockResolvedValue(true);
    mockLaunchedChrome(launchEasyChrome, 123);

    const promise = profile.ensureBrowserAvailable();
    await vi.advanceTimersByTimeAsync(100);
    await expect(promise).resolves.toBeUndefined();

    expect(launchEasyChrome).toHaveBeenCalledTimes(1);
    expect(isChromeCdpReady).toHaveBeenCalled();
    expect(stopEasyChrome).not.toHaveBeenCalled();
  });

  it("launches one browser when two callers ensure the same profile at once (#847)", async () => {
    const { launchEasyChrome, isChromeCdpReady, state } = setupEnsureBrowserAvailableHarness();
    let browserUp = false;
    vi.mocked(chromeModule.isChromeReachable).mockImplementation(async () => browserUp);
    isChromeCdpReady.mockImplementation(async () => browserUp);
    const pendingLaunches: Array<(running: RunningChrome) => void> = [];
    launchEasyChrome.mockImplementation(
      () =>
        new Promise<RunningChrome>((resolve) => {
          pendingLaunches.push(resolve);
        }),
    );
    // Two requests build two profile contexts, exactly as two tool calls do.
    const ctx = createBrowserRouteContext({ getState: () => state });
    const first = ctx.forProfile("openclaw").ensureBrowserAvailable();
    const second = ctx.forProfile("openclaw").ensureBrowserAvailable();
    for (let i = 0; i < 50; i += 1) {
      await Promise.resolve();
    }

    browserUp = true;
    for (const [index, finish] of pendingLaunches.entries()) {
      finish({
        pid: 700 + index,
        exe: { kind: "chromium", path: "/usr/bin/chromium" },
        userDataDir: "/tmp/openclaw-test",
        cdpPort: 18800,
        startedAt: Date.now(),
        proc: new EventEmitter() as unknown as ChildProcessWithoutNullStreams,
      });
    }
    await Promise.all([first, second]);

    expect(launchEasyChrome).toHaveBeenCalledTimes(1);
    expect(state.profiles.get("openclaw")?.running?.pid).toBe(700);
  });

  it("stops launched chrome when CDP readiness never arrives", async () => {
    const { launchEasyChrome, stopEasyChrome, isChromeCdpReady, profile } = setupEnsureBrowserAvailableHarness();
    isChromeCdpReady.mockResolvedValue(false);
    mockLaunchedChrome(launchEasyChrome, 321);

    const promise = profile.ensureBrowserAvailable();
    const rejected = expect(promise).rejects.toThrow("not reachable after start");
    await vi.advanceTimersByTimeAsync(8100);
    await rejected;

    expect(launchEasyChrome).toHaveBeenCalledTimes(1);
    expect(stopEasyChrome).toHaveBeenCalledTimes(1);
  });

  it("reaps a retained Chromium process group before relaunching after its root exits", async () => {
    const { launchEasyChrome, stopEasyChrome, isChromeCdpReady, profile } = setupEnsureBrowserAvailableHarness();
    isChromeCdpReady.mockResolvedValue(true);
    const firstProc = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
    const first: RunningChrome = {
      pid: 123,
      exe: { kind: "chromium", path: "/usr/bin/chromium" },
      userDataDir: "/tmp/openclaw-test",
      cdpPort: 18800,
      startedAt: Date.now(),
      proc: firstProc,
    };
    const replacement: RunningChrome = {
      ...first,
      pid: 456,
      proc: new EventEmitter() as unknown as ChildProcessWithoutNullStreams,
    };
    launchEasyChrome.mockResolvedValueOnce(first).mockResolvedValueOnce(replacement);

    await profile.ensureBrowserAvailable();
    firstProc.emit("exit");
    await profile.ensureBrowserAvailable();

    expect(stopEasyChrome).toHaveBeenCalledWith(first);
    expect(launchEasyChrome).toHaveBeenCalledTimes(2);
  });

  it("never replaces an unreachable visible browser with the configured headless browser", async () => {
    const { launchEasyChrome, profile } = setupEnsureBrowserAvailableHarness();
    registerVisualBrowserBackend("openclaw", visualBackend);

    const rejected = expect(profile.ensureBrowserAvailable()).rejects.toThrow(
      'Visible browser for profile "openclaw" is not reachable',
    );
    await vi.advanceTimersByTimeAsync(PROFILE_ATTACH_RETRY_TIMEOUT_MS);

    await rejected;
    expect(launchEasyChrome).not.toHaveBeenCalled();
  });

  it("reaps a retained automation browser before refusing a headless visual fallback", async () => {
    const { launchEasyChrome, stopEasyChrome, isChromeCdpReady, profile } = setupEnsureBrowserAvailableHarness();
    isChromeCdpReady.mockResolvedValue(true);
    mockLaunchedChrome(launchEasyChrome, 123);
    await profile.ensureBrowserAvailable();
    registerVisualBrowserBackend("openclaw", visualBackend);
    vi.mocked(chromeModule.isChromeReachable).mockResolvedValue(true);
    isChromeCdpReady.mockResolvedValue(false);

    const rejected = expect(profile.ensureBrowserAvailable()).rejects.toThrow(
      'Visible browser for profile "openclaw" is not reachable',
    );
    await vi.advanceTimersByTimeAsync(PROFILE_ATTACH_RETRY_TIMEOUT_MS);

    await rejected;
    expect(stopEasyChrome).toHaveBeenCalledWith(expect.objectContaining({ pid: 123 }));
    expect(launchEasyChrome).toHaveBeenCalledOnce();
  });

  it("stops a coexisting automation browser when the visual backend is stopped", async () => {
    const { launchEasyChrome, stopEasyChrome, isChromeCdpReady, profile } = setupEnsureBrowserAvailableHarness();
    isChromeCdpReady.mockResolvedValue(true);
    mockLaunchedChrome(launchEasyChrome, 123);
    await profile.ensureBrowserAvailable();
    registerVisualBrowserBackend("openclaw", visualBackend);

    await expect(profile.stopRunningBrowser()).resolves.toEqual({ stopped: true });

    expect(stopEasyChrome).toHaveBeenCalledWith(expect.objectContaining({ pid: 123 }));
  });

  it("relaunches a browser whose settings changed and records why (#853)", async () => {
    const { launchEasyChrome, stopEasyChrome, isChromeCdpReady, profile, state } = setupEnsureBrowserAvailableHarness();
    isChromeCdpReady.mockResolvedValue(true);
    mockLaunchedChrome(launchEasyChrome, 123);
    await profile.ensureBrowserAvailable();
    const runtime = state.profiles.get("openclaw");
    runtime!.reconcile = {
      previousProfile: runtime!.profile,
      reason: "profile invariants changed: headless",
    };
    mockLaunchedChrome(launchEasyChrome, 456);

    await profile.ensureBrowserAvailable();

    expect(stopEasyChrome).toHaveBeenCalledWith(expect.objectContaining({ pid: 123 }));
    expect(launchEasyChrome).toHaveBeenCalledTimes(2);
    expect(runtime?.running?.pid).toBe(456);
    expect(runtime?.lastReplacedRunning).toEqual({
      atMs: expect.any(Number),
      pid: 123,
      reason: "profile invariants changed: headless",
      cause: "settings-changed",
    });
  });

  it("retains browser ownership and reconciliation state when cleanup fails", async () => {
    const { launchEasyChrome, stopEasyChrome, isChromeCdpReady, profile, state } = setupEnsureBrowserAvailableHarness();
    isChromeCdpReady.mockResolvedValue(true);
    mockLaunchedChrome(launchEasyChrome, 123);
    await profile.ensureBrowserAvailable();

    const runtime = state.profiles.get("openclaw");
    expect(runtime?.running?.pid).toBe(123);
    runtime!.reconcile = {
      previousProfile: runtime!.profile,
      reason: "test profile change",
    };
    stopEasyChrome.mockRejectedValueOnce(new Error("browser tree is still alive"));

    await expect(profile.ensureBrowserAvailable()).rejects.toThrow("browser tree is still alive");
    expect(runtime?.running?.pid).toBe(123);
    expect(runtime?.reconcile?.reason).toBe("test profile change");
  });

  it("retains browser ownership when root-exit cleanup fails", async () => {
    const { launchEasyChrome, stopEasyChrome, isChromeCdpReady, profile, state } = setupEnsureBrowserAvailableHarness();
    isChromeCdpReady.mockResolvedValue(true);
    const proc = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
    const running: RunningChrome = {
      pid: 123,
      exe: { kind: "chromium", path: "/usr/bin/chromium" },
      userDataDir: "/tmp/openclaw-test",
      cdpPort: 18800,
      startedAt: Date.now(),
      proc,
    };
    launchEasyChrome.mockResolvedValue(running);
    await profile.ensureBrowserAvailable();
    stopEasyChrome.mockRejectedValueOnce(new Error("browser tree is still alive"));

    proc.emit("exit");
    await Promise.resolve();
    await Promise.resolve();

    expect(stopEasyChrome).toHaveBeenCalledWith(running);
    expect(state.profiles.get("openclaw")?.running).toBe(running);
  });

  it("reuses a pre-existing loopback browser after an initial short probe miss", async () => {
    const { launchEasyChrome, stopEasyChrome, isChromeCdpReady, profile } = setupEnsureBrowserAvailableHarness();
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
    expect(launchEasyChrome).not.toHaveBeenCalled();
    expect(stopEasyChrome).not.toHaveBeenCalled();
  });

  it("refuses a reachable loopback browser that uses another profile directory", async () => {
    const { launchEasyChrome, isChromeCdpReady, isOwnedChromeByCdp, profile } = setupEnsureBrowserAvailableHarness();
    const isChromeReachable = vi.mocked(chromeModule.isChromeReachable);

    isChromeReachable.mockResolvedValue(true);
    isChromeCdpReady.mockResolvedValue(true);
    isOwnedChromeByCdp.mockResolvedValue(false);

    await expect(profile.ensureBrowserAvailable()).rejects.toThrow("not using Easy's managed profile directory");

    expect(launchEasyChrome).not.toHaveBeenCalled();
  });

  it("stops a reachable local managed browser after its child handle was lost", async () => {
    const { profile, stopUntrackedEasyChrome } = setupEnsureBrowserAvailableHarness();
    stopUntrackedEasyChrome.mockResolvedValue(true);

    await expect(profile.stopRunningBrowser()).resolves.toEqual({ stopped: true });

    expect(stopUntrackedEasyChrome).toHaveBeenCalledWith(
      expect.objectContaining({ ssrfPolicy: { allowPrivateNetwork: true } }),
      expect.objectContaining({
        name: "openclaw",
        driver: "openclaw",
        attachOnly: false,
        cdpIsLoopback: true,
      }),
    );
  });
});
