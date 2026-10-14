import { describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../test/helpers/models.js";

// The accessor finds a provider's links exactly as curatedProviderAccount finds
// its account block: the id, then the id normalizer, never the auth fold. The
// real aliases name real providers, so this file teaches the normalizers two
// fake ones: an older spelling of the links provider, and a coding-plan id that
// only the auth fold folds into it.
vi.mock("../agents/provider-id.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/provider-id.js")>();
  return {
    ...actual,
    normalizeProviderId: (provider: string) =>
      provider.trim().toLowerCase() === "player-one-fixture-l9-legacy"
        ? "player-one-fixture-l9"
        : actual.normalizeProviderId(provider),
    normalizeProviderIdForAuth: (provider: string) =>
      provider.trim().toLowerCase() === "player-one-fixture-l9-coding"
        ? "player-one-fixture-l9"
        : actual.normalizeProviderIdForAuth(provider),
  };
});

import { curatedProviderAccount, curatedProviderLinks, curatedProviderPageLinks } from "./curated-models.js";

useFixtureCatalogue();

const links = fixtureModel("links-default").provider;

describe("a provider's links", () => {
  it("are the file's links block, found by the provider id in any case", () => {
    expect(curatedProviderLinks(`  ${links.toUpperCase()} `)).toEqual({
      models: "https://docs.player-one-fixture-l9.example/models",
      pricing: "https://docs.player-one-fixture-l9.example/pricing",
      deprecations: "https://docs.player-one-fixture-l9.example/deprecations",
      changelog: "https://docs.player-one-fixture-l9.example/changelog",
      docs: "https://docs.player-one-fixture-l9.example/api",
      status: "https://status.player-one-fixture-l9.example/",
      keys: "https://console.player-one-fixture-l9.example/keys",
      terms: "https://player-one-fixture-l9.example/terms/api",
      dataUse: "https://docs.player-one-fixture-l9.example/your-data",
      subscriptionTerms: "https://player-one-fixture-l9.example/terms/consumer",
      subscriptionDataUse: "https://player-one-fixture-l9.example/privacy/consumer",
      modelsEndpoint: { url: "https://api.player-one-fixture-l9.example/v1/models", auth: "key" },
    });
  });

  it("are found through the id normalizer, for an account stored under an older spelling", () => {
    expect(curatedProviderLinks("player-one-fixture-l9-legacy")).toEqual(curatedProviderLinks(links));
  });

  it("are never found through the auth fold, so one surface's terms never land on another", () => {
    expect(curatedProviderLinks("player-one-fixture-l9-coding")).toBeUndefined();
  });

  it("are undefined for a provider whose file declares none, and for one with no file", () => {
    expect(curatedProviderLinks(fixtureModel("api-flagship").provider)).toBeUndefined();
    expect(curatedProviderLinks("player-one-fixture-nowhere")).toBeUndefined();
  });

  it("are a copy, models endpoint included, so a caller cannot change the catalogue in hand", () => {
    const copy = curatedProviderLinks(links);
    if (copy?.modelsEndpoint) {
      copy.status = "https://elsewhere.example/";
      copy.modelsEndpoint.auth = "none";
    }
    expect(curatedProviderLinks(links)?.status).toBe("https://status.player-one-fixture-l9.example/");
    expect(curatedProviderLinks(links)?.modelsEndpoint?.auth).toBe("key");
  });

  it("leave the account block where it was: a provider with links and no account has no account", () => {
    expect(curatedProviderAccount(links)).toBeUndefined();
  });
});

describe("a provider's page links, for the operator's screens", () => {
  it("are its links without the models endpoint, which is never shown", () => {
    const { modelsEndpoint: _endpoint, ...pages } = curatedProviderLinks(links) ?? {};
    expect(curatedProviderPageLinks(links)).toEqual(pages);
    expect(curatedProviderPageLinks(links)).not.toHaveProperty("modelsEndpoint");
    expect(curatedProviderPageLinks("player-one-fixture-l9-legacy")).toEqual(pages);
  });

  it("are undefined where the provider declares none", () => {
    expect(curatedProviderPageLinks(fixtureModel("api-flagship").provider)).toBeUndefined();
    expect(curatedProviderPageLinks("player-one-fixture-l9-coding")).toBeUndefined();
  });
});
