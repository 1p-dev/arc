import { curatedEffortSpec, curatedRowsForProvider } from "player-one/plugin-sdk/curated-models";
import { describe, expect, it } from "vitest";
import { registerSingleProviderPlugin } from "../../test/helpers/extensions/plugin-registration.js";
import { realCatalogue } from "../../test/helpers/models.js";
import amazonBedrockPlugin from "./index.js";

// Amazon Bedrock is curated: its catalogue rows (amazon-bedrock.jsonc) answer
// for themselves. A Bedrock id the catalogue does not carry (an operator's own
// `[<geo>.]anthropic.<model>[-v<n>[:<m>]]` pin) still takes the default of the
// anthropic row that id names. Every row here is found by what it is.
const bedrockRows = curatedRowsForProvider("amazon-bedrock");
const anthropicRows = realCatalogue.all().filter((model) => model.provider === "anthropic");

type Captured = { options: Record<string, unknown>; payload?: Record<string, unknown> };

function wrapFor(modelId: string, thinkingLevel?: string) {
  const provider = registerSingleProviderPlugin(amazonBedrockPlugin);
  const captured: Captured[] = [];
  const wrapped = provider.wrapStreamFn?.({
    provider: "amazon-bedrock",
    modelId,
    thinkingLevel,
    streamFn: (_model: unknown, _context: unknown, options: Record<string, unknown>) => {
      const payload = {
        system: [{ text: "s" }],
        messages: [{ role: "user", content: [{ text: "q" }] }],
        inferenceConfig: { maxTokens: 100 },
      };
      (options.onPayload as ((p: unknown) => unknown) | undefined)?.(payload);
      captured.push({ options, payload });
      return options;
    },
  } as never);
  return { wrapped, captured };
}

describe("amazon-bedrock provider plugin", () => {
  it("defaults each catalogue row to its own level", () => {
    const provider = registerSingleProviderPlugin(amazonBedrockPlugin);
    expect(bedrockRows.length).toBeGreaterThan(0);
    for (const { id } of bedrockRows) {
      expect(provider.resolveDefaultThinkingLevel?.({ provider: "amazon-bedrock", modelId: id } as never), id).toBe(
        curatedEffortSpec("amazon-bedrock", id)?.default,
      );
    }
  });

  it("defaults an uncurated Anthropic id to its anthropic row's level, however Bedrock spells it", () => {
    const provider = registerSingleProviderPlugin(amazonBedrockPlugin);
    const defaultFor = (modelId: string) =>
      provider.resolveDefaultThinkingLevel?.({ provider: "amazon-bedrock", modelId } as never);
    expect(anthropicRows.length).toBeGreaterThan(0);
    for (const { id } of anthropicRows) {
      const expected = curatedEffortSpec("anthropic", id)?.default;
      expect(expected, id).toBeDefined();
      expect(defaultFor(`us.anthropic.${id}-v1:0`), id).toBe(expected);
      expect(defaultFor(`arn:aws:bedrock:us-east-1:000000000000:inference-profile/eu.anthropic.${id}-v2:0`), id).toBe(
        expected,
      );
    }
    expect(defaultFor("player-one-fixture.non-anthropic-model-v1:0")).toBeUndefined();
  });

  it("shapes a catalogue row's request from the row and pins it to its endpoint's region", () => {
    const row = bedrockRows.find((candidate) => candidate.compat?.bedrockReasoning === "reasoning-effort");
    expect(row).toBeDefined();
    const { wrapped, captured } = wrapFor(row!.id, "high");
    wrapped?.(
      {
        api: "bedrock-converse-stream",
        provider: "amazon-bedrock",
        id: row!.id,
        baseUrl: "https://bedrock-runtime.us-east-2.amazonaws.com",
      } as never,
      { messages: [] } as never,
      { apiKey: "fixture-bedrock-api-key-value" } as never, // secret-scan-ok: fake fixture
    );
    expect(captured).toHaveLength(1);
    expect((captured[0]!.options.env as Record<string, string>).AWS_REGION).toBe("us-east-2");
    expect(captured[0]!.payload?.additionalModelRequestFields).toEqual({ reasoning_effort: "high" });
    // The uncurated cache handling never touches a catalogue row.
    expect(captured[0]!.options.cacheRetention).toBeUndefined();
  });

  it("keeps the uncurated cache handling for an id the catalogue does not carry", () => {
    const { wrapped, captured } = wrapFor("player-one-fixture-non-anthropic-model");
    wrapped?.(
      {
        api: "bedrock-converse-stream",
        provider: "amazon-bedrock",
        id: "player-one-fixture-non-anthropic-model",
        baseUrl: "https://bedrock-runtime.us-west-2.amazonaws.com",
      } as never,
      { messages: [] } as never,
      { apiKey: "fixture-bedrock-api-key-value" } as never, // secret-scan-ok: fake fixture
    );
    expect(captured[0]!.options.cacheRetention).toBe("none");
    expect((captured[0]!.options.env as Record<string, string>).AWS_REGION).toBe("us-west-2");
    // pi-ai's own request is left as it built it.
    expect(captured[0]!.payload?.additionalModelRequestFields).toBeUndefined();
  });

  it("offers a Bedrock API key as its one auth method", () => {
    const provider = registerSingleProviderPlugin(amazonBedrockPlugin);
    expect(provider.auth?.map((method) => [method.id, method.kind])).toEqual([["api-key", "api_key"]]);
    expect(provider.envVars).toEqual(["AWS_BEARER_TOKEN_BEDROCK"]);
  });
});
