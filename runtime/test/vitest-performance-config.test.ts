import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  loadVitestExperimentalConfig,
  resolveVitestCompileCacheDir,
  resolveVitestFsModuleCachePath,
} from "../vitest.performance-config.ts";

describe("loadVitestExperimentalConfig", () => {
  it("enables the filesystem module cache by default", () => {
    expect(loadVitestExperimentalConfig({})).toEqual({
      experimental: {
        fsModuleCache: true,
      },
    });
  });

  it("enables the filesystem module cache explicitly", () => {
    expect(
      loadVitestExperimentalConfig({
        PLAYER_ONE_VITEST_FS_MODULE_CACHE: "1",
      }),
    ).toEqual({
      experimental: {
        fsModuleCache: true,
      },
    });
  });

  it("allows disabling the filesystem module cache explicitly", () => {
    expect(
      loadVitestExperimentalConfig({
        PLAYER_ONE_VITEST_FS_MODULE_CACHE: "0",
      }),
    ).toEqual({});
  });

  it("enables import timing output and import breakdown reporting", () => {
    expect(
      loadVitestExperimentalConfig({
        PLAYER_ONE_VITEST_IMPORT_DURATIONS: "true",
        PLAYER_ONE_VITEST_PRINT_IMPORT_BREAKDOWN: "1",
      }),
    ).toEqual({
      experimental: {
        fsModuleCache: true,
        importDurations: { print: true },
        printImportBreakdown: true,
      },
    });
  });

  it("keys fsModuleCachePath on pnpm-lock.yaml when repoRoot is provided", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vitest-fs-cache-key-"));
    try {
      const lockPath = path.join(dir, "pnpm-lock.yaml");
      fs.writeFileSync(lockPath, "lockfileVersion: '9.0'\nimporters: {}\n", "utf8");
      const first = loadVitestExperimentalConfig({}, dir);
      expect(first.experimental?.fsModuleCache).toBe(true);
      const expectedPrefix = path.join(dir, "node_modules", ".experimental-vitest-cache-");
      expect(first.experimental?.fsModuleCachePath?.startsWith(expectedPrefix)).toBe(true);
      expect(first.experimental?.fsModuleCachePath?.slice(expectedPrefix.length)).toMatch(/^[0-9a-f]{12}$/);

      fs.writeFileSync(lockPath, "lockfileVersion: '9.0'\nimporters:\n  .: {}\n", "utf8");
      const second = loadVitestExperimentalConfig({}, dir);
      expect(second.experimental?.fsModuleCachePath).not.toBe(first.experimental?.fsModuleCachePath);

      expect(loadVitestExperimentalConfig({ PLAYER_ONE_VITEST_FS_MODULE_CACHE: "0" }, dir)).toEqual({});
      expect(resolveVitestFsModuleCachePath(path.join(dir, "missing"))).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("resolveVitestCompileCacheDir", () => {
  const expected = path.join("/repo", "node_modules", ".cache", "node-compile-cache");

  it("puts the compile cache under the package's own node_modules by default", () => {
    expect(resolveVitestCompileCacheDir({}, "/repo")).toBe(expected);
  });

  it("honours an explicit NODE_COMPILE_CACHE rather than overwriting it", () => {
    expect(resolveVitestCompileCacheDir({ NODE_COMPILE_CACHE: "/somewhere/else" }, "/repo")).toBe("/somewhere/else");
    expect(resolveVitestCompileCacheDir({ NODE_COMPILE_CACHE: "  " }, "/repo")).toBe(expected);
  });

  it("turns off for PLAYER_ONE_TEST_NO_COMPILE_CACHE, explicit dir or not", () => {
    expect(resolveVitestCompileCacheDir({ PLAYER_ONE_TEST_NO_COMPILE_CACHE: "1" }, "/repo")).toBeNull();
    expect(resolveVitestCompileCacheDir({ PLAYER_ONE_TEST_NO_COMPILE_CACHE: "true" }, "/repo")).toBeNull();
    expect(
      resolveVitestCompileCacheDir(
        { PLAYER_ONE_TEST_NO_COMPILE_CACHE: "1", NODE_COMPILE_CACHE: "/elsewhere" },
        "/repo",
      ),
    ).toBeNull();
    // Anything else is not an opt-out: "0", "off" and an empty value all keep it on.
    expect(resolveVitestCompileCacheDir({ PLAYER_ONE_TEST_NO_COMPILE_CACHE: "0" }, "/repo")).toBe(expected);
    expect(resolveVitestCompileCacheDir({ PLAYER_ONE_TEST_NO_COMPILE_CACHE: "" }, "/repo")).toBe(expected);
  });
});
