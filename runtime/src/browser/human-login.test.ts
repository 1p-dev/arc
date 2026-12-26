import fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { textFromUnknown } from "../shared/unknown-text.js";
import { browserStopKey, isBrowserStopUnderWay } from "./browser-stops.js";
import type { BrowserTab } from "./client.js";
import {
  __testing,
  finishBrowserLogin,
  getBrowserLoginStatus,
  handleBrowserLoginHttpRequest,
  handleBrowserLoginUpgrade,
  startBrowserLogin,
  startBrowserObserve,
} from "./human-login.js";
import { hasVisualBrowserBackend, stopVisualBrowserBackend } from "./visual-browser-registry.js";

const browserStart = vi.fn(async () => {});
const browserStop = vi.fn(async () => {});
const browserTabs = vi.fn(async (): Promise<BrowserTab[]> => []);
const browserOpenTab = vi.fn(
  async (_baseUrl: string | undefined, url: string): Promise<BrowserTab> => ({
    targetId: "recovered-tab",
    title: "",
    type: "page",
    url,
  }),
);
const browserCloseTab = vi.fn(async () => {});
const browserNavigate = vi.fn(async () => ({ ok: true }));
const backendStop = vi.fn(async () => {});
const notifyHandBack = vi.fn(async () => {});
const notifyControlRequest = vi.fn(async () => {});
const onAutomationAttached = vi.fn(async () => {});
const pageWatcherDispose = vi.fn();
const pageWatcherCallbacks: Array<() => void | Promise<void>> = [];
const startPageWatcher = vi.fn(async (params: { onLastPageClosed: () => void | Promise<void> }) => {
  pageWatcherCallbacks.push(params.onLastPageClosed);
  return { dispose: pageWatcherDispose };
});
let downloadDir = "";
const startBackend = vi.fn(
  async (): Promise<{
    mode: "local" | "docker";
    noVncPort: number;
    noVncPassword?: string;
    cdpUrl: string;
    downloadDir: string;
    onAutomationAttached: typeof onAutomationAttached;
    stop: typeof backendStop;
  }> => ({
    mode: "local",
    noVncPort: 1,
    cdpUrl: "http://127.0.0.1:18801",
    downloadDir,
    onAutomationAttached,
    stop: backendStop,
  }),
);
const loadConfig = vi.fn(() => ({
  browser: {
    enabled: true,
    headless: true,
    profiles: {
      "client-one": { cdpPort: 18801, color: "#123456" },
    },
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  pageWatcherCallbacks.length = 0;
  downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-browser-downloads-"));
  __testing.setDepsForTest({
    browserStart: browserStart as never,
    browserStop: browserStop as never,
    browserTabs: browserTabs as never,
    browserOpenTab: browserOpenTab as never,
    browserCloseTab: browserCloseTab as never,
    browserNavigate: browserNavigate as never,
    loadConfig: loadConfig as never,
    notifyHandBack: notifyHandBack as never,
    notifyControlRequest: notifyControlRequest as never,
    startBackend: startBackend as never,
    startPageWatcher: startPageWatcher as never,
  });
});

afterEach(async () => {
  await __testing.reset();
  __testing.setDepsForTest(null);
  fs.rmSync(downloadDir, { recursive: true, force: true });
});

describe("human browser login", () => {
  it("configures Chromium to save completed downloads into the handoff directory", async () => {
    const send = vi.fn(async () => ({}));

    await __testing.applyVisualBrowserDownloadBehavior(send, "/data/browser/downloads/session");

    expect(send).toHaveBeenCalledWith("Browser.setDownloadBehavior", {
      behavior: "allow",
      downloadPath: "/data/browser/downloads/session",
      eventsEnabled: true,
    });
  });

  it("sets the persistent Chromium download preferences without losing existing settings", () => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-browser-profile-"));
    const preferencesDir = path.join(userDataDir, "Default");
    const preferencesPath = path.join(preferencesDir, "Preferences");
    fs.mkdirSync(preferencesDir, { recursive: true });
    fs.writeFileSync(
      preferencesPath,
      JSON.stringify({
        homepage: "https://example.com",
        download: { existing_setting: true },
      }),
    );
    try {
      __testing.prepareVisualBrowserDownloadPreferences(
        userDataDir,
        "/home/sandbox/.chrome/PlayerOne Downloads/session",
      );

      const preferences = JSON.parse(fs.readFileSync(preferencesPath, "utf8"));
      expect(preferences).toMatchObject({
        homepage: "https://example.com",
        download: {
          default_directory: "/home/sandbox/.chrome/PlayerOne Downloads/session",
          directory_upgrade: true,
          prompt_for_download: false,
          existing_setting: true,
        },
        savefile: {
          default_directory: "/home/sandbox/.chrome/PlayerOne Downloads/session",
        },
      });
      if (process.platform !== "win32") {
        expect(fs.statSync(preferencesPath).mode & 0o777).toBe(0o600);
      }
    } finally {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  it("redirects Docker's default Downloads folder into the managed session directory", async () => {
    const run = vi.fn<(command: string, args: string[], timeoutMs?: number) => Promise<string>>(async () => "");

    await __testing.configureDockerBrowserDownloadFallback(
      "docker",
      "container-id",
      "/home/sandbox/.chrome/PlayerOne Downloads/session",
      run,
    );

    expect(run).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledWith(
      "docker",
      expect.arrayContaining([
        "exec",
        "container-id",
        "player-one-download-fallback",
        "/home/sandbox/.chrome/PlayerOne Downloads/session",
      ]),
      10_000,
    );
    expect(run.mock.calls[0]?.[1]?.join(" ")).toContain('ln -s "$target" "$fallback"');
  });

  it("runs Docker handoffs with the same browser executable as normal automation", () => {
    const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-browser-runtime-"));
    const executablePath = path.join(runtimeRoot, "chrome");
    fs.writeFileSync(executablePath, "browser");
    fs.chmodSync(executablePath, 0o755);
    try {
      const runtime = __testing.resolveDockerBrowserRuntime({ executablePath } as never, "linux");
      const args = __testing.buildDockerBrowserLoginArgs({
        profile: { name: "client-one", cdpPort: 18801 } as never,
        image: "player-one-browser-login:test",
        userDataDir: "/data/browser/client-one",
        containerName: "player-one-browser-login-test",
        profileLabel: "player-one.browser-login.profile=client-one",
        noVncPassword: "a1B2c3D4",
        runtime,
      });

      expect(runtime).toEqual({
        hostDirectory: fs.realpathSync(runtimeRoot),
        containerExecutablePath: "/opt/player-one-browser-runtime/chrome",
      });
      expect(args).toContain("PLAYER_ONE_BROWSER_EXECUTABLE_PATH=/opt/player-one-browser-runtime/chrome");
      expect(args).toContain(`${fs.realpathSync(runtimeRoot)}:/opt/player-one-browser-runtime:ro`);
      expect(args).toContain("/data/browser/client-one:/home/sandbox/.chrome");
    } finally {
      fs.rmSync(runtimeRoot, { recursive: true, force: true });
    }
  });

  it("captures a PID-reuse-resistant host identity for Docker resource diagnostics", async () => {
    const run = vi.fn(async () => "4321");
    const readStartTimeTicks = vi.fn(() => "987654");

    await expect(
      __testing.resolveDockerBrowserProcessOwner(
        "docker",
        "container-id",
        "/data/browser/client-one",
        run,
        readStartTimeTicks,
      ),
    ).resolves.toEqual({
      rootPid: 4321,
      rootStartTimeTicks: "987654",
      userDataDir: "/data/browser/client-one",
    });
    expect(run).toHaveBeenCalledWith("docker", ["inspect", "--format", "{{.State.Pid}}", "container-id"], 10_000);
    expect(readStartTimeTicks).toHaveBeenCalledWith(4321);
  });

  describe.skipIf(process.platform === "win32")("window manager readiness", () => {
    let wmRoot = "";

    const stubWmctrl = (body: string) => {
      wmRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wmctrl-stub-"));
      const stub = path.join(wmRoot, "wmctrl");
      fs.writeFileSync(stub, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
      process.env.PLAYER_ONE_WMCTRL_PATH = stub;
    };

    afterEach(() => {
      delete process.env.PLAYER_ONE_WMCTRL_PATH;
      if (wmRoot) {
        fs.rmSync(wmRoot, { recursive: true, force: true });
      }
      wmRoot = "";
    });

    it("reports the window manager once openbox owns the display", async () => {
      stubWmctrl('echo "Name: Openbox"');

      await expect(__testing.waitForWindowManager(":9", 2_000)).resolves.toBe(true);
    });

    it("gives up rather than blocking the session when no window manager appears", async () => {
      // Without a window manager the maximise rule never fires, and the visual
      // browser has to come up degraded instead of hanging (#672).
      stubWmctrl('echo "Cannot get window manager info properties." >&2\nexit 1');

      await expect(__testing.waitForWindowManager(":9", 300)).resolves.toBe(false);
    });
  });

  it("keeps only the headed local handoff browser remotely controllable with zero windows", () => {
    const args = __testing.buildVisualBrowserExtraArgs([
      "--disable-background-networking",
      "--keep-alive-for-test",
      "--no-startup-window",
    ]);

    expect(args).toContain("--no-startup-window");
    expect(args.filter((arg) => arg === "--no-startup-window")).toHaveLength(1);
    expect(args).not.toContain("--keep-alive-for-test");
    expect(args).toContain("--start-maximized");
  });

  it("stops the Docker handoff gracefully so Chromium can flush its profile", async () => {
    const order: string[] = [];
    const requestBrowserClose = vi.fn(async () => {
      order.push("browser-close");
    });
    const run = vi.fn(async () => "container-id");
    run.mockImplementation(async () => {
      order.push("docker-stop");
      return "container-id";
    });

    await __testing.stopDockerBrowserLoginContainer("docker", "container-id", run, requestBrowserClose);

    expect(requestBrowserClose).toHaveBeenCalledOnce();
    expect(order).toEqual(["browser-close", "docker-stop"]);
    expect(run).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledWith("docker", ["stop", "--time", "15", "container-id"], 20_000);
  });

  it("still stops the Docker handoff when the CDP close request fails", async () => {
    const requestBrowserClose = vi.fn(async () => {
      throw new Error("CDP closed early");
    });
    const run = vi.fn(async () => "container-id");

    await __testing.stopDockerBrowserLoginContainer("docker", "container-id", run, requestBrowserClose);

    expect(run).toHaveBeenCalledWith("docker", ["stop", "--time", "15", "container-id"], 20_000);
  });

  it("force-removes a Docker handoff only when graceful stop fails", async () => {
    const run = vi
      .fn<(command: string, args: string[], timeoutMs?: number) => Promise<string>>()
      .mockRejectedValueOnce(new Error("stop failed"))
      .mockResolvedValueOnce("container-id");

    await __testing.stopDockerBrowserLoginContainer("docker", "container-id", run);

    expect(run).toHaveBeenNthCalledWith(1, "docker", ["stop", "--time", "15", "container-id"], 20_000);
    expect(run).toHaveBeenNthCalledWith(2, "docker", ["rm", "-f", "container-id"]);
  });

  it("fails Docker handoff cleanup when the container survives stop and force removal", async () => {
    const run = vi
      .fn<(command: string, args: string[], timeoutMs?: number) => Promise<string>>()
      .mockRejectedValueOnce(new Error("stop failed"))
      .mockRejectedValueOnce(new Error("remove failed"))
      .mockResolvedValueOnce("container-id");

    await expect(__testing.stopDockerBrowserLoginContainer("docker", "container-id", run)).rejects.toThrow(
      "container-id",
    );
  });

  it("accepts a Docker handoff that disappeared during graceful shutdown", async () => {
    const run = vi
      .fn<(command: string, args: string[], timeoutMs?: number) => Promise<string>>()
      .mockRejectedValueOnce(new Error("container already exited"))
      .mockRejectedValueOnce(new Error("container no longer exists"))
      .mockResolvedValueOnce("");

    await expect(__testing.stopDockerBrowserLoginContainer("docker", "container-id", run)).resolves.toBeUndefined();
  });

  it("waits for noVNC HTTP assets instead of accepting an open port", async () => {
    let attempts = 0;
    const upstream = createServer((_req, res) => {
      attempts += 1;
      if (attempts < 3) {
        res.statusCode = 503;
        res.end("starting");
        return;
      }
      res.end("ready");
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as AddressInfo).port;
    try {
      await expect(__testing.waitForNoVncHttp(upstreamPort, 2_000)).resolves.toBeUndefined();
      expect(attempts).toBe(3);
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it("hands a managed profile to a person, then resumes automation", async () => {
    const info = await startBrowserLogin({
      profile: "client-one",
      startUrl: "https://accounts.example.test",
    });

    expect(browserStop).toHaveBeenCalledWith(undefined, { profile: "client-one" });
    expect(startBackend).toHaveBeenCalledWith(
      expect.objectContaining({
        profile: expect.objectContaining({ name: "client-one" }),
        startUrl: "https://accounts.example.test",
      }),
    );
    expect(info.path).toMatch(/^\/v1\/browser-login\/[A-Za-z0-9_-]+\/$/);
    expect(getBrowserLoginStatus("client-one")).toMatchObject({ active: true });
    expect(browserStart.mock.invocationCallOrder[0]).toBeLessThan(
      browserTabs.mock.invocationCallOrder.at(-1) ?? Number.POSITIVE_INFINITY,
    );
    expect(browserTabs).toHaveBeenCalledWith(undefined, { profile: "client-one" });
    expect(browserNavigate).toHaveBeenCalledWith(undefined, {
      profile: "client-one",
      url: "https://accounts.example.test",
    });
    expect(browserOpenTab.mock.invocationCallOrder[0]).toBeLessThan(
      browserNavigate.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );

    await expect(finishBrowserLogin({ profile: "client-one", resumeAutomation: true })).resolves.toEqual({
      ok: true,
      profile: "client-one",
      resumed: true,
    });
    expect(browserStart).toHaveBeenCalledWith(undefined, { profile: "client-one" });
    expect(backendStop).not.toHaveBeenCalled();
    expect(getBrowserLoginStatus("client-one")).toMatchObject({
      active: false,
      viewOnly: true,
      profile: "client-one",
    });
  });

  it("keeps the profile to itself from the stop until the window is registered, and again while it closes", async () => {
    const held = () => isBrowserStopUnderWay(browserStopKey({ name: "client-one", cdpUrl: "http://127.0.0.1:18801" }));
    const seen: Array<[string, boolean]> = [];
    const note = (step: string) => void seen.push([step, held()]);
    browserStop.mockImplementationOnce(async () => {
      await Promise.resolve();
      note("stop");
    });
    const start = startBackend.getMockImplementation()!;
    startBackend.mockImplementationOnce(async () => {
      note("window starting");
      return await start();
    });
    browserStart.mockImplementationOnce(async () => {
      // The hold ends a moment after the window is registered; this call would wait for it.
      await expect.poll(held).toBe(false);
      note(hasVisualBrowserBackend("client-one") ? "window registered" : "no window");
    });
    await startBrowserLogin({ profile: "client-one" });
    backendStop.mockImplementationOnce(async () => {
      await Promise.resolve();
      note("window closing");
    });
    await finishBrowserLogin({ profile: "client-one", resumeAutomation: false });

    expect(seen).toEqual([
      ["stop", true],
      ["window starting", true],
      ["window registered", false],
      ["window closing", true],
    ]);
  });

  it("returns the same live handoff when start is repeated", async () => {
    const first = await startBrowserLogin({ profile: "client-one" });
    const second = await startBrowserLogin({ profile: "client-one" });

    expect(second.path).toBe(first.path);
    expect(startBackend).toHaveBeenCalledOnce();
    expect(browserNavigate).not.toHaveBeenCalled();
  });

  it("reopens one visible page when concurrent repeated handoffs find zero pages", async () => {
    browserTabs.mockResolvedValueOnce([
      {
        targetId: "initial-tab",
        title: "Initial page",
        type: "page",
        url: "https://example.test",
      },
    ]);
    const first = await startBrowserLogin({
      profile: "client-one",
      startUrl: "https://example.test",
    });
    browserTabs.mockReset().mockResolvedValue([]);
    browserOpenTab.mockClear();

    const [second, third] = await Promise.all([
      startBrowserLogin({ profile: "client-one" }),
      startBrowserLogin({ profile: "client-one" }),
    ]);

    expect(second.path).toBe(first.path);
    expect(third.path).toBe(first.path);
    expect(browserOpenTab).toHaveBeenCalledOnce();
    expect(browserOpenTab).toHaveBeenCalledWith(undefined, "about:blank", {
      profile: "client-one",
    });
    expect(startBackend).toHaveBeenCalledOnce();
  });

  it("closes pages Chromium restores while recovering from zero windows", async () => {
    browserTabs.mockResolvedValueOnce([
      {
        targetId: "initial-tab",
        title: "Initial page",
        type: "page",
        url: "https://example.test/initial",
      },
    ]);
    await startBrowserLogin({ profile: "client-one" });
    browserTabs.mockReset();
    browserNavigate.mockClear();
    browserTabs.mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        targetId: "recovered-tab",
        title: "",
        type: "page",
        url: "about:blank",
      },
      {
        targetId: "restored-tab",
        title: "Previous page",
        type: "page",
        url: "https://example.test/previous",
      },
    ]);

    await startBrowserLogin({ profile: "client-one" });

    expect(browserCloseTab).toHaveBeenCalledOnce();
    expect(browserCloseTab).toHaveBeenCalledWith(undefined, "restored-tab", {
      profile: "client-one",
    });
    expect(browserNavigate).not.toHaveBeenCalled();
  });

  it("reopens a visible page when hand-back finds the last window closed", async () => {
    browserTabs.mockResolvedValueOnce([
      {
        targetId: "login-tab",
        title: "Login",
        type: "page",
        url: "https://accounts.example.test",
      },
    ]);
    await startBrowserLogin({
      profile: "client-one",
      startUrl: "https://accounts.example.test",
    });
    browserTabs.mockReset().mockResolvedValue([]);
    browserOpenTab.mockClear();

    await finishBrowserLogin({ profile: "client-one", resumeAutomation: true });

    expect(browserOpenTab).toHaveBeenCalledOnce();
    expect(browserOpenTab).toHaveBeenCalledWith(undefined, "about:blank", {
      profile: "client-one",
    });
    expect(getBrowserLoginStatus("client-one")).toMatchObject({
      active: false,
      viewOnly: true,
    });
  });

  it("hands control back automatically when the final page closes", async () => {
    browserTabs.mockResolvedValueOnce([
      {
        targetId: "login-tab",
        title: "Login",
        type: "page",
        url: "https://accounts.example.test",
      },
    ]);
    await startBrowserLogin({
      profile: "client-one",
      agentSessionKey: "agent:main:aa:test-project",
    });
    browserTabs.mockReset().mockResolvedValue([]);
    browserOpenTab.mockClear();

    await pageWatcherCallbacks[0]?.();

    expect(browserOpenTab).toHaveBeenCalledOnce();
    expect(browserOpenTab).toHaveBeenCalledWith(undefined, "about:blank", {
      profile: "client-one",
    });
    expect(notifyHandBack).toHaveBeenCalledOnce();
    expect(notifyHandBack).toHaveBeenCalledWith({
      sessionKey: "agent:main:aa:test-project",
      profile: "client-one",
      idempotencyKey: expect.stringMatching(/^browser-handback:client-one:\d+:1$/),
    });
    expect(getBrowserLoginStatus("client-one")).toMatchObject({
      active: false,
      viewOnly: true,
    });
  });

  it("does not duplicate hand-back when the final-page event races the button", async () => {
    const info = await startBrowserLogin({
      profile: "client-one",
      agentSessionKey: "agent:main:aa:test-project",
    });
    const gateway = createServer((req, res) => {
      if (!handleBrowserLoginHttpRequest(req, res)) {
        res.statusCode = 404;
        res.end();
      }
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    const gatewayPort = (gateway.address() as AddressInfo).port;
    try {
      const automatic = pageWatcherCallbacks[0]?.();
      const manual = fetch(`http://127.0.0.1:${gatewayPort}${info.path}hand-back`, {
        method: "POST",
      });
      const [, response] = await Promise.all([automatic, manual]);

      expect(response.status).toBe(200);
      expect(notifyHandBack).toHaveBeenCalledOnce();
      expect(getBrowserLoginStatus("client-one")).toMatchObject({
        active: false,
        viewOnly: true,
      });
    } finally {
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
    }
  });

  it("does not hand back while the visible backend is explicitly stopping", async () => {
    let releaseStop: (() => void) | undefined;
    backendStop.mockImplementationOnce(
      async () =>
        await new Promise<void>((resolve) => {
          releaseStop = resolve;
        }),
    );
    await startBrowserLogin({
      profile: "client-one",
      agentSessionKey: "agent:main:aa:test-project",
    });
    browserOpenTab.mockClear();

    const stopping = finishBrowserLogin({
      profile: "client-one",
      resumeAutomation: false,
    });
    await pageWatcherCallbacks[0]?.();

    expect(browserOpenTab).not.toHaveBeenCalled();
    expect(notifyHandBack).not.toHaveBeenCalled();
    releaseStop?.();
    await stopping;
    expect(pageWatcherDispose).toHaveBeenCalledOnce();
    expect(getBrowserLoginStatus("client-one")).toBeNull();
  });

  it("ignores final-page events from a replaced visual backend", async () => {
    await startBrowserLogin({
      profile: "client-one",
      agentSessionKey: "agent:main:aa:test-project",
    });
    const oldBackendCallback = pageWatcherCallbacks[0];
    await stopVisualBrowserBackend("client-one");
    await startBrowserLogin({
      profile: "client-one",
      agentSessionKey: "agent:main:aa:test-project",
    });
    notifyHandBack.mockClear();

    await oldBackendCallback?.();

    expect(notifyHandBack).not.toHaveBeenCalled();
    expect(getBrowserLoginStatus("client-one")).toMatchObject({
      active: true,
      viewOnly: false,
    });
  });

  it("reopens one visible page when concurrent observers find zero pages", async () => {
    browserTabs.mockResolvedValueOnce([
      {
        targetId: "initial-tab",
        title: "Initial page",
        type: "page",
        url: "https://example.test",
      },
    ]);
    const first = await startBrowserObserve({
      profile: "client-one",
      startUrl: "https://example.test",
    });
    browserTabs.mockReset().mockResolvedValue([]);
    browserOpenTab.mockClear();

    const [second, third] = await Promise.all([
      startBrowserObserve({ profile: "client-one" }),
      startBrowserObserve({ profile: "client-one" }),
    ]);

    expect(second.path).toBe(first.path);
    expect(third.path).toBe(first.path);
    expect(browserOpenTab).toHaveBeenCalledOnce();
    expect(startBackend).toHaveBeenCalledOnce();
  });

  it("does not create an observer token while a person owns browser input", async () => {
    await startBrowserLogin({ profile: "client-one" });

    await expect(startBrowserObserve({ profile: "client-one" })).rejects.toThrow(
      'Call start_login for profile "client-one" to get the existing session link',
    );
    expect(startBackend).toHaveBeenCalledOnce();
  });

  it("keeps one visible browser running for view-only observation and control handoff", async () => {
    const observer = await startBrowserObserve({
      profile: "client-one",
      startUrl: "https://example.test",
      agentSessionKey: "agent:main:aa:test-project",
    });

    expect(observer).toMatchObject({
      active: false,
      viewOnly: true,
      canRequestControl: true,
      controlRequested: false,
    });
    expect(observer.url).toContain("mode=observe");
    expect(startBackend).toHaveBeenCalledOnce();

    const control = await startBrowserLogin({
      profile: "client-one",
      agentSessionKey: "agent:main:aa:test-project",
    });

    expect(control).toMatchObject({ active: true, viewOnly: false });
    expect(control.url).not.toContain("mode=observe");
    expect(control.path.split("?")[0]).toBe(observer.path.split("?")[0]);
    expect(startBackend).toHaveBeenCalledOnce();
    expect(backendStop).not.toHaveBeenCalled();
  });

  it("opens a later observer on the profile's current page", async () => {
    browserTabs.mockResolvedValueOnce([
      {
        targetId: "tab-1",
        title: "Current task",
        type: "page",
        url: "https://example.test/current-step",
      },
    ]);

    await startBrowserObserve({ profile: "client-one" });

    expect(startBackend).toHaveBeenCalledWith(
      expect.objectContaining({ startUrl: "https://example.test/current-step" }),
    );
    expect(browserNavigate).toHaveBeenCalledWith(undefined, {
      profile: "client-one",
      url: "https://example.test/current-step",
    });
  });

  it("can explicitly stop a view-only browser session", async () => {
    await startBrowserObserve({ profile: "client-one" });

    await expect(finishBrowserLogin({ profile: "client-one", resumeAutomation: false })).resolves.toEqual({
      ok: true,
      profile: "client-one",
      resumed: false,
    });
    expect(backendStop).toHaveBeenCalledOnce();
    expect(getBrowserLoginStatus("client-one")).toBeNull();
  });

  it("refreshes a retained observer capability when its visual backend is restarted", async () => {
    const firstUpstream = createServer((_req, res) => res.end("first-backend"));
    const secondUpstream = createServer((_req, res) => res.end("second-backend"));
    await new Promise<void>((resolve) => firstUpstream.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => secondUpstream.listen(0, "127.0.0.1", resolve));
    const firstPort = (firstUpstream.address() as AddressInfo).port;
    const secondPort = (secondUpstream.address() as AddressInfo).port;
    const replacementDownloadDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-browser-replacement-downloads-"));
    startBackend
      .mockResolvedValueOnce({
        mode: "local",
        noVncPort: firstPort,
        noVncPassword: "old-pass",
        cdpUrl: "http://127.0.0.1:18801",
        downloadDir,
        onAutomationAttached,
        stop: backendStop,
      })
      .mockResolvedValueOnce({
        mode: "docker",
        noVncPort: secondPort,
        noVncPassword: "old-pass",
        cdpUrl: "http://127.0.0.1:18801",
        downloadDir: replacementDownloadDir,
        onAutomationAttached,
        stop: backendStop,
      });
    const gateway = createServer((req, res) => {
      if (!handleBrowserLoginHttpRequest(req, res)) {
        res.statusCode = 404;
        res.end();
      }
    });
    try {
      const observer = await startBrowserObserve({ profile: "client-one" });
      await stopVisualBrowserBackend("client-one");
      const control = await startBrowserLogin({ profile: "client-one" });
      await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
      const gatewayPort = (gateway.address() as AddressInfo).port;

      expect(control.path.split("?")[0]).toBe(observer.path.split("?")[0]);
      expect(control).toMatchObject({ mode: "docker", downloadDir: replacementDownloadDir });
      const redirect = await fetch(`http://127.0.0.1:${gatewayPort}${control.path}`, {
        redirect: "manual",
      });
      expect(redirect.headers.get("location")).toContain("old-pass");
      const viewer = await fetch(`http://127.0.0.1:${gatewayPort}${control.path}vnc.html`);
      await expect(viewer.text()).resolves.toBe("second-backend");
    } finally {
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
      await new Promise<void>((resolve) => firstUpstream.close(() => resolve()));
      await new Promise<void>((resolve) => secondUpstream.close(() => resolve()));
      fs.rmSync(replacementDownloadDir, { recursive: true, force: true });
    }
  });

  it("rotates the capability when a restarted backend has a new noVNC password", async () => {
    startBackend
      .mockResolvedValueOnce({
        mode: "local",
        noVncPort: 6080,
        noVncPassword: "first-pass",
        cdpUrl: "http://127.0.0.1:18801",
        downloadDir,
        onAutomationAttached,
        stop: backendStop,
      })
      .mockResolvedValueOnce({
        mode: "local",
        noVncPort: 6081,
        noVncPassword: "second-pass",
        cdpUrl: "http://127.0.0.1:18801",
        downloadDir,
        onAutomationAttached,
        stop: backendStop,
      });

    const observer = await startBrowserObserve({ profile: "client-one" });
    await stopVisualBrowserBackend("client-one");
    const control = await startBrowserLogin({ profile: "client-one" });

    expect(control.path.split("?")[0]).not.toBe(observer.path.split("?")[0]);
    expect(getBrowserLoginStatus("client-one")).toMatchObject({
      active: true,
      viewOnly: false,
    });
  });

  it("keeps a view-only session retryable when its browser tree does not stop", async () => {
    backendStop.mockRejectedValueOnce(new Error("browser tree is still alive"));
    await startBrowserObserve({ profile: "client-one" });

    await expect(finishBrowserLogin({ profile: "client-one", resumeAutomation: false })).rejects.toThrow(
      "browser tree is still alive",
    );

    expect(getBrowserLoginStatus("client-one")).toMatchObject({
      active: false,
      viewOnly: true,
      profile: "client-one",
    });
  });

  it("returns browser control and wakes the originating agent", async () => {
    const info = await startBrowserLogin({
      profile: "client-one",
      agentSessionKey: "agent:main:aa:test-project",
    });
    const gateway = createServer((req, res) => {
      if (!handleBrowserLoginHttpRequest(req, res)) {
        res.statusCode = 404;
        res.end();
      }
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    const gatewayPort = (gateway.address() as AddressInfo).port;
    try {
      const response = await fetch(`http://127.0.0.1:${gatewayPort}${info.path}hand-back`, {
        method: "POST",
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      await expect(response.json()).resolves.toMatchObject({
        ok: true,
        profile: "client-one",
        resumed: true,
        notified: true,
      });
      expect(backendStop).not.toHaveBeenCalled();
      expect(browserStart).toHaveBeenCalledWith(undefined, { profile: "client-one" });
      expect(notifyHandBack).toHaveBeenCalledWith({
        sessionKey: "agent:main:aa:test-project",
        profile: "client-one",
        idempotencyKey: expect.stringMatching(/^browser-handback:client-one:\d+:1$/),
      });
      expect(getBrowserLoginStatus("client-one")).toMatchObject({
        active: false,
        viewOnly: true,
        canRequestControl: true,
        profile: "client-one",
      });

      await startBrowserLogin({ profile: "client-one" });
      const secondResponse = await fetch(`http://127.0.0.1:${gatewayPort}${info.path}hand-back`, {
        method: "POST",
      });
      expect(secondResponse.status).toBe(200);
      expect(notifyHandBack).toHaveBeenLastCalledWith({
        sessionKey: "agent:main:aa:test-project",
        profile: "client-one",
        idempotencyKey: expect.stringMatching(/^browser-handback:client-one:\d+:2$/),
      });
      expect(notifyHandBack).toHaveBeenCalledTimes(2);
    } finally {
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
    }
  });

  it("asks the originating agent to make an observer interactive", async () => {
    const info = await startBrowserObserve({
      profile: "client-one",
      agentSessionKey: "agent:main:aa:test-project",
    });
    const gateway = createServer((req, res) => {
      if (!handleBrowserLoginHttpRequest(req, res)) {
        res.statusCode = 404;
        res.end();
      }
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    const gatewayPort = (gateway.address() as AddressInfo).port;
    const requestUrl = `http://127.0.0.1:${gatewayPort}${info.path.split("?")[0]}request-control`;
    try {
      const first = await fetch(requestUrl, { method: "POST" });
      expect(first.status).toBe(200);
      await expect(first.json()).resolves.toMatchObject({
        ok: true,
        requested: true,
        notified: true,
      });
      expect(notifyControlRequest).toHaveBeenCalledWith({
        sessionKey: "agent:main:aa:test-project",
        profile: "client-one",
        idempotencyKey: expect.stringMatching(/^browser-control-request:client-one:\d+:1$/),
      });
      expect(getBrowserLoginStatus("client-one")).toMatchObject({
        viewOnly: true,
        controlRequested: true,
      });

      const repeated = await fetch(requestUrl, { method: "POST" });
      await expect(repeated.json()).resolves.toMatchObject({
        ok: true,
        requested: true,
        notified: false,
      });
      expect(notifyControlRequest).toHaveBeenCalledOnce();

      await startBrowserLogin({ profile: "client-one" });
      expect(getBrowserLoginStatus("client-one")).toMatchObject({
        active: true,
        viewOnly: false,
        controlRequested: false,
      });
    } finally {
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
    }
  });

  it("reports whether one browser preview capability is still live", async () => {
    const info = await startBrowserLogin({ profile: "client-one" });
    const gateway = createServer((req, res) => {
      if (!handleBrowserLoginHttpRequest(req, res)) {
        res.statusCode = 404;
        res.end();
      }
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    const gatewayPort = (gateway.address() as AddressInfo).port;
    const statusUrl = `http://127.0.0.1:${gatewayPort}${info.path}status`;
    try {
      const active = await fetch(statusUrl);
      expect(active.status).toBe(200);
      expect(active.headers.get("access-control-allow-origin")).toBe("*");
      await expect(active.json()).resolves.toEqual({
        active: true,
        viewOnly: false,
        canRequestControl: false,
        controlRequested: false,
        downloads: [],
      });

      const preflight = await fetch(statusUrl, {
        method: "OPTIONS",
        headers: {
          Origin: "http://localhost:3248",
          "Access-Control-Request-Method": "GET",
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
      expect(preflight.headers.get("access-control-allow-methods")).toContain("GET");

      await stopVisualBrowserBackend("client-one");

      const stopped = await fetch(statusUrl);
      expect(stopped.status).toBe(410);
      await expect(stopped.json()).resolves.toEqual({
        active: false,
        viewOnly: false,
        canRequestControl: false,
        controlRequested: false,
        downloads: [],
      });
    } finally {
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
    }
  });

  it("lists and streams completed remote-browser downloads through the handoff capability", async () => {
    fs.writeFileSync(path.join(downloadDir, "quarterly report.csv"), "name,value\nPlayerOne,42\n");
    fs.writeFileSync(path.join(downloadDir, "still-downloading.zip.crdownload"), "partial");
    fs.mkdirSync(path.join(downloadDir, "folder"));
    const info = await startBrowserLogin({ profile: "client-one" });
    expect(info).toMatchObject({
      downloadDir,
      downloads: [
        expect.objectContaining({
          name: "quarterly report.csv",
          sourcePath: path.resolve(downloadDir, "quarterly report.csv"),
        }),
      ],
    });
    const gateway = createServer((req, res) => {
      if (!handleBrowserLoginHttpRequest(req, res)) {
        res.statusCode = 404;
        res.end();
      }
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    const gatewayPort = (gateway.address() as AddressInfo).port;
    const origin = `http://127.0.0.1:${gatewayPort}`;
    try {
      const status = await fetch(`${origin}${info.path}status`);
      const body = (await status.json()) as {
        downloads: Array<{ name: string; size: number; modifiedAt: string; url: string }>;
      };
      expect(body.downloads).toEqual([
        expect.objectContaining({
          name: "quarterly report.csv",
          size: 24,
          url: `${info.path}downloads/quarterly%20report.csv`,
        }),
      ]);
      expect(Number.isNaN(Date.parse(body.downloads[0]?.modifiedAt ?? ""))).toBe(false);
      expect(body.downloads[0]).not.toHaveProperty("sourcePath");

      const downloaded = await fetch(`${origin}${body.downloads[0]?.url}`);
      expect(downloaded.status).toBe(200);
      expect(downloaded.headers.get("access-control-allow-origin")).toBe("*");
      expect(downloaded.headers.get("content-type")).toBe("application/octet-stream");
      expect(downloaded.headers.get("content-disposition")).toContain('filename="quarterly report.csv"');
      expect(downloaded.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await downloaded.text()).toBe("name,value\nPlayerOne,42\n");

      const head = await fetch(`${origin}${body.downloads[0]?.url}`, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-length")).toBe("24");

      const traversal = await fetch(`${origin}${info.path}downloads/..%5Csecret`);
      expect(traversal.status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
    }
  });

  it("proxies noVNC assets through the gateway path", async () => {
    const upstream = createServer((req, res) => {
      if (req.url === "/vnc.html") {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end("<html><head><title>noVNC</title></head><body></body></html>");
        return;
      }
      res.setHeader("Content-Type", "text/plain");
      res.end(`upstream:${req.url}`);
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as AddressInfo).port;
    startBackend.mockResolvedValueOnce({
      mode: "docker",
      noVncPort: upstreamPort,
      noVncPassword: "a1B2c3D4",
      cdpUrl: "http://127.0.0.1:18801",
      downloadDir,
      onAutomationAttached,
      stop: backendStop,
    });
    const info = await startBrowserLogin({ profile: "client-one" });

    const gateway = createServer((req, res) => {
      if (!handleBrowserLoginHttpRequest(req, res)) {
        res.statusCode = 404;
        res.end();
      }
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    const gatewayPort = (gateway.address() as AddressInfo).port;
    try {
      const redirect = await fetch(`http://127.0.0.1:${gatewayPort}${info.path}`, {
        redirect: "manual",
      });
      expect(redirect.status).toBe(302);
      const location = redirect.headers.get("location") ?? "";
      expect(location).toContain("vnc.html?");
      expect(location).toContain("autoconnect=1");
      expect(location).toContain("reconnect=1");
      expect(location).toContain("resize=remote");
      expect(location).toContain("view_only=0");
      expect(location).toContain("path=v1%2Fbrowser-login%2F");
      expect(location).toContain("#password=a1B2c3D4");
      expect(location.slice(0, location.indexOf("#"))).not.toContain("a1B2c3D4");

      const asset = await fetch(`http://127.0.0.1:${gatewayPort}${info.path}app/ui.js`);
      expect(await asset.text()).toBe("upstream:/app/ui.js");

      const viewer = await fetch(`http://127.0.0.1:${gatewayPort}${info.path}vnc.html`);
      expect(await viewer.text()).toContain('src="app/player-one-clipboard.js"');
      expect(viewer.headers.get("cache-control")).toBe("no-store");

      const bridge = await fetch(`http://127.0.0.1:${gatewayPort}${info.path}app/player-one-clipboard.js`);
      expect(bridge.headers.get("content-type")).toContain("text/javascript");
      const bridgeSource = await bridge.text();
      expect(bridgeSource).toContain('const CHANNEL = "player-one.browser.clipboard.v1"');
      expect(bridgeSource).toContain("let allowInput = true");
      expect(bridgeSource).toContain('window.addEventListener(\n  "keydown"');
      expect(bridgeSource).toContain("navigator.clipboard.readText()");
      expect(bridgeSource).toContain("navigator.clipboard.writeText(text)");
      expect(bridgeSource).toContain('sendRemoteControlShortcut(rfb, 0x0063, "KeyC")');
      expect(bridgeSource).not.toContain("if (!allowInput || !text) return;");
      expect(bridgeSource).toContain('sendRemoteControlShortcut(rfb, 0x0076, "KeyV")');
      expect(bridgeSource).toContain("copyRequestedRemoteText(event.detail.text)");
      // #640: a viewer without control must be told why the shortcut did nothing,
      // and a refused clipboard write must be reported rather than swallowed.
      expect(bridgeSource).toContain('send("clipboard-needs-control", { intent: "paste" })');
      // Copy OUT reaches the remote even while watching; noVNC drops sendKey under
      // viewOnly, so the copy shortcut goes through the temporary-flip helper.
      expect(bridgeSource).toContain("function sendRemoteCopyShortcut(rfb)");
      expect(bridgeSource).toContain("sendRemoteCopyShortcut(rfb);");
      expect(bridgeSource).toContain('send("clipboard-blocked", { intent: "copy" })');
      expect(bridgeSource).not.toContain("// The wide-preview Copy button remains available");
      expect(bridgeSource).not.toContain("void copyRemoteTextToSystemClipboard(event.detail.text)");
      expect(bridgeSource).toContain("rfb.viewOnly = !allowInput");
      expect(bridgeSource).toContain('message.action === "refresh-control"');
      expect(bridgeSource).toContain("applyStatusControlState(payload)");
      expect(bridgeSource).toContain('const DOWNLOAD_STATUS_URL = new URL("status"');
      expect(bridgeSource).toContain('tray.id = "player_one_browser_downloads"');
      expect(bridgeSource).toContain("void pollDownloads()");
    } finally {
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it("opens observer links in noVNC view-only mode", async () => {
    const upstream = createServer((_req, res) => {
      res.end("ready");
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as AddressInfo).port;
    startBackend.mockResolvedValueOnce({
      mode: "docker",
      noVncPort: upstreamPort,
      cdpUrl: "http://127.0.0.1:18801",
      downloadDir,
      onAutomationAttached,
      stop: backendStop,
    });
    const info = await startBrowserObserve({ profile: "client-one" });
    const gateway = createServer((req, res) => {
      if (!handleBrowserLoginHttpRequest(req, res)) {
        res.statusCode = 404;
        res.end();
      }
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    const gatewayPort = (gateway.address() as AddressInfo).port;
    try {
      const response = await fetch(`http://127.0.0.1:${gatewayPort}${info.path}`, {
        redirect: "manual",
      });
      expect(response.headers.get("location")).toContain("view_only=1");
      const bridge = await fetch(
        `http://127.0.0.1:${gatewayPort}${info.path.split("?")[0]}app/player-one-clipboard.js`,
      );
      const bridgeSource = await bridge.text();
      expect(bridgeSource).toContain("let allowInput = false");
      expect(bridgeSource).toContain("cursor: not-allowed !important");
      expect(bridgeSource).toContain('if (!allowInput) send("control-cue")');
      expect(bridgeSource).toContain("applyStatusControlState(payload)");
      expect(bridgeSource).toContain("rfb._requestRemoteResize()");
      expect(bridgeSource).toContain("rfb.viewOnly = false");
      expect(bridgeSource).toContain("rfb.viewOnly = wasViewOnly");
    } finally {
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it("proxies the noVNC WebSocket through the same gateway path", async () => {
    const upstream = createServer();
    const upstreamSockets = new WebSocketServer({ server: upstream });
    upstreamSockets.on("connection", (socket) => {
      socket.on("message", (message) => socket.send(`upstream:${textFromUnknown(message)}`));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as AddressInfo).port;
    startBackend.mockResolvedValueOnce({
      mode: "local",
      noVncPort: upstreamPort,
      cdpUrl: "http://127.0.0.1:18801",
      downloadDir,
      onAutomationAttached,
      stop: backendStop,
    });
    const info = await startBrowserLogin({ profile: "client-one" });

    const gateway = createServer();
    gateway.on("upgrade", (req, socket, head) => {
      if (!handleBrowserLoginUpgrade(req, socket, head)) {
        socket.destroy();
      }
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    const gatewayPort = (gateway.address() as AddressInfo).port;
    const client = new WebSocket(`ws://127.0.0.1:${gatewayPort}${info.path}websockify`);
    try {
      await new Promise<void>((resolve, reject) => {
        client.once("open", () => resolve());
        client.once("error", reject);
      });
      client.send("hello");
      await expect(
        new Promise<string>((resolve, reject) => {
          client.once("message", (message) => resolve(textFromUnknown(message)));
          client.once("error", reject);
        }),
      ).resolves.toBe("upstream:hello");
    } finally {
      client.close();
      upstreamSockets.close();
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});
