import { describe, expect, it } from "vitest";
import { fixtureModel, realCatalogue, useFixtureCatalogue } from "../../test/helpers/models.js";
import { DEFAULT_CONTEXT_TOKENS } from "../agents/defaults.js";
import { applyModelDefaults, findIntroducedModelAliasClashes, listModelAliasClashes } from "./defaults.js";
import type { PlayerOneConfig } from "./types.js";

describe("applyModelDefaults", () => {
  function buildProxyProviderConfig(overrides?: { contextWindow?: number; maxTokens?: number }) {
    return {
      models: {
        providers: {
          myproxy: {
            baseUrl: "https://proxy.example/v1",
            api: "openai-completions",
            models: [
              {
                id: "gpt-5.2",
                name: "GPT-5.2",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: overrides?.contextWindow ?? 200_000,
                maxTokens: overrides?.maxTokens ?? 8192,
              },
            ],
          },
        },
      },
    } satisfies PlayerOneConfig;
  }

  function buildMistralProviderConfig(overrides: { modelId: string; contextWindow: number; maxTokens: number }) {
    return {
      models: {
        providers: {
          mistral: {
            baseUrl: "https://api.mistral.ai/v1",
            api: "openai-completions",
            models: [
              {
                id: overrides.modelId,
                name: "Mistral",
                reasoning: false,
                input: ["text", "image"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: overrides.contextWindow,
                maxTokens: overrides.maxTokens,
              },
            ],
          },
        },
      },
    } satisfies PlayerOneConfig;
  }

  it("labels an allowlisted row with the alias the catalogue gives it", () => {
    const aliased = realCatalogue.where("a row with an alias", (row) => row.alias !== undefined);
    const cfg = {
      agents: { defaults: { models: { [aliased.ref]: {} } } },
    } satisfies PlayerOneConfig;

    const next = applyModelDefaults(cfg);

    expect(next.agents?.defaults?.models?.[aliased.ref]?.alias).toBe(aliased.row.alias);
  });

  it("does not override existing aliases", () => {
    const aliased = realCatalogue.where("a row with an alias", (row) => row.alias !== undefined);
    const cfg = {
      agents: { defaults: { models: { [aliased.ref]: { alias: "Mine" } } } },
    } satisfies PlayerOneConfig;

    const next = applyModelDefaults(cfg);

    expect(next.agents?.defaults?.models?.[aliased.ref]?.alias).toBe("Mine");
  });

  it("respects explicit empty alias disables", () => {
    const aliased = realCatalogue.where("a row with an alias", (row) => row.alias !== undefined);
    const cfg = {
      agents: { defaults: { models: { [aliased.ref]: { alias: "" } } } },
    } satisfies PlayerOneConfig;

    const next = applyModelDefaults(cfg);

    expect(next.agents?.defaults?.models?.[aliased.ref]?.alias).toBe("");
  });

  describe("on the fixture", () => {
    useFixtureCatalogue();

    it("reads the alias from the catalogue in hand, not a table in code", () => {
      const flagship = fixtureModel("l2-flagship");
      const describer = fixtureModel("l2-describer");
      const cfg = {
        agents: {
          defaults: {
            models: { [flagship.ref]: {}, [describer.ref]: {}, "not-curated/some-model": {} },
          },
        },
      } satisfies PlayerOneConfig;

      const next = applyModelDefaults(cfg);
      const models = next.agents?.defaults?.models;

      expect(models?.[flagship.ref]?.alias).toBe("fixture-l2-top");
      // A row the catalogue gives no alias, and a key it does not curate, stay unlabelled.
      expect(models?.[describer.ref]?.alias).toBeUndefined();
      expect(models?.["not-curated/some-model"]?.alias).toBeUndefined();
    });

    it("does not give a key an alias another key already answers to", () => {
      const flagship = fixtureModel("l2-flagship");
      const describer = fixtureModel("l2-describer");
      // The operator moved the catalogue's alias to another model, in either key order.
      for (const order of [
        [flagship.ref, describer.ref],
        [describer.ref, flagship.ref],
      ]) {
        const models: Record<string, { alias?: string }> = {};
        for (const ref of order) {
          models[ref] = ref === describer.ref ? { alias: "FIXTURE-L2-TOP" } : {};
        }
        const next = applyModelDefaults({ agents: { defaults: { models } } });
        expect(next.agents?.defaults?.models?.[flagship.ref]?.alias, order.join(" then ")).toBeUndefined();
        expect(next.agents?.defaults?.models?.[describer.ref]?.alias).toBe("FIXTURE-L2-TOP");
        expect(listModelAliasClashes(next)).toEqual([]);
      }
    });
  });

  describe("alias clashes", () => {
    const cfgWith = (models: Record<string, { alias?: string }>): PlayerOneConfig => ({
      agents: { defaults: { models } },
    });

    it("lists aliases two keys answer to, ignoring case, blanks and unaliased keys", () => {
      const cfg = cfgWith({
        "a/one": { alias: "opus" },
        "a/two": { alias: " Opus " },
        "a/three": { alias: "" },
        "a/four": {},
      });
      expect(listModelAliasClashes(cfg)).toEqual([{ alias: "opus", keys: ["a/one", "a/two"] }]);
    });

    it("names a clash only when the write introduces it", () => {
      const previous = cfgWith({ "a/one": { alias: "opus" } });
      const next = cfgWith({ "a/one": { alias: "opus" }, "a/two": { alias: "opus" } });
      expect(findIntroducedModelAliasClashes({ previous, next })).toEqual([
        {
          path: "agents.defaults.models.a/two.alias",
          message:
            'alias "opus" is already used by a/one; one alias names one model (set alias to "" on the other key to move it)',
        },
      ]);
      // A clash the file already holds does not block other writes, or the repair.
      expect(findIntroducedModelAliasClashes({ previous: next, next })).toEqual([]);
      expect(
        findIntroducedModelAliasClashes({
          previous: next,
          next: cfgWith({ "a/one": { alias: "" }, "a/two": { alias: "opus" } }),
        }),
      ).toEqual([]);
    });
  });

  it("fills missing model provider defaults", () => {
    const cfg = buildProxyProviderConfig();

    const next = applyModelDefaults(cfg);
    const model = next.models?.providers?.myproxy?.models?.[0];

    expect(model?.reasoning).toBe(false);
    expect(model?.input).toEqual(["text"]);
    expect(model?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(model?.contextWindow).toBe(DEFAULT_CONTEXT_TOKENS);
    expect(model?.maxTokens).toBe(8192);
  });

  it("clamps maxTokens to contextWindow", () => {
    const cfg = buildProxyProviderConfig({ contextWindow: 32768, maxTokens: 40960 });

    const next = applyModelDefaults(cfg);
    const model = next.models?.providers?.myproxy?.models?.[0];

    expect(model?.contextWindow).toBe(32768);
    expect(model?.maxTokens).toBe(32768);
  });

  it("gives a stale mistral row whose output cap matched its window the catalogue row's output budget", () => {
    // Mistral bounds prompt plus max_tokens by the window, so a cap equal to
    // the window fails on any real prompt. The row is found by its id or by
    // any other id it answers to (a `-latest` alias).
    const { id, row } = realCatalogue.recommended("mistral");
    const window = row.contextWindow ?? 0;
    expect(row.maxTokens).toBeLessThan(window);
    for (const modelId of [id, ...(row.otherIds ?? [])]) {
      const next = applyModelDefaults(
        buildMistralProviderConfig({ modelId, contextWindow: window, maxTokens: window }),
      );
      const model = next.models?.providers?.mistral?.models?.[0];
      expect(model?.contextWindow, modelId).toBe(window);
      expect(model?.maxTokens, modelId).toBe(row.maxTokens);
    }
  });

  it("gives a stale mistral row the catalogue does not name the default output cap", () => {
    const next = applyModelDefaults(
      buildMistralProviderConfig({
        modelId: "player-one-uncatalogued-model",
        contextWindow: 262_144,
        maxTokens: 262_144,
      }),
    );
    expect(next.models?.providers?.mistral?.models?.[0]?.maxTokens).toBe(8192);
  });

  it("leaves a mistral output cap below the window alone", () => {
    const { id, row } = realCatalogue.recommended("mistral");
    const window = row.contextWindow ?? 0;
    const next = applyModelDefaults(
      buildMistralProviderConfig({ modelId: id, contextWindow: window, maxTokens: 4096 }),
    );
    expect(next.models?.providers?.mistral?.models?.[0]?.maxTokens).toBe(4096);
  });

  it("defaults anthropic provider and model api to anthropic-messages", () => {
    const cfg = {
      models: {
        providers: {
          anthropic: {
            baseUrl: "https://relay.example.com/api",
            models: [
              {
                id: "claude-opus-4-6",
                name: "Claude Opus 4.6",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 200_000,
                maxTokens: 8192,
              },
            ],
          },
        },
      },
    } satisfies PlayerOneConfig;

    const next = applyModelDefaults(cfg);
    const provider = next.models?.providers?.anthropic;
    const model = provider?.models?.[0];

    expect(provider?.api).toBe("anthropic-messages");
    expect(model?.api).toBe("anthropic-messages");
  });

  it("propagates provider api to models when model api is missing", () => {
    const cfg = buildProxyProviderConfig();

    const next = applyModelDefaults(cfg);
    const model = next.models?.providers?.myproxy?.models?.[0];
    expect(model?.api).toBe("openai-completions");
  });
});
