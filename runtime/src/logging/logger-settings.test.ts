import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { fallbackRequireMock, readLoggingConfigMock } = vi.hoisted(() => ({
  readLoggingConfigMock: vi.fn(() => undefined),
  fallbackRequireMock: vi.fn<() => unknown>(() => {
    throw new Error("config fallback should not be used in this test");
  }),
}));

vi.mock("./config.js", () => ({
  readLoggingConfig: readLoggingConfigMock,
}));

vi.mock("./node-require.js", () => ({
  resolveNodeRequireFromMeta: () => fallbackRequireMock,
}));

let originalTestFileLog: string | undefined;
let originalPlayerOneLogLevel: string | undefined;
let logging: typeof import("../logging.js");
let state: typeof import("./state.js");

beforeAll(async () => {
  logging = await import("../logging.js");
  state = await import("./state.js");
});

beforeEach(() => {
  originalTestFileLog = process.env.PLAYER_ONE_TEST_FILE_LOG;
  originalPlayerOneLogLevel = process.env.PLAYER_ONE_LOG_LEVEL;
  delete process.env.PLAYER_ONE_TEST_FILE_LOG;
  delete process.env.PLAYER_ONE_LOG_LEVEL;
  readLoggingConfigMock.mockClear();
  fallbackRequireMock.mockReset();
  fallbackRequireMock.mockImplementation(() => {
    throw new Error("config fallback should not be used in this test");
  });
  state.loggingState.resolvingConsoleSettings = false;
  state.loggingState.resolvingLoggerSettings = false;
  logging.resetLogger();
  logging.setLoggerOverride(null);
});

afterEach(() => {
  if (originalTestFileLog === undefined) {
    delete process.env.PLAYER_ONE_TEST_FILE_LOG;
  } else {
    process.env.PLAYER_ONE_TEST_FILE_LOG = originalTestFileLog;
  }
  if (originalPlayerOneLogLevel === undefined) {
    delete process.env.PLAYER_ONE_LOG_LEVEL;
  } else {
    process.env.PLAYER_ONE_LOG_LEVEL = originalPlayerOneLogLevel;
  }
  state.loggingState.resolvingConsoleSettings = false;
  state.loggingState.resolvingLoggerSettings = false;
  logging.resetLogger();
  logging.setLoggerOverride(null);
  vi.restoreAllMocks();
});

describe("getResolvedLoggerSettings", () => {
  it("uses a silent fast path in default Vitest mode without config reads", () => {
    const settings = logging.getResolvedLoggerSettings();
    expect(settings.level).toBe("silent");
    expect(readLoggingConfigMock).not.toHaveBeenCalled();
    expect(fallbackRequireMock).not.toHaveBeenCalled();
  });

  it("reads logging config when test file logging is explicitly enabled", () => {
    process.env.PLAYER_ONE_TEST_FILE_LOG = "1";
    const settings = logging.getResolvedLoggerSettings();
    expect(settings.level).toBe("info");
  });

  it("does not recurse when fallback config loading logs during resolution", () => {
    process.env.PLAYER_ONE_TEST_FILE_LOG = "1";
    let loadConfigCalls = 0;
    fallbackRequireMock.mockImplementation(() => ({
      loadConfig: () => {
        loadConfigCalls += 1;
        if (loadConfigCalls > 5) {
          return { logging: { level: "warn" } };
        }
        // Re-entrant file-level check (for example from a pre-migration copy info log).
        logging.isFileLogLevelEnabled("info");
        return { logging: { level: "warn" } };
      },
    }));

    const settings = logging.getResolvedLoggerSettings();
    expect(loadConfigCalls).toBe(1);
    expect(settings.level).toBe("warn");
    // Re-entrant check during loadConfig must not have latched default settings into the cache.
    expect(state.loggingState.cachedSettings).toBeNull();
  });

  it("skips config fallback while console settings are resolving config", () => {
    process.env.PLAYER_ONE_TEST_FILE_LOG = "1";
    state.loggingState.resolvingConsoleSettings = true;
    fallbackRequireMock.mockImplementation(() => ({
      loadConfig: () => ({ logging: { level: "warn" } }),
    }));

    expect(logging.isFileLogLevelEnabled("info")).toBe(true);
    expect(fallbackRequireMock).not.toHaveBeenCalled();
    expect(state.loggingState.cachedSettings).toBeNull();
  });
});
