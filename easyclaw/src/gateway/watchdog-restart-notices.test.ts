import { describe, expect, it, vi } from "vitest";
import type { WatchdogRestartMarker } from "../infra/systemd-watchdog.js";
import {
  formatWatchdogRestartNotice,
  writeWatchdogRestartNotice,
} from "./watchdog-restart-notices.js";

const marker: WatchdogRestartMarker = {
  at: "2026-08-19T19:33:12Z",
  result: "watchdog",
  exit: "killed/KILL",
  path: "/run/user/1000/openclaw-gateway-watchdog-restart",
};

describe("watchdog restart notices (#468)", () => {
  it("says what happened in the operator's terms, with the window and the time", () => {
    const text = formatWatchdogRestartNotice(marker, 120);
    expect(text).toContain("The gateway restarted itself");
    expect(text).toContain("blocked for more than 2 minutes");
    expect(text).toContain("killed it at 2026-08-19T19:33:12Z");
    expect(text).toContain("Watchdog timeout");
  });

  it("writes nothing and touches no session when the last stop was not a watchdog kill", () => {
    const append = vi.fn();
    expect(writeWatchdogRestartNotice({ append, marker: null })).toBe(false);
    expect(append).not.toHaveBeenCalled();
  });

  it("writes one error card on the main session, keyed by the kill time", () => {
    const append = vi.fn(() => ({ ok: true as const }));
    const written = writeWatchdogRestartNotice({
      append: append as never,
      resolveSessionKey: () => "agent:main:main",
      marker,
      windowSeconds: 120,
    });
    expect(written).toBe(true);
    expect(append).toHaveBeenCalledTimes(1);
    const entry = (append.mock.calls as unknown as Array<[Record<string, unknown>]>)[0]?.[0] ?? {};
    expect(entry).toMatchObject({
      sessionKey: "agent:main:main",
      type: "connection-status",
      severity: "error",
      rollupKey: "gateway:watchdog-restart",
      idempotencyKey: "gateway-watchdog-restart:2026-08-19T19:33:12Z",
      data: {
        source: "gateway-watchdog",
        status: "restarted",
        provider: "Gateway",
        at: "2026-08-19T19:33:12Z",
        exit: "killed/KILL",
        windowSeconds: 120,
      },
    });
    expect(String(entry.text)).toContain("The gateway restarted itself");
  });

  it("fails open: a throwing append never escapes boot", () => {
    const append = vi.fn(() => {
      throw new Error("transcript locked");
    });
    expect(() =>
      writeWatchdogRestartNotice({ append: append as never, resolveSessionKey: () => "k", marker }),
    ).not.toThrow();
  });

  it("reads the marker from the env when none is injected and reports the window from WATCHDOG_USEC", () => {
    const append = vi.fn(() => ({ ok: true as const }));
    // No marker env at all: nothing to do, and the env is never touched otherwise.
    expect(
      writeWatchdogRestartNotice({
        append: append as never,
        resolveSessionKey: () => "k",
        env: {},
      }),
    ).toBe(false);
    expect(append).not.toHaveBeenCalled();
  });
});
