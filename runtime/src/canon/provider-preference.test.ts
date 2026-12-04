import { describe, expect, it } from "vitest";
import { compareServingProviders, providerOrderRank } from "./provider-preference.js";

// mai's own provider order on 2026-09-26: the ChatGPT subscription first, and the
// OpenAI API key not listed at all.
const MAI_ORDER = [
  "openai-codex",
  "anthropic",
  "xai",
  "cloud-ollama",
  "google",
  "zai",
  "player-one-dev-fake",
  "moonshot",
];
const api = { provider: "openai", subscription: false };
const chatgpt = { provider: "openai-codex", subscription: true };

describe("providerOrderRank", () => {
  it("ranks a listed provider by its place, case and padding aside", () => {
    expect(providerOrderRank("openai-codex", MAI_ORDER)).toBe(0);
    expect(providerOrderRank(" XAI ", MAI_ORDER)).toBe(2);
  });

  it("ranks every unlisted provider after the last listed one", () => {
    expect(providerOrderRank("openai", MAI_ORDER)).toBe(MAI_ORDER.length);
    expect(providerOrderRank("openai", [])).toBe(0);
  });
});

describe("compareServingProviders", () => {
  it("follows the operator's order first", () => {
    expect(compareServingProviders(chatgpt, api, MAI_ORDER)).toBeLessThan(0);
    expect(compareServingProviders(api, chatgpt, ["openai", "openai-codex"])).toBeLessThan(0);
  });

  it("puts a subscription first where the order does not separate them", () => {
    expect(compareServingProviders(chatgpt, api, [])).toBeLessThan(0);
    expect(compareServingProviders(api, chatgpt, ["anthropic"])).toBeGreaterThan(0);
    expect(compareServingProviders(api, { provider: "google", subscription: false }, [])).toBe(0);
  });
});
