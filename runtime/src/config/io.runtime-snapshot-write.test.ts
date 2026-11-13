import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { withTempHome } from "./home-env.test-harness.js";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSourceSnapshot,
  loadConfig,
  projectConfigOntoRuntimeSourceSnapshot,
  readConfigFileSnapshotForWrite,
  setRuntimeConfigSnapshotRefreshHandler,
  setRuntimeConfigSnapshot,
  writeConfigFile,
} from "./io.js";
import type { PlayerOneConfig } from "./types.js";

// The sample secret reference is a behaviour header's: a provider's key is its
// connection's (an inline apiKey, and a header named for a credential, are
// retired and removed on load).
function createSourceConfig(): PlayerOneConfig {
  return {
    models: {
      providers: {
        openai: {
          baseUrl: "https://api.openai.com/v1",
          headers: { "X-Tenant-Route": { source: "env", provider: "default", id: "OPENAI_TENANT_ROUTE" } },
          models: [],
        },
      },
    },
  };
}

function createRuntimeConfig(): PlayerOneConfig {
  return {
    models: {
      providers: {
        openai: {
          baseUrl: "https://api.openai.com/v1",
          headers: { "X-Tenant-Route": "runtime-tenant-route" },
          models: [],
        },
      },
    },
  };
}

function resetRuntimeConfigState(): void {
  setRuntimeConfigSnapshotRefreshHandler(null);
  clearRuntimeConfigSnapshot();
  clearConfigCache();
}

