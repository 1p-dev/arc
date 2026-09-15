import { describe, expect, it } from "vitest";
import { PROVIDER_LABELS, usageProviders } from "../infra/provider-usage.shared.js";
import {
  accountLabelFromProfileId,
  describeProviderAccount,
  PROVIDER_CONSUMER_LABELS,
  providerAccountSubject,
  providerConsumerLabel,
  providerFromProfileId,
} from "./provider-account-subject.js";

describe("provider consumer labels", () => {
  it("names the providers whose consumer name is not their id", () => {
    expect(providerConsumerLabel("xai")).toBe("xAI");
    expect(providerConsumerLabel("openai-codex")).toBe("ChatGPT subscription");
    expect(providerConsumerLabel("anthropic")).toBe("Claude");
    expect(providerConsumerLabel("moonshot")).toBe("Kimi API");
  });

  it("folds the id aliases the platform already folds", () => {
    // normalizeProviderId owns the aliases; the table carries no alias rows.
    expect(providerConsumerLabel("kimi-code")).toBe("Kimi Code");
    expect(providerConsumerLabel("kimi-coding")).toBe("Kimi Code");
    expect(providerConsumerLabel("z.ai")).toBe("z.ai");
    expect(providerConsumerLabel(" XAI ")).toBe("xAI");
  });

  it("returns an unknown id as the operator spelled it, never title-cased", () => {
    // Discovery notices pass a providers-store ROW id the operator chose.
    // "Moonshot Kimi Api" reads as a different product than the row they named.
    expect(providerConsumerLabel("moonshot-kimi-api")).toBe("moonshot-kimi-api");
    expect(providerConsumerLabel(undefined)).toBe("Provider");
    expect(providerConsumerLabel("   ")).toBe("Provider");
  });

  it("is the one owner of the usage panels' labels", () => {
    // PROVIDER_LABELS is a derived view; a value that drifts from this table
    // would let the Usage page and a notice call one provider two things.
    for (const provider of usageProviders) {
      expect(PROVIDER_LABELS[provider]).toBe(PROVIDER_CONSUMER_LABELS[provider]);
    }
    expect(PROVIDER_LABELS["openai-codex"]).toBe("ChatGPT subscription");
  });
});

describe("profile id halves", () => {
  it("splits a profile id into its provider and its account", () => {
    expect(providerFromProfileId("xai:default")).toBe("xai");
    expect(accountLabelFromProfileId("xai:default")).toBe("default");
    expect(accountLabelFromProfileId("anthropic:work:eu")).toBe("work:eu");
  });

  it("treats a colonless or empty id as a whole, not as a half", () => {
    expect(providerFromProfileId("default")).toBe("default");
    expect(accountLabelFromProfileId("default")).toBe("default");
    expect(accountLabelFromProfileId("xai:")).toBeUndefined();
    expect(accountLabelFromProfileId(undefined)).toBeUndefined();
  });
});

describe("describeProviderAccount", () => {
  it("names the provider and the account the operator authored", () => {
    expect(
      describeProviderAccount({ provider: "anthropic", profileId: "anthropic:acct-1", accountName: "FRANK" }),
    ).toEqual({ provider: "Claude", account: "FRANK", subject: "Claude (FRANK)" });
  });

  it("falls back to the sign-in email before the profile id", () => {
    expect(describeProviderAccount({ provider: "xai", profileId: "xai:default", email: "d4@host.example.com" }).subject).toBe(
      "xAI (d4@host.example.com)",
    );
    // The operator's own name still wins over the address.
    expect(
      describeProviderAccount({
        provider: "xai",
        profileId: "xai:default",
        accountName: "Grok work",
        email: "d4@host.example.com",
      }).subject,
    ).toBe("xAI (Grok work)");
  });

  it("falls back to the profile id only when nothing else names the account", () => {
    // The 2026-09-15 report: this row said "default" and nothing else.
    expect(describeProviderAccount({ provider: "xai", profileId: "xai:default" }).subject).toBe("xAI (default)");
  });

  it("never renders the account alone, and never stutters the provider", () => {
    const described = describeProviderAccount({ provider: "xai", profileId: "xai:xai" });
    expect(described.subject).toBe("xAI");
    expect(described.account).toBeUndefined();
    expect(describeProviderAccount({ provider: "anthropic" }).subject).toBe("Claude");
  });

  it("recovers the provider from the profile id when the credential has none", () => {
    // `credential?.provider ?? profileId.split(":")[0]` is how the auth layer
    // fills this in; an empty provider must not become the subject.
    expect(describeProviderAccount({ profileId: "openai-codex:work" }).subject).toBe("ChatGPT subscription (work)");
    expect(describeProviderAccount({}).subject).toBe("Provider");
    expect(describeProviderAccount({ provider: "", profileId: "" }).subject).toBe("Provider");
  });

  it("exposes the subject alone for callers that only interpolate it", () => {
    expect(providerAccountSubject({ provider: "xai", profileId: "xai:default" })).toBe("xAI (default)");
  });
});
