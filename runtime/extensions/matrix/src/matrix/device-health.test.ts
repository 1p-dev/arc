import { describe, expect, it } from "vitest";
import { isPlayerOneManagedMatrixDevice, summarizeMatrixDeviceHealth } from "./device-health.js";

describe("matrix device health", () => {
  it("detects Player One-managed device names", () => {
    expect(isPlayerOneManagedMatrixDevice("Player One Gateway")).toBe(true);
    expect(isPlayerOneManagedMatrixDevice("Player One Debug")).toBe(true);
    expect(isPlayerOneManagedMatrixDevice("Element iPhone")).toBe(false);
    expect(isPlayerOneManagedMatrixDevice(null)).toBe(false);
  });

  it("still counts a device an older build named as one of ours (ruling 45)", () => {
    // Literal on purpose: the name the homeserver kept from before the rename.
    expect(isPlayerOneManagedMatrixDevice("OpenClaw Gateway")).toBe(true);
    expect(isPlayerOneManagedMatrixDevice("OpenClawGateway")).toBe(false);
    expect(isPlayerOneManagedMatrixDevice("My OpenClaw Gateway")).toBe(false);
    const summary = summarizeMatrixDeviceHealth([
      { deviceId: "new", displayName: "Player One Gateway", current: true },
      { deviceId: "old", displayName: "OpenClaw Gateway", current: false },
    ]);
    expect(summary.stalePlayerOneDevices).toEqual([expect.objectContaining({ deviceId: "old" })]);
  });

  it("summarizes stale Player One-managed devices separately from the current device", () => {
    const summary = summarizeMatrixDeviceHealth([
      {
        deviceId: "du314Zpw3A",
        displayName: "Player One Gateway",
        current: true,
      },
      {
        deviceId: "BritdXC6iL",
        displayName: "Player One Gateway",
        current: false,
      },
      {
        deviceId: "G6NJU9cTgs",
        displayName: "Player One Debug",
        current: false,
      },
      {
        deviceId: "phone123",
        displayName: "Element iPhone",
        current: false,
      },
    ]);

    expect(summary.currentDeviceId).toBe("du314Zpw3A");
    expect(summary.currentPlayerOneDevices).toEqual([expect.objectContaining({ deviceId: "du314Zpw3A" })]);
    expect(summary.stalePlayerOneDevices).toEqual([
      expect.objectContaining({ deviceId: "BritdXC6iL" }),
      expect.objectContaining({ deviceId: "G6NJU9cTgs" }),
    ]);
  });
});
