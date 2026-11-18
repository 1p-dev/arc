import { describe, expect, it } from "vitest";
import { deviceGivingNameTo, type NamedPairedDevice, planDeviceNamesInUse } from "./paired-device-names.js";

/**
 * The device in use keeps the plain name and the duplicates nobody uses take
 * the numbers (operator ruling 2026-11-18), as the one-time pass gives them.
 * The rows are shaped like mai's on that day.
 */

const DAY = 24 * 60 * 60 * 1000;

function device(deviceId: string, displayName: string, extra: Partial<NamedPairedDevice> = {}): NamedPairedDevice {
  return { deviceId, displayName, role: "operator", createdAtMs: 0, ...extra };
}

function namesAfter(devices: NamedPairedDevice[]): Record<string, string | undefined> {
  const renames = new Map(planDeviceNamesInUse(devices).map((rename) => [rename.deviceId, rename]));
  return Object.fromEntries(
    devices.map((row) => {
      const rename = renames.get(row.deviceId);
      return [row.deviceId, rename ? rename.to : (row.label ?? row.displayName)];
    }),
  );
}

describe("the names the one-time pass gives", () => {
  // The first rule left the oldest rows plain and every live device numbered.
  const mai: NamedPairedDevice[] = [
    device("sign-in-sep", "Brave on Windows", { createdAtMs: 1 * DAY, lastConnectedAtMs: 7 * DAY }),
    device("sign-in-live", "Brave on Windows", {
      label: "Brave on Windows (18)",
      labelNumbered: true,
      createdAtMs: 40 * DAY,
      lastConnectedAtMs: 62 * DAY,
    }),
    device("extension-old", "Brave on Windows", {
      role: "node",
      label: "Brave on Windows (19)",
      labelNumbered: true,
      createdAtMs: 41 * DAY,
      lastConnectedAtMs: 43 * DAY,
    }),
    device("extension-live", "Brave on Windows", {
      role: "node",
      label: "Brave on Windows (20)",
      labelNumbered: true,
      createdAtMs: 43 * DAY,
      lastConnectedAtMs: 61 * DAY,
    }),
    device("extension-dev", "Brave on Windows dev", { role: "node", createdAtMs: 58 * DAY }),
    device("mac-old", "Felix’s MacBook Air", { role: "node", createdAtMs: 0, lastConnectedAtMs: 52 * DAY }),
    device("mac-live", "Felix’s MacBook Air", {
      role: "node",
      label: "Felix’s MacBook Air (2)",
      labelNumbered: true,
      createdAtMs: 52 * DAY,
      lastConnectedAtMs: 61 * DAY,
    }),
    device("internal", "Player One Internal Network", { clientId: "gateway-client", lastConnectedAtMs: 62 * DAY }),
  ];

  it("gives the plain name to the device in use, a Sidekick device before a sign-in, and numbers the rest by use", () => {
    expect(namesAfter(mai)).toEqual({
      "extension-live": "Brave on Windows",
      "extension-old": "Brave on Windows (2)",
      "sign-in-live": "Brave on Windows (3)",
      "sign-in-sep": "Brave on Windows (4)",
      "extension-dev": "Brave on Windows dev",
      "mac-live": "Felix’s MacBook Air",
      "mac-old": "Felix’s MacBook Air (2)",
      internal: "Player One Internal Network",
    });
    const plain = planDeviceNamesInUse(mai).find((rename) => rename.deviceId === "extension-live");
    expect(plain).toEqual({ deviceId: "extension-live", from: "Brave on Windows (20)", to: "Brave on Windows" });
    expect(planDeviceNamesInUse(mai).find((rename) => rename.deviceId === "sign-in-sep")).toMatchObject({
      label: "Brave on Windows (4)",
      labelNumbered: true,
    });
  });

  it("gives the newest the plain name when none of them has connected", () => {
    expect(
      namesAfter([
        device("first", "Safari on iPhone", { createdAtMs: 1 }),
        device("second", "Safari on iPhone", { createdAtMs: 2, label: "Safari on iPhone (2)", labelNumbered: true }),
      ]),
    ).toEqual({ first: "Safari on iPhone (2)", second: "Safari on iPhone" });
  });

  it("never renames a name given by hand, and numbers around it", () => {
    expect(
      namesAfter([
        device("labelled", "Chrome on Windows", { label: "Brave on Windows" }),
        device("also-labelled", "x", { label: "Brave on Windows (2)" }),
        device("brave-old", "Brave on Windows", { lastConnectedAtMs: 1 }),
        device("brave-live", "Brave on Windows", { lastConnectedAtMs: 2 }),
      ]),
    ).toEqual({
      labelled: "Brave on Windows",
      "also-labelled": "Brave on Windows (2)",
      "brave-live": "Brave on Windows (3)",
      "brave-old": "Brave on Windows (4)",
    });
  });

  // A machine that calls itself "Studio (2)" keeps that name, and the second
  // "Studio" is numbered past it.
  it("never gives a number some machine calls itself", () => {
    expect(
      namesAfter([
        device("studio-a", "Studio", { lastConnectedAtMs: 2 }),
        device("studio-b", "Studio", { lastConnectedAtMs: 1 }),
        device("studio-2", "Studio (2)"),
      ]),
    ).toEqual({ "studio-a": "Studio", "studio-b": "Studio (3)", "studio-2": "Studio (2)" });
  });

  it("finds nothing to do in a store it has already named", () => {
    const named = mai.map((row) => {
      const rename = planDeviceNamesInUse(mai).find((candidate) => candidate.deviceId === row.deviceId);
      return rename ? { ...row, label: rename.label, labelNumbered: rename.labelNumbered } : row;
    });

    expect(planDeviceNamesInUse(named)).toEqual([]);
  });
});

describe("the device that gives its name to one pairing or connecting now", () => {
  const STALE = new Set(["stale"]);
  const giving = (device: NamedPairedDevice, holder: NamedPairedDevice, connected?: string[]) =>
    deviceGivingNameTo(device, [holder], {
      connectedDeviceIds: connected ? new Set(connected) : undefined,
      isStale: (candidate) => STALE.has(candidate.deviceId),
    })?.deviceId;
  const newPc = device("new", "PC", { role: "node", machineId: "m1" });

  it("is a stale device, or a dead row of the same machine, that is not connected", () => {
    expect(giving(newPc, device("stale", "PC", { role: "node" }), [])).toBe("stale");
    expect(giving(newPc, device("same", "PC", { role: "node", machineId: "m1" }), [])).toBe("same");
  });

  it("is never a second computer seen lately, a connected one, or one whose connection is unknown", () => {
    expect(giving(newPc, device("asleep", "PC", { role: "node", machineId: "m2" }), [])).toBeUndefined();
    expect(giving(newPc, device("stale", "PC", { role: "node" }), ["stale"])).toBeUndefined();
    expect(giving(newPc, device("stale", "PC", { role: "node" }))).toBeUndefined();
  });

  it("is a browser sign-in for a Sidekick device, connected or not, and never the other way", () => {
    expect(giving(newPc, device("sign-in", "PC"), ["sign-in"])).toBe("sign-in");
    expect(giving(device("sign-in", "PC"), device("stale", "PC", { role: "node" }), [])).toBeUndefined();
  });

  // "PC (2)" and "PC-2" are one name to `node`, but not one machine's name.
  it("is never a device whose own machine name only keys the same", () => {
    const numbered = device("stale", "PC", { role: "node", label: "PC (2)", labelNumbered: true });
    expect(giving(device("new", "PC-2", { role: "node" }), numbered, [])).toBeUndefined();
  });
});
