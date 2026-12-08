import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it, expect } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { CURATED, curatedBareModelCandidates, curatedEffortSpec, curatedSuccessor } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { ModelRoutingConfig } from "../config/types.model-routing.js";
import {
  buildAllowedModelSet,
  buildConfiguredModelCatalog,
  inferUniqueProviderFromConfiguredModels,
  parseModelRef,
  buildModelAliasIndex,
  normalizeModelSelection,
  normalizeProviderId,
  normalizeProviderIdForAuth,
  modelKey,
  resolveAllowedModelRef,
  resolveConfiguredModelRef,
  resolveRunModelRef,
  resolveThinkingDefault,
  resolveBareModelRef,
  resolveModelRefFromString,
} from "./model-selection.js";
import { flushRouterCaches } from "./routing/router.js";
import { setRoutingDbPathForTests, writeRoutingTable } from "./routing/store.js";

/** Point the Model Router at a throwaway routing.db seeded with `table`. */
function seedRoutingStore(table: ModelRoutingConfig): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-selection-routing-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  flushRouterCaches();
  writeRoutingTable(table);
}

/**
 * An auth profile for each of `providers`: real connection state, so the router
 * keeps those providers' chain rows (it keeps only connected ones).
 */
function connectedAuth(...providers: string[]): NonNullable<PlayerOneConfig["auth"]> {
  return {
    profiles: Object.fromEntries(
      providers.map((provider) => [`${provider}:default`, { provider, mode: "api_key" as const }]),
    ),
  };
}

afterEach(() => {
  setRoutingDbPathForTests(null);
  flushRouterCaches();
});

const EXPLICIT_ALLOWLIST_CONFIG = {
  agents: {
    defaults: {
      model: { primary: "openai/gpt-5.2" },
      models: {
        // An uncurated provider: only those can extend the catalogue.
        "custom-proxy/claude-sonnet-4-6": { alias: "sonnet" },
      },
    },
  },
} as PlayerOneConfig;

