import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigWriteConflictError, type PlayerOneConfig } from "../config/config.js";
import { expectGeneratedTokenPersistedToGatewayAuth } from "../test-utils/auth-token-assertions.js";

const mocks = vi.hoisted(() => ({
  writeConfigFile: vi.fn(async (_cfg: PlayerOneConfig) => {}),
  scheduleGatewayAuthPersistRetry: vi.fn(),
}));

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    writeConfigFile: mocks.writeConfigFile,
  };
});

// The retry itself is pinned in startup-auth-persist.test.ts, against the real
// config transaction. What belongs here is the hand-off: a boot that cannot
// save its credential must carry on and leave the save scheduled, never reach
// a real write path from a unit test.
vi.mock("./startup-auth-persist.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./startup-auth-persist.js")>();
  return {
    ...actual,
    scheduleGatewayAuthPersistRetry: mocks.scheduleGatewayAuthPersistRetry,
  };
});

let assertHooksTokenSeparateFromGatewayAuth: typeof import("./startup-auth.js").assertHooksTokenSeparateFromGatewayAuth;
let ensureGatewayStartupAuth: typeof import("./startup-auth.js").ensureGatewayStartupAuth;

describe("ensureGatewayStartupAuth", () => {
  async function expectEphemeralGeneratedTokenWhenOverridden(cfg: PlayerOneConfig) {
    const result = await ensureGatewayStartupAuth({
      cfg,
      env: {} as NodeJS.ProcessEnv,
      authOverride: { mode: "token" },
      persist: true,
    });

    expect(result.generatedToken).toMatch(/^[0-9a-f]{48}$/);
    expect(result.persistedGeneratedToken).toBe(false);
    expect(result.auth.mode).toBe("token");
    expect(result.auth.token).toBe(result.generatedToken);
    expect(mocks.writeConfigFile).not.toHaveBeenCalled();
  }

  const execFixtureDirs: string[] = [];

  afterAll(async () => {
    await Promise.all(execFixtureDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    mocks.writeConfigFile.mockReset();
    mocks.writeConfigFile.mockImplementation(async (_cfg: PlayerOneConfig) => {});
    mocks.scheduleGatewayAuthPersistRetry.mockClear();
    vi.resetModules();
    ({ assertHooksTokenSeparateFromGatewayAuth, ensureGatewayStartupAuth } = await import("./startup-auth.js"));
  });

  async function expectNoTokenGeneration(cfg: PlayerOneConfig, mode: string) {
    const result = await ensureGatewayStartupAuth({
      cfg,
      env: {} as NodeJS.ProcessEnv,
      persist: true,
    });

    expect(result.generatedToken).toBeUndefined();
    expect(result.persistedGeneratedToken).toBe(false);
    expect(result.auth.mode).toBe(mode);
    expect(mocks.writeConfigFile).not.toHaveBeenCalled();
  }

  async function expectResolvedToken(params: {
    cfg: PlayerOneConfig;
    env: NodeJS.ProcessEnv;
    expectedToken: string;
    expectedConfiguredToken?: unknown;
  }) {
    const result = await ensureGatewayStartupAuth({
      cfg: params.cfg,
      env: params.env,
      persist: true,
    });

    expect(result.generatedToken).toBeUndefined();
    expect(result.persistedGeneratedToken).toBe(false);
    expect(result.auth.mode).toBe("token");
    expect(result.auth.token).toBe(params.expectedToken);
    if ("expectedConfiguredToken" in params) {
      expect(result.cfg.gateway?.auth?.token).toEqual(params.expectedConfiguredToken);
    }
    expect(mocks.writeConfigFile).not.toHaveBeenCalled();
  }

  function createMissingGatewayTokenSecretRefConfig(): PlayerOneConfig {
    return {
      gateway: {
        auth: {
          mode: "token",
          token: { source: "env", provider: "default", id: "MISSING_GW_TOKEN" },
        },
      },
      secrets: {
        providers: {
          default: { source: "env" },
        },
      },
    };
  }

  it("generates and persists a token when startup auth is missing", async () => {
    const result = await ensureGatewayStartupAuth({
      cfg: {},
      env: {} as NodeJS.ProcessEnv,
      persist: true,
    });

    expect(result.generatedToken).toMatch(/^[0-9a-f]{48}$/);
    expect(result.persistedGeneratedToken).toBe(true);
    expect(result.deferredAuthPersist).toBe(false);
    expect(result.auth.mode).toBe("token");
    expect(mocks.writeConfigFile).toHaveBeenCalledTimes(1);
    // The control for the recovery cases below: a write that lands leaves
    // nothing scheduled, so this path is byte-for-byte what it always was.
    expect(mocks.scheduleGatewayAuthPersistRetry).not.toHaveBeenCalled();
    expectGeneratedTokenPersistedToGatewayAuth({
      generatedToken: result.generatedToken,
      authToken: result.auth.token,
      persistedConfig: mocks.writeConfigFile.mock.calls[0]?.[0],
    });
  });

  it("does not generate when token already exists", async () => {
    await expectResolvedToken({
      cfg: {
        gateway: {
          auth: {
            mode: "token",
            token: "configured-token",
          },
        },
      },
      env: {} as NodeJS.ProcessEnv,
      expectedToken: "configured-token",
    });
  });

  it("does not generate in password mode", async () => {
    await expectNoTokenGeneration(
      {
        gateway: {
          auth: {
            mode: "password",
          },
        },
      },
      "password",
    );
  });

  it("resolves gateway.auth.password SecretRef before startup auth checks", async () => {
    const result = await ensureGatewayStartupAuth({
      cfg: {
        gateway: {
          auth: {
            mode: "password",
            password: { source: "env", provider: "default", id: "GW_PASSWORD" },
          },
        },
        secrets: {
          providers: {
            default: { source: "env" },
          },
        },
      },
      env: {
        GW_PASSWORD: "resolved-password", // pragma: allowlist secret
      } as NodeJS.ProcessEnv,
      persist: true,
    });

    expect(result.generatedToken).toBeUndefined();
    expect(result.auth.mode).toBe("password");
    expect(result.auth.password).toBe("resolved-password");
    expect(result.cfg.gateway?.auth?.password).toEqual({
      source: "env",
      provider: "default",
      id: "GW_PASSWORD",
    });
  });

  it("resolves gateway.auth.token SecretRef before startup auth checks", async () => {
    await expectResolvedToken({
      cfg: {
        gateway: {
          auth: {
            mode: "token",
            token: { source: "env", provider: "default", id: "GW_TOKEN" },
          },
        },
        secrets: {
          providers: {
            default: { source: "env" },
          },
        },
      },
      env: {
        GW_TOKEN: "resolved-token",
      } as NodeJS.ProcessEnv,
      expectedToken: "resolved-token",
      expectedConfiguredToken: {
        source: "env",
        provider: "default",
        id: "GW_TOKEN",
      },
    });
  });

  it("resolves env-template gateway.auth.token before env-token short-circuiting", async () => {
    await expectResolvedToken({
      cfg: {
        gateway: {
          auth: {
            mode: "token",
            token: "${PLAYER_ONE_GATEWAY_TOKEN}",
          },
        },
      },
      env: {
        PLAYER_ONE_GATEWAY_TOKEN: "resolved-token",
      } as NodeJS.ProcessEnv,
      expectedToken: "resolved-token",
      expectedConfiguredToken: "${PLAYER_ONE_GATEWAY_TOKEN}",
    });
  });

  it("uses PLAYER_ONE_GATEWAY_TOKEN without resolving configured token SecretRef", async () => {
    await expectResolvedToken({
      cfg: createMissingGatewayTokenSecretRefConfig(),
      env: {
        PLAYER_ONE_GATEWAY_TOKEN: "token-from-env",
      } as NodeJS.ProcessEnv,
      expectedToken: "token-from-env",
    });
  });

  it("replaces any unavailable gateway token ref without blocking startup", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await ensureGatewayStartupAuth({
      cfg: createMissingGatewayTokenSecretRefConfig(),
      env: {} as NodeJS.ProcessEnv,
      persist: true,
    });

    expect(result.generatedToken).toMatch(/^[0-9a-f]{48}$/);
    expect(result.auth.mode).toBe("token");
    expect(result.auth.token).toBe(result.generatedToken);
    expect(result.cfg.gateway?.auth?.token).toBe(result.generatedToken);
    expect(mocks.writeConfigFile).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      "[gateway] configured gateway-auth credential is unavailable; recovering with protected token authentication.",
    );
  });

  it("names the gateway-auth ref that could not be resolved", async () => {
    // The recovery sentence alone says a credential was unavailable but not
    // which one or why, and a boot that recovers on CI then reads only as a
    // refused connect somewhere downstream (Release runs 33788748622 and
    // 33813583813 cost a lane two hours for exactly this).
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await ensureGatewayStartupAuth({
      cfg: createMissingGatewayTokenSecretRefConfig(),
      env: {} as NodeJS.ProcessEnv,
      persist: true,
    });

    const reasons = warn.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.startsWith("[gateway] gateway-auth token ref could not be resolved:"));
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain("gateway.auth.token");
    expect(reasons[0]).toContain("env:default:MISSING_GW_TOKEN");
    // A password ref this config does not carry is not a failure to report.
    expect(warn.mock.calls.map((call) => String(call[0])).join("\n")).not.toContain("gateway-auth password ref");
  });

  it("says WHY the gateway-auth ref could not be resolved", async () => {
    // Naming the ref is not enough: battery-187 row 1 and fix-reload-flake both
    // read "SecretRef is unresolved" and guessed, one at a resolver timeout and
    // one at a deferred persist, when the truth was that the exec provider
    // refused the command's own mode before spawning anything. The line carries
    // the policy that refused it, never the credential.
    if (process.platform === "win32") {
      return;
    }
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "startup-auth-cause-"));
    execFixtureDirs.push(dir);
    const command = path.join(dir, "resolver.sh");
    await fs.writeFile(command, '#!/bin/sh\nprintf \'{"protocolVersion":1,"values":{"gateway/token":"x"}}\'\n', "utf8");
    await fs.chmod(command, 0o777);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await ensureGatewayStartupAuth({
      cfg: {
        gateway: {
          auth: {
            mode: "token",
            token: { source: "exec", provider: "execmain", id: "gateway/token" },
          },
        },
        secrets: {
          providers: {
            execmain: { source: "exec", command, passEnv: ["PATH"] },
          },
        },
      } as unknown as PlayerOneConfig,
      env: { PATH: process.env.PATH ?? "" } as NodeJS.ProcessEnv,
    });

    const reasons = warn.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.startsWith("[gateway] gateway-auth token ref could not be resolved:"));
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain("secrets.providers.execmain.command");
    expect(reasons[0]).toContain("permissions are too open");
    expect(reasons[0]).toContain("mode=777");
  });

  it("replaces an unavailable native vault gateway token without blocking startup", async () => {
    const resolver = vi.fn().mockRejectedValue(new Error("synthetic unavailable native vault item"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    vi.resetModules();
    vi.doMock("./resolve-configured-secret-input-string.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./resolve-configured-secret-input-string.js")>()),
      resolveRequiredConfiguredSecretRefInputString: resolver,
    }));
    try {
      const { ensureGatewayStartupAuth: ensureGatewayStartupAuthWithUnavailableRef } =
        await import("./startup-auth.js");
      const result = await ensureGatewayStartupAuthWithUnavailableRef({
        cfg: {
          gateway: {
            auth: {
              mode: "token",
              token: { source: "vault", provider: "player-one", id: "missing-gateway-vault-item" },
            },
          },
        },
        env: {} as NodeJS.ProcessEnv,
        persist: true,
      });

      expect(resolver).toHaveBeenCalledOnce();
      expect(result.generatedToken).toMatch(/^[0-9a-f]{48}$/);
      expect(result.auth.mode).toBe("token");
      expect(result.auth.token).toBe(result.generatedToken);
      expect(result.cfg.gateway?.auth?.token).toBe(result.generatedToken);
      expect(mocks.writeConfigFile).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(
        "[gateway] configured gateway-auth credential is unavailable; recovering with protected token authentication.",
      );
    } finally {
      vi.doUnmock("./resolve-configured-secret-input-string.js");
    }
  });

  it("disables Tailscale Funnel when its gateway password ref is unavailable", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await ensureGatewayStartupAuth({
      cfg: {
        gateway: {
          auth: {
            mode: "password",
            password: { source: "env", provider: "default", id: "MISSING_GW_PASSWORD" },
          },
          tailscale: { mode: "funnel" },
        },
        secrets: {
          providers: {
            default: { source: "env" },
          },
        },
      },
      env: {} as NodeJS.ProcessEnv,
      persist: true,
    });

    expect(result.generatedToken).toMatch(/^[0-9a-f]{48}$/);
    expect(result.auth.mode).toBe("token");
    expect(result.cfg.gateway?.auth?.token).toBe(result.generatedToken);
    expect(result.cfg.gateway?.tailscale?.mode).toBe("off");
    expect(mocks.writeConfigFile).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      "[gateway] Tailscale Funnel requires password authentication and was disabled after gateway-auth recovery.",
    );
  });

  it("persists auth recovery when an existing environment token protects the gateway", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await ensureGatewayStartupAuth({
      cfg: {
        gateway: {
          auth: {
            mode: "password",
            password: { source: "env", provider: "default", id: "MISSING_GW_PASSWORD" },
          },
          tailscale: { mode: "funnel" },
        },
        secrets: {
          providers: {
            default: { source: "env" },
          },
        },
      },
      env: {
        PLAYER_ONE_GATEWAY_TOKEN: "existing-protected-token", // secret-scan-ok: synthetic fixture
      } as NodeJS.ProcessEnv,
      persist: true,
    });

    expect(result.generatedToken).toBeUndefined();
    expect(result.auth.mode).toBe("token");
    expect(result.auth.token).toBe("existing-protected-token");
    expect(result.cfg.gateway?.auth?.token).toBeUndefined();
    expect(result.cfg.gateway?.tailscale?.mode).toBe("off");
    // The second argument is the boot read's baseline. It is load-bearing: the
    // runtime config carries no read provenance of its own, so dropping it makes
    // the writer refuse this write and the runtime cannot persist its token (#439).
    expect(mocks.writeConfigFile).toHaveBeenCalledWith(result.cfg, undefined);
    expect(warn).toHaveBeenCalledWith(
      "[gateway] configured gateway-auth credential is unavailable; recovering with protected token authentication.",
    );
  });

  /**
   * #698. The startup-auth persist is a compare-and-swap against the boot
   * read, so any other writer in the same boot -- the container reconcile,
   * plugin auto-enable, an operator's `config set` -- makes it throw
   * `ConfigWriteConflictError`. Nothing caught it, so the throw travelled
   * `prepareGatewayStartupConfig` (server.impl.ts:360) out of
   * `startOwnedGatewayServer` (:801) and the gateway did not start at all,
   * over a write it could simply have retried.
   */
  it("keeps booting on the generated token when the persist loses its race", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.writeConfigFile.mockRejectedValueOnce(
      new ConfigWriteConflictError("Config changed during write acquisition; reload the config and retry."),
    );

    // The booting gateway's owner: the retry runs as one of its jobs, so the
    // gateway's close stops it (gateway/boot-jobs.ts).
    const bootJobs = { start: vi.fn() };
    const result = await ensureGatewayStartupAuth({
      cfg: {},
      env: {} as NodeJS.ProcessEnv,
      persist: true,
      bootJobs,
    });

    expect(result.generatedToken).toMatch(/^[0-9a-f]{48}$/);
    expect(result.auth.mode).toBe("token");
    expect(result.auth.token).toBe(result.generatedToken);
    expect(result.persistedGeneratedToken).toBe(false);
    expect(result.deferredAuthPersist).toBe(true);

    const recovery = warn.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.startsWith("[gateway] gateway-auth startup persist failed"));
    expect(recovery).toHaveLength(1);
    expect(recovery[0]).toContain("a replacement token was generated");
    expect(recovery[0]).toContain("Config changed during write acquisition");
    expect(recovery[0]).toContain("retried after boot");

    expect(mocks.scheduleGatewayAuthPersistRetry).toHaveBeenCalledTimes(1);
    expect(mocks.scheduleGatewayAuthPersistRetry).toHaveBeenCalledWith(
      {
        token: result.generatedToken, // secret-scan-ok: the generated token by reference, no value
        clearPassword: false,
        disableTailscaleFunnel: false,
      },
      {},
      bootJobs,
    );
  });

  it("keeps booting when the persist fails for any other reason", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.writeConfigFile.mockRejectedValueOnce(new Error("EACCES: permission denied, open 1p.json"));

    const result = await ensureGatewayStartupAuth({
      cfg: {},
      env: {} as NodeJS.ProcessEnv,
      persist: true,
    });

    expect(result.auth.token).toBe(result.generatedToken);
    expect(result.deferredAuthPersist).toBe(true);
    expect(mocks.scheduleGatewayAuthPersistRetry).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.map((call) => String(call[0])).join("\n")).toContain("EACCES");
  });

  it("keeps booting on the environment token when the recovery persist loses its race", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.writeConfigFile.mockRejectedValueOnce(
      new ConfigWriteConflictError("Config changed during write acquisition; reload the config and retry."),
    );

    const result = await ensureGatewayStartupAuth({
      cfg: {
        gateway: {
          auth: {
            mode: "password",
            password: { source: "env", provider: "default", id: "MISSING_GW_PASSWORD" },
          },
          tailscale: { mode: "funnel" },
        },
        secrets: {
          providers: {
            default: { source: "env" },
          },
        },
      },
      env: {
        PLAYER_ONE_GATEWAY_TOKEN: "existing-protected-token", // secret-scan-ok: synthetic fixture
      } as NodeJS.ProcessEnv,
      persist: true,
    });

    expect(result.auth.mode).toBe("token");
    expect(result.auth.token).toBe("existing-protected-token");
    expect(result.deferredAuthPersist).toBe(true);
    expect(
      warn.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.startsWith("[gateway] gateway-auth startup persist failed")),
    ).toHaveLength(1);
    // The change to save here is the removal of the ref that would not
    // resolve: the live token came from the environment, not from this config.
    // No gateway owner here (a caller outside a boot), so the retry is detached.
    expect(mocks.scheduleGatewayAuthPersistRetry).toHaveBeenCalledWith(
      {
        token: null,
        clearPassword: true,
        disableTailscaleFunnel: true,
      },
      {},
      undefined,
    );
  });

  it("requires explicit gateway.auth.mode when token and password are both configured", async () => {
    await expect(
      ensureGatewayStartupAuth({
        cfg: {
          gateway: {
            auth: {
              token: "configured-token",
              password: "configured-password", // pragma: allowlist secret
            },
          },
        },
        env: {} as NodeJS.ProcessEnv,
        persist: true,
      }),
    ).rejects.toThrow(/gateway\.auth\.mode is unset/i);
    expect(mocks.writeConfigFile).not.toHaveBeenCalled();
  });

  it("uses PLAYER_ONE_GATEWAY_PASSWORD without resolving configured password SecretRef", async () => {
    const result = await ensureGatewayStartupAuth({
      cfg: {
        gateway: {
          auth: {
            mode: "password",
            password: { source: "env", provider: "default", id: "MISSING_GW_PASSWORD" },
          },
        },
        secrets: {
          providers: {
            default: { source: "env" },
          },
        },
      },
      env: {
        PLAYER_ONE_GATEWAY_PASSWORD: "password-from-env", // pragma: allowlist secret
      } as NodeJS.ProcessEnv,
      persist: true,
    });

    expect(result.generatedToken).toBeUndefined();
    expect(result.auth.mode).toBe("password");
    expect(result.auth.password).toBe("password-from-env");
  });

  it("does not resolve gateway.auth.password SecretRef when token mode is explicit", async () => {
    const cfg: PlayerOneConfig = {
      gateway: {
        auth: {
          mode: "token",
          token: "configured-token",
          password: { source: "env", provider: "missing", id: "GW_PASSWORD" },
        },
      },
      secrets: {
        providers: {
          default: { source: "env" },
        },
      },
    };

    const result = await ensureGatewayStartupAuth({
      cfg,
      env: {} as NodeJS.ProcessEnv,
      persist: true,
    });

    expect(result.generatedToken).toBeUndefined();
    expect(result.auth.mode).toBe("token");
    expect(result.auth.token).toBe("configured-token");
  });

  it("does not generate in trusted-proxy mode", async () => {
    await expectNoTokenGeneration(
      {
        gateway: {
          auth: {
            mode: "trusted-proxy",
            trustedProxy: { userHeader: "x-forwarded-user" },
          },
        },
      },
      "trusted-proxy",
    );
  });

  it("does not generate in explicit none mode", async () => {
    await expectNoTokenGeneration(
      {
        gateway: {
          auth: {
            mode: "none",
          },
        },
      },
      "none",
    );
  });

  it("treats undefined token override as no override", async () => {
    const cfg: PlayerOneConfig = {
      gateway: {
        auth: {
          mode: "token",
          token: "from-config",
        },
      },
    };
    const result = await ensureGatewayStartupAuth({
      cfg,
      env: {} as NodeJS.ProcessEnv,
      authOverride: { mode: "token", token: undefined },
      persist: true,
    });

    expect(result.generatedToken).toBeUndefined();
    expect(result.persistedGeneratedToken).toBe(false);
    expect(result.auth.mode).toBe("token");
    expect(result.auth.token).toBe("from-config");
    expect(mocks.writeConfigFile).not.toHaveBeenCalled();
  });

  it("keeps generated token ephemeral when runtime override flips explicit non-token mode", async () => {
    await expectEphemeralGeneratedTokenWhenOverridden({
      gateway: {
        auth: {
          mode: "password",
        },
      },
    });
  });

  it("keeps generated token ephemeral when runtime override flips explicit none mode", async () => {
    await expectEphemeralGeneratedTokenWhenOverridden({
      gateway: {
        auth: {
          mode: "none",
        },
      },
    });
  });

  it("keeps generated token ephemeral when runtime override flips implicit password mode", async () => {
    await expectEphemeralGeneratedTokenWhenOverridden({
      gateway: {
        auth: {
          password: "configured-password", // pragma: allowlist secret
        },
      },
    });
  });

  it("throws when hooks token reuses gateway token resolved from env", async () => {
    await expect(
      ensureGatewayStartupAuth({
        cfg: {
          hooks: {
            enabled: true,
            token: "shared-gateway-token-1234567890",
          },
        },
        env: {
          PLAYER_ONE_GATEWAY_TOKEN: "shared-gateway-token-1234567890",
        } as NodeJS.ProcessEnv,
      }),
    ).rejects.toThrow(/hooks\.token must not match gateway auth token/i);
  });
});

