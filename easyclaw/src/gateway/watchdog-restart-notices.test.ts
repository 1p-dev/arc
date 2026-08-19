import { describe, expect, it, vi } from "vitest";
import type { WatchdogRestartMarker } from "../infra/systemd-watchdog.js";
import { formatWatchdogRestartLogLine, reportWatchdogRestart } from "./watchdog-restart-notices.js";

const marker: WatchdogRestartMarker = {
  at: "2026-08-19T19:33:12Z",
  result: "watchdog",
  exit: "killed/KILL",
  path: "/run/user/1000/openclaw-gateway-watchdog-restart",
};

describe("watchdog restart report (#468)", () => {
  it("names the window, the kill time and where to look", () => {
    const line = formatWatchdogRestartLogLine(marker, 120);
    expect(line).toContain("gateway restarted itself: event loop blocked >120s");
    expect(line).toContain("killed the previous process at 2026-08-19T19:33:12Z");
    expect(line).toContain("(exit killed/KILL)");
    expect(line).toContain("Watchdog timeout");
  });

  it("logs nothing when the last stop was not a watchdog kill", () => {
    const logger = { error: vi.fn() };
    expect(reportWatchdogRestart({ marker: null, logger })).toBe(false);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("writes exactly one ERROR line on the boot after a kill (operator ruling: log, no card)", () => {
    const logger = { error: vi.fn() };
    expect(reportWatchdogRestart({ marker, windowSeconds: 120, logger })).toBe(true);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(String(logger.error.mock.calls[0]?.[0])).toContain(
      "gateway restarted itself: event loop blocked >120s",
    );
  });

  it("reads the marker from the env when none is injected: no env, nothing to report", () => {
    const logger = { error: vi.fn() };
    expect(reportWatchdogRestart({ env: {}, logger })).toBe(false);
    expect(logger.error).not.toHaveBeenCalled();
  });
});
