import { describe, expect, it } from "vitest";
import {
  checkMinHostVersion,
  MIN_HOST_VERSION_FORMAT,
  parseMinHostVersionRequirement,
  validateMinHostVersion,
} from "./min-host-version.js";

describe("min-host-version", () => {
  it("accepts empty metadata", () => {
    expect(validateMinHostVersion(undefined)).toBeNull();
    expect(parseMinHostVersionRequirement(undefined)).toBeNull();
    expect(checkMinHostVersion({ currentVersion: "2026.3.22", minHostVersion: undefined })).toEqual({
      ok: true,
      requirement: null,
    });
  });

  it("parses semver floors", () => {
    expect(parseMinHostVersionRequirement(">=2026.3.22")).toEqual({
      raw: ">=2026.3.22",
      minimumLabel: "2026.3.22",
    });
  });

  it("still format-validates the manifest field", () => {
    expect(validateMinHostVersion("2026.3.22")).toBe(MIN_HOST_VERSION_FORMAT);
    expect(validateMinHostVersion(123)).toBe(MIN_HOST_VERSION_FORMAT);
    expect(validateMinHostVersion(">=2026.3.22 garbage")).toBe(MIN_HOST_VERSION_FORMAT);
  });

  // Player One fork: host-version gating is disabled. The runtime version is the
  // platform release tag (e.g. 0.2.91) or a dev/date stamp, which upstream
  // calendar-version floors would always reject; bundled plugins ship in-tree
  // with the runtime, so compatibility is by construction. checkMinHostVersion
  // therefore always passes, whatever the inputs.
  it("never gates: invalid floors pass", () => {
    expect(checkMinHostVersion({ currentVersion: "2026.3.22", minHostVersion: "2026.3.22" })).toEqual({
      ok: true,
      requirement: null,
    });
    expect(checkMinHostVersion({ currentVersion: "2026.3.22", minHostVersion: 123 })).toEqual({
      ok: true,
      requirement: null,
    });
  });

  it("never gates: unknown host versions pass", () => {
    expect(checkMinHostVersion({ currentVersion: "unknown", minHostVersion: ">=2026.3.22" })).toEqual({
      ok: true,
      requirement: null,
    });
  });

  it("never gates: platform tag versions below upstream floors pass", () => {
    expect(checkMinHostVersion({ currentVersion: "0.2.91", minHostVersion: ">=2026.3.22" })).toEqual({
      ok: true,
      requirement: null,
    });
    expect(checkMinHostVersion({ currentVersion: "2026.3.21", minHostVersion: ">=2026.3.22" })).toEqual({
      ok: true,
      requirement: null,
    });
  });

  it("never gates: equal or newer hosts pass", () => {
    expect(checkMinHostVersion({ currentVersion: "2026.4.0", minHostVersion: ">=2026.3.22" })).toEqual({
      ok: true,
      requirement: null,
    });
  });
});
