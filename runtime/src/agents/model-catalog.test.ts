import { describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { CURATED, curatedModelGrades, recommendedModelForProvider, toModelEntry } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resetLogger, setLoggerOverride } from "../logging/logger.js";
import type { ModelCatalogEntry } from "./model-catalog.js";
import {
  __setModelCatalogAugmentForTest,
  __setModelCatalogImportForTest,
  loadModelCatalog,
  mergeConfiguredOptInProviderModels,
} from "./model-catalog.js";
import {
  installModelCatalogTestHooks,
  mockCatalogImportFailThenRecover,
  type PiSdkModule,
} from "./model-catalog.test-harness.js";

// These mocks MUST be registered here (vitest hoists vi.mock above this
// file's imports) -- model-catalog.ts imports these modules statically, so a
// vi.mock inside the imported test-harness module registers too late.
//
// Suppression + catalogue augmentation are hermetically stubbed out: the real
// hooks live in provider plugins, and resolving them triggers bundled
// extension discovery (a synchronous jiti compile that takes minutes on a
// cold checkout and blocks even the test timeout). Catalogue curation is
// plugin-owned (player-one plugin); this file only tests the
// merge/normalisation logic in model-catalog.ts itself.
vi.mock("./models-config.js", () => ({
  ensurePlayerOneModelsJson: vi.fn().mockResolvedValue({ agentDir: "/tmp", wrote: false }),
}));

vi.mock("./agent-paths.js", () => ({
  resolvePlayerOneCodingAgentDir: () => "/tmp/player-one",
}));

vi.mock("./model-suppression.runtime.js", () => ({
  shouldSuppressBuiltInModel: () => false,
}));

vi.mock("../plugins/provider-runtime.runtime.js", () => ({
  augmentModelCatalogWithProviderPlugins: async () => [],
}));

function mockPiDiscoveryModels(models: unknown[]) {
  // loadModelCatalog now builds via discoverModels (the dispatch path), so the
  // stub exposes that instead of the bare ModelRegistry constructor.
  __setModelCatalogImportForTest(
    async () =>
      ({
        discoverAuthStorage: () => ({}),
        AuthStorage: class {},
        discoverModels: () => ({ getAll: () => models }),
      }) as unknown as PiSdkModule,
  );
}

function mockSingleOpenAiCatalogModel() {
  mockPiDiscoveryModels([{ id: "gpt-4.1", provider: "openai", name: "GPT-4.1" }]);
}

