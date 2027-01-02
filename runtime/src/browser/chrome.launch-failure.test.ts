import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  lines: [] as Array<{ level: string; message: string }>,
  spawn: vi.fn(),
  endpointAnswers: vi.fn((): boolean => false),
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

// Nothing answers on the DevTools port unless a test says so.
vi.mock("./cdp.helpers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./cdp.helpers.js")>()),
  assertCdpEndpointAllowed: vi.fn(async () => {}),
  fetchCdpChecked: vi.fn(async () => {
    if (!hoisted.endpointAnswers()) {
      throw new Error("connect ECONNREFUSED");
    }
    return {
      json: async () => ({ webSocketDebuggerUrl: "ws://127.0.0.1:18805/devtools/browser/test" }),
    };
  }),
}));

import { CHROME_LAUNCH_READY_WINDOW_MS } from "./cdp-timeouts.js";
import { launchPlayerOneChrome } from "./chrome.js";
import type { ResolvedBrowserConfig, ResolvedBrowserProfile } from "./config.js";

type FakeChromeProcess = EventEmitter & {
  pid: number | undefined;
  stderr: EventEmitter;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill: (signal?: NodeJS.Signals) => boolean;
};

function createFakeChromeProcess(): FakeChromeProcess {
  const proc = new EventEmitter() as FakeChromeProcess;
  // No pid, so the stop path never signals a real process group.
  proc.pid = undefined;
  proc.stderr = new EventEmitter();
  proc.exitCode = null;
  proc.signalCode = null;
  proc.kill = (signal) => {
    exitProcess(proc, null, signal ?? "SIGTERM");
    return true;
  };
  return proc;
}

function exitProcess(proc: FakeChromeProcess, code: number | null, signal: NodeJS.Signals | null) {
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
    name: "work",
    cdpPort: 18805,
    cdpUrl: "http://127.0.0.1:18805",
    cdpHost: "127.0.0.1",
    cdpIsLoopback: true,
    userDataDir,
    color: "#FF4500",
    driver: "player-one",
    attachOnly: false,
  };
}

const resolved = { headless: true, noSandbox: true, extraArgs: [] } as unknown as ResolvedBrowserConfig;

async function launchAndCollectFailure(): Promise<string> {
  const outcome = launchPlayerOneChrome(resolved, makeProfile()).then(
    () => "launched",
    (err: unknown) => String(err),
  );
  await vi.advanceTimersByTimeAsync(CHROME_LAUNCH_READY_WINDOW_MS + 10_000);
  return await outcome;
}

beforeEach(() => {
  hoisted.lines.length = 0;
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-launch-failure-"));
  // An existing profile, so the launch skips the first-run bootstrap.
  fs.writeFileSync(path.join(userDataDir, "Local State"), "{}");
  fs.mkdirSync(path.join(userDataDir, "Default"));
  fs.writeFileSync(path.join(userDataDir, "Default", "Preferences"), "{}");
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  hoisted.spawn.mockReset();
  hoisted.endpointAnswers.mockReset();
  hoisted.endpointAnswers.mockImplementation(() => false);
  fs.rmSync(userDataDir, { recursive: true, force: true });
});

describe("launchPlayerOneChrome failure evidence (#847)", () => {
  it("says the browser exited during startup, and who holds the profile, when it handed the profile over", async () => {
    // A live process (this test) holds the profile's ProcessSingleton lock.
    fs.symlinkSync(`${os.hostname()}-${process.pid}`, path.join(userDataDir, "SingletonLock"));
    hoisted.spawn.mockImplementation(() => {
      const proc = createFakeChromeProcess();
      setTimeout(() => exitProcess(proc, 0, null), 300);
      return proc;
    });

    const failure = await launchAndCollectFailure();

    expect(failure).toContain('Failed to start Chrome CDP on port 18805 for profile "work".');
    expect(failure).toContain("exited during startup (code 0, signal none)");
    expect(failure).toContain(`Another live process (pid ${process.pid}) holds this profile's ProcessSingleton lock`);
    const logged = hoisted.lines.find((line) => line.message.includes("evt=browser.launch-failed"));
    expect(logged?.level).toBe("warn");
    expect(logged?.message).toContain("exited during startup");
  });

  it("says the browser was still running with a silent endpoint when it never exited", async () => {
    hoisted.spawn.mockImplementation(() => createFakeChromeProcess());

    const failure = await launchAndCollectFailure();

    expect(failure).toContain('Failed to start Chrome CDP on port 18805 for profile "work".');
    expect(failure).toMatch(/was still running after \d+ms, but its DevTools endpoint never answered/);
    expect(failure).not.toContain("ProcessSingleton lock");
  });

  it("starts when the endpoint answered in the wait loop, even if it is silent for the next probe", async () => {
    hoisted.spawn.mockImplementation(() => createFakeChromeProcess());
    // Answers the wait loop's first probe, then misses every later one.
    let probes = 0;
    hoisted.endpointAnswers.mockImplementation(() => probes++ === 0);

    const outcome = await launchAndCollectFailure();

    expect(outcome).toBe("launched");
    expect(probes).toBe(1);
    expect(hoisted.lines.some((line) => line.message.includes("evt=browser.launch-failed"))).toBe(false);
  });
});
