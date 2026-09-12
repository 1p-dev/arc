import { describe, expect, it } from "vitest";
import {
  STALE_DEVICE_WINDOW_MS,
  isRevocableOtherDevice,
  isStaleDevice,
  lastUsedMs,
  staleSinceMs,
  staleNote,
} from "@/pages/devices-utils";

const NOW_MS = Date.UTC(2026, 6, 12);
const DAY_MS = 24 * 60 * 60 * 1000;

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

  it("asks staleness of the connection record, falling back to when it was paired", () => {
    expect(staleSinceMs({ lastConnectedAtMs: 900, createdAtMs: 100 })).toBe(900);
    expect(staleSinceMs({ createdAtMs: 100 })).toBe(100);
    // Token activity says the token was used, not that the device connected.
    expect(staleSinceMs({ tokens: { operator: { lastUsedAtMs: 500 } } })).toBeUndefined();
  });

  it("excludes the current and reserved system devices from revoke targets", () => {
    expect(isRevocableOtherDevice({ deviceId: "current" }, "current")).toBe(false);
    expect(isRevocableOtherDevice({ deviceId: "system", reserved: true }, "current")).toBe(false);
    expect(isRevocableOtherDevice({ deviceId: "browser" }, "current")).toBe(true);
  });
});

describe("stale devices", () => {
  it("marks a device unseen for more than a fortnight as stale", () => {
    expect(isStaleDevice({ lastConnectedAtMs: NOW_MS - STALE_DEVICE_WINDOW_MS - 1 }, NOW_MS)).toBe(
      true,
    );
    expect(isStaleDevice({ lastConnectedAtMs: NOW_MS - STALE_DEVICE_WINDOW_MS }, NOW_MS)).toBe(
      false,
    );
  });

  it("leaves a device with no timestamps alone, as the runtime sweep does", () => {
    expect(isStaleDevice({}, NOW_MS)).toBe(false);
  });

  it("counts a never-connected pairing from the day it was made", () => {
    expect(isStaleDevice({ createdAtMs: NOW_MS - STALE_DEVICE_WINDOW_MS - 1 }, NOW_MS)).toBe(true);
    expect(isStaleDevice({ createdAtMs: NOW_MS - DAY_MS }, NOW_MS)).toBe(false);
  });

  it("never calls a connected device stale, whatever the timestamps say", () => {
    expect(isStaleDevice({ connected: true }, NOW_MS)).toBe(false);
    expect(isStaleDevice({ connected: true, stale: true }, NOW_MS)).toBe(false);
  });

  it("trusts the runtime's own verdict when it sends one", () => {
    expect(isStaleDevice({ stale: true, lastConnectedAtMs: NOW_MS }, NOW_MS)).toBe(true);
    expect(isStaleDevice({ stale: false, lastConnectedAtMs: 0 }, NOW_MS)).toBe(false);
  });

  it("says how long a stale device has been away, or that it never connected", () => {
    expect(staleNote({ lastConnectedAtMs: NOW_MS - 30 * DAY_MS }, NOW_MS)).toBe(
      "not seen for 30 days",
    );
    expect(staleNote({ stale: true, lastConnectedAtMs: NOW_MS - DAY_MS }, NOW_MS)).toBe(
      "not seen for 1 day",
    );
    expect(staleNote({ createdAtMs: NOW_MS - 30 * DAY_MS }, NOW_MS)).toBe("never connected");
    expect(staleNote({ connected: true }, NOW_MS)).toBeNull();
  });
});