// Timeout note: on a cold Windows checkout the FIRST test in this process
// pays a one-off multi-minute cost (first touch of the heavy provider-runtime
// module graph; observed ~330-390s, blocking enough that the default 120s
// timeout cannot fire on time). Every boundary this file exercises is mocked
// (see the vi.mock block above) and all assertions pass once warm, so the
// raised ceiling only absorbs that environmental cold start -- it is not a
// licence for slow tests.
describe("loadModelCatalog", { timeout: 600_000 }, () => {
  installModelCatalogTestHooks();

  it("retries after import failure without poisoning the cache", async () => {
    setLoggerOverride({ level: "silent", consoleLevel: "warn" });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const getCallCount = mockCatalogImportFailThenRecover();

      const cfg = {} as PlayerOneConfig;
      const first = await loadModelCatalog({ config: cfg });
      expect(first).toEqual([]);

      const second = await loadModelCatalog({ config: cfg });
      expect(second).toMatchObject([{ id: "gpt-4.1", name: "GPT-4.1", provider: "openai" }]);
      // Every catalog entry carries an effort surface (derived for uncurated ids).
      expect(second[0]?.effort).toEqual({ levels: ["off"], native: "off", default: "off" });
      expect(getCallCount()).toBe(2);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      setLoggerOverride(null);
      resetLogger();
    }
  });

  it("returns partial results on discovery errors", async () => {
    setLoggerOverride({ level: "silent", consoleLevel: "warn" });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      __setModelCatalogImportForTest(
        async () =>
          ({
            discoverAuthStorage: () => ({}),
            AuthStorage: class {},
            discoverModels: () => ({
              getAll: () => [
                { id: "gpt-4.1", name: "GPT-4.1", provider: "openai" },
                {
                  get id() {
                    throw new Error("boom");
                  },
                  provider: "openai",
                  name: "bad",
                },
              ],
            }),
          }) as unknown as PiSdkModule,
      );

      const result = await loadModelCatalog({ config: {} as PlayerOneConfig });
      expect(result).toEqual([{ id: "gpt-4.1", name: "GPT-4.1", provider: "openai" }]);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      setLoggerOverride(null);
      resetLogger();
    }
  });

  // NOTE: catalogue curation -- curated model lists, withdrawn-model
  // suppression (e.g. the retired gpt-5.x-codex variants), and forward-compat
  // entries -- is owned by the player-one plugin (inject-curated-models +
  // the player-one-models extension), not by this module. The old tests asserting
  // bundled-extension augmentation were removed when those hooks moved out.

  it("overlays curated config fields onto models that also exist in the discovery registry", async () => {
    // Cheap-row case: pi's bundled registry knows the id (no curated metadata),
    // and the curated injector writes a config row for the SAME id carrying
    // capabilities + display metadata. The discovered entry keeps the slot,
    // but the curated fields must survive onto it.
    // The row is found by what it is (an anthropic row graded native for plain chat that is not the provider's
    // recommended row), never by id. The test reads only its display fields and price, not its grades.
    const cheap = realCatalogue.where(
      "an anthropic row graded native for plain chat that is not the recommended row, with a tagline and a release date",
      (row) =>
        row.provider === "anthropic" &&
        row.recommended !== true &&
        row.capabilities?.chat === "native" &&
        row.tagline !== undefined &&
        row.releasedAt !== undefined,
    ).row;
    mockPiDiscoveryModels([
      {
        id: cheap.id,
        provider: "anthropic",
        name: cheap.name,
        reasoning: true,
        contextWindow: 200000,
        input: ["text", "image"],
      },
    ]);

    const result = await loadModelCatalog({
      config: {
        models: {
          providers: {
            anthropic: {
              baseUrl: "https://api.anthropic.com",
              api: "anthropic-messages",
              models: [
                {
                  id: cheap.id,
                  name: cheap.name,
                  capabilities: { reasoning: "limited", chat: "native" },
                  tagline: cheap.tagline,
                  description: "Cheap and fast for plain chat.",
                  releasedAt: cheap.releasedAt,
                  // applyModelDefaults synthesises this when cost is omitted;
                  // it must not replace the curated real price.
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                },
              ],
            },
          },
        },
      } as unknown as PlayerOneConfig,
    });

    const haiku = result.filter((m) => m.provider === "anthropic" && m.id === cheap.id);
    expect(haiku).toHaveLength(1);
    expect(haiku[0]?.capabilities).toEqual({ reasoning: "limited", chat: "native" });
    expect(haiku[0]?.tagline).toBe(cheap.tagline);
    expect(haiku[0]?.releasedAt).toBe(cheap.releasedAt);
    const curatedHaiku = CURATED.anthropic.find((model) => model.id === cheap.id);
    expect(haiku[0]?.api).toBe(curatedHaiku?.api);
    expect(haiku[0]?.cost).toEqual(curatedHaiku?.cost);
  });

  it("overlays curated supplemental fields onto live-discovered duplicates and adds new rows", async () => {
    // Gemini case: Google's models arrive via live discovery (bare rows), and
    // the player-one-models augment supplies the SAME ids enriched with agentic
    // grades + display metadata. The duplicate must enrich the discovered row
    // (not be dropped), while genuinely new curated ids still append.
    mockPiDiscoveryModels([
      {
        id: "gemini-3.1-pro-preview",
        provider: "google",
        name: "gemini-3.1-pro-preview",
        reasoning: true,
        contextWindow: 1_000_000,
        input: ["text", "image"],
      },
    ]);
    const curatedSupplemental: ModelCatalogEntry[] = [
      {
        id: "gemini-3.1-pro-preview",
        provider: "google",
        name: "Gemini 3.1 Pro",
        capabilities: { agentic: "native" },
        tagline: "Google's most advanced reasoning model",
        recommended: true,
      },
      {
        id: "gemini-3-flash-preview",
        provider: "google",
        name: "Gemini 3 Flash",
        capabilities: { agentic: "limited", chat: "native" },
      },
    ];
    __setModelCatalogAugmentForTest(async () => curatedSupplemental);
    try {
      const result = await loadModelCatalog({ config: {} as PlayerOneConfig });

      const pro = result.filter((m) => m.provider === "google" && m.id === "gemini-3.1-pro-preview");
      expect(pro).toHaveLength(1);
      expect(pro[0]?.name).toBe("Gemini 3.1 Pro");
      expect(pro[0]?.capabilities).toEqual({ agentic: "native" });
      expect(pro[0]?.recommended).toBe(true);
      // Discovery's real context window survives the overlay.
      expect(pro[0]?.contextWindow).toBe(1_000_000);

      const flash = result.find((m) => m.provider === "google" && m.id === "gemini-3-flash-preview");
      expect(flash?.capabilities).toEqual({ agentic: "limited", chat: "native" });
    } finally {
      __setModelCatalogAugmentForTest();
    }
  });

  it("overlays curated catalogue metadata onto a registry row with no config row or augment hook", async () => {
    // The keystone: display reads the SAME discoverModels registry as dispatch,
    // which registers curated providers as bare dispatch rows (no tagline /
    // capability grades). Those must be enriched from the curated catalogue
    // here -- the job the player-one-models augment hook used to do. augment is mocked
    // to [] (top-of-file vi.mock) and there is NO config row, so a pass proves
    // the curated-catalogue overlay alone carries the picker metadata.
    // The subject is DERIVED, never pinned. This asserted `recommended: true`
    // against a hardcoded glm-5.2 and broke the moment GLM-5.3 took the zai
    // flagship (00e694ae0) -- a routine promotion should not land here.
    const flagshipId = recommendedModelForProvider("zai")!;
    const curated = CURATED.zai.find((model) => model.id === flagshipId)!;
    mockPiDiscoveryModels([{ id: flagshipId, provider: "zai", name: flagshipId }]);

    const result = await loadModelCatalog({ config: {} as PlayerOneConfig });

    const flagship = result.find((m) => m.provider === "zai" && m.id === flagshipId);
    expect(flagship).toBeTruthy();
    // Bare registry name replaced by the curated display name.
    expect(flagship?.name).toBe(curated.name);
    expect(flagship?.api).toBe("openai-completions");
    expect(flagship?.tagline).toBe(curated.tagline);
    // True by definition for the flagship, and the mark that proves the overlay
    // ran at all: the bare registry row carries no `recommended`.
    expect(flagship?.recommended).toBe(true);
    expect(flagship?.cost).toEqual(curated.cost);
    // The declared grades must survive the overlay. The projected set also
    // carries derived defaults (agentic), so match rather than pin the whole
    // object.
    expect(flagship?.capabilities).toMatchObject(curated.capabilities ?? {});
    // Both groups of grades reach the picker and the info card, without the
    // pick's own inputs (powerOff, onPlan).
    const grades = curatedModelGrades("zai", flagshipId);
    expect(grades?.provider).toBeTruthy();
    const { powerOff: _powerOff, onPlan: _onPlan, ...shown } = grades?.provider ?? { power: 0, speed: 0 };
    expect(flagship?.grades?.provider).toEqual(shown);
    expect(flagship?.grades?.global).toEqual(grades?.global ?? undefined);
  });

  it("carries every curated row's output limit, knowledge cutoff, retirement date and docs link", async () => {
    // The picker's details card reads these four off models.list and
    // models.get ("N out", "Knows up to", "Retires", "Learn more"). Every
    // curated row goes in as a bare registry row, so a pass proves the overlay
    // carries each field for the whole catalogue, whatever it holds today.
    const rows = Object.values(CURATED).flat();
    expect(rows.some((row) => typeof row.maxTokens === "number")).toBe(true);
    expect(rows.some((row) => typeof row.knowledgeCutoff === "string")).toBe(true);
    expect(rows.some((row) => typeof row.docs === "string")).toBe(true);
    // Discovery fills an unknown output limit with a default (8192); the bare
    // rows carry a different number so a registry value leaking through shows.
    mockPiDiscoveryModels([
      ...rows.map((row) => ({ id: row.id, provider: row.provider, name: row.id, maxTokens: 1 })),
      { id: "uncurated-model", provider: "custom-endpoint", name: "Uncurated", maxTokens: 8192 },
    ]);

    const result = await loadModelCatalog({ config: {} as PlayerOneConfig });

    const fields = (
      entry: { maxTokens?: number; knowledgeCutoff?: string; retiresOn?: string; docs?: string } | undefined,
    ) => ({
      maxTokens: entry?.maxTokens,
      knowledgeCutoff: entry?.knowledgeCutoff,
      retiresOn: entry?.retiresOn,
      docs: entry?.docs,
    });
    const shown = rows.map((row) => ({
      ref: `${row.provider}/${row.id}`,
      ...fields(result.find((m) => m.provider === row.provider && m.id === row.id)),
    }));
    expect(shown).toEqual(rows.map((row) => ({ ref: `${row.provider}/${row.id}`, ...fields(row) })));
    // A row the catalogue does not know shows no output limit, not the default.
    const uncurated = result.find((m) => m.provider === "custom-endpoint" && m.id === "uncurated-model");
    expect(uncurated).toBeTruthy();
    expect(fields(uncurated)).toEqual(fields(undefined));
    // The projection maps each field even when no current row has one (a
    // retirement date is rare): a row given one keeps it.
    const [first] = rows;
    expect(
      fields(
        toModelEntry({ ...first, retiresOn: "2099-01-31", knowledgeCutoff: "2099-01", docs: "https://example.com/m" }),
      ),
    ).toMatchObject({ retiresOn: "2099-01-31", knowledgeCutoff: "2099-01", docs: "https://example.com/m" });
  });

  it("surfaces capabilities and display metadata from configured provider models", async () => {
    mockSingleOpenAiCatalogModel();

    const result = await loadModelCatalog({
      config: {
        models: {
          providers: {
            kilocode: {
              baseUrl: "https://api.kilo.ai/api/gateway/",
              api: "openai-completions",
              models: [
                {
                  id: "google/gemini-3-pro-preview",
                  name: "Gemini 3 Pro Preview",
                  capabilities: {
                    chat: "native",
                    reasoning: "limited",
                    coding: "very-good", // invalid grade -- must be dropped
                  },
                  releasedAt: "2025-11-18",
                  tagline: "Gemini 3 flagship reasoning model",
                  description: "  Strong multimodal reasoning with a 1M-token context.  ",
                },
              ],
            },
          },
        },
      } as unknown as PlayerOneConfig,
    });

    const entry = result.find((m) => m.id === "google/gemini-3-pro-preview");
    expect(entry?.capabilities).toEqual({ chat: "native", reasoning: "limited" });
    expect(entry?.releasedAt).toBe("2025-11-18");
    expect(entry?.tagline).toBe("Gemini 3 flagship reasoning model");
    expect(entry?.description).toBe("Strong multimodal reasoning with a 1M-token context.");
  });

  it("merges configured models for opted-in non-pi-native providers", async () => {
    mockSingleOpenAiCatalogModel();

    const result = await loadModelCatalog({
      config: {
        models: {
          providers: {
            kilocode: {
              baseUrl: "https://api.kilo.ai/api/gateway/",
              api: "openai-completions",
              models: [
                {
                  id: "google/gemini-3-pro-preview",
                  name: "Gemini 3 Pro Preview",
                  input: ["text", "image"],
                  reasoning: true,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 1048576,
                  maxTokens: 65536,
                },
              ],
            },
          },
        },
      } as PlayerOneConfig,
    });

    expect(result).toContainEqual(
      expect.objectContaining({
        provider: "kilocode",
        id: "google/gemini-3-pro-preview",
        name: "Gemini 3 Pro Preview",
        api: "openai-completions",
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }),
    );
  });

  // NOTE: the old "not opted in" allowlist gate was replaced by provider-plugin
  // suppression (G1 fork patch 2026-06-04, see mergeConfiguredOptInProviderModels):
  // every configured model merges unless a plugin hook suppresses it. The
  // suppression behaviour is covered by the cloud-ollama curation tests below.

  it("does not duplicate opted-in configured models already present in ModelRegistry", async () => {
    mockPiDiscoveryModels([
      {
        id: "kilo/auto",
        provider: "kilocode",
        name: "Kilo Auto",
      },
    ]);

    const result = await loadModelCatalog({
      config: {
        models: {
          providers: {
            kilocode: {
              baseUrl: "https://api.kilo.ai/api/gateway/",
              api: "openai-completions",
              models: [
                {
                  id: "kilo/auto",
                  name: "Configured Kilo Auto",
                  reasoning: true,
                  input: ["text", "image"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 1000000,
                  maxTokens: 128000,
                },
              ],
            },
          },
        },
      } as PlayerOneConfig,
    });

    const matches = result.filter((entry) => entry.provider === "kilocode" && entry.id === "kilo/auto");
    expect(matches).toHaveLength(1);
    expect(matches[0]?.name).toBe("Kilo Auto");
  });

  it("suppresses config opt-in models a provider hook rejects (cloud-ollama curation)", () => {
    // The fork now runs config opt-in models through suppressBuiltInModel so a
    // provider plugin (player-one-models) can prune them. Without a hook, everything
    // merges as before; with one, rejected ids are dropped.
    const models: ModelCatalogEntry[] = [];
    const config = {
      models: {
        providers: {
          "cloud-ollama": {
            baseUrl: "https://ollama.com",
            api: "openai-completions",
            models: [
              { id: "deepseek-v4-pro", name: "deepseek-v4-pro", contextWindow: 200000 },
              { id: "tiny-old-model", name: "tiny-old-model", contextWindow: 200000 },
            ],
          },
        },
      },
    } as unknown as PlayerOneConfig;

    mergeConfiguredOptInProviderModels({
      config,
      models,
      shouldSuppress: ({ provider, id }) => provider === "cloud-ollama" && id === "tiny-old-model",
    });

    expect(models.map((m) => m.id)).toEqual(["deepseek-v4-pro"]);
  });

  it("merges every config opt-in model when no suppression hook is supplied", () => {
    const models: ModelCatalogEntry[] = [];
    const config = {
      models: {
        providers: {
          "cloud-ollama": {
            baseUrl: "https://ollama.com",
            api: "openai-completions",
            models: [
              { id: "a", name: "a" },
              { id: "b", name: "b" },
            ],
          },
        },
      },
    } as unknown as PlayerOneConfig;

    mergeConfiguredOptInProviderModels({ config, models });

    expect(models.map((m) => m.id).toSorted()).toEqual(["a", "b"]);
  });

  it("preserves manualOnly on configured opt-in rows from explicit flags and curated manualOnly rows", () => {
    const models: ModelCatalogEntry[] = [];
    const config = {
      models: {
        providers: {
          openai: {
            baseUrl: "https://api.openai.com/v1",
            api: "openai-responses",
            models: [
              { id: "gpt-6.3-astra", name: "GPT-6.3 Astra" },
              { id: "gpt-6.2-astra", name: "GPT-6.2 Astra" },
            ],
          },
          anthropic: {
            baseUrl: "https://api.anthropic.com",
            api: "anthropic-messages",
            // Opus 4.6 was manual-only until catalogue revision 236 retired it: a configured pin no longer marks it.
            models: [{ id: "claude-opus-4-6", name: "Claude Opus 4.6" }],
          },
          custom: {
            baseUrl: "https://custom.example/v1",
            api: "openai-completions",
            models: [{ id: "custom-manual", name: "Custom Manual", manualOnly: true }],
          },
        },
      },
    } as unknown as PlayerOneConfig;

    mergeConfiguredOptInProviderModels({ config, models });

    expect(models.find((m) => m.provider === "openai" && m.id === "gpt-6.3-astra")?.manualOnly).toBe(true);
    expect(models.find((m) => m.provider === "openai" && m.id === "gpt-6.2-astra")?.manualOnly).toBeUndefined();
    expect(models.find((m) => m.provider === "anthropic" && m.id === "claude-opus-4-6")?.manualOnly).toBeUndefined();
    expect(models.find((m) => m.provider === "custom" && m.id === "custom-manual")?.manualOnly).toBe(true);
  });
});
