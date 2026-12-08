import { describe, expect, it } from "vitest";
import { comparePlayerOneVersions } from "../config/version.js";
import { isBackupSourceNewer } from "./version-gate.js";

describe("isBackupSourceNewer", () => {
  it("does not order two Dev builds of one base by their hash, either way", () => {
    const old = "0.0.0-a2a.b42ba742a";
    const now = "0.0.0-a2a.95e62ba04";
    // The general comparator orders the hashes as strings: the bug this rule stands in front of.
    expect(comparePlayerOneVersions(old, now)).toBe(1);
    expect(isBackupSourceNewer(old, now)).toBe(false);
    expect(isBackupSourceNewer(now, old)).toBe(false);
  });

  it("keeps the order of a Dev stamp's build time, beta.N and rc.N, and treats an all-digit hash as a hash", () => {
    const newer = "4.0.53-dev.202612081200.aaaaaaa";
    const older = "4.0.53-dev.202611301448.8b7c0de";
    expect(isBackupSourceNewer(newer, older)).toBe(true);
    expect(isBackupSourceNewer(older, newer)).toBe(false);
    expect(isBackupSourceNewer("4.0.53-rc.2", "4.0.53-rc.1")).toBe(true);
    expect(isBackupSourceNewer("4.0.53-rc.1", "4.0.53-rc.2")).toBe(false);
    expect(isBackupSourceNewer("0.0.0-a2a.123456789", "0.0.0-a2a.95e62ba04")).toBe(false);
    expect(isBackupSourceNewer("0.0.0-a2a.95e62ba04", "0.0.0-a2a.123456789")).toBe(false);
  });

  it("keeps release order, and a newer base still counts as newer on a Dev build", () => {
    expect(isBackupSourceNewer("1.2.4", "1.2.3")).toBe(true);
    expect(isBackupSourceNewer("1.2.3", "1.2.4")).toBe(false);
    expect(isBackupSourceNewer("1.2.4-a2a.95e62ba04", "1.2.3-a2a.b42ba742a")).toBe(true);
    expect(isBackupSourceNewer("1.2.3", "1.2.3-a2a.b42ba742a")).toBe(true);
  });

  it("keeps the general order across different channels", () => {
    expect(isBackupSourceNewer("1.2.3-beta.2", "1.2.3-beta.1")).toBe(true);
    expect(isBackupSourceNewer("1.2.3-beta.1", "1.2.3-beta.2")).toBe(false);
    expect(isBackupSourceNewer("1.2.3-b2", "1.2.3-a1")).toBe(true);
    // A different channel with build hashes is still ordered by the general rule.
    expect(isBackupSourceNewer("1.2.3-dev.b42ba742a", "1.2.3-a2a.95e62ba04")).toBe(true);
  });
});
