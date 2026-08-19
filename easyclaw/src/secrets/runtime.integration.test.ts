import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureAuthProfileStore, type AuthProfileStore } from "../agents/auth-profiles.js";
import {
  clearConfigCache,
  loadConfig,
  type OpenClawConfig,
  readConfigFileSnapshotForWrite,
  writeConfigFile,
} from "../config/config.js";
import { diffConfigPaths } from "../gateway/config-reload.js";
import { withTempHome } from "../config/home-env.test-harness.js";
import {
  activateSecretsRuntimeSnapshot,
  clearSecretsRuntimeSnapshot,
  getActiveRuntimeWebToolsMetadata,
  getActiveSecretsRuntimeSnapshot,
  prepareSecretsRuntimeSnapshot,
  setSecretsRuntimeConfigRefreshHandler,
} from "./runtime.js";

// Disable the HOME-canonical single-store collapse so resolveAuthStorePath honours
// the per-test temp agentDir; the decision is cached per-process, so set it before
// the first path resolution. Mirrors the sibling per-agent-store tests.
process.env.OPENCLAW_AUTH_SINGLE_STORE = "0";

const OPENAI_ENV_KEY_REF = { source: "env", provider: "default", id: "OPENAI_API_KEY" } as const;
const allowInsecureTempSecretFile = process.platform === "win32";

function asConfig(value: unknown): OpenClawConfig {
  return value as OpenClawConfig;
}

/**
 * Production writers reach `writeConfigFile` holding the baseline returned by
 * `readConfigFileSnapshotForWrite`. While a runtime snapshot is active the
 * writer refuses an untracked candidate outright: a runtime projection is a
 * shape conversion, not write authority, so letting it supply the baseline
 * would bless any unrelated object handed to the wrapper (#439). These
 * fixtures therefore establish the same provenance a real caller has instead
 * of writing naked literals.
 */
async function writeConfigAsCaller(next: OpenClawConfig): Promise<void> {
  const { writeOptions } = await readConfigFileSnapshotForWrite();
  await writeConfigFile(next, writeOptions);
}

function loadAuthStoreWithProfiles(profiles: AuthProfileStore["profiles"]): AuthProfileStore {
  return {
    version: 1,
    profiles,
  };
}

