import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { textFromUnknown } from "../shared/unknown-text.js";
import type { RunningChrome } from "./chrome.js";

vi.hoisted(() => {
  vi.resetModules();
});

const processMocks = vi.hoisted(() => ({
  ownerPid: 42,
  alivePids: new Set<number>(),
  methods: [] as string[],
  readOwner: vi.fn(),
  isAlive: vi.fn(),
  groupHasLive: vi.fn(),
  readScopeUnit: vi.fn(),
  stopScope: vi.fn<(scopeUnit: string) => Promise<boolean>>(async () => true),
}));

vi.mock("./chrome-scope.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./chrome-scope.js")>();
  return {
    ...original,
    readProcessBrowserScopeUnit: processMocks.readScopeUnit,
    stopBrowserSystemdScope: processMocks.stopScope,
  };
});

vi.mock("./chrome.process-singleton.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./chrome.process-singleton.js")>();
  return {
    ...original,
    readLiveChromiumProcessSingletonOwner: processMocks.readOwner,
    isChromiumProcessAlive: processMocks.isAlive,
    hasLiveChromiumProcessGroupMember: processMocks.groupHasLive,
  };
});

let closeOwnedChromeByCdp: typeof import("./chrome.js").closeOwnedChromeByCdp;
let isOwnedChromeByCdp: typeof import("./chrome.js").isOwnedChromeByCdp;
let stopPlayerOneChrome: typeof import("./chrome.js").stopPlayerOneChrome;
let reapUntrackedBrowserProfiles: typeof import("./server-lifecycle.js").reapUntrackedBrowserProfiles;

