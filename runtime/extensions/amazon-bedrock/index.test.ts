import { describe, expect, it, vi } from "vitest";

// Bedrock is not curated: its region-prefixed ids are ones no catalogue row
// names, so its default thinking level comes from the catalogue module's family
// rules. The test decides the family answer, so it names no model: it pins that
// the hook asks that one owner, and asks it about Bedrock.
const family = vi.hoisted(() => ({ calls: [] as Array<[string, string]>, answer: "adaptive" as string | undefined }));
vi.mock("easy/plugin-sdk/curated-models", async (importOriginal) => ({
  ...(await importOriginal<typeof import("easy/plugin-sdk/curated-models")>()),
  uncuratedFamilyEffortDefault: (provider: string, id: string) => {
    family.calls.push([provider, id]);
    return family.answer;
  },
}));

import { registerSingleProviderPlugin } from "../../test/helpers/extensions/plugin-registration.js";
import amazonBedrockPlugin from "./index.js";

describe("amazon-bedrock provider plugin", () => {
  it("takes a model's default thinking level from the catalogue's family rules", () => {
    const provider = registerSingleProviderPlugin(amazonBedrockPlugin);
    const modelId = "easy-fixture-bedrock-family-model";

    family.answer = "adaptive";
    expect(provider.resolveDefaultThinkingLevel?.({ provider: "amazon-bedrock", modelId } as never)).toBe("adaptive");
    expect(family.calls).toContainEqual(["amazon-bedrock", modelId]);

    family.answer = undefined;
    expect(provider.resolveDefaultThinkingLevel?.({ provider: "amazon-bedrock", modelId } as never)).toBeUndefined();
  });

  it("disables prompt caching for non-Anthropic Bedrock models", () => {
    const provider = registerSingleProviderPlugin(amazonBedrockPlugin);
    const modelId = "easy-fixture-non-anthropic-model";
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
