import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stripRedundantSubsystemPrefixForConsole } from "../logging/subsystem.js";
import {
  consumeWatchdogRestartMarker,
  resolveSystemdWatchdogConfig,
  scheduleWatchdogDrillIfRequested,
  startSystemdWatchdog,
  WATCHDOG_HEARTBEAT_MAX_MS,
  WATCHDOG_RESTART_MARKER_ENV,
  type SystemdWatchdogHandle,
} from "./systemd-watchdog.js";

const quiet = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

describe("systemd watchdog config (#468)", () => {
  it("is off without NOTIFY_SOCKET (non-systemd, k8s)", () => {
    expect(resolveSystemdWatchdogConfig({ WATCHDOG_USEC: "120000000" })).toBeNull();
  });

  it("is off when the unit has no WatchdogSec (NOTIFY_SOCKET alone)", () => {
    expect(
      resolveSystemdWatchdogConfig({ NOTIFY_SOCKET: "/run/user/1000/systemd/notify" }),
    ).toBeNull();
    expect(
      resolveSystemdWatchdogConfig({ NOTIFY_SOCKET: "/run/x", WATCHDOG_USEC: "0" }),
    ).toBeNull();
    expect(
      resolveSystemdWatchdogConfig({ NOTIFY_SOCKET: "/run/x", WATCHDOG_USEC: "nope" }),
    ).toBeNull();
  });

  it("beats every quarter window, capped at 30s: 120s window -> 30s beat", () => {
    const cfg = resolveSystemdWatchdogConfig({
      NOTIFY_SOCKET: "/run/user/1000/systemd/notify",
      WATCHDOG_USEC: "120000000",
    });
    expect(cfg).toEqual({
      notifySocket: "/run/user/1000/systemd/notify",
      windowMs: 120_000,
      intervalMs: WATCHDOG_HEARTBEAT_MAX_MS,
    });
    // A tighter window beats proportionally faster (drill units use 10s).
    expect(
      resolveSystemdWatchdogConfig({ NOTIFY_SOCKET: "/run/x", WATCHDOG_USEC: "10000000" })
        ?.intervalMs,
    ).toBe(2_500);
    // A huge window still beats at least every 30s.
    expect(
      resolveSystemdWatchdogConfig({ NOTIFY_SOCKET: "/run/x", WATCHDOG_USEC: "3600000000" })
        ?.intervalMs,
    ).toBe(WATCHDOG_HEARTBEAT_MAX_MS);
  });

  it("ignores WATCHDOG_PID on purpose (the main pid is the respawn wrapper, not the loop that wedges)", () => {
    const cfg = resolveSystemdWatchdogConfig({
      NOTIFY_SOCKET: "/run/x",
      WATCHDOG_USEC: "120000000",
      WATCHDOG_PID: "999999",
    });
    expect(cfg).not.toBeNull();
  });
});

describe("systemd watchdog log lines survive the console formatter (#468)", () => {
  it("keeps the literal 'watchdog armed:' that the install script greps for", () => {
    // The console drops a message prefix equal to the display subsystem. With
    // a "gateway/watchdog" logger the arm line printed as "[watchdog] armed:"
    // on mai and the grep found nothing; the logger is "gateway/liveness".
    const line = "watchdog armed: 120s window, 30s heartbeat (systemd-notify, NotifyAccess=all)";
    expect(stripRedundantSubsystemPrefixForConsole(line, "liveness")).toBe(line);
    expect(stripRedundantSubsystemPrefixForConsole(line, "watchdog")).not.toContain(
      "watchdog armed:",
    );
  });
});

