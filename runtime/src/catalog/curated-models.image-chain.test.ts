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

  // A provider with an image row must reach the Images selector and the
  // automatic chain once connected: the codex image row makes a connected
  // ChatGPT plan image-capable, and without its rows a connected xAI account
  // was only reached through the registered-adapter fallback.
  it("leads with every provider that offers an image model, each with its first image row", () => {
    const imageRows = Object.values(CURATED)
      .flat()
      .filter((row) => row.capabilities?.image === "native");
    const firstPerProvider = new Map<string, string>();
    for (const row of imageRows.toSorted((a, b) => Number(b.recommended === true) - Number(a.recommended === true))) {
      if (!firstPerProvider.has(row.provider)) {
        firstPerProvider.set(row.provider, `${row.provider}/${row.id}`);
      }
    }
    expect(curatedImageGenerationChain().toSorted()).toEqual([...firstPerProvider.values()].toSorted());
  });

  it("keeps every image-generation row display-only: never chat-dispatched, never chat-selected", () => {
    for (const row of Object.values(CURATED)
      .flat()
      .filter((candidate) => candidate.capabilities?.image === "native")) {
      expect(row.capabilities?.chat, `${row.provider}/${row.id}`).toBe("unsupported");
      expect(row.api, `${row.provider}/${row.id}`).toBeUndefined();
    }
  });

  // The adapter advertises the catalogue's list, so action="list" and the
  // Images selector can never drift onto two different lists.
  it("keeps the xai image adapter's model list equal to the catalogue's xai image rows", () => {
    const adapter = buildXaiImageGenerationProvider();
    const catalogueIds = curatedImageModelIdsForProvider("xai");
    expect(catalogueIds.length).toBeGreaterThan(0);
    expect(adapter.models).toEqual(catalogueIds);
    expect(adapter.defaultModel).toBe(catalogueIds[0]);
  });
});
