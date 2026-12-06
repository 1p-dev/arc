import { describe, expect, it } from "vitest";
import { useFixtureCatalogue } from "../../test/helpers/models.js";
import { MODEL_LIST_KINDS } from "../agents/tools/models-kinds.js";
import { VOICE_CALL_PROVIDERS } from "../canon/voice-speech-models.js";
import {
  curatedProviderOffers,
  kindsServedByAccount,
  kindsServedByRouterAccount,
  PROVIDER_OFFER_KINDS,
  routerAccountCatalogueProviderId,
} from "./provider-offers.js";

// What the Accounts page shows on each provider comes from its catalogue file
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

describe("the kinds one account serves, on the real catalogue", () => {
  it("counts making images for a key whose provider has an image adapter: fal's, and a custom endpoint's", () => {
    // fal makes images only, by an adapter of its own; its catalogue rows are display-only.
    expect(kindsServedByAccount({ provider: "fal", signIn: false })).toContain("image-generation");
    // A provider the catalogue has no file for is a custom connection: chat, and the OpenAI Images adapter it may get.
    expect(kindsServedByAccount({ provider: "my-endpoint", signIn: false })).toEqual(["chat", "image-generation"]);
  });

  // Voice routing, 2026-11-16: a call's lists are an account's Live calls use, never a use of their own.
  it("never serves a call's own lists: every account answers for them as its Live calls use", () => {
    for (const provider of ["openai", "elevenlabs", "xai", "deepgram", "my-endpoint"]) {
      for (const signIn of [false, true]) {
        const served = kindsServedByAccount({ provider, signIn });
        expect(served, provider).not.toContain("call-listening");
        expect(served, provider).not.toContain("realtime");
      }
    }
  });

  it("gives a sign-in on a custom endpoint chat alone, and makes images only by ChatGPT's sign-in", () => {
    expect(kindsServedByAccount({ provider: "my-endpoint", signIn: true })).toEqual(["chat"]);
    expect(kindsServedByAccount({ provider: "openai-codex", signIn: true })).toContain("image-generation");
  });

  it("counts live-discovered chat alongside transcription for Groq, while keeping non-chat providers out of chat", () => {
    expect(curatedProviderOffers("groq")).toEqual(["chat", "transcription"]);
    expect(kindsServedByAccount({ provider: "groq", signIn: false })).toEqual(["chat", "transcription"]);
    for (const nonChat of ["deepgram", "elevenlabs", "brave", "voyage", "player-one-voice"]) {
      expect(curatedProviderOffers(nonChat), nonChat).not.toContain("chat");
      expect(kindsServedByAccount({ provider: nonChat, signIn: false }), nonChat).not.toContain("chat");
    }
  });
});

// Live calls are a pipeline: a key serves them when it serves any part of one, with or without a `realtime` block.
describe("the accounts that serve live calls, on the real catalogue", () => {
  it("counts every provider a call can be built on, ElevenLabs included, which speaks and listens in a call and has no realtime block", () => {
    for (const provider of VOICE_CALL_PROVIDERS) {
      expect(kindsServedByAccount({ provider, signIn: false }), provider).toContain("live-voice");
    }
    expect(curatedProviderOffers("elevenlabs")).not.toContain("realtime-voice");
  });

  it("counts no sign-in, and no provider a call cannot be built on", () => {
    expect(kindsServedByAccount({ provider: "openai-codex", signIn: true })).not.toContain("live-voice");
    expect(kindsServedByAccount({ provider: "openai", signIn: true })).not.toContain("live-voice");
    expect(kindsServedByAccount({ provider: "anthropic", signIn: false })).not.toContain("live-voice");
  });
});

describe("the kinds a router account serves, from its upstream service", () => {
  it("maps CLIProxyAPI account types to curated providers while leaving generic OpenAI-compatible accounts unmapped", () => {
    expect(routerAccountCatalogueProviderId("claude")).toBe("anthropic");
    expect(routerAccountCatalogueProviderId("anthropic")).toBe("anthropic");
    expect(routerAccountCatalogueProviderId("antigravity")).toBe("google");
    expect(routerAccountCatalogueProviderId("gemini")).toBe("google");
    expect(routerAccountCatalogueProviderId("codex")).toBe("openai-codex");
    expect(routerAccountCatalogueProviderId("openai")).toBe("openai");
    expect(routerAccountCatalogueProviderId("grok")).toBe("xai");
    expect(routerAccountCatalogueProviderId("kimi")).toBe("kimi-coding");
    expect(routerAccountCatalogueProviderId("openai-compatibility-mybox")).toBeUndefined();
    expect(routerAccountCatalogueProviderId(undefined)).toBeUndefined();
  });

  it("stops false image-generation on Claude and Antigravity sign-ins while matching direct Codex", () => {
    expect(kindsServedByRouterAccount({ type: "claude", signIn: true })).toEqual([
      "chat",
      "image-description",
      "pdf-reading",
    ]);
    expect(kindsServedByRouterAccount({ type: "antigravity", signIn: true })).toEqual([
      "chat",
      "image-description",
      "pdf-reading",
    ]);
    expect(kindsServedByRouterAccount({ type: "codex", signIn: true })).toEqual([
      "chat",
      "image-generation",
      "image-description",
      "pdf-reading",
    ]);
    // Direct API-key upstream accounts behind a router stay scoped to router-dispatchable kinds.
    expect(kindsServedByRouterAccount({ type: "anthropic", signIn: false })).toEqual([
      "chat",
      "image-description",
      "pdf-reading",
    ]);
    expect(kindsServedByRouterAccount({ type: "openai", signIn: false })).toEqual([
      "chat",
      "image-generation",
      "image-description",
      "pdf-reading",
    ]);
    expect(kindsServedByRouterAccount({ type: "openai-compatibility-mybox", signIn: false })).toEqual([
      "chat",
      "image-generation",
    ]);
    expect(kindsServedByRouterAccount({ type: "openai-compatibility-mybox", signIn: true })).toEqual(["chat"]);
  });
});
