import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createUnitVitestConfig,
  loadExtraExcludePatternsFromEnv,
  loadIncludePatternsFromEnv,
} from "../vitest.unit.config.ts";

const tempDirs = new Set<string>();

afterEach(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  tempDirs.clear();
});

const writePatternFile = (basename: string, value: unknown) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-vitest-unit-config-"));
  tempDirs.add(dir);
  const filePath = path.join(dir, basename);
  fs.writeFileSync(filePath, `${JSON.stringify(value)}\n`, "utf8");
  return filePath;
};

describe("loadIncludePatternsFromEnv", () => {
  it("returns null when no include file is configured", () => {
    expect(loadIncludePatternsFromEnv({})).toBeNull();
  });

  it("loads include patterns from a JSON file", () => {
    const filePath = writePatternFile("include.json", [
      "src/infra/update-runner.test.ts",
      42,
      "",
      "ui/src/ui/views/chat.test.ts",
    ]);

    expect(
      loadIncludePatternsFromEnv({
        PLAYER_ONE_VITEST_INCLUDE_FILE: filePath,
      }),
    ).toEqual(["src/infra/update-runner.test.ts", "ui/src/ui/views/chat.test.ts"]);
  });
});

describe("loadExtraExcludePatternsFromEnv", () => {
  it("returns an empty list when no extra exclude file is configured", () => {
    expect(loadExtraExcludePatternsFromEnv({})).toEqual([]);
  });

  it("loads extra exclude patterns from a JSON file", () => {
    const filePath = writePatternFile("extra-exclude.json", [
      "src/infra/update-runner.test.ts",
      42,
      "",
      "ui/src/ui/views/chat.test.ts",
    ]);

    expect(
      loadExtraExcludePatternsFromEnv({
        PLAYER_ONE_VITEST_EXTRA_EXCLUDE_FILE: filePath,
      }),
    ).toEqual(["src/infra/update-runner.test.ts", "ui/src/ui/views/chat.test.ts"]);
  });

  it("throws when the configured file is not a JSON array", () => {
    const filePath = writePatternFile("extra-exclude.json", {
      exclude: ["src/infra/update-runner.test.ts"],
    });

    expect(() =>
      loadExtraExcludePatternsFromEnv({
        PLAYER_ONE_VITEST_EXTRA_EXCLUDE_FILE: filePath,
      }),
    ).toThrow(/JSON array/u);
  });
});

describe("unit vitest config", () => {
  // 9076ac323 inverted this default: a shared worker registry made ~57% of the
  // reported failures imaginary, so isolation is on unless someone opts out on
  // purpose. Both halves are guarded -- flipping the default back must fail
  // here rather than quietly restore the noise.
  it("defaults unit tests to isolated mode", () => {
    const unitConfig = createUnitVitestConfig({});
    expect(unitConfig.test?.isolate).toBe(true);
  });

  it.each([
    { PLAYER_ONE_TEST_NO_ISOLATE: "1" },
    { PLAYER_ONE_TEST_NO_ISOLATE: "true" },
    { PLAYER_ONE_TEST_ISOLATE: "0" },
    { PLAYER_ONE_TEST_ISOLATE: "false" },
  ])("opts out of isolation for %o", (env) => {
    expect(createUnitVitestConfig(env).test?.isolate).toBe(false);
  });

  it("keeps the billing-guard test inside the unit config while still excluding other src/agents suites", () => {
    const exclude = createUnitVitestConfig({}).test?.exclude ?? [];
    const excluded = (file: string) => exclude.some((pattern) => path.matchesGlob(file, pattern));
    expect(excluded("src/agents/providers/model-declined-by-accounts.test.ts")).toBe(false);
    expect(excluded("src/agents/providers/outbound-transport.test.ts")).toBe(true);
    expect(excluded("src/agents/whole-flow/whole-flow.test.ts")).toBe(true);
    expect(excluded("src/agents/pi-embedded-runner.test.ts")).toBe(true);
  });
});
