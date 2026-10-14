import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  vi.resetModules();
});

const targetsMock = vi.hoisted(() => ({ list: [] as Array<Record<string, unknown>> }));

import "./server-context.chrome-test-harness.js";
import * as chromeModule from "./chrome.js";
import type { RunningChrome } from "./chrome.js";
import type { BrowserServerState } from "./server-context.js";
import { createBrowserRouteContext } from "./server-context.js";

vi.mock("./cdp.helpers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./cdp.helpers.js")>()),
  fetchJson: vi.fn(async () => targetsMock.list),
}));

const CDP_URL = "http://127.0.0.1:18800";
const WS = CDP_URL.replace("http", "ws");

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
  const proc = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
  return {
    pid,
    exe: { kind: "chromium", path: "/usr/bin/chromium" },
    userDataDir: "/tmp/player-one-test",
    cdpPort: 18800,
    startedAt: Date.now(),
    proc,
  };
}

// What Chrome's /json/list returns for a page holding a sandboxed about:srcdoc
// iframe (own process, own target, parentId = the page) and a service worker.
const PAGE = {
  id: "PAGE1",
  type: "page",
  url: "https://example.test/editor",
  title: "editor",
  webSocketDebuggerUrl: `${WS}/devtools/page/PAGE1`,
};
const FRAME = {
  id: "FRAME1",
  type: "iframe",
  url: "about:srcdoc",
  title: "about:srcdoc",
  parentId: "PAGE1",
  webSocketDebuggerUrl: `${WS}/devtools/page/FRAME1`,
};
const WORKER = {
  id: "SW1",
  type: "service_worker",
  url: "chrome-extension://abc/sw.js",
  title: "Service Worker",
  webSocketDebuggerUrl: `${WS}/devtools/page/SW1`,
};

async function harness() {
  vi.mocked(chromeModule.isChromeReachable).mockResolvedValue(true);
  vi.mocked(chromeModule.isChromeCdpReady).mockResolvedValue(true);
  vi.mocked(chromeModule.isOwnedChromeByCdp).mockResolvedValue(true);
  const state = makeBrowserState();
  state.profiles.set("player-one", {
    profile: (() => {
      const ctx = createBrowserRouteContext({ getState: () => state });
      return ctx.forProfile("player-one").profile;
    })(),
    running: runningChrome(123),
    lastTargetId: null,
    reconcile: null,
  });
  const ctx = createBrowserRouteContext({ getState: () => state });
  return { state, profile: ctx.forProfile("player-one") };
}

afterEach(() => {
  targetsMock.list = [];
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("frame targets in the managed browser (#625)", () => {
  it("lists tabs as pages only: an isolated iframe and a worker are not tabs", async () => {
    targetsMock.list = [PAGE, FRAME, WORKER];
    const { profile } = await harness();

    const tabs = await profile.listTabs();

    expect(tabs.map((tab) => tab.targetId)).toEqual(["PAGE1"]);
  });

  it("refuses an iframe's id by naming the tab it belongs to, and nothing sticks", async () => {
    targetsMock.list = [PAGE, FRAME, WORKER];
    const { profile, state } = await harness();

    const refused = profile.ensureTabAvailable("FRAME1");

    await expect(refused).rejects.toThrow(/^tab not found: "FRAME1" is not an open tab/);
    await expect(refused).rejects.toThrow(
      /It is an iframe \(about:srcdoc\) inside tab PAGE1 https:\/\/example\.test\/editor; snapshot that tab instead/,
    );
    await expect(refused).rejects.toThrow(/Open tabs: PAGE1 https:\/\/example\.test\/editor\./);
    expect(state.profiles.get("player-one")?.lastTargetId ?? null).toBeNull();

    // The next call with no targetId picks the page, not the refused frame.
    await expect(profile.ensureTabAvailable()).resolves.toMatchObject({ targetId: "PAGE1" });
  });

  it("still says tab not found, with the open tabs and no frame claim, for an id nothing lists", async () => {
    targetsMock.list = [PAGE, FRAME];
    const { profile } = await harness();

    const refused = profile.ensureTabAvailable("GHOST");

    await expect(refused).rejects.toThrow(/^tab not found: "GHOST" is not an open tab/);
    await expect(refused).rejects.toThrow(/Open tabs: PAGE1/);
    await expect(refused).rejects.not.toThrow(/inside tab/);
  });
});

describe("no usable tab in the managed browser", () => {
  it("says there is no tab to use and lists none, instead of a bare tab not found", async () => {
    // Listed, but with no debugger socket of its own, so it cannot be driven.
    const { webSocketDebuggerUrl: _socket, ...pageWithoutSocket } = PAGE;
    targetsMock.list = [pageWithoutSocket];
    const { profile } = await harness();

    const refused = profile.ensureTabAvailable();

    await expect(refused).rejects.toThrow(
      /^tab not found: there is no tab in this profile to use\. Open a page first \(action open\)\. Open tabs: none\.$/,
    );
  });
});
