import { describe, expect, it, vi } from "vitest";
import { createTaggedLogger } from "../logging/tagged-log.js";
import { createBootJobs } from "./boot-jobs.js";
import { createGatewayCloseHandler } from "./server-close.js";

let channelPlugins: Array<{ id: string }> = [];

vi.mock("../channels/plugins/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../channels/plugins/index.js")>()),
  listChannelPlugins: () => channelPlugins,
}));

vi.mock("../hooks/gmail-watcher.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../hooks/gmail-watcher.js")>()),
  stopGmailWatcher: vi.fn(async () => undefined),
}));

function createCloseParams(overrides: Partial<Parameters<typeof createGatewayCloseHandler>[0]>) {
  return {
    bootJobs: { stop: vi.fn(async () => ({ timedOut: false, running: [] })) },
    bonjourStop: null,
    tailscaleCleanup: null,
    canvasHost: null,
    canvasHostServer: null,
    stopChannel: vi.fn(async () => undefined),
    pluginServices: null,
    cron: { stop: vi.fn() },
    sentryRunner: { stop: vi.fn() } as never,
    resourceMonitor: { stop: vi.fn(), updateConfig: vi.fn() },
    resourceGovernor: { stop: vi.fn(), updateConfig: vi.fn() },
    noteCleanShutdown: vi.fn(),
    resourcePressureUnsub: null,
    resourceDiskUnsub: null,
    governorNoticesUnsub: null,
    governorPostureUnsub: null,
    updateCheckStop: null,
    sessionInputStop: vi.fn(),
    nodePresenceTimers: new Map(),
    broadcast: vi.fn(),
    tickInterval: setInterval(() => undefined, 60_000),
    maintenanceScheduler: { stop: vi.fn(async () => ({ timedOut: false, running: [] })) },
    agentUnsub: null,
    heartbeatUnsub: null,
    transcriptUnsub: null,
    lifecycleUnsub: null,
    chatRunState: { clear: vi.fn() },
    clients: new Set(),
    configReloader: { stop: vi.fn(async () => undefined) },
    browserControl: null,
    wss: { close: (cb: () => void) => cb() } as never,
    httpServer: {
      close: (cb: (err?: Error | null) => void) => cb(null),
      closeIdleConnections: vi.fn(),
    } as never,
    ...overrides,
  } as Parameters<typeof createGatewayCloseHandler>[0];
}

