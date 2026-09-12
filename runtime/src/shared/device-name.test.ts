// One computer, one name. The label an operator gave a computer wins over the
// name the machine reports for itself, everywhere a computer is named, and the
// clash check is what tells an operator a label is needed at all.

import { describe, expect, it } from "vitest";
import { findClashingDeviceNames, resolveShownDeviceName } from "./device-name.js";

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

describe("findClashingDeviceNames", () => {
  it("finds two rows showing the same name, whatever their case", () => {
    const clashing = findClashingDeviceNames([
      { displayName: "host.example.com" },
      { displayName: "host.example.com" },
      { displayName: "Frank's MacBook" },
    ]);
    expect([...clashing]).toEqual(["host.example.com"]);
  });

  it("counts the label, not the machine name it replaced", () => {
    // Labelling one of the twins is exactly how the clash is resolved, so the
    // check has to read what is actually on screen.
    const clashing = findClashingDeviceNames([
      { label: "Studio PC", displayName: "host.example.com" },
      { displayName: "host.example.com" },
    ]);
    expect(clashing.size).toBe(0);
  });

  it("makes a clash out of two identical labels", () => {
    const clashing = findClashingDeviceNames([
      { label: "Studio PC", displayName: "host.example.com" },
      { label: "studio pc", displayName: "WORKSTATION2" },
    ]);
    expect([...clashing]).toEqual(["studio pc"]);
  });

  it("ignores rows with no name to clash over", () => {
    expect(findClashingDeviceNames([{}, {}]).size).toBe(0);
  });
});
