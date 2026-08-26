import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  vi.resetModules();
});

const tabsMock = vi.hoisted(() => ({ tabs: [] as Array<Record<string, unknown>> }));

import "./server-context.chrome-test-harness.js";
import {
  PROFILE_ATTACH_RETRY_TIMEOUT_MS,
  PROFILE_HTTP_REACHABILITY_TIMEOUT_MS,
  PROFILE_TRACKED_HTTP_RECHECK_TIMEOUT_MS,
} from "./cdp-timeouts.js";
import * as chromeModule from "./chrome.js";
import type { RunningChrome } from "./chrome.js";
import type { BrowserServerState } from "./server-context.js";
import { createBrowserRouteContext } from "./server-context.js";

vi.mock("./cdp.helpers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./cdp.helpers.js")>()),
  fetchJson: vi.fn(async () => tabsMock.tabs),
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
      defaultProfile: "openclaw",
      profiles: {
        openclaw: { cdpPort: 18800, color: "#FF4500" },
      },
    },
    profiles: new Map(),
  };
}

type FakeProc = ChildProcessWithoutNullStreams & { exitCode: number | null; signalCode: null };

function runningChrome(pid: number): RunningChrome & { proc: FakeProc } {
  const proc = new EventEmitter() as unknown as FakeProc;
  proc.exitCode = null;
  proc.signalCode = null;
  return {
    pid,
    exe: { kind: "chromium", path: "/usr/bin/chromium" },
    userDataDir: "/tmp/openclaw-test",
    cdpPort: 18800,
    startedAt: Date.now(),
    proc,
  };
}

function probeCalls(): number[] {
  return vi.mocked(chromeModule.isChromeReachable).mock.calls.map((call) => Number(call[1]));
}

async function launchedHarness(pid = 123) {
  // Fresh queues: a once-value left over from an earlier test must not leak in.
  vi.mocked(chromeModule.launchOpenClawChrome).mockReset();
  vi.mocked(chromeModule.stopOpenClawChrome).mockReset().mockResolvedValue(undefined);
  const isChromeReachable = vi.mocked(chromeModule.isChromeReachable);
  isChromeReachable.mockReset();
  isChromeReachable.mockResolvedValue(false);
  vi.mocked(chromeModule.isChromeCdpReady).mockResolvedValue(true);
  vi.mocked(chromeModule.isOwnedChromeByCdp).mockResolvedValue(true);
  const running = runningChrome(pid);
  const replacement = runningChrome(pid + 1);
  vi.mocked(chromeModule.launchOpenClawChrome)
    .mockResolvedValueOnce(running)
    .mockResolvedValueOnce(replacement);

  const state = makeBrowserState();
  const ctx = createBrowserRouteContext({ getState: () => state });
  const profile = ctx.forProfile("openclaw");
  await profile.ensureBrowserAvailable();
  isChromeReachable.mockReset();

  return {
    state,
    ctx,
    profile,
    running,
    replacement,
    runtime: () => state.profiles.get("openclaw"),
    launches: () => vi.mocked(chromeModule.launchOpenClawChrome).mock.calls.length,
  };
}

