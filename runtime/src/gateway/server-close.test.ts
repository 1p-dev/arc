import { readFileSync } from "node:fs";
import { createServer, type Server as NodeHttpServer } from "node:http";
import net from "node:net";
import { describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { registerNodeProcessStream, resetNodeProcessStreamsForTests } from "../infra/node-process-streams.js";
import { createTaggedLogger } from "../logging/tagged-log.js";
import { createBootJobs } from "./boot-jobs.js";
import { describeOpenCloseStep } from "./close-steps.js";
import { createGatewayCloseHandler } from "./server-close.js";

let channelPlugins: Array<{ id: string }> = [];
const browserControlServiceMocks = vi.hoisted(() => ({
  activeState: null as object | null,
  stopBrowserControlService: vi.fn(async () => {
    browserControlServiceMocks.activeState = null;
  }),
}));

vi.mock("../browser/control-service.js", () => ({
  getBrowserControlState: () => browserControlServiceMocks.activeState,
  stopBrowserControlService: () => browserControlServiceMocks.stopBrowserControlService(),
}));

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
  // The kill of a harness's process on a paired computer goes over its node's
  // connection: sent after the sockets close, it never reaches the computer.
  it.each([
    ["a stop", { reason: "gateway stopping", restartExpectedMs: null }],
    ["a restart", { reason: "gateway restarting", restartExpectedMs: 1500 }],
  ])("ends the paired computers' process streams before any socket closes, on %s", async (_label, opts) => {
    channelPlugins = [];
    const order: string[] = [];
    const release = registerNodeProcessStream("close-order", {
      nodeId: "node-a",
      onOutput: () => {},
      onExit: () => {},
      onBroken: () => {},
      stop: async () => {
        order.push("stream stop");
      },
    });
    const socketClose = vi.fn(() => order.push("socket close"));
    const wssClose = vi.fn((cb: () => void) => {
      order.push("wss close");
      cb();
    });
    try {
      const close = createGatewayCloseHandler(
        createCloseParams({
          clients: new Set([{ socket: { close: socketClose } }]),
          wss: { close: wssClose } as never,
          hostAppsStop: null,
          cgroupChildrenStop: null,
        }),
      );
      await close(opts);
    } finally {
      release();
      resetNodeProcessStreamsForTests();
    }
    expect(order).toEqual(["stream stop", "socket close", "wss close"]);
  });

  // Close can wait for the harnesses' own session/close only if the gateway
  // hands it the backend's stop: a `void` there quietly undoes that wait.
  it("is handed the harness backend's stop by the gateway's session input stop", () => {
    const source = readFileSync(new URL("./server.impl.ts", import.meta.url), "utf8");
    const start = source.indexOf("    sessionInputStop: () => {");
    expect(start).toBeGreaterThanOrEqual(0);
    const end = source.indexOf("\n    },\n", start);
    expect(end).toBeGreaterThan(start);
    const body = source.slice(start, end);
    expect(body).toContain("const harnessBackendStopped = stopArcHarnessBackend?.();");
    expect(body).not.toMatch(/void\s+stopArcHarnessBackend/);
    expect(body.trimEnd().endsWith("return harnessBackendStopped;")).toBe(true);
  });

  it("lets a harness finish its own session/close before it kills the streams", async () => {
    channelPlugins = [];
    const order: string[] = [];
    registerNodeProcessStream("close-grace", {
      nodeId: "node-a",
      onOutput: () => {},
      onExit: () => {},
      onBroken: () => {},
      stop: async () => {
        order.push("stream stop");
      },
    });
    try {
      const close = createGatewayCloseHandler(
        createCloseParams({
          sessionInputStop: () =>
            new Promise<void>((resolve) =>
              setTimeout(() => {
                order.push("harness session/close done");
                resolve();
              }, 150),
            ),
          hostAppsStop: null,
          cgroupChildrenStop: null,
        }),
      );
      await close({ reason: "test shutdown" });
    } finally {
      resetNodeProcessStreamsForTests();
    }
    expect(order).toEqual(["harness session/close done", "stream stop"]);
  });

  it("still kills the streams and closes the sockets in bound when the harness backend's stop never ends", async () => {
    channelPlugins = [];
    const socketClose = vi.fn();
    const streamStop = vi.fn(async () => {});
    registerNodeProcessStream("close-hung-backend", {
      nodeId: "node-a",
      onOutput: () => {},
      onExit: () => {},
      onBroken: () => {},
      stop: streamStop,
    });
    try {
      const close = createGatewayCloseHandler(
        createCloseParams({
          sessionInputStop: () => new Promise<void>(() => {}),
          clients: new Set([{ socket: { close: socketClose } }]),
          hostAppsStop: null,
          cgroupChildrenStop: null,
          timing: {
            processStreamsStepBudgetMs: 500,
            harnessSessionCloseWaitMs: 100,
            processStreamStopBudgetMs: 100,
            wsGraceMs: 20,
            httpGraceMs: 20,
          },
        }),
      );
      const startedAt = Date.now();
      await close({ reason: "test shutdown" });
      expect(Date.now() - startedAt).toBeLessThan(2_000);
    } finally {
      resetNodeProcessStreamsForTests();
    }
    expect(streamStop).toHaveBeenCalledTimes(1);
    expect(socketClose).toHaveBeenCalledTimes(1);
  });

  it("bounds the streams step as a whole, whatever its inner waits allow", async () => {
    channelPlugins = [];
    const socketClose = vi.fn();
    try {
      const close = createGatewayCloseHandler(
        createCloseParams({
          sessionInputStop: () => new Promise<void>(() => {}),
          processStreamsStop: () => new Promise<void>(() => {}),
          clients: new Set([{ socket: { close: socketClose } }]),
          hostAppsStop: null,
          cgroupChildrenStop: null,
          timing: {
            processStreamsStepBudgetMs: 200,
            harnessSessionCloseWaitMs: 10_000,
            processStreamStopBudgetMs: 10_000,
            wsGraceMs: 20,
            httpGraceMs: 20,
          },
        }),
      );
      const startedAt = Date.now();
      await close({ reason: "test shutdown" });
      expect(Date.now() - startedAt).toBeLessThan(2_000);
    } finally {
      resetNodeProcessStreamsForTests();
    }
    expect(socketClose).toHaveBeenCalledTimes(1);
  });

  it("closes the sockets within the step's budget when a stream's stop hangs", async () => {
    channelPlugins = [];
    const socketClose = vi.fn();
    registerNodeProcessStream("close-hang", {
      nodeId: "node-a",
      onOutput: () => {},
      onExit: () => {},
      onBroken: () => {},
      stop: () => new Promise<void>(() => {}),
    });
    try {
      const close = createGatewayCloseHandler(
        createCloseParams({
          clients: new Set([{ socket: { close: socketClose } }]),
          hostAppsStop: null,
          cgroupChildrenStop: null,
          timing: { processStreamsStepBudgetMs: 200, processStreamStopBudgetMs: 50, wsGraceMs: 20, httpGraceMs: 20 },
        }),
      );
      const startedAt = Date.now();
      await close({ reason: "test shutdown" });
      expect(Date.now() - startedAt).toBeLessThan(2_000);
    } finally {
      resetNodeProcessStreamsForTests();
    }
    expect(socketClose).toHaveBeenCalledTimes(1);
  });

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

  // Roll 44 on mai: a stop ended at the 25 s force-exit ("shutdown timed out",
  // status 1) with every logged step finished. The unlogged tail is the config
  // watcher, the browser stops and the two listeners, and a listener waits for
  // its peers: `wss.close` for every client's close handshake, `http.close`
  // for every open request. A step that cannot finish must cost its own budget.
  describe("a stop does not wait for what cannot finish", () => {
    const quick = { stepBudgetMs: 60, browserStepBudgetMs: 60, wsGraceMs: 80, httpGraceMs: 80 };

    it("ends the socket of a WebSocket peer that never answers the close frame", async () => {
      channelPlugins = [];
      const httpServer = createServer();
      const wss = new WebSocketServer({ noServer: true });
      const serverSockets = new Set<{ socket: { close: (code: number, reason: string) => void } }>();
      httpServer.on("upgrade", (req, socket, head) => {
        wss.handleUpgrade(req, socket, head, (ws) => {
          serverSockets.add({ socket: ws });
        });
      });
      await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
      const port = (httpServer.address() as net.AddressInfo).port;
      // A raw peer: it completes the handshake and then never reads or answers.
      const peer = net.connect(port, "127.0.0.1");
      peer.on("error", () => undefined);
      await new Promise<void>((resolve) => {
        peer.once("data", () => resolve());
        peer.write(
          [
            "GET / HTTP/1.1",
            `Host: 127.0.0.1:${port}`,
            "Upgrade: websocket",
            "Connection: Upgrade",
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
            "Sec-WebSocket-Version: 13",
            "",
            "",
          ].join("\r\n"),
        );
      });
      peer.pause();
      expect(wss.clients.size).toBe(1);

      const close = createGatewayCloseHandler(
        createCloseParams({
          wss,
          httpServer,
          clients: serverSockets as never,
          timing: { ...quick, wsGraceMs: 150 },
        }),
      );
      const startedAt = Date.now();
      await close({ reason: "test shutdown" });
      peer.destroy();

      expect(Date.now() - startedAt).toBeLessThan(2_000);
      expect(wss.clients.size).toBe(0);
      expect(httpServer.listening).toBe(false);
    });

    it("ends a request that is still open instead of waiting for it", async () => {
      channelPlugins = [];
      const httpServer: NodeHttpServer = createServer(() => {
        // Never answers: a stream the caller is still reading.
      });
      await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
      const port = (httpServer.address() as net.AddressInfo).port;
      const peer = net.connect(port, "127.0.0.1");
      peer.on("error", () => undefined);
      await new Promise<void>((resolve) => {
        peer.once("connect", () => {
          peer.write(`GET /stream HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
          setTimeout(resolve, 50);
        });
      });

      const close = createGatewayCloseHandler(
        createCloseParams({ httpServer, timing: { ...quick, httpGraceMs: 150 } }),
      );
      const startedAt = Date.now();
      await close({ reason: "test shutdown" });
      peer.destroy();

      expect(Date.now() - startedAt).toBeLessThan(2_000);
      expect(httpServer.listening).toBe(false);
    });

    it("waits for the browser stop on a restart, whose next boot reads the state that stop clears", async () => {
      channelPlugins = [];
      let browserStopped = false;
      const browserStop = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            setTimeout(() => {
              browserStopped = true;
              resolve();
            }, 300);
          }),
      );
      const close = createGatewayCloseHandler(
        createCloseParams({ browserControl: { stop: browserStop }, timing: quick }),
      );

      await close({ reason: "gateway restarting", restartExpectedMs: 1500 });

      expect(browserStopped).toBe(true);
    });

    it("carries on past a config watcher and a browser stop that never return, naming the step", async () => {
      channelPlugins = [];
      const browserStop = vi.fn(() => new Promise<void>(() => undefined));
      const configStop = vi.fn(() => new Promise<void>(() => undefined));
      const httpClose = vi.fn((cb: (err?: Error | null) => void) => cb(null));
      let stepWhileStuck: string | null = null;
      configStop.mockImplementation(() => {
        stepWhileStuck = describeOpenCloseStep();
        return new Promise<void>(() => undefined);
      });
      const close = createGatewayCloseHandler(
        createCloseParams({
          configReloader: { stop: configStop },
          browserControl: { stop: browserStop },
          httpServer: { close: httpClose, closeIdleConnections: vi.fn() } as never,
          timing: quick,
        }),
      );

      await expect(close({ reason: "test shutdown" })).resolves.toBeUndefined();

      expect(configStop).toHaveBeenCalledTimes(1);
      expect(browserStop).toHaveBeenCalledTimes(1);
      expect(httpClose).toHaveBeenCalledTimes(1);
      // The watchdog's line names the step that is stuck while it is stuck, and
      // nothing once close has returned.
      expect(stepWhileStuck).toMatch(/^config watcher stop \(\d+ ms in\)$/);
      expect(describeOpenCloseStep()).toBeNull();
    });

    it("tears down hosted apps during full shutdown after session input stops, not during in-process restart", async () => {
      channelPlugins = [];
      const order: string[] = [];
      const sessionInputStop = vi.fn(() => {
        order.push("sessionInputStop");
      });
      const hostAppsStop = vi.fn(async () => {
        order.push("hostAppsStop");
      });
      const close = createGatewayCloseHandler(
        createCloseParams({
          sessionInputStop,
          hostAppsStop,
          timing: quick,
        }),
      );

      // In-process SIGUSR1 restart keeps hosted apps running.
      await close({ reason: "gateway restarting", restartExpectedMs: 1500 });
      expect(hostAppsStop).not.toHaveBeenCalled();

      // Full stop tears hosted apps down after sessionInputStop.
      order.length = 0;
      await close({ reason: "gateway stopping", restartExpectedMs: null });
      expect(hostAppsStop).toHaveBeenCalledTimes(1);
      expect(order.indexOf("sessionInputStop")).toBeLessThan(order.indexOf("hostAppsStop"));
    });

    it("stops scoped exec runs and sweeps remaining systemd cgroup children after host apps stop on full shutdown, never on in-process restart", async () => {
      channelPlugins = [];
      const order: string[] = [];
      const hostAppsStop = vi.fn(async () => {
        order.push("hostAppsStop");
      });
      const execScopedRunsStop = vi.fn(async () => {
        order.push("execScopedRunsStop");
      });
      const cgroupChildrenStop = vi.fn(async () => {
        order.push("cgroupChildrenStop");
      });
      const httpClose = vi.fn((cb: (err?: Error | null) => void) => {
        order.push("httpClose");
        cb(null);
      });
      const close = createGatewayCloseHandler(
        createCloseParams({
          hostAppsStop,
          execScopedRunsStop,
          cgroupChildrenStop,
          httpServer: { close: httpClose, closeIdleConnections: vi.fn() } as never,
          timing: quick,
        }),
      );

      // In-process SIGUSR1 reload must not stop exec scopes or SIGTERM cgroup children.
      await close({ reason: "gateway restarting", restartExpectedMs: 1500 });
      expect(execScopedRunsStop).not.toHaveBeenCalled();
      expect(cgroupChildrenStop).not.toHaveBeenCalled();

      // Full stop runs execScopedRunsStop after hostAppsStop and before cgroupChildrenStop & listener close.
      order.length = 0;
      await close({ reason: "gateway stopping", restartExpectedMs: null });
      expect(execScopedRunsStop).toHaveBeenCalledTimes(1);
      expect(cgroupChildrenStop).toHaveBeenCalledTimes(1);
      expect(order.indexOf("hostAppsStop")).toBeLessThan(order.indexOf("execScopedRunsStop"));
      expect(order.indexOf("execScopedRunsStop")).toBeLessThan(order.indexOf("cgroupChildrenStop"));
      expect(order.indexOf("cgroupChildrenStop")).toBeLessThan(order.indexOf("httpClose"));
    });

    it("bounds a stuck host apps stop step so socket teardown still completes", async () => {
      channelPlugins = [];
      const hostAppsStop = vi.fn(() => new Promise<void>(() => undefined));
      const httpClose = vi.fn((cb: (err?: Error | null) => void) => cb(null));
      const close = createGatewayCloseHandler(
        createCloseParams({
          hostAppsStop,
          httpServer: { close: httpClose, closeIdleConnections: vi.fn() } as never,
          timing: quick,
        }),
      );

      await expect(close({ reason: "gateway stopping", restartExpectedMs: null })).resolves.toBeUndefined();
      expect(hostAppsStop).toHaveBeenCalledTimes(1);
      expect(httpClose).toHaveBeenCalledTimes(1);
    });

    it("stops control-service on shutdown even when browserControl is null, bounded by the browser stop budget", async () => {
      channelPlugins = [];
      browserControlServiceMocks.activeState = { profiles: new Map() };
      browserControlServiceMocks.stopBrowserControlService.mockClear();
      browserControlServiceMocks.stopBrowserControlService.mockImplementationOnce(async () => {
        browserControlServiceMocks.activeState = null;
      });

      const close = createGatewayCloseHandler(createCloseParams({ browserControl: null, timing: quick }));
      await expect(close({ reason: "test shutdown" })).resolves.toBeUndefined();

      expect(browserControlServiceMocks.stopBrowserControlService).toHaveBeenCalledTimes(1);
      expect(browserControlServiceMocks.activeState).toBeNull();

      // A hung control-service stop still yields to the existing browser budget.
      browserControlServiceMocks.activeState = { profiles: new Map() };
      browserControlServiceMocks.stopBrowserControlService.mockImplementationOnce(
        () => new Promise<void>(() => undefined),
      );
      const startedAt = Date.now();
      const boundedClose = createGatewayCloseHandler(createCloseParams({ browserControl: null, timing: quick }));
      await expect(boundedClose({ reason: "test shutdown" })).resolves.toBeUndefined();
      browserControlServiceMocks.activeState = null;

      expect(Date.now() - startedAt).toBeLessThan(2_000);
    });

    it("stops control-service before browserControl.stop and still closes browserControl if service stop throws", async () => {
      channelPlugins = [];
      const order: string[] = [];
      browserControlServiceMocks.activeState = { profiles: new Map() };
      browserControlServiceMocks.stopBrowserControlService.mockClear();
      browserControlServiceMocks.stopBrowserControlService.mockImplementationOnce(async () => {
        order.push("control-service");
        browserControlServiceMocks.activeState = null;
      });
      const browserStop = vi.fn(async () => {
        order.push("browser-control");
      });

      const close = createGatewayCloseHandler(
        createCloseParams({ browserControl: { stop: browserStop }, timing: quick }),
      );
      await close({ reason: "test shutdown" });

      expect(order).toEqual(["control-service", "browser-control"]);

      // A failing control-service stop must not skip browserControl.stop().
      browserControlServiceMocks.activeState = { profiles: new Map() };
      browserControlServiceMocks.stopBrowserControlService.mockImplementationOnce(async () => {
        browserControlServiceMocks.activeState = null;
        throw new Error("control service stop failed");
      });
      browserStop.mockClear();

      await expect(close({ reason: "test shutdown" })).resolves.toBeUndefined();
      expect(browserStop).toHaveBeenCalledTimes(1);

      // A hung control-service stop must not starve browserControl.stop() within the shared budget.
      browserControlServiceMocks.activeState = { profiles: new Map() };
      browserControlServiceMocks.stopBrowserControlService.mockImplementationOnce(
        () => new Promise<void>(() => undefined),
      );
      browserStop.mockClear();
      const startedAt = Date.now();

      await expect(close({ reason: "test shutdown" })).resolves.toBeUndefined();
      browserControlServiceMocks.activeState = null;

      expect(browserStop).toHaveBeenCalledTimes(1);
      expect(Date.now() - startedAt).toBeLessThan(2_000);
    });
  });
});
