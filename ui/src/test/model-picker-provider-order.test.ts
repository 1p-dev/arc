import { describe, expect, it } from "vitest";
import { groupModelsByFamily } from "@/components/modelProviders";

// The model pickers' groups follow the operator's provider order, with a
// subscription above a per-token key the order leaves level. On mai the OpenAI
// API group sat above the ChatGPT subscription in a fixed order, and a pick of
// GPT-6 Sol from the first group spent the API key (2026-09-25).

const MAI_ORDER = ["openai-codex", "anthropic", "xai", "cloud-ollama", "google", "zai", "player-one-dev-fake", "moonshot"];
const models = [
  { provider: "anthropic", id: "claude-opus-5-5" },
  { provider: "openai", id: "gpt-6-sol" },
  { provider: "openai-codex", id: "gpt-6-sol" },
  { provider: "xai", id: "grok-4.7" },
];
const subscriptions = new Set(["openai-codex"]);
const isSubscriptionProvider = (provider: string) => subscriptions.has(provider);
const labels = (ranking?: Parameters<typeof groupModelsByFamily>[1]) =>
  groupModelsByFamily(models, ranking).map((group) => group.family.id);

describe("groupModelsByFamily with the operator's ranking", () => {
  it("lists mai's groups in mai's order, the unlisted API key last", () => {
    expect(labels({ providerOrder: MAI_ORDER, isSubscriptionProvider })).toEqual([
      "openai-codex",
      "anthropic",
      "xai",
      "openai",
    ]);
  });

  it("puts subscriptions above per-token keys where the order lists neither", () => {
    expect(labels({ providerOrder: ["xai"], isSubscriptionProvider })).toEqual([
      "xai",
      "openai-codex",
      "anthropic",
      "openai",
    ]);
  });

  it("keeps an API key the operator ranked above the subscription", () => {
    expect(labels({ providerOrder: ["openai", "openai-codex"], isSubscriptionProvider }).slice(0, 2)).toEqual([
      "openai",
      "openai-codex",
    ]);
  });

  it("keeps the built-in order without a ranking", () => {
    expect(labels()).toEqual(["anthropic", "openai", "openai-codex", "xai"]);
  });
});
