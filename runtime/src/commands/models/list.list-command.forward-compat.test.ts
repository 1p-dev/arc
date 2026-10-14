import { beforeEach, describe, expect, it, vi } from "vitest";

const OPENAI_CODEX_MODEL = {
  provider: "openai-codex",
  id: "gpt-5.4",
  name: "GPT-5.4",
  api: "openai-codex-responses",
  baseUrl: "https://chatgpt.com/backend-api",
  input: ["text"],
  contextWindow: 1_050_000,
  maxTokens: 128000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

// Distinct from OPENAI_CODEX_MODEL.id by design: this suite exercises the
// discovered-vs-catalog-only split, and a past id-rename sweep collapsed both
// fixtures onto one id, silently deleting the split. Derive every reference
// from the fixtures rather than repeating the literals.
//
// It must also be an id the WITHDRAWAL list does not match (removed-models.ts).
// This was gpt-5.3-codex, which OpenAI withdrew (b58ce7480): every row in these
// fixtures was then suppressed, the table was never printed, and both tests
// failed inside the shared runAllOpenAiCodexCommand helper rather than on
// anything they meant to assert. gpt-5.4 above survives only because the
// patterns require a "-codex" suffix.
const OPENAI_CODEX_DISCOVERED_MODEL = {
  ...OPENAI_CODEX_MODEL,
  id: "gpt-6-luna",
  name: "GPT-6 Luna",
};

const mocks = vi.hoisted(() => {
  const sourceConfig = {
    agents: { defaults: { model: { primary: "openai-codex/gpt-5.4" } } },
    models: {
      providers: {
        openai: {
          apiKey: "$OPENAI_API_KEY", // pragma: allowlist secret
        },
      },
    },
  };
  const resolvedConfig = {
    agents: { defaults: { model: { primary: "openai-codex/gpt-5.4" } } },
    models: {
      providers: {
        openai: {
          apiKey: "sk-resolved-runtime-value", // pragma: allowlist secret
        },
      },
    },
  };
  return {
    sourceConfig,
    resolvedConfig,
    loadConfig: vi.fn(),
    loadModelsConfigWithSource: vi.fn(),
    ensurePlayerOneModelsJson: vi.fn(),
    shouldSuppressBuiltInModel: vi.fn(),
    ensureAuthProfileStore: vi.fn(),
    loadModelRegistry: vi.fn(),
    loadModelCatalog: vi.fn(),
    resolveConfiguredEntries: vi.fn(),
    printModelTable: vi.fn(),
    listProfilesForProvider: vi.fn(),
    resolveModelWithRegistry: vi.fn(),
  };
});

function resetMocks() {
  mocks.loadConfig.mockReturnValue({
    agents: { defaults: { model: { primary: "openai-codex/gpt-5.4" } } },
    models: { providers: {} },
  });
  mocks.loadModelsConfigWithSource.mockResolvedValue({
    sourceConfig: mocks.sourceConfig,
    resolvedConfig: mocks.resolvedConfig,
    diagnostics: [],
  });
  mocks.ensurePlayerOneModelsJson.mockResolvedValue({ agentDir: "/tmp/player-one-agent", wrote: false });
  mocks.shouldSuppressBuiltInModel.mockReturnValue(false);
  mocks.ensureAuthProfileStore.mockReturnValue({ version: 1, profiles: {}, order: {} });
  mocks.loadModelRegistry.mockResolvedValue({
    models: [],
    availableKeys: new Set(),
    registry: {
      getAll: () => [],
    },
  });
  mocks.loadModelCatalog.mockResolvedValue([]);
  mocks.resolveConfiguredEntries.mockReturnValue({
    entries: [
      {
        key: "openai-codex/gpt-5.4",
        ref: { provider: "openai-codex", model: "gpt-5.4" },
        tags: new Set(["configured"]),
        aliases: [],
      },
    ],
  });
  mocks.printModelTable.mockReset();
  mocks.listProfilesForProvider.mockReturnValue([]);
  mocks.resolveModelWithRegistry.mockReturnValue({ ...OPENAI_CODEX_MODEL });
}

function createRuntime() {
  return { log: vi.fn(), error: vi.fn() };
}

function lastPrintedRows<T>() {
  return (mocks.printModelTable.mock.calls.at(-1)?.[0] ?? []) as T[];
}

function mockDiscoveredCodexRegistry() {
  mocks.resolveConfiguredEntries.mockReturnValueOnce({ entries: [] });
  mocks.loadModelRegistry.mockResolvedValueOnce({
    models: [{ ...OPENAI_CODEX_DISCOVERED_MODEL }],
    availableKeys: new Set([`openai-codex/${OPENAI_CODEX_DISCOVERED_MODEL.id}`]),
    registry: {
      getAll: () => [{ ...OPENAI_CODEX_DISCOVERED_MODEL }],
    },
  });
}

async function runAllOpenAiCodexCommand() {
  const runtime = createRuntime();
  await modelsListCommand({ all: true, provider: "openai-codex", json: true }, runtime as never);
  expect(mocks.printModelTable).toHaveBeenCalled();
}

vi.mock("../../config/config.js", () => ({
  loadConfig: mocks.loadConfig,
  getRuntimeConfigSnapshot: vi.fn().mockReturnValue(null),
  getRuntimeConfigSourceSnapshot: vi.fn().mockReturnValue(null),
}));

vi.mock("../../agents/auth-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/auth-profiles.js")>();
  return {
    ...actual,
    ensureAuthProfileStore: mocks.ensureAuthProfileStore,
    listProfilesForProvider: mocks.listProfilesForProvider,
  };
});

