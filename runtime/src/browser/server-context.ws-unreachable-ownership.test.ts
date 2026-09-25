import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  vi.resetModules();
});

import "./server-context.chrome-test-harness.js";
import * as chromeModule from "./chrome.js";
import type { RunningChrome } from "./chrome.js";
import type { BrowserServerState } from "./server-context.js";
import { createBrowserRouteContext } from "./server-context.js";

const CDP_PORT = 18816;
const OWNER_PID = 139;
const PROFILE = "qbo-newmiles-human-handoff";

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
      cdpPortRangeStart: CDP_PORT,
      cdpPortRangeEnd: CDP_PORT + 10,
      evaluateEnabled: false,
      remoteCdpTimeoutMs: 1500,
      remoteCdpHandshakeTimeoutMs: 3000,
      extraArgs: [],
      color: "#FF4500",
      headless: true,
      noSandbox: false,
      attachOnly: false,
      ssrfPolicy: { allowPrivateNetwork: true },
      defaultProfile: PROFILE,
      profiles: {
        [PROFILE]: { cdpPort: CDP_PORT, color: "#FF4500" },
      },
    },
    profiles: new Map(),
  };
}

function runningChrome(pid: number): RunningChrome {
  const proc = new EventEmitter() as unknown as ChildProcessWithoutNullStreams & {
    exitCode: number | null;
    signalCode: null;
  };
  proc.exitCode = null;
  proc.signalCode = null;
  return {
    pid,
    exe: { kind: "chromium", path: "/usr/bin/chromium" },
    userDataDir: "/tmp/openclaw",
    cdpPort: CDP_PORT,
    startedAt: Date.now(),
    proc,
  };
}

/** The reported state: /json/version answers, the websocket never opens. */
function httpUpWebsocketDown(): void {
  vi.mocked(chromeModule.isChromeReachable).mockReset().mockResolvedValue(true);
  vi.mocked(chromeModule.isChromeCdpReady).mockReset().mockResolvedValue(false);
}

function profileOps() {
  const state = makeBrowserState();
  const ctx = createBrowserRouteContext({ getState: () => state });
  return { state, profile: ctx.forProfile(PROFILE), runtime: () => state.profiles.get(PROFILE) };
}

beforeEach(() => {
  vi.mocked(chromeModule.launchEasyChrome).mockReset();
  vi.mocked(chromeModule.stopEasyChrome).mockReset().mockResolvedValue(undefined);
  vi.mocked(chromeModule.isOwnedChromeByCdp).mockReset().mockResolvedValue(true);
  vi.mocked(chromeModule.readDurableEasyChromeOwner).mockReset().mockReturnValue(null);
  vi.mocked(chromeModule.stopDurableEasyChromeOwner).mockReset().mockResolvedValue(false);
  httpUpWebsocketDown();
});

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

// agency-agent#737: the gateway launched this Chromium, its devtools websocket
// went silent, and the broker had been restarted so it held no handle for it.
describe("a wedged managed browser the runtime holds no handle for (#737)", () => {
  it("adopts the browser its own profile lock names, stops it and relaunches", async () => {
    const owner = { pid: OWNER_PID, hostname: "tenant-pod", commandLineVerified: true };
    vi.mocked(chromeModule.readDurableEasyChromeOwner).mockReturnValue(owner);
    vi.mocked(chromeModule.stopDurableEasyChromeOwner).mockResolvedValue(true);
    // The relaunched browser answers; the wedged one never did.
    vi.mocked(chromeModule.isChromeCdpReady).mockResolvedValueOnce(false).mockResolvedValue(true);
    vi.mocked(chromeModule.launchEasyChrome).mockResolvedValue(runningChrome(777));
    const { profile, runtime } = profileOps();

    await expect(profile.ensureBrowserAvailable()).resolves.toBeUndefined();

    // The one directory the profile resolver names, never a path spelled out here.
    const userDataDir = chromeModule.resolveEasyUserDataDir(PROFILE);
    expect(chromeModule.readDurableEasyChromeOwner).toHaveBeenCalledWith({ cdpPort: CDP_PORT, userDataDir });
    expect(chromeModule.stopDurableEasyChromeOwner).toHaveBeenCalledWith(
      expect.objectContaining({ owner, userDataDir, cdpUrl: "http://127.0.0.1:18816" }),
    );
    expect(vi.mocked(chromeModule.launchEasyChrome).mock.calls.length).toBe(1);
    expect(runtime()?.running?.pid).toBe(777);
    expect(runtime()?.lastReplacedRunning).toEqual({
      atMs: expect.any(Number),
      pid: OWNER_PID,
      reason: "cdp-ws-unreachable",
    });
  });

  it("never calls its own browser foreign, whatever else it says", async () => {
    vi.mocked(chromeModule.readDurableEasyChromeOwner).mockReturnValue({
      pid: OWNER_PID,
      hostname: "tenant-pod",
      commandLineVerified: true,
    });
    // The process will not die: the honest answer is that it is ours and unhealthy.
    vi.mocked(chromeModule.stopDurableEasyChromeOwner).mockResolvedValue(false);
    const { profile } = profileOps();

    const refused = profile.ensureBrowserAvailable();

    await expect(refused).rejects.toThrow(/managed-unhealthy/);
    await expect(refused).rejects.toThrow(new RegExp(`pid ${OWNER_PID}`));
    await expect(refused).rejects.toThrow(/websocket on port 18816 is unresponsive/);
    await expect(refused).rejects.not.toThrow(/not by Easy/);
    await expect(refused).rejects.not.toThrow(/reset-profile/);
    expect(chromeModule.launchEasyChrome).not.toHaveBeenCalled();
  });

  it("keeps the foreign-port refusal for a port no live Easy browser owns", async () => {
    vi.mocked(chromeModule.readDurableEasyChromeOwner).mockReturnValue(null);
    const { profile } = profileOps();

    const refused = profile.ensureBrowserAvailable();

    await expect(refused).rejects.toThrow(
      `Port ${CDP_PORT} is in use for profile "${PROFILE}" but not by Easy. ` +
        `Run action=reset-profile profile=${PROFILE} to kill the process.`,
    );
    expect(chromeModule.stopDurableEasyChromeOwner).not.toHaveBeenCalled();
    expect(chromeModule.launchEasyChrome).not.toHaveBeenCalled();
  });

  it("leaves the tracked path alone: a held handle is stopped and replaced without consulting the lock", async () => {
    const tracked = runningChrome(555);
    const replacement = runningChrome(556);
    vi.mocked(chromeModule.launchEasyChrome).mockResolvedValueOnce(tracked).mockResolvedValueOnce(replacement);
    // First pass: nothing answers anywhere, so this profile launches its own browser.
    vi.mocked(chromeModule.isChromeReachable).mockReset().mockResolvedValue(false);
    vi.mocked(chromeModule.isChromeCdpReady).mockReset().mockResolvedValue(true);
    const { profile, runtime } = profileOps();
    await profile.ensureBrowserAvailable();
    expect(runtime()?.running?.pid).toBe(555);
    // That first launch looked for a stray owner of its own; this pass must not.
    vi.mocked(chromeModule.readDurableEasyChromeOwner).mockClear();

    httpUpWebsocketDown();
    vi.mocked(chromeModule.isChromeCdpReady).mockResolvedValueOnce(false).mockResolvedValue(true);

    await expect(profile.ensureBrowserAvailable()).resolves.toBeUndefined();

    expect(chromeModule.readDurableEasyChromeOwner).not.toHaveBeenCalled();
    expect(chromeModule.stopEasyChrome).toHaveBeenCalledWith(tracked);
    expect(runtime()?.running?.pid).toBe(556);
    expect(runtime()?.lastReplacedRunning).toEqual({
      atMs: expect.any(Number),
      pid: 555,
      reason: "cdp-ws-unreachable",
    });
  });
});

