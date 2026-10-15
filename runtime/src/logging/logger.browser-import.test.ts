import { afterEach, describe, expect, it, vi } from "vitest";
import { POSIX_PLAYER_ONE_TMP_DIR } from "../infra/tmp-player-one-dir.js";

type LoggerModule = typeof import("./logger.js");

// The browser-safe path must fall back to the static constant rather than probing the
// filesystem, so assert against the constant itself: hardcoding the literal only tracks
// whatever the directory happened to be called when the test was written.
const BROWSER_SAFE_LOG_FILE = `${POSIX_PLAYER_ONE_TMP_DIR}/player-one.log`;

const originalGetBuiltinModule = (process as NodeJS.Process & { getBuiltinModule?: (id: string) => unknown })
  .getBuiltinModule;

async function importBrowserSafeLogger(params?: {
  resolvePreferredPlayerOneTmpDir?: ReturnType<typeof vi.fn>;
}): Promise<{
  module: LoggerModule;
  resolvePreferredPlayerOneTmpDir: ReturnType<typeof vi.fn>;
}> {
  vi.resetModules();
  const resolvePreferredPlayerOneTmpDir =
    params?.resolvePreferredPlayerOneTmpDir ??
    vi.fn(() => {
      throw new Error("resolvePreferredPlayerOneTmpDir should not run during browser-safe import");
    });

  vi.doMock("../infra/tmp-player-one-dir.js", async () => {
    const actual = await vi.importActual<typeof import("../infra/tmp-player-one-dir.js")>(
      "../infra/tmp-player-one-dir.js",
    );
    return {
      ...actual,
      resolvePreferredPlayerOneTmpDir,
    };
  });

  Object.defineProperty(process, "getBuiltinModule", {
    configurable: true,
    value: undefined,
  });

  const module = await import("./logger.js");
  return { module, resolvePreferredPlayerOneTmpDir };
}

describe("logging/logger browser-safe import", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("../infra/tmp-player-one-dir.js");
    Object.defineProperty(process, "getBuiltinModule", {
      configurable: true,
      value: originalGetBuiltinModule,
    });
  });

  it("does not resolve the preferred temp dir at import time when node fs is unavailable", async () => {
    const { module, resolvePreferredPlayerOneTmpDir } = await importBrowserSafeLogger();

    expect(resolvePreferredPlayerOneTmpDir).not.toHaveBeenCalled();
    expect(module.DEFAULT_LOG_DIR).toBe(POSIX_PLAYER_ONE_TMP_DIR);
    expect(module.DEFAULT_LOG_FILE).toBe(BROWSER_SAFE_LOG_FILE);
  });

  it("disables file logging when imported in a browser-like environment", async () => {
    const { module, resolvePreferredPlayerOneTmpDir } = await importBrowserSafeLogger();

    expect(module.getResolvedLoggerSettings()).toMatchObject({
      level: "silent",
      file: BROWSER_SAFE_LOG_FILE,
    });
    expect(module.isFileLogLevelEnabled("info")).toBe(false);
    expect(() => module.getLogger().info("browser-safe")).not.toThrow();
    expect(resolvePreferredPlayerOneTmpDir).not.toHaveBeenCalled();
  });
});
