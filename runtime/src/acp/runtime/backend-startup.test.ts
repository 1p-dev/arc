import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __testing,
  acpBackendStartupWaitMs,
  acpComputerStartupWaitMs,
  holdAcpBackendsForStartup,
  requireAcpBackendWhenReady,
} from "./backend-startup.js";
import { AcpRuntimeError } from "./errors.js";
import type { AcpRuntimeBackend } from "./registry.js";
import type { AcpRuntime } from "./types.js";

/**
 * A boot resumes interrupted runs before plugin services register the ACP
 * backend (roll 55 on mai), so an ACP turn at boot waits for its backend
 * inside a bounded window; outside it, nothing waits.
 */

const backend: AcpRuntimeBackend = { id: "acpx", runtime: {} as AcpRuntime };
const missing = () => new AcpRuntimeError("ACP_BACKEND_MISSING", "ACP runtime backend is not configured.");
const notReady = () => new AcpRuntimeError("ACP_BACKEND_UNAVAILABLE", "ACP runtime backend is currently unavailable.");

/** A clock the wait advances, so a test runs no real timers. */
function fakeClock(start = 1_000) {
  let now = start;
  return {
    now: () => now,
    wait: vi.fn(async (ms: number) => {
      now += ms;
    }),
  };
}

afterEach(() => {
  __testing.resetAcpBackendStartupForTests();
});

describe("ACP backend startup window", () => {
  it("waits for nothing outside a boot", () => {
    expect(acpBackendStartupWaitMs({ missing: true })).toBe(0);
    expect(acpBackendStartupWaitMs({ missing: false })).toBe(0);
  });

  it("waits for a missing backend only while plugin services start, and for an unready one until the window ends", () => {
    const started = holdAcpBackendsForStartup({ now: 0, maxWaitMs: 60_000 });
    expect(acpBackendStartupWaitMs({ missing: true, now: 10_000 })).toBe(50_000);
    started();
    expect(acpBackendStartupWaitMs({ missing: true, now: 10_000 })).toBe(0);
    expect(acpBackendStartupWaitMs({ missing: false, now: 10_000 })).toBe(50_000);
    expect(acpBackendStartupWaitMs({ missing: false, now: 70_000 })).toBe(0);
  });

  it("returns the backend once it registers, and reports the wait", async () => {
    const clock = fakeClock();
    holdAcpBackendsForStartup({ now: clock.now() });
    let calls = 0;
    const onSettled = vi.fn();
    const found = await requireAcpBackendWhenReady({
      require: () => {
        calls += 1;
        if (calls < 3) {
          throw missing();
        }
        return backend;
      },
      onSettled,
      ...clock,
    });
    expect(found).toBe(backend);
    expect(clock.wait).toHaveBeenCalledTimes(2);
    expect(onSettled).toHaveBeenCalledWith("ready", 500);
  });

  it("fails at once when plugin services have started and no backend registered", async () => {
    const clock = fakeClock();
    holdAcpBackendsForStartup({ now: clock.now() })();
    const error = await requireAcpBackendWhenReady({
      require: () => {
        throw missing();
      },
      ...clock,
    }).catch((caught: unknown) => caught);
    expect((error as AcpRuntimeError).code).toBe("ACP_BACKEND_MISSING");
    expect(clock.wait).not.toHaveBeenCalled();
  });

  it("gives up on a backend that never gets ready when the window ends", async () => {
    const clock = fakeClock(0);
    holdAcpBackendsForStartup({ now: 0, maxWaitMs: 1_000 })();
    const onSettled = vi.fn();
    const error = await requireAcpBackendWhenReady({
      require: () => {
        throw notReady();
      },
      onSettled,
      ...clock,
    }).catch((caught: unknown) => caught);
    expect((error as AcpRuntimeError).code).toBe("ACP_BACKEND_UNAVAILABLE");
    expect(onSettled).toHaveBeenCalledWith("gave-up", 1_000);
  });

  it("stops waiting when the turn is stopped", async () => {
    const clock = fakeClock();
    holdAcpBackendsForStartup({ now: clock.now() });
    const controller = new AbortController();
    clock.wait.mockImplementation(async (ms: number) => {
      controller.abort();
      await Promise.resolve(ms);
    });
    const error = await requireAcpBackendWhenReady({
      require: () => {
        throw missing();
      },
      signal: controller.signal,
      ...clock,
    }).catch((caught: unknown) => caught);
    expect((error as AcpRuntimeError).code).toBe("ACP_BACKEND_MISSING");
    expect(clock.wait).toHaveBeenCalledTimes(1);
  });

  it("throws any other failure at once, even at boot", async () => {
    const clock = fakeClock();
    holdAcpBackendsForStartup({ now: clock.now() });
    const error = await requireAcpBackendWhenReady({
      require: () => {
        throw new Error("boom");
      },
      ...clock,
    }).catch((caught: unknown) => caught);
    expect((error as Error).message).toBe("boom");
    expect(clock.wait).not.toHaveBeenCalled();
  });

  it("bounds paired-computer Sidekick reconnect waits independently of plugin services finishing", () => {
    expect(acpComputerStartupWaitMs()).toBe(0);
    const started = holdAcpBackendsForStartup({ now: 1_000, maxWaitMs: 120_000, computerMaxWaitMs: 60_000 });
    expect(acpComputerStartupWaitMs({ now: 11_000 })).toBe(50_000);
    // Plugin services finishing does not cut off Sidekick's reconnect window.
    started();
    expect(acpComputerStartupWaitMs({ now: 21_000 })).toBe(40_000);
    expect(acpComputerStartupWaitMs({ now: 61_000 })).toBe(0);
    expect(acpComputerStartupWaitMs({ now: 90_000 })).toBe(0);
  });
});
