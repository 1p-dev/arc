import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  lines: [] as Array<{ level: string; message: string }>,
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

import { CHROME_STDERR_HINT_MAX_CHARS } from "./cdp-timeouts.js";
import { attachManagedBrowserProcessDiagnostics, formatManagedBrowserExitLine, stopPlayerOneChrome } from "./chrome.js";

type FakeChromeProcess = EventEmitter & {
  pid: number;
  stderr: EventEmitter;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill: () => boolean;
};

function createFakeChromeProcess(pid = -1): FakeChromeProcess {
  const proc = new EventEmitter() as FakeChromeProcess;
  proc.pid = pid;
  proc.stderr = new EventEmitter();
  proc.exitCode = null;
  proc.signalCode = null;
  proc.kill = () => true;
  return proc;
}

function attach(proc: FakeChromeProcess, startedAt = Date.now()) {
  return attachManagedBrowserProcessDiagnostics({
    proc: proc as unknown as Parameters<typeof attachManagedBrowserProcessDiagnostics>[0]["proc"],
    profileName: "player-one",
    userDataDir: "/tmp/player-one-browser-user-data-does-not-exist",
    startedAt,
  });
}

function endProcess(proc: FakeChromeProcess, code: number | null, signal: NodeJS.Signals | null) {
  proc.exitCode = code;
  proc.signalCode = signal;
  proc.emit("exit", code, signal);
  proc.emit("close", code, signal);
}

function lastLine() {
  return hoisted.lines.at(-1);
}

beforeEach(() => {
  hoisted.lines.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("managed browser exit diagnostics", () => {
  it("warns with cause and stderr tail when the browser dies unasked", () => {
    const proc = createFakeChromeProcess();
    attach(proc, Date.now() - 1500);
    proc.stderr.emit("data", Buffer.from("Fatal error: renderer gone\n"));

    endProcess(proc, null, "SIGSEGV");

    const line = lastLine();
    expect(line?.level).toBe("warn");
    expect(line?.message).toContain("evt=browser.exit");
    expect(line?.message).toContain('profile="player-one"');
    expect(line?.message).toContain("expected=false");
    expect(line?.message).toContain("signal=SIGSEGV");
    expect(line?.message).toContain("code=none");
    expect(line?.message).toMatch(/uptimeMs=1[45]\d\d/);
    expect(line?.message).toContain("Fatal error: renderer gone");
  });

  it("records a stop we asked for as expected, without the stderr noise", async () => {
    const proc = createFakeChromeProcess();
    attach(proc);
    proc.stderr.emit("data", Buffer.from("libva error: /usr/lib/dri driver not found\n"));
    proc.exitCode = 0;

    await stopPlayerOneChrome({
      pid: -1,
      exe: { kind: "chromium", path: "/usr/bin/chromium" },
      userDataDir: "/tmp/player-one-browser-user-data-does-not-exist",
      cdpPort: 18800,
      startedAt: Date.now(),
      proc: proc as unknown as Parameters<typeof stopPlayerOneChrome>[0]["proc"],
    });
    endProcess(proc, 0, null);

    const line = lastLine();
    expect(line?.level).toBe("info");
    expect(line?.message).toContain("expected=true");
    expect(line?.message).toContain("code=0");
    expect(line?.message).not.toContain("libva error");
  });

  it("keeps a death nobody asked for unexpected when its owner cleans up after it (#847)", () => {
    const proc = createFakeChromeProcess();
    attach(proc);
    // The owner's exit handler (attachRunning) stops the dead browser, and that
    // stop marks it stop-requested before the deferred exit line is written.
    proc.once("exit", () => {
      void stopPlayerOneChrome({
        pid: -1,
        exe: { kind: "chromium", path: "/usr/bin/chromium" },
        userDataDir: "/tmp/player-one-browser-user-data-does-not-exist",
        cdpPort: 18800,
        startedAt: Date.now(),
        proc: proc as unknown as Parameters<typeof stopPlayerOneChrome>[0]["proc"],
      });
    });
    proc.stderr.emit("data", Buffer.from("Check failed: renderer launch\n"));

    endProcess(proc, null, "SIGABRT");

    const line = lastLine();
    expect(line?.level).toBe("warn");
    expect(line?.message).toContain("expected=false");
    expect(line?.message).toContain("signal=SIGABRT");
    expect(line?.message).toContain("Check failed: renderer launch");
  });

  it("keeps only a bounded tail of a chatty browser's stderr", () => {
    const proc = createFakeChromeProcess();
    const diagnostics = attach(proc);
    for (let i = 0; i < 200; i += 1) {
      proc.stderr.emit("data", Buffer.from(`${"warning ".repeat(20)}\n`));
    }
    proc.stderr.emit("data", Buffer.from("the last gasp\n"));

    const tail = diagnostics.readStderrTail();
    expect(tail.length).toBeLessThanOrEqual(CHROME_STDERR_HINT_MAX_CHARS);
    expect(tail.endsWith("the last gasp")).toBe(true);
  });

  it("still reports the exit when the stderr pipe never closes", () => {
    vi.useFakeTimers();
    const proc = createFakeChromeProcess();
    attach(proc);

    proc.emit("exit", 1, null);
    expect(lastLine()).toBeUndefined();

    vi.advanceTimersByTime(1000);
    expect(lastLine()?.message).toContain("code=1");
  });

  it("reports the exit once, whichever of exit and close lands first", () => {
    const proc = createFakeChromeProcess();
    attach(proc);

    endProcess(proc, 0, null);
    proc.emit("close", 0, null);

    expect(hoisted.lines.filter((line) => line.message.includes("evt=browser.exit"))).toHaveLength(1);
  });
});

describe("formatManagedBrowserExitLine", () => {
  it("truncates an oversized stderr tail to the hint budget", () => {
    const line = formatManagedBrowserExitLine({
      profileName: "player-one",
      pid: 4242,
      code: null,
      signal: "SIGKILL",
      uptimeMs: 900,
      expected: false,
      stderrTail: "x".repeat(CHROME_STDERR_HINT_MAX_CHARS * 3),
    });
    const tail = line.split("Chrome stderr (tail):\n")[1] ?? "";
    expect(tail).toHaveLength(CHROME_STDERR_HINT_MAX_CHARS);
  });

  it("never reports a negative uptime when the clock moves backwards", () => {
    const line = formatManagedBrowserExitLine({
      profileName: "player-one",
      pid: 1,
      code: 0,
      signal: null,
      uptimeMs: -50,
      expected: true,
      stderrTail: "",
    });
    expect(line).toContain("uptimeMs=0");
  });
});
