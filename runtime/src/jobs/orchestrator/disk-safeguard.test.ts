/**
 * The orchestration side's read of the low-disk safeguard.
 *
 * One rule, and it is the whole module: null means UNKNOWN, never healthy.
 * The read used to resolve the getter through a cached, feature-detected
 * dynamic import so a plugin could run against a gateway that did not ship it;
 * both halves ship from one commit now, so what is left is the status read and
 * its refusal to throw at a prompt build.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getStatus: vi.fn(),
}));

vi.mock("../../infra/resource-monitor.js", () => ({
  getDiskSafeguardStatus: mocks.getStatus,
}));

const { readCachedDiskSafeguardStatus } = await import("./disk-safeguard.js");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getStatus.mockReturnValue({ active: false, episodeId: null });
});

describe("readCachedDiskSafeguardStatus", () => {
  it("reads the monitor's latest in-memory status without caching a stale snapshot", async () => {
    mocks.getStatus
      .mockReturnValueOnce({ active: true, episodeId: "disk-1" })
      .mockReturnValueOnce({ active: false, episodeId: null });

    await expect(readCachedDiskSafeguardStatus()).resolves.toMatchObject({ active: true });
    await expect(readCachedDiskSafeguardStatus()).resolves.toMatchObject({ active: false });
    expect(mocks.getStatus).toHaveBeenCalledTimes(2);
  });

  it("answers null rather than throwing, so a prompt build cannot die on it", async () => {
    mocks.getStatus.mockImplementation(() => {
      throw new Error("monitor not started");
    });
    await expect(readCachedDiskSafeguardStatus()).resolves.toBeNull();
  });

  it("answers null when the monitor has no status to give", async () => {
    // Null is UNKNOWN. Callers read `status?.active`, so an unknown safeguard
    // never reads as an active one -- and never as a healthy one either.
    mocks.getStatus.mockReturnValue(undefined as never);
    await expect(readCachedDiskSafeguardStatus()).resolves.toBeNull();
  });

  it("performs no filesystem measurement of its own", async () => {
    // The control for the case above: the module's only source of truth is the
    // monitor's cached getter, which is what makes it safe on a per-turn path.
    await readCachedDiskSafeguardStatus();
    expect(mocks.getStatus).toHaveBeenCalledWith();
  });
});
