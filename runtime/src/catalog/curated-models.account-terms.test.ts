import { describe, expect, it } from "vitest";
import { curatedProviderAccount, curatedProviderIds } from "./curated-models.js";

describe("the catalogue's Use in Arc terms, warnings and training facts (T-1206)", () => {
  it("sets arcUseDefault off, Google's FAQ warning, links, noAccountRotation and training on google-antigravity", () => {
    const account = curatedProviderAccount("google-antigravity");
    expect(account).toMatchObject({
      arcUseDefault: "off",
      arcUseWarning: expect.stringContaining("third-party software"),
      arcUseWarningLinks: {
        label: "Google's terms",
        urls: ["https://antigravity.google/terms", "https://antigravity.google/docs/faq"],
      },
      noAccountRotation: true,
      termsCheckedAt: "2026-12",
      training: {
        subscription: {
          trains: "if_on",
          setting: expect.stringContaining("Enable Telemetry"),
          link: "https://antigravity.google/docs/settings",
        },
      },
    });
    expect(account?.training?.subscription?.steps?.length).toBeGreaterThanOrEqual(2);
  });

  it("carries subscription-only warnings without an off default on anthropic and xai", () => {
    for (const provider of ["anthropic", "xai"] as const) {
      const account = curatedProviderAccount(provider);
      expect(account?.arcUseDefault, provider).toBeUndefined();
      expect(account?.arcUseWarning, provider).toBeTruthy();
      expect(account?.arcUseWarningLinks?.urls.length, provider).toBeGreaterThanOrEqual(2);
      expect(account?.arcUseWarningAppliesTo, provider).toBe("subscription");
      expect(account?.termsCheckedAt, provider).toBe("2026-12");
      expect(account?.training?.subscription?.trains, provider).toBe("if_on");
      expect(account?.training?.subscription?.steps?.length, provider).toBeGreaterThanOrEqual(2);
      expect(account?.training?.apiKey?.trains, provider).toBe("no");
    }
  });

  it("keeps arcUseDefault off and noAccountRotation exclusive to google-antigravity", () => {
    const offByDefault = curatedProviderIds().filter((id) => curatedProviderAccount(id)?.arcUseDefault === "off");
    const noRotation = curatedProviderIds().filter((id) => curatedProviderAccount(id)?.noAccountRotation === true);
    expect(offByDefault).toEqual(["google-antigravity"]);
    expect(noRotation).toEqual(["google-antigravity"]);
  });

  it("carries dated training facts for every researched subscription and API provider", () => {
    for (const provider of ["openai-codex", "kimi", "github-copilot"] as const) {
      const account = curatedProviderAccount(provider);
      expect(account?.arcUseDefault, provider).toBeUndefined();
      expect(account?.termsCheckedAt, provider).toBe("2026-12");
      expect(account?.training?.subscription?.trains, provider).toBe("if_on");
      expect(account?.training?.subscription?.setting, provider).toBeTruthy();
      expect(account?.training?.subscription?.steps?.length, provider).toBeGreaterThanOrEqual(2);
      expect(account?.training?.subscription?.link, provider).toMatch(/^https:\/\//);
    }

    const apiExpected = {
      openai: "no",
      google: "if_on",
      openrouter: "if_on",
      moonshot: "yes",
      typesafe: "no",
      brave: "no",
      elevenlabs: "if_on",
    } as const;
    for (const [provider, trains] of Object.entries(apiExpected)) {
      const account = curatedProviderAccount(provider);
      expect(account?.billingNote, provider).toBeTruthy();
      expect(account?.termsCheckedAt, provider).toBe("2026-12");
      expect(account?.training?.apiKey?.trains, provider).toBe(trains);
      expect(account?.training?.apiKey?.link, provider).toMatch(/^https:\/\//);
    }
    expect(curatedProviderAccount("google")?.training?.apiKey?.steps?.length).toBeGreaterThanOrEqual(2);
    expect(curatedProviderAccount("openrouter")?.training?.apiKey?.steps?.length).toBeGreaterThanOrEqual(2);
    expect(curatedProviderAccount("moonshot")?.training?.apiKey?.steps?.length).toBeGreaterThanOrEqual(2);
    expect(curatedProviderAccount("elevenlabs")?.training?.apiKey?.setting).toContain(
      "Improve the models for everyone",
    );
    expect(curatedProviderAccount("elevenlabs")?.training?.apiKey?.steps?.length).toBeGreaterThanOrEqual(2);
  });

  it("uses the updated plan billingNote on player-one-provider without client-key wording", () => {
    const account = curatedProviderAccount("player-one-provider");
    expect(account?.billingNote).toBe("Billed through Player One, under your Player One plan.");
    expect(account?.billingNote).not.toMatch(/client key/i);
    expect(account?.accountPlan).toBe(true);
  });
});