describe("secrets runtime snapshot integration", () => {
  afterEach(() => {
    clearSecretsRuntimeSnapshot();
    clearConfigCache();
  });

  it("activates runtime snapshots for loadConfig and ensureAuthProfileStore", async () => {
    const prepared = await prepareSecretsRuntimeSnapshot({
      config: asConfig({
        models: {
          providers: {
            openai: {
              baseUrl: "https://api.openai.com/v1",
              apiKey: { source: "env", provider: "default", id: "OPENAI_API_KEY" },
              models: [],
            },
          },
        },
      }),
      env: { OPENAI_API_KEY: "sk-runtime" },
      agentDirs: ["/tmp/openclaw-agent-main"],
      loadAuthStore: () =>
        loadAuthStoreWithProfiles({
          "openai:default": {
            type: "api_key",
            provider: "openai",
            keyRef: OPENAI_ENV_KEY_REF,
          },
        }),
    });

    activateSecretsRuntimeSnapshot(prepared);

    expect(loadConfig().models?.providers?.openai?.apiKey).toBe("sk-runtime");
    expect(
      ensureAuthProfileStore("/tmp/openclaw-agent-main").profiles["openai:default"],
    ).toMatchObject({
      type: "api_key",
      key: "sk-runtime",
    });
  });

  it("keeps active secrets runtime snapshots resolved after config writes", async () => {
    if (os.platform() === "win32") {
      return;
    }
    await withTempHome("openclaw-secrets-runtime-write-", async (home) => {
      const configDir = path.join(home, ".openclaw");
      const secretFile = path.join(configDir, "secrets.json");
      const agentDir = path.join(configDir, "agents", "main", "agent");
      const authStorePath = path.join(agentDir, "auth-profiles.json");
      await fs.mkdir(agentDir, { recursive: true });
      await fs.chmod(configDir, 0o700).catch(() => {});
      await fs.writeFile(
        secretFile,
        `${JSON.stringify({ providers: { openai: { apiKey: "sk-file-runtime" } } }, null, 2)}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
      await fs.writeFile(
        authStorePath,
        `${JSON.stringify(
          {
            version: 1,
            profiles: {
              "openai:default": {
                type: "api_key",
                provider: "openai",
                keyRef: { source: "file", provider: "default", id: "/providers/openai/apiKey" },
              },
            },
          },
          null,
          2,
        )}\n`,
        { encoding: "utf8", mode: 0o600 },
      );

      const prepared = await prepareSecretsRuntimeSnapshot({
        config: asConfig({
          secrets: {
            providers: {
              default: {
                source: "file",
                path: secretFile,
                mode: "json",
                ...(allowInsecureTempSecretFile ? { allowInsecurePath: true } : {}),
              },
            },
          },
          models: {
            providers: {
              openai: {
                baseUrl: "https://api.openai.com/v1",
                apiKey: { source: "file", provider: "default", id: "/providers/openai/apiKey" },
                models: [],
              },
            },
          },
        }),
        agentDirs: [agentDir],
      });

      activateSecretsRuntimeSnapshot(prepared);

      expect(loadConfig().models?.providers?.openai?.apiKey).toBe("sk-file-runtime");
      expect(ensureAuthProfileStore(agentDir).profiles["openai:default"]).toMatchObject({
        type: "api_key",
        key: "sk-file-runtime",
      });

      await writeConfigAsCaller({
        ...loadConfig(),
        gateway: { auth: { mode: "token" } },
      });

      expect(loadConfig().gateway?.auth).toEqual({ mode: "token" });
      expect(loadConfig().models?.providers?.openai?.apiKey).toBe("sk-file-runtime");
      expect(ensureAuthProfileStore(agentDir).profiles["openai:default"]).toMatchObject({
        type: "api_key",
        key: "sk-file-runtime",
      });
    });
  });

  it("delegates every runtime config refresh to the installed gateway handler", async () => {
    await withTempHome("openclaw-secrets-runtime-channel-write-", async () => {
      const initialConfig = asConfig({ channels: {} });
      const activate = async () => {
        activateSecretsRuntimeSnapshot(
          await prepareSecretsRuntimeSnapshot({
            config: initialConfig,
            agentDirs: [],
            loadAuthStore: () => ({ version: 1, profiles: {} }),
          }),
        );
      };
      const configRefresh =
        vi.fn<
          (params: {
            previousSourceConfig: OpenClawConfig;
            sourceConfig: OpenClawConfig;
          }) => Promise<boolean>
        >(async () => true);
      // The handler receives the config as committed, so it also carries the
      // writer's `meta` stamp and the defaults validation filled in. Assert the
      // caller's own change reached the handler rather than pinning the exact
      // document, which would just re-encode today's bookkeeping.
      const expectRefreshedWith = (previous: OpenClawConfig, written: OpenClawConfig) => {
        expect(configRefresh).toHaveBeenCalledTimes(1);
        const call = configRefresh.mock.calls[0]?.[0];
        expect(call).toBeDefined();
        expect(call?.previousSourceConfig).toEqual(previous);
        expect(call?.sourceConfig).toMatchObject(written);
      };

      await activate();
      setSecretsRuntimeConfigRefreshHandler(configRefresh);
      const channelConfig = asConfig({ channels: { slack: { enabled: true } } });
      await writeConfigAsCaller(channelConfig);
      expectRefreshedWith(initialConfig, channelConfig);

      configRefresh.mockClear();
      await activate();
      const providerConfig = asConfig({
        channels: {},
        plugins: {
          entries: {
            tavily: {
              config: {
                webSearch: { apiKey: { source: "vault", provider: "easy", id: "item-tavily" } },
              },
            },
          },
        },
      });
      await writeConfigAsCaller(providerConfig);
      expectRefreshedWith(initialConfig, providerConfig);

      configRefresh.mockClear();
      await activate();
      const mixedConfig = asConfig({
        channels: { slack: { enabled: true } },
        models: { mode: "merge" },
      });
      await writeConfigAsCaller(mixedConfig);
      expectRefreshedWith(initialConfig, mixedConfig);

      configRefresh.mockClear();
      clearSecretsRuntimeSnapshot();
      await activate();
      await writeConfigAsCaller(asConfig({ channels: { slack: { enabled: true } } }));
      expect(configRefresh).not.toHaveBeenCalled();
    });
  });

  it("creates the config when a snapshot is active but no file exists yet", async () => {
    // A booted gateway always holds a runtime snapshot. When it has no config
    // file yet -- a fresh instance, or one whose config was never written --
    // the first write is a create, not a stale overwrite. Refusing it strands
    // the instance, because the reload the conflict message asks for reads the
    // same absent file and fails identically, so no retry can succeed (#450).
    await withTempHome("openclaw-secrets-runtime-first-create-", async (home) => {
      const configPath = path.join(home, ".openclaw", "openclaw.json");
      await fs.mkdir(path.dirname(configPath), { recursive: true });
      await expect(fs.stat(configPath)).rejects.toThrow();

      // Reading a config that does not exist yields no write provenance to
      // inherit, so the activated snapshot carries none either -- the state a
      // real gateway boots into when it has no config file. structuredClone
      // reproduces that here without depending on which boot step drops it.
      activateSecretsRuntimeSnapshot(
        await prepareSecretsRuntimeSnapshot({
          config: structuredClone(loadConfig()),
          agentDirs: [],
          loadAuthStore: () => ({ version: 1, profiles: {} }),
        }),
      );

      await writeConfigFile(
        structuredClone({ ...loadConfig(), gateway: { auth: { mode: "token" } } }),
      );

      const persisted = JSON.parse(await fs.readFile(configPath, "utf-8")) as {
        gateway?: { auth?: { mode?: string } };
      };
      expect(persisted.gateway?.auth?.mode).toBe("token");
    });
  });

  it("hands the reloader a channel-only diff for a channel-only write", async () => {
    // The gateway's channel hot-reload path declines as soon as ONE changed
    // path falls outside `channels.` and falls back to a full restart, so what
    // this handler receives decides restart-vs-hot-reload for every channel
    // edit an operator makes.
    await withTempHome("openclaw-secrets-runtime-reload-diff-", async () => {
      const seed = asConfig({ channels: { slack: { enabled: true } } });
      await writeConfigAsCaller(seed);

      const activateFrom = async (config: OpenClawConfig) => {
        activateSecretsRuntimeSnapshot(
          await prepareSecretsRuntimeSnapshot({
            config,
            agentDirs: [],
            loadAuthStore: () => ({ version: 1, profiles: {} }),
          }),
        );
      };
      await activateFrom(loadConfig());

      // Settle onto the shape a committed write produces, the way the gateway
      // re-activates from the config it was handed after each reload. From here
      // on both sides of the comparison are the same shape, so only genuine
      // edits can differ.
      await writeConfigAsCaller({ ...loadConfig(), channels: { slack: { enabled: true } } });
      await activateFrom(getActiveSecretsRuntimeSnapshot()?.sourceConfig ?? loadConfig());

      const seen: { previousSourceConfig: OpenClawConfig; sourceConfig: OpenClawConfig }[] = [];
      setSecretsRuntimeConfigRefreshHandler(async (params) => {
        seen.push(params);
        return true;
      });

      await writeConfigAsCaller({
        ...loadConfig(),
        channels: { slack: { enabled: false } },
      });

      expect(seen).toHaveLength(1);
      const changed = diffConfigPaths(seen[0]!.previousSourceConfig, seen[0]!.sourceConfig);
      expect(changed).not.toHaveLength(0);
      expect(changed.filter((p) => p !== "channels" && !p.startsWith("channels."))).toEqual([]);
    });
  });

  it("keeps last-known-good runtime snapshot active when refresh fails after a write", async () => {
    if (os.platform() === "win32") {
      return;
    }
    await withTempHome("openclaw-secrets-runtime-refresh-fail-", async (home) => {
      const configDir = path.join(home, ".openclaw");
      const secretFile = path.join(configDir, "secrets.json");
      const agentDir = path.join(configDir, "agents", "main", "agent");
      const authStorePath = path.join(agentDir, "auth-profiles.json");
      await fs.mkdir(agentDir, { recursive: true });
      await fs.chmod(configDir, 0o700).catch(() => {});
      await fs.writeFile(
        secretFile,
        `${JSON.stringify({ providers: { openai: { apiKey: "sk-file-runtime" } } }, null, 2)}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
      await fs.writeFile(
        authStorePath,
        `${JSON.stringify(
          {
            version: 1,
            profiles: {
              "openai:default": {
                type: "api_key",
                provider: "openai",
                keyRef: { source: "file", provider: "default", id: "/providers/openai/apiKey" },
              },
            },
          },
          null,
          2,
        )}\n`,
        { encoding: "utf8", mode: 0o600 },
      );

      let loadAuthStoreCalls = 0;
      const loadAuthStore = () => {
        loadAuthStoreCalls += 1;
        if (loadAuthStoreCalls > 1) {
          throw new Error("simulated secrets runtime refresh failure");
        }
        return loadAuthStoreWithProfiles({
          "openai:default": {
            type: "api_key",
            provider: "openai",
            keyRef: { source: "file", provider: "default", id: "/providers/openai/apiKey" },
          },
        });
      };

      const prepared = await prepareSecretsRuntimeSnapshot({
        config: asConfig({
          secrets: {
            providers: {
              default: {
                source: "file",
                path: secretFile,
                mode: "json",
                ...(allowInsecureTempSecretFile ? { allowInsecurePath: true } : {}),
              },
            },
          },
          models: {
            providers: {
              openai: {
                baseUrl: "https://api.openai.com/v1",
                apiKey: { source: "file", provider: "default", id: "/providers/openai/apiKey" },
                models: [],
              },
            },
          },
        }),
        agentDirs: [agentDir],
        loadAuthStore,
      });

      activateSecretsRuntimeSnapshot(prepared);

      await expect(
        writeConfigAsCaller({
          ...loadConfig(),
          gateway: { auth: { mode: "token" } },
        }),
      ).rejects.toThrow(
        /runtime snapshot refresh failed: simulated secrets runtime refresh failure/i,
      );

      const activeAfterFailure = getActiveSecretsRuntimeSnapshot();
      expect(activeAfterFailure).not.toBeNull();
      expect(loadConfig().gateway?.auth).toBeUndefined();
      expect(loadConfig().models?.providers?.openai?.apiKey).toBe("sk-file-runtime");
      expect(activeAfterFailure?.sourceConfig.models?.providers?.openai?.apiKey).toEqual({
        source: "file",
        provider: "default",
        id: "/providers/openai/apiKey",
      });
      expect(ensureAuthProfileStore(agentDir).profiles["openai:default"]).toMatchObject({
        type: "api_key",
        key: "sk-file-runtime",
      });
    });
  });

  it("activates a degraded web runtime snapshot when reload introduces an unresolved web ref", async () => {
    await withTempHome("openclaw-secrets-runtime-web-reload-lkg-", async (home) => {
      const prepared = await prepareSecretsRuntimeSnapshot({
        config: asConfig({
          tools: {
            web: {
              search: {
                provider: "gemini",
                gemini: {
                  apiKey: { source: "env", provider: "default", id: "WEB_SEARCH_GEMINI_API_KEY" },
                },
              },
            },
          },
        }),
        env: {
          WEB_SEARCH_GEMINI_API_KEY: "web-search-gemini-runtime-key",
        },
        agentDirs: ["/tmp/openclaw-agent-main"],
        loadAuthStore: () => ({ version: 1, profiles: {} }),
      });

      activateSecretsRuntimeSnapshot(prepared);

      await writeConfigAsCaller({
        ...loadConfig(),
        plugins: {
          entries: {
            google: {
              config: {
                webSearch: {
                  apiKey: {
                    source: "env",
                    provider: "default",
                    id: "MISSING_WEB_SEARCH_GEMINI_API_KEY",
                  },
                },
              },
            },
          },
        },
        tools: {
          web: {
            search: {
              provider: "gemini",
              gemini: {
                apiKey: {
                  source: "env",
                  provider: "default",
                  id: "MISSING_WEB_SEARCH_GEMINI_API_KEY",
                },
              },
            },
          },
        },
      });

      const activeAfterReload = getActiveSecretsRuntimeSnapshot();
      expect(activeAfterReload).not.toBeNull();
      expect(loadConfig().tools?.web?.search?.gemini?.apiKey).toBeUndefined();
      const activeGoogleWebSearchConfig = activeAfterReload?.sourceConfig.plugins?.entries?.google
        ?.config as { webSearch?: { apiKey?: unknown } } | undefined;
      expect(activeGoogleWebSearchConfig?.webSearch?.apiKey).toEqual({
        source: "env",
        provider: "default",
        id: "MISSING_WEB_SEARCH_GEMINI_API_KEY",
      });
      expect(getActiveRuntimeWebToolsMetadata()?.search.selectedProvider).toBe("gemini");
      expect(activeAfterReload?.warnings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: "WEB_SEARCH_KEY_UNRESOLVED_NO_FALLBACK" }),
        ]),
      );

      const persistedConfig = JSON.parse(
        await fs.readFile(path.join(home, ".openclaw", "openclaw.json"), "utf8"),
      ) as OpenClawConfig;
      const persistedGoogleWebSearchConfig = persistedConfig.plugins?.entries?.google?.config as
        | { webSearch?: { apiKey?: unknown } }
        | undefined;
      expect(persistedGoogleWebSearchConfig?.webSearch?.apiKey).toEqual({
        source: "env",
        provider: "default",
        id: "MISSING_WEB_SEARCH_GEMINI_API_KEY",
      });
    });
  }, 180_000);

  it("recomputes config-derived agent dirs when refreshing active secrets runtime snapshots", async () => {
    await withTempHome("openclaw-secrets-runtime-agent-dirs-", async (home) => {
      const mainAgentDir = path.join(home, ".openclaw", "agents", "main", "agent");
      const opsAgentDir = path.join(home, ".openclaw", "agents", "ops", "agent");
      await fs.mkdir(mainAgentDir, { recursive: true });
      await fs.mkdir(opsAgentDir, { recursive: true });
      await fs.writeFile(
        path.join(mainAgentDir, "auth-profiles.json"),
        `${JSON.stringify(
          {
            version: 1,
            profiles: {
              "openai:default": {
                type: "api_key",
                provider: "openai",
                keyRef: { source: "env", provider: "default", id: "OPENAI_API_KEY" },
              },
            },
          },
          null,
          2,
        )}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
      await fs.writeFile(
        path.join(opsAgentDir, "auth-profiles.json"),
        `${JSON.stringify(
          {
            version: 1,
            profiles: {
              "anthropic:ops": {
                type: "api_key",
                provider: "anthropic",
                keyRef: { source: "env", provider: "default", id: "ANTHROPIC_API_KEY" },
              },
            },
          },
          null,
          2,
        )}\n`,
        { encoding: "utf8", mode: 0o600 },
      );

      const prepared = await prepareSecretsRuntimeSnapshot({
        config: asConfig({}),
        env: {
          OPENAI_API_KEY: "sk-main-runtime",
          ANTHROPIC_API_KEY: "sk-ops-runtime",
        },
      });

      activateSecretsRuntimeSnapshot(prepared);
      expect(ensureAuthProfileStore(opsAgentDir).profiles["anthropic:ops"]).toBeUndefined();

      await writeConfigAsCaller({
        agents: {
          list: [{ id: "ops", agentDir: opsAgentDir }],
        },
      });

      expect(ensureAuthProfileStore(opsAgentDir).profiles["anthropic:ops"]).toMatchObject({
        type: "api_key",
        key: "sk-ops-runtime",
        keyRef: { source: "env", provider: "default", id: "ANTHROPIC_API_KEY" },
      });
    });
  });
});