describe("assertHooksTokenSeparateFromGatewayAuth", () => {
  it("throws when hooks token reuses gateway token auth", () => {
    expect(() =>
      assertHooksTokenSeparateFromGatewayAuth({
        cfg: {
          hooks: {
            enabled: true,
            token: "shared-gateway-token-1234567890",
          },
        },
        auth: {
          mode: "token",
          modeSource: "config",
          token: "shared-gateway-token-1234567890",
          allowTailscale: false,
        },
      }),
    ).toThrow(/hooks\.token must not match gateway auth token/i);
  });

  it("allows hooks token when gateway auth is not token mode", () => {
    expect(() =>
      assertHooksTokenSeparateFromGatewayAuth({
        cfg: {
          hooks: {
            enabled: true,
            token: "shared-gateway-token-1234567890",
          },
        },
        auth: {
          mode: "password",
          modeSource: "config",
          password: "pw", // pragma: allowlist secret
          allowTailscale: false,
        },
      }),
    ).not.toThrow();
  });

  it("allows matching values when hooks are disabled", () => {
    expect(() =>
      assertHooksTokenSeparateFromGatewayAuth({
        cfg: {
          hooks: {
            enabled: false,
            token: "shared-gateway-token-1234567890",
          },
        },
        auth: {
          mode: "token",
          modeSource: "config",
          token: "shared-gateway-token-1234567890",
          allowTailscale: false,
        },
      }),
    ).not.toThrow();
  });
});