const BUNDLED_ALLOWLIST_CATALOG = [
  { provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
  { provider: "openai", id: "gpt-5.2", name: "gpt-5.2" },
];

const ANTHROPIC_OPUS_CATALOG = [
  {
    provider: "anthropic",
    id: "claude-opus-4-6",
    name: "Claude Opus 4.6",
    reasoning: true,
  },
];

function resolveAnthropicOpusThinking(cfg: PlayerOneConfig) {
  return resolveThinkingDefault({
    cfg,
    provider: "anthropic",
    model: "claude-opus-4-6",
    catalog: ANTHROPIC_OPUS_CATALOG,
  });
}

/**
 * Model chains live in the routing store (Model Router); the config keeps
 * only the picker allowlist record. Seeds the store with the default chain
 * and, when agentFallbacks are given, an agent-scoped rule for "coder".
 */
function createAgentFallbackConfig(params: { primary?: string; fallbacks?: string[]; agentFallbacks?: string[] }) {
  const primary = params.primary ?? "openai/gpt-4o";
  seedRoutingStore({
    rules: params.agentFallbacks
      ? [
          {
            id: "agent-coder",
            when: [{ provider: "agent", value: "coder" }],
            use: { models: [primary, ...params.agentFallbacks] },
          },
        ]
      : undefined,
    default: { models: [primary, ...(params.fallbacks ?? [])] },
  });
  const chainProviders = [primary, ...(params.fallbacks ?? []), ...(params.agentFallbacks ?? [])].map(
    (ref) => ref.split("/")[0],
  );
  return {
    auth: connectedAuth(...new Set(chainProviders)),
    agents: {
      defaults: {
        models: {
          "openai/gpt-4o": {},
        },
      },
    },
  } as PlayerOneConfig;
}

function createProviderWithModelsConfig(provider: string, models: Array<Record<string, unknown>>) {
  return {
    models: {
      providers: {
        [provider]: {
          baseUrl: `https://${provider}.example.com`,
          models,
        },
      },
    },
  } as Partial<PlayerOneConfig>;
}

function resolveConfiguredRefForTest(cfg: Partial<PlayerOneConfig>) {
  return resolveConfiguredModelRef({ cfg: cfg as PlayerOneConfig });
}

describe("model-selection", () => {
  describe("normalizeProviderId", () => {
    it("should normalize provider names", () => {
      expect(normalizeProviderId("Anthropic")).toBe("anthropic");
      expect(normalizeProviderId("Z.ai")).toBe("zai");
      expect(normalizeProviderId("z-ai")).toBe("zai");
      expect(normalizeProviderId("OpenCode-Zen")).toBe("opencode");
      expect(normalizeProviderId("kimi-code")).toBe("kimi");
      expect(normalizeProviderId("kimi-coding")).toBe("kimi");
      expect(normalizeProviderId("bedrock")).toBe("amazon-bedrock");
      expect(normalizeProviderId("aws-bedrock")).toBe("amazon-bedrock");
      expect(normalizeProviderId("amazon-bedrock")).toBe("amazon-bedrock");
    });
  });

  describe("normalizeProviderIdForAuth", () => {
    it("maps coding-plan variants to base provider for auth lookup", () => {
      expect(normalizeProviderIdForAuth("volcengine-plan")).toBe("volcengine");
      expect(normalizeProviderIdForAuth("byteplus-plan")).toBe("byteplus");
      expect(normalizeProviderIdForAuth("openai")).toBe("openai");
    });
  });

  describe("modelKey", () => {
    it("keeps canonical OpenRouter native ids without duplicating the provider", () => {
      expect(modelKey("openrouter", "openrouter/hunter-alpha")).toBe("openrouter/hunter-alpha");
    });
  });

  describe("resolveBareModelRef", () => {
    // Every id is found by what it is: how many catalogue providers answer to
    // it. A provider counts as connected here through an auth profile.
    // "One model answers to it" is the catalogue's own reading (row ids, other
    // ids, dated snapshots, superseded keys), so the picks ask it.
    const uniqueRow = realCatalogue.where(
      "a row whose bare id names exactly one catalogue model",
      (row) => !row.id.includes("/") && curatedBareModelCandidates(row.id).length === 1,
    );
    const sharedRow = realCatalogue.where(
      "a row whose bare id several catalogue providers answer to",
      (row) => !row.id.includes("/") && new Set(curatedBareModelCandidates(row.id).map((c) => c.provider)).size > 1,
    );
    const sharedCandidates = curatedBareModelCandidates(sharedRow.id);
    const sharedProviders = sharedCandidates.map((candidate) => candidate.provider);
    const connectedTo = (...providers: string[]) =>
      ({
        auth: {
          profiles: Object.fromEntries(
            providers.map((provider) => [`${provider}:default`, { provider, mode: "api_key" }]),
          ),
        },
      }) as PlayerOneConfig;

    it("resolves a bare id one catalogue model answers to, with or without a config", () => {
      expect(resolveBareModelRef(uniqueRow.id)).toEqual({
        kind: "resolved",
        ref: { provider: uniqueRow.provider, model: uniqueRow.id },
      });
      expect(parseModelRef(uniqueRow.id)).toEqual({ provider: uniqueRow.provider, model: uniqueRow.id });
      expect(parseModelRef(uniqueRow.id, undefined, {} as PlayerOneConfig)).toEqual({
        provider: uniqueRow.provider,
        model: uniqueRow.id,
      });
    });

    it("of several catalogue models, resolves to the one whose provider is connected", () => {
      const [chosen] = sharedCandidates;
      expect(resolveBareModelRef(sharedRow.id, connectedTo(chosen.provider))).toEqual({
        kind: "resolved",
        ref: { provider: chosen.provider, model: chosen.id },
      });
    });

    it("never picks by catalogue order: none connected, or no config, is ambiguous and names each full ref", () => {
      const expected = { kind: "ambiguous", refs: sharedCandidates.map((c) => modelKey(c.provider, c.id)) };
      expect(resolveBareModelRef(sharedRow.id, {} as PlayerOneConfig)).toEqual(expected);
      expect(resolveBareModelRef(sharedRow.id)).toEqual(expected);
      expect(parseModelRef(sharedRow.id)).toBeNull();
    });

    it("of several connected, takes the one the operator's provider order puts first, either way round", () => {
      const [first, second] = sharedCandidates;
      const cfg = connectedTo(first.provider, second.provider);
      seedRoutingStore({ providerOrder: [first.provider, second.provider] });
      expect(resolveBareModelRef(sharedRow.id, cfg)).toEqual({
        kind: "resolved",
        ref: { provider: first.provider, model: first.id },
      });
      seedRoutingStore({ providerOrder: [second.provider, first.provider] });
      expect(resolveBareModelRef(sharedRow.id, cfg)).toEqual({
        kind: "resolved",
        ref: { provider: second.provider, model: second.id },
      });
    });

    it("refuses two connected candidates the provider order does not settle, naming both", () => {
      const [first, second] = sharedCandidates;
      seedRoutingStore({});
      const resolved = resolveBareModelRef(sharedRow.id, connectedTo(first.provider, second.provider));
      expect(resolved.kind).toBe("ambiguous");
      expect(resolved.kind === "ambiguous" ? resolved.refs : []).toEqual(
        expect.arrayContaining([modelKey(first.provider, first.id), modelKey(second.provider, second.id)]),
      );
    });

    it("then reads the operator's own configured model of that id, from one provider", () => {
      const cfg = { agents: { defaults: { models: { "operator-own/fixture-local-model": {} } } } } as PlayerOneConfig;
      expect(resolveBareModelRef("fixture-local-model", cfg)).toEqual({
        kind: "resolved",
        ref: { provider: "operator-own", model: "fixture-local-model" },
      });
      expect(resolveBareModelRef("fixture-local-model")).toEqual({ kind: "unknown" });
    });

    it("keeps a caller's own context provider for a bare id", () => {
      expect(parseModelRef(sharedRow.id, sharedProviders[1])).toEqual({
        provider: sharedProviders[1],
        model: sharedRow.id,
      });
    });

    it("resolves a bare id stored in config at boot when it is a unique catalogue id", () => {
      // What the router reads a stored `agents.defaults.model` or an agent's
      // model with: no default provider, the instance's config.
      const cfg = { agents: { defaults: { model: { primary: uniqueRow.id } } } } as PlayerOneConfig;
      expect(resolveModelRefFromString({ raw: uniqueRow.id, cfg })?.ref).toEqual({
        provider: uniqueRow.provider,
        model: uniqueRow.id,
      });
    });
  });

  describe("parseModelRef", () => {
    const expectParsedModelVariants = (
      variants: string[],
      defaultProvider: string,
      expected: { provider: string; model: string },
    ) => {
      for (const raw of variants) {
        expect(parseModelRef(raw, defaultProvider), raw).toEqual(expected);
      }
    };

    it.each([
      {
        name: "parses explicit provider/model refs",
        variants: ["anthropic/claude-3-5-sonnet"],
        defaultProvider: "openai",
        expected: { provider: "anthropic", model: "claude-3-5-sonnet" },
      },
      {
        name: "uses the default provider when omitted",
        variants: ["claude-3-5-sonnet"],
        defaultProvider: "anthropic",
        expected: { provider: "anthropic", model: "claude-3-5-sonnet" },
      },
      {
        name: "preserves nested model ids after the provider prefix",
        variants: ["nvidia/moonshotai/kimi-k2.5"],
        defaultProvider: "anthropic",
        expected: { provider: "nvidia", model: "moonshotai/kimi-k2.5" },
      },
      {
        name: "keeps dated anthropic model ids unchanged",
        variants: ["anthropic/claude-sonnet-4-20250514", "claude-sonnet-4-20250514"],
        defaultProvider: "anthropic",
        expected: { provider: "anthropic", model: "claude-sonnet-4-20250514" },
      },
      {
        name: "normalizes deprecated google flash preview ids",
        variants: ["google/gemini-3.1-flash-preview", "gemini-3.1-flash-preview"],
        defaultProvider: "google",
        expected: { provider: "google", model: "gemini-3-flash-preview" },
      },
      {
        name: "normalizes shut-down gemini 3.1 flash-lite preview ids",
        variants: ["google/gemini-3.1-flash-lite-preview", "gemini-3.1-flash-lite-preview"],
        defaultProvider: "google",
        expected: { provider: "google", model: "gemini-3.1-flash-lite" },
      },
      {
        name: "keeps OpenAI codex refs on the openai provider",
        variants: ["openai/gpt-5.4", "gpt-5.4"],
        defaultProvider: "openai",
        expected: { provider: "openai", model: "gpt-5.4" },
      },
      {
        name: "preserves openrouter native model prefixes",
        variants: ["openrouter/aurora-alpha"],
        defaultProvider: "openai",
        expected: { provider: "openrouter", model: "openrouter/aurora-alpha" },
      },
      {
        name: "passes through openrouter upstream provider ids",
        variants: ["openrouter/anthropic/claude-sonnet-4-5"],
        defaultProvider: "openai",
        expected: { provider: "openrouter", model: "anthropic/claude-sonnet-4-5" },
      },
      {
        name: "keeps already-prefixed Vercel Anthropic models unchanged",
        variants: ["vercel-ai-gateway/anthropic/claude-opus-4.6"],
        defaultProvider: "openai",
        expected: { provider: "vercel-ai-gateway", model: "anthropic/claude-opus-4.6" },
      },
      {
        name: "passes through non-Claude Vercel model ids unchanged",
        variants: ["vercel-ai-gateway/openai/gpt-5.2"],
        defaultProvider: "openai",
        expected: { provider: "vercel-ai-gateway", model: "openai/gpt-5.2" },
      },
      {
        name: "keeps already-suffixed codex variants unchanged",
        variants: ["openai/gpt-5.4-codex-codex"],
        defaultProvider: "anthropic",
        expected: { provider: "openai", model: "gpt-5.4-codex-codex" },
      },
      {
        name: "normalizes shut-down gemini 3.1 flash-lite preview ids for google-vertex",
        variants: ["google-vertex/gemini-3.1-flash-lite-preview", "gemini-3.1-flash-lite-preview"],
        defaultProvider: "google-vertex",
        expected: { provider: "google-vertex", model: "gemini-3.1-flash-lite" },
      },
    ])("$name", ({ variants, defaultProvider, expected }) => {
      expectParsedModelVariants(variants, defaultProvider, expected);
    });

    // The catalogue owns a model's spellings (a row's otherIds); the rows are
    // found by what they are, never by id.
    const spelled = realCatalogue.where("a row with an other id", (row) => (row.otherIds?.length ?? 0) > 0);
    const otherId = spelled.row.otherIds?.[0] ?? "";

    it("parses a row's other id, in any case, to the row id", () => {
      expectParsedModelVariants(
        [`${spelled.provider}/${otherId}`, otherId, ` ${spelled.provider} / ${otherId.toUpperCase()} `],
        spelled.provider,
        { provider: spelled.provider, model: spelled.id },
      );
    });

    it("leaves a superseded id as written, for the superseded pass to move", () => {
      const superseded = realCatalogue.superseded();
      expectParsedModelVariants([superseded.ref, superseded.id], superseded.provider, {
        provider: superseded.provider,
        model: superseded.id,
      });
    });

    // Vercel's ids carry the maker's prefix (`<maker>/<model>`), and a bare id
    // names the Vercel row or superseded id that ends with it.
    const withoutMaker = (id: string) => id.slice(id.indexOf("/") + 1);

    it("gives a bare id on the Vercel gateway the id of the Vercel row it names", () => {
      const row = realCatalogue.recommended("vercel-ai-gateway");
      const bare = withoutMaker(row.id);
      expect(bare).not.toBe(row.id);
      expectParsedModelVariants([`vercel-ai-gateway/${bare}`, `vercel-ai-gateway/${bare.toUpperCase()}`], "openai", {
        provider: "vercel-ai-gateway",
        model: row.id,
      });
    });

    it("gives a bare superseded id on the Vercel gateway its full id, for the superseded pass to move", () => {
      const superseded = realCatalogue.superseded("vercel-ai-gateway");
      const bare = withoutMaker(superseded.id);
      expect(bare).not.toBe(superseded.id);
      expectParsedModelVariants([`vercel-ai-gateway/${bare}`], "openai", {
        provider: "vercel-ai-gateway",
        model: superseded.id,
      });
    });

    it("leaves a bare id that ends no Vercel id as written", () => {
      expectParsedModelVariants(["vercel-ai-gateway/not-a-vercel-model"], "openai", {
        provider: "vercel-ai-gateway",
        model: "not-a-vercel-model",
      });
    });

    // OpenRouter's ids carry the maker's prefix the same way; a bare id that
    // ends no OpenRouter id is an OpenRouter-native model.
    it("gives a bare id on OpenRouter the id of the OpenRouter row it names", () => {
      const row = realCatalogue.recommended("openrouter");
      const bare = withoutMaker(row.id);
      expect(bare).not.toBe(row.id);
      expectParsedModelVariants([`openrouter/${bare}`, `openrouter/${bare.toUpperCase()}`], "openai", {
        provider: "openrouter",
        model: row.id,
      });
    });

    it("gives a bare id that ends no OpenRouter id the openrouter/ prefix of a native model", () => {
      expectParsedModelVariants(["openrouter/not-an-openrouter-row"], "openai", {
        provider: "openrouter",
        model: "openrouter/not-an-openrouter-row",
      });
    });

    // NVIDIA serves `nvidia/<model>`, so its recommended row's full ref is
    // `nvidia/nvidia/<model>`. A key that lost the inner prefix must still
    // dispatch the row's id, not the bare remainder.
    it("parses a provider's own prefixed id, and a key that dropped the prefix, to the row id", () => {
      const row = realCatalogue.recommended("nvidia");
      expect(row.id.startsWith(`${row.provider}/`)).toBe(true);
      expectParsedModelVariants([`${row.provider}/${row.id}`, row.id], "openai", {
        provider: row.provider,
        model: row.id,
      });
      const parsed = parseModelRef(modelKey(row.provider, row.id), "openai");
      expect(parsed).toEqual({ provider: row.provider, model: row.id });
    });

    it("round-trips a spelled ref through modelKey", () => {
      const parsed = parseModelRef(` ${otherId} `, spelled.provider);
      expect(parsed).toEqual({ provider: spelled.provider, model: spelled.id });
      expect(modelKey(parsed?.provider ?? "", parsed?.model ?? "")).toBe(spelled.ref);
    });
    it.each(["", "  ", "/", "anthropic/", "/model"])("returns null for invalid ref %j", (raw) => {
      expect(parseModelRef(raw, "anthropic")).toBeNull();
    });
  });

  describe("inferUniqueProviderFromConfiguredModels", () => {
    it("infers provider when configured model match is unique", () => {
      const cfg = {
        agents: {
          defaults: {
            models: {
              "anthropic/claude-sonnet-4-6": {},
            },
          },
        },
      } as PlayerOneConfig;

      expect(
        inferUniqueProviderFromConfiguredModels({
          cfg,
          model: "claude-sonnet-4-6",
        }),
      ).toBe("anthropic");
    });

    it("returns undefined when configured matches are ambiguous", () => {
      const cfg = {
        agents: {
          defaults: {
            models: {
              "anthropic/claude-sonnet-4-6": {},
              "minimax/claude-sonnet-4-6": {},
            },
          },
        },
      } as PlayerOneConfig;

      expect(
        inferUniqueProviderFromConfiguredModels({
          cfg,
          model: "claude-sonnet-4-6",
        }),
      ).toBeUndefined();
    });

    it("returns undefined for provider-prefixed model ids", () => {
      const cfg = {
        agents: {
          defaults: {
            models: {
              "anthropic/claude-sonnet-4-6": {},
            },
          },
        },
      } as PlayerOneConfig;

      expect(
        inferUniqueProviderFromConfiguredModels({
          cfg,
          model: "anthropic/claude-sonnet-4-6",
        }),
      ).toBeUndefined();
    });

    it("infers provider for slash-containing model id when allowlist match is unique", () => {
      const cfg = {
        agents: {
          defaults: {
            models: {
              "vercel-ai-gateway/anthropic/claude-sonnet-4-6": {},
            },
          },
        },
      } as PlayerOneConfig;

      expect(
        inferUniqueProviderFromConfiguredModels({
          cfg,
          model: "anthropic/claude-sonnet-4-6",
        }),
      ).toBe("vercel-ai-gateway");
    });
  });

  describe("buildModelAliasIndex", () => {
    it("should build alias index from config", () => {
      const cfg: Partial<PlayerOneConfig> = {
        agents: {
          defaults: {
            models: {
              "anthropic/claude-3-5-sonnet": { alias: "fast" },
              "openai/gpt-4o": { alias: "smart" },
            },
          },
        },
      };

      const index = buildModelAliasIndex({
        cfg: cfg as PlayerOneConfig,
        defaultProvider: "anthropic",
      });

      expect(index.byAlias.get("fast")?.ref).toEqual({
        provider: "anthropic",
        model: "claude-3-5-sonnet",
      });
      expect(index.byAlias.get("smart")?.ref).toEqual({ provider: "openai", model: "gpt-4o" });
      expect(index.byKey.get(modelKey("anthropic", "claude-3-5-sonnet"))).toEqual(["fast"]);
    });
  });

  describe("buildAllowedModelSet", () => {
    it("keeps catalogue models and adds explicitly configured models missing from it", () => {
      const result = buildAllowedModelSet({
        cfg: EXPLICIT_ALLOWLIST_CONFIG,
        catalog: BUNDLED_ALLOWLIST_CATALOG,
        defaultProvider: "anthropic",
      });

      expect(result.allowAny).toBe(false);
      expect(result.allowedKeys.has("custom-proxy/claude-sonnet-4-6")).toBe(true);
      expect(result.allowedCatalog).toEqual([
        ...BUNDLED_ALLOWLIST_CATALOG,
        { provider: "custom-proxy", id: "claude-sonnet-4-6", name: "claude-sonnet-4-6" },
      ]);
    });

    // The picker bug of 2026-09-23: agents.defaults.models still keyed
    // anthropic/claude-opus-5 and openai-codex/gpt-5.6-terra after the
    // catalogue dropped them, and each key came back as a stand-in row.
    it("lists a superseded key as its successor, and never the dropped row itself", () => {
      const cfg = {
        agents: {
          defaults: {
            models: {
              "anthropic/claude-opus-5": { alias: "opus" },
              "openai-codex/gpt-5.6-terra": {},
              "custom-proxy/some-model": {},
            },
          },
        },
      } as PlayerOneConfig;
      const result = buildAllowedModelSet({ cfg, catalog: BUNDLED_ALLOWLIST_CATALOG, defaultProvider: "anthropic" });
      expect(result.allowedCatalog.map((entry) => `${entry.provider}/${entry.id}`)).toEqual([
        "anthropic/claude-sonnet-4-5",
        "openai/gpt-5.2",
        `anthropic/${curatedSuccessor("anthropic", "claude-opus-5")}`,
        `openai-codex/${curatedSuccessor("openai-codex", "gpt-5.6-terra")}`,
        "custom-proxy/some-model",
      ]);
      expect(result.allowedKeys.has("anthropic/claude-opus-5")).toBe(false);
      expect(result.allowedKeys.has("openai-codex/gpt-5.6-terra")).toBe(false);
    });

    it("admits a superseded key's successor in its place", () => {
      const cfg = { agents: { defaults: { models: { "anthropic/claude-opus-5": {} } } } } as PlayerOneConfig;
      const result = buildAllowedModelSet({ cfg, catalog: [], defaultProvider: "anthropic" });
      const successor = curatedSuccessor("anthropic", "claude-opus-5");
      expect(result.allowedKeys.has(`anthropic/${successor}`)).toBe(true);
      expect(result.allowedCatalog).toEqual([
        expect.objectContaining({ provider: "anthropic", id: successor, name: expect.stringContaining("Opus") }),
      ]);
    });

    it("still admits a dated snapshot of a current curated row", () => {
      // A provider-style dated snapshot of the provider's current default row.
      const snapshot = `${realCatalogue.recommended("anthropic").ref}-20260630`;
      const cfg = { agents: { defaults: { models: { [snapshot]: {} } } } } as PlayerOneConfig;
      const result = buildAllowedModelSet({ cfg, catalog: BUNDLED_ALLOWLIST_CATALOG, defaultProvider: "anthropic" });
      expect(result.allowedKeys.has(snapshot)).toBe(true);
    });

    it("does not let per-model settings narrow the gateway catalogue", () => {
      const catalog = [
        { provider: "openai-codex", id: "gpt-6-astra", name: "GPT-6 Astra" },
        { provider: "openai-codex", id: "gpt-6-sol", name: "GPT-6 Sol" },
        { provider: "openai-codex", id: "gpt-6-luna", name: "GPT-6 Luna" },
      ];
      const cfg = {
        agents: {
          defaults: {
            models: {
              "openai-codex/gpt-6-sol": { params: { thinking: "high" } },
            },
          },
        },
      } as PlayerOneConfig;

      const result = buildAllowedModelSet({
        cfg,
        catalog,
        defaultProvider: "openai-codex",
      });

      expect(result.allowAny).toBe(false);
      expect(result.allowedCatalog).toEqual(catalog);
      expect(result.allowedKeys).toEqual(
        new Set(["openai-codex/gpt-6-astra", "openai-codex/gpt-6-sol", "openai-codex/gpt-6-luna"]),
      );
    });

    it("includes fallback models in allowed set", () => {
      const cfg = createAgentFallbackConfig({
        fallbacks: ["custom-proxy/claude-sonnet-4-6", "local-llm/gemini-3-pro", "anthropic/claude-opus-5"],
      });

      const result = buildAllowedModelSet({
        cfg,
        catalog: [],
        defaultProvider: "openai",
        defaultModel: "gpt-4o",
      });

      expect(result.allowedKeys.has("openai/gpt-4o")).toBe(true);
      expect(result.allowedKeys.has("custom-proxy/claude-sonnet-4-6")).toBe(true);
      expect(result.allowedKeys.has("local-llm/gemini-3-pro")).toBe(true);
      // A fallback naming a dropped curated row is not admitted.
      expect(result.allowedKeys.has("anthropic/claude-opus-5")).toBe(false);
      expect(result.allowAny).toBe(false);
    });

    it("handles empty fallbacks gracefully", () => {
      const cfg = createAgentFallbackConfig({});

      const result = buildAllowedModelSet({
        cfg,
        catalog: [],
        defaultProvider: "openai",
        defaultModel: "gpt-4o",
      });

      expect(result.allowedKeys.has("openai/gpt-4o")).toBe(true);
      expect(result.allowAny).toBe(false);
    });

    it("prefers per-agent fallback overrides when agentId is provided", () => {
      const cfg = createAgentFallbackConfig({
        fallbacks: ["google/gemini-3-pro"],
        agentFallbacks: ["custom-proxy/claude-sonnet-4-6"],
      });

      const result = buildAllowedModelSet({
        cfg,
        catalog: [],
        defaultProvider: "openai",
        defaultModel: "gpt-4o",
        agentId: "coder",
      });

      expect(result.allowedKeys.has("openai/gpt-4o")).toBe(true);
      expect(result.allowedKeys.has("custom-proxy/claude-sonnet-4-6")).toBe(true);
      expect(result.allowedKeys.has("google/gemini-3-pro-preview")).toBe(false);
      expect(result.allowAny).toBe(false);
    });
  });

  describe("resolveAllowedModelRef", () => {
    it("accepts explicit allowlist refs absent from bundled catalog", () => {
      const result = resolveAllowedModelRef({
        cfg: EXPLICIT_ALLOWLIST_CONFIG,
        catalog: BUNDLED_ALLOWLIST_CATALOG,
        raw: "custom-proxy/claude-sonnet-4-6",
        defaultProvider: "openai",
        defaultModel: "gpt-5.2",
      });

      expect(result).toEqual({
        key: "custom-proxy/claude-sonnet-4-6",
        ref: { provider: "custom-proxy", model: "claude-sonnet-4-6" },
      });
    });

    it("accepts catalogue refs that have no agents.defaults.models entry", () => {
      const result = resolveAllowedModelRef({
        cfg: EXPLICIT_ALLOWLIST_CONFIG,
        catalog: BUNDLED_ALLOWLIST_CATALOG,
        raw: "anthropic/claude-sonnet-4-5",
        defaultProvider: "openai",
        defaultModel: "gpt-5.2",
      });

      expect(result).toEqual({
        key: "anthropic/claude-sonnet-4-5",
        ref: { provider: "anthropic", model: "claude-sonnet-4-5" },
      });
    });

    it("still rejects unknown refs when configured model entries exist", () => {
      const result = resolveAllowedModelRef({
        cfg: EXPLICIT_ALLOWLIST_CONFIG,
        catalog: BUNDLED_ALLOWLIST_CATALOG,
        raw: "openai/not-in-catalog",
        defaultProvider: "openai",
        defaultModel: "gpt-5.2",
      });

      expect(result).toEqual({ error: "model not allowed: openai/not-in-catalog" });
    });

    it("strips trailing auth profile suffix before allowlist matching", () => {
      const cfg: PlayerOneConfig = {
        agents: {
          defaults: {
            models: {
              "openai/@cf/openai/gpt-oss-20b": {},
            },
          },
        },
      } as PlayerOneConfig;

      const result = resolveAllowedModelRef({
        cfg,
        catalog: [],
        raw: "openai/@cf/openai/gpt-oss-20b@cf:default",
        defaultProvider: "anthropic",
      });

      expect(result).toEqual({
        key: "openai/@cf/openai/gpt-oss-20b",
        ref: { provider: "openai", model: "@cf/openai/gpt-oss-20b" },
      });
    });
  });

  describe("resolveModelRefFromString", () => {
    it("should resolve from string with alias", () => {
      const index = {
        byAlias: new Map([["fast", { alias: "fast", ref: { provider: "anthropic", model: "sonnet" } }]]),
        byKey: new Map(),
      };

      const resolved = resolveModelRefFromString({
        raw: "fast",
        defaultProvider: "openai",
        aliasIndex: index,
      });

      expect(resolved?.ref).toEqual({ provider: "anthropic", model: "sonnet" });
      expect(resolved?.alias).toBe("fast");
    });

    it("should resolve direct ref if no alias match", () => {
      const resolved = resolveModelRefFromString({
        raw: "openai/gpt-4",
        defaultProvider: "anthropic",
      });
      expect(resolved?.ref).toEqual({ provider: "openai", model: "gpt-4" });
    });

    it("strips trailing profile suffix for simple model refs", () => {
      const resolved = resolveModelRefFromString({
        raw: "gpt-5@myprofile",
        defaultProvider: "openai",
      });
      expect(resolved?.ref).toEqual({ provider: "openai", model: "gpt-5" });
    });

    it("strips trailing profile suffix for provider/model refs", () => {
      const resolved = resolveModelRefFromString({
        raw: "google/gemini-flash-latest@google:bevfresh",
        defaultProvider: "anthropic",
      });
      expect(resolved?.ref).toEqual({
        provider: "google",
        model: "gemini-flash-latest",
      });
    });

    it("preserves Cloudflare @cf model segments", () => {
      const resolved = resolveModelRefFromString({
        raw: "openai/@cf/openai/gpt-oss-20b",
        defaultProvider: "anthropic",
      });
      expect(resolved?.ref).toEqual({
        provider: "openai",
        model: "@cf/openai/gpt-oss-20b",
      });
    });

    it("preserves OpenRouter @preset model segments", () => {
      const resolved = resolveModelRefFromString({
        raw: "openrouter/@preset/kimi-2-5",
        defaultProvider: "anthropic",
      });
      expect(resolved?.ref).toEqual({
        provider: "openrouter",
        model: "@preset/kimi-2-5",
      });
    });

    it("splits trailing profile suffix after OpenRouter preset paths", () => {
      const resolved = resolveModelRefFromString({
        raw: "openrouter/@preset/kimi-2-5@work",
        defaultProvider: "anthropic",
      });
      expect(resolved?.ref).toEqual({
        provider: "openrouter",
        model: "@preset/kimi-2-5",
      });
    });

    it("strips profile suffix before alias resolution", () => {
      const index = {
        byAlias: new Map([["kimi", { alias: "kimi", ref: { provider: "nvidia", model: "moonshotai/kimi-k2.5" } }]]),
        byKey: new Map(),
      };

      const resolved = resolveModelRefFromString({
        raw: "kimi@nvidia:default",
        defaultProvider: "openai",
        aliasIndex: index,
      });
      expect(resolved?.ref).toEqual({
        provider: "nvidia",
        model: "moonshotai/kimi-k2.5",
      });
      expect(resolved?.alias).toBe("kimi");
    });
  });

  describe("resolveConfiguredModelRef", () => {
    it("resolves a providerless chain entry to the one catalogue model it names", () => {
      // A bare id stored in a routing chain (as a legacy config migrated it)
      // still resolves when exactly one catalogue model answers to it.
      const unique = realCatalogue.where(
        "a row whose bare id names exactly one catalogue model",
        (row) => !row.id.includes("/") && curatedBareModelCandidates(row.id).length === 1,
      );
      seedRoutingStore({ default: { models: [unique.id] } });
      expect(resolveConfiguredModelRef({ cfg: { auth: connectedAuth(unique.provider) } })).toEqual({
        provider: unique.provider,
        model: unique.id,
      });
    });

    it("drops a providerless chain entry that names no single model, rather than guess a provider", () => {
      // The router announces the drop once, naming the entry (and each full
      // ref when several models answer to it). Compile reads a bare entry
      // through the catalogue alone, so a bare id several providers serve is
      // dropped too, whichever of them are connected.
      seedRoutingStore({ default: { models: ["bare-model-id"] } });
      expect(resolveConfiguredModelRef({ cfg: {} as PlayerOneConfig })).toBeUndefined();
      const shared = realCatalogue.where(
        "a row whose bare id several catalogue providers answer to",
        (row) => !row.id.includes("/") && new Set(curatedBareModelCandidates(row.id).map((c) => c.provider)).size > 1,
      );
      seedRoutingStore({ default: { models: [shared.id] } });
      expect(resolveConfiguredModelRef({ cfg: {} as PlayerOneConfig })).toBeUndefined();
    });

    it("answers no model when nothing is configured and no provider is connected", () => {
      // There is no default model written in code: with nothing routed and no
      // provider connected the router names none, and a turn refuses.
      const cfg: Partial<PlayerOneConfig> = {};
      expect(resolveConfiguredModelRef({ cfg: cfg as PlayerOneConfig })).toBeUndefined();
    });

    it("should prefer a safelisted configured provider when default provider is not in models.providers", () => {
      const cfg = createProviderWithModelsConfig("openai-codex", [
        {
          id: "gpt-5.4",
          name: "GPT 5.4",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128000,
          maxTokens: 4096,
        },
      ]);
      // Keyless curated providers (anthropic/openai/openai-codex) count as
      // CONNECTED through an account for the provider (router.ts
      // isConnectedConfigProvider); a bare row is a catalogue echo and is
      // skipped, and a key on the row is retired and never counts.
      cfg.auth = { profiles: { "openai-codex:default": { provider: "openai-codex", mode: "oauth" } } };
      const result = resolveConfiguredRefForTest(cfg);
      expect(result).toEqual({ provider: "openai-codex", model: "gpt-5.4" });
    });

    it("prefers safelisted providers; arbitrary providers only when nothing else exists (old tracker #37)", () => {
      // The #37 lesson, recast for the router's implicit default: a
      // non-safelisted provider (OpenRouter) must NEVER be picked over a
      // safelisted one. When it is the ONLY provider configured, its flagship
      // IS the implicit default -- the old hardcoded-anthropic answer pointed
      // at a provider with no usable credential. (On Player One installs the
      // curated injection always provides safelisted provider rows, so the
      // original leak scenario still routes safe.)
      const openrouterModel = {
        id: "anthropic/claude-sonnet-4",
        name: "Claude Sonnet 4 (via OpenRouter)",
        reasoning: false,
        input: ["text"],
        cost: { input: 0.003, output: 0.015, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200000,
        maxTokens: 8192,
      };
      // Use a current non-manualOnly Anthropic row here (manualOnly rows like
      // claude-opus-4-6 are intentionally skipped from implicit defaults and
      // covered separately in router.not-routable-models.test.ts).
      const anthropicModel = {
        id: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200000,
        maxTokens: 4096,
      };

      // Safelisted provider present alongside OpenRouter: safelist wins.
      // anthropic counts as connected through an account (keyless curated
      // providers are otherwise skipped as bare catalogue echoes, router.ts
      // isConnectedConfigProvider); openrouter is not on the keyless list, so
      // its bare row already counts.
      const both = {
        models: {
          providers: {
            openrouter: { baseUrl: "https://openrouter.example.com", models: [openrouterModel] },
            anthropic: { baseUrl: "https://anthropic.example.com", models: [anthropicModel] },
          },
        },
        auth: { profiles: { "anthropic:default": { provider: "anthropic", mode: "api_key" } } },
      } as Partial<PlayerOneConfig>;
      expect(resolveConfiguredRefForTest(both)).toEqual({
        provider: "anthropic",
        model: "claude-opus-5-5",
      });

      // OpenRouter alone: its flagship is the implicit default.
      const only = createProviderWithModelsConfig("openrouter", [openrouterModel]);
      expect(resolveConfiguredRefForTest(only)).toEqual({
        provider: "openrouter",
        model: "anthropic/claude-sonnet-4",
      });
    });
    it("should keep default provider when it is in models.providers", () => {
      const cfg = createProviderWithModelsConfig("anthropic", [
        {
          id: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          reasoning: true,
          input: ["text", "image"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 200000,
          maxTokens: 4096,
        },
      ]);
      // Connected through an account: a keyless curated row alone is not a
      // connection, and there is no platform default to fall back on.
      cfg.auth = { profiles: { "anthropic:default": { provider: "anthropic", mode: "api_key" } } };
      const result = resolveConfiguredRefForTest(cfg);
      expect(result).toEqual({ provider: "anthropic", model: "claude-opus-5-5" });
    });

    it("answers no model when no configured provider has a model", () => {
      const cfg = createProviderWithModelsConfig("empty-provider", []);
      expect(resolveConfiguredRefForTest(cfg)).toBeUndefined();
    });

    it("skips unparseable chain entries and, with nothing else routed, names no model", () => {
      // "openai/" cannot resolve to a model ref; the router skips it at
      // compile time (announced once via route.compile log), and with nothing
      // else configured and no provider connected there is no model at all.
      seedRoutingStore({ default: { models: ["openai/"] } });
      expect(resolveConfiguredModelRef({ cfg: {} as PlayerOneConfig })).toBeUndefined();
    });
  });

  describe("resolveRunModelRef", () => {
    // Fixture-shaped fake ids: this is about filling halves, not about a row.
    it("takes the model a run was handed as it is", () => {
      seedRoutingStore({ default: { models: ["routed-provider/routed-model"] } });
      expect(resolveRunModelRef({ cfg: {} as PlayerOneConfig, provider: "given", model: "given-model" })).toEqual({
        provider: "given",
        model: "given-model",
      });
    });

    it("fills a half the run left empty from the router's default", () => {
      seedRoutingStore({ default: { models: ["routed-provider/routed-model"] } });
      const cfg: PlayerOneConfig = { auth: connectedAuth("routed-provider") };
      expect(resolveRunModelRef({ cfg, provider: "  " })).toEqual({
        provider: "routed-provider",
        model: "routed-model",
      });
      expect(resolveRunModelRef({ cfg, provider: "given" })).toEqual({
        provider: "given",
        model: "routed-model",
      });
    });

    it("names no model when neither the run nor the router does", () => {
      seedRoutingStore({});
      expect(resolveRunModelRef({ cfg: {} as PlayerOneConfig })).toBeUndefined();
      expect(resolveRunModelRef({ cfg: undefined, provider: "given" })).toBeUndefined();
    });
  });

  describe("resolveThinkingDefault", () => {
    it("prefers per-model params.thinking over global thinkingDefault", () => {
      const cfg = {
        agents: {
          defaults: {
            thinkingDefault: "low",
            models: {
              "anthropic/claude-opus-4-6": {
                params: { thinking: "high" },
              },
            },
          },
        },
      } as PlayerOneConfig;

      expect(resolveAnthropicOpusThinking(cfg)).toBe("high");
    });

    it("accepts legacy duplicated OpenRouter keys for per-model thinking", () => {
      const cfg = {
        agents: {
          defaults: {
            models: {
              "openrouter/openrouter/hunter-alpha": {
                params: { thinking: "high" },
              },
            },
          },
        },
      } as PlayerOneConfig;

      expect(
        resolveThinkingDefault({
          cfg,
          provider: "openrouter",
          model: "openrouter/hunter-alpha",
        }),
      ).toBe("high");
    });

    it("accepts per-model params.thinking=adaptive", () => {
      const cfg = {
        agents: {
          defaults: {
            models: {
              "anthropic/claude-opus-4-6": {
                params: { thinking: "adaptive" },
              },
            },
          },
        },
      } as PlayerOneConfig;

      expect(resolveAnthropicOpusThinking(cfg)).toBe("adaptive");
    });

    it("defaults a superseded Anthropic model, and its Bedrock spelling, to its successor's level", () => {
      // Found by role: the id runs as its successor once the pin moves, so it
      // starts at the successor's catalogue default.
      const cfg = {} as PlayerOneConfig;
      const superseded = realCatalogue.superseded("anthropic");
      const expected = curatedEffortSpec(superseded.provider, superseded.successor.id)?.default;
      expect(expected).toBeDefined();
      expect(
        resolveThinkingDefault({
          cfg,
          provider: superseded.provider,
          model: superseded.id,
          catalog: [{ provider: superseded.provider, id: superseded.id, name: superseded.id, reasoning: true }],
        }),
      ).toBe(expected);
      const bedrockId = `us.anthropic.${superseded.id}-v1:0`;
      expect(
        resolveThinkingDefault({
          cfg,
          provider: "amazon-bedrock",
          model: bedrockId,
          catalog: [{ provider: "amazon-bedrock", id: bedrockId, name: bedrockId, reasoning: true }],
        }),
      ).toBe(expected);
    });
  });
});

describe("normalizeModelSelection", () => {
  it("returns trimmed string for string input", () => {
    expect(normalizeModelSelection("ollama/llama3.2:3b")).toBe("ollama/llama3.2:3b");
  });

  it("returns undefined for empty/whitespace string", () => {
    expect(normalizeModelSelection("")).toBeUndefined();
    expect(normalizeModelSelection("   ")).toBeUndefined();
  });

  it("extracts primary from object", () => {
    expect(normalizeModelSelection({ primary: "google/gemini-2.5-flash" })).toBe("google/gemini-2.5-flash");
  });

  it("returns undefined for object without primary", () => {
    expect(normalizeModelSelection({ fallbacks: ["a"] })).toBeUndefined();
    expect(normalizeModelSelection({})).toBeUndefined();
  });

  it("returns undefined for null/undefined/number", () => {
    expect(normalizeModelSelection(undefined)).toBeUndefined();
    expect(normalizeModelSelection(null)).toBeUndefined();
    expect(normalizeModelSelection(42)).toBeUndefined();
  });
});

describe("buildConfiguredModelCatalog curated snapshot", () => {
  const INJECTED_CURATED = [...CURATED.anthropic, ...CURATED.openai, ...CURATED.codex];

  it("supplies the curated dispatch snapshot when provider models are scrubbed (post-scrub)", () => {
    // Post-scrub the provider CONNECTION entries remain but their model rows are
    // gone -- the snapshot must still populate the configured catalogue.
    const cfg = {
      models: { providers: { anthropic: { models: [] }, openai: { models: [] } } },
    } as unknown as PlayerOneConfig;
    const catalog = buildConfiguredModelCatalog({ cfg });
    const keys = new Set(catalog.map((entry) => modelKey(entry.provider, entry.id)));
    for (const model of INJECTED_CURATED) {
      expect(keys.has(modelKey(model.provider, model.id)), `${model.provider}/${model.id}`).toBe(true);
    }
    // Conditional providers (auth-gated google, operator-added cloud-ollama) are
    // NOT merged here -- they would not be behaviour-neutral while inject runs.
    expect(catalog.some((entry) => normalizeProviderId(entry.provider) === "google")).toBe(false);
    expect(catalog.some((entry) => normalizeProviderId(entry.provider) === "cloud-ollama")).toBe(false);
  });

  it("returns empty when no providers block is configured (preserves catalogue fallthrough)", () => {
    // A totally-absent providers block must stay empty so callers fall through
    // to the full pi-ai catalogue rather than being pinned to the snapshot.
    expect(buildConfiguredModelCatalog({ cfg: {} as PlayerOneConfig })).toEqual([]);
  });

  it("lets a configured row win over the snapshot (neutral while inject runs, no duplicate)", () => {
    const curatedId = CURATED.anthropic[0].id;
    const cfg = {
      models: {
        providers: {
          anthropic: { models: [{ id: curatedId, name: "Operator Override" }] },
        },
      },
    } as unknown as PlayerOneConfig;

    const catalog = buildConfiguredModelCatalog({ cfg });
    const matches = catalog.filter((entry) => modelKey(entry.provider, entry.id) === modelKey("anthropic", curatedId));
    expect(matches).toHaveLength(1);
    expect(matches[0]?.name).toBe("Operator Override");
  });

  it("preserves custom-provider rows alongside the merged snapshot", () => {
    const cfg = {
      models: { providers: { "my-proxy": { models: [{ id: "house-model", name: "House" }] } } },
    } as unknown as PlayerOneConfig;

    const catalog = buildConfiguredModelCatalog({ cfg });
    expect(catalog.some((entry) => entry.provider === "my-proxy" && entry.id === "house-model")).toBe(true);
    const flagship = CURATED.anthropic[0];
    expect(
      catalog.some((entry) => modelKey(entry.provider, entry.id) === modelKey(flagship.provider, flagship.id)),
    ).toBe(true);
  });
});
