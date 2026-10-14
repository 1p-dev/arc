import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getVisualBrowserBackend,
  getVisualBrowserBackendsRevision,
  getVisualBrowserBackendForCdpUrl,
  listVisualBrowserProcessOwners,
  registerVisualBrowserBackend,
  resetVisualBrowserBackendsForTest,
  stopVisualBrowserBackend,
  type VisualBrowserBackend,
} from "./visual-browser-registry.js";

afterEach(() => {
  resetVisualBrowserBackendsForTest();
});

describe("visual browser registry", () => {
  it("retains a backend when stopping it fails so cleanup can be retried", async () => {
    const stop = vi.fn().mockRejectedValue(new Error("browser tree is still alive"));
    const backend: VisualBrowserBackend = {
      mode: "local",
      noVncPort: 6080,
      cdpUrl: "http://127.0.0.1:9222",
      downloadDir: "/tmp/player-one-browser-downloads/first",
      onAutomationAttached: vi.fn(async () => {}),
      stop,
    };
    registerVisualBrowserBackend("client-one", backend);

    await expect(stopVisualBrowserBackend("client-one")).rejects.toThrow("browser tree is still alive");

    expect(getVisualBrowserBackend("client-one")).toBe(backend);
    expect(backend.stopping).toBeUndefined();
  });

  it("finds a backend by its normalized CDP endpoint", () => {
    const backend: VisualBrowserBackend = {
      mode: "local",
      noVncPort: 6080,
      cdpUrl: "http://127.0.0.1:9222/",
      downloadDir: "/tmp/player-one-browser-downloads/first",
      onAutomationAttached: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
    };
    registerVisualBrowserBackend("client-one", backend);

    expect(getVisualBrowserBackendForCdpUrl("http://127.0.0.1:9222")).toBe(backend);
  });

  it("lists only the internal process ownership proof and advances its revision", () => {
    const before = getVisualBrowserBackendsRevision();
    const backend: VisualBrowserBackend = {
      mode: "docker",
      noVncPort: 6080,
      cdpUrl: "http://127.0.0.1:9222",
      downloadDir: "/data/browser/player-one/downloads",
      processOwner: {
        rootPid: 4321,
        rootStartTimeTicks: "987654",
        userDataDir: "/data/browser/player-one/user-data",
      },
      onAutomationAttached: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
    };

    registerVisualBrowserBackend("player-one", backend);

    expect(getVisualBrowserBackendsRevision()).toBe(before + 1);
    expect(listVisualBrowserProcessOwners()).toEqual([
      {
        profile: "player-one",
        owner: {
          rootPid: 4321,
          rootStartTimeTicks: "987654",
          userDataDir: "/data/browser/player-one/user-data",
        },
      },
    ]);
  });

  it("does not delete a replacement registered while the previous backend stops", async () => {
    let releaseStop: (() => void) | undefined;
    const first: VisualBrowserBackend = {
      mode: "local",
      noVncPort: 6080,
      cdpUrl: "http://127.0.0.1:9222",
      downloadDir: "/tmp/player-one-browser-downloads/first",
      onAutomationAttached: vi.fn(async () => {}),
      stop: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            releaseStop = resolve;
          }),
      ),
    };
    const replacement: VisualBrowserBackend = {
      mode: "local",
      noVncPort: 6081,
      cdpUrl: "http://127.0.0.1:9222",
      downloadDir: "/tmp/player-one-browser-downloads/replacement",
      onAutomationAttached: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
    };
    registerVisualBrowserBackend("client-one", first);

    const stopping = stopVisualBrowserBackend("client-one");
    expect(first.stopping).toBe(true);
    registerVisualBrowserBackend("client-one", replacement);
    releaseStop?.();
    await stopping;

    expect(getVisualBrowserBackend("client-one")).toBe(replacement);
  });
});
