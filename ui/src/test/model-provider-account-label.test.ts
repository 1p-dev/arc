import { describe, expect, it } from "vitest";
import {
  groupModelsByFamily,
  providerAccountTypeLabel,
} from "@/components/modelProviders";

describe("providerAccountTypeLabel", () => {
  it.each([
    ["openai", "api_key", "OpenAI API"],
    ["openai", "api-key", "OpenAI API"],
    ["openai-codex", "oauth", "ChatGPT subscription"],
    ["anthropic", "api_key", "Anthropic API"],
    ["anthropic", "api-key", "Anthropic API"],
    ["anthropic", "oauth", "Claude subscription"],
    ["xai", "api_key", "xAI API"],
    ["xai", "oauth", "xAI subscription"],
    ["kimi", "api_key", "Kimi Code subscription"],
    ["kimi-code", "api_key", "Kimi Code subscription"],
    ["kimi-coding", "api_key", "Kimi Code subscription"],
    ["moonshot", "api_key", "Kimi API"],
  ])("labels %s credentials of type %s as %s", (provider, credentialType, expected) => {
    expect(providerAccountTypeLabel(provider, credentialType)).toBe(expected);
  });

  it("falls back to the shared provider-family label when credential type is unknown", () => {
    expect(providerAccountTypeLabel("anthropic")).toBe("Claude");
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
