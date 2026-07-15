import { describe, expect, it } from "vitest";
import { providerAccountTypeLabel } from "@/components/modelProviders";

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
  ])("labels %s credentials of type %s as %s", (provider, credentialType, expected) => {
    expect(providerAccountTypeLabel(provider, credentialType)).toBe(expected);
  });

  it("falls back to the shared provider-family label when credential type is unknown", () => {
    expect(providerAccountTypeLabel("anthropic")).toBe("Claude");
  });
});
