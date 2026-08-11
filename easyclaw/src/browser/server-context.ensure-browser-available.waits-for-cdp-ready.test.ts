import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  vi.resetModules();
});

import "./server-context.chrome-test-harness.js";
import {
  PROFILE_ATTACH_RETRY_TIMEOUT_MS,
  PROFILE_HTTP_REACHABILITY_TIMEOUT_MS,
} from "./cdp-timeouts.js";
import * as chromeModule from "./chrome.js";
import type { RunningChrome } from "./chrome.js";
import type { BrowserServerState } from "./server-context.js";
import { createBrowserRouteContext } from "./server-context.js";
import {
  registerVisualBrowserBackend,
  resetVisualBrowserBackendsForTest,
} from "./visual-browser-registry.js";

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

function mockLaunchedChrome(
  launchOpenClawChrome: { mockResolvedValue: (value: RunningChrome) => unknown },
  pid: number,
) {
  const proc = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
  launchOpenClawChrome.mockResolvedValue({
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

  const launchOpenClawChrome = vi.mocked(chromeModule.launchOpenClawChrome);
  const stopOpenClawChrome = vi.mocked(chromeModule.stopOpenClawChrome);
  const stopUntrackedOpenClawChrome = vi.mocked(chromeModule.stopUntrackedOpenClawChrome);
  const isChromeReachable = vi.mocked(chromeModule.isChromeReachable);
  const isChromeCdpReady = vi.mocked(chromeModule.isChromeCdpReady);
  const isOwnedChromeByCdp = vi.mocked(chromeModule.isOwnedChromeByCdp);
  isChromeReachable.mockResolvedValue(false);
  isOwnedChromeByCdp.mockResolvedValue(true);

  const state = makeBrowserState();
  const ctx = createBrowserRouteContext({ getState: () => state });
  const profile = ctx.forProfile("openclaw");

  return {
    launchOpenClawChrome,
    stopOpenClawChrome,
    stopUntrackedOpenClawChrome,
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
    const { launchOpenClawChrome, stopOpenClawChrome, isChromeCdpReady, profile } =
      setupEnsureBrowserAvailableHarness();
    isChromeCdpReady.mockResolvedValueOnce(false).mockResolvedValue(true);
    mockLaunchedChrome(launchOpenClawChrome, 123);

    const promise = profile.ensureBrowserAvailable();
    await vi.advanceTimersByTimeAsync(100);
    await expect(promise).resolves.toBeUndefined();

    expect(launchOpenClawChrome).toHaveBeenCalledTimes(1);
    expect(isChromeCdpReady).toHaveBeenCalled();
    expect(stopOpenClawChrome).not.toHaveBeenCalled();
  });

  it("stops launched chrome when CDP readiness never arrives", async () => {
    const { launchOpenClawChrome, stopOpenClawChrome, isChromeCdpReady, profile } =
      setupEnsureBrowserAvailableHarness();
    isChromeCdpReady.mockResolvedValue(false);
    mockLaunchedChrome(launchOpenClawChrome, 321);

    const promise = profile.ensureBrowserAvailable();
    const rejected = expect(promise).rejects.toThrow("not reachable after start");
    await vi.advanceTimersByTimeAsync(8100);
    await rejected;

    expect(launchOpenClawChrome).toHaveBeenCalledTimes(1);
    expect(stopOpenClawChrome).toHaveBeenCalledTimes(1);
  });

  it("reaps a retained Chromium process group before relaunching after its root exits", async () => {
    const { launchOpenClawChrome, stopOpenClawChrome, isChromeCdpReady, profile } =
      setupEnsureBrowserAvailableHarness();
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
    launchOpenClawChrome.mockResolvedValueOnce(first).mockResolvedValueOnce(replacement);

    await profile.ensureBrowserAvailable();
    firstProc.emit("exit");
    await profile.ensureBrowserAvailable();

    expect(stopOpenClawChrome).toHaveBeenCalledWith(first);
    expect(launchOpenClawChrome).toHaveBeenCalledTimes(2);
  });

  it("never replaces an unreachable visible browser with the configured headless browser", async () => {
    const { launchOpenClawChrome, profile } = setupEnsureBrowserAvailableHarness();
    registerVisualBrowserBackend("openclaw", visualBackend);

    const rejected = expect(profile.ensureBrowserAvailable()).rejects.toThrow(
      'Visible browser for profile "openclaw" is not reachable',
    );
    await vi.advanceTimersByTimeAsync(PROFILE_ATTACH_RETRY_TIMEOUT_MS);

    await rejected;
    expect(launchOpenClawChrome).not.toHaveBeenCalled();
  });

  it("reaps a retained automation browser before refusing a headless visual fallback", async () => {
    const { launchOpenClawChrome, stopOpenClawChrome, isChromeCdpReady, profile } =
      setupEnsureBrowserAvailableHarness();
    isChromeCdpReady.mockResolvedValue(true);
    mockLaunchedChrome(launchOpenClawChrome, 123);
    await profile.ensureBrowserAvailable();
    registerVisualBrowserBackend("openclaw", visualBackend);
    vi.mocked(chromeModule.isChromeReachable).mockResolvedValue(true);
    isChromeCdpReady.mockResolvedValue(false);

    const rejected = expect(profile.ensureBrowserAvailable()).rejects.toThrow(
      'Visible browser for profile "openclaw" is not reachable',
    );
    await vi.advanceTimersByTimeAsync(PROFILE_ATTACH_RETRY_TIMEOUT_MS);

    await rejected;
    expect(stopOpenClawChrome).toHaveBeenCalledWith(expect.objectContaining({ pid: 123 }));
    expect(launchOpenClawChrome).toHaveBeenCalledOnce();
  });

  it("stops a coexisting automation browser when the visual backend is stopped", async () => {
    const { launchOpenClawChrome, stopOpenClawChrome, isChromeCdpReady, profile } =
      setupEnsureBrowserAvailableHarness();
    isChromeCdpReady.mockResolvedValue(true);
    mockLaunchedChrome(launchOpenClawChrome, 123);
    await profile.ensureBrowserAvailable();
    registerVisualBrowserBackend("openclaw", visualBackend);

    await expect(profile.stopRunningBrowser()).resolves.toEqual({ stopped: true });

    expect(stopOpenClawChrome).toHaveBeenCalledWith(expect.objectContaining({ pid: 123 }));
  });

  it("retains browser ownership and reconciliation state when cleanup fails", async () => {
    const { launchOpenClawChrome, stopOpenClawChrome, isChromeCdpReady, profile, state } =
      setupEnsureBrowserAvailableHarness();
    isChromeCdpReady.mockResolvedValue(true);
    mockLaunchedChrome(launchOpenClawChrome, 123);
    await profile.ensureBrowserAvailable();

    const runtime = state.profiles.get("openclaw");
    expect(runtime?.running?.pid).toBe(123);
    runtime!.reconcile = {
      previousProfile: runtime!.profile,
      reason: "test profile change",
    };
    stopOpenClawChrome.mockRejectedValueOnce(new Error("browser tree is still alive"));

    await expect(profile.ensureBrowserAvailable()).rejects.toThrow("browser tree is still alive");
    expect(runtime?.running?.pid).toBe(123);
    expect(runtime?.reconcile?.reason).toBe("test profile change");
  });

  it("retains browser ownership when root-exit cleanup fails", async () => {
    const { launchOpenClawChrome, stopOpenClawChrome, isChromeCdpReady, profile, state } =
      setupEnsureBrowserAvailableHarness();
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
    launchOpenClawChrome.mockResolvedValue(running);
    await profile.ensureBrowserAvailable();
    stopOpenClawChrome.mockRejectedValueOnce(new Error("browser tree is still alive"));

    proc.emit("exit");
    await Promise.resolve();
    await Promise.resolve();

    expect(stopOpenClawChrome).toHaveBeenCalledWith(running);
    expect(state.profiles.get("openclaw")?.running).toBe(running);
  });

  it("reuses a pre-existing loopback browser after an initial short probe miss", async () => {
    const { launchOpenClawChrome, stopOpenClawChrome, isChromeCdpReady, profile } =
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
    expect(isChromeReachable).toHaveBeenNthCalledWith(
      2,
      "http://127.0.0.1:18800",
      PROFILE_ATTACH_RETRY_TIMEOUT_MS,
      {
        allowPrivateNetwork: true,
      },
    );
    expect(launchOpenClawChrome).not.toHaveBeenCalled();
    expect(stopOpenClawChrome).not.toHaveBeenCalled();
  });

  it("refuses a reachable loopback browser that uses another profile directory", async () => {
    const { launchOpenClawChrome, isChromeCdpReady, isOwnedChromeByCdp, profile } =
      setupEnsureBrowserAvailableHarness();
    const isChromeReachable = vi.mocked(chromeModule.isChromeReachable);

    isChromeReachable.mockResolvedValue(true);
    isChromeCdpReady.mockResolvedValue(true);
    isOwnedChromeByCdp.mockResolvedValue(false);

    await expect(profile.ensureBrowserAvailable()).rejects.toThrow(
      "not using Easy's managed profile directory",
    );

    expect(launchOpenClawChrome).not.toHaveBeenCalled();
  });

  it("stops a reachable local managed browser after its child handle was lost", async () => {
    const { profile, stopUntrackedOpenClawChrome } = setupEnsureBrowserAvailableHarness();
    stopUntrackedOpenClawChrome.mockResolvedValue(true);

    await expect(profile.stopRunningBrowser()).resolves.toEqual({ stopped: true });

    expect(stopUntrackedOpenClawChrome).toHaveBeenCalledWith(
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