describe("createGatewayCloseHandler", () => {
  it("stops callback producers before consumers and unsubscribes lifecycle listeners", async () => {
    channelPlugins = [];
    const cronStop = vi.fn();
    const sessionInputStop = vi.fn();
    const lifecycleUnsub = vi.fn();
    const close = createGatewayCloseHandler(
      createCloseParams({
        cron: { stop: cronStop },
        sessionInputStop,
        lifecycleUnsub,
      }),
    );

    await close({ reason: "test shutdown" });

    expect(cronStop).toHaveBeenCalledTimes(1);
    expect(sessionInputStop).toHaveBeenCalledTimes(1);
    expect(cronStop.mock.invocationCallOrder[0]).toBeLessThan(
      sessionInputStop.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(lifecycleUnsub).toHaveBeenCalledTimes(1);
  });

  // #393/#394: a channel whose config no longer parses throws from stopChannel.
  // Close must still stop the remaining channels and, above all, still close the
  // WebSocket and HTTP listeners: an aborted close that leaves the socket bound
  // wedges every later in-process restart behind EADDRINUSE while the old
  // handlers keep serving, with the session-input and engram runtimes gone.
  it("closes listeners and finishes teardown when subsystem stops throw", async () => {
    channelPlugins = [{ id: "email" }, { id: "telegram" }];
    const stoppedChannels: string[] = [];
    const stopChannel = vi.fn(async (id: string) => {
      if (id === "email") {
        throw new Error("Email channel configuration is invalid.");
      }
      stoppedChannels.push(id);
    });
    const tailscaleCleanup = vi.fn(async () => {
      throw new Error("tailscale teardown failed");
    });
    const wssClose = vi.fn((cb: () => void) => cb());
    const httpClose = vi.fn((cb: (err?: Error | null) => void) => cb(null));
    const closeIdleConnections = vi.fn();
    const releasePluginRouteRegistry = vi.fn();
    const sessionInputStop = vi.fn();
    const close = createGatewayCloseHandler(
      createCloseParams({
        stopChannel: stopChannel as never,
        tailscaleCleanup,
        sessionInputStop,
        releasePluginRouteRegistry,
        wss: { close: wssClose } as never,
        httpServer: { close: httpClose, closeIdleConnections } as never,
      }),
    );

    await expect(close({ reason: "test shutdown" })).resolves.toBeUndefined();

    expect(stopChannel).toHaveBeenCalledTimes(2);
    expect(stoppedChannels).toEqual(["telegram"]);
    expect(sessionInputStop).toHaveBeenCalledTimes(1);
    expect(wssClose).toHaveBeenCalledTimes(1);
    expect(closeIdleConnections).toHaveBeenCalledTimes(1);
    expect(httpClose).toHaveBeenCalledTimes(1);
    expect(releasePluginRouteRegistry).toHaveBeenCalledTimes(1);
  });

  it("closes every extra http server even when one close errors", async () => {
    channelPlugins = [];
    const failingClose = vi.fn((cb: (err?: Error | null) => void) => cb(new Error("close failed")));
    const secondClose = vi.fn((cb: (err?: Error | null) => void) => cb(null));
    const close = createGatewayCloseHandler(
      createCloseParams({
        httpServer: { close: failingClose, closeIdleConnections: vi.fn() } as never,
        httpServers: [
          { close: failingClose, closeIdleConnections: vi.fn() },
          { close: secondClose, closeIdleConnections: vi.fn() },
        ] as never,
      }),
    );

    await expect(close({ reason: "test shutdown" })).resolves.toBeUndefined();

    expect(failingClose).toHaveBeenCalledTimes(1);
    expect(secondClose).toHaveBeenCalledTimes(1);
  });

  // #13: the maintenance jobs share one scheduler, so teardown is its single
  // stop rather than a clearInterval per job. The stop starts before the first
  // await, so no job starts during shutdown and its wait overlaps the rest of
  // the teardown; close waits for it before the sockets close.
  it("stops the maintenance scheduler once, before the first await, and waits for it before the sockets close", async () => {
    channelPlugins = [];
    let finishRunningJob = () => {};
    const stop = vi.fn(
      () =>
        new Promise<{ timedOut: boolean; running: string[] }>((resolve) => {
          finishRunningJob = () => resolve({ timedOut: false, running: [] });
        }),
    );
    let finishEngramStop = () => {};
    const engramCoordinatorStop = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishEngramStop = resolve;
        }),
    );
    const broadcast = vi.fn();
    const lifecycleUnsub = vi.fn();
    const httpClose = vi.fn((cb: (err?: Error | null) => void) => cb(null));
    const close = createGatewayCloseHandler(
      createCloseParams({
        maintenanceScheduler: { stop },
        engramCoordinatorStop,
        broadcast,
        lifecycleUnsub,
        httpServer: { close: httpClose, closeIdleConnections: vi.fn() } as never,
      }),
    );

    const closing = close({ reason: "test shutdown" });
    // Synchronously, while the first awaited step has not even finished.
    expect(stop).toHaveBeenCalledTimes(1);
    expect(engramCoordinatorStop).toHaveBeenCalledTimes(1);

    finishEngramStop();
    // The shutdown broadcast is the step just before the wait.
    await vi.waitFor(() => expect(broadcast).toHaveBeenCalledWith("shutdown", expect.anything()));
    // Teardown after the scheduler waits for it.
    expect(lifecycleUnsub).not.toHaveBeenCalled();
    expect(httpClose).not.toHaveBeenCalled();

    finishRunningJob();
    await expect(closing).resolves.toBeUndefined();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(lifecycleUnsub).toHaveBeenCalledTimes(1);
    expect(httpClose).toHaveBeenCalledTimes(1);
  });

  it("waits for a boot writer in flight before tearing down, and nothing it does lands after close returns", async () => {
    channelPlugins = [];
    const silent = { info: () => {}, warn: () => {}, error: () => {} };
    const bootJobs = createBootJobs({ log: createTaggedLogger(silent, "boot-jobs") });
    const events: string[] = [];
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let writerSignal: AbortSignal | undefined;
    bootJobs.start("tools-denied", async (signal) => {
      writerSignal = signal;
      await held;
      events.push("writer-finished");
    });
    const wssClose = vi.fn((cb: () => void) => {
      events.push("listeners-closed");
      cb();
    });
    const close = createGatewayCloseHandler(createCloseParams({ bootJobs, wss: { close: wssClose } as never }));

    let returned = false;
    const closing = close({ reason: "test shutdown" }).then(() => {
      returned = true;
      events.push("close-returned");
    });
    // Every other step is a stub that settles at once, so a close that did not
    // wait would have returned within these turns.
    for (let turn = 0; turn < 10; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(writerSignal?.aborted).toBe(true);
    expect(returned).toBe(false);
    expect(wssClose).not.toHaveBeenCalled();

    release();
    await closing;
    // A job started after close began does not run at all.
    const late = vi.fn(async () => {
      events.push("late-writer");
    });
    bootJobs.start("dev-fake-provider-reconcile", late);
    await new Promise((resolve) => setImmediate(resolve));

    expect(late).not.toHaveBeenCalled();
    expect(events).toEqual(["writer-finished", "listeners-closed", "close-returned"]);
  });

  it("finishes teardown when the maintenance scheduler stop rejects or throws", async () => {
    channelPlugins = [];
    const stop = vi.fn(async () => {
      throw new Error("scheduler stop failed");
    });
    const lifecycleUnsub = vi.fn();
    const httpClose = vi.fn((cb: (err?: Error | null) => void) => cb(null));
    const close = createGatewayCloseHandler(
      createCloseParams({
        maintenanceScheduler: { stop },
        lifecycleUnsub,
        httpServer: { close: httpClose, closeIdleConnections: vi.fn() } as never,
      }),
    );

    await expect(close({ reason: "test shutdown" })).resolves.toBeUndefined();

    expect(stop).toHaveBeenCalledTimes(1);
    expect(lifecycleUnsub).toHaveBeenCalledTimes(1);
    expect(httpClose).toHaveBeenCalledTimes(1);

    const throwingStop = vi.fn((): Promise<{ timedOut: boolean; running: string[] }> => {
      throw new Error("scheduler stop threw");
    });
    const secondHttpClose = vi.fn((cb: (err?: Error | null) => void) => cb(null));
    const secondClose = createGatewayCloseHandler(
      createCloseParams({
        maintenanceScheduler: { stop: throwingStop },
        httpServer: { close: secondHttpClose, closeIdleConnections: vi.fn() } as never,
      }),
    );
    await expect(secondClose({ reason: "test shutdown" })).resolves.toBeUndefined();
    expect(throwingStop).toHaveBeenCalledTimes(1);
    expect(secondHttpClose).toHaveBeenCalledTimes(1);
  });
});