describe("runtime config snapshot writes", () => {
  it("returns the source snapshot when runtime snapshot is active", async () => {
    await withTempHome("player-one-config-runtime-source-", async () => {
      const sourceConfig = createSourceConfig();
      const runtimeConfig = createRuntimeConfig();
      try {
        setRuntimeConfigSnapshot(runtimeConfig, sourceConfig);
        expect(getRuntimeConfigSourceSnapshot()).toEqual(sourceConfig);
      } finally {
        resetRuntimeConfigState();
      }
    });
  });

  it("skips source projection for non-runtime-derived configs", async () => {
    await withTempHome("player-one-config-runtime-projection-shape-", async () => {
      const sourceConfig: PlayerOneConfig = {
        ...createSourceConfig(),
        gateway: {
          auth: {
            mode: "token",
          },
        },
      };
      const runtimeConfig: PlayerOneConfig = {
        ...createRuntimeConfig(),
        gateway: {
          auth: {
            mode: "token",
          },
        },
      };
      const independentConfig: PlayerOneConfig = {
        models: {
          providers: {
            openai: {
              baseUrl: "https://api.openai.com/v1",
              headers: { "X-Tenant-Route": "independent-route" },
              models: [],
            },
          },
        },
      };

      try {
        setRuntimeConfigSnapshot(runtimeConfig, sourceConfig);
        const projected = projectConfigOntoRuntimeSourceSnapshot(independentConfig);
        expect(projected).toBe(independentConfig);
      } finally {
        resetRuntimeConfigState();
      }
    });
  });

  it("clears runtime source snapshot when runtime snapshot is cleared", async () => {
    const sourceConfig = createSourceConfig();
    const runtimeConfig = createRuntimeConfig();

    setRuntimeConfigSnapshot(runtimeConfig, sourceConfig);
    resetRuntimeConfigState();
    expect(getRuntimeConfigSourceSnapshot()).toBeNull();
  });

  it("preserves source secret refs when writeConfigFile receives runtime-resolved config", async () => {
    await withTempHome("player-one-config-runtime-write-", async (home) => {
      const configPath = path.join(home, ".1p", "1p.json");
      const sourceConfig = createSourceConfig();
      const runtimeConfig = createRuntimeConfig();

      await fs.mkdir(path.dirname(configPath), { recursive: true });
      await fs.writeFile(configPath, `${JSON.stringify(sourceConfig, null, 2)}\n`, "utf8");

      try {
        const baseline = await readConfigFileSnapshotForWrite();
        setRuntimeConfigSnapshot(runtimeConfig, sourceConfig, baseline.writeOptions.expectedConfigSource);
        expect(loadConfig().models?.providers?.openai?.headers?.["X-Tenant-Route"]).toBe("runtime-tenant-route");

        await writeConfigFile(loadConfig());

        const persisted = JSON.parse(await fs.readFile(configPath, "utf8")) as {
          models?: { providers?: { openai?: { headers?: Record<string, unknown> } } };
        };
        expect(persisted.models?.providers?.openai?.headers?.["X-Tenant-Route"]).toEqual({
          source: "env",
          provider: "default",
          id: "OPENAI_TENANT_ROUTE",
        });
      } finally {
        resetRuntimeConfigState();
      }
    });
  });

  it("refreshes the runtime snapshot after writes so follow-up reads see persisted changes", async () => {
    await withTempHome("player-one-config-runtime-write-refresh-", async (home) => {
      const configPath = path.join(home, ".1p", "1p.json");
      const sourceConfig: PlayerOneConfig = {
        models: {
          providers: {
            openai: {
              baseUrl: "https://api.openai.com/v1",
              headers: { "X-Tenant-Route": { source: "env", provider: "default", id: "OPENAI_TENANT_ROUTE" } },
              models: [],
            },
          },
        },
      };
      const runtimeConfig: PlayerOneConfig = {
        models: {
          providers: {
            openai: {
              baseUrl: "https://api.openai.com/v1",
              headers: { "X-Tenant-Route": "runtime-tenant-route" },
              models: [],
            },
          },
        },
      };
      const nextRuntimeConfig: PlayerOneConfig = {
        ...runtimeConfig,
        gateway: { auth: { mode: "token" as const } },
      };

      await fs.mkdir(path.dirname(configPath), { recursive: true });
      await fs.writeFile(configPath, `${JSON.stringify(sourceConfig, null, 2)}\n`, "utf8");

      try {
        const baseline = await readConfigFileSnapshotForWrite();
        setRuntimeConfigSnapshot(runtimeConfig, sourceConfig, baseline.writeOptions.expectedConfigSource);
        expect(loadConfig().gateway?.auth).toBeUndefined();

        await writeConfigFile(nextRuntimeConfig, baseline.writeOptions);

        expect(loadConfig().gateway?.auth).toEqual({ mode: "token" });
        expect(loadConfig().models?.providers?.openai?.headers?.["X-Tenant-Route"]).toBeDefined();

        let persisted = JSON.parse(await fs.readFile(configPath, "utf8")) as {
          gateway?: { auth?: unknown };
          models?: { providers?: { openai?: { headers?: Record<string, unknown> } } };
        };
        expect(persisted.gateway?.auth).toEqual({ mode: "token" });
        // Post-write secret-ref: the header must stay as its source ref (not plaintext).
        expect(persisted.models?.providers?.openai?.headers?.["X-Tenant-Route"]).toEqual({
          source: "env",
          provider: "default",
          id: "OPENAI_TENANT_ROUTE",
        });

        // Follow-up write: runtimeConfigSourceSnapshot must be restored so second write
        // still runs secret-preservation merge-patch and keeps the header as a ref (not plaintext).
        await writeConfigFile(loadConfig());
        persisted = JSON.parse(await fs.readFile(configPath, "utf8")) as {
          gateway?: { auth?: unknown };
          models?: { providers?: { openai?: { headers?: Record<string, unknown> } } };
        };
        expect(persisted.models?.providers?.openai?.headers?.["X-Tenant-Route"]).toEqual({
          source: "env",
          provider: "default",
          id: "OPENAI_TENANT_ROUTE",
        });
      } finally {
        clearRuntimeConfigSnapshot();
        clearConfigCache();
      }
    });
  });

  it("keeps the last-known-good runtime snapshot active while a specialized refresh is pending", async () => {
    await withTempHome("player-one-config-runtime-refresh-pending-", async (home) => {
      const configPath = path.join(home, ".1p", "1p.json");
      const sourceConfig = createSourceConfig();
      const runtimeConfig = createRuntimeConfig();
      const nextRuntimeConfig: PlayerOneConfig = {
        ...runtimeConfig,
        gateway: { auth: { mode: "token" as const } },
      };

      await fs.mkdir(path.dirname(configPath), { recursive: true });
      await fs.writeFile(configPath, `${JSON.stringify(sourceConfig, null, 2)}\n`, "utf8");

      let releaseRefresh!: () => void;
      const refreshPending = new Promise<boolean>((resolve) => {
        releaseRefresh = () => resolve(true);
      });

      try {
        const baseline = await readConfigFileSnapshotForWrite();
        setRuntimeConfigSnapshot(runtimeConfig, sourceConfig, baseline.writeOptions.expectedConfigSource);
        setRuntimeConfigSnapshotRefreshHandler({
          refresh: async ({ sourceConfig: refreshedSource }) => {
            expect(refreshedSource.gateway?.auth).toEqual({ mode: "token" });
            expect(loadConfig().gateway?.auth).toBeUndefined();
            return await refreshPending;
          },
        });

        const writePromise = writeConfigFile(nextRuntimeConfig, baseline.writeOptions);
        await Promise.resolve();

        expect(loadConfig().gateway?.auth).toBeUndefined();
        releaseRefresh();
        await writePromise;
      } finally {
        resetRuntimeConfigState();
      }
    });
  });
});
