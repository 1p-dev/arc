import { describe, expect, it } from "vitest";
import { buildXaiImageGenerationProvider } from "../../extensions/xai/image-generation-provider.js";
import { CURATED, curatedImageGenerationChain, curatedImageModelIdsForProvider } from "./curated-models.js";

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
    const expected = providers.slice().toSorted((a, b) => groupOrder.indexOf(a) - groupOrder.indexOf(b));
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

  // The xai image adapter has been a registered built-in since 2026-06-24, but
  // the Images selector and the automatic chain only see catalogue rows tagged
  // image: "native". Without a row a connected xAI account never appeared in
  // the picker and was only reached through the registered-adapter fallback.
  it("includes xAI so a connected Grok account shows in the Images selector", () => {
    const chain = curatedImageGenerationChain();
    expect(chain).toContain("xai/grok-imagine-image-2.0");
    const xaiRows = CURATED.xai.filter((row) => row.capabilities?.image === "native");
    expect(xaiRows.map((row) => row.id)).toEqual([
      "grok-imagine-image-2.0",
      "grok-imagine-image-quality",
      "grok-imagine-image",
    ]);
    for (const row of xaiRows) {
      expect(row.capabilities?.chat).toBe("unsupported");
      expect(row.api).toBeUndefined();
      expect(row.cost).toBeUndefined();
    }
  });

  // The adapter advertises the catalogue's list, so action="list" and the
  // Images selector can never drift onto two different lists.
  it("keeps the xai image adapter's model list equal to the catalogue's xai image rows", () => {
    const adapter = buildXaiImageGenerationProvider();
    const catalogueIds = curatedImageModelIdsForProvider("xai");
    expect(catalogueIds).toEqual(["grok-imagine-image-2.0", "grok-imagine-image-quality", "grok-imagine-image"]);
    expect(adapter.models).toEqual(catalogueIds);
    expect(adapter.defaultModel).toBe(catalogueIds[0]);
  });
});