// Two steps of the command load every bundled provider plugin through jiti: the
// models.json sync (it plans every provider) and the suppression hooks asked about
// each discovered row. That took 70 to 170 seconds on a busy box (measured
// 2026-09-24, CPU profile: all of it in the plugin loader), against a 120-second
// test timeout, and it fell on whichever test ran first. These cases are about the
// rows the command builds, so both steps are mocks: the persistence case checks the
// sync is given the source config, and the suppression case checks that a row the
// hooks suppress is left out. The hooks themselves are the plugins' own tests.
vi.mock("../../agents/models-config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/models-config.js")>();
  return {
    ...actual,
    ensurePlayerOneModelsJson: mocks.ensurePlayerOneModelsJson,
  };
});

vi.mock("../../agents/model-suppression.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/model-suppression.js")>();
  return {
    ...actual,
    shouldSuppressBuiltInModel: mocks.shouldSuppressBuiltInModel,
  };
});

vi.mock("../../agents/model-catalog.js", () => ({
  loadModelCatalog: mocks.loadModelCatalog,
}));

vi.mock("./list.registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./list.registry.js")>();
  return {
    ...actual,
    loadModelRegistry: mocks.loadModelRegistry,
  };
});

vi.mock("./load-config.js", () => ({
  loadModelsConfigWithSource: mocks.loadModelsConfigWithSource,
}));

vi.mock("./list.configured.js", () => ({
  resolveConfiguredEntries: mocks.resolveConfiguredEntries,
}));

vi.mock("./list.table.js", () => ({
  printModelTable: mocks.printModelTable,
}));

vi.mock("../../agents/pi-embedded-runner/model.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/pi-embedded-runner/model.js")>();
  return {
    ...actual,
    resolveModelWithRegistry: mocks.resolveModelWithRegistry,
  };
});

import { modelsListCommand } from "./list.list-command.js";

beforeEach(() => {
  vi.clearAllMocks();
  resetMocks();
});