async function withOwnedChromeCdpServer(params: {
  browserPid?: number;
  commandLine?: (baseUrl: string) => string;
  onClose?: () => void;
  run: (baseUrl: string) => Promise<void>;
}) {
  let running = true;
  const server = createServer((req, res) => {
    if (req.url === "/json/version" && running) {
      const addr = server.address() as AddressInfo;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/browser/owned`,
        }),
      );
      return;
    }
    res.writeHead(503);
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (req.url !== "/devtools/browser/owned") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });
  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const message = JSON.parse(textFromUnknown(raw)) as { id: number; method: string };
      processMocks.methods.push(message.method);
      const addr = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      if (message.method === "SystemInfo.getInfo") {
        ws.send(
          JSON.stringify({
            id: message.id,
            result: {
              commandLine:
                params.commandLine?.(baseUrl) ??
                `/usr/bin/chromium --remote-debugging-port=${addr.port} --user-data-dir=/tmp/owned-profile`,
            },
          }),
        );
        return;
      }
      if (message.method === "SystemInfo.getProcessInfo") {
        ws.send(
          JSON.stringify({
            id: message.id,
            result: {
              processInfo: [
                { type: "browser", id: params.browserPid ?? processMocks.ownerPid },
                { type: "renderer", id: 43 },
              ],
            },
          }),
        );
        return;
      }
      if (message.method === "Browser.close") {
        params.onClose?.();
        running = false;
        ws.send(JSON.stringify({ id: message.id, result: {} }));
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => resolve());
    server.once("error", reject);
  });
  try {
    const addr = server.address() as AddressInfo;
    await params.run(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

beforeEach(async () => {
  ({ closeOwnedChromeByCdp, isOwnedChromeByCdp, stopPlayerOneChrome } = await import("./chrome.js"));
  ({ reapUntrackedBrowserProfiles } = await import("./server-lifecycle.js"));
  processMocks.ownerPid = 42;
  processMocks.alivePids.clear();
  processMocks.alivePids.add(42);
  processMocks.alivePids.add(43);
  processMocks.methods.length = 0;
  processMocks.readOwner.mockReset();
  processMocks.readOwner.mockReturnValue({ hostname: "test-host", pid: 42 });
  processMocks.isAlive.mockReset();
  processMocks.isAlive.mockImplementation((pid: number) => processMocks.alivePids.has(pid));
  processMocks.groupHasLive.mockReset();
  // No process table by default: the group signal alone decides, as off Linux.
  processMocks.groupHasLive.mockReturnValue(null);
  processMocks.readScopeUnit.mockReset();
  processMocks.readScopeUnit.mockReturnValue(undefined);
  processMocks.stopScope.mockReset();
  processMocks.stopScope.mockResolvedValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("owned Chromium recovery", () => {
  it("proves a reachable browser owns the managed profile without closing it", async () => {
    let closeCalls = 0;
    await withOwnedChromeCdpServer({
      onClose: () => {
        closeCalls += 1;
      },
      run: async (baseUrl) => {
        const cdpPort = Number(new URL(baseUrl).port);
        await expect(
          isOwnedChromeByCdp({
            cdpUrl: baseUrl,
            cdpPort,
            userDataDir: "/tmp/owned-profile",
            // A ceiling, not a measurement: the fake CDP server answers at
            // once, and the two round trips only have to finish before it.
            // At 100 ms a loaded CI runner read `false` (0.3.190, 0.3.233,
            // 0.3.245 batteries); the sibling test already allows 500.
            timeoutMs: 2_000,
          }),
        ).resolves.toBe(true);
      },
    });

    expect(processMocks.methods).toEqual(["SystemInfo.getInfo", "SystemInfo.getProcessInfo"]);
    expect(closeCalls).toBe(0);
  });

  it("closes and awaits the exact browser tree proved by lock and CDP PID", async () => {
    let closeCalls = 0;
    await withOwnedChromeCdpServer({
      onClose: () => {
        closeCalls += 1;
        processMocks.alivePids.clear();
      },
      run: async (baseUrl) => {
        const cdpPort = Number(new URL(baseUrl).port);
        const stopped = await closeOwnedChromeByCdp({
          cdpUrl: baseUrl,
          cdpPort,
          userDataDir: "/tmp/owned-profile",
          timeoutMs: 500,
        });
        expect(processMocks.methods).toEqual(["SystemInfo.getInfo", "SystemInfo.getProcessInfo", "Browser.close"]);
        expect(closeCalls).toBe(1);
        expect(stopped).toBe(true);
      },
    });

    expect(closeCalls).toBe(1);
  });

  it("sends SIGTERM only to the browser root PID and escalates SIGKILL to every captured PID", async () => {
    const killSpy = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
      if (signal === "SIGKILL") {
        processMocks.alivePids.delete(pid);
      }
      return true;
    }) as typeof process.kill);

    await withOwnedChromeCdpServer({
      // Leave both browser (42) and renderer (43) alive after Browser.close so
      // closeOwnedChromeByCdp exercises both SIGTERM and SIGKILL escalation.
      onClose: () => {},
      run: async (baseUrl) => {
        const cdpPort = Number(new URL(baseUrl).port);
        const stopped = await closeOwnedChromeByCdp({
          cdpUrl: baseUrl,
          cdpPort,
          userDataDir: "/tmp/owned-profile",
          timeoutMs: 80,
        });
        expect(stopped).toBe(true);
      },
    });

    expect(killSpy).toHaveBeenCalledWith(42, "SIGTERM");
    expect(killSpy).not.toHaveBeenCalledWith(43, "SIGTERM");
    expect(killSpy).toHaveBeenCalledWith(42, "SIGKILL");
    expect(killSpy).toHaveBeenCalledWith(43, "SIGKILL");
  });

  it("reaps the owned process group after CDP reports its browser processes gone", async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "linux" });
    let groupAlive = true;
    const killSpy = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
      if (pid !== -processMocks.ownerPid) {
        return true;
      }
      if (signal === "SIGTERM") {
        groupAlive = false;
        return true;
      }
      if (signal === 0 && groupAlive) {
        return true;
      }
      const err = new Error("process group exited") as NodeJS.ErrnoException;
      err.code = "ESRCH";
      throw err;
    }) as typeof process.kill);

    try {
      await withOwnedChromeCdpServer({
        onClose: () => processMocks.alivePids.clear(),
        run: async (baseUrl) => {
          const cdpPort = Number(new URL(baseUrl).port);
          const running: RunningChrome = {
            pid: processMocks.ownerPid,
            exe: { kind: "chromium", path: "/usr/bin/chromium" },
            userDataDir: "/tmp/owned-profile",
            cdpPort,
            startedAt: Date.now(),
            proc: {
              exitCode: 0,
              signalCode: null,
              kill: vi.fn(),
            } as unknown as RunningChrome["proc"],
          };

          await stopPlayerOneChrome(running, 500);
        },
      });

      expect(killSpy).toHaveBeenCalledWith(-processMocks.ownerPid, "SIGTERM");
    } finally {
      if (platformDescriptor) {
        Object.defineProperty(process, "platform", platformDescriptor);
      }
    }
  });

  it("never closes the profile's current owner when stopping an out-of-date handle (#847)", async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "linux" });
    const stalePid = 77;
    let staleGroupAlive = true;
    const killSpy = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
      if (pid !== -stalePid) {
        return true;
      }
      if (signal === "SIGTERM") {
        staleGroupAlive = false;
        return true;
      }
      if (signal === 0 && staleGroupAlive) {
        return true;
      }
      const err = new Error("process group exited") as NodeJS.ErrnoException;
      err.code = "ESRCH";
      throw err;
    }) as typeof process.kill);
    let closeCalls = 0;

    try {
      await withOwnedChromeCdpServer({
        // The lock, the CDP browser row and the command line all prove pid 42
        // owns this profile; the handle being stopped is pid 77.
        onClose: () => {
          closeCalls += 1;
        },
        run: async (baseUrl) => {
          const running: RunningChrome = {
            pid: stalePid,
            exe: { kind: "chromium", path: "/usr/bin/chromium" },
            userDataDir: "/tmp/owned-profile",
            cdpPort: Number(new URL(baseUrl).port),
            startedAt: Date.now(),
            proc: {
              exitCode: 0,
              signalCode: null,
              kill: vi.fn(),
            } as unknown as RunningChrome["proc"],
          };

          await stopPlayerOneChrome(running, 500);
        },
      });

      expect(closeCalls).toBe(0);
      expect(processMocks.methods).not.toContain("Browser.close");
      expect(killSpy).toHaveBeenCalledWith(-stalePid, "SIGTERM");
      expect(killSpy).not.toHaveBeenCalledWith(-processMocks.ownerPid, expect.anything());
    } finally {
      if (platformDescriptor) {
        Object.defineProperty(process, "platform", platformDescriptor);
      }
    }
  });

  it("treats a process group of zombies as exited instead of failing the stop (#847)", async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "linux" });
    const rootPid = 88;
    // Chromium's children outlived the root and were never reaped: the group
    // signal still answers, and no signal will ever make it stop answering.
    const killSpy = vi.spyOn(process, "kill").mockImplementation((() => true) as typeof process.kill);
    processMocks.groupHasLive.mockReturnValue(false);
    processMocks.readOwner.mockReturnValue(null);

    try {
      await expect(
        stopPlayerOneChrome(
          {
            pid: rootPid,
            exe: { kind: "chromium", path: "/usr/bin/chromium" },
            userDataDir: "/tmp/owned-profile",
            cdpPort: 18800,
            startedAt: Date.now(),
            proc: { exitCode: 0, signalCode: null, kill: vi.fn() } as unknown as RunningChrome["proc"],
          },
          300,
        ),
      ).resolves.toBeUndefined();

      expect(processMocks.groupHasLive).toHaveBeenCalledWith(rootPid);
      expect(killSpy).not.toHaveBeenCalledWith(-rootPid, "SIGKILL");
    } finally {
      if (platformDescriptor) {
        Object.defineProperty(process, "platform", platformDescriptor);
      }
    }
  });

  it("refuses a CDP browser whose PID does not own the managed profile lock", async () => {
    let closeCalls = 0;
    await withOwnedChromeCdpServer({
      browserPid: 99,
      onClose: () => {
        closeCalls += 1;
      },
      run: async (baseUrl) => {
        const cdpPort = Number(new URL(baseUrl).port);
        await expect(
          closeOwnedChromeByCdp({
            cdpUrl: baseUrl,
            cdpPort,
            userDataDir: "/tmp/owned-profile",
            timeoutMs: 100,
          }),
        ).resolves.toBe(false);
      },
    });

    expect(closeCalls).toBe(0);
  });

  it("refuses a matching PID when the browser command line uses another profile", async () => {
    let closeCalls = 0;
    await withOwnedChromeCdpServer({
      commandLine: (baseUrl) =>
        `/usr/bin/chromium --remote-debugging-port=${new URL(baseUrl).port} --user-data-dir=/tmp/not-owned`,
      onClose: () => {
        closeCalls += 1;
      },
      run: async (baseUrl) => {
        const cdpPort = Number(new URL(baseUrl).port);
        await expect(
          closeOwnedChromeByCdp({
            cdpUrl: baseUrl,
            cdpPort,
            userDataDir: "/tmp/owned-profile",
            timeoutMs: 100,
          }),
        ).resolves.toBe(false);
      },
    });

    expect(closeCalls).toBe(0);
  });

  it("refuses to close when the profile lock owner changes during the proof", async () => {
    let closeCalls = 0;
    processMocks.readOwner
      .mockReturnValueOnce({ hostname: "test-host", pid: 42 })
      .mockReturnValueOnce({ hostname: "test-host", pid: 88 });

    await withOwnedChromeCdpServer({
      onClose: () => {
        closeCalls += 1;
      },
      run: async (baseUrl) => {
        const cdpPort = Number(new URL(baseUrl).port);
        await expect(
          closeOwnedChromeByCdp({
            cdpUrl: baseUrl,
            cdpPort,
            userDataDir: "/tmp/owned-profile",
            timeoutMs: 100,
          }),
        ).resolves.toBe(false);
      },
    });

    expect(closeCalls).toBe(0);
  });

  it("does not stop the systemd scope when CDP close and root SIGTERM exit cleanly", async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "linux" });
    let alive = true;
    const killSpy = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
      if (signal === "SIGTERM" && pid === processMocks.ownerPid) {
        alive = false;
        processMocks.alivePids.clear();
        return true;
      }
      if (signal === 0 && alive) {
        return true;
      }
      const err = new Error("process exited") as NodeJS.ErrnoException;
      err.code = "ESRCH";
      throw err;
    }) as typeof process.kill);
    processMocks.readOwner.mockReturnValue(null);

    try {
      const running: RunningChrome = {
        pid: processMocks.ownerPid,
        exe: { kind: "chromium", path: "/usr/bin/chromium" },
        userDataDir: "/tmp/owned-profile",
        cdpPort: 18891,
        startedAt: Date.now(),
        scopeUnit: "player-one-browser-player-one-a1b2c3d4.scope",
        proc: {
          exitCode: null,
          signalCode: null,
          kill: vi.fn(),
        } as unknown as RunningChrome["proc"],
      };

      await stopPlayerOneChrome(running, 200);

      expect(killSpy).toHaveBeenCalledWith(processMocks.ownerPid, "SIGTERM");
      expect(killSpy).not.toHaveBeenCalledWith(-processMocks.ownerPid, "SIGKILL");
      expect(processMocks.stopScope).not.toHaveBeenCalled();
    } finally {
      if (platformDescriptor) {
        Object.defineProperty(process, "platform", platformDescriptor);
      }
    }
  });

  it("stops the systemd scope only on SIGKILL escalation after root SIGTERM fails to stop the tree", async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "linux" });
    let alive = true;
    const events: string[] = [];
    vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
      if (signal === "SIGTERM" || signal === "SIGKILL") {
        events.push(`${pid}:${signal}`);
      }
      if (signal === 0 && alive) {
        return true;
      }
      if (signal === 0) {
        const err = new Error("process exited") as NodeJS.ErrnoException;
        err.code = "ESRCH";
        throw err;
      }
      return true;
    }) as typeof process.kill);
    processMocks.readOwner.mockReturnValue(null);
    processMocks.stopScope.mockImplementation(async (unit: string) => {
      events.push(`scope-stop:${unit}`);
      alive = false;
      processMocks.alivePids.clear();
      return true;
    });

    try {
      const running: RunningChrome = {
        pid: processMocks.ownerPid,
        exe: { kind: "chromium", path: "/usr/bin/chromium" },
        userDataDir: "/tmp/owned-profile",
        cdpPort: 18892,
        startedAt: Date.now(),
        scopeUnit: "player-one-browser-player-one-deadbeef.scope",
        proc: {
          exitCode: null,
          signalCode: null,
          kill: vi.fn(),
        } as unknown as RunningChrome["proc"],
      };

      await stopPlayerOneChrome(running, 60);

      expect(events).toEqual([
        `${processMocks.ownerPid}:SIGTERM`,
        `${-processMocks.ownerPid}:SIGKILL`,
        "scope-stop:player-one-browser-player-one-deadbeef.scope",
      ]);
    } finally {
      if (platformDescriptor) {
        Object.defineProperty(process, "platform", platformDescriptor);
      }
    }
  });

  it("reaps a surviving scoped orphan at startup through stopBrowserSystemdScope on SIGKILL escalation even if root exits on Browser.close", async () => {
    const scopeUnit = "player-one-browser-owned-orphan12.scope";
    const events: string[] = [];
    let rootExited = false;
    processMocks.readScopeUnit.mockImplementation((pid: number) => {
      // Simulate /proc/<rootPid>/cgroup disappearing as soon as Browser.close kills the root.
      events.push(`read-scope:${pid}:${rootExited ? "gone" : "alive"}`);
      return rootExited ? undefined : scopeUnit;
    });
    vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
      if (signal === "SIGTERM" || signal === "SIGKILL") {
        events.push(`${pid}:${signal}`);
      }
      if (signal === "SIGKILL") {
        processMocks.alivePids.delete(pid);
      }
      return true;
    }) as typeof process.kill);
    processMocks.stopScope.mockImplementation(async (unit: string) => {
      events.push(`scope-stop:${unit}`);
      processMocks.alivePids.clear();
      return true;
    });

    await withOwnedChromeCdpServer({
      onClose: () => {
        events.push("Browser.close");
        // Root exits cleanly on Browser.close, but renderer 43 hangs in the scope.
        rootExited = true;
        processMocks.alivePids.delete(42);
      },
      run: async (baseUrl) => {
        const cdpPort = Number(new URL(baseUrl).port);
        await reapUntrackedBrowserProfiles({
          resolved: {
            enabled: true,
            evaluateEnabled: true,
            controlPort: 18791,
            cdpPortRangeStart: 18800,
            cdpPortRangeEnd: 18899,
            cdpProtocol: "http",
            cdpHost: "127.0.0.1",
            cdpIsLoopback: true,
            remoteCdpTimeoutMs: 1500,
            remoteCdpHandshakeTimeoutMs: 3000,
            color: "#FF4500",
            headless: true,
            noSandbox: true,
            attachOnly: false,
            defaultProfile: "owned",
            profiles: {
              owned: {
                cdpPort,
                cdpUrl: baseUrl,
                userDataDir: "/tmp/owned-profile",
                driver: "player-one",
                color: "#FF4500",
              },
            },
            idleFailsafe: { enabled: true, idleMs: 3_600_000 },
            extraArgs: [],
          },
          onWarn: vi.fn(),
        });
      },
    });

    expect(events).toEqual([
      "read-scope:42:alive",
      "Browser.close",
      "43:SIGTERM",
      "43:SIGKILL",
      `scope-stop:${scopeUnit}`,
    ]);
  });
});
