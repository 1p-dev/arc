import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  lines: [] as Array<{ level: string; message: string }>,
  spawn: vi.fn(),
  reachable: false,
  probeResult: { available: true } as { available: true } | { available: false; reason: string; warnOnSkip: boolean },
  verifyResult: { verified: true, observedScope: "player-one-browser-player-one-a1b2c3d4.scope" } as
    | { verified: true; observedScope: string }
    | { verified: false; reason: "unreadable" }
    | { verified: false; reason: "escaped"; observedCgroup: string },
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

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: hoisted.spawn,
}));

vi.mock("../infra/ports.js", () => ({ ensurePortAvailable: vi.fn(async () => {}) }));

vi.mock("./chrome.executables.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chrome.executables.js")>()),
  resolveBrowserExecutableForPlatform: () => ({ kind: "chromium", path: "/fake/chromium" }),
}));

vi.mock("./chrome.profile-decoration.js", () => ({
  decoratePlayerOneProfile: vi.fn(),
  ensureProfileCleanExit: vi.fn(),
  isProfileDecorated: vi.fn(() => true),
}));

vi.mock("./cdp.helpers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./cdp.helpers.js")>()),
  assertCdpEndpointAllowed: vi.fn(async () => {}),
  fetchCdpChecked: vi.fn(async () => {
    if (!hoisted.reachable) {
      throw new Error("connect ECONNREFUSED");
    }
    return {
      json: async () => ({ webSocketDebuggerUrl: "ws://127.0.0.1:18806/devtools/browser/test" }),
    };
  }),
}));

vi.mock("./chrome-scope.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./chrome-scope.js")>();
  return {
    ...original,
    probeBrowserSystemdScopeAvailability: vi.fn(() => hoisted.probeResult),
    verifyProcessInBrowserScope: vi.fn(() => hoisted.verifyResult),
  };
});

import { launchPlayerOneChrome } from "./chrome.js";
import type { ResolvedBrowserConfig, ResolvedBrowserProfile } from "./config.js";

type FakeChildProcess = EventEmitter & {
  pid: number | undefined;
  stderr: EventEmitter;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill: (signal?: NodeJS.Signals) => boolean;
};

function createFakeProcess(pid: number): FakeChildProcess {
  const proc = new EventEmitter() as FakeChildProcess;
  proc.pid = pid;
  proc.stderr = new EventEmitter();
  proc.exitCode = null;
  proc.signalCode = null;
  proc.kill = (signal) => {
    exitProcess(proc, null, signal ?? "SIGTERM");
    return true;
  };
  return proc;
}

function exitProcess(proc: FakeChildProcess, code: number | null, signal: NodeJS.Signals | null) {
  if (proc.exitCode != null || proc.signalCode != null) {
    return;
  }
  proc.exitCode = code;
  proc.signalCode = signal;
  proc.emit("exit", code, signal);
  proc.emit("close", code, signal);
}

let userDataDir: string;

function makeProfile(): ResolvedBrowserProfile {
  return {
    name: "player-one",
    cdpPort: 18806,
    cdpUrl: "http://127.0.0.1:18806",
    cdpHost: "127.0.0.1",
    cdpIsLoopback: true,
    userDataDir,
    color: "#FF4500",
    driver: "player-one",
    attachOnly: false,
  };
}

const resolved = {
  headless: true,
  noSandbox: true,
  extraArgs: [],
  scope: { enabled: true, memoryHigh: "3G", memoryMax: "4G" },
} as unknown as ResolvedBrowserConfig;

beforeEach(() => {
  hoisted.lines.length = 0;
  hoisted.reachable = false;
  hoisted.probeResult = { available: true };
  hoisted.verifyResult = { verified: true, observedScope: "player-one-browser-player-one-a1b2c3d4.scope" };
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-scope-launch-"));
  fs.writeFileSync(path.join(userDataDir, "Local State"), "{}");
  fs.mkdirSync(path.join(userDataDir, "Default"));
  fs.writeFileSync(path.join(userDataDir, "Default", "Preferences"), "{}");
});

