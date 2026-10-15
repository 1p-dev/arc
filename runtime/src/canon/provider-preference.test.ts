import { describe, expect, it } from "vitest";
import {
  compareServingProviders,
  orderSubscriptionsFirst,
  preferredSubscription,
  providerOrderRank,
} from "./provider-preference.js";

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

describe("preferredSubscription", () => {
  it("moves mai's API pin to the ChatGPT subscription", () => {
    expect(preferredSubscription(api, [chatgpt], MAI_ORDER)).toBe(chatgpt);
  });

  it("keeps an API key the operator ranked above the subscription", () => {
    expect(preferredSubscription(api, [chatgpt], ["openai", "openai-codex"])).toBeUndefined();
  });

  it("never moves a subscription, and never to another per-token key", () => {
    expect(preferredSubscription(chatgpt, [{ provider: "copilot", subscription: true }], [])).toBeUndefined();
    expect(preferredSubscription(api, [{ provider: "opencode", subscription: false }], [])).toBeUndefined();
  });

  it("of several subscriptions, picks the one the order ranks first", () => {
    const copilot = { provider: "github-copilot", subscription: true };
    expect(preferredSubscription(api, [copilot, chatgpt], MAI_ORDER)).toBe(chatgpt);
    expect(preferredSubscription(api, [chatgpt, copilot], ["github-copilot"])).toBe(copilot);
  });
});

describe("orderSubscriptionsFirst", () => {
  const key = (c: { provider: string; model: string }) => `${c.provider}/${c.model}`;
  const subscriptionFor = (c: { provider: string; model: string }) =>
    c.provider === "openai" ? { provider: "openai-codex", model: c.model } : undefined;

  it("tries the subscription before the API key, and keeps the key after it", () => {
    const walk = orderSubscriptionsFirst(
      [
        { provider: "openai", model: "gpt-6-sol" },
        { provider: "xai", model: "grok-4.7" },
      ],
      { key, subscriptionFor },
    );
    expect(walk.map(key)).toEqual(["openai-codex/gpt-6-sol", "openai/gpt-6-sol", "xai/grok-4.7"]);
  });

  it("moves a subscription already later in the walk up, once", () => {
    const walk = orderSubscriptionsFirst(
      [
        { provider: "anthropic", model: "claude-opus-5-5" },
        { provider: "openai", model: "gpt-6-sol" },
        { provider: "openai-codex", model: "gpt-6-sol" },
      ],
      { key, subscriptionFor },
    );
    expect(walk.map(key)).toEqual(["anthropic/claude-opus-5-5", "openai-codex/gpt-6-sol", "openai/gpt-6-sol"]);
  });

  it("leaves a walk with nothing to move exactly as given", () => {
    const given = [
      { provider: "openai-codex", model: "gpt-6-luna" },
      { provider: "xai", model: "grok-4.7" },
    ];
    expect(orderSubscriptionsFirst(given, { key, subscriptionFor })).toEqual(given);
  });
});
