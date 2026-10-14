import { curatedEffortSpec } from "player-one/plugin-sdk/curated-models";
import { describe, expect, it } from "vitest";
import { registerSingleProviderPlugin } from "../../test/helpers/extensions/plugin-registration.js";
import { realCatalogue } from "../../test/helpers/models.js";
import amazonBedrockPlugin from "./index.js";

// Bedrock is not curated: it names Anthropic's models its own way
// (`[<region>.]anthropic.<model>[-v<n>[:<m>]]`), and a model's default thinking
// level is the anthropic catalogue row's default for the model that id names.
// Every row here is found by what it is.
const anthropicRows = realCatalogue.all().filter((model) => model.provider === "anthropic");

describe("amazon-bedrock provider plugin", () => {
  it("defaults each current Anthropic model to its catalogue row's level, however Bedrock spells it", () => {
    const provider = registerSingleProviderPlugin(amazonBedrockPlugin);
    const defaultFor = (modelId: string) =>
      provider.resolveDefaultThinkingLevel?.({ provider: "amazon-bedrock", modelId } as never);
    expect(anthropicRows.length).toBeGreaterThan(0);
    for (const { id } of anthropicRows) {
      const expected = curatedEffortSpec("anthropic", id)?.default;
      expect(expected, id).toBeDefined();
      expect(defaultFor(`anthropic.${id}-v1:0`), id).toBe(expected);
      expect(defaultFor(`us.anthropic.${id}-v1:0`), id).toBe(expected);
      expect(defaultFor(`global.anthropic.${id}-20260101-v1:0`), id).toBe(expected);
      expect(defaultFor(`arn:aws:bedrock:us-east-1:000000000000:inference-profile/eu.anthropic.${id}-v2:0`), id).toBe(
        expected,
      );
    }
  });

  it("defaults a superseded Anthropic model to the row that replaced it", () => {
    const provider = registerSingleProviderPlugin(amazonBedrockPlugin);
    const superseded = realCatalogue.superseded("anthropic");
    expect(
      provider.resolveDefaultThinkingLevel?.({
        provider: "amazon-bedrock",
        modelId: `us.anthropic.${superseded.id}-v1:0`,
      } as never),
    ).toBe(curatedEffortSpec("anthropic", superseded.successor.id)?.default);
  });

  it("has no default for a model the anthropic catalogue does not name", () => {
    const provider = registerSingleProviderPlugin(amazonBedrockPlugin);
    expect(
      provider.resolveDefaultThinkingLevel?.({
        provider: "amazon-bedrock",
        modelId: "player-one-fixture.non-anthropic-model-v1:0",
      } as never),
    ).toBeUndefined();
  });

  it("disables prompt caching for non-Anthropic Bedrock models", () => {
    const provider = registerSingleProviderPlugin(amazonBedrockPlugin);
    const modelId = "player-one-fixture-non-anthropic-model";
    const wrapped = provider.wrapStreamFn?.({
      provider: "amazon-bedrock",
      modelId,
      streamFn: (_model: unknown, _context: unknown, options: Record<string, unknown>) => options,
    } as never);

    expect(
      wrapped?.(
        {
          api: "openai-completions",
          provider: "amazon-bedrock",
          id: modelId,
        } as never,
        { messages: [] } as never,
        {},
      ),
    ).toMatchObject({
      cacheRetention: "none",
    });
  });
});
