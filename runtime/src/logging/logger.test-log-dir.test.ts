import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POSIX_PLAYER_ONE_TMP_DIR } from "../infra/tmp-player-one-dir.js";
import { DEFAULT_LOG_DIR, getLogger, getResolvedLoggerSettings, resetLogger, setLoggerOverride } from "./logger.js";

// A live install on the same host writes, and prunes, its logs in the shared
// /tmp/player-one. Test runs on that host (the NAS, the runners, a customer's
// own box) must never write a line there: one that did tripped a harness watch
// as if the live gateway had refused a model.

type LoggerModule = typeof import("./logger.js");

function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

async function importFreshLogger(env: Record<string, string | undefined>): Promise<{
  module: LoggerModule;
  resolvePreferredPlayerOneTmpDir: ReturnType<typeof vi.fn>;
}> {
  vi.resetModules();
  const resolvePreferredPlayerOneTmpDir = vi.fn(() => "/live-install/tmp/player-one");
  vi.doMock("../infra/tmp-player-one-dir.js", async () => {
    const actual = await vi.importActual<typeof import("../infra/tmp-player-one-dir.js")>(
      "../infra/tmp-player-one-dir.js",
    );
    return { ...actual, resolvePreferredPlayerOneTmpDir };
  });
  for (const [key, value] of Object.entries(env)) {
    vi.stubEnv(key, value);
  }
  const module = await import("./logger.js");
  return { module, resolvePreferredPlayerOneTmpDir };
}

describe("logger default folder under tests", () => {
  afterEach(() => {
    resetLogger();
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.doUnmock("../infra/tmp-player-one-dir.js");
  });

  it("puts this run's default log folder inside its throwaway home, not the shared one", () => {
    const testHome = process.env.PLAYER_ONE_TEST_HOME;
    expect(testHome).toBeTruthy();
    expect(isInside(DEFAULT_LOG_DIR, testHome as string)).toBe(true);
    expect(DEFAULT_LOG_DIR).not.toBe(POSIX_PLAYER_ONE_TMP_DIR);
    expect(isInside(DEFAULT_LOG_DIR, POSIX_PLAYER_ONE_TMP_DIR)).toBe(false);
  });

  it("writes a test's file log lines inside the throwaway home and none into /tmp/player-one", () => {
    const marker = `test-log-dir-guard-${randomUUID()}`;
    // The usual way a test turns file logging on: a level, no file.
    setLoggerOverride({ level: "info", consoleLevel: "silent" });
    const { file } = getResolvedLoggerSettings();
    expect(isInside(file, process.env.PLAYER_ONE_TEST_HOME as string)).toBe(true);

    getLogger().info(marker);
    expect(fs.readFileSync(file, "utf8")).toContain(marker);

    const sharedLogs = fs.existsSync(POSIX_PLAYER_ONE_TMP_DIR) ? fs.readdirSync(POSIX_PLAYER_ONE_TMP_DIR) : [];
    for (const name of sharedLogs.filter((entry) => entry.endsWith(".log"))) {
      expect(fs.readFileSync(path.join(POSIX_PLAYER_ONE_TMP_DIR, name), "utf8")).not.toContain(marker);
    }
  });

  it("never asks for the shared temp folder when it loads under vitest", async () => {
    const home = path.join(path.sep, "fake-test-home");
    const { module, resolvePreferredPlayerOneTmpDir } = await importFreshLogger({
      VITEST: "true",
      PLAYER_ONE_TEST_HOME: home,
    });
    expect(resolvePreferredPlayerOneTmpDir).not.toHaveBeenCalled();
    expect(module.DEFAULT_LOG_DIR).toBe(path.join(home, "player-one-test-logs"));
  });

  it("falls back to a test-only folder when a run has no throwaway home", async () => {
    const { module, resolvePreferredPlayerOneTmpDir } = await importFreshLogger({
      VITEST: "true",
      PLAYER_ONE_TEST_HOME: undefined,
    });
    expect(resolvePreferredPlayerOneTmpDir).not.toHaveBeenCalled();
    expect(module.DEFAULT_LOG_DIR).toBe(path.join(os.tmpdir(), "player-one-test-logs"));
  });

  it("keeps the shared folder for a real install", async () => {
    const { module, resolvePreferredPlayerOneTmpDir } = await importFreshLogger({ VITEST: undefined });
    expect(resolvePreferredPlayerOneTmpDir).toHaveBeenCalled();
    expect(module.DEFAULT_LOG_DIR).toBe("/live-install/tmp/player-one");
  });
});
