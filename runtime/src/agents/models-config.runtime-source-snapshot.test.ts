import { afterEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  loadConfig,
  setRuntimeConfigSnapshot,
} from "../config/config.js";
import { NON_ENV_SECRETREF_MARKER } from "./model-auth-markers.js";
import { installModelsConfigTestHooks, withModelsTempHome as withTempHome } from "./models-config.e2e-harness.js";
import { ensurePlayerOneModelsJson, resetModelsJsonReadyCacheForTest } from "./models-config.js";
import { readGeneratedModelsJson } from "./models-config.test-utils.js";

installModelsConfigTestHooks();

afterEach(() => {
  resetModelsJsonReadyCacheForTest();
});

// A provider's key is its connection's and never the config's (an inline
// apiKey, and a header named for a credential, are retired and removed on
// load), so the reference a source snapshot keeps is a behaviour header's.
function createOpenAiHeaderSourceConfig(): PlayerOneConfig {
  return {
    models: {
      providers: {
        openai: {
          baseUrl: "https://api.openai.com/v1",
          api: "openai-completions" as const,
          headers: {
            "X-Tenant-Route": {
              source: "env",
              provider: "default",
              id: "OPENAI_TENANT_ROUTE",
            },
            "X-Tenant-Shard": {
              source: "file",
              provider: "vault",
              id: "/providers/openai/tenantShard",
            },
          },
          models: [],
        },
      },
    },
  };
}

function createOpenAiHeaderRuntimeConfig(): PlayerOneConfig {
  return {
    models: {
      providers: {
        openai: {
          baseUrl: "https://api.openai.com/v1",
          api: "openai-completions" as const,
          headers: {
            "X-Tenant-Route": "runtime-tenant-route",
            "X-Tenant-Shard": "runtime-tenant-shard",
          },
          models: [],
        },
      },
    },
  };
}

function withGatewayTokenMode(config: PlayerOneConfig): PlayerOneConfig {
  return {
    ...config,
    gateway: {
      auth: {
        mode: "token",
      },
    },
  };
}

async function withGeneratedModelsFromRuntimeSource(
  params: {
    sourceConfig: PlayerOneConfig;
    runtimeConfig: PlayerOneConfig;
    candidateConfig?: PlayerOneConfig;
  },
  runAssertions: () => Promise<void>,
) {
  await withTempHome(async () => {
    try {
      setRuntimeConfigSnapshot(params.runtimeConfig, params.sourceConfig);
      await ensurePlayerOneModelsJson(params.candidateConfig ?? loadConfig());
      await runAssertions();
    } finally {
      clearRuntimeConfigSnapshot();
      clearConfigCache();
    }
  });
}

async function expectGeneratedOpenAiHeaderMarkers() {
  const parsed = await readGeneratedModelsJson<{
    providers: Record<string, { headers?: Record<string, string> }>;
  }>();
  expect(parsed.providers.openai?.headers?.["X-Tenant-Route"]).toBe("secretref-env:OPENAI_TENANT_ROUTE");
  expect(parsed.providers.openai?.headers?.["X-Tenant-Shard"]).toBe(NON_ENV_SECRETREF_MARKER);
}

describe("models-config runtime source snapshot", () => {
  it("projects cloned runtime configs onto source snapshot when preserving provider auth", async () => {
    await withTempHome(async () => {
      const sourceConfig = createOpenAiHeaderSourceConfig();
      const runtimeConfig = createOpenAiHeaderRuntimeConfig();
      const clonedRuntimeConfig: PlayerOneConfig = {
        ...runtimeConfig,
        agents: {
          defaults: {
            imageModel: "openai/gpt-image-1",
          },
        },
      };

      try {
        setRuntimeConfigSnapshot(runtimeConfig, sourceConfig);
        await ensurePlayerOneModelsJson(clonedRuntimeConfig);
        await expectGeneratedOpenAiHeaderMarkers();
      } finally {
        clearRuntimeConfigSnapshot();
        clearConfigCache();
      }
    });
  });

  it("invalidates cached readiness when projected config changes under the same runtime snapshot", async () => {
    await withTempHome(async () => {
      const sourceConfig = createOpenAiHeaderSourceConfig();
      const runtimeConfig = createOpenAiHeaderRuntimeConfig();
      const firstCandidate: PlayerOneConfig = {
        ...runtimeConfig,
        models: {
          providers: {
            openai: {
              ...runtimeConfig.models!.providers!.openai,
              baseUrl: "https://api.openai.com/v1",
            },
          },
        },
      };
      const secondCandidate: PlayerOneConfig = {
        ...runtimeConfig,
        models: {
          providers: {
            openai: {
              ...runtimeConfig.models!.providers!.openai,
              baseUrl: "https://mirror.example/v1",
            },
          },
        },
      };

      try {
        setRuntimeConfigSnapshot(runtimeConfig, sourceConfig);
        await ensurePlayerOneModelsJson(firstCandidate);
        let parsed = await readGeneratedModelsJson<{
          providers: Record<string, { baseUrl?: string }>;
        }>();
        expect(parsed.providers.openai?.baseUrl).toBe("https://api.openai.com/v1");
        await expectGeneratedOpenAiHeaderMarkers();

        await ensurePlayerOneModelsJson(secondCandidate);
        parsed = await readGeneratedModelsJson<{
          providers: Record<string, { baseUrl?: string }>;
        }>();
        expect(parsed.providers.openai?.baseUrl).toBe("https://mirror.example/v1");
        await expectGeneratedOpenAiHeaderMarkers();
      } finally {
        clearRuntimeConfigSnapshot();
        clearConfigCache();
      }
    });
  });

  it("uses header markers from runtime source snapshot instead of resolved runtime values", async () => {
    await withGeneratedModelsFromRuntimeSource(
      {
        sourceConfig: createOpenAiHeaderSourceConfig(),
        runtimeConfig: createOpenAiHeaderRuntimeConfig(),
      },
      expectGeneratedOpenAiHeaderMarkers,
    );
  });

  it("keeps source header markers when runtime projection is skipped for incompatible top-level shape", async () => {
    await withTempHome(async () => {
      const sourceConfig = withGatewayTokenMode(createOpenAiHeaderSourceConfig());
      const runtimeConfig = withGatewayTokenMode(createOpenAiHeaderRuntimeConfig());
      const incompatibleCandidate: PlayerOneConfig = {
        ...createOpenAiHeaderRuntimeConfig(),
      };

      try {
        setRuntimeConfigSnapshot(runtimeConfig, sourceConfig);
        await ensurePlayerOneModelsJson(incompatibleCandidate);
        await expectGeneratedOpenAiHeaderMarkers();
      } finally {
        clearRuntimeConfigSnapshot();
        clearConfigCache();
      }
    });
  });
});
