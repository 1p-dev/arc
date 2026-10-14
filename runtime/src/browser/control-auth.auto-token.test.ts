import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigWriteConflictError, type PlayerOneConfig } from "../config/config.js";
import { expectGeneratedTokenPersistedToGatewayAuth } from "../test-utils/auth-token-assertions.js";

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn<() => PlayerOneConfig>(),
  writeConfigFile: vi.fn(async (_cfg: PlayerOneConfig) => {}),
  scheduleGatewayAuthPersistRetry: vi.fn(),
}));

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    loadConfig: mocks.loadConfig,
    writeConfigFile: mocks.writeConfigFile,
  };
});

// This is the reload-time caller of ensureGatewayStartupAuth: a `browser`
// config change plans `restart-browser-control`, which comes back through
// here. The retry is pinned in gateway/startup-auth-persist.test.ts; keep the
// real one out of a unit suite, where it would reach the live config file.
vi.mock("../gateway/startup-auth-persist.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../gateway/startup-auth-persist.js")>();
  return {
    ...actual,
    scheduleGatewayAuthPersistRetry: mocks.scheduleGatewayAuthPersistRetry,
  };
});

let ensureBrowserControlAuth: typeof import("./control-auth.js").ensureBrowserControlAuth;

describe("ensureBrowserControlAuth", () => {
  const expectExplicitModeSkipsAutoAuth = async (mode: "password" | "none") => {
    const cfg: PlayerOneConfig = {
      gateway: {
        auth: { mode },
      },
      browser: {
        enabled: true,
      },
    };

    const result = await ensureBrowserControlAuth({ cfg, env: {} as NodeJS.ProcessEnv });
    expect(result).toEqual({ auth: {} });
    expect(mocks.loadConfig).not.toHaveBeenCalled();
    expect(mocks.writeConfigFile).not.toHaveBeenCalled();
  };

  const expectGeneratedTokenPersisted = (result: { generatedToken?: string; auth: { token?: string } }) => {
    expect(mocks.writeConfigFile).toHaveBeenCalledTimes(1);
    expectGeneratedTokenPersistedToGatewayAuth({
      generatedToken: result.generatedToken,
      authToken: result.auth.token,
      persistedConfig: mocks.writeConfigFile.mock.calls[0]?.[0],
    });
  };

  beforeEach(async () => {
    vi.resetModules();
    ({ ensureBrowserControlAuth } = await import("./control-auth.js"));
    vi.restoreAllMocks();
    mocks.loadConfig.mockClear();
    // Reset, not clear: a queued `mockRejectedValueOnce` survives mockClear and
    // would fire in whichever case ran next.
    mocks.writeConfigFile.mockReset();
    mocks.writeConfigFile.mockImplementation(async (_cfg: PlayerOneConfig) => {});
    mocks.scheduleGatewayAuthPersistRetry.mockClear();
  });

  it("returns existing auth and skips writes", async () => {
    const cfg: PlayerOneConfig = {
      gateway: {
        auth: {
          token: "already-set",
        },
      },
    };

    const result = await ensureBrowserControlAuth({ cfg, env: {} as NodeJS.ProcessEnv });

    expect(result).toEqual({ auth: { token: "already-set" } });
    expect(mocks.loadConfig).not.toHaveBeenCalled();
    expect(mocks.writeConfigFile).not.toHaveBeenCalled();
  });

  it("auto-generates and persists a token when auth is missing", async () => {
    const cfg: PlayerOneConfig = {
      browser: {
        enabled: true,
      },
    };
    mocks.loadConfig.mockReturnValue({
      browser: {
        enabled: true,
      },
    });

    const result = await ensureBrowserControlAuth({ cfg, env: {} as NodeJS.ProcessEnv });
    expectGeneratedTokenPersisted(result);
  });

  it("skips auto-generation in test env", async () => {
    const cfg: PlayerOneConfig = {
      browser: {
        enabled: true,
      },
    };

    const result = await ensureBrowserControlAuth({
      cfg,
      env: { NODE_ENV: "test" } as NodeJS.ProcessEnv,
    });

    expect(result).toEqual({ auth: {} });
    expect(mocks.loadConfig).not.toHaveBeenCalled();
    expect(mocks.writeConfigFile).not.toHaveBeenCalled();
  });

  it("respects explicit password mode", async () => {
    await expectExplicitModeSkipsAutoAuth("password");
  });

  it("respects explicit none mode", async () => {
    await expectExplicitModeSkipsAutoAuth("none");
  });

  it("reuses auth from latest config snapshot", async () => {
    const cfg: PlayerOneConfig = {
      browser: {
        enabled: true,
      },
    };
    mocks.loadConfig.mockReturnValue({
      gateway: {
        auth: {
          token: "latest-token",
        },
      },
      browser: {
        enabled: true,
      },
    });

    const result = await ensureBrowserControlAuth({ cfg, env: {} as NodeJS.ProcessEnv });

    expect(result).toEqual({ auth: { token: "latest-token" } });
    expect(mocks.writeConfigFile).not.toHaveBeenCalled();
  });

  it("recovers with a protected token when gateway.auth.token SecretRef is unresolved", async () => {
    const cfg: PlayerOneConfig = {
      gateway: {
        auth: {
          mode: "token",
          token: { source: "env", provider: "default", id: "MISSING_GW_TOKEN" },
        },
      },
      browser: {
        enabled: true,
      },
      secrets: {
        providers: {
          default: { source: "env" },
        },
      },
    };
    mocks.loadConfig.mockReturnValue(cfg);

    // An unresolvable credential must not leave the control server unauthenticated, and it
    // must not block startup either: ensureGatewayStartupAuth replaces the dead ref with a
    // freshly generated protected token and persists it. See src/gateway/startup-auth.ts.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await ensureBrowserControlAuth({ cfg, env: {} as NodeJS.ProcessEnv });

    expectGeneratedTokenPersisted(result);
    expect(result.auth.password).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      "[gateway] configured gateway-auth credential is unavailable; recovering with protected token authentication.",
    );
    expect(mocks.scheduleGatewayAuthPersistRetry).not.toHaveBeenCalled();
  });

  it("still returns a protected token when the recovery persist loses its race", async () => {
    // A reload takes the same path as a boot (#698): the browser control
    // server is restarted on a `browser` config change, and if the gateway-auth
    // ref is still unavailable it recovers again. A conflicted write must not
    // throw out of here either, or a config change restarts the control server
    // into an exception instead of a working one.
    const cfg: PlayerOneConfig = {
      gateway: {
        auth: {
          mode: "token",
          token: { source: "env", provider: "default", id: "MISSING_GW_TOKEN" },
        },
      },
      browser: { enabled: true },
      secrets: { providers: { default: { source: "env" } } },
    };
    mocks.loadConfig.mockReturnValue(cfg);
    mocks.writeConfigFile.mockRejectedValueOnce(
      new ConfigWriteConflictError("Config changed during write acquisition; reload the config and retry."),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await ensureBrowserControlAuth({ cfg, env: {} as NodeJS.ProcessEnv });

    expect(result.generatedToken).toMatch(/^[0-9a-f]{48}$/);
    expect(result.auth.token).toBe(result.generatedToken);
    expect(mocks.scheduleGatewayAuthPersistRetry).toHaveBeenCalledTimes(1);
    expect(
      warn.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.startsWith("[gateway] gateway-auth startup persist failed")),
    ).toHaveLength(1);
  });
});