afterEach(() => {
  hoisted.spawn.mockReset();
  fs.rmSync(userDataDir, { recursive: true, force: true });
});

describe("launchPlayerOneChrome systemd scope integration and fail-open", () => {
  it("launches Chromium inside systemd-run --user --scope with DBUS_SESSION_BUS_ADDRESS stripped and records scopeUnit", async () => {
    hoisted.spawn.mockImplementation(() => {
      hoisted.reachable = true;
      return createFakeProcess(5150);
    });

    const running = await launchPlayerOneChrome(resolved, makeProfile(), {
      env: {
        XDG_RUNTIME_DIR: "/run/user/1000",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      },
    });

    expect(hoisted.spawn).toHaveBeenCalledTimes(1);
    const [cmd, args, options] = hoisted.spawn.mock.calls[0] as [
      string,
      string[],
      { env?: NodeJS.ProcessEnv; detached?: boolean },
    ];
    expect(cmd).toBe("systemd-run");
    expect(args).toContain("--user");
    expect(args).toContain("--scope");
    expect(args).toContain("--collect");
    expect(args).toContain("MemoryHigh=3G");
    expect(args).toContain("MemoryMax=4G");
    expect(args).toContain("OOMPolicy=kill");
    const separator = args.indexOf("--");
    expect(args.slice(separator, separator + 5)).toEqual([
      "--",
      "env",
      "-u",
      "DBUS_SESSION_BUS_ADDRESS",
      "/fake/chromium",
    ]);
    // systemd-run itself still receives the user bus env so it can create the transient scope.
    expect(options.env?.DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/run/user/1000/bus");
    expect(running.pid).toBe(5150);
    expect(running.scopeUnit).toMatch(/^player-one-browser-player-one-[0-9a-f]+\.scope$/);
  });

  it("fails open to plain spawn with a structured warn when systemd-run exits non-zero before CDP is ready", async () => {
    let callCount = 0;
    hoisted.spawn.mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) {
        const failedScope = createFakeProcess(6100);
        setTimeout(() => {
          failedScope.stderr.emit("data", Buffer.from("Failed to start transient scope unit: Access denied\n"));
          exitProcess(failedScope, 1, null);
        }, 10);
        return failedScope;
      }
      hoisted.reachable = true;
      return createFakeProcess(6101);
    });

    const running = await launchPlayerOneChrome(resolved, makeProfile());

    expect(hoisted.spawn).toHaveBeenCalledTimes(2);
    expect(hoisted.spawn.mock.calls[0]?.[0]).toBe("systemd-run");
    expect(hoisted.spawn.mock.calls[1]?.[0]).toBe("/fake/chromium");
    expect(running.pid).toBe(6101);
    expect(running.scopeUnit).toBeUndefined();

    const fallbackWarn = hoisted.lines.find(
      (line) => line.level === "warn" && line.message.includes("evt=browser.scope.fallback"),
    );
    expect(fallbackWarn?.message).toContain('profile="player-one"');
    expect(fallbackWarn?.message).toContain("Access denied");
  });

  it("fails open to plain spawn when systemd-run emits a spawn error (ENOENT)", async () => {
    let callCount = 0;
    hoisted.spawn.mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) {
        const failedScope = createFakeProcess(6200);
        setTimeout(() => {
          failedScope.emit("error", Object.assign(new Error("spawn systemd-run ENOENT"), { code: "ENOENT" }));
        }, 5);
        return failedScope;
      }
      hoisted.reachable = true;
      return createFakeProcess(6201);
    });

    const running = await launchPlayerOneChrome(resolved, makeProfile());

    expect(hoisted.spawn).toHaveBeenCalledTimes(2);
    expect(hoisted.spawn.mock.calls[0]?.[0]).toBe("systemd-run");
    expect(hoisted.spawn.mock.calls[1]?.[0]).toBe("/fake/chromium");
    expect(running.pid).toBe(6201);
    expect(running.scopeUnit).toBeUndefined();

    const fallbackWarn = hoisted.lines.find(
      (line) => line.level === "warn" && line.message.includes("evt=browser.scope.fallback"),
    );
    expect(fallbackWarn?.message).toContain("ENOENT");
  });

  it("uses plain spawn without warnings when scope is skipped (Windows/macOS/Docker)", async () => {
    hoisted.probeResult = { available: false, reason: "no-systemd", warnOnSkip: false };
    hoisted.spawn.mockImplementation(() => {
      hoisted.reachable = true;
      return createFakeProcess(6300);
    });

    const running = await launchPlayerOneChrome(resolved, makeProfile());

    expect(hoisted.spawn).toHaveBeenCalledTimes(1);
    expect(hoisted.spawn.mock.calls[0]?.[0]).toBe("/fake/chromium");
    expect(running.scopeUnit).toBeUndefined();
    expect(hoisted.lines.filter((line) => line.level === "warn")).toHaveLength(0);
  });

  it("emits a structured warn and uses plain spawn when systemd-run probe fails on a systemd host", async () => {
    hoisted.probeResult = { available: false, reason: "systemd-run probe failed", warnOnSkip: true };
    hoisted.spawn.mockImplementation(() => {
      hoisted.reachable = true;
      return createFakeProcess(6400);
    });

    const running = await launchPlayerOneChrome(resolved, makeProfile());

    expect(hoisted.spawn).toHaveBeenCalledTimes(1);
    expect(hoisted.spawn.mock.calls[0]?.[0]).toBe("/fake/chromium");
    expect(running.scopeUnit).toBeUndefined();
    const warnLine = hoisted.lines.find(
      (line) => line.level === "warn" && line.message.includes("evt=browser.scope.fallback"),
    );
    expect(warnLine?.message).toContain("systemd-run probe failed");
  });

  it("warns once and clears scopeUnit without stopping when post-CDP cgroup check observes an escape", async () => {
    let spawnedProc = null as FakeChildProcess | null;
    hoisted.verifyResult = {
      verified: false,
      reason: "escaped",
      observedCgroup: "0::/user.slice/app.slice/app-org.chromium.Chromium-6500.scope",
    };
    hoisted.spawn.mockImplementation(() => {
      hoisted.reachable = true;
      spawnedProc = createFakeProcess(6500);
      return spawnedProc;
    });

    const running = await launchPlayerOneChrome(resolved, makeProfile());

    expect(running.pid).toBe(6500);
    expect(running.scopeUnit).toBeUndefined();
    expect(spawnedProc?.exitCode).toBeNull();
    expect(spawnedProc?.signalCode).toBeNull();
    const escapeWarns = hoisted.lines.filter(
      (line) => line.level === "warn" && line.message.includes("evt=browser.scope.escaped"),
    );
    expect(escapeWarns).toHaveLength(1);
    expect(escapeWarns[0]?.message).toContain("app-org.chromium.Chromium-6500.scope");
  });

  it("does not fall back to uncapped plain spawn on a genuine Chromium startup crash", async () => {
    vi.useFakeTimers();
    try {
      hoisted.spawn.mockImplementation(() => {
        const crashedChrome = createFakeProcess(6600);
        setTimeout(() => {
          crashedChrome.stderr.emit(
            "data",
            Buffer.from("ERROR:zygote_host_impl_linux.cc] Running as root without --no-sandbox is not supported.\n"),
          );
          exitProcess(crashedChrome, 1, null);
        }, 10);
        return crashedChrome;
      });

      const outcome = launchPlayerOneChrome(resolved, makeProfile()).then(
        () => "launched",
        (err: unknown) => String(err),
      );
      await vi.advanceTimersByTimeAsync(25_000);
      const failure = await outcome;

      expect(hoisted.spawn).toHaveBeenCalledTimes(1);
      expect(hoisted.spawn.mock.calls[0]?.[0]).toBe("systemd-run");
      expect(failure).toContain("Running as root without --no-sandbox is not supported");
      expect(hoisted.lines.some((line) => line.message.includes("evt=browser.scope.fallback"))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