describe("modelsListCommand forward-compat", () => {
  describe("configured rows", () => {
    it("does not mark configured codex model as missing when forward-compat can build a fallback", async () => {
      const runtime = createRuntime();

      await modelsListCommand({ json: true }, runtime as never);

      expect(mocks.printModelTable).toHaveBeenCalled();
      const rows = lastPrintedRows<{
        key: string;
        tags: string[];
        missing: boolean;
      }>();

      const codex = rows.find((row) => row.key === "openai-codex/gpt-5.4");
      expect(codex).toBeTruthy();
      expect(codex?.missing).toBe(false);
      expect(codex?.tags).not.toContain("missing");
    });

    it("passes source config to model registry loading for persistence safety", async () => {
      const runtime = createRuntime();

      await modelsListCommand({ json: true }, runtime as never);

      expect(mocks.ensurePlayerOneModelsJson).toHaveBeenCalledWith(mocks.sourceConfig);
      expect(mocks.loadModelRegistry).toHaveBeenCalledWith(mocks.resolvedConfig, {
        sourceConfig: mocks.sourceConfig,
      });
    });

    it("keeps configured local openai gpt-5.4 entries visible in --local output", async () => {
      mocks.resolveConfiguredEntries.mockReturnValueOnce({
        entries: [
          {
            key: "openai/gpt-5.4",
            ref: { provider: "openai", model: "gpt-5.4" },
            tags: new Set(["configured"]),
            aliases: [],
          },
        ],
      });
      mocks.resolveModelWithRegistry.mockReturnValueOnce({
        provider: "openai",
        id: "gpt-5.4",
        name: "GPT-5.4",
        api: "openai-responses",
        baseUrl: "http://localhost:4000/v1",
        input: ["text", "image"],
        contextWindow: 1_050_000,
        maxTokens: 128_000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      });
      const runtime = createRuntime();

      await modelsListCommand({ json: true, local: true }, runtime as never);

      expect(mocks.printModelTable).toHaveBeenCalled();
      expect(lastPrintedRows<{ key: string }>()).toEqual([
        expect.objectContaining({
          key: "openai/gpt-5.4",
        }),
      ]);
    });
  });

  describe("availability fallback", () => {
    it("marks synthetic codex gpt-5.4 rows as available when provider auth exists", async () => {
      mocks.listProfilesForProvider.mockImplementation((_: unknown, provider: string) =>
        provider === "openai-codex" ? ([{ id: "profile-1" }] as Array<Record<string, unknown>>) : [],
      );
      const runtime = createRuntime();

      await modelsListCommand({ json: true }, runtime as never);

      expect(mocks.printModelTable).toHaveBeenCalled();
      expect(lastPrintedRows<{ key: string; available: boolean }>()).toContainEqual(
        expect.objectContaining({
          key: "openai-codex/gpt-5.4",
          available: true,
        }),
      );
    });

    it("exits with an error when configured-mode listing has no model registry", async () => {
      const previousExitCode = process.exitCode;
      process.exitCode = undefined;
      mocks.loadModelRegistry.mockResolvedValueOnce({
        models: [],
        availableKeys: new Set<string>(),
        registry: undefined,
      });
      const runtime = createRuntime();
      let observedExitCode: number | undefined;

      try {
        await modelsListCommand({ json: true }, runtime as never);
        observedExitCode = process.exitCode;
      } finally {
        process.exitCode = previousExitCode;
      }

      expect(runtime.error).toHaveBeenCalledWith("Model registry unavailable.");
      expect(observedExitCode).toBe(1);
      expect(mocks.printModelTable).not.toHaveBeenCalled();
    });
  });

  describe("--all catalog supplementation", () => {
    it("includes synthetic codex gpt-5.4 in --all output when catalog supports it", async () => {
      mockDiscoveredCodexRegistry();
      mocks.loadModelCatalog.mockResolvedValueOnce([
        {
          provider: "openai-codex",
          id: OPENAI_CODEX_DISCOVERED_MODEL.id,
          name: OPENAI_CODEX_DISCOVERED_MODEL.name,
          input: ["text"],
          contextWindow: 272000,
        },
        {
          provider: "openai-codex",
          id: OPENAI_CODEX_MODEL.id,
          name: OPENAI_CODEX_MODEL.name,
          input: ["text"],
          contextWindow: 272000,
        },
      ]);
      mocks.listProfilesForProvider.mockImplementation((_: unknown, provider: string) =>
        provider === "openai-codex" ? ([{ id: "profile-1" }] as Array<Record<string, unknown>>) : [],
      );
      mocks.resolveModelWithRegistry.mockImplementation(
        ({ provider, modelId }: { provider: string; modelId: string }) => {
          if (provider !== "openai-codex") {
            return undefined;
          }
          if (modelId === OPENAI_CODEX_DISCOVERED_MODEL.id) {
            return { ...OPENAI_CODEX_DISCOVERED_MODEL };
          }
          if (modelId === OPENAI_CODEX_MODEL.id) {
            return { ...OPENAI_CODEX_MODEL };
          }
          return undefined;
        },
      );
      await runAllOpenAiCodexCommand();
      expect(lastPrintedRows<{ key: string; available: boolean }>()).toEqual([
        expect.objectContaining({
          key: `openai-codex/${OPENAI_CODEX_DISCOVERED_MODEL.id}`,
        }),
        expect.objectContaining({
          key: `openai-codex/${OPENAI_CODEX_MODEL.id}`,
          available: true,
        }),
      ]);
    });

    it("keeps discovered rows in --all output when catalog lookup is empty", async () => {
      mockDiscoveredCodexRegistry();
      mocks.loadModelCatalog.mockResolvedValueOnce([]);
      await runAllOpenAiCodexCommand();
      expect(lastPrintedRows<{ key: string }>()).toEqual([
        expect.objectContaining({
          key: `openai-codex/${OPENAI_CODEX_DISCOVERED_MODEL.id}`,
        }),
      ]);
    });

    it("leaves out the rows the suppression hooks suppress in --all output", async () => {
      // An id no provider serves any more, on two surfaces: the hooks suppress it.
      const spark = {
        id: "gpt-5.3-codex-spark",
        name: "GPT-5.3 Codex Spark",
        input: ["text", "image"],
        contextWindow: 128000,
        maxTokens: 32000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };
      const discovered = [
        { ...spark, provider: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1" },
        {
          ...spark,
          provider: "azure-openai-responses",
          api: "azure-openai-responses",
          baseUrl: "https://example.openai.azure.com/openai/v1",
        },
        { ...OPENAI_CODEX_DISCOVERED_MODEL },
      ];
      mocks.resolveConfiguredEntries.mockReturnValueOnce({ entries: [] });
      mocks.loadModelRegistry.mockResolvedValueOnce({
        models: discovered,
        availableKeys: new Set(discovered.map((model) => `${model.provider}/${model.id}`)),
        registry: {
          getAll: () => discovered.map((model) => ({ ...model })),
        },
      });
      mocks.loadModelCatalog.mockResolvedValueOnce([]);
      mocks.shouldSuppressBuiltInModel.mockImplementation(({ id }: { id?: string }) => id === spark.id);
      const runtime = createRuntime();

      await modelsListCommand({ all: true, json: true }, runtime as never);

      expect(mocks.shouldSuppressBuiltInModel).toHaveBeenCalledWith(
        expect.objectContaining({ provider: "azure-openai-responses", id: spark.id }),
      );
      expect(mocks.printModelTable).toHaveBeenCalled();
      expect(lastPrintedRows<{ key: string }>()).toEqual([
        expect.objectContaining({
          key: `openai-codex/${OPENAI_CODEX_DISCOVERED_MODEL.id}`,
        }),
      ]);
    });
  });
});