// agency-agent#847: nothing answers on the port at all, yet a Chromium of ours
// still holds the profile. Launching beside it hands the profile over, and every
// launch failed with "Failed to start Chrome CDP" while it lived.
describe("a silent managed browser that still holds the profile, with the port not answering (#847)", () => {
  const owner = { pid: OWNER_PID, hostname: "tenant-pod", commandLineVerified: true };

  function nothingAnswers(): void {
    vi.mocked(chromeModule.isChromeReachable).mockReset().mockResolvedValue(false);
    // The relaunched browser answers the post-launch readiness check.
    vi.mocked(chromeModule.isChromeCdpReady).mockReset().mockResolvedValue(true);
  }

  it("stops the browser its own profile lock names before launching", async () => {
    nothingAnswers();
    vi.mocked(chromeModule.readDurableEasyChromeOwner).mockReturnValue(owner);
    vi.mocked(chromeModule.stopDurableEasyChromeOwner).mockResolvedValue(true);
    vi.mocked(chromeModule.launchEasyChrome).mockResolvedValue(runningChrome(778));
    const { profile, runtime } = profileOps();

    await expect(profile.ensureBrowserAvailable()).resolves.toBeUndefined();

    const userDataDir = chromeModule.resolveEasyUserDataDir(PROFILE);
    expect(chromeModule.stopDurableEasyChromeOwner).toHaveBeenCalledWith(
      expect.objectContaining({ owner, userDataDir, cdpUrl: "http://127.0.0.1:18816" }),
    );
    const stoppedAt = vi.mocked(chromeModule.stopDurableEasyChromeOwner).mock.invocationCallOrder[0] ?? 0;
    const launchedAt = vi.mocked(chromeModule.launchEasyChrome).mock.invocationCallOrder[0] ?? 0;
    expect(stoppedAt).toBeGreaterThan(0);
    expect(launchedAt).toBeGreaterThan(stoppedAt);
    expect(runtime()?.running?.pid).toBe(778);
    expect(runtime()?.lastReplacedRunning).toEqual({
      atMs: expect.any(Number),
      pid: OWNER_PID,
      reason: "cdp-http-unreachable",
    });
  });

  it("refuses to launch beside its own browser when that browser will not stop", async () => {
    nothingAnswers();
    vi.mocked(chromeModule.readDurableEasyChromeOwner).mockReturnValue(owner);
    vi.mocked(chromeModule.stopDurableEasyChromeOwner).mockResolvedValue(false);
    const { profile } = profileOps();

    const refused = profile.ensureBrowserAvailable();

    await expect(refused).rejects.toThrow(/managed-unhealthy/);
    await expect(refused).rejects.toThrow(/CDP endpoint on port 18816 is unresponsive/);
    expect(chromeModule.launchEasyChrome).not.toHaveBeenCalled();
  });

  it("keeps its own browser when the bounded second look finds it answering", async () => {
    nothingAnswers();
    // The first two probes miss; the three-second second look answers.
    vi.mocked(chromeModule.isChromeReachable)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    vi.mocked(chromeModule.readDurableEasyChromeOwner).mockReturnValue(owner);
    const { profile } = profileOps();

    await expect(profile.ensureBrowserAvailable()).resolves.toBeUndefined();

    expect(chromeModule.stopDurableEasyChromeOwner).not.toHaveBeenCalled();
    expect(chromeModule.launchEasyChrome).not.toHaveBeenCalled();
  });
});
