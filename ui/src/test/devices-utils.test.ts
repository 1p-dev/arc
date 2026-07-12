import { describe, expect, it } from "vitest";
import { INACTIVE_DEVICE_WINDOW_MS, isInactiveDevice, lastUsedMs } from "@/pages/devices-utils";

const NOW_MS = Date.UTC(2026, 6, 12);

describe("device activity", () => {
  it("uses the newest token activity timestamp", () => {
    expect(
      lastUsedMs({
        createdAtMs: 100,
        approvedAtMs: 200,
        tokens: {
          operator: { createdAtMs: 300, rotatedAtMs: 400, lastUsedAtMs: 500 },
          node: { lastUsedAtMs: 450 },
        },
      }),
    ).toBe(500);
  });

  it("falls back to approval and creation timestamps", () => {
    expect(lastUsedMs({ createdAtMs: 100, approvedAtMs: 200 })).toBe(200);
    expect(lastUsedMs({ createdAtMs: 100 })).toBe(100);
  });

  it("marks devices unused for more than 30 days as inactive", () => {
    expect(
      isInactiveDevice(
        { tokens: { operator: { lastUsedAtMs: NOW_MS - INACTIVE_DEVICE_WINDOW_MS - 1 } } },
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      isInactiveDevice(
        { tokens: { operator: { lastUsedAtMs: NOW_MS - INACTIVE_DEVICE_WINDOW_MS } } },
        NOW_MS,
      ),
    ).toBe(false);
  });

  it("treats a device with no timestamps as inactive", () => {
    expect(isInactiveDevice({}, NOW_MS)).toBe(true);
  });
});
