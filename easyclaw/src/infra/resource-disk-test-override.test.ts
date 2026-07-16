import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DISK_TEST_OVERRIDE_FILENAME,
  clearDiskTestOverride,
  completeDiskTestOverrideRecovery,
  getDiskTestOverrideMount,
  getDiskTestOverrideStatus,
  loadDiskTestOverrideSync,
  resetDiskTestOverrideForTests,
  setDiskTestOverride,
} from "./resource-disk-test-override.js";

describe("development disk test override", () => {
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "disk-test-override-"));
    resetDiskTestOverrideForTests();
  });

  afterEach(async () => {
    resetDiskTestOverrideForTests();
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  it("persists the simulated free percentage until cleared", async () => {
    await setDiskTestOverride(0.75, { stateDir, nowMs: 1234 });
    expect(getDiskTestOverrideStatus()).toEqual({
      active: true,
      freePercent: 0.75,
      updatedAtMs: 1234,
      clearing: false,
    });
    expect(getDiskTestOverrideMount()).toMatchObject({
      label: "development test override",
      fraction: 0.9925,
    });

    resetDiskTestOverrideForTests();
    expect(loadDiskTestOverrideSync(stateDir)).toMatchObject({
      active: true,
      freePercent: 0.75,
    });

    await clearDiskTestOverride({ stateDir });
    await expect(
      fs.stat(path.join(stateDir, "resource-monitor", DISK_TEST_OVERRIDE_FILENAME)),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(getDiskTestOverrideMount()).toBeNull();
  });

  it("keeps a healthy in-memory tombstone while a synthetic episode recovers", async () => {
    await setDiskTestOverride(0.5, { stateDir });
    await clearDiskTestOverride({ stateDir, holdForSafeguardRecovery: true });

    expect(getDiskTestOverrideStatus()).toEqual({
      active: false,
      freePercent: null,
      updatedAtMs: null,
      clearing: true,
    });
    expect(getDiskTestOverrideMount()).toMatchObject({ fraction: 0, freeBytes: 100 * 1024 ** 3 });

    completeDiskTestOverrideRecovery();
    expect(getDiskTestOverrideStatus().clearing).toBe(false);
    expect(getDiskTestOverrideMount()).toBeNull();
  });

  it("rejects values outside zero to one hundred percent", async () => {
    await expect(setDiskTestOverride(-0.01, { stateDir })).rejects.toThrow(RangeError);
    await expect(setDiskTestOverride(100.01, { stateDir })).rejects.toThrow(RangeError);
  });
});
