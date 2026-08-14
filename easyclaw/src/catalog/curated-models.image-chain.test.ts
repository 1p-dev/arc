import { describe, expect, it } from "vitest";
import { CURATED, curatedImageGenerationChain } from "./curated-models.js";

describe("curatedImageGenerationChain", () => {
  it("yields one image-capable model per provider, in catalogue group order", () => {
    const chain = curatedImageGenerationChain();
    expect(chain.length).toBeGreaterThan(0);

    const providers = chain.map((ref) => ref.slice(0, ref.indexOf("/")));
    expect(new Set(providers).size).toBe(providers.length);

    // Order is the catalogue's decision. Assert it FOLLOWS the CURATED group
    // order rather than pinning provider names, so refreshing the catalogue
    // moves image priority without touching this test or the runtime.
    const groupOrder = Object.values(CURATED)
      .map((rows) => rows[0]?.provider)
      .filter((provider): provider is string => Boolean(provider));
    const expected = providers
      .slice()
      .sort((a, b) => groupOrder.indexOf(a) - groupOrder.indexOf(b));
    expect(providers).toEqual(expected);
  });

  it("only surfaces rows graded image: native", () => {
    const byRef = new Map(
      Object.values(CURATED)
        .flat()
        .map((model) => [`${model.provider}/${model.id}`, model]),
    );
    for (const ref of curatedImageGenerationChain()) {
      expect(byRef.get(ref)?.capabilities?.image).toBe("native");
    }
  });

  it("includes the ChatGPT-subscription image model so a connected plan can generate", () => {
    expect(curatedImageGenerationChain()).toContain("openai-codex/gpt-image-2");
  });
});
