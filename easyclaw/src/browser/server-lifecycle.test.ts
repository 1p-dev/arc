import { beforeEach, describe, expect, it, vi } from "vitest";

const { stopOpenClawChromeMock, stopUntrackedOpenClawChromeMock } = vi.hoisted(() => ({
  stopOpenClawChromeMock: vi.fn(async () => {}),
  stopUntrackedOpenClawChromeMock: vi.fn(async () => false),
}));

const { createBrowserRouteContextMock, listKnownProfileNamesMock } = vi.hoisted(() => ({
  createBrowserRouteContextMock: vi.fn(),
  listKnownProfileNamesMock: vi.fn(),
}));

vi.mock("./chrome.js", () => ({
  stopOpenClawChrome: stopOpenClawChromeMock,
  stopUntrackedOpenClawChrome: stopUntrackedOpenClawChromeMock,
}));

vi.mock("./server-context.js", () => ({
  createBrowserRouteContext: createBrowserRouteContextMock,
  listKnownProfileNames: listKnownProfileNamesMock,
}));

let ensureExtensionRelayForProfiles: typeof import("./server-lifecycle.js").ensureExtensionRelayForProfiles;
let reapUntrackedBrowserProfiles: typeof import("./server-lifecycle.js").reapUntrackedBrowserProfiles;
let stopKnownBrowserProfiles: typeof import("./server-lifecycle.js").stopKnownBrowserProfiles;

beforeEach(async () => {
  vi.resetModules();
  ({ ensureExtensionRelayForProfiles, reapUntrackedBrowserProfiles, stopKnownBrowserProfiles } =
    await import("./server-lifecycle.js"));
  createBrowserRouteContextMock.mockClear();
  listKnownProfileNamesMock.mockClear();
  stopOpenClawChromeMock.mockClear();
  stopUntrackedOpenClawChromeMock.mockClear();
});

describe("reapUntrackedBrowserProfiles", () => {
  it("checks every configured profile through the ownership-safe stop path", async () => {
    const resolved = {
      profiles: {
        openclaw: { cdpPort: 18800, color: "#FF4500" },
        external: {
          cdpUrl: "https://browser.example.test",
          color: "#0066CC",
        },
      },
      cdpProtocol: "http",
      cdpHost: "127.0.0.1",
      attachOnly: false,
      ssrfPolicy: { dangerouslyAllowPrivateNetwork: true },
    } as never;

    await reapUntrackedBrowserProfiles({ resolved, onWarn: vi.fn() });

    expect(stopUntrackedOpenClawChromeMock).toHaveBeenCalledTimes(2);
    expect(stopUntrackedOpenClawChromeMock).toHaveBeenCalledWith(
      resolved,
      expect.objectContaining({ name: "openclaw", cdpIsLoopback: true }),
    );
    expect(stopUntrackedOpenClawChromeMock).toHaveBeenCalledWith(
      resolved,
      expect.objectContaining({ name: "external", cdpIsLoopback: false }),
    );
  });

  it("warns and continues when one recovered profile cannot be reaped", async () => {
    const onWarn = vi.fn();
    const resolved = {
      profiles: {
        first: { cdpPort: 18800, color: "#FF4500" },
        second: { cdpPort: 18801, color: "#0066CC" },
      },
      cdpProtocol: "http",
      cdpHost: "127.0.0.1",
      attachOnly: false,
    } as never;
    stopUntrackedOpenClawChromeMock
      .mockRejectedValueOnce(new Error("residual pid 42"))
      .mockResolvedValueOnce(false);

    await reapUntrackedBrowserProfiles({ resolved, onWarn });

    expect(stopUntrackedOpenClawChromeMock).toHaveBeenCalledTimes(2);
    expect(onWarn).toHaveBeenCalledWith(
      'openclaw browser recovery failed for profile "first": Error: residual pid 42',
    );
  });
});

describe("ensureExtensionRelayForProfiles", () => {
  it("is a no-op after removing the Chrome extension relay path", async () => {
    await expect(
      ensureExtensionRelayForProfiles({
        resolved: { profiles: {} } as never,
        onWarn: vi.fn(),
      }),
    ).resolves.toBeUndefined();
  });
});

describe("stopKnownBrowserProfiles", () => {
  it("stops all known profiles and reports per-profile failures", async () => {
    listKnownProfileNamesMock.mockReturnValue(["openclaw", "user"]);
    const stopMap: Record<string, ReturnType<typeof vi.fn>> = {
      openclaw: vi.fn(async () => {}),
      user: vi.fn(async () => {
        throw new Error("profile stop failed");
      }),
    };
    createBrowserRouteContextMock.mockReturnValue({
      forProfile: (name: string) => ({
        stopRunningBrowser: stopMap[name],
      }),
    });
    const onWarn = vi.fn();
    const state = { resolved: { profiles: {} }, profiles: new Map() };

    await stopKnownBrowserProfiles({
      getState: () => state as never,
      onWarn,
    });

    expect(stopMap.openclaw).toHaveBeenCalledTimes(1);
    expect(stopMap.user).toHaveBeenCalledTimes(1);
    expect(onWarn).toHaveBeenCalledWith(
      'openclaw browser stop failed for profile "user": Error: profile stop failed',
    );
  });

  it("stops tracked runtime browsers even when the profile no longer resolves", async () => {
    listKnownProfileNamesMock.mockReturnValue(["deleted-local"]);
    createBrowserRouteContextMock.mockReturnValue({
      forProfile: vi.fn(() => {
        throw new Error("profile not found");
      }),
    });
    const localRuntime = {
      profile: {
        name: "deleted-local",
        driver: "openclaw",
      },
      running: {
        pid: 42,
        cdpPort: 18888,
      },
    };
    const launchedBrowser = localRuntime.running;
    const profiles = new Map<string, unknown>([["deleted-local", localRuntime]]);
    const state = {
      resolved: { profiles: {} },
      profiles,
    };

    await stopKnownBrowserProfiles({
      getState: () => state as never,
      onWarn: vi.fn(),
    });

    expect(stopOpenClawChromeMock).toHaveBeenCalledWith(launchedBrowser);
    expect(localRuntime.running).toBeNull();
  });

  it("warns when profile enumeration fails", async () => {
    listKnownProfileNamesMock.mockImplementation(() => {
      throw new Error("oops");
    });
    createBrowserRouteContextMock.mockReturnValue({
      forProfile: vi.fn(),
    });
    const onWarn = vi.fn();

    await stopKnownBrowserProfiles({
      getState: () => ({ resolved: { profiles: {} }, profiles: new Map() }) as never,
      onWarn,
    });

    expect(onWarn).toHaveBeenCalledWith("openclaw browser stop failed: Error: oops");
  });
});