describe("systemd watchdog heartbeat (#468)", () => {
  let handle: SystemdWatchdogHandle | null = null;
  afterEach(() => {
    handle?.stop();
    handle = null;
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  const env = { NOTIFY_SOCKET: "/run/x", WATCHDOG_USEC: "120000000" };

  it("returns null and spawns nothing when systemd did not ask for a watchdog", () => {
    const send = vi.fn();
    expect(startSystemdWatchdog({ env: {}, send, logger: quiet })).toBeNull();
    expect(send).not.toHaveBeenCalled();
    expect(quiet.info).not.toHaveBeenCalled();
  });

  it("logs the arm line, beats immediately and then every interval from the event loop", () => {
    vi.useFakeTimers();
    const send = vi.fn((_m: string, cb: (e: Error | null) => void) => cb(null));
    handle = startSystemdWatchdog({ env, send, logger: quiet });
    expect(handle).not.toBeNull();
    expect(quiet.info).toHaveBeenCalledWith(
      "watchdog armed: 120s window, 30s heartbeat (systemd-notify, NotifyAccess=all)",
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toBe("WATCHDOG=1");
    vi.advanceTimersByTime(30_000 * 3);
    expect(send).toHaveBeenCalledTimes(4);
    expect(handle?.beats()).toBe(4);
  });

  it("is a per-process singleton: a second arm returns the same handle and adds no timer", () => {
    vi.useFakeTimers();
    const send = vi.fn((_m: string, cb: (e: Error | null) => void) => cb(null));
    handle = startSystemdWatchdog({ env, send, logger: quiet });
    const again = startSystemdWatchdog({ env, send, logger: quiet });
    expect(again).toBe(handle);
    vi.advanceTimersByTime(30_000);
    expect(send).toHaveBeenCalledTimes(2); // arm beat + one tick, not two ticks
  });

  it("stops beating while the loop is blocked -- the property the whole mechanism rests on", () => {
    // A worker-thread heartbeat would keep calling `send` here. The timer is
    // on the main loop, so a synchronous block starves it: across a 95s
    // wall-clock block nothing is sent, and the first beat after the block is
    // reported as a measured stall.
    vi.useFakeTimers();
    let nowMs = 0;
    const send = vi.fn((_m: string, cb: (e: Error | null) => void) => cb(null));
    handle = startSystemdWatchdog({ env, send, logger: quiet, now: () => nowMs });
    nowMs = 30_000;
    vi.advanceTimersByTime(30_000);
    expect(send).toHaveBeenCalledTimes(2);
    // Wall clock moves 95s but the loop runs no timers (blocked).
    nowMs = 125_000;
    expect(send).toHaveBeenCalledTimes(2);
    // Loop unblocks; the next tick fires 65s late and says so.
    vi.advanceTimersByTime(30_000);
    expect(send).toHaveBeenCalledTimes(3);
    expect(quiet.warn).toHaveBeenCalledWith(
      expect.stringContaining("event loop stall: watchdog heartbeat fired 65000ms late"),
    );
  });

  it("does not stack a second notify while one is in flight, and logs send failures at most every 10 minutes", () => {
    vi.useFakeTimers();
    let nowMs = 0;
    const pending: Array<(e: Error | null) => void> = [];
    const send = vi.fn((_m: string, cb: (e: Error | null) => void) => {
      pending.push(cb);
    });
    handle = startSystemdWatchdog({ env, send, logger: quiet, now: () => nowMs });
    expect(send).toHaveBeenCalledTimes(1);
    nowMs = 30_000;
    vi.advanceTimersByTime(30_000);
    expect(send).toHaveBeenCalledTimes(1); // first still in flight
    pending.shift()?.(new Error("spawn systemd-notify ENOENT"));
    expect(quiet.error).toHaveBeenCalledTimes(1);
    nowMs = 60_000;
    vi.advanceTimersByTime(30_000);
    expect(send).toHaveBeenCalledTimes(2);
    pending.shift()?.(new Error("spawn systemd-notify ENOENT"));
    expect(quiet.error).toHaveBeenCalledTimes(1); // throttled
    expect(handle?.beats()).toBe(0);
  });
});

describe("watchdog drill flag (#468)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("is ignored when the watchdog is not armed, so it can never wedge an unsupervised gateway", () => {
    vi.useFakeTimers();
    expect(
      scheduleWatchdogDrillIfRequested({ EASY_WATCHDOG_DRILL_BLOCK_AFTER_MS: "10" }, false, quiet),
    ).toBe(false);
    expect(quiet.warn).toHaveBeenCalledWith(expect.stringContaining("not armed"));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("is ignored when unset or malformed", () => {
    expect(scheduleWatchdogDrillIfRequested({}, true, quiet)).toBe(false);
    expect(
      scheduleWatchdogDrillIfRequested({ EASY_WATCHDOG_DRILL_BLOCK_AFTER_MS: "soon" }, true, quiet),
    ).toBe(false);
  });

  it("schedules the block when armed (the block itself is exercised on a host, not in vitest)", () => {
    vi.useFakeTimers();
    expect(
      scheduleWatchdogDrillIfRequested({ EASY_WATCHDOG_DRILL_BLOCK_AFTER_MS: "5000" }, true, quiet),
    ).toBe(true);
    expect(quiet.warn).toHaveBeenCalledWith(expect.stringContaining("will block in 5000ms"));
    expect(vi.getTimerCount()).toBe(1);
    vi.clearAllTimers(); // never let the spin run under the test runner
  });
});

describe("watchdog restart marker (#468)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
  const tmpMarker = (content?: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wd468-"));
    dirs.push(dir);
    const p = path.join(dir, "marker");
    if (content !== undefined) {
      fs.writeFileSync(p, content);
    }
    return p;
  };

  it("is null without the env, without the file, and on a non-watchdog result", () => {
    expect(consumeWatchdogRestartMarker({})).toBeNull();
    expect(consumeWatchdogRestartMarker({ [WATCHDOG_RESTART_MARKER_ENV]: tmpMarker() })).toBeNull();
    const p = tmpMarker("result=signal\nat=2026-08-19T19:33:12Z\n");
    expect(consumeWatchdogRestartMarker({ [WATCHDOG_RESTART_MARKER_ENV]: p })).toBeNull();
  });

  it("reads the ExecStopPost marker once and removes it so the next boot stays quiet", () => {
    const p = tmpMarker("result=watchdog\nat=2026-08-19T19:33:12Z\nexit=killed/KILL\n");
    const env = { [WATCHDOG_RESTART_MARKER_ENV]: p };
    expect(consumeWatchdogRestartMarker(env)).toEqual({
      at: "2026-08-19T19:33:12Z",
      result: "watchdog",
      exit: "killed/KILL",
      path: p,
    });
    expect(fs.existsSync(p)).toBe(false);
    expect(consumeWatchdogRestartMarker(env)).toBeNull();
  });
});
