import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CLI_COMMAND_NAME, PLAYER_ONE_CLI_LAUNCHER } from "./cli-launcher.js";
import { PLAYER_ONE_PACKAGE_NAME, isPlayerOnePackageName } from "./package-name.js";

const source = (relativePath: string): string =>
  readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), "utf8");

describe("the runtime package name", () => {
  it("is player-one, and is what runtime/package.json publishes", () => {
    expect(PLAYER_ONE_PACKAGE_NAME).toBe("player-one");
    const pkg = JSON.parse(source("../../package.json")) as { name?: string; bin?: Record<string, string> };
    expect(pkg.name).toBe(PLAYER_ONE_PACKAGE_NAME);
    expect(pkg.bin).toEqual({ [CLI_COMMAND_NAME]: PLAYER_ONE_CLI_LAUNCHER });
  });

  it("recognises only itself", () => {
    expect(isPlayerOnePackageName("player-one")).toBe(true);
    for (const other of ["1p", "@1p-dev/voice-call", "", undefined, null, 1]) {
      expect(isPlayerOnePackageName(other), String(other)).toBe(false);
    }
  });

  it.each(["../plugin-sdk/root-alias.cjs", "../../scripts/stage-bundled-plugin-runtime-deps.mjs"])(
    "is restated verbatim by %s, which cannot import it",
    (file) => {
      expect(source(file)).toContain(`const PLAYER_ONE_PACKAGE_NAME = "${PLAYER_ONE_PACKAGE_NAME}";`);
    },
  );
});
