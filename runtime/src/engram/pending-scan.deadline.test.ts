import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inspectPendingWithinDeadline } from "./pending-scan.js";
import type { EngramPendingWork, EngramRuntimeAdapter } from "./types.js";

type InspectPending = EngramRuntimeAdapter["inspectPending"];

/**
 * A Space whose pending-work check outlasts its deadline is deferred, not
 * failed (#13): the deadline comes back as a value, and the walk's signal is
 * aborted so a check given up on stops reading. Since the move to the shared
 * infra/timeout.ts the deadline is recognized by its TimeoutError, so any other
 * failure still reaches the caller to classify.
 */
describe("inspectPendingWithinDeadline", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reports the deadline as a value and aborts the walk's signal", async () => {
    let walk: AbortSignal | undefined;
    const inspectPending = vi.fn<InspectPending>((_slug, _snapshot, options) => {
      walk = options?.signal;
      return new Promise<EngramPendingWork>(() => {});
    });

    const result = inspectPendingWithinDeadline({ inspectPending }, "slow-space", 50);
    await vi.advanceTimersByTimeAsync(50);

    await expect(result).resolves.toEqual({ ok: false, timedOutAfterMs: 50 });
    expect(walk?.aborted).toBe(true);
    expect(walk?.reason).toMatchObject({ name: "TimeoutError" });
  });

  it("throws any other failure for the caller to classify", async () => {
    const failure = new Error("engram_pending_manifest_unreadable");
    const inspectPending = vi.fn<InspectPending>(async () => {
      throw failure;
    });

    await expect(inspectPendingWithinDeadline({ inspectPending }, "broken-space", 50)).rejects.toBe(failure);
  });
});
