import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyCpuTestOverride,
  clearCpuTestOverride,
  getCpuTestOverrideStatus,
  loadCpuTestOverrideSync,
  resetCpuTestOverrideForTests,
  setCpuTestOverride,
} from "./resource-cpu-test-override.js";

const dirs: string[] = [];

async function stateDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cpu-override-"));
  dirs.push(dir);
  return dir;
}

beforeEach(() => {
  resetCpuTestOverrideForTests();
});

afterEach(async () => {
  resetCpuTestOverrideForTests();
  await Promise.all(
    dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 })),
  );
});

describe("cpu test override (#432)", () => {
  it("persists a value and reloads it before the first sample", async () => {
    const dir = await stateDir();
    await setCpuTestOverride(60, { stateDir: dir, nowMs: 1_000 });
    expect(getCpuTestOverrideStatus()).toEqual({
      active: true,
      throttledPercent: 60,
      updatedAtMs: 1_000,
    });

    // A restart re-reads it from disk; a simulation must survive the reboot
    // it is often being used to test.
    resetCpuTestOverrideForTests();
    expect(getCpuTestOverrideStatus().active).toBe(false);
    expect(loadCpuTestOverrideSync(dir)).toEqual({
      active: true,
      throttledPercent: 60,
      updatedAtMs: 1_000,
    });
  });

  it("clearing removes the file and returns to real readings immediately", async () => {
    const dir = await stateDir();
    await setCpuTestOverride(80, { stateDir: dir });
    await clearCpuTestOverride({ stateDir: dir });
    expect(getCpuTestOverrideStatus().active).toBe(false);
    expect(applyCpuTestOverride(3)).toBe(3);
    // Nothing is left to reload.
    expect(loadCpuTestOverrideSync(dir).active).toBe(false);
  });

  it("rejects values outside 0-100 and non-finite input", async () => {
    const dir = await stateDir();
    for (const bad of [-1, 101, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(setCpuTestOverride(bad, { stateDir: dir })).rejects.toThrow(RangeError);
    }
    expect(getCpuTestOverrideStatus().active).toBe(false);
  });

  it("ignores a corrupt or wrong-version file rather than throwing at boot", async () => {
    const dir = await stateDir();
    const file = path.join(dir, "resource-monitor", "cpu-test-override.json");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "{ not json");
    expect(loadCpuTestOverrideSync(dir).active).toBe(false);
    await fs.writeFile(file, JSON.stringify({ v: 2, throttledPercent: 50 }));
    expect(loadCpuTestOverrideSync(dir).active).toBe(false);
  });

  describe("applyCpuTestOverride", () => {
    it("passes the real reading through untouched when inactive", () => {
      expect(applyCpuTestOverride(42)).toBe(42);
      expect(applyCpuTestOverride(0)).toBe(0);
      expect(applyCpuTestOverride(null)).toBeNull();
    });

    it("NEVER hides real throttling: the join takes the worse of the two", async () => {
      const dir = await stateDir();
      await setCpuTestOverride(10, { stateDir: dir });
      // A real 90% storm during a 10% simulation still reads 90%. This is the
      // safety property that makes the override acceptable to ship.
      expect(applyCpuTestOverride(90)).toBe(90);
      expect(applyCpuTestOverride(5)).toBe(10);
    });

    it("supplies a value on an unquota'd box where the real reading is null", async () => {
      const dir = await stateDir();
      await setCpuTestOverride(70, { stateDir: dir });
      // The main reason it exists: simulating a throttled container on bare
      // metal, where cpu.max=max means there is nothing real to measure.
      expect(applyCpuTestOverride(null)).toBe(70);
    });
  });
});
