import { describe, expect, it } from "vitest";
import {
  curatedProviderAccount,
  curatedProviderIds,
  curatedProviderPageLinks,
  curatedRowsForProvider,
  isCuratedProvider,
  recommendedModelForProvider,
} from "./curated-models.js";
import { curatedProviderOffers, curatedProviderRoutingKinds } from "./provider-offers.js";

describe("the catalogue's agent-use defaults (A-1127-11)", () => {
  it("the bundled catalogue carries the defaults and Kimi's note", () => {
    expect(curatedProviderAccount("kimi")).toMatchObject({
      agentUseDefault: "off",
      agentUseNote:
        "Kimi's plan is for your own interactive use. If your agents hand it work, Kimi may limit or close access on this account.",
    });
    for (const provider of ["anthropic", "openai-codex", "xai", "github-copilot"]) {
      expect(curatedProviderAccount(provider)?.agentUseDefault).toBe("on");
      expect(curatedProviderAccount(provider)?.agentUseNote).toBeUndefined();
    }
  });

  it("carries Google Antigravity's default, note and links, in a file that offers nothing and comes last", () => {
    expect(curatedProviderAccount("google-antigravity")).toMatchObject({
      termsNote: expect.stringContaining("Google's Antigravity terms"),
      agentUseDefault: "off",
      agentUseNote:
        "Google's terms say this subscription is for you driving Antigravity yourself. If your agents hand it work, Google may suspend Antigravity access on this account (not your account). Other widely used coding tools allow it, and Google's exact terms aren't fully clear, so it's your own risk.",
      agentUseNoteLinks: {
        label: "Google's answers",
        urls: ["https://discuss.ai.google.dev/t/197826", "https://discuss.ai.google.dev/t/200697"],
      },
    });
    expect(curatedProviderPageLinks("google-antigravity")).toEqual({
      pricing: "https://antigravity.google/pricing",
      changelog: "https://antigravity.google/changelog",
      docs: "https://antigravity.google/docs",
      status: "https://aistudio.google.com/status",
      terms: "https://antigravity.google/terms",
    });
    expect(curatedProviderPageLinks("google")?.status).toBe("https://aistudio.google.com/status");
    // No rows, so it is no curated provider, has no default model, offers no kind and serves no routing kind: no
    // picker, connect list or chain can show it. Last in the index, so every first-provider-wins chain is unchanged.
    expect(curatedRowsForProvider("google-antigravity")).toEqual([]);
    expect(isCuratedProvider("google-antigravity")).toBe(false);
    expect(recommendedModelForProvider("google-antigravity")).toBeNull();
    expect(curatedProviderOffers("google-antigravity")).toEqual([]);
    expect(curatedProviderRoutingKinds("google-antigravity")).toEqual([]);
    expect(curatedProviderIds().at(-1)).toBe("google-antigravity");
  });
});
