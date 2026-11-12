import { describe, expect, it } from "vitest";
import { useFixtureCatalogue } from "../../test/helpers/models.js";
import { MODEL_LIST_KINDS } from "../agents/tools/models-kinds.js";
import { curatedProviderOffers, PROVIDER_OFFER_KINDS } from "./provider-offers.js";

// What the Providers page shows on each provider comes from its catalogue file
// alone (plan one-provider-connection, phase 2). The fixture's providers each
// carry a known mix of kinds.
describe("a provider offers the kinds its catalogue file lists", () => {
  useFixtureCatalogue();

  it("lists every kind block of a provider with no chat models, in the page's order", () => {
    expect(curatedProviderOffers("player-one-fixture-l6")).toEqual([
      "embedding",
      "speech",
      "transcription",
      "realtime-voice",
    ]);
  });

  it("counts image generation and decision models, but not chat, for rows graded out of chat", () => {
    expect(curatedProviderOffers("player-one-fixture-media")).toEqual(["image-generation", "judgement"]);
  });

  it("counts web search where a chat row is the provider's web-search default", () => {
    expect(curatedProviderOffers("player-one-fixture-l3")).toEqual(["chat", "web-search"]);
  });

  it("reads the id as the page sends it, in any case and with spaces", () => {
    expect(curatedProviderOffers(" Player-One-Fixture-L3 ")).toEqual(["chat", "web-search"]);
  });

  it("offers nothing for a provider the catalogue has no file for", () => {
    expect(curatedProviderOffers("my-custom-endpoint")).toEqual([]);
    expect(curatedProviderOffers("")).toEqual([]);
  });
});

describe("the kinds a provider offers", () => {
  it("are named as the models tool names its lists, so the page and the tool say a kind one way", () => {
    for (const kind of PROVIDER_OFFER_KINDS) {
      expect(MODEL_LIST_KINDS as readonly string[], kind).toContain(kind);
    }
  });
});

// One provider connection, phase 4: a search product that runs no chat model is a
// `search` block, and it is what a search provider's card says it offers.
describe("a search block offers web search", () => {
  it("lists web search for Brave, which has no chat models, and for Kimi beside its chat", () => {
    expect(curatedProviderOffers("brave")).toEqual(["web-search"]);
    expect(curatedProviderOffers("moonshot")).toEqual(expect.arrayContaining(["chat", "web-search"]));
  });
});
