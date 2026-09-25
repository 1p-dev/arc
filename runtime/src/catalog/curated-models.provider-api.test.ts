import type { Provider } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { KNOWN_PROVIDERS } from "../agents/providers/known-providers.js";
import { curatedProviderApi } from "./curated-models.js";
import { registerCuratedProviders } from "./register-curated-providers.js";

// curatedProviderApi is the one owner of the API a provider's models are
// served on where an instance's config names none (#867). xAI serves the same
// models on Chat Completions and Responses, and which one is the default is a
// catalogue fact: the xAI extension and the curated registry read it, and the
// static KNOWN_PROVIDERS table, which cannot read the catalogue at import,
// names none, so a connection made from it stores none either.

describe("curatedProviderApi", () => {
  it("is the provider's recommended row's api", () => {
    const recommended = realCatalogue.recommended("xai").row;
    expect(recommended.api).toBeDefined();
    expect(curatedProviderApi("xai")).toBe(recommended.api);
  });

  it("is undefined for a provider the catalogue does not hold", () => {
    expect(curatedProviderApi("not-a-catalogue-provider")).toBeUndefined();
  });

  it("is what the curated registry registers xAI on", () => {
    const configs = new Map<string, unknown>();
    registerCuratedProviders(
      {
        registerProvider(nameOrProvider: string | Provider, config?: unknown) {
          configs.set(typeof nameOrProvider === "string" ? nameOrProvider : nameOrProvider.id, config);
        },
      },
      { registerXai: true },
    );
    expect((configs.get("xai") as { api?: string } | undefined)?.api).toBe(curatedProviderApi("xai"));
  });

  it("is not copied into the static KNOWN_PROVIDERS table, so connecting xAI pins no API", () => {
    expect(KNOWN_PROVIDERS.xai).toBeDefined();
    expect(KNOWN_PROVIDERS.xai).not.toHaveProperty("api");
  });
});
