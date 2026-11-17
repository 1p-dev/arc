// One computer, one name. The label a computer has here wins over the name the
// machine reports for itself, everywhere a computer is named, and no two paired
// devices show the same one.

import { describe, expect, it } from "vitest";
import { deviceNameKey, resolveShownDeviceName, uniqueDeviceLabel } from "./device-name.js";

describe("resolveShownDeviceName", () => {
  it("prefers the operator's label over the machine's own name", () => {
    expect(resolveShownDeviceName({ label: "Studio PC", displayName: "host.example.com" })).toBe("Studio PC");
  });

  it("falls back to the machine's name when there is no label", () => {
    expect(resolveShownDeviceName({ displayName: "host.example.com" })).toBe("host.example.com");
  });

  it("treats a blank label as no label at all", () => {
    // Clearing a label restores the machine's name; it must not leave a row
    // showing an empty string where a name belongs.
    expect(resolveShownDeviceName({ label: "   ", displayName: "host.example.com" })).toBe("host.example.com");
  });

  it("has no answer for a device that reports neither", () => {
    expect(resolveShownDeviceName({})).toBeUndefined();
    expect(resolveShownDeviceName({ label: " ", displayName: " " })).toBeUndefined();
  });
});

describe("deviceNameKey", () => {
  it("reads two names as one when they differ only in case, spacing or punctuation", () => {
    expect(deviceNameKey(" Mac Studio! ")).toBe("mac-studio");
    expect(deviceNameKey("---PI__Node---")).toBe("pi-node");
    expect(deviceNameKey("Brave on Windows (2)")).toBe(deviceNameKey("brave on windows 2"));
  });

  it("keeps letters and digits of every script, combining marks included", () => {
    expect(deviceNameKey("Браузер")).toBe("браузер");
    expect(deviceNameKey("ブラウザ")).not.toBe(deviceNameKey("ブラウザ 2"));
    // Two Hindi words that differ only in a vowel sign are two names.
    expect(deviceNameKey("किताब")).not.toBe(deviceNameKey("कताब"));
  });

  it("drops format characters, as the standing line does, so the name it shows keys the same", () => {
    expect(deviceNameKey("Bra\u200Bve on Windows")).toBe(deviceNameKey("Brave on Windows"));
  });

  it("compares a name with no letters or digits as written, not as an empty key", () => {
    expect(deviceNameKey("###")).toBe("###");
    expect(deviceNameKey("###")).not.toBe(deviceNameKey("***"));
  });
});

// A second device that would show the same name as the first gets a number,
// "Brave on Windows (2)", so the name on the standing line is always enough to
// name a browser (operator ruling 2026-11-17).
describe("uniqueDeviceLabel", () => {
  const first = { deviceId: "a", displayName: "Brave on Windows" };

  it("leaves a device alone whose name is already its own", () => {
    expect(uniqueDeviceLabel({ deviceId: "b", displayName: "Chrome on macOS" }, [first], 64)).toBeUndefined();
    expect(uniqueDeviceLabel({ deviceId: "b", label: "Kitchen", displayName: "Brave on Windows" }, [first], 64)).toBe(
      "Kitchen",
    );
  });

  it("numbers the device that would clash, from 2, case and punctuation aside", () => {
    expect(uniqueDeviceLabel({ deviceId: "b", displayName: "brave on windows" }, [first], 64)).toBe(
      "brave on windows (2)",
    );
  });

  it("takes the lowest number nobody holds", () => {
    const second = { deviceId: "b", displayName: "Brave on Windows", label: "Brave on Windows (2)" };
    expect(uniqueDeviceLabel({ deviceId: "c", displayName: "Brave on Windows" }, [first, second], 64)).toBe(
      "Brave on Windows (3)",
    );
  });

  it("hands the plain name to a newcomer once nobody shows it", () => {
    // The first was forgotten; the second keeps its number, and the plain name
    // is free again.
    const second = { deviceId: "b", displayName: "Brave on Windows", label: "Brave on Windows (2)" };
    expect(uniqueDeviceLabel({ deviceId: "c", displayName: "Brave on Windows" }, [second], 64)).toBeUndefined();
  });

  it("replaces a number the name already ends in rather than stacking another", () => {
    const second = { deviceId: "b", displayName: "Brave on Windows", label: "Brave on Windows (2)" };
    expect(
      uniqueDeviceLabel({ deviceId: "c", displayName: "x", label: "Brave on Windows (2)" }, [first, second], 64),
    ).toBe("Brave on Windows (3)");
  });

  it("never compares a device with itself", () => {
    expect(uniqueDeviceLabel(first, [first], 64)).toBeUndefined();
  });

  it("cuts the name short so the number still fits", () => {
    const long = "B".repeat(64);
    const named = uniqueDeviceLabel({ deviceId: "b", displayName: long }, [{ deviceId: "a", displayName: long }], 64);
    expect(named).toBe(`${"B".repeat(60)} (2)`);
    expect(named?.length).toBe(64);
  });
});
