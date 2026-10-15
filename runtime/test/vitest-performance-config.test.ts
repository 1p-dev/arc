import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadVitestExperimentalConfig, resolveVitestCompileCacheDir } from "../vitest.performance-config.ts";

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
