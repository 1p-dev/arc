import { describe, expect, it } from "vitest";
import {
  DEVICE_CLIENT_VERSION_MAX_CHARS,
  normalizeDeviceClientVersion,
  resolveDeviceSurface,
} from "./device-metadata-normalization.js";

describe("normalizeDeviceClientVersion", () => {
  it("strips control, invisible and BiDi characters, collapses whitespace, and caps at 64 chars", () => {
    expect(normalizeDeviceClientVersion("  1.2.3  ")).toBe("1.2.3");
    expect(normalizeDeviceClientVersion("1.2.3\n\tbuild\u202E\u200B\u0000 42")).toBe("1.2.3 build 42");
    expect(normalizeDeviceClientVersion(`ext-${"a".repeat(100)}`)).toHaveLength(DEVICE_CLIENT_VERSION_MAX_CHARS);
    expect(normalizeDeviceClientVersion("\u202E\u0007\u200B   ")).toBeUndefined();
    expect(normalizeDeviceClientVersion("")).toBeUndefined();
    expect(normalizeDeviceClientVersion(null)).toBeUndefined();
    expect(normalizeDeviceClientVersion(123)).toBeUndefined();
  });
});

describe("resolveDeviceSurface", () => {
  it("derives browser or computer strictly server-side for node connections only", () => {
    expect(resolveDeviceSurface({ role: "node", deviceFamily: "browser" })).toBe("browser");
    expect(resolveDeviceSurface({ role: "node", deviceFamily: "Browser" })).toBe("browser");
    expect(resolveDeviceSurface({ role: "node", caps: ["sidekick.surface:browser"] })).toBe("browser");
    expect(resolveDeviceSurface({ role: "node", deviceFamily: "desktop", caps: ["sidekick.mode:control"] })).toBe(
      "computer",
    );
    expect(resolveDeviceSurface({ role: "node", deviceFamily: "custom-arbitrary-string" })).toBe("computer");
    expect(resolveDeviceSurface({ role: "operator", deviceFamily: "browser" })).toBeUndefined();
    expect(resolveDeviceSurface({ role: "operator", caps: ["sidekick.surface:browser"] })).toBeUndefined();
  });
});