afterEach(() => {
  tabsMock.tabs = [];
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("a tracked live browser and one short probe miss (#625)", () => {
  it("keeps the browser, and its tabs, through one short probe miss", async () => {
    const { profile, runtime, launches } = await launchedHarness(123);
    vi.mocked(chromeModule.isChromeReachable).mockResolvedValueOnce(false).mockResolvedValue(true);

    await profile.ensureBrowserAvailable();

    expect(chromeModule.stopOpenClawChrome).not.toHaveBeenCalled();
    expect(launches()).toBe(1);
    expect(runtime()?.running?.pid).toBe(123);
    expect(runtime()?.lastReplacedRunning ?? null).toBeNull();
    expect(probeCalls()).toEqual([
      PROFILE_HTTP_REACHABILITY_TIMEOUT_MS,
      PROFILE_TRACKED_HTTP_RECHECK_TIMEOUT_MS,
    ]);
  });

  it("gives the second look exactly one bounded probe and then replaces the browser, recording why", async () => {
    const { profile, running, runtime, launches } = await launchedHarness(123);
    vi.mocked(chromeModule.isChromeReachable).mockResolvedValue(false);

    await profile.ensureBrowserAvailable();

    expect(chromeModule.stopOpenClawChrome).toHaveBeenCalledWith(running);
    expect(launches()).toBe(2);
    expect(runtime()?.running?.pid).toBe(124);
    expect(runtime()?.lastReplacedRunning).toEqual({
      atMs: expect.any(Number),
      pid: 123,
      reason: "cdp-http-unreachable",
    });
    expect(probeCalls()).toEqual([
      PROFILE_HTTP_REACHABILITY_TIMEOUT_MS,
      PROFILE_TRACKED_HTTP_RECHECK_TIMEOUT_MS,
    ]);
    expect(PROFILE_TRACKED_HTTP_RECHECK_TIMEOUT_MS).toBe(3000);
  });

  it("replaces a tracked browser whose process has exited without the second look", async () => {
    const { profile, running, runtime, launches } = await launchedHarness(123);
    running.proc.exitCode = 0;
    vi.mocked(chromeModule.isChromeReachable).mockResolvedValue(false);

    await profile.ensureBrowserAvailable();

    expect(launches()).toBe(2);
    expect(runtime()?.running?.pid).toBe(124);
    expect(probeCalls()).toEqual([PROFILE_HTTP_REACHABILITY_TIMEOUT_MS]);
  });

  it("leaves the untracked path as it was: a short miss, then the attach-retry window", async () => {
    vi.mocked(chromeModule.launchOpenClawChrome).mockReset();
    vi.mocked(chromeModule.isChromeReachable)
      .mockReset()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    vi.mocked(chromeModule.isChromeCdpReady).mockResolvedValue(true);
    vi.mocked(chromeModule.isOwnedChromeByCdp).mockResolvedValue(true);
    const state = makeBrowserState();
    const ctx = createBrowserRouteContext({ getState: () => state });

    await ctx.forProfile("openclaw").ensureBrowserAvailable();

    expect(chromeModule.launchOpenClawChrome).not.toHaveBeenCalled();
    expect(probeCalls()).toEqual([
      PROFILE_HTTP_REACHABILITY_TIMEOUT_MS,
      PROFILE_ATTACH_RETRY_TIMEOUT_MS,
    ]);
  });
});

describe("what a vanished targetId is told (#625)", () => {
  const newTab = {
    id: "NEW1",
    type: "page",
    url: "https://example.test/new",
    title: "new",
    webSocketDebuggerUrl: `${CDP_URL.replace("http", "ws")}/devtools/page/NEW1`,
  };

  it("names the restart and the open tabs when the browser was replaced during the call", async () => {
    const { profile } = await launchedHarness(123);
    tabsMock.tabs = [newTab];
    vi.mocked(chromeModule.isChromeReachable).mockResolvedValue(false);
    vi.mocked(chromeModule.isChromeCdpReady).mockResolvedValue(true);

    const refused = profile.ensureTabAvailable("OLD1");

    await expect(refused).rejects.toThrow(/^tab not found: "OLD1" is not an open tab/);
    await expect(refused).rejects.toThrow(
      /stopped answering and was restarted .* \(cdp-http-unreachable\)/,
    );
    await expect(refused).rejects.toThrow(/Open tabs: NEW1 https:\/\/example\.test\/new\./);
  });

  it("still says tab not found, with the open tabs and no restart, for an id that never existed", async () => {
    const { profile } = await launchedHarness(123);
    tabsMock.tabs = [newTab];
    vi.mocked(chromeModule.isChromeReachable).mockResolvedValue(true);
    vi.mocked(chromeModule.isChromeCdpReady).mockResolvedValue(true);

    const refused = profile.ensureTabAvailable("NOPE");

    await expect(refused).rejects.toThrow(/^tab not found: "NOPE" is not an open tab/);
    await expect(refused).rejects.toThrow(/Open tabs: NEW1 https:\/\/example\.test\/new\./);
    await expect(refused).rejects.not.toThrow(/restarted/);
    expect(chromeModule.stopOpenClawChrome).not.toHaveBeenCalled();
  });
});
