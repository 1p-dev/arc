import { describe, expect, it } from "vitest";
import {
  groupModelsByFamily,
  providerAccountTypeLabel,
} from "@/components/modelProviders";

// How a provider's accounts are billed is its catalogue account block's to say
// (the gateway attaches it to every onboard.status row); the label only words
// the answer, with the family's name.
const ALWAYS = { billingNote: "Plan billing.", plan: "always" };
const OAUTH = { billingNote: "Sign-in billing.", plan: "oauth" };

describe("providerAccountTypeLabel", () => {
  it.each<[string, string, Record<string, unknown> | undefined, string]>([
    ["openai", "api_key", undefined, "OpenAI API"],
    ["openai", "api-key", undefined, "OpenAI API"],
    ["openai-codex", "oauth", ALWAYS, "ChatGPT subscription"],
    ["anthropic", "api_key", OAUTH, "Anthropic API"],
    ["anthropic", "api-key", OAUTH, "Anthropic API"],
    ["anthropic", "oauth", OAUTH, "Claude subscription"],
    ["anthropic", "token", OAUTH, "Claude subscription"],
    ["anthropic", "token", undefined, "Claude token"],
    ["xai", "api_key", OAUTH, "xAI API"],
    ["xai", "oauth", OAUTH, "xAI subscription"],
    ["kimi", "api_key", ALWAYS, "Kimi Code subscription"],
    ["kimi-code", "api_key", ALWAYS, "Kimi Code subscription"],
    ["kimi-coding", "api_key", ALWAYS, "Kimi Code subscription"],
    ["moonshot", "api_key", undefined, "Kimi API"],
  ])("labels %s credentials of type %s as %s", (provider, credentialType, catalogueAccount, expected) => {
    expect(providerAccountTypeLabel(provider, { type: credentialType, catalogueAccount })).toBe(expected);
  });

  it.each([
    ["player-one-trial", "Player One Trial · Included"],
    ["player-one-provider", "Player One · Included"],
  ])("says Included, not API, for an account of %s that comes with Player One", (provider, expected) => {
    expect(providerAccountTypeLabel(provider, { type: "api-key", accountKind: "included" })).toBe(expected);
  });

  it("falls back to the shared provider-family label when credential type is unknown", () => {
    expect(providerAccountTypeLabel("anthropic")).toBe("Claude");
  });

  it("does not call a sign-in a subscription without the catalogue saying so", () => {
    expect(providerAccountTypeLabel("anthropic", { type: "oauth" })).toBe("Claude OAuth");
  });

  it("keeps Kimi Code and Kimi API in separate picker families", () => {
    const groups = groupModelsByFamily([
      { id: "kimi-for-coding", provider: "kimi" },
      { id: "kimi-k3", provider: "moonshot" },
    ]);

    expect(groups.map((group) => group.family.label)).toEqual(["Kimi Code", "Kimi API"]);
    expect(groups.map((group) => group.models.map((model) => model.id))).toEqual([
      ["kimi-for-coding"],
      ["kimi-k3"],
    ]);
  });
});
