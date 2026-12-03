import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  lines: [] as Array<{ level: string; message: string }>,
  controlPort: 0,
}));

vi.mock("../logging/subsystem.js", () => {
  const makeLogger = (): Record<string, unknown> => ({
    subsystem: "test",
    isEnabled: () => true,
    trace: () => {},
    debug: () => {},
    info: (message: string) => hoisted.lines.push({ level: "info", message }),
    warn: (message: string) => hoisted.lines.push({ level: "warn", message }),
    error: (message: string) => hoisted.lines.push({ level: "error", message }),
    fatal: () => {},
    raw: () => {},
    child: () => makeLogger(),
  });
  return { createSubsystemLogger: () => makeLogger() };
});

vi.mock("../config/config.js", () => ({
  loadConfig: () => ({ browser: { enabled: true } }),
}));

vi.mock("./config.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./config.js")>();
  return {
    ...original,
    resolveBrowserConfig: () => ({
      enabled: true,
      evaluateEnabled: false,
      controlPort: hoisted.controlPort,
      cdpProtocol: "http",
      cdpHost: "127.0.0.1",
      cdpIsLoopback: true,
      color: "#FF4500",
      headless: true,
      noSandbox: true,
      attachOnly: false,
      defaultProfile: "player-one",
      profiles: {
        "player-one": { cdpPort: 18899, color: "#FF4500", driver: "player-one" },
      },
      ssrfPolicy: { dangerouslyAllowPrivateNetwork: true },
      extraArgs: [],
    }),
  };
});

vi.mock("./control-auth.js", () => ({
  resolveBrowserControlAuth: () => ({ token: "test-token" }),
  ensureBrowserControlAuth: vi.fn(async () => ({ auth: { token: "test-token" }, generatedToken: false })),
}));

vi.mock("./chrome-mcp-sweeper.js", () => ({
  startChromeMcpSweeper: () => ({ stop: vi.fn(async () => {}) }),
}));

vi.mock("./chrome-mcp.js", () => ({
  resumeChromeMcpSessions: vi.fn(),
  stopAllChromeMcpSessions: vi.fn(async () => {}),
  listLiveChromeMcpFootprint: () => ({ pids: [], userDataDirs: [] }),
}));

vi.mock("./chrome-mcp-orphans.js", () => ({
  reapOrphanedBrowserProcesses: vi.fn(async () => ({ killed: [], declined: [] })),
}));

import { attachManagedBrowserProcessDiagnostics, type RunningChrome } from "./chrome.js";
import {
  getBrowserControlState,
  startBrowserControlServiceFromConfig,
  stopBrowserControlService,
} from "./control-service.js";
import { stopBrowserControlServer } from "./server.js";

type FakeChromeProcess = EventEmitter & {
  pid: number;
  stderr: EventEmitter;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill: (signal?: NodeJS.Signals) => boolean;
};

function createFakeChromeProcess(): FakeChromeProcess {
  const proc = new EventEmitter() as FakeChromeProcess;
  proc.pid = -1;
  proc.stderr = new EventEmitter();
  proc.exitCode = null;
  proc.signalCode = null;
  proc.kill = () => {
    if (proc.exitCode == null && proc.signalCode == null) {
      proc.exitCode = 0;
      proc.emit("exit", 0, null);
      proc.emit("close", 0, null);
    }
    return true;
  };
  return proc;
}

beforeEach(() => {
  hoisted.lines.length = 0;
  hoisted.controlPort = 0;
});

afterEach(async () => {
  await stopBrowserControlServer();
  await stopBrowserControlService();
});

describe("stopBrowserControlServer stops in-process control-service state", () => {
  it("stops a browser owned by control-service.ts as expected=true and clears its state", async () => {
    const serviceState = await startBrowserControlServiceFromConfig();
    expect(serviceState).not.toBeNull();
    expect(getBrowserControlState()).toBe(serviceState);

    const proc = createFakeChromeProcess();
    attachManagedBrowserProcessDiagnostics({
      proc: proc as unknown as RunningChrome["proc"],
      profileName: "player-one",
      userDataDir: "/tmp/player-one-control-service-stop-test",
      startedAt: Date.now() - 1000,
    });
    const running: RunningChrome = {
      pid: -1,
      exe: { kind: "chromium", path: "/fake/chromium" },
      userDataDir: "/tmp/player-one-control-service-stop-test",
      cdpPort: 18899,
      startedAt: Date.now() - 1000,
      proc: proc as unknown as RunningChrome["proc"],
    };
    serviceState!.profiles.set("player-one", {
      profile: {
        name: "player-one",
        cdpPort: 18899,
        cdpUrl: "http://127.0.0.1:18899",
        cdpHost: "127.0.0.1",
        cdpIsLoopback: true,
        color: "#FF4500",
        driver: "player-one",
        attachOnly: false,
      },
      running,
      lastTargetId: null,
      reconcile: null,
    });

    await stopBrowserControlServer();

    expect(getBrowserControlState()).toBeNull();
    const exitLine = hoisted.lines.find((entry) => entry.message.includes("evt=browser.exit"));
    expect(exitLine?.level).toBe("info");
    expect(exitLine?.message).toContain('profile="player-one"');
    expect(exitLine?.message).toContain("expected=true");
    expect(exitLine?.message).toContain("code=0");
  });
});
