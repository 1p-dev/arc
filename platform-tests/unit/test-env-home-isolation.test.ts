/**
 * Guards platform-tests home, state, and config isolation (platform-tests/setup.ts).
 *
 * Without shared home isolation, any platform-tests suite that calls loadConfig()
 * or resolvePlayerOneStateDir() without setting its own temp env reads (or writes)
 * the host's real ~/.1p/1p.json and ~/.1p state tree. A stray or invalid host
 * ~/.1p/1p.json broke unit/chat-append-contract.test.ts, unit/chat-fork-project.test.ts
 * and unit/routing-tool.test.ts on a coding machine.
 */
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  isWithin,
  resolvePlayerOneConfigHome,
  resolvePlayerOneConfigPath,
  resolvePlayerOneStateDir,
} from "../../runtime/src/canon/paths.js";
import { clearConfigCache, loadConfig } from "../../runtime/src/config/config.js";

const execFileAsync = promisify(execFile);
const PLATFORM_TESTS_DIR = resolve(import.meta.dirname, "..");
const VITEST_BIN = resolve(PLATFORM_TESTS_DIR, "node_modules/vitest/vitest.mjs");
const CHILD_SENTINEL = "PLAYER_ONE_HOME_ISOLATION_CHILD";
const JUNK_HOST_HOME_ENV = "PLAYER_ONE_JUNK_HOST_HOME";

describe("platform-tests home, state, and config isolation", () => {
  it("points HOME at a temp directory and scrubs host state/config overrides", () => {
    const home = process.env.HOME ?? "";
    expect(home).not.toBe("");
    expect(process.env.PLAYER_ONE_TEST_HOME).toBe(home);
    expect(process.env.USERPROFILE).toBe(home);
    expect(isWithin(tmpdir(), home)).toBe(true);

    expect(process.env.PLAYER_ONE_HOME).toBeUndefined();
    expect(process.env.PLAYER_ONE_CONFIG_PATH).toBeUndefined();
    if (process.platform !== "win32") {
      expect(process.env.PLAYER_ONE_STATE_DIR).toBeUndefined();
    }
  });

  it("resolves config path, state dir, and config home inside the isolated temp HOME", () => {
    const home = process.env.HOME ?? "";
    expect(home).not.toBe("");
    expect(isWithin(tmpdir(), home)).toBe(true);
    expect(isWithin(home, resolvePlayerOneConfigHome())).toBe(true);
    expect(isWithin(home, resolvePlayerOneStateDir())).toBe(true);
    expect(isWithin(home, resolvePlayerOneConfigPath())).toBe(true);
  });

  it("ignores a junk 1p.json in the outer host HOME and scrubbed env overrides", () => {
    clearConfigCache();
    const junkHostHome = process.env[JUNK_HOST_HOME_ENV];
    if (junkHostHome) {
      expect(isWithin(junkHostHome, process.env.HOME ?? "")).toBe(false);
      expect(isWithin(junkHostHome, resolvePlayerOneConfigPath())).toBe(false);
      expect(isWithin(junkHostHome, resolvePlayerOneStateDir())).toBe(false);
      expect(isWithin(junkHostHome, resolvePlayerOneConfigHome())).toBe(false);
    }
    expect(() => loadConfig()).not.toThrow();
    expect(Object.keys(loadConfig())).toEqual([]);
  });

  it.skipIf(process.env[CHILD_SENTINEL] === "1")(
    "stays green in a fresh worker when the invoking host HOME has a junk 1p.json",
    async () => {
      const junkHostHome = mkdtempSync(join(tmpdir(), "player-one-junk-host-home-"));
      try {
        const junkStateDir = join(junkHostHome, ".1p");
        const junkConfigPath = join(junkStateDir, "1p.json");
        mkdirSync(junkStateDir, { recursive: true });
        writeFileSync(junkConfigPath, '{"pwned": "json.py"}\n', "utf8");

        const childEnv: NodeJS.ProcessEnv = {
          ...process.env,
          HOME: junkHostHome,
          USERPROFILE: junkHostHome,
          PLAYER_ONE_HOME: junkHostHome,
          PLAYER_ONE_STATE_DIR: junkStateDir,
          PLAYER_ONE_CONFIG_PATH: junkConfigPath,
          [CHILD_SENTINEL]: "1",
          [JUNK_HOST_HOME_ENV]: junkHostHome,
        };
        delete childEnv.LIVE;
        delete childEnv.PLAYER_ONE_LIVE_TEST;
        delete childEnv.PLAYER_ONE_LIVE_GATEWAY;

        const { stdout, stderr } = await execFileAsync(
          process.execPath,
          [
            VITEST_BIN,
            "run",
            "unit/test-env-home-isolation.test.ts",
            "-t",
            "ignores a junk 1p.json",
          ],
          {
            cwd: PLATFORM_TESTS_DIR,
            env: childEnv,
            timeout: 90_000,
          },
        );
        expect(stdout + stderr).toContain("1 passed");
      } finally {
        rmSync(junkHostHome, { recursive: true, force: true });
      }
    },
  );
});
